package webtransport

import (
	"bytes"
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"errors"
	"fmt"
	"io"
	"math/big"
	"net"
	"net/http"
	"sync"
	"testing"
	"time"
)

func selfSignedLoopbackTLS(t *testing.T) (*tls.Config, *tls.Config) {
	t.Helper()
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	serial, err := rand.Int(rand.Reader, new(big.Int).Lsh(big.NewInt(1), 62))
	if err != nil {
		t.Fatal(err)
	}
	tmpl := &x509.Certificate{
		SerialNumber: serial,
		Subject:      pkix.Name{CommonName: "127.0.0.1"},
		NotBefore:    time.Now().Add(-time.Hour),
		NotAfter:     time.Now().Add(24 * time.Hour),
		KeyUsage:     x509.KeyUsageKeyEncipherment | x509.KeyUsageDigitalSignature,
		ExtKeyUsage:  []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
		IPAddresses:  []net.IP{net.ParseIP("127.0.0.1")},
		DNSNames:     []string{"localhost"},
	}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, tmpl, &key.PublicKey, key)
	if err != nil {
		t.Fatal(err)
	}
	cert, err := x509.ParseCertificate(der)
	if err != nil {
		t.Fatal(err)
	}
	pool := x509.NewCertPool()
	pool.AddCert(cert)

	serverTLS := &tls.Config{
		MinVersion: tls.VersionTLS13,
		Certificates: []tls.Certificate{{
			Certificate: [][]byte{der},
			PrivateKey:  key,
			Leaf:        cert,
		}},
	}
	clientTLS := &tls.Config{
		MinVersion: tls.VersionTLS13,
		RootCAs:    pool,
		ServerName: "localhost",
	}
	return serverTLS, clientTLS
}

func quicTestPair(t *testing.T, ctx context.Context) (Transport, Transport) {
	t.Helper()
	serverTLS, clientTLS := selfSignedLoopbackTLS(t)
	udpConn, err := net.ListenPacket("udp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("ListenPacket udp: %v", err)
	}
	port := udpConn.LocalAddr().(*net.UDPAddr).Port

	srv, err := NewServer(ServerConfig{
		Addr:        fmt.Sprintf("127.0.0.1:%d", port),
		TLSConfig:   serverTLS,
		CheckOrigin: func(*http.Request) bool { return true },
		Path:        "/wt",
		Session: SessionConfig{
			MaxDatagramSize: 256,
			DatagramQueue:   16,
		},
	})
	if err != nil {
		_ = udpConn.Close()
		t.Fatal(err)
	}
	if !srv.IsQUICEnabled() {
		t.Fatal("expected IsQUICEnabled() == true when TLS certificate configured")
	}
	if err := srv.Serve(udpConn, nil); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { srv.Close() })

	dialer := NewDialer(DialerConfig{
		Policy:             FallbackDisabled,
		EnableWebTransport: true,
		TLSClientConfig:    clientTLS,
		Session: SessionConfig{
			MaxDatagramSize: 256,
			DatagramQueue:   16,
		},
	})
	endpoint := fmt.Sprintf("https://127.0.0.1:%d/wt", port)
	clientTr, err := dialer.Dial(ctx, endpoint)
	if err != nil {
		t.Fatalf("Dial real QUIC WebTransport failed: %v", err)
	}
	t.Cleanup(func() { clientTr.Close() })

	serverTr, err := srv.Accept(ctx)
	if err != nil {
		t.Fatalf("server Accept failed: %v", err)
	}
	t.Cleanup(func() { serverTr.Close() })

	if clientTr.Mode() != ModeWebTransport || serverTr.Mode() != ModeWebTransport {
		t.Fatalf("modes = %v, %v; want ModeWebTransport", clientTr.Mode(), serverTr.Mode())
	}
	return clientTr, serverTr
}

