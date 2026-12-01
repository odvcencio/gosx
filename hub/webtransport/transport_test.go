package webtransport

import (
	"bytes"
	"context"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"sync"
	"testing"
	"time"

	"github.com/gorilla/websocket"
)

func TestMemoryPairDatagramsAndStreams(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	client, server := NewMemoryPair(SessionConfig{
		MaxDatagramSize: 64,
		DatagramQueue:   4,
	})
	defer client.Close()
	defer server.Close()

	if client.Mode() != ModeWebTransport || server.Mode() != ModeWebTransport {
		t.Fatalf("modes = %v, %v; want ModeWebTransport", client.Mode(), server.Mode())
	}

	// Reject oversize datagram.
	if err := client.SendDatagram(ctx, make([]byte, 65)); !errors.Is(err, ErrDatagramTooLarge) {
		t.Fatalf("oversize err = %v, want ErrDatagramTooLarge", err)
	}

	// Bidirectional datagrams.
	if err := client.SendDatagram(ctx, []byte("ping")); err != nil {
		t.Fatal(err)
	}
	d, err := server.RecvDatagram(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if string(d.Data) != "ping" {
		t.Fatalf("got datagram %q, want ping", d.Data)
	}

	// Reliable ordered stream.
	cStream, err := client.OpenStream(ctx)
	if err != nil {
		t.Fatal(err)
	}
	sStream, err := server.AcceptStream(ctx)
	if err != nil {
		t.Fatal(err)
	}

	want := []byte("hello ordered reliable webtransport stream")
	if _, err := cStream.Write(want); err != nil {
		t.Fatal(err)
	}
	if err := cStream.CloseWrite(); err != nil {
		t.Fatal(err)
	}

	got, err := io.ReadAll(sStream)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(got, want) {
		t.Fatalf("stream read %q, want %q", got, want)
	}
	_ = sStream.Close()

	st := client.Stats()
	if st.DatagramsSent != 1 || st.DatagramsDropped != 1 || st.StreamsOpened != 1 {
		t.Fatalf("unexpected client stats: %+v", st)
	}
}

func TestDialerAutomaticFallbackToWebSocket(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	acc := NewAcceptor(AcceptorConfig{
		CheckOrigin: func(*http.Request) bool { return true },
		Session: SessionConfig{
			MaxDatagramSize: 256,
			DatagramQueue:   8,
		},
	})
	defer acc.Close()

	srv := httptest.NewServer(acc)
	defer srv.Close()

	// WebTransportDial fails (simulating blocked UDP/HTTP3); Dialer must
	// automatically fall back to FallbackWebSocket.
	dialer := NewDialer(DialerConfig{
		Policy: FallbackAuto,
		WebTransportDial: func(context.Context, string, http.Header) (Transport, error) {
			return nil, ErrWebTransportUnavailable
		},
		Session: SessionConfig{
			MaxDatagramSize: 256,
			DatagramQueue:   8,
		},
	})

	clientTr, err := dialer.Dial(ctx, srv.URL)
	if err != nil {
		t.Fatalf("Dial fallback failed: %v", err)
	}
	defer clientTr.Close()

	serverTr, err := acc.Accept(ctx)
	if err != nil {
		t.Fatalf("Accept failed: %v", err)
	}
	defer serverTr.Close()

	if clientTr.Mode() != ModeWebSocket || serverTr.Mode() != ModeWebSocket {
		t.Fatalf("modes = %v, %v; want ModeWebSocket", clientTr.Mode(), serverTr.Mode())
	}
	if _, ok := clientTr.(*FallbackWebSocket); !ok {
		t.Fatalf("clientTr type = %T, want *FallbackWebSocket", clientTr)
	}

	// Send unreliable datagrams both directions.
	if err := clientTr.SendDatagram(ctx, []byte("client-dgram")); err != nil {
		t.Fatal(err)
	}
	if err := serverTr.SendDatagram(ctx, []byte("server-dgram")); err != nil {
		t.Fatal(err)
	}
	sd, err := serverTr.RecvDatagram(ctx)
	if err != nil || string(sd.Data) != "client-dgram" {
		t.Fatalf("server RecvDatagram = %q, %v", sd.Data, err)
	}
	cd, err := clientTr.RecvDatagram(ctx)
	if err != nil || string(cd.Data) != "server-dgram" {
		t.Fatalf("client RecvDatagram = %q, %v", cd.Data, err)
	}

	// Open multiple concurrent reliable ordered streams over FallbackWebSocket.
	const numStreams = 4
	var wg sync.WaitGroup
	wg.Add(numStreams)
	go func() {
		for i := 0; i < numStreams; i++ {
			st, err := serverTr.AcceptStream(ctx)
			if err != nil {
				t.Errorf("AcceptStream %d: %v", i, err)
				return
			}
			go func(s Stream) {
				defer wg.Done()
				defer s.Close()
				data, err := io.ReadAll(s)
				if err != nil {
					t.Errorf("server ReadAll: %v", err)
					return
				}
				if _, err := s.Write(append([]byte("echo:"), data...)); err != nil {
					t.Errorf("server Write: %v", err)
				}
			}(st)
		}
	}()

	for i := 0; i < numStreams; i++ {
		st, err := clientTr.OpenStream(ctx)
		if err != nil {
			t.Fatalf("OpenStream %d: %v", i, err)
		}
		msg := []byte{byte('A' + i), byte('0' + i)}
		if _, err := st.Write(msg); err != nil {
			t.Fatal(err)
		}
		if err := st.CloseWrite(); err != nil {
			t.Fatal(err)
		}
		resp, err := io.ReadAll(st)
		if err != nil {
			t.Fatal(err)
		}
		want := append([]byte("echo:"), msg...)
		if !bytes.Equal(resp, want) {
			t.Fatalf("stream %d resp = %q, want %q", i, resp, want)
		}
		_ = st.Close()
	}
	wg.Wait()
}

func TestDialerPoliciesAndWebTransportHook(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	// FallbackDisabled fails when WebTransport is unavailable.
	strictDialer := NewDialer(DialerConfig{
		Policy: FallbackDisabled,
	})
	if _, err := strictDialer.Dial(ctx, "https://example.invalid/hub"); !errors.Is(err, ErrWebTransportUnavailable) {
		t.Fatalf("strict dial err = %v, want ErrWebTransportUnavailable", err)
	}

	// Invalid endpoints are rejected.
	if _, err := strictDialer.Dial(ctx, ""); !errors.Is(err, ErrInvalidEndpoint) {
		t.Fatalf("empty endpoint err = %v, want ErrInvalidEndpoint", err)
	}

	// Successful WebTransportDial returns ModeWebTransport without dialing WS.
	memClient, memServer := NewMemoryPair(SessionConfig{})
	defer memClient.Close()
	defer memServer.Close()

	wtDialer := NewDialer(DialerConfig{
		Policy: FallbackAuto,
		WebTransportDial: func(context.Context, string, http.Header) (Transport, error) {
			return memClient, nil
		},
	})
	tr, err := wtDialer.Dial(ctx, "https://localhost:4433/hub")
	if err != nil {
		t.Fatal(err)
	}
	if tr.Mode() != ModeWebTransport {
		t.Fatalf("mode = %v, want ModeWebTransport", tr.Mode())
	}

	// Acceptor WebTransportUpgrade hook handles custom HTTP/3 requests and
	// rejects plain HTTP GET without upgrade headers.
	acc := NewAcceptor(AcceptorConfig{
		WebTransportUpgrade: func(w http.ResponseWriter, r *http.Request) (Transport, bool, error) {
			if r.Header.Get("X-Mock-WT") == "1" {
				w.WriteHeader(http.StatusOK)
				return memServer, true, nil
			}
			return nil, false, nil
		},
	})
	defer acc.Close()

	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "/hub", nil)
	acc.ServeHTTP(rec, req)
	if rec.Code != http.StatusUpgradeRequired {
		t.Fatalf("plain HTTP status = %d, want %d", rec.Code, http.StatusUpgradeRequired)
	}

	recWT := httptest.NewRecorder()
	reqWT := httptest.NewRequest(http.MethodConnect, "/hub", nil)
	reqWT.Header.Set("X-Mock-WT", "1")
	acc.ServeHTTP(recWT, reqWT)
	accepted, err := acc.Accept(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if accepted.Mode() != ModeWebTransport {
		t.Fatalf("accepted mode = %v, want ModeWebTransport", accepted.Mode())
	}
}

func TestFallbackWebSocketBoundedDatagramQueueDropsOldest(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	acc := NewAcceptor(AcceptorConfig{
		CheckOrigin: func(*http.Request) bool { return true },
		Session: SessionConfig{
			DatagramQueue: 2,
		},
	})
	defer acc.Close()

	srv := httptest.NewServer(acc)
	defer srv.Close()

	dialer := NewDialer(DialerConfig{
		Policy:          FallbackOnly,
		WebSocketDialer: websocket.DefaultDialer,
	})
	clientTr, err := dialer.Dial(ctx, srv.URL)
	if err != nil {
		t.Fatal(err)
	}
	defer clientTr.Close()

	serverTr, err := acc.Accept(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer serverTr.Close()

	for _, msg := range []string{"d1", "d2", "d3"} {
		if err := clientTr.SendDatagram(ctx, []byte(msg)); err != nil {
			t.Fatal(err)
		}
	}

	// Give readLoop a brief moment to enqueue all three into the size-2 ring.
	deadline := time.Now().Add(500 * time.Millisecond)
	for time.Now().Before(deadline) {
		if serverTr.Stats().DatagramsDropped > 0 {
			break
		}
		time.Sleep(5 * time.Millisecond)
	}

	dA, err := serverTr.RecvDatagram(ctx)
	if err != nil {
		t.Fatal(err)
	}
	dB, err := serverTr.RecvDatagram(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if string(dA.Data) != "d2" || string(dB.Data) != "d3" {
		t.Fatalf("got datagrams %q, %q; want d2, d3", dA.Data, dB.Data)
	}
	if serverTr.Stats().DatagramsDropped == 0 {
		t.Fatal("expected DatagramsDropped > 0 when bounded queue overflowed")
	}
}
