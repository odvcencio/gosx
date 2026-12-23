package hub

import (
	"context"
	"runtime"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"m31labs.dev/gosx/crdt"
	crdtsync "m31labs.dev/gosx/crdt/sync"
)

// digestCounter counts the digest rounds published for one document and notes
// whether a change to it that depends on an oversized one was published.
type digestCounter struct {
	Backplane
	digests *atomic.Int64
}

func (d digestCounter) Publish(ctx context.Context, channel string, env Envelope) error {
	if env.Kind == EnvelopeSync && env.Key == "big" && env.To == "" {
		d.digests.Add(1)
	}
	return d.Backplane.Publish(ctx, channel, env)
}

type oversizeCluster struct {
	t          *testing.T
	hubs       []*Hub
	big, small []*crdt.Doc
	digests    atomic.Int64
}

func newOversizeCluster(t *testing.T, nodes int) *oversizeCluster {
	c := &oversizeCluster{t: t}
	shared := digestCounter{NewMemoryBackplane(), &c.digests}
	for range nodes {
		h, big, small := New("shared"), crdt.NewDoc(), crdt.NewDoc()
		h.SyncDoc("big", big)
		h.SyncDoc("small", small)
		if err := h.UseBackplane(shared, BackplaneOptions{PresenceTTL: 600 * time.Millisecond}); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = h.Close(context.Background()) })
		c.hubs, c.big, c.small = append(c.hubs, h), append(c.big, big), append(c.small, small)
	}
	return c
}

func (c *oversizeCluster) put(doc *crdt.Doc, key, value string) {
	c.t.Helper()
	if err := doc.Put(crdt.Root, crdt.Prop(key), crdt.StringValue(value)); err != nil {
		c.t.Fatal(err)
	}
	if _, err := doc.Commit(key); err != nil {
		c.t.Fatal(err)
	}
}

func (c *oversizeCluster) wait(what string, done func() bool) {
	c.t.Helper()
	for end := time.Now().Add(time.Minute); !done(); time.Sleep(5 * time.Millisecond) {
		if time.Now().After(end) {
			c.t.Fatal("timed out waiting for " + what)
		}
	}
}

// rounds waits until every node has sent n more digests.
func (c *oversizeCluster) rounds(n int) {
	end := c.digests.Load() + int64(n*len(c.hubs))
	c.wait("digest rounds", func() bool { return c.digests.Load() >= end })
}

// describe returns what a sync message says about doc: its heads and its filter.
func (c *oversizeCluster) describe(doc *crdt.Doc, state *crdtsync.State) crdtsync.Message {
	c.t.Helper()
	data, _ := doc.GenerateSyncMessage(state)
	message, err := crdtsync.DecodeMessage(data)
	if err != nil {
		c.t.Fatal(err)
	}
	return message
}

// misleadFilter adds changes to the second node's document until its Bloom
// filter wrongly claims to hold the missing change. It returns when the first
// node has them all, because until then every digest is answered with the rest.
func (c *oversizeCluster) misleadFilter(missing [32]byte) {
	c.t.Helper()
	state := crdtsync.NewState()
	for i := range 5000 {
		c.put(c.big[1], "other", strconv.Itoa(i))
		if c.describe(c.big[1], state).Bloom.MaybeContains(missing) {
			c.wait("the changes of the second node", func() bool {
				value, _, _ := c.big[0].Lookup(crdt.Root, "other")
				return value.Str == strconv.Itoa(i)
			})
			return
		}
	}
	c.t.Fatal("no false positive in 5000 changes")
}

func has(doc *crdt.Doc, key string) bool {
	_, _, ok := doc.Lookup(crdt.Root, crdt.Prop(key))
	return ok
}

func TestRefusedChangeIsNotEncodedAgainForEveryDigest(t *testing.T) {
	for _, tc := range []struct {
		name     string
		nodes    int
		misleads bool // the other node's filter wrongly lists the refused change
	}{{"two nodes", 2, false}, {"four nodes", 4, false}, {"misleading filter", 2, true}} {
		t.Run(tc.name, func(t *testing.T) {
			nodes := tc.nodes
			c := newOversizeCluster(t, nodes)
			c.put(c.big[0], "before", "v")
			c.put(c.big[0], "huge", strings.Repeat("v", 9<<20))
			refused := c.describe(c.big[0], crdtsync.NewState()).Heads[0]
			c.put(c.big[0], "after", "v") // depends on huge
			c.put(c.big[1], "theirs", "v")
			c.wait("the independent changes", func() bool {
				return has(c.big[1], "before") && has(c.big[0], "theirs")
			})
			if tc.misleads {
				c.misleadFilter(refused)
			}
			c.wait("the refusal", func() bool { return c.hubs[0].BackplaneStatus().Dropped > 0 })
			c.rounds(3)

			var start, end runtime.MemStats
			runtime.ReadMemStats(&start)
			c.rounds(10)
			runtime.ReadMemStats(&end)
			// One encoding of the refused change allocates more than 12 MiB.
			allocated := (end.TotalAlloc - start.TotalAlloc) >> 20
			t.Logf("%d MiB allocated in ten rounds", allocated)
			if allocated > 12*uint64(nodes) {
				t.Errorf("%d MiB allocated in ten rounds", allocated)
			}

			sent := c.digests.Load()
			runtime.ReadMemStats(&start)
			c.put(c.small[0], "k", "v")
			c.wait("the other document", func() bool { return has(c.small[nodes-1], "k") })
			delay := (c.digests.Load() - sent) / int64(nodes)
			runtime.ReadMemStats(&end)
			t.Logf("%d MiB allocated while it was on the way", (end.TotalAlloc-start.TotalAlloc)>>20)
			t.Logf("small document arrived after %d rounds", delay)
			if delay > 1 {
				t.Errorf("the other document took %d rounds", delay)
			}
			if has(c.big[1], "huge") || has(c.big[1], "after") {
				t.Error("the refused change or its dependent crossed")
			}
		})
	}
}

// A node given the refused change by other means must still get what follows.
func TestNodeThatReplacesItsDocumentGetsLaterChanges(t *testing.T) {
	c := newOversizeCluster(t, 2)
	c.put(c.big[0], "huge", strings.Repeat("v", 9<<20))
	c.wait("the refusal", func() bool { return c.hubs[0].BackplaneStatus().Dropped > 0 })
	c.rounds(2)

	saved, err := c.big[0].Save()
	if err != nil {
		t.Fatal(err)
	}
	replaced, err := crdt.Load(saved)
	if err != nil {
		t.Fatal(err)
	}
	if err := replaced.RenewActor(); err != nil {
		t.Fatal(err)
	}
	c.hubs[1].SyncDoc("big", replaced)
	c.put(c.big[0], "later", "v")
	c.wait("the later change", func() bool { return has(replaced, "later") })
}
