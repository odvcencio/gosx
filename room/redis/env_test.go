package redis

// Tests run against miniredis, or against the server at GOSX_TEST_REDIS with a
// key prefix of their own.

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"os"
	"testing"
	"time"

	"github.com/alicebob/miniredis/v2"
	goredis "github.com/redis/go-redis/v9"
)

type testServer struct {
	addr   string
	mini   *miniredis.Miniredis // nil with a real server
	suffix string
}

func testRedis(t *testing.T) testServer {
	t.Helper()
	addr := os.Getenv("GOSX_TEST_REDIS")
	if addr == "" {
		mini := miniredis.RunT(t)
		return testServer{addr: mini.Addr(), mini: mini}
	}
	var id [6]byte
	_, _ = rand.Read(id[:])
	s := testServer{addr: addr, suffix: ":" + hex.EncodeToString(id[:])}
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		c := goredis.NewClient(&goredis.Options{Addr: addr})
		defer c.Close()
		keys := c.Scan(ctx, 0, "*"+s.suffix+"*", 100).Iterator()
		for keys.Next(ctx) {
			c.Del(ctx, keys.Val())
		}
	})
	return s
}

// prefix keeps one test's keys apart from every other's.
func (s testServer) prefix(base string) string { return base + s.suffix }

// advance moves key expiry forward by d.
func (s testServer) advance(d time.Duration) {
	if s.mini != nil {
		s.mini.FastForward(d)
		return
	}
	time.Sleep(d)
}

// needMini skips the rest of a test that only miniredis can drive.
func (s testServer) needMini(t *testing.T, reason string) *miniredis.Miniredis {
	t.Helper()
	if s.mini == nil {
		t.Skip("needs miniredis: " + reason)
	}
	return s.mini
}
