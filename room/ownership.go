package room

import (
	"errors"
	"sync"
	"time"

	"m31labs.dev/gosx/room/wire"
)

// ErrOwnershipUnavailable indicates that another live owner holds the room lease.
var ErrOwnershipUnavailable = errors.New("room: ownership lease unavailable")

// OwnershipLease is a time-bounded, monotonically fenced room ownership claim.
// Epoch must be checked by storage or downstream systems before accepting writes.
type OwnershipLease struct {
	RoomCode  string    `json:"roomCode"`
	OwnerID   string    `json:"ownerId"`
	Epoch     uint64    `json:"epoch"`
	ExpiresAt time.Time `json:"expiresAt"`
}

// OwnershipStore atomically grants, renews, and releases room ownership leases.
// Implementations shared by multiple servers provide cross-process fencing.
type OwnershipStore interface {
	Acquire(roomCode, ownerID string, now time.Time, ttl time.Duration) (OwnershipLease, bool)
	Renew(lease OwnershipLease, now time.Time, ttl time.Duration) (OwnershipLease, bool)
	Release(lease OwnershipLease) bool
}

type ownershipRecord struct {
	ownerID string
	epoch   uint64
	expires time.Time
}

// InMemoryOwnershipStore is a process-local lease store. It is the default for
// Server instances, preserving the traditional single-node room behavior.
type InMemoryOwnershipStore struct {
	mu       sync.Mutex
	records  map[string]ownershipRecord
	listings map[string]listed
}

// NewInMemoryOwnershipStore returns an empty in-memory ownership store.
func NewInMemoryOwnershipStore() *InMemoryOwnershipStore {
	return &InMemoryOwnershipStore{records: make(map[string]ownershipRecord)}
}

