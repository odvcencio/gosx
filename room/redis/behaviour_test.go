package redis

// Regression tests from the reviews of behaviour across servers and of the
// documented contract.

import (
	"testing"
	"time"

	goredis "github.com/redis/go-redis/v9"
)

// Redis restarted from a snapshot: the owner key has expired, the epoch key,
// kept far longer, is back.
func TestLeaseSurvivesRestartFromSnapshot(t *testing.T) {
	server := testRedis(t)
	c := goredis.NewClient(&goredis.Options{Addr: server.addr})
	defer c.Close()
	prefix := server.prefix("gosx:snap")
	store := NewOwnershipStore(c, Options{Prefix: prefix})
	now := time.Now()
	lease, ok := store.Acquire("ABCDE", "a", now, time.Minute)
	if !ok {
		t.Fatal("no lease")
	}
	lose := func() {
		if err := c.Del(t.Context(), prefix+":room:{ABCDE}:owner").Err(); err != nil {
			t.Fatal(err)
		}
	}
	lose()
	if _, ok := store.Renew(lease, now, time.Minute); !ok {
		t.Fatal("the owner lost a lease nobody else claimed")
	}
	if !store.Release(lease) {
		t.Fatal("release failed")
	}
	if _, ok := store.Renew(lease, now, time.Minute); ok {
		t.Fatal("a released lease was restored")
	}
	second, ok := store.Acquire("ABCDE", "b", now, time.Minute)
	if !ok {
		t.Fatal("no successor")
	}
	lose()
	if _, ok := store.Renew(lease, now, time.Minute); ok {
		t.Fatal("an older owner took the room back from its successor")
	}
	if _, ok := store.Renew(second, now, time.Minute); !ok {
		t.Fatal("the successor lost its lease")
	}
}
