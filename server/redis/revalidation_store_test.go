package redis

import (
	"context"
	"strings"
	"testing"

	"github.com/alicebob/miniredis/v2"
	goredis "github.com/redis/go-redis/v9"
)

func TestRevalidationStoreSharesVersionsAcrossClients(t *testing.T) {
	mini := miniredis.RunT(t)
	clientA := goredis.NewClient(&goredis.Options{Addr: mini.Addr()})
	defer clientA.Close()
	clientB := goredis.NewClient(&goredis.Options{Addr: mini.Addr()})
	defer clientB.Close()

	storeA := NewRevalidationStore(clientA, Options{Prefix: "gosx:test"})
	storeB := NewRevalidationStore(clientB, Options{Prefix: "gosx:test"})

	pathVersion := storeA.RevalidatePath("/docs/getting-started")
	if pathVersion == 0 {
		t.Fatal("expected non-zero path version")
	}
	if got := storeB.PathVersion("/docs/getting-started/intro"); got != pathVersion {
		t.Fatalf("expected descendant path version %d, got %d", pathVersion, got)
	}
	if got := storeB.PathVersion("/docs"); got != 0 {
		t.Fatalf("expected parent path version to remain unchanged, got %d", got)
	}

	tagVersion := storeA.RevalidateTag("docs-pages")
	if tagVersion <= pathVersion {
		t.Fatalf("expected tag version to advance sequence past %d, got %d", pathVersion, tagVersion)
	}
	if got := storeB.TagVersion("docs-pages"); got != tagVersion {
		t.Fatalf("expected shared tag version %d, got %d", tagVersion, got)
	}

	rootVersion := storeB.RevalidatePath("/")
	if rootVersion <= tagVersion {
		t.Fatalf("expected root version to advance sequence past %d, got %d", tagVersion, rootVersion)
	}
	if got := storeA.PathVersion("/blog/post"); got != rootVersion {
		t.Fatalf("expected root path version %d, got %d", rootVersion, got)
	}
}

func TestReadyCheckPingsRedis(t *testing.T) {
	mini := miniredis.RunT(t)
	client := goredis.NewClient(&goredis.Options{Addr: mini.Addr()})
	defer client.Close()

	if err := ReadyCheck(client).CheckReady(context.Background()); err != nil {
		t.Fatalf("expected redis readiness check to pass, got %v", err)
	}

	mini.Close()
	if err := ReadyCheck(client).CheckReady(context.Background()); err == nil {
		t.Fatal("expected readiness check to fail after redis shutdown")
	}
}

// TestRevalidationKeysShareRedisClusterSlot guards the multi-key operations in
// RevalidatePath/RevalidateTag (the seq+target Lua script) and PathVersion (the
// ancestor MGET): on Redis Cluster every key in one operation must hash to the
// same slot or the server rejects it with CROSSSLOT. miniredis does not enforce
// slots, so this recomputes the slot (CRC16 of the hash tag, when present)
// exactly as a cluster does.
func TestRevalidationKeysShareRedisClusterSlot(t *testing.T) {
	for _, prefix := range []string{"", "gosx:test", "app{evil}"} {
		opts := Options{Prefix: prefix}.normalized()
		keys := []string{opts.revalidationSeqKey(), opts.revalidationTagKey("docs-pages")}
		for _, candidate := range pathCandidates("/news/item") {
			keys = append(keys, opts.revalidationPathKey(candidate))
		}
		slot := redisClusterSlot(keys[0])
		for _, key := range keys[1:] {
			if got := redisClusterSlot(key); got != slot {
				t.Fatalf("prefix %q: revalidation keys must share one cluster slot; %q hashes to %d, want %d (keys: %q)", prefix, key, got, slot, keys)
			}
		}
	}
}

// redisClusterSlot mirrors Redis Cluster key hashing: CRC16 (XMODEM) of the
// substring between the first '{' and the next '}' (the whole key when there is
// no such substring), modulo 16384.
func redisClusterSlot(key string) uint16 {
	tag := key
	if start := strings.Index(key, "{"); start >= 0 {
		if end := strings.Index(key[start+1:], "}"); end > 0 {
			tag = key[start+1 : start+1+end]
		}
	}
	var crc uint16
	for i := 0; i < len(tag); i++ {
		crc ^= uint16(tag[i]) << 8
		for j := 0; j < 8; j++ {
			if crc&0x8000 != 0 {
				crc = (crc << 1) ^ 0x1021
			} else {
				crc <<= 1
			}
		}
	}
	return crc % 16384
}
