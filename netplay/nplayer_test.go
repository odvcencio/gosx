package netplay

import (
	"encoding/binary"
	"errors"
	"math/rand/v2"
	"testing"
	"time"
)

type arenaInput uint16

type arenaCodec struct{}

func (arenaCodec) Size() int                     { return 2 }
func (arenaCodec) Put(dst []byte, in arenaInput) { binary.LittleEndian.PutUint16(dst, uint16(in)) }
func (arenaCodec) Get(src []byte) arenaInput     { return arenaInput(binary.LittleEndian.Uint16(src)) }

// arenaGame is a deterministic N-player (up to MaxNPlayers) integer arena
// simulation for testing 16/32-player rollback, drift detection and GNRP replay.
type arenaGame struct {
	n      int
	frame  int32
	pos    [MaxNPlayers]int32
	score  [MaxNPlayers]int32
	prev   [MaxNPlayers]arenaInput
	hash   uint64
	ev     [MaxNPlayers]Event
	nev    int
	faultF int32
	faultP int
}

func newArenaGame(n int) *arenaGame {
	g := &arenaGame{n: n, faultF: -1}
	for i := 0; i < n; i++ {
		g.pos[i] = int32(i * 10)
	}
	return g
}

func (g *arenaGame) Step(inputs []arenaInput) {
	g.nev = 0
	for i := 0; i < g.n && i < len(inputs); i++ {
		in := inputs[i]
		pressed := in &^ g.prev[i]
		if in&1 != 0 {
			g.pos[i] += 2
		}
		if in&2 != 0 {
			g.pos[i] -= 1
		}
		if pressed&4 != 0 {
			g.score[i] += 5
			if g.nev < len(g.ev) {
				g.ev[g.nev] = Event{Frame: int64(g.frame), Kind: 1, Source: uint32(i)}
				g.nev++
			}
		}
		g.prev[i] = in
		g.hash = g.hash*6364136223846793005 + 1442695040888963407 + uint64(in) + uint64(uint32(g.pos[i]))<<16
	}
	if g.faultF == g.frame {
		g.score[g.faultP] += 99
		g.hash ^= 0xfeedface
	}
	g.frame++
}

func (g *arenaGame) Save(dst []byte) []byte {
	le := binary.LittleEndian
	dst = le.AppendUint32(dst, uint32(g.n))
	dst = le.AppendUint32(dst, uint32(g.frame))
	dst = le.AppendUint64(dst, g.hash)
	for i := 0; i < g.n; i++ {
		dst = le.AppendUint32(dst, uint32(g.pos[i]))
		dst = le.AppendUint32(dst, uint32(g.score[i]))
		dst = le.AppendUint16(dst, uint16(g.prev[i]))
	}
	return dst
}

func (g *arenaGame) Load(src []byte) error {
	if len(src) < 16 {
		return errBadState
	}
	le := binary.LittleEndian
	n := int(le.Uint32(src[0:]))
	if n != g.n || len(src) != 16+n*10 {
		return errBadState
	}
	g.frame = int32(le.Uint32(src[4:]))
	g.hash = le.Uint64(src[8:])
	o := 16
	for i := 0; i < n; i++ {
		g.pos[i] = int32(le.Uint32(src[o:]))
		g.score[i] = int32(le.Uint32(src[o+4:]))
		g.prev[i] = arenaInput(le.Uint16(src[o+8:]))
		o += 10
	}
	g.nev = 0
	return nil
}

func (g *arenaGame) Events(dst []Event) []Event {
	return append(dst, g.ev[:g.nev]...)
}

func TestPlayerMaskBitOperations(t *testing.T) {
	var m PlayerMask
	m = m.With(0).With(7).With(15).With(31).With(-1).With(32)
	if m.Count() != 4 {
		t.Fatalf("Count = %d, want 4", m.Count())
	}
	if !m.Has(0) || !m.Has(15) || !m.Has(31) || m.Has(1) || m.Has(32) {
		t.Fatalf("unexpected Has results for %#x", m)
	}
	var slots []int
	m.ForEach(func(s int) { slots = append(slots, s) })
	want := []int{0, 7, 15, 31}
	if len(slots) != len(want) {
		t.Fatalf("ForEach = %v, want %v", slots, want)
	}
	for i := range want {
		if slots[i] != want[i] {
			t.Fatalf("ForEach[%d] = %d, want %d", i, slots[i], want[i])
		}
	}
	m = m.Without(7).Without(99)
	if m.Has(7) || m.Count() != 3 {
		t.Fatalf("Without failed: %#x", m)
	}
	if FullPlayerMask(16).Count() != 16 || FullPlayerMask(32).Count() != 32 {
		t.Fatalf("FullPlayerMask counts wrong")
	}
}

