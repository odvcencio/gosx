package redis

import (
	"testing"
	"time"

	goredis "github.com/redis/go-redis/v9"
	"m31labs.dev/gosx/server"
)

func TestISRStorePersistsArtifactsAndStateAcrossClients(t *testing.T) {
	rs := testRedis(t)
	clientA := goredis.NewClient(&goredis.Options{Addr: rs.addr})
	defer clientA.Close()
	clientB := goredis.NewClient(&goredis.Options{Addr: rs.addr})
	defer clientB.Close()

	storeA := NewISRStore(clientA, Options{Prefix: rs.prefix("gosx:test")})
	storeB := NewISRStore(clientB, Options{Prefix: rs.prefix("gosx:test")})

	info, err := storeA.WriteArtifact("/app/dist/static", "/docs", "docs/index.html", []byte("<html>cached</html>"))
	if err != nil {
		t.Fatalf("write artifact: %v", err)
	}
	if info.ModTime.IsZero() {
		t.Fatal("expected artifact mod time")
	}

	stat, err := storeB.StatArtifact("/app/dist/static", "/docs", "docs/index.html")
	if err != nil {
		t.Fatalf("stat artifact: %v", err)
	}
	if !stat.ModTime.Equal(info.ModTime) {
		t.Fatalf("expected shared mod time %v, got %v", info.ModTime, stat.ModTime)
	}

	artifact, err := storeB.ReadArtifact("/app/dist/static", "/docs", "docs/index.html")
	if err != nil {
		t.Fatalf("read artifact: %v", err)
	}
	if got := string(artifact.Body); got != "<html>cached</html>" {
		t.Fatalf("unexpected artifact body %q", got)
	}

	fallback := time.Unix(1700000000, 0).UTC()
	state, err := storeA.LoadState("/app/dist", "/docs", fallback)
	if err != nil {
		t.Fatalf("load initial state: %v", err)
	}
	if !state.GeneratedAt.Equal(fallback) {
		t.Fatalf("expected fallback generatedAt %v, got %v", fallback, state.GeneratedAt)
	}

	state.PathVersion = 42
	state.TagVersions["docs-pages"] = 7
	if err := storeA.SaveState("/app/dist", "/docs", state); err != nil {
		t.Fatalf("save state: %v", err)
	}

	shared, err := storeB.LoadState("/app/dist", "/docs", time.Time{})
	if err != nil {
		t.Fatalf("load shared state: %v", err)
	}
	if shared.PathVersion != 42 || shared.TagVersions["docs-pages"] != 7 {
		t.Fatalf("unexpected shared state %+v", shared)
	}
}

func TestISRStoreRefreshLeaseIsDistributed(t *testing.T) {
	rs := testRedis(t)
	clientA := goredis.NewClient(&goredis.Options{Addr: rs.addr})
	defer clientA.Close()
	clientB := goredis.NewClient(&goredis.Options{Addr: rs.addr})
	defer clientB.Close()

	storeA := NewISRStore(clientA, Options{Prefix: rs.prefix("gosx:test")})
	storeB := NewISRStore(clientB, Options{Prefix: rs.prefix("gosx:test")})

	leaseA, acquired, err := storeA.AcquireRefresh("/app/dist", "/docs")
	if err != nil {
		t.Fatalf("acquire first lease: %v", err)
	}
	if !acquired || leaseA == nil {
		t.Fatal("expected first lease acquisition to succeed")
	}

	leaseB, acquired, err := storeB.AcquireRefresh("/app/dist", "/docs")
	if err != nil {
		t.Fatalf("acquire competing lease: %v", err)
	}
	if acquired || leaseB != nil {
		t.Fatal("expected competing lease acquisition to fail")
	}

	if err := leaseA.Release(); err != nil {
		t.Fatalf("release first lease: %v", err)
	}

	leaseB, acquired, err = storeB.AcquireRefresh("/app/dist", "/docs")
	if err != nil {
		t.Fatalf("acquire second lease: %v", err)
	}
	if !acquired || leaseB == nil {
		t.Fatal("expected lease acquisition after release to succeed")
	}
	if err := leaseB.Release(); err != nil {
		t.Fatalf("release second lease: %v", err)
	}
}