// Acquire grants a new fenced epoch when no unexpired lease exists.
func (s *InMemoryOwnershipStore) Acquire(roomCode, ownerID string, now time.Time, ttl time.Duration) (OwnershipLease, bool) {
	if s == nil || roomCode == "" || ownerID == "" || ttl <= 0 {
		return OwnershipLease{}, false
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.records == nil {
		s.records = make(map[string]ownershipRecord)
	}
	current, exists := s.records[roomCode]
	if exists && now.Before(current.expires) {
		return OwnershipLease{}, false
	}
	current.epoch++
	if current.epoch == 0 { // Keep zero reserved for invalid leases on overflow.
		current.epoch++
	}
	current.ownerID, current.expires = ownerID, now.Add(ttl)
	s.records[roomCode] = current
	return OwnershipLease{RoomCode: roomCode, OwnerID: ownerID, Epoch: current.epoch, ExpiresAt: current.expires}, true
}

// Renew extends a lease only if its owner and epoch remain current and unexpired.
func (s *InMemoryOwnershipStore) Renew(lease OwnershipLease, now time.Time, ttl time.Duration) (OwnershipLease, bool) {
	if s == nil || lease.RoomCode == "" || lease.OwnerID == "" || lease.Epoch == 0 || ttl <= 0 {
		return OwnershipLease{}, false
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	current, ok := s.records[lease.RoomCode]
	if !ok || current.ownerID != lease.OwnerID || current.epoch != lease.Epoch || !now.Before(current.expires) {
		return OwnershipLease{}, false
	}
	current.expires = now.Add(ttl)
	s.records[lease.RoomCode] = current
	lease.ExpiresAt = current.expires
	return lease, true
}

// Release drops only the exact current lease, so stale owners cannot release a
// successor's lease.
func (s *InMemoryOwnershipStore) Release(lease OwnershipLease) bool {
	if s == nil || lease.RoomCode == "" || lease.OwnerID == "" || lease.Epoch == 0 {
		return false
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	current, ok := s.records[lease.RoomCode]
	if !ok || current.ownerID != lease.OwnerID || current.epoch != lease.Epoch {
		return false
	}
	current.ownerID = ""
	current.expires = time.Time{}
	s.records[lease.RoomCode] = current
	return true
}

// HandoffSnapshot is the transferable authoritative checkpoint for a room.
// Simulation is supplied by the mode's Snapshot method; receivers construct a
// matching simulation from the room seed before applying it. Lease fencing
// prevents a receiver from accepting snapshots from an obsolete owner epoch.
type HandoffSnapshot struct {
	RoomCode   string         `json:"roomCode"`
	Mode       string         `json:"mode"`
	Seed       uint64         `json:"seed"`
	Tick       uint64         `json:"tick"`
	Phase      Phase          `json:"phase"`
	Epoch      uint64         `json:"epoch"`
	Lease      OwnershipLease `json:"lease"`
	Simulation []byte         `json:"simulation"`
	Keyframe   []byte         `json:"keyframe,omitempty"`
	Results    []byte         `json:"results,omitempty"`
}

// Valid reports whether the checkpoint carries a valid matching ownership fence.
func (s HandoffSnapshot) Valid() bool {
	return s.RoomCode != "" && s.RoomCode == s.Lease.RoomCode && s.Lease.OwnerID != "" && s.Lease.Epoch != 0
}

// AcceptHandoff reports whether a candidate checkpoint supersedes the current
// one. Higher lease epochs fence older owners; within an epoch ticks cannot move
// backwards. The same epoch is acceptable only from the same owner.
func AcceptHandoff(current, candidate HandoffSnapshot) bool {
	if !candidate.Valid() {
		return false
	}
	if !current.Valid() {
		return true
	}
	if current.RoomCode != candidate.RoomCode || candidate.Lease.Epoch < current.Lease.Epoch {
		return false
	}
	if candidate.Lease.Epoch > current.Lease.Epoch {
		return true
	}
	return candidate.Lease.OwnerID == current.Lease.OwnerID && candidate.Tick >= current.Tick
}

// Ownership returns the current local lease for this room, if one is held.
func (r *Room) Ownership() (OwnershipLease, bool) {
	if r == nil {
		return OwnershipLease{}, false
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.ownerLease.Epoch == 0 || r.ownershipLost {
		return OwnershipLease{}, false
	}
	return r.ownerLease, true
}

// HandoffSnapshot returns a deep-copied checkpoint suitable for transfer to a
// new owner. The lease is included so receivers can enforce the fencing epoch.
func (r *Room) HandoffSnapshot() (HandoffSnapshot, bool) {
	if r == nil {
		return HandoffSnapshot{}, false
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.closed || r.ownerLease.Epoch == 0 || r.ownershipLost || r.sim == nil {
		return HandoffSnapshot{}, false
	}
	return HandoffSnapshot{
		RoomCode: r.code, Mode: r.mode.Name, Seed: r.seed, Tick: r.tick,
		Phase: Phase(r.phase), Epoch: r.epoch, Lease: r.ownerLease,
		Simulation: append([]byte(nil), r.sim.Snapshot()...),
		Keyframe:   append([]byte(nil), r.keyframe...), Results: append([]byte(nil), r.results...),
	}, true
}

// RenewOwnership renews the current lease or permanently fences this room from
// further simulation advancement if another owner has acquired a newer epoch.
// With a shared store it waits for the store, without holding the room.
func (r *Room) RenewOwnership(now time.Time) bool {
	if r == nil || r.srv == nil || r.srv.ownership == nil {
		return false
	}
	r.mu.Lock()
	if !r.srv.renewsInBackground() {
		defer r.mu.Unlock()
		return r.renewOwnershipLocked(now)
	}
	held, lost := r.ownerLease, r.ownershipLost
	r.mu.Unlock()
	if held.Epoch == 0 || lost {
		return false
	}
	lease, ok := r.srv.ownership.Renew(held, now, r.srv.cfg.OwnershipLeaseTTL)
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.ownerLease.Epoch != held.Epoch {
		return false // closed meanwhile
	}
	if !ok {
		r.ownershipLost = true
		return false
	}
	r.ownerLease = lease
	return true
}

// renewsInBackground reports a store that servers share over a network: a
// RoomDirectory other than the in-memory one. Any other OwnershipStore is
// called where it always was, on the caller's goroutine.
func (s *Server) renewsInBackground() bool {
	_, local := s.ownership.(*InMemoryOwnershipStore)
	return s.directory != nil && !local
}

// keepOwnershipLocked runs on every advance. A store that is not shared over a
// network renews at once. A shared store is renewed in the background when a third of the lease
// has passed, so the room never waits for the network; the room stops when the
// lease it holds expires.
func (r *Room) keepOwnershipLocked(now time.Time) bool {
	if !r.srv.renewsInBackground() {
		return r.renewOwnershipLocked(now)
	}
	if r.ownerLease.Epoch == 0 || r.ownershipLost {
		return false
	}
	if !now.Before(r.ownerLease.ExpiresAt) {
		r.ownershipLost = true
		return false
	}
	ttl := r.srv.cfg.OwnershipLeaseTTL
	if !r.renewing && r.ownerLease.ExpiresAt.Sub(now) <= ttl*2/3 {
		r.renewing = true
		go r.renewRemote(r.ownerLease, ttl)
	}
	return true
}

func (r *Room) renewRemote(held OwnershipLease, ttl time.Duration) {
	lease, ok := r.srv.ownership.Renew(held, time.Now(), ttl)
	r.mu.Lock()
	defer r.unlock()
	r.renewing = false
	switch {
	case r.closed || r.ownerLease.Epoch != held.Epoch:
	case ok:
		r.ownerLease = lease
	default:
		r.ownershipLost = true
		r.closeLocked(wire.CloseInternalError, "room ownership lease lost")
	}
}

func (r *Room) renewOwnershipLocked(now time.Time) bool {
	if r.ownerLease.Epoch == 0 || r.ownershipLost {
		return false
	}
	lease, ok := r.srv.ownership.Renew(r.ownerLease, now, r.srv.cfg.OwnershipLeaseTTL)
	if !ok {
		r.ownershipLost = true
		return false
	}
	r.ownerLease = lease
	return true
}