func TestNInputRingMultiPeer(t *testing.T) {
	ring := NewNInputRing[arenaInput](256, 20)
	for f := int64(0); f < 300; f++ {
		for p := 0; p < 20; p++ {
			ring.SetConfirmed(f, p, arenaInput(f*7+int64(p)))
		}
	}
	// Frames 44..299 remain valid; frame 0 was overwritten by 256.
	if v, ok := ring.GetConfirmed(299, 19); !ok || v != arenaInput(299*7+19) {
		t.Fatalf("GetConfirmed(299, 19) = %v, %v", v, ok)
	}
	if !ring.AllKnown(250, FullPlayerMask(20)) {
		t.Fatal("AllKnown(250, 20 players) = false")
	}
	if _, ok := ring.GetConfirmed(0, 0); ok {
		t.Fatal("expected frame 0 to be evicted after wraparound")
	}
}

func TestNPlayer16PlayersDeterministicSyncAndRollback(t *testing.T) {
	const N = 16
	var id [32]byte
	id[0], id[31] = 0x16, 0x99

	// Build a full mesh of N*(N-1)/2 Loopback pairs.
	peers := make([]map[int]Transport, N)
	for i := 0; i < N; i++ {
		peers[i] = make(map[int]Transport, N-1)
	}
	for i := 0; i < N; i++ {
		for j := i + 1; j < N; j++ {
			a, b := NewLoopbackPair()
			peers[i][j] = a
			peers[j][i] = b
		}
	}

	games := make([]*arenaGame, N)
	sessions := make([]*NPlayerSession[arenaInput], N)
	checksums := make([]map[int64]uint64, N)
	var rollbackCalls, resimCalls int

	recordChecksums := true
	for i := 0; i < N; i++ {
		i := i
		games[i] = newArenaGame(N)
		checksums[i] = make(map[int64]uint64)
		cfg := NPlayerConfig[arenaInput]{
			Game:             games[i],
			Codec:            arenaCodec{},
			Identity:         id,
			MaxPlayers:       N,
			LocalPlayer:      i,
			ActiveMask:       FullPlayerMask(N),
			Peers:            peers[i],
			InputDelay:       0,
			ChecksumInterval: 15,
			PredictionWindow: 8,
			EnableReplay:     i == 0,
			OnChecksum: func(f int64, sum uint64) {
				if recordChecksums {
					checksums[i][f] = sum
				}
			},
		}
		if i == 0 {
			cfg.OnRollback = func(from, to int64) { rollbackCalls++ }
			cfg.OnResimulate = func(f int64, in []arenaInput, pred PlayerMask) { resimCalls++ }
		}
		s, err := NewNPlayerSession(cfg)
		if err != nil {
			t.Fatalf("NewNPlayerSession(%d): %v", i, err)
		}
		sessions[i] = s
	}

	rng := rand.New(rand.NewPCG(42, 16))
	script := make([][N]arenaInput, 220)
	for f := range script {
		for p := 0; p < N; p++ {
			script[f][p] = arenaInput(rng.IntN(8))
		}
	}

	now := time.Duration(0)
	// Tick peer 0 before peers 1..15 so peer 0 must predict them and roll back
	// when their inputs arrive on the next tick.
	for tick := 0; tick < 200; tick++ {
		for p := 0; p < N; p++ {
			f := sessions[p].Frame()
			var in arenaInput
			if f >= 0 && int(f) < len(script) {
				in = script[f][p]
			}
			out := sessions[p].Advance(now, in)
			if out == OutcomeEnded {
				t.Fatalf("peer %d ended unexpectedly at tick %d: %v", p, tick, sessions[p].Err())
			}
		}
		now += frameDur
	}

	if rollbackCalls == 0 || resimCalls == 0 {
		t.Fatalf("expected rollbacks & resimulations on peer 0, got rollback=%d resim=%d", rollbackCalls, resimCalls)
	}
	if len(checksums[0]) < 8 {
		t.Fatalf("too few checkpoints on peer 0: %d", len(checksums[0]))
	}
	for f, want := range checksums[0] {
		for p := 1; p < N; p++ {
			got, ok := checksums[p][f]
			if !ok {
				continue
			}
			if got != want {
				t.Fatalf("frame %d: peer %d checksum %016x != peer 0 %016x", f, p, got, want)
			}
		}
	}
	if ds := sessions[0].DriftStats(); ds.Mismatches != 0 || ds.Agreed == 0 {
		t.Fatalf("unexpected drift stats on peer 0: %+v", ds)
	}

	// Verify the attached 128-tick GNRP replay snapshot on peer 0.
	snap := sessions[0].ReplaySnapshot()
	if snap == nil || len(snap.Ticks) != ReplayWindowTicks {
		t.Fatalf("expected %d ticks in session replay snapshot, got %v", ReplayWindowTicks, len(snap.Ticks))
	}
	if err := VerifyReplaySnapshot(snap, id, func() Game[arenaInput] { return newArenaGame(N) }, arenaCodec{}); err != nil {
		t.Fatalf("VerifyReplaySnapshot: %v", err)
	}

	// Verify steady-state Advance allocates 0 times for 16 players.
	recordChecksums = false
	allocTick := 200
	allocs := testing.AllocsPerRun(50, func() {
		for p := 0; p < N; p++ {
			in := arenaInput((allocTick + p) & 7)
			sessions[p].Advance(now, in)
		}
		allocTick++
		now += frameDur
	})
	if allocs != 0 {
		t.Fatalf("16-player steady-state Advance allocated %v times per round", allocs)
	}
}

