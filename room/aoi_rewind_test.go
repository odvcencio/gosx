package room

import (
	"encoding/binary"
	"math"
	"sync"
	"testing"
	"time"

	"m31labs.dev/gosx/room/mode"
	"m31labs.dev/gosx/room/wire"
	"m31labs.dev/gosx/sim"
)

func TestSpatialAOIGridAndPriorityAccumulator(t *testing.T) {
	aoi := NewSpatialAOI(AOIConfig{
		Enabled:    true,
		CellSize:   10,
		Radius:     50,
		ByteBudget: 64, // Fits 2 entities of 32 bytes each per snapshot.
	})

	entities := []AOIEntity{
		{ID: 1, Pos: [3]float64{5, 0, 0}, Priority: 2.0, ByteSize: 32},   // near, high prio
		{ID: 2, Pos: [3]float64{10, 0, 0}, Priority: 1.5, ByteSize: 32},  // near, medium prio
		{ID: 3, Pos: [3]float64{15, 0, 0}, Priority: 0.9, ByteSize: 32},  // near, lower prio (should accumulate!)
		{ID: 4, Pos: [3]float64{200, 0, 0}, Priority: 9.0, ByteSize: 32}, // outside AOI radius -> culled
	}
	aoi.UpdateEntities(entities)

	obs := [3]float64{0, 0, 0}
	seenIDs := map[uint32]int{}
	var buf []AOIEntity

	// Run 5 snapshots: entity 4 must never be sent; entities 1, 2, 3 must ALL get
	// replicated across ticks thanks to priority accumulation despite budget=2/tick.
	for snap := 0; snap < 5; snap++ {
		sel, usedBytes, culled, deferred := aoi.SelectForObserver("client-a", obs, buf[:0])
		buf = sel
		if culled != 1 {
			t.Fatalf("snap %d: culled = %d, want 1", snap, culled)
		}
		if usedBytes > 64 {
			t.Fatalf("snap %d: usedBytes = %d exceeds budget 64", snap, usedBytes)
		}
		if len(sel) != 2 || deferred != 1 {
			t.Fatalf("snap %d: selected=%d deferred=%d, want 2 and 1", snap, len(sel), deferred)
		}
		for _, e := range sel {
			if e.ID == 4 {
				t.Fatalf("out-of-range entity 4 was replicated")
			}
			seenIDs[e.ID]++
		}
	}

	if seenIDs[1] == 0 || seenIDs[2] == 0 || seenIDs[3] == 0 {
		t.Fatalf("priority accumulator starved an in-range entity: counts=%v", seenIDs)
	}
}

type spatialSim struct {
	tick     uint64
	entities []AOIEntity
	obs      map[int][3]float64
	buf      []byte
}

func (s *spatialSim) Tick(map[string]sim.Input) {
	s.tick++
}
func (s *spatialSim) Snapshot() []byte {
	s.buf = binary.LittleEndian.AppendUint64(s.buf[:0], s.tick)
	return s.buf
}
func (s *spatialSim) Restore(b []byte) {
	if len(b) >= 8 {
		s.tick = binary.LittleEndian.Uint64(b)
	}
}
func (s *spatialSim) State() []byte                { return s.Snapshot() }
func (s *spatialSim) SpatialEntities() []AOIEntity { return s.entities }
func (s *spatialSim) ObserverPosition(seat int) ([3]float64, bool) {
	p, ok := s.obs[seat]
	return p, ok
}

func TestRoomSnapshotSpatialAOIIntegration(t *testing.T) {
	worldSim := &spatialSim{
		entities: []AOIEntity{
			{ID: 10, Pos: [3]float64{2, 0, 0}, Priority: 2.0, ByteSize: 32, Payload: []byte("near")},
			{ID: 11, Pos: [3]float64{500, 0, 0}, Priority: 5.0, ByteSize: 32, Payload: []byte("far")},
		},
		obs: map[int][3]float64{
			0: {0, 0, 0},
		},
	}
	m := mode.Mode{
		Name: "spatial", Seats: 1, TickRate: 20, InputSize: 4, Countdown: -1,
		NewSim: func(uint64) sim.Simulation { return worldSim },
	}
	srv, clk := manualServer(t, Config{
		Modes: []mode.Mode{m},
		AOI: AOIConfig{
			Enabled:    true,
			CellSize:   16,
			Radius:     32,
			ByteBudget: 128,
		},
	})
	p := connect(t, srv, JoinRequest{Mode: "spatial", Name: "alice"})
	advance(srv, clk, 100*time.Millisecond)

	var aoiDecoded []AOIEntity
	p.conn.Poll(func(f []byte) {
		if len(f) >= 2 && f[0] == wire.Prefix && wire.Kind(f[1]) == KindAOISnapshot {
			_, ents, err := DecodeAOISnapshot(f)
			if err != nil {
				t.Fatalf("DecodeAOISnapshot: %v", err)
			}
			aoiDecoded = ents
		}
	})
	if len(aoiDecoded) != 1 || aoiDecoded[0].ID != 10 {
		t.Fatalf("expected only near entity 10 via AOI snapshot, got %+v", aoiDecoded)
	}
}