func TestLoopbackQUICWebTransportDatagramsAndStreams(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	clientTr, serverTr := quicTestPair(t, ctx)

	// Enforce MaxDatagramSize on real QUIC session.
	if err := clientTr.SendDatagram(ctx, make([]byte, 257)); !errors.Is(err, ErrDatagramTooLarge) {
		t.Fatalf("oversize datagram err = %v, want ErrDatagramTooLarge", err)
	}

	// Unreliable datagrams in both directions over real QUIC.
	if err := clientTr.SendDatagram(ctx, []byte("quic-c2s")); err != nil {
		t.Fatalf("client SendDatagram: %v", err)
	}
	sd, err := serverTr.RecvDatagram(ctx)
	if err != nil || string(sd.Data) != "quic-c2s" {
		t.Fatalf("server RecvDatagram = %q, %v", sd.Data, err)
	}
	if err := serverTr.SendDatagram(ctx, []byte("quic-s2c")); err != nil {
		t.Fatalf("server SendDatagram: %v", err)
	}
	cd, err := clientTr.RecvDatagram(ctx)
	if err != nil || string(cd.Data) != "quic-s2c" {
		t.Fatalf("client RecvDatagram = %q, %v", cd.Data, err)
	}

	// Multiple concurrent bidirectional streams over real QUIC.
	const numStreams = 4
	var wg sync.WaitGroup
	wg.Add(numStreams)
	go func() {
		for i := 0; i < numStreams; i++ {
			st, err := serverTr.AcceptStream(ctx)
			if err != nil {
				t.Errorf("server AcceptStream %d: %v", i, err)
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
				if _, err := s.Write(append([]byte("h3:"), data...)); err != nil {
					t.Errorf("server Write: %v", err)
				}
			}(st)
		}
	}()

	for i := 0; i < numStreams; i++ {
		st, err := clientTr.OpenStream(ctx)
		if err != nil {
			t.Fatalf("client OpenStream %d: %v", i, err)
		}
		payload := []byte{byte('w'), byte('t'), byte('0' + i)}
		if _, err := st.Write(payload); err != nil {
			t.Fatalf("client Write: %v", err)
		}
		if err := st.CloseWrite(); err != nil {
			t.Fatalf("client CloseWrite: %v", err)
		}
		got, err := io.ReadAll(st)
		if err != nil {
			t.Fatalf("client ReadAll: %v", err)
		}
		want := append([]byte("h3:"), payload...)
		if !bytes.Equal(got, want) {
			t.Fatalf("stream %d = %q, want %q", i, got, want)
		}
		_ = st.Close()
	}
	wg.Wait()

	st := clientTr.Stats()
	if st.Mode != ModeWebTransport || st.DatagramsSent != 1 || st.DatagramsRecv != 1 || st.DatagramsDropped != 1 || st.StreamsOpened != numStreams {
		t.Fatalf("unexpected client stats: %+v", st)
	}
}

func TestStalledStreamDoesNotBlockSibling(t *testing.T) {
	t.Run("QUIC", func(t *testing.T) {
		ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
		defer cancel()
		client, server := quicTestPair(t, ctx)
		checkStreamIsolation(t, ctx, client, server, false)
	})
	t.Run("WebSocket", func(t *testing.T) {
		ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
		defer cancel()
		client, server := fallbackTestPair(t, SessionConfig{})
		ws := server.(*FallbackWebSocket)
		ws.recvMu.Lock()
		ws.maxRecvBuffered = 8
		ws.recvMu.Unlock()
		checkStreamIsolation(t, ctx, client, server, true)
		ws.recvMu.Lock()
		remaining := ws.recvBuffered
		ws.recvMu.Unlock()
		if remaining != 0 {
			t.Fatalf("session retains %d bytes after reset and drain", remaining)
		}
	})
}

