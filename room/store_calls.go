package room

// Calls to a shared OwnershipStore reach the network. None of them runs under
// Server.mu or Room.mu, and callers wait for the less important ones only
// briefly.

import (
	"sync"
	"time"
)

// storeWait is how long a caller waits for an advertisement or a listing
// refresh before carrying on without it.
const storeWait = 200 * time.Millisecond

// spawn runs fn on a goroutine that Close waits for. It reports false, without
// running fn, once the server is closing. Do not call it with s.mu held.
func (s *Server) spawn(fn func()) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return false
	}
	s.wg.Add(1)
	go func() {
		defer s.wg.Done()
		fn()
	}()
	return true
}

// announceAndWait advertises a new room, so other nodes can find it by the
// time its first player hears the code, unless the store is slow.
func (s *Server) announceAndWait(r *Room) {
	if !s.advertises() {
		return
	}
	done := make(chan struct{})
	if !s.spawn(func() { defer close(done); s.announceRoom(r) }) {
		return
	}
	t := time.NewTimer(storeWait)
	defer t.Stop()
	select {
	case <-done:
	case <-t.C:
	}
}

func (s *Server) announceLater(r *Room) {
	if s.advertises() {
		s.spawn(func() { s.announceRoom(r) })
	}
}

// listingCache keeps the last answer of RoomDirectory.Listings.
type listingCache struct {
	mu      sync.Mutex
	list    []Listing
	fetched time.Time
	pending chan struct{} // closed when the running refresh ends
	started time.Time
}

// listings refreshes the cache, waiting at most storeWait from the start of
// the running refresh, and returns what it holds. While the store is slow,
// later callers do not wait at all.
func (s *Server) listings() []Listing {
	c := &s.cache
	c.mu.Lock()
	if c.pending == nil {
		done := make(chan struct{})
		if s.spawn(func() { s.refreshListings(done) }) {
			c.pending, c.started = done, time.Now()
		}
	}
	pending, wait := c.pending, time.Until(c.started.Add(storeWait))
	c.mu.Unlock()
	if pending != nil && wait > 0 {
		t := time.NewTimer(wait)
		defer t.Stop()
		select {
		case <-pending:
		case <-t.C:
		}
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if time.Since(c.fetched) > s.listingTTL() {
		return nil // too old to route by
	}
	return c.list
}

func (s *Server) refreshListings(done chan struct{}) {
	list, err := s.directory.Listings()
	if err != nil {
		s.cfg.Logf("room: list rooms of other nodes: %v", err)
	}
	c := &s.cache
	c.mu.Lock()
	defer c.mu.Unlock()
	if err == nil {
		c.list, c.fetched = list, time.Now()
	}
	c.pending = nil
	close(done)
}