func TestHitboxRewindRingBufferAndCapsuleRaycast(t *testing.T) {
	rb := NewHitboxRewindBuffer(RewindConfig{
		Capacity:       8,
		MaxRewindTicks: 5,
	})

	// Move target entity along +X: x = float64(tick).
	for tick := uint64(1); tick <= 12; tick++ {
		x := float64(tick)
		rb.RecordPose(tick,
			EntityPose{
				EntityID: 1, // shooter
				Position: [3]float64{0, 0, 0},
				Capsules: []HitboxCapsule{{PartID: 1, A: [3]float64{0, 0, 0}, B: [3]float64{0, 1.8, 0}, Radius: 0.4}},
			},
			EntityPose{
				EntityID: 2, // moving target
				Position: [3]float64{x, 0, 0},
				Capsules: []HitboxCapsule{{PartID: 2, A: [3]float64{x, 0, 0}, B: [3]float64{x, 1.8, 0}, Radius: 0.5}},
			},
		)
	}

	if rb.Len() != 8 {
		t.Fatalf("ring len = %d, want 8", rb.Len())
	}
	if old, ok := rb.OldestTick(); !ok || old != 5 {
		t.Fatalf("oldest tick = %d (ok=%v), want 5", old, ok)
	}
	if latest, ok := rb.LatestTick(); !ok || latest != 12 {
		t.Fatalf("latest tick = %d (ok=%v), want 12", latest, ok)
	}

	// At tick 12 target is at x=12, so a ray aimed at x=9 misses at tick 12.
	if hit, ok := rb.RewindRaycast(12, [3]float64{9, 1.0, -5}, [3]float64{0, 0, 1}, 20, 1); ok || hit.Hit {
		t.Fatalf("expected miss at current tick 12, got %+v", hit)
	}

	// Rewinding to compensated tick 9 hits target entity 2 at x=9.
	hit, ok := rb.RewindRaycast(9, [3]float64{9, 1.0, -5}, [3]float64{0, 0, 1}, 20, 1)
	if !ok || !hit.Hit || hit.EntityID != 2 || hit.PartID != 2 {
		t.Fatalf("expected rewind hit on entity 2 at tick 9, got %+v (ok=%v)", hit, ok)
	}
	if math.Abs(hit.Distance-4.5) > 1e-6 || math.Abs(hit.Point[2]-(-0.5)) > 1e-6 {
		t.Fatalf("unexpected hit distance/point: %+v", hit)
	}

	// Fractional tick 9.5 interpolates target to x=9.5.
	fracHit, ok := rb.RewindRaycast(9.5, [3]float64{9.5, 1.0, -5}, [3]float64{0, 0, 1}, 20, 1)
	if !ok || fracHit.EntityID != 2 || math.Abs(fracHit.Distance-4.5) > 1e-6 {
		t.Fatalf("expected fractional rewind hit at x=9.5, got %+v (ok=%v)", fracHit, ok)
	}

	// Spherical endcap hit above the top endpoint (y=2.1, within radius 0.5 of B.y=1.8).
	capHit, ok := rb.RewindRaycast(10, [3]float64{10, 2.1, -5}, [3]float64{0, 0, 1}, 20, 1)
	if !ok || capHit.EntityID != 2 || math.Abs(capHit.Distance-4.6) > 1e-6 {
		t.Fatalf("expected endcap hit at y=2.1, got %+v (ok=%v)", capHit, ok)
	}

	// MaxRewindTicks=5 clamps tick 1 -> tick 7 (newest 12 - 5 = 7).
	clampedHit, ok := rb.RewindRaycast(1, [3]float64{7, 1.0, -5}, [3]float64{0, 0, 1}, 20, 1)
	if !ok || clampedHit.Tick != 7 {
		t.Fatalf("expected rewind tick clamped to 7, got %+v (ok=%v)", clampedHit, ok)
	}

	// Concurrent reads and writes must pass -race cleanly.
	var wg sync.WaitGroup
	wg.Add(2)
	go func() {
		defer wg.Done()
		for tick := uint64(13); tick <= 60; tick++ {
			rb.RecordCapsules(tick, 2, [3]float64{float64(tick), 0, 0}, HitboxCapsule{PartID: 2, A: [3]float64{float64(tick), 0, 0}, B: [3]float64{float64(tick), 1.8, 0}, Radius: 0.5})
		}
	}()
	go func() {
		defer wg.Done()
		for i := 0; i < 100; i++ {
			latest, _ := rb.LatestTick()
			rb.RewindRaycast(float64(latest), [3]float64{float64(latest), 1.0, -5}, [3]float64{0, 0, 1}, 20, 1)
		}
	}()
	wg.Wait()
}