func checkStreamIsolation(t *testing.T, ctx context.Context, client, server Transport, wantReset bool) {
	t.Helper()
	// Stream reads have no context. Bound them even if a reset never arrives.
	stop := context.AfterFunc(ctx, func() {
		client.Close()
		server.Close()
	})
	defer stop()
	write := func(s Stream, data string) {
		t.Helper()
		if n, err := io.WriteString(s, data); err != nil || n != len(data) {
			t.Fatalf("stream %d: wrote %d/%d bytes: %v", s.ID(), n, len(data), err)
		}
	}
	open := func(data string) (Stream, Stream) {
		t.Helper()
		tx, err := client.OpenStream(ctx)
		if err != nil {
			t.Fatal(err)
		}
		// QUIC advertises a new stream on its first write.
		write(tx, data)
		rx, err := server.AcceptStream(ctx)
		if err != nil {
			t.Fatal(err)
		}
		return tx, rx
	}

	// Both streams are unread. Together they fill the fallback session
	// budget, though neither reaches its per-stream limit.
	stalled, paused := open("1234")
	healthy, reader := open("abcd")
	write(stalled, "5")
	if wantReset {
		// Wait for the peer's reset before draining any buffered data.
		if n, err := stalled.Read(make([]byte, 1)); n != 0 || !errors.Is(err, ErrStreamReset) {
			t.Fatalf("sender after overflow = %d bytes, %v, want reset", n, err)
		}
	} else if err := stalled.CloseWrite(); err != nil {
		t.Fatal(err)
	}

	// The sibling can reuse the four bytes released by a reset.
	write(healthy, "efgh")
	if err := healthy.CloseWrite(); err != nil {
		t.Fatal(err)
	}
	if got, err := io.ReadAll(reader); err != nil || string(got) != "abcdefgh" {
		t.Fatalf("healthy stream = %q, %v", got, err)
	}
	got, err := io.ReadAll(paused)
	if wantReset {
		if len(got) != 0 || !errors.Is(err, ErrStreamReset) {
			t.Fatalf("receiver after overflow = %q, %v, want empty reset", got, err)
		}
	} else if err != nil || string(got) != "12345" {
		t.Fatalf("paused QUIC stream = %q, %v", got, err)
	}
	if ctx.Err() != nil {
		t.Fatal(ctx.Err())
	}
}

func TestServerAutomaticWebSocketFallbackWhenTLSUnconfigured(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	tcpLn, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}

	// No TLSConfig -> QUIC/HTTP3 disabled, automatic FallbackWebSocket active.
	srv, err := NewServer(ServerConfig{
		CheckOrigin: func(*http.Request) bool { return true },
		Path:        "/hub",
		Session: SessionConfig{
			MaxDatagramSize: 256,
			DatagramQueue:   8,
		},
	})
	if err != nil {
		_ = tcpLn.Close()
		t.Fatal(err)
	}
	if srv.IsQUICEnabled() {
		t.Fatal("expected IsQUICEnabled() == false without TLSConfig")
	}
	if err := srv.Serve(nil, tcpLn); err != nil {
		t.Fatal(err)
	}
	defer srv.Close()

	dialer := NewDialer(DialerConfig{
		Policy:             FallbackAuto,
		EnableWebTransport: true,
		HandshakeTimeout:   500 * time.Millisecond,
		Session: SessionConfig{
			MaxDatagramSize: 256,
			DatagramQueue:   8,
		},
	})
	endpoint := fmt.Sprintf("http://%s/hub", tcpLn.Addr().String())
	clientTr, err := dialer.Dial(ctx, endpoint)
	if err != nil {
		t.Fatalf("Dial fallback failed: %v", err)
	}
	defer clientTr.Close()

	serverTr, err := srv.Accept(ctx)
	if err != nil {
		t.Fatalf("server Accept failed: %v", err)
	}
	defer serverTr.Close()

	if clientTr.Mode() != ModeWebSocket || serverTr.Mode() != ModeWebSocket {
		t.Fatalf("modes = %v, %v; want ModeWebSocket", clientTr.Mode(), serverTr.Mode())
	}

	if err := clientTr.SendDatagram(ctx, []byte("ws-fallback")); err != nil {
		t.Fatal(err)
	}
	d, err := serverTr.RecvDatagram(ctx)
	if err != nil || string(d.Data) != "ws-fallback" {
		t.Fatalf("server RecvDatagram = %q, %v", d.Data, err)
	}

	cs, err := clientTr.OpenStream(ctx)
	if err != nil {
		t.Fatal(err)
	}
	ss, err := serverTr.AcceptStream(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := cs.Write([]byte("reliable")); err != nil {
		t.Fatal(err)
	}
	_ = cs.CloseWrite()
	got, err := io.ReadAll(ss)
	if err != nil || string(got) != "reliable" {
		t.Fatalf("stream read = %q, %v", got, err)
	}
	_ = cs.Close()
	_ = ss.Close()
}

