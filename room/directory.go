package room

import (
	"slices"
	"time"
)

// Listing is what a node advertises about one of its rooms.
type Listing struct {
	Info    Info   `json:"info"`
	OwnerID string `json:"ownerId"`
	// NodeURL is Config.NodeURL of the owning server.
	NodeURL string `json:"nodeUrl"`
	// Score ranks the room for quick match; negative means not joinable.
	Score int `json:"score"`
	// Signature authenticates the code, owner and NodeURL with
	// Config.NodeSecret. A Server ignores listings that do not verify.
	Signature string `json:"signature,omitempty"`
}

// RoomDirectory is an OwnershipStore that also tells servers where rooms are.
// A Server whose OwnershipStore implements it finds rooms on other nodes.
// InMemoryOwnershipStore implements it for servers in one process, and
// m31labs.dev/gosx/room/redis for several servers.
type RoomDirectory interface {
	OwnershipStore
	// Owner returns the live lease on a room code. An error means the answer is
	// unknown, which is not the same as no lease.
	Owner(roomCode string, now time.Time) (OwnershipLease, bool, error)
	// Advertise publishes or refreshes a listing that expires after ttl.
	Advertise(listing Listing, ttl time.Duration) error
	// Withdraw removes ownerID's listing of a room.
	Withdraw(roomCode, ownerID string) error
	// Listing returns the live listing of one room.
	Listing(roomCode string) (Listing, bool, error)
	// Listings returns every live listing.
	Listings() ([]Listing, error)
}

var _ RoomDirectory = (*InMemoryOwnershipStore)(nil)

type listed struct {
	listing Listing
	expires time.Time
}

// Owner returns the live lease on roomCode.
func (s *InMemoryOwnershipStore) Owner(roomCode string, now time.Time) (OwnershipLease, bool, error) {
	if s == nil {
		return OwnershipLease{}, false, nil
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	r, ok := s.records[roomCode]
	if !ok || r.ownerID == "" || !now.Before(r.expires) {
		return OwnershipLease{}, false, nil
	}
	return OwnershipLease{RoomCode: roomCode, OwnerID: r.ownerID, Epoch: r.epoch, ExpiresAt: r.expires}, true, nil
}

// Advertise stores listing until ttl passes.
func (s *InMemoryOwnershipStore) Advertise(listing Listing, ttl time.Duration) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.listings == nil {
		s.listings = make(map[string]listed)
	}
	s.listings[listing.Info.Code] = listed{listing: listing, expires: time.Now().Add(ttl)}
	return nil
}

// Withdraw removes ownerID's listing of roomCode.
func (s *InMemoryOwnershipStore) Withdraw(roomCode, ownerID string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.listings[roomCode].listing.OwnerID == ownerID {
		delete(s.listings, roomCode)
	}
	return nil
}

// Listing returns the live listing of roomCode.
func (s *InMemoryOwnershipStore) Listing(roomCode string) (Listing, bool, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	l, ok := s.listings[roomCode]
	if !ok || !time.Now().Before(l.expires) {
		return Listing{}, false, nil
	}
	return l.listing, true, nil
}

// Listings returns every live listing, ordered by room code.
func (s *InMemoryOwnershipStore) Listings() ([]Listing, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	now := time.Now()
	codes := make([]string, 0, len(s.listings))
	for code, l := range s.listings {
		if now.Before(l.expires) {
			codes = append(codes, code)
		} else {
			delete(s.listings, code)
		}
	}
	slices.Sort(codes)
	out := make([]Listing, len(codes))
	for i, code := range codes {
		out[i] = s.listings[code].listing
	}
	return out, nil
}