func TestSpatialAOILargeRadiusBoundaryOverflowAndByteSize(t *testing.T) {
	aoi := NewSpatialAOI(AOIConfig{
		Enabled:    true,
		CellSize:   10,
		Radius:     30,
		ByteBudget: 128,
	})
	// Entity center at x=45 is outside observer radius 30, but entity radius 20
	// touches the observer's AOI sphere (30 + 20 = 50 >= 45) across cells.
	aoi.UpdateEntities([]AOIEntity{
		{ID: 1, Pos: [3]float64{45, 0, 0}, Radius: 20, Payload: []byte("abc")},
		{ID: 2, Pos: [3]float64{1e9, 0, 0}, Radius: 1},
	})
	sel, usedBytes, culled, _ := aoi.SelectForObserver("c1", [3]float64{0, 0, 0}, nil)
	if len(sel) != 1 || sel[0].ID != 1 || culled != 1 {
		t.Fatalf("large-radius cell boundary missed entity: sel=%+v culled=%d", sel, culled)
	}
	wantBytes := len(EncodeAOISnapshot(1, sel, nil)) - len(EncodeAOISnapshot(1, nil, nil))
	if usedBytes != wantBytes {
		t.Fatalf("usedBytes = %d, want exact wire entity size %d", usedBytes, wantBytes)
	}

	// Extreme observer coordinate clamping near MaxInt32 must terminate cleanly.
	_, _, _, _ = aoi.SelectForObserver("c1", [3]float64{math.MaxFloat32, math.MaxFloat32, 0}, nil)
	// Clearing entities must prune stale occupied grid buckets.
	aoi.UpdateEntities(nil)
	if len(aoi.grid) != 0 {
		t.Fatalf("grid buckets = %d, want 0 after clear", len(aoi.grid))
	}
}

func TestRoomSetAOIConfigDisabledAndNoDoubleBroadcast(t *testing.T) {
	worldSim := &spatialSim{
		entities: []AOIEntity{{ID: 10, Pos: [3]float64{1, 0, 0}, Payload: []byte("ok")}},
		obs:      map[int][3]float64{0: {0, 0, 0}},
	}
	m := mode.Mode{
		Name: "spatial", Seats: 1, TickRate: 20, InputSize: 4, Countdown: -1,
		NewSim: func(uint64) sim.Simulation { return worldSim },
	}
	srv, clk := manualServer(t, Config{
		Modes: []mode.Mode{m},
		AOI:   AOIConfig{Enabled: true, CellSize: 16, Radius: 32, ByteBudget: 128},
	})
	p := connect(t, srv, JoinRequest{Mode: "spatial", Name: "alice"})
	advance(srv, clk, 100*time.Millisecond)

	var gotKeyframeAfterAOI bool
	var gotAOI bool
	p.conn.Poll(func(f []byte) {
		k, ok := wire.KindOf(f)
		if !ok {
			t.Fatalf("wire.KindOf rejected frame prefix/kind %v", f[:min(len(f), 2)])
		}
		if k == KindAOISnapshot {
			gotAOI = true
		}
		if k == wire.KindKeyframe || k == wire.KindDelta {
			gotKeyframeAfterAOI = true
		}
	})
	if !gotAOI {
		t.Fatal("expected AOI snapshot frame")
	}
	if !gotKeyframeAfterAOI {
		t.Fatal("expected authoritative Keyframe/Delta alongside supplemental AOISnapshot so netsync sets haveAuth")
	}

	// Explicitly disabling AOI must stick across subsequent snapshots.
	rm, ok := srv.Room(p.welcome.Code)
	if !ok {
		t.Fatal("missing room")
	}
	rm.SetAOIConfig(AOIConfig{Enabled: false, ByteBudget: 128})
	advance(srv, clk, 100*time.Millisecond)
	var aoiWhileDisabled, keyWhileDisabled bool
	p.conn.Poll(func(f []byte) {
		k, _ := wire.KindOf(f)
		if k == KindAOISnapshot {
			aoiWhileDisabled = true
		}
		if k == wire.KindKeyframe || k == wire.KindDelta {
			keyWhileDisabled = true
		}
	})
	if aoiWhileDisabled || !keyWhileDisabled {
		t.Fatalf("disabled AOI mismatch: aoi=%v full=%v", aoiWhileDisabled, keyWhileDisabled)
	}
}

