package presence_test

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/websocket"
	"m31labs.dev/gosx/hub"
	"m31labs.dev/gosx/hub/presence"
)

func TestTrackerConcurrentJoinAndFocusRaceFree(t *testing.T) {
	h := hub.New("proj-1")
	h.MaxClients = 16
	h.RequireOrigin = true
	tracker := presence.New(h, presence.Config{
		DocumentID:      "proj-1",
		InitialRevision: 4,
	})

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		q := r.URL.Query()
		h.ServeHTTPWithMetadata(w, r, hub.ConnectionMetadata{
			"user_id": q.Get("uid"),
			"name":    q.Get("name"),
			"role":    q.Get("role"),
			"shot":    q.Get("shot"),
		})
	}))
	defer srv.Close()
	defer func() { _ = tracker.Close(context.Background()) }()

	wsBase := "ws" + strings.TrimPrefix(srv.URL, "http")
	dial := func(uid, name, role, shot string) *websocket.Conn {
		t.Helper()
		hdr := http.Header{"Origin": {srv.URL}}
		conn, _, err := websocket.DefaultDialer.Dial(wsBase+"/?uid="+uid+"&name="+name+"&role="+role+"&shot="+shot, hdr)
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = conn.Close() })
		return conn
	}

	alice := dial("u1", "Alice", "owner", "s1")
	carol := dial("u2", "Carol", "editor", "s2")

	type envelope struct {
		Event string `json:"event"`
		Data  struct {
			ProjectID     string          `json:"project_id"`
			Revision      int             `json:"revision"`
			Connected     int             `json:"connected"`
			Actor         string          `json:"actor"`
			Shot          string          `json:"shot"`
			Collaborators []presence.Peer `json:"collaborators"`
		} `json:"data"`
	}

	readUntil := func(conn *websocket.Conn, match func(envelope) bool) envelope {
		t.Helper()
		deadline := time.Now().Add(3 * time.Second)
		for time.Now().Before(deadline) {
			_ = conn.SetReadDeadline(deadline)
			_, raw, err := conn.ReadMessage()
			if err != nil {
				t.Fatal(err)
			}
			var env envelope
			if json.Unmarshal(raw, &env) == nil {
				for _, c := range env.Data.Collaborators {
					if c.Name == "" {
						t.Fatalf("emitted uninitialized peer mid-join: %+v", env.Data.Collaborators)
					}
				}
				if match(env) {
					return env
				}
			}
		}
		t.Fatal("timed out waiting for matching broadcast")
		return envelope{}
	}

	joined := readUntil(alice, func(e envelope) bool {
		return e.Event == "presence" && e.Data.Connected == 2
	})
	if joined.Data.Revision != 4 || len(joined.Data.Collaborators) != 2 {
		t.Fatalf("unexpected join snapshot: %+v", joined)
	}

	if err := carol.WriteMessage(websocket.TextMessage, []byte(`{"event":"focus","data":{"shot":"s9"}}`)); err != nil {
		t.Fatal(err)
	}
	focused := readUntil(alice, func(e envelope) bool {
		return e.Event == "presence" && e.Data.Actor == "Carol" && e.Data.Shot == "s9"
	})
	if len(focused.Data.Collaborators) != 2 {
		t.Fatalf("unexpected focus snapshot: %+v", focused)
	}

	tracker.PublishRevision(7, "Alice", "s1")
	board := readUntil(carol, func(e envelope) bool {
		return e.Event == "board" && e.Data.Revision == 7
	})
	if board.Data.Actor != "Alice" {
		t.Fatalf("unexpected board actor: %+v", board)
	}
}
