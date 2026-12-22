package redis

// Real failures of a real server. Set GOSX_TEST_REDIS and
// GOSX_TEST_REDIS_CONTAINER (the Docker container serving it) to run; the test
// pauses and restarts that container.

import (
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/websocket"
	goredis "github.com/redis/go-redis/v9"
	"m31labs.dev/gosx/room"
	"m31labs.dev/gosx/room/wire"
)

func docker(t *testing.T, args ...string) {
	t.Helper()
	if out, err := exec.Command("docker", args...).CombinedOutput(); err != nil {
		t.Fatalf("docker %v: %v: %s", args, err, out)
	}
}

// attempt joins n and describes what the client saw.
func attempt(n node, req room.JoinRequest) (code string, result string) {
	url := "ws" + strings.TrimPrefix(n.url, "http") + "/ws?" + req.Query().Encode()
	conn, _, err := websocket.DefaultDialer.Dial(url, http.Header{"Origin": {n.url}})
	if err != nil {
		return "", "dial failed: " + err.Error()
	}
	_ = conn.SetReadDeadline(time.Now().Add(30 * time.Second))
	for {
		_, data, err := conn.ReadMessage()
		if err != nil {
			var closed *websocket.CloseError
			if errors.As(err, &closed) {
				return "", "closed " + closed.Error()
			}
			return "", err.Error()
		}
		if kind, ok := wire.KindOf(data); ok && kind == wire.KindWelcome {
			var w wire.Welcome
			if err := w.Decode(data); err != nil {
				return "", err.Error()
			}
			// Keep the seat: the connection closes with the test's servers.
			go func() {
				_ = conn.SetReadDeadline(time.Time{})
				for {
					if _, _, err := conn.ReadMessage(); err != nil {
						return
					}
				}
			}()
			return w.Code, "welcome"
		}
	}
}

func TestRealRedisFailures(t *testing.T) {
	name := os.Getenv("GOSX_TEST_REDIS_CONTAINER")
	if os.Getenv("GOSX_TEST_REDIS") == "" || name == "" {
		t.Skip("needs GOSX_TEST_REDIS and GOSX_TEST_REDIS_CONTAINER")
	}
	for _, failure := range []string{"pause", "restart"} {
		t.Run(failure, func(t *testing.T) { redisFailure(t, name, failure) })
	}
}

func redisFailure(t *testing.T, container, failure string) {
	server := testRedis(t)
	prefix := server.prefix("gosx:fail")
	// Default client, store and lease options, as an application would have.
	start := func() node {
		c := goredis.NewClient(&goredis.Options{Addr: server.addr})
		t.Cleanup(func() { _ = c.Close() })
		return startNode(t, NewOwnershipStore(c, Options{Prefix: prefix}))
	}
	a, b := start(), start()
	code, result := attempt(a, room.JoinRequest{})
	if result != "welcome" {
		t.Fatal(result)
	}
	if got, result := attempt(b, room.JoinRequest{Code: code}); got != code {
		t.Fatalf("proxied join before the failure: %s", result)
	}
	held, _ := a.srv.Room(code)

	try := func(what string, n node, req room.JoinRequest) {
		began := time.Now()
		got, result := attempt(n, req)
		if got != "" {
			result += " to " + map[bool]string{true: "the room", false: "another room"}[got == code]
		}
		t.Logf("%s: during the outage, %s: %s after %v", failure, what, result, time.Since(began).Round(10*time.Millisecond))
		// At most two store calls, each bounded by Options.Timeout (1 s).
		if d := time.Since(began); d > 3*time.Second {
			t.Errorf("%s: %s took %v during the outage", failure, what, d.Round(10*time.Millisecond))
		}
	}
	began := time.Now()
	if failure == "pause" {
		docker(t, "pause", container)
		t.Cleanup(func() { _ = exec.Command("docker", "unpause", container).Run() })
		try("watch by code on the owner", a, room.JoinRequest{Code: code, Spectate: true}) // takes no seat
		try("join by code through the other server", b, room.JoinRequest{Code: code})
		try("quick match on the other server", b, room.JoinRequest{})
		try("private room on the owner", a, room.JoinRequest{Private: true})
		lobby := httptest.NewRecorder()
		start := time.Now()
		b.srv.HandleLobby(lobby, httptest.NewRequest(http.MethodGet, "/rooms", nil))
		t.Logf("pause: during the outage, the other server's lobby answers in %v and lists the room: %v",
			time.Since(start).Round(10*time.Millisecond), strings.Contains(lobby.Body.String(), code))
		for time.Since(began) < 5*time.Second {
			time.Sleep(200 * time.Millisecond)
		}
		docker(t, "unpause", container)
	} else {
		docker(t, "restart", container)
	}
	back := time.Now()
	t.Logf("%s: server was unavailable for about %v", failure, back.Sub(began).Round(100*time.Millisecond))

	// Longer than one renewal period (a third of the 30 s lease).
	var located time.Duration
	for time.Since(back) < 14*time.Second {
		select {
		case <-held.Done():
			t.Fatalf("%s: the room was closed %v after the server returned", failure, time.Since(back).Round(100*time.Millisecond))
		default:
		}
		if located == 0 {
			if loc, ok := b.srv.Locate(code); ok && loc.NodeURL == a.url {
				located = time.Since(back)
				t.Logf("%s: the other server locates the room %v after the server returned", failure, located.Round(10*time.Millisecond))
			}
		}
		time.Sleep(50 * time.Millisecond)
	}
	if located == 0 {
		t.Fatalf("%s: ownership never became visible again", failure)
	}
	if got, result := attempt(b, room.JoinRequest{Code: code}); got != code {
		t.Fatalf("%s: proxied join after recovery: %s", failure, result)
	}
	if got, result := attempt(b, room.JoinRequest{}); got != code {
		t.Fatalf("%s: quick match after recovery: room %q, %s", failure, got, result)
	}
	if !held.RenewOwnership(time.Now()) {
		t.Fatalf("%s: the owner cannot renew", failure)
	}
}
