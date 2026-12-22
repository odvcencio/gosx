package redis

// Real failures of a real server. Set GOSX_TEST_REDIS and
// GOSX_TEST_REDIS_CONTAINER (the Docker container serving it) to run; the test
// pauses and restarts that container.

import (
	"os"
	"os/exec"
	"strings"
	"sync"
	"testing"
	"time"

	goredis "github.com/redis/go-redis/v9"
	"m31labs.dev/gosx/crdt"
	"m31labs.dev/gosx/hub"
)

func docker(t *testing.T, args ...string) {
	t.Helper()
	if out, err := exec.Command("docker", args...).CombinedOutput(); err != nil {
		t.Fatalf("docker %v: %v: %s", args, err, out)
	}
}

// inbox records when each message reached one client.
type inbox struct {
	mu   sync.Mutex
	seen map[string]time.Time
}

func collect(c *client) *inbox {
	in := &inbox{seen: map[string]time.Time{}}
	go func() {
		for m := range c.text {
			in.mu.Lock()
			in.seen[m.Event+":"+string(m.Data)] = time.Now()
			in.mu.Unlock()
		}
	}()
	return in
}

func (in *inbox) count(prefix string) int {
	in.mu.Lock()
	defer in.mu.Unlock()
	n := 0
	for k := range in.seen {
		if strings.HasPrefix(k, prefix) {
			n++
		}
	}
	return n
}

func (in *inbox) has(k string) bool { return in.count(k) > 0 }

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
	docs := []*crdt.Doc{}
	// Default client and hub options, as an application would have them.
	start := func() *node {
		h := hub.New("shared")
		h.Latch("status")
		doc := crdt.NewDoc()
		docs = append(docs, doc)
		h.SyncDoc("board", doc)
		c := goredis.NewClient(&goredis.Options{Addr: server.addr})
		t.Cleanup(func() { _ = c.Close() })
		if err := h.UseBackplane(New(c, Options{Prefix: prefix}), hub.BackplaneOptions{}); err != nil {
			t.Fatal(err)
		}
		return serve(t, h)
	}
	a, b := start(), start()
	ca, cb := dial(t, a, "a"), dial(t, b, "b")
	ina, inb := collect(ca), collect(cb)
	a.hub.Broadcast("status", "before")
	a.hub.SetState("k", "before")
	put(t, docs[0], "before", "before")
	eventually(t, "baseline", func() bool {
		v, _ := b.hub.GetState("k")
		return v == "before" && inb.has(`status:"before"`) && b.hub.Presence().Count() == 2 && has(docs, "before")()
	})

	// Broadcast from both nodes throughout.
	stop, finished := make(chan struct{}), make(chan struct{})
	var slowest time.Duration
	sent := 0
	go func() {
		defer close(finished)
		for ; ; sent++ {
			select {
			case <-stop:
				return
			case <-time.After(100 * time.Millisecond):
			}
			began := time.Now()
			a.hub.Broadcast("tickA", sent)
			b.hub.Broadcast("tickB", sent)
			slowest = max(slowest, time.Since(began))
		}
	}()
	time.Sleep(500 * time.Millisecond)

	began := time.Now()
	if failure == "pause" {
		docker(t, "pause", container)
		t.Cleanup(func() { _ = exec.Command("docker", "unpause", container).Run() })
	} else {
		docker(t, "restart", container)
	}

	// Writes and a join during the outage (a restart is already over, but the
	// hubs have not all noticed).
	a.hub.Broadcast("status", "during")
	a.hub.SetState("k", "during")
	put(t, docs[0], "during-a", "during-a")
	put(t, docs[1], "during-b", "during-b")
	joinStart := time.Now()
	cc := dial(t, a, "c")
	cc.expect(t, "status")
	t.Logf("%s: a client joined node a and got the latched message in %v", failure, time.Since(joinStart).Round(time.Millisecond))

	if failure == "pause" {
		for time.Since(began) < 5*time.Second {
			time.Sleep(500 * time.Millisecond)
		}
		t.Logf("pause: before unpause a degraded=%v b degraded=%v, b counts %d clients, b has latest status=%v",
			a.hub.BackplaneStatus().Degraded, b.hub.BackplaneStatus().Degraded, b.hub.Presence().Count(), inb.has(`status:"during"`))
		docker(t, "unpause", container)
	}
	back := time.Now()
	t.Logf("%s: server was unavailable for about %v", failure, back.Sub(began).Round(100*time.Millisecond))

	waiting := map[string]func() bool{
		"state on b":       func() bool { v, _ := b.hub.GetState("k"); return v == "during" },
		"latched on b":     func() bool { return inb.has(`status:"during"`) },
		"presence on a, b": func() bool { return a.hub.Presence().Count() == 3 && b.hub.Presence().Count() == 3 },
		"documents":        func() bool { return has(docs, "during-a", "during-b")() },
		"links healthy": func() bool {
			return !a.hub.BackplaneStatus().Degraded && !b.hub.BackplaneStatus().Degraded
		},
	}
	for deadline := time.Now().Add(45 * time.Second); len(waiting) > 0; time.Sleep(20 * time.Millisecond) {
		for what, ok := range waiting {
			if ok() {
				t.Logf("%s: %s correct %v after the server returned", failure, what, time.Since(back).Round(10*time.Millisecond))
				delete(waiting, what)
			}
		}
		if time.Now().After(deadline) {
			for what := range waiting {
				t.Errorf("%s never recovered", what)
			}
			break
		}
	}

	// A node started afterwards reads everything back from the server.
	n := start()
	late := dial(t, n, "late")
	if got := string(late.expect(t, "status").Data); got != `"during"` {
		t.Errorf("late node latched = %s", got)
	}
	eventually(t, "late node", func() bool {
		v, _ := n.hub.GetState("k")
		return v == "during" && n.hub.Presence().Count() == 4 && has(docs[2:], "before", "during-a", "during-b")()
	})

	time.Sleep(time.Second)
	close(stop)
	<-finished
	time.Sleep(time.Second)
	t.Logf("%s: %d ticks per node; a's client got %d own and %d of b's; b's client got %d own and %d of a's; dropped a=%d b=%d",
		failure, sent, ina.count("tickA:"), ina.count("tickB:"), inb.count("tickB:"), inb.count("tickA:"),
		a.hub.BackplaneStatus().Dropped, b.hub.BackplaneStatus().Dropped)
	t.Logf("%s: slowest pair of local broadcasts took %v", failure, slowest)
	if ina.count("tickA:") != sent || inb.count("tickB:") != sent {
		t.Error("a local broadcast was lost")
	}
	if slowest > 100*time.Millisecond {
		t.Errorf("a local broadcast stalled for %v", slowest)
	}
}