func TestNPlayer32PlayersBitmaskJoinLeave(t *testing.T) {
	const N = MaxNPlayers // 32 players
	g := newArenaGame(N)
	s, err := NewNPlayerSession(NPlayerConfig[arenaInput]{
		Game:        g,
		Codec:       arenaCodec{},
		MaxPlayers:  N,
		LocalPlayer: 0,
		ActiveMask:  PlayerMask(0).With(0),
		InputDelay:  0,
	})
	if err != nil {
		t.Fatal(err)
	}
	now := time.Duration(0)
	for i := 0; i < 10; i++ {
		if out := s.Advance(now, 1); out != OutcomeAdvanced {
			t.Fatalf("solo tick %d outcome = %v", i, out)
		}
		now += frameDur
	}
	// Join slot 31 with a loopback pair and verify bitmask update & leave.
	a, b := NewLoopbackPair()
	if err := s.JoinPlayer(31, a); err != nil {
		t.Fatal(err)
	}
	if !s.ActiveMask().Has(31) || s.ActiveMask().Count() != 2 {
		t.Fatalf("ActiveMask = %#x", s.ActiveMask())
	}
	// Peer 31 joins via relay-less direct transport; without peer 31 sending,
	// session stalls after PredictionWindow, then recovers once peer 31 leaves.
	_ = b
	for i := 0; i < 10; i++ {
		s.Advance(now, 1)
		now += frameDur
	}
	if err := s.LeavePlayer(31); err != nil {
		t.Fatal(err)
	}
	if s.ActiveMask().Has(31) {
		t.Fatal("slot 31 still active after LeavePlayer")
	}
	if out := s.Advance(now, 1); out != OutcomeAdvanced {
		t.Fatalf("expected OutcomeAdvanced after LeavePlayer, got %v", out)
	}
}