func TestISRStoreMissingArtifactReturnsNotFound(t *testing.T) {
	rs := testRedis(t)
	client := goredis.NewClient(&goredis.Options{Addr: rs.addr})
	defer client.Close()

	store := NewISRStore(client, Options{Prefix: rs.prefix("gosx:test")})
	if _, err := store.ReadArtifact("/app/dist/static", "/docs", "docs/index.html"); err != server.ErrISRArtifactNotFound {
		t.Fatalf("expected not found error, got %v", err)
	}
}

func TestISRPublishRejectsExpiredWriter(t *testing.T) {
	mini := testRedis(t).needMini(t, "moves the clock past the lock and artifact TTLs and reads keys directly")
	client := goredis.NewClient(&goredis.Options{Addr: mini.Addr()})
	defer client.Close()
	opts := Options{Prefix: "refresh", LockTTL: time.Second, ArtifactTTL: time.Minute, StateTTL: 2 * time.Minute}
	store := NewISRStore(client, opts)
	acquire := func() *refreshLease {
		t.Helper()
		l, won, err := store.AcquireRefresh("bundle", "/docs")
		if err != nil || !won {
			t.Fatalf("acquire = %v, %v", won, err)
		}
		return l.(*refreshLease)
	}
	old := acquire()
	mini.FastForward(2 * time.Second)
	fresh := acquire()
	state := server.ISRPageState{PathVersion: 7, TagVersions: map[string]uint64{"posts": 9}}
	info, err := fresh.PublishISR("static", "docs.html", []byte("new"), state)
	if err != nil {
		t.Fatal(err)
	}
	for _, held := range []bool{true, false} {
		if !held {
			if err := fresh.Release(); err != nil {
				t.Fatal(err)
			}
		}
		if _, err := old.PublishISR("static", "docs.html", []byte("old"), server.ISRPageState{}); err != errRefreshLeaseLost {
			t.Fatalf("successor held=%v, expired publication = %v", held, err)
		}
		if err := old.Release(); err != nil {
			t.Fatal(err)
		}
		if mini.Exists(fresh.key) != held {
			t.Fatalf("expired release changed successor lease, held=%v", held)
		}
		artifact, err := store.ReadArtifact("static", "/docs", "docs.html")
		if err != nil || string(artifact.Body) != "new" || !artifact.ModTime.Equal(info.ModTime) {
			t.Fatalf("artifact = %+v, %v", artifact, err)
		}
		got, err := store.LoadState("bundle", "/docs", time.Time{})
		if err != nil || got.PathVersion != 7 || got.TagVersions["posts"] != 9 || !got.GeneratedAt.Equal(info.ModTime) {
			t.Fatalf("state = %+v, %v", got, err)
		}
	}
	mini.FastForward(opts.ArtifactTTL)
	if _, err := store.ReadArtifact("static", "/docs", "docs.html"); err != server.ErrISRArtifactNotFound || !mini.Exists(fresh.stateKey) {
		t.Fatalf("artifact and state TTLs were not independent, err=%v", err)
	}
}

func TestISRPublicationUsesOneClusterSlot(t *testing.T) {
	store := NewISRStore(new(goredis.ClusterClient), Options{Prefix: "site"})
	opts := store.pageOptions("/docs")
	slot := redisClusterSlot(opts.isrLockKey("bundle", "/docs"))
	for _, key := range []string{
		opts.isrArtifactBodyKey("static", "/docs", "docs.html"),
		opts.isrArtifactMetaKey("static", "/docs", "docs.html"),
		opts.isrStateKey("bundle", "/docs"),
	} {
		if redisClusterSlot(key) != slot {
			t.Errorf("different slot for %s", key)
		}
	}
}

func TestISRPublicationPreservesExplicitClusterTag(t *testing.T) {
	store := NewISRStore(new(goredis.ClusterClient), Options{Prefix: "site{test}"})
	if got := store.pageOptions("/docs").Prefix; got != "site{test}" {
		t.Fatalf("changed explicit hash tag prefix to %q", got)
	}
}