func TestHitboxRewindWindowPartIDAndShortCapsule(t *testing.T) {
	// Window clamping must not reuse stale poses older than MaxRewindTicks.
	rb := NewHitboxRewindBuffer(RewindConfig{Capacity: 8, MaxRewindTicks: 5})
	rb.RecordPose(1, EntityPose{
		EntityID: 7,
		Position: [3]float64{0, 0, 0},
		Capsules: []HitboxCapsule{{PartID: 1, A: [3]float64{0, 0, 0}, B: [3]float64{0, 1, 0}, Radius: 0.5}},
	})
	rb.RecordPose(100, EntityPose{
		EntityID: 8,
		Position: [3]float64{10, 0, 0},
		Capsules: []HitboxCapsule{{PartID: 1, A: [3]float64{10, 0, 0}, B: [3]float64{10, 1, 0}, Radius: 0.5}},
	})
	if _, ok := rb.PoseAt(1, 7); ok {
		t.Fatal("stale entity pose from tick 1 leaked past MaxRewindTicks=5 at tick 100")
	}

	// PartID lookup must work regardless of slice order.
	rbOrder := NewHitboxRewindBuffer(RewindConfig{Capacity: 4, MaxRewindTicks: 10})
	rbOrder.RecordPose(1, EntityPose{
		EntityID: 3,
		Capsules: []HitboxCapsule{
			{PartID: 10, A: [3]float64{0, 0, 0}, B: [3]float64{0, 1, 0}, Radius: 0.5},
			{PartID: 20, A: [3]float64{10, 0, 0}, B: [3]float64{10, 1, 0}, Radius: 0.5},
		},
	})
	rbOrder.RecordPose(2, EntityPose{
		EntityID: 3,
		Capsules: []HitboxCapsule{
			{PartID: 20, A: [3]float64{12, 0, 0}, B: [3]float64{12, 1, 0}, Radius: 0.5},
			{PartID: 10, A: [3]float64{2, 0, 0}, B: [3]float64{2, 1, 0}, Radius: 0.5},
		},
	})
	p, ok := rbOrder.PoseAt(1.5, 3)
	if !ok || math.Abs(p.Capsules[0].A[0]-1.0) > 1e-6 || math.Abs(p.Capsules[1].A[0]-11.0) > 1e-6 {
		t.Fatalf("PartID interpolation mismatch: %+v (ok=%v)", p.Capsules, ok)
	}

	// Very short non-degenerate capsule (length 0.01 -> abLenSq^2 = 1e-8) must still hit cylinder wall cleanly.
	rbShort := NewHitboxRewindBuffer(RewindConfig{Capacity: 4, MaxRewindTicks: 10})
	rbShort.RecordPose(1, EntityPose{
		EntityID: 9,
		Capsules: []HitboxCapsule{{PartID: 1, A: [3]float64{0, 0, 0}, B: [3]float64{0, 0.01, 0}, Radius: 0.2}},
	})
	hit, ok := rbShort.RewindRaycast(1, [3]float64{0, 0.005, -2}, [3]float64{0, 0, 1}, 10, 0)
	if !ok || !hit.Hit || math.Abs(hit.Distance-1.8) > 1e-6 {
		t.Fatalf("short capsule side hit failed: %+v (ok=%v)", hit, ok)
	}
}