func TestDriftDetectorFNV1aDetectsMismatch(t *testing.T) {
	var id [32]byte
	id[0] = 0x55
	a, b := NewLoopbackPair()
	g0 := newArenaGame(2)
	g1 := newArenaGame(2)
	g1.faultF = 25
	g1.faultP = 1

	var gotDrift *DriftError
	s0, err := NewNPlayerSession(NPlayerConfig[arenaInput]{
		Game:             g0,
		Codec:            arenaCodec{},
		Identity:         id,
		MaxPlayers:       2,
		LocalPlayer:      0,
		Peers:            map[int]Transport{1: a},
		InputDelay:       0,
		ChecksumInterval: 30,
		OnDrift:          func(e *DriftError) { gotDrift = e },
	})
	if err != nil {
		t.Fatal(err)
	}
	s1, err := NewNPlayerSession(NPlayerConfig[arenaInput]{
		Game:             g1,
		Codec:            arenaCodec{},
		Identity:         id,
		MaxPlayers:       2,
		LocalPlayer:      1,
		Peers:            map[int]Transport{0: b},
		InputDelay:       0,
		ChecksumInterval: 30,
	})
	if err != nil {
		t.Fatal(err)
	}

	now := time.Duration(0)
	for i := 0; i < 60; i++ {
		s0.Advance(now, 1)
		s1.Advance(now, 2)
		now += frameDur
		if s0.Status() == StatusEnded || s1.Status() == StatusEnded {
			break
		}
	}
	if !errors.Is(s0.Err(), ErrChecksumDrift) && !errors.Is(s1.Err(), ErrChecksumDrift) {
		t.Fatalf("expected ErrChecksumDrift, got s0=%v (frame=%d status=%v drift=%+v stats=%+v) s1=%v (frame=%d status=%v drift=%+v stats=%+v)",
			s0.Err(), s0.Frame(), s0.Status(), s0.DriftStats(), s0.Stats(),
			s1.Err(), s1.Frame(), s1.Status(), s1.DriftStats(), s1.Stats())
	}
	if !errors.Is(s0.Err(), ErrDesync) && !errors.Is(s1.Err(), ErrDesync) {
		t.Fatalf("DriftError should match ErrDesync")
	}
	if gotDrift != nil && !gotDrift.Mismatched.Has(1) {
		t.Fatalf("expected peer 1 in Mismatched mask, got %#x", gotDrift.Mismatched)
	}
}

func TestGNRP128TickReplayRoundTripAndVerify(t *testing.T) {
	const N = 16
	var id [32]byte
	id[0], id[15] = 0xde, 0xad

	g := newArenaGame(N)
	rec, err := NewReplayRecorder[arenaInput](id, N, arenaCodec{}, true)
	if err != nil {
		t.Fatal(err)
	}

	var preBuf, postBuf []byte
	in := make([]arenaInput, N)
	// Record 260 frames so the 128-tick ring wraps more than twice.
	for f := int64(0); f < 260; f++ {
		mask := FullPlayerMask(N)
		if f%2 == 0 {
			mask = mask.Without(15) // exercise sparse active bitmask packing
		}
		for p := 0; p < N; p++ {
			if mask.Has(p) {
				in[p] = arenaInput((f + int64(p)) & 7)
			} else {
				in[p] = 0
			}
		}
		preBuf = g.Save(preBuf[:0])
		g.Step(in)
		postBuf = g.Save(postBuf[:0])
		rec.RecordTick(f, mask, in, preBuf, Checksum(postBuf))
	}

	if rec.Len() != ReplayWindowTicks {
		t.Fatalf("recorder Len = %d, want %d", rec.Len(), ReplayWindowTicks)
	}

	raw, err := rec.Marshal()
	if err != nil {
		t.Fatal(err)
	}
	if string(raw[:4]) != "GNRP" {
		t.Fatalf("bad magic %q", raw[:4])
	}

	snap, err := UnmarshalGNRP(raw)
	if err != nil {
		t.Fatal(err)
	}
	if snap.BaseFrame != 260-ReplayWindowTicks || len(snap.Ticks) != ReplayWindowTicks {
		t.Fatalf("unexpected window: base=%d len=%d", snap.BaseFrame, len(snap.Ticks))
	}
	if err := VerifyReplaySnapshot(snap, id, func() Game[arenaInput] { return newArenaGame(N) }, arenaCodec{}); err != nil {
		t.Fatalf("VerifyReplaySnapshot failed: %v", err)
	}

	// Wrong identity must fail before simulating.
	badID := id
	badID[3] ^= 1
	if err := VerifyReplaySnapshot(snap, badID, func() Game[arenaInput] { return newArenaGame(N) }, arenaCodec{}); !errors.Is(err, ErrIdentityMismatch) {
		t.Fatalf("want ErrIdentityMismatch, got %v", err)
	}

	// Tampered binary payload must be rejected by trailer FNV-1a checksum.
	corrupt := append([]byte(nil), raw...)
	corrupt[len(corrupt)/2] ^= 0xff
	if _, err := UnmarshalGNRP(corrupt); !errors.Is(err, ErrReplayFormat) {
		t.Fatalf("want ErrReplayFormat on corruption, got %v", err)
	}

	// Unsupported version must return ErrReplayVersion.
	badVer := append([]byte(nil), raw...)
	badVer[4] = 99
	if _, err := UnmarshalGNRP(badVer); !errors.Is(err, ErrReplayVersion) {
		t.Fatalf("want ErrReplayVersion, got %v", err)
	}

	// Tampering an unpacked tick input must trigger ErrReplayDiverge at exact frame.
	snap.Ticks[10].PackedInputs[0] ^= 1
	err = VerifyReplaySnapshot(snap, id, func() Game[arenaInput] { return newArenaGame(N) }, arenaCodec{})
	var div *ReplayDivergeError
	if !errors.Is(err, ErrReplayDiverge) || !errors.As(err, &div) || int64(div.Frame) != snap.BaseFrame+11 {
		t.Fatalf("want ReplayDivergeError at frame %d, got %v", snap.BaseFrame+11, err)
	}
}