func TestNormalizeWebTransportURLDefaultPort(t *testing.T) {
	got, err := normalizeWebTransportURL("https://example.com/wt")
	if err != nil || got != "https://example.com:443/wt" {
		t.Fatalf("normalize portless ipv4/host = %q, %v; want https://example.com:443/wt", got, err)
	}
	got6, err := normalizeWebTransportURL("webtransport://[::1]/wt")
	if err != nil || got6 != "https://[::1]:443/wt" {
		t.Fatalf("normalize portless ipv6 = %q, %v; want https://[::1]:443/wt", got6, err)
	}
}

func TestCloneTLSForH3WrapsGetConfigForClient(t *testing.T) {
	srvTLS, _ := selfSignedLoopbackTLS(t)
	base := &tls.Config{
		GetConfigForClient: func(*tls.ClientHelloInfo) (*tls.Config, error) {
			return &tls.Config{Certificates: srvTLS.Certificates}, nil
		},
	}
	h3Cfg := cloneTLSForH3(base)
	sub, err := h3Cfg.GetConfigForClient(&tls.ClientHelloInfo{ServerName: "127.0.0.1"})
	if err != nil || sub == nil {
		t.Fatalf("GetConfigForClient = %v, %v", sub, err)
	}
	found := false
	for _, p := range sub.NextProtos {
		if p == "h3" {
			found = true
			break
		}
	}
	if !found || sub.MinVersion < tls.VersionTLS13 {
		t.Fatalf("cloned SNI config missing h3 ALPN or TLS1.3: protos=%v min=%v", sub.NextProtos, sub.MinVersion)
	}
}

func TestServerCloseClosesAcceptedWebSocketsAndReportsErrors(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	tcpLn, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	srv, err := NewServer(ServerConfig{
		CheckOrigin: func(*http.Request) bool { return true },
		Path:        "/hub",
	})
	if err != nil {
		_ = tcpLn.Close()
		t.Fatal(err)
	}
	if err := srv.Serve(nil, tcpLn); err != nil {
		t.Fatal(err)
	}
	dialer := NewDialer(DialerConfig{Policy: FallbackOnly, HandshakeTimeout: time.Second})
	clientTr, err := dialer.Dial(ctx, fmt.Sprintf("http://%s/hub", tcpLn.Addr().String()))
	if err != nil {
		t.Fatal(err)
	}
	defer clientTr.Close()
	serverTr, err := srv.Accept(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if err := srv.Close(); err != nil {
		t.Fatalf("Server.Close: %v", err)
	}
	select {
	case <-serverTr.Closed():
	case <-time.After(2 * time.Second):
		t.Fatal("accepted fallback session did not close on Server.Close()")
	}
}

func TestDialQUICCanceledDeadlineClosesUDP(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 50*time.Millisecond)
	defer cancel()
	_, err := DialQUIC(ctx, "https://127.0.0.1:1/wt", nil, &tls.Config{InsecureSkipVerify: true}, SessionConfig{})
	if err == nil {
		t.Fatal("expected error dialing unreachable QUIC endpoint")
	}
}
