package room

import (
	"context"
	"testing"
	"time"

	"m31labs.dev/gosx/room/mode"
	"m31labs.dev/gosx/sim"
)

func TestOwnershipLeaseEpochFencesStaleOwners(t *testing.T) {
	store := NewInMemoryOwnershipStore()
	now := time.Unix(100, 0)
	first, ok := store.Acquire("ABCD", "node-a", now, time.Second)
	if !ok || first.Epoch != 1 {
		t.Fatalf("first lease = %+v, ok=%v", first, ok)
	}
	if _, ok := store.Acquire("ABCD", "node-b", now.Add(time.Millisecond), time.Second); ok {
		t.Fatal("overlapping lease was granted")
	}
	if _, ok := store.Renew(first, now.Add(time.Second), time.Second); ok {
		t.Fatal("expired lease renewed")
	}
	second, ok := store.Acquire("ABCD", "node-b", now.Add(time.Second), time.Second)
	if !ok || second.Epoch <= first.Epoch {
		t.Fatalf("successor lease = %+v, ok=%v", second, ok)
	}
	if store.Release(first) {
		t.Fatal("stale owner released successor")
	}
	if renewed, ok := store.Renew(second, now.Add(time.Second), time.Second); !ok || renewed.ExpiresAt != now.Add(2*time.Second) {
		t.Fatalf("renewed lease = %+v, ok=%v", renewed, ok)
	}
}

func TestHandoffSnapshotEpochAndTickContract(t *testing.T) {
	lease := OwnershipLease{RoomCode: "ABCD", OwnerID: "node-a", Epoch: 3}
	current := HandoffSnapshot{RoomCode: "ABCD", Tick: 12, Lease: lease}
	candidate := current
	candidate.Tick = 13
	if !AcceptHandoff(current, candidate) {
		t.Fatal("newer same-owner tick was rejected")
	}
	candidate.Tick = 11
	if AcceptHandoff(current, candidate) {
		t.Fatal("older same-owner tick was accepted")
	}
	candidate.Lease.OwnerID = "node-b"
	candidate.Lease.Epoch++
	candidate.Tick = 1
	if !AcceptHandoff(current, candidate) {
		t.Fatal("higher owner epoch was rejected")
	}
	candidate.RoomCode = "WXYZ"
	if AcceptHandoff(current, candidate) {
		t.Fatal("cross-room handoff was accepted")
	}
}

func TestOwnershipHandoffDeepCopiesRoomState(t *testing.T) {
	sim := &spatialSim{}
	m := testMode(sim)
	srv, err := NewServer(Config{Modes: []mode.Mode{m}, Manual: true, OwnerID: "node-a"})
	if err != nil {
		t.Fatal(err)
	}
	defer srv.Close(context.Background())
	r, err := srv.Create(m.Name, false)
	if err != nil {
		t.Fatal(err)
	}
	r.mu.Lock()
	r.sim = m.NewSim(r.seed)
	r.mu.Unlock()
	snapshot, ok := r.HandoffSnapshot()
	if !ok || !snapshot.Valid() {
		t.Fatalf("snapshot = %+v, ok=%v", snapshot, ok)
	}
	snapshot.Simulation[0] = 1
	again, ok := r.HandoffSnapshot()
	if !ok || len(again.Simulation) == 0 || again.Simulation[0] == 1 {
		t.Fatal("handoff state was not deep-copied")
	}
	r.Close(1000, "done")
}

func testMode(s *spatialSim) mode.Mode {
	return mode.Mode{
		Name: "ownership-test", Seats: 1, TickRate: 20, InputSize: 4, Countdown: -1,
		NewSim: func(uint64) sim.Simulation { return s },
	}
}