func TestNewNPlayerSessionRejectsNegativePredictionWindow(t *testing.T) {
	for _, window := range []int{-8, -1} {
		cfg := NPlayerConfig[arenaInput]{
			Game: newArenaGame(2), Codec: arenaCodec{},
			MaxPlayers: 2, LocalPlayer: 0, PredictionWindow: window,
		}
		if _, err := NewNPlayerSession(cfg); err == nil {
			t.Fatalf("PredictionWindow %d: expected error", window)
		}
	}
	overflow := NPlayerConfig[arenaInput]{
		Game: newArenaGame(2), Codec: arenaCodec{},
		MaxPlayers: 2, LocalPlayer: 0,
		PredictionWindow: int(^uint(0) >> 1), MaxInputDelay: 3,
	}
	if _, err := NewNPlayerSession(overflow); err == nil {
		t.Fatal("overflowing PredictionWindow: expected error")
	}
}

func TestJoinPlayerBackfillPreservesQueuedFutureInput(t *testing.T) {
	s, err := NewNPlayerSession(NPlayerConfig[arenaInput]{
		Game: newArenaGame(3), Codec: arenaCodec{},
		MaxPlayers: 3, LocalPlayer: 0, ActiveMask: PlayerMask(0).With(0),
		PredictionWindow: 8,
	})
	if err != nil {
		t.Fatal(err)
	}
	// Frame 256 (one ring capacity ahead of frame 0) already carries a
	// distinctive local input.
	s.frame = historyFrames
	s.ring.SetConfirmed(historyFrames, 0, arenaInput(0x2A))
	if err := s.JoinPlayer(1, nil); err != nil {
		t.Fatal(err)
	}
	in, ok := s.ring.GetConfirmed(historyFrames, 0)
	if !ok || in != arenaInput(0x2A) {
		t.Fatalf("queued local input erased by join backfill: %v ok=%v", in, ok)
	}
}

func TestRollbackAndReplayUseHistoricalActiveMask(t *testing.T) {
	s, err := NewNPlayerSession(NPlayerConfig[arenaInput]{
		Game: newArenaGame(3), Codec: arenaCodec{},
		MaxPlayers: 3, LocalPlayer: 0,
		ActiveMask:   PlayerMask(0).With(0).With(1).With(2),
		EnableReplay: true,
	})
	if err != nil {
		t.Fatal(err)
	}
	const g = 5
	// B (slot 1) confirmed input 2 at frame g; C (slot 2) is predicted as 1.
	s.ring.SetConfirmed(g, 1, arenaInput(2))
	s.peers[2].haveLast = true
	s.peers[2].lastInput = arenaInput(1)
	s.stepFrame(g, false)
	s.frame = g + 1

	// B leaves, then a late correction confirms C's input as 3 at frame g.
	if err := s.LeavePlayer(1); err != nil {
		t.Fatal(err)
	}
	s.ring.SetConfirmed(g, 2, arenaInput(3))
	s.rollback(g)

	usedB, okB := s.ring.GetUsed(g, 1)
	usedC, okC := s.ring.GetUsed(g, 2)
	if !okB || usedB != arenaInput(2) {
		t.Fatalf("resimulation lost B's historical input: %v ok=%v", usedB, okB)
	}
	if !okC || usedC != arenaInput(3) {
		t.Fatalf("resimulation missed C's correction: %v ok=%v", usedC, okC)
	}

	// Replay recording for frame g must also use the historical mask.
	s.nextReplay = g
	s.flushReplay(g+1, g+1)
	snap := s.ReplaySnapshot()
	if snap == nil {
		t.Fatal("no replay snapshot")
	}
	idx := g - snap.BaseFrame
	if idx < 0 || idx >= int64(len(snap.Ticks)) {
		t.Fatalf("replay tick for frame %d missing (base %d, %d ticks)", g, snap.BaseFrame, len(snap.Ticks))
	}
	if mask := snap.Ticks[idx].ActiveMask; !mask.Has(1) || !mask.Has(2) {
		t.Fatalf("replay tick mask = %#x, want B and C active", uint32(mask))
	}
}

func TestReplayReorderedDuplicatePacketsAtRollbackBoundary(t *testing.T) {
	const frames = 20
	var identity [32]byte
	identity[0] = 0x25
	rng := rand.New(rand.NewPCG(25, 0x128))
	localInputs := make([]arenaInput, frames)
	remoteInputs := make([]arenaInput, frames)
	for f := 0; f < frames; f++ {
		localInputs[f] = arenaInput(rng.IntN(8))
		remoteInputs[f] = arenaInput(rng.IntN(8))
	}
	// Ensure frame 4 differs from the initial prediction so the boundary
	// packet exercises the full eight-frame rollback window.
	remoteInputs[4] = remoteInputs[3] ^ 7

	reference := newArenaGame(2)
	inputs := make([]arenaInput, 2)
	for f := 0; f < frames; f++ {
		inputs[0], inputs[1] = localInputs[f], remoteInputs[f]
		reference.Step(inputs)
	}
	wantHash := Checksum(reference.Save(nil))

	type result struct {
		hash            uint64
		rollbacks       int
		rolledBack      int
		boundaryDepth   int
		duplicateInputs int
	}
	run := func(duplicate bool) result {
		a, b := NewLoopbackPair()
		g := newArenaGame(2)
		var got result
		s, err := NewNPlayerSession(NPlayerConfig[arenaInput]{
			Game: g, Codec: arenaCodec{}, Identity: identity,
			MaxPlayers: 2, LocalPlayer: 0, ActiveMask: FullPlayerMask(2),
			Peers: map[int]Transport{1: a}, InputDelay: 0,
			PredictionWindow: 8, EnableReplay: true,
			OnRollback: func(from, to int64) {
				if from == 4 {
					got.boundaryDepth = int(to - from)
				}
			},
		})
		if err != nil {
			t.Fatal(err)
		}
		// Keep this peer in the running state while using the real input packet
		// sender and receiver below; only the datagram arrival schedule is
		// controlled by this test.
		s.status = StatusRunning
		s.delayKnown = true

		sender, err := NewNPlayerSession(NPlayerConfig[arenaInput]{
			Game: newArenaGame(2), Codec: arenaCodec{}, Identity: identity,
			MaxPlayers: 2, LocalPlayer: 1, ActiveMask: FullPlayerMask(2),
			Peers: map[int]Transport{0: b}, InputDelay: 0,
		})
		if err != nil {
			t.Fatal(err)
		}
		for f, in := range remoteInputs {
			sender.ring.SetConfirmed(int64(f), 1, in)
		}
		now := time.Duration(0)
		advance := func() {
			t.Helper()
			frame := s.Frame()
			// Resimulation may be followed by a clock-sync wait. Replay the
			// same local input on the next tick without delivering a new packet.
			for attempt := 0; attempt < 2; attempt++ {
				out := s.Advance(now, localInputs[frame])
				now += frameDur
				if out == OutcomeAdvanced {
					return
				}
				if out != OutcomeWaited {
					t.Fatalf("frame %d outcome=%v err=%v", frame, out, s.Err())
				}
			}
			t.Fatalf("frame %d did not advance after clock sync", frame)
		}
		sendRange := func(start, end int64) []byte {
			sender.localNext = end
			sender.sendInputTo(now, b, &sender.peers[0], start, 0)
			return append([]byte(nil), a.buf[a.head][:a.lens[a.head]]...)
		}

		// Confirm frames 0..3, then predict to the exact window boundary:
		// frame 12 is eight frames beyond the last confirmed remote input.
		oldPacket := sendRange(0, 4)
		advance()
		for s.Frame() < 12 {
			advance()
		}
		latePacket := sendRange(4, 8)
		advance()
		if s.Frame() != 13 || got.boundaryDepth != 8 {
			t.Fatalf("late boundary packet: frame=%d rollback depth=%d, want frame 13 depth 8", s.Frame(), got.boundaryDepth)
		}
		if duplicate {
			// Deliver stale and repeated datagrams after the newer packet. They
			// must be recognized as duplicates without causing resimulation.
			if err := b.Send(oldPacket); err != nil {
				t.Fatal(err)
			}
			if err := b.Send(latePacket); err != nil {
				t.Fatal(err)
			}
			s.poll(now)
		}

		for start := int64(8); start < frames; start += 4 {
			end := start + 4
			if end > frames {
				end = frames
			}
			sendRange(start, end)
			advance()
		}
		for s.Frame() < frames {
			advance()
		}

		got.hash = Checksum(g.Save(nil))
		got.rollbacks = s.Stats().Rollbacks
		got.rolledBack = s.Stats().RolledBackFrames
		got.duplicateInputs = s.Stats().DuplicateEntries
		snap := s.ReplaySnapshot()
		if snap == nil || int(snap.BaseFrame)+len(snap.Ticks) != frames {
			t.Fatalf("incomplete replay snapshot: %#v", snap)
		}
		if err := VerifyReplaySnapshot(snap, identity, func() Game[arenaInput] { return newArenaGame(2) }, arenaCodec{}); err != nil {
			t.Fatalf("VerifyReplaySnapshot: %v", err)
		}
		return got
	}

	ordered := run(false)
	withDuplicates := run(true)
	if ordered.hash != wantHash || withDuplicates.hash != wantHash {
		t.Fatalf("final hash ordered=%016x duplicated=%016x want=%016x", ordered.hash, withDuplicates.hash, wantHash)
	}
	if ordered.rollbacks == 0 || ordered.rolledBack < ordered.boundaryDepth {
		t.Fatalf("boundary rollback work not tracked: %+v", ordered)
	}
	if withDuplicates.duplicateInputs < 8 {
		t.Fatalf("reordered/repeated packets counted %d duplicate entries, want at least 8", withDuplicates.duplicateInputs)
	}
	if ordered.rollbacks != withDuplicates.rollbacks || ordered.rolledBack != withDuplicates.rolledBack {
		t.Fatalf("duplicates added rollback work: ordered rollbacks=%d frames=%d, duplicated rollbacks=%d frames=%d",
			ordered.rollbacks, ordered.rolledBack, withDuplicates.rollbacks, withDuplicates.rolledBack)
	}
}

func TestNewNPlayerSessionStallTimeoutBelowRTTWait(t *testing.T) {
	// Fixed input delay: RTTWait is unused, so StallTimeout < RTTWait is ok.
	fixed := NPlayerConfig[arenaInput]{
		Game: newArenaGame(2), Codec: arenaCodec{},
		MaxPlayers: 2, LocalPlayer: 0, InputDelay: 2,
		StallTimeout: 100 * time.Millisecond, RTTWait: time.Second,
	}
	if _, err := NewNPlayerSession(fixed); err != nil {
		t.Fatalf("fixed InputDelay with StallTimeout < RTTWait: %v", err)
	}
	// AutoDelay still enforces StallTimeout >= RTTWait.
	auto := NPlayerConfig[arenaInput]{
		Game: newArenaGame(2), Codec: arenaCodec{},
		MaxPlayers: 2, LocalPlayer: 0, InputDelay: AutoDelay,
		StallTimeout: 100 * time.Millisecond, RTTWait: time.Second,
	}
	if _, err := NewNPlayerSession(auto); err == nil {
		t.Fatal("AutoDelay with StallTimeout < RTTWait: expected error")
	}
}
