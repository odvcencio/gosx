package netplay

import (
	"bytes"
	"encoding/binary"
	"errors"
	"fmt"
	"math/bits"
	"time"
)

const (
	// MaxNPlayers is the maximum number of player slots supported by
	// NPlayerSession and the GNRP v1 replay format.
	MaxNPlayers = 32

	// ReplayWindowTicks is the maximum number of ticks retained in a compact
	// GNRP v1 replay snapshot.
	ReplayWindowTicks = 128
)

// PlayerMask is a bitmask of active player slots in [0, MaxNPlayers).
type PlayerMask uint32

// Has reports whether slot is set in the mask.
func (m PlayerMask) Has(slot int) bool {
	return slot >= 0 && slot < MaxNPlayers && (m&(1<<uint(slot))) != 0
}

// With returns m with slot set. Out-of-range slots leave m unchanged.
func (m PlayerMask) With(slot int) PlayerMask {
	if slot < 0 || slot >= MaxNPlayers {
		return m
	}
	return m | (1 << uint(slot))
}

// Without returns m with slot cleared. Out-of-range slots leave m unchanged.
func (m PlayerMask) Without(slot int) PlayerMask {
	if slot < 0 || slot >= MaxNPlayers {
		return m
	}
	return m &^ (1 << uint(slot))
}

// Count returns the number of active player slots in the mask.
func (m PlayerMask) Count() int {
	return bits.OnesCount32(uint32(m))
}

// ForEach calls fn for each set player slot in ascending order.
func (m PlayerMask) ForEach(fn func(slot int)) {
	v := uint32(m)
	for v != 0 {
		slot := bits.TrailingZeros32(v)
		fn(slot)
		v &= v - 1
	}
}

// FullPlayerMask returns a PlayerMask with the first n slots [0, n) active.
func FullPlayerMask(n int) PlayerMask {
	if n <= 0 {
		return 0
	}
	if n >= MaxNPlayers {
		return ^PlayerMask(0)
	}
	return PlayerMask((uint32(1) << uint(n)) - 1)
}

// N-player errors. Test with errors.Is.
var (
	ErrChecksumDrift = errors.New("netplay: FNV-1a checksum drift detected")
)

// DriftError describes an FNV-1a state checksum mismatch between the local
// simulation and one or more remote peers at a confirmed frame.
type DriftError struct {
	Frame      int64
	Local      uint64
	Peer       int
	Remote     uint64
	Mismatched PlayerMask
	State      []byte
}

func (e *DriftError) Error() string {
	return fmt.Sprintf("netplay: checksum drift at frame %d (local %016x, peer %d %016x)", e.Frame, e.Local, e.Peer, e.Remote)
}

// Is makes errors.Is(err, ErrChecksumDrift) and errors.Is(err, ErrDesync) true.
func (e *DriftError) Is(target error) bool {
	return target == ErrChecksumDrift || target == ErrDesync
}

// DriftStats summarizes FNV-1a checksum drift checks.
type DriftStats struct {
	Checksums       int
	Agreed          int
	Mismatches      int
	LastAgreedFrame int64
	LastDrift       *DriftError
}

type driftCheckpoint struct {
	frame    int64
	sum      uint64
	valid    bool
	state    []byte
	remSums  [MaxNPlayers]uint64
	remValid PlayerMask
	judged   PlayerMask
}

// DriftDetector tracks FNV-1a 64-bit state checksums across N peers and
// detects divergence on confirmed frames.
type DriftDetector struct {
	interval int64
	slots    []driftCheckpoint
	stats    DriftStats
}

// NewDriftDetector constructs a DriftDetector checking frames at the given
// checkpoint interval (default 30 if interval <= 0).
func NewDriftDetector(interval int) *DriftDetector {
	if interval <= 0 {
		interval = 30
	}
	slots := make([]driftCheckpoint, cpSlots*2)
	for i := range slots {
		slots[i].frame = noFrame
	}
	return &DriftDetector{
		interval: int64(interval),
		slots:    slots,
		stats:    DriftStats{LastAgreedFrame: noFrame},
	}
}

func (d *DriftDetector) slotFor(frame int64) *driftCheckpoint {
	idx := (frame / d.interval) % int64(len(d.slots))
	if idx < 0 {
		idx += int64(len(d.slots))
	}
	return &d.slots[idx]
}

// RecordLocal hashes state using FNV-1a 64-bit, records the checkpoint for
// frame, and returns the hash along with any drift detected against already
// received remote peer checksums for frame.
func (d *DriftDetector) RecordLocal(frame int64, state []byte) (uint64, *DriftError) {
	sum := Checksum(state)
	cp := d.slotFor(frame)
	if cp.frame != frame {
		cp.frame = frame
		cp.remValid = 0
		cp.judged = 0
	}
	cp.sum = sum
	cp.valid = true
	cp.state = append(cp.state[:0], state...)
	d.stats.Checksums++
	return sum, d.judge(cp)
}

// RecordRemote records a peer's FNV-1a checksum for frame and checks it
// against the local checkpoint if already recorded.
func (d *DriftDetector) RecordRemote(frame int64, peer int, sum uint64) *DriftError {
	if peer < 0 || peer >= MaxNPlayers || frame <= 0 || frame%d.interval != 0 {
		return nil
	}
	cp := d.slotFor(frame)
	if cp.frame != frame {
		cp.frame = frame
		cp.valid = false
		cp.remValid = 0
		cp.judged = 0
	}
	if cp.remValid.Has(peer) && cp.remSums[peer] == sum {
		return nil
	}
	cp.remSums[peer] = sum
	cp.remValid = cp.remValid.With(peer)
	return d.judge(cp)
}

func (d *DriftDetector) judge(cp *driftCheckpoint) *DriftError {
	if !cp.valid {
		return nil
	}
	pending := cp.remValid &^ cp.judged
	if pending == 0 {
		return nil
	}
	var firstErr *DriftError
	for m := uint32(pending); m != 0; m &= m - 1 {
		peer := bits.TrailingZeros32(m)
		cp.judged = cp.judged.With(peer)
		rem := cp.remSums[peer]
		if rem == cp.sum {
			d.stats.Agreed++
			if cp.frame > d.stats.LastAgreedFrame {
				d.stats.LastAgreedFrame = cp.frame
			}
			continue
		}
		d.stats.Mismatches++
		if firstErr == nil {
			firstErr = &DriftError{
				Frame:      cp.frame,
				Local:      cp.sum,
				Peer:       peer,
				Remote:     rem,
				Mismatched: PlayerMask(0).With(peer),
				State:      append([]byte(nil), cp.state...),
			}
		} else {
			firstErr.Mismatched = firstErr.Mismatched.With(peer)
		}
	}
	if firstErr != nil {
		d.stats.LastDrift = firstErr
	}
	return firstErr
}

// Stats returns a snapshot of the drift detector counters.
func (d *DriftDetector) Stats() DriftStats {
	return d.stats
}

// nInputTick holds inputs for all slots at a single frame inside NInputRing.
type nInputTick[I any] struct {
	frame    int64
	inputs   [MaxNPlayers]I
	used     [MaxNPlayers]I
	known    PlayerMask
	usedMask PlayerMask
}

// NInputRing is a fixed-capacity multi-peer per-tick input ring buffer.
// Steady-state reads and writes do not allocate.
type NInputRing[I any] struct {
	slots      []nInputTick[I]
	maxPlayers int
	zero       I
}

// NewNInputRing returns a multi-peer per-tick input ring buffer with the given
// frame capacity (default historyFrames if <= 0) and player slot limit.
func NewNInputRing[I any](capacity, maxPlayers int) *NInputRing[I] {
	if capacity <= 0 {
		capacity = historyFrames
	}
	if maxPlayers <= 0 {
		maxPlayers = 16
	}
	if maxPlayers > MaxNPlayers {
		maxPlayers = MaxNPlayers
	}
	slots := make([]nInputTick[I], capacity)
	for i := range slots {
		slots[i].frame = noFrame
	}
	return &NInputRing[I]{
		slots:      slots,
		maxPlayers: maxPlayers,
	}
}

func (r *NInputRing[I]) slot(frame int64) *nInputTick[I] {
	idx := frame % int64(len(r.slots))
	if idx < 0 {
		idx += int64(len(r.slots))
	}
	return &r.slots[idx]
}

// SetConfirmed records a confirmed input for (frame, player).
func (r *NInputRing[I]) SetConfirmed(frame int64, player int, in I) {
	if frame < 0 || player < 0 || player >= r.maxPlayers {
		return
	}
	s := r.slot(frame)
	if s.frame != frame {
		s.frame = frame
		s.known = 0
		s.usedMask = 0
	}
	s.inputs[player] = in
	s.known = s.known.With(player)
}

// GetConfirmed returns the confirmed input for (frame, player), if present.
func (r *NInputRing[I]) GetConfirmed(frame int64, player int) (I, bool) {
	if frame < 0 || player < 0 || player >= r.maxPlayers {
		return r.zero, false
	}
	s := r.slot(frame)
	if s.frame != frame || !s.known.Has(player) {
		return r.zero, false
	}
	return s.inputs[player], true
}

// RecordUsed stores the inputs actually fed into simulation at frame.
func (r *NInputRing[I]) RecordUsed(frame int64, inputs []I, active PlayerMask) {
	if frame < 0 {
		return
	}
	s := r.slot(frame)
	if s.frame != frame {
		s.frame = frame
		s.known = 0
		s.usedMask = 0
	}
	s.usedMask = active
	n := r.maxPlayers
	if len(inputs) < n {
		n = len(inputs)
	}
	for p := 0; p < n; p++ {
		if active.Has(p) {
			s.used[p] = inputs[p]
		} else {
			s.used[p] = r.zero
		}
	}
}

// GetUsed returns the input actually used when frame was last simulated for player.
func (r *NInputRing[I]) GetUsed(frame int64, player int) (I, bool) {
	if frame < 0 || player < 0 || player >= r.maxPlayers {
		return r.zero, false
	}
	s := r.slot(frame)
	if s.frame != frame || !s.usedMask.Has(player) {
		return r.zero, false
	}
	return s.used[player], true
}

// UsedMask returns the active mask recorded when frame was last simulated,
// or 0 if the frame's slot does not hold it.
func (r *NInputRing[I]) UsedMask(frame int64) PlayerMask {
	if frame < 0 {
		return 0
	}
	s := r.slot(frame)
	if s.frame != frame {
		return 0
	}
	return s.usedMask
}

// KnownMask returns the bitmask of players whose confirmed input is stored for frame.
func (r *NInputRing[I]) KnownMask(frame int64) PlayerMask {
	if frame < 0 {
		return 0
	}
	s := r.slot(frame)
	if s.frame != frame {
		return 0
	}
	return s.known
}

// AllKnown reports whether every player in required has a confirmed input for frame.
func (r *NInputRing[I]) AllKnown(frame int64, required PlayerMask) bool {
	return (r.KnownMask(frame) & required) == required
}

// ---- N-Player Wire Protocol (version 2) ----

const (
	nprotoVersion = 2
	nptHello      = 11
	nptInput      = 12

	nHelloLen = 2 + 8 + 1 + 1 + 4 + 4*4 + 32 // 64 bytes
	nInputHdr = 47
)

func putNHeader(b []byte, typ byte, tag uint64, sender int, mask PlayerMask, h *header) {
	b[0], b[1] = nprotoVersion, typ
	binary.LittleEndian.PutUint64(b[2:], tag)
	b[10] = byte(sender)
	var fl byte
	if h.hasEcho {
		fl |= flagEcho
	}
	b[11] = fl
	binary.LittleEndian.PutUint32(b[12:], uint32(mask))
	binary.LittleEndian.PutUint32(b[16:], h.seq)
	binary.LittleEndian.PutUint32(b[20:], h.sendUs)
	binary.LittleEndian.PutUint32(b[24:], h.echoUs)
	binary.LittleEndian.PutUint32(b[28:], h.holdUs)
}

func getNHeader(b []byte) (tag uint64, sender int, mask PlayerMask, h header) {
	tag = binary.LittleEndian.Uint64(b[2:])
	sender = int(b[10])
	mask = PlayerMask(binary.LittleEndian.Uint32(b[12:]))
	h = header{
		typ:     b[1],
		hasEcho: b[11]&flagEcho != 0,
		seq:     binary.LittleEndian.Uint32(b[16:]),
		sendUs:  binary.LittleEndian.Uint32(b[20:]),
		echoUs:  binary.LittleEndian.Uint32(b[24:]),
		holdUs:  binary.LittleEndian.Uint32(b[28:]),
	}
	return tag, sender, mask, h
}

type nInputPkt struct {
	header
	tag     uint64
	sender  int
	mask    PlayerMask
	frame   uint32
	ack     uint32
	start   uint32
	count   int
	entries []byte
	nsums   int
	sums    [maxSums]sumEntry
}

func parseNInput(b []byte, isz int) (p nInputPkt, ok bool) {
	if len(b) < nInputHdr || b[0] != nprotoVersion || b[1] != nptInput {
		return p, false
	}
	p.tag, p.sender, p.mask, p.header = getNHeader(b)
	p.frame = binary.LittleEndian.Uint32(b[32:])
	p.ack = binary.LittleEndian.Uint32(b[36:])
	p.start = binary.LittleEndian.Uint32(b[40:])
	p.count = int(binary.LittleEndian.Uint16(b[44:]))
	p.nsums = int(b[46])
	if p.nsums > maxSums || len(b) != nInputHdr+p.count*isz+p.nsums*sumLen {
		return p, false
	}
	p.entries = b[nInputHdr : nInputHdr+p.count*isz]
	o := nInputHdr + p.count*isz
	for i := 0; i < p.nsums; i++ {
		p.sums[i] = sumEntry{
			frame: binary.LittleEndian.Uint32(b[o:]),
			sum:   binary.LittleEndian.Uint64(b[o+4:]),
			epoch: b[o+12],
		}
		o += sumLen
	}
	return p, true
}

func maxNEntries(isz int) int {
	return (MaxPacketSize - nInputHdr - maxSums*sumLen) / isz
}

// ---- NPlayerSession ----

// NPlayerConfig configures an NPlayerSession supporting up to MaxNPlayers (32)
// deterministic rollback player slots.
type NPlayerConfig[I any] struct {
	Game       Game[I]
	Codec      Codec[I]
	Identity   [32]byte
	MaxPlayers int // 1..MaxNPlayers, default 16

	LocalPlayer int        // slot index in [0, MaxPlayers)
	ActiveMask  PlayerMask // initial active slots; if 0, inferred from LocalPlayer and Peers

	// Peers maps remote player slot -> Transport. May be empty for solo/local
	// deterministic verification or when RelayTransport is provided.
	Peers map[int]Transport
	// RelayTransport is an optional single shared transport used when all
	// remote peers are multiplexed over one relay link.
	RelayTransport Transport

	InputDelay       int           // 0..MaxInputDelay, or AutoDelay
	MaxInputDelay    int           // default 3
	MaxRollback      int           // default 4
	Predictor        Predictor[I]  // default RepeatLast
	ChecksumInterval int           // default 30
	PredictionWindow int           // default 8
	StallTimeout     time.Duration // default 5s
	HandshakeTimeout time.Duration // default 30s
	RTTSamples       int           // default 4
	RTTWait          time.Duration // default 1s
	RTTCap           time.Duration // default 500ms
	DelayFallback    int           // default 1
	SyncInterval     int           // default 4
	FrameDuration    time.Duration // default 1/60s

	// EnableReplay records confirmed frames into an attached 128-tick
	// ReplayRecorder using the GNRP v1 codec.
	EnableReplay bool

	// ContinueOnDrift allows the session to keep running after reporting a
	// DriftError via OnDrift instead of ending with StatusEnded.
	ContinueOnDrift bool

	// Deterministic rollback / simulation hooks.
	OnStep       func(frame int64, inputs []I, predicted PlayerMask)
	OnRollback   func(fromFrame, toFrame int64)
	OnResimulate func(frame int64, inputs []I, predicted PlayerMask)
	OnChecksum   func(frame int64, sum uint64)
	OnDrift      func(err *DriftError)
}

type nPeerState[I any] struct {
	tr        Transport
	confirmed int64
	ack       int64
	lastInput I
	haveLast  bool
	seen      bool

	seq      uint32
	recvSeq  uint32
	haveRecv bool
	echoUs   uint32
	echoAt   time.Duration
	haveEcho bool
	rtt      time.Duration
	haveRTT  bool
	hsMin    time.Duration
	hsCount  int
	adv      float64
	haveAdv  bool
	remFrame int64
}

// NPlayerSession runs one peer of an N-player (up to 32-player) deterministic
// rollback match with bitmask slot management, multi-peer input ring buffers,
// deterministic rollback/resimulation callbacks, FNV-1a drift detection, and
// optional 128-tick GNRP replay recording. It is not safe for concurrent use.
type NPlayerSession[I any] struct {
	cfg        NPlayerConfig[I]
	me         int
	maxPlayers int
	activeMask PlayerMask

	game  Game[I]
	codec Codec[I]
	isz   int
	pred  Predictor[I]
	tag   uint64
	k     int64
	win   int64
	nring int

	status Status
	err    error
	stats  Stats
	now    time.Duration

	delay      int
	delayKnown bool
	hsStart    time.Duration
	hsStarted  bool
	firstPeer  time.Duration

	frame       int64
	localNext   int64
	firstBad    int64
	changedFrom int64

	ring      *NInputRing[I]
	peers     [MaxNPlayers]nPeerState[I]
	states    [][]byte
	stFrame   []int64
	evs       [][]Event
	inSlice   []I
	zero      I
	checkBuf  [2][]byte
	pkt       [MaxPacketSize]byte
	rbuf      [MaxPacketSize]byte
	recentSum [maxSums]sumEntry
	nRecent   int

	sentAny     bool
	firstSend   uint32
	firstSendAt time.Duration
	stalling    bool
	stallSince  time.Duration
	sinceWait   int

	nextCheck    int64
	nextReplay   int64
	drift        *DriftDetector
	recorder     *ReplayRecorder[I]
	replayPreBuf []byte
}

// NewNPlayerSession validates cfg and creates an NPlayerSession.
func NewNPlayerSession[I any](cfg NPlayerConfig[I]) (*NPlayerSession[I], error) {
	if cfg.Game == nil || cfg.Codec == nil {
		return nil, errors.New("netplay: Game and Codec are required")
	}
	if cfg.MaxPlayers == 0 {
		cfg.MaxPlayers = 16
	}
	if cfg.MaxPlayers < 1 || cfg.MaxPlayers > MaxNPlayers {
		return nil, fmt.Errorf("netplay: MaxPlayers must be 1..%d", MaxNPlayers)
	}
	if cfg.LocalPlayer < 0 || cfg.LocalPlayer >= cfg.MaxPlayers {
		return nil, fmt.Errorf("netplay: LocalPlayer must be 0..%d", cfg.MaxPlayers-1)
	}
	if cfg.Codec.Size() < 1 || cfg.Codec.Size() > 64 {
		return nil, errors.New("netplay: input size must be 1 to 64 bytes")
	}
	if cfg.MaxInputDelay == 0 {
		cfg.MaxInputDelay = 3
	}
	if cfg.MaxRollback == 0 {
		cfg.MaxRollback = 4
	}
	if cfg.InputDelay > cfg.MaxInputDelay || cfg.InputDelay < AutoDelay {
		return nil, errors.New("netplay: InputDelay outside 0..MaxInputDelay")
	}
	if cfg.Predictor == nil {
		cfg.Predictor = RepeatLast[I]
	}
	if cfg.ChecksumInterval == 0 {
		cfg.ChecksumInterval = 30
	}
	if cfg.PredictionWindow == 0 {
		cfg.PredictionWindow = 8
	}
	if cfg.PredictionWindow < 0 {
		return nil, fmt.Errorf("netplay: PredictionWindow must not be negative")
	}
	if cfg.StallTimeout == 0 {
		cfg.StallTimeout = 5 * time.Second
	}
	if cfg.RTTSamples == 0 {
		cfg.RTTSamples = 4
	}
	if cfg.RTTWait == 0 {
		cfg.RTTWait = time.Second
	}
	if cfg.RTTCap == 0 {
		cfg.RTTCap = 500 * time.Millisecond
	}
	if cfg.DelayFallback == 0 {
		cfg.DelayFallback = 1
	}
	if cfg.DelayFallback > cfg.MaxInputDelay {
		cfg.DelayFallback = cfg.MaxInputDelay
	}
	if cfg.InputDelay == AutoDelay && cfg.StallTimeout < cfg.RTTWait {
		return nil, errors.New("netplay: StallTimeout must be at least RTTWait")
	}
	if cfg.HandshakeTimeout == 0 {
		cfg.HandshakeTimeout = 30 * time.Second
		if cfg.StallTimeout > cfg.HandshakeTimeout {
			cfg.HandshakeTimeout = cfg.StallTimeout
		}
	}
	if cfg.SyncInterval == 0 {
		cfg.SyncInterval = 4
	}
	if cfg.FrameDuration == 0 {
		cfg.FrameDuration = time.Second / 60
	}

	mask := cfg.ActiveMask
	if mask == 0 {
		mask = mask.With(cfg.LocalPlayer)
		for slot := range cfg.Peers {
			if slot >= 0 && slot < cfg.MaxPlayers {
				mask = mask.With(slot)
			}
		}
	} else {
		mask = mask.With(cfg.LocalPlayer)
	}
	// Ensure mask does not carry bits >= MaxPlayers.
	mask &= FullPlayerMask(cfg.MaxPlayers)

	nring := cfg.PredictionWindow + cfg.MaxInputDelay + 4
	if nring < cfg.PredictionWindow || nring <= 0 {
		return nil, fmt.Errorf("netplay: PredictionWindow and MaxInputDelay overflow the history ring size")
	}
	s := &NPlayerSession[I]{
		cfg:          cfg,
		me:           cfg.LocalPlayer,
		maxPlayers:   cfg.MaxPlayers,
		activeMask:   mask,
		game:         cfg.Game,
		codec:        cfg.Codec,
		isz:          cfg.Codec.Size(),
		pred:         cfg.Predictor,
		tag:          idTag(&cfg.Identity),
		k:            int64(cfg.ChecksumInterval),
		win:          int64(cfg.PredictionWindow),
		nring:        nring,
		firstBad:     noFrame,
		changedFrom:  noFrame,
		ring:         NewNInputRing[I](historyFrames, cfg.MaxPlayers),
		states:       make([][]byte, nring),
		stFrame:      make([]int64, nring),
		evs:          make([][]Event, nring),
		inSlice:      make([]I, cfg.MaxPlayers),
		nextCheck:    int64(cfg.ChecksumInterval),
		drift:        NewDriftDetector(cfg.ChecksumInterval),
		replayPreBuf: make([]byte, 0, 512),
	}
	for slot, tr := range cfg.Peers {
		if slot >= 0 && slot < cfg.MaxPlayers && slot != cfg.LocalPlayer {
			s.peers[slot].tr = tr
		}
	}
	for i := range s.states {
		s.states[i] = make([]byte, 0, 512)
		s.evs[i] = make([]Event, 0, 8)
		s.stFrame[i] = noFrame
	}
	s.checkBuf[0] = make([]byte, s.isz)
	s.checkBuf[1] = make([]byte, s.isz)
	if cfg.InputDelay != AutoDelay {
		s.delay = cfg.InputDelay
		s.delayKnown = true
	}
	if cfg.EnableReplay {
		rec, err := NewReplayRecorder[I](cfg.Identity, cfg.MaxPlayers, cfg.Codec, true)
		if err != nil {
			return nil, err
		}
		s.recorder = rec
	}
	// If there are no remote peers active, we can start immediately.
	if s.activeMask.Without(s.me) == 0 {
		if !s.delayKnown {
			s.delay = 0
			s.delayKnown = true
		}
		s.status = StatusRunning
		s.localNext = int64(s.delay)
	}
	return s, nil
}

// Frame returns the next frame to be simulated.
func (s *NPlayerSession[I]) Frame() int64 { return s.frame }

// Status returns the current lifecycle status.
func (s *NPlayerSession[I]) Status() Status { return s.status }

// Err returns the terminal session error, if any.
func (s *NPlayerSession[I]) Err() error { return s.err }

// ActiveMask returns the current active player slot bitmask.
func (s *NPlayerSession[I]) ActiveMask() PlayerMask { return s.activeMask }

// InputDelay returns the configured or auto-selected input delay D.
func (s *NPlayerSession[I]) InputDelay() int { return s.delay }

// Stats returns a copy of the session diagnostics counters.
func (s *NPlayerSession[I]) Stats() Stats { return s.stats }

// DriftStats returns the FNV-1a checksum drift detector statistics.
func (s *NPlayerSession[I]) DriftStats() DriftStats { return s.drift.Stats() }

// ChangedFrom returns the earliest frame affected by simulation or rollback on
// the last Advance call, or -1 if no frame was simulated.
func (s *NPlayerSession[I]) ChangedFrom() int64 { return s.changedFrom }

// ReplayRecorder returns the attached 128-tick replay recorder, or nil if
// EnableReplay was false.
func (s *NPlayerSession[I]) ReplayRecorder() *ReplayRecorder[I] { return s.recorder }

// ReplaySnapshot returns a compact 128-tick GNRP v1 replay snapshot when
// EnableReplay is enabled, or nil otherwise.
func (s *NPlayerSession[I]) ReplaySnapshot() *ReplaySnapshot {
	if s.recorder == nil {
		return nil
	}
	return s.recorder.Snapshot()
}

// ConfirmedFrame returns the number of leading frames for which all currently
// active player slots have confirmed inputs.
func (s *NPlayerSession[I]) ConfirmedFrame() int64 {
	c := s.localNext
	for m := uint32(s.activeMask.Without(s.me)); m != 0; m &= m - 1 {
		slot := bits.TrailingZeros32(m)
		if s.peers[slot].confirmed < c {
			c = s.peers[slot].confirmed
		}
	}
	return c
}

// JoinPlayer activates slot with an optional transport. Frames before the
// current session frame use the zero input for that slot.
func (s *NPlayerSession[I]) JoinPlayer(slot int, tr Transport) error {
	if slot < 0 || slot >= s.maxPlayers {
		return fmt.Errorf("netplay: player slot %d out of 0..%d", slot, s.maxPlayers-1)
	}
	if slot == s.me {
		return errors.New("netplay: cannot replace local player slot")
	}
	if tr != nil {
		s.peers[slot].tr = tr
	}
	if !s.activeMask.Has(slot) {
		s.activeMask = s.activeMask.With(slot)
		// Backfill confirmed cursor up to current frame so joining mid-match
		// does not immediately trigger a stall on historical frames. Only
		// frames the ring slot still represents may be written: writing an
		// evicted frame would alias (and erase) a newer frame's slot,
		// including queued future inputs of other players.
		for f := int64(0); f < s.frame; f++ {
			if tick := s.ring.slot(f); tick.frame == f {
				s.ring.SetConfirmed(f, slot, s.zero)
			}
		}
		if s.peers[slot].confirmed < s.frame {
			s.peers[slot].confirmed = s.frame
		}
		if s.peers[slot].ack < s.frame {
			s.peers[slot].ack = s.frame
		}
	}
	return nil
}

// LeavePlayer deactivates slot so it no longer blocks confirmation or stalls.
func (s *NPlayerSession[I]) LeavePlayer(slot int) error {
	if slot < 0 || slot >= s.maxPlayers {
		return fmt.Errorf("netplay: player slot %d out of 0..%d", slot, s.maxPlayers-1)
	}
	if slot == s.me {
		return errors.New("netplay: cannot deactivate local player slot")
	}
	s.activeMask = s.activeMask.Without(slot)
	return nil
}

// SetActiveMask updates active remote player slots to match mask (preserving
// the local player bit).
func (s *NPlayerSession[I]) SetActiveMask(mask PlayerMask) {
	mask = (mask & FullPlayerMask(s.maxPlayers)).With(s.me)
	added := mask &^ s.activeMask
	added.ForEach(func(slot int) {
		_ = s.JoinPlayer(slot, s.peers[slot].tr)
	})
	removed := s.activeMask &^ mask
	removed.ForEach(func(slot int) {
		if slot != s.me {
			s.activeMask = s.activeMask.Without(slot)
		}
	})
}

// EventsFrom appends retained events for frames [from, Frame()) in frame and
// emission order.
func (s *NPlayerSession[I]) EventsFrom(from int64, dst []Event) []Event {
	if lo := s.frame - int64(s.nring) + 1; from < lo {
		from = lo
	}
	if from < 0 {
		from = 0
	}
	for f := from; f < s.frame; f++ {
		idx := f % int64(s.nring)
		if s.stFrame[idx] == f {
			dst = append(dst, s.evs[idx]...)
		}
	}
	return dst
}

func (s *NPlayerSession[I]) end(err error) {
	if s.status != StatusEnded {
		s.status, s.err = StatusEnded, err
	}
}

// Advance runs one simulation tick at monotonic clock time now with the local
// player's input. Steady-state execution does not allocate.
func (s *NPlayerSession[I]) Advance(now time.Duration, local I) Outcome {
	if s.status == StatusEnded {
		return OutcomeEnded
	}
	s.now = now
	s.changedFrom = noFrame
	s.sinceWait++
	s.poll(now)
	if s.status == StatusEnded {
		return OutcomeEnded
	}
	if s.status == StatusHandshake {
		if !s.hsStarted {
			s.hsStarted, s.hsStart = true, now
		}
		if now-s.hsStart > s.cfg.HandshakeTimeout {
			s.end(ErrDisconnect)
			return OutcomeEnded
		}
		s.maybeStart(now)
		s.sendAllHello(now)
		return OutcomeHandshake
	}

	if s.firstBad != noFrame && s.firstBad < s.frame {
		s.rollback(s.firstBad)
		if s.status == StatusEnded {
			return OutcomeEnded
		}
	}
	s.firstBad = noFrame

	confirmed := s.ConfirmedFrame()
	s.tryCheckpoints(s.frame-1, confirmed)
	if s.status == StatusEnded {
		return OutcomeEnded
	}
	s.flushReplay(s.frame-1, confirmed)

	if s.shouldStall(confirmed) {
		if !s.stalling {
			s.stalling, s.stallSince = true, now
		}
		s.stats.StallTicks++
		if now-s.stallSince > s.cfg.StallTimeout {
			s.end(ErrDisconnect)
			return OutcomeEnded
		}
		s.sendAllInput(now)
		return OutcomeStalled
	}
	s.stalling = false

	if s.maxAdv() > 1 && s.sinceWait >= s.cfg.SyncInterval {
		s.sinceWait = 0
		s.stats.WaitTicks++
		s.sendAllInput(now)
		return OutcomeWaited
	}

	g := s.frame + int64(s.delay)
	s.ring.SetConfirmed(g, s.me, local)
	if g+1 > s.localNext {
		s.localNext = g + 1
	}
	s.stepFrame(s.frame, false)
	if s.changedFrom == noFrame {
		s.changedFrom = s.frame
	}
	s.frame++

	confirmed = s.ConfirmedFrame()
	s.tryCheckpoints(s.frame-1, confirmed)
	s.flushReplay(s.frame-1, confirmed)

	s.sendAllInput(now)
	if s.status == StatusEnded {
		return OutcomeEnded
	}
	return OutcomeAdvanced
}

func (s *NPlayerSession[I]) shouldStall(confirmed int64) bool {
	if s.frame-confirmed >= s.win {
		return true
	}
	for m := uint32(s.activeMask.Without(s.me)); m != 0; m &= m - 1 {
		slot := bits.TrailingZeros32(m)
		if s.localNext-s.peers[slot].ack >= historyFrames-16 {
			return true
		}
	}
	return false
}

func (s *NPlayerSession[I]) maxAdv() float64 {
	var best float64
	have := false
	for m := uint32(s.activeMask.Without(s.me)); m != 0; m &= m - 1 {
		slot := bits.TrailingZeros32(m)
		p := &s.peers[slot]
		if p.haveAdv && (!have || p.adv > best) {
			best, have = p.adv, true
		}
	}
	if !have {
		return 0
	}
	return best
}

func (s *NPlayerSession[I]) stepFrame(g int64, isResim bool) {
	idx := g % int64(s.nring)
	s.states[idx] = s.game.Save(s.states[idx][:0])
	s.stFrame[idx] = g

	// Resimulation must use the membership frame g was originally stepped
	// with, not the current one: a player who joined or left since then
	// neither loses nor gains an input for g.
	mask := s.activeMask
	if isResim {
		if used := s.ring.UsedMask(g); used != 0 {
			mask = used
		}
	}

	var predMask PlayerMask
	for p := 0; p < s.maxPlayers; p++ {
		if !mask.Has(p) {
			s.inSlice[p] = s.zero
			continue
		}
		if p == s.me {
			if in, ok := s.ring.GetConfirmed(g, p); ok {
				s.inSlice[p] = in
			} else {
				s.inSlice[p] = s.zero
			}
			continue
		}
		if in, ok := s.ring.GetConfirmed(g, p); ok {
			s.inSlice[p] = in
		} else {
			last := s.zero
			if s.peers[p].haveLast {
				last = s.peers[p].lastInput
			}
			s.inSlice[p] = s.pred(p, last, g)
			predMask = predMask.With(p)
		}
	}

	s.ring.RecordUsed(g, s.inSlice, mask)
	if isResim {
		if s.cfg.OnResimulate != nil {
			s.cfg.OnResimulate(g, s.inSlice, predMask)
		}
	} else if s.cfg.OnStep != nil {
		s.cfg.OnStep(g, s.inSlice, predMask)
	}
	s.game.Step(s.inSlice)
	evs := s.game.Events(s.evs[idx][:0])
	for k := range evs {
		evs[k].Frame = g
	}
	s.evs[idx] = evs
}

func (s *NPlayerSession[I]) rollback(f int64) {
	idx := f % int64(s.nring)
	if s.stFrame[idx] != f {
		s.end(fmt.Errorf("netplay: internal: no saved state for frame %d", f))
		return
	}
	if err := s.game.Load(s.states[idx]); err != nil {
		s.end(err)
		return
	}
	depth := int(s.frame - f)
	s.stats.Rollbacks++
	s.stats.RolledBackFrames += depth
	if depth > s.stats.MaxRollbackDepth {
		s.stats.MaxRollbackDepth = depth
	}
	if s.cfg.OnRollback != nil {
		s.cfg.OnRollback(f, s.frame)
	}
	for g := f; g < s.frame; g++ {
		s.stepFrame(g, true)
	}
	s.changedFrom = f
}

func (s *NPlayerSession[I]) tryCheckpoints(limit, confirmed int64) {
	for s.nextCheck <= limit && s.nextCheck <= confirmed {
		f := s.nextCheck
		idx := f % int64(s.nring)
		if s.stFrame[idx] != f {
			if limit-f >= int64(s.nring) {
				s.nextCheck += s.k
				continue
			}
			return
		}
		s.nextCheck += s.k
		sum, driftErr := s.drift.RecordLocal(f, s.states[idx])
		s.stats.Checksums++
		if s.nRecent < maxSums {
			s.recentSum[s.nRecent] = sumEntry{frame: uint32(f), sum: sum}
			s.nRecent++
		} else {
			copy(s.recentSum[:], s.recentSum[1:])
			s.recentSum[maxSums-1] = sumEntry{frame: uint32(f), sum: sum}
		}
		if s.cfg.OnChecksum != nil {
			s.cfg.OnChecksum(f, sum)
		}
		if driftErr != nil {
			s.handleDrift(driftErr)
			if s.status == StatusEnded {
				return
			}
		}
	}
}

func (s *NPlayerSession[I]) handleDrift(err *DriftError) {
	s.stats.Mismatches++
	if s.cfg.OnDrift != nil {
		s.cfg.OnDrift(err)
	}
	if !s.cfg.ContinueOnDrift {
		s.end(err)
	}
}

func (s *NPlayerSession[I]) flushReplay(limit, confirmed int64) {
	if s.recorder == nil {
		return
	}
	for s.nextReplay <= limit && s.nextReplay < confirmed {
		f := s.nextReplay
		idx := f % int64(s.nring)
		if s.stFrame[idx] != f {
			if limit-f >= int64(s.nring) {
				s.nextReplay++
				continue
			}
			return
		}
		// Record with the membership f was simulated under, not the
		// current one.
		recordMask := s.activeMask
		if used := s.ring.UsedMask(f); used != 0 {
			recordMask = used
		}
		// Gather confirmed inputs for frame f without allocating.
		for p := 0; p < s.maxPlayers; p++ {
			if recordMask.Has(p) {
				if in, ok := s.ring.GetConfirmed(f, p); ok {
					s.inSlice[p] = in
				} else {
					s.inSlice[p] = s.zero
				}
			} else {
				s.inSlice[p] = s.zero
			}
		}
		var postSum uint64
		nextIdx := (f + 1) % int64(s.nring)
		if s.stFrame[nextIdx] == f+1 {
			postSum = Checksum(s.states[nextIdx])
		} else if f+1 == s.frame {
			s.replayPreBuf = s.game.Save(s.replayPreBuf[:0])
			postSum = Checksum(s.replayPreBuf)
		}
		s.recorder.RecordTick(f, recordMask, s.inSlice, s.states[idx], postSum)
		s.nextReplay++
	}
}

// ---- Network Poll / Send ----

func (s *NPlayerSession[I]) poll(now time.Duration) {
	if s.cfg.RelayTransport != nil {
		for n := 0; n < 512; n++ {
			m, ok := s.cfg.RelayTransport.Recv(s.rbuf[:])
			if !ok {
				break
			}
			s.stats.PacketsReceived++
			s.handlePacket(now, -1, s.rbuf[:m])
			if s.status == StatusEnded {
				return
			}
		}
	}
	for mask := uint32(s.activeMask.Without(s.me)); mask != 0; mask &= mask - 1 {
		slot := bits.TrailingZeros32(mask)
		if s.status == StatusEnded {
			return
		}
		tr := s.peers[slot].tr
		if tr == nil {
			continue
		}
		for n := 0; n < 256; n++ {
			m, ok := tr.Recv(s.rbuf[:])
			if !ok {
				break
			}
			s.stats.PacketsReceived++
			s.handlePacket(now, slot, s.rbuf[:m])
			if s.status == StatusEnded {
				return
			}
		}
	}
}

func (s *NPlayerSession[I]) handlePacket(now time.Duration, expectedSlot int, b []byte) {
	if len(b) < 16 || b[0] != nprotoVersion {
		s.stats.BadPackets++
		return
	}
	switch b[1] {
	case nptHello:
		s.handleNHello(now, expectedSlot, b)
	case nptInput:
		s.handleNInput(now, expectedSlot, b)
	default:
		s.stats.BadPackets++
	}
}

func (s *NPlayerSession[I]) handleNHello(now time.Duration, expectedSlot int, b []byte) {
	if len(b) != nHelloLen {
		s.stats.BadPackets++
		return
	}
	tag, sender, _, h := getNHeader(b)
	if tag != s.tag || sender < 0 || sender >= s.maxPlayers || sender == s.me {
		s.stats.BadPackets++
		return
	}
	if expectedSlot >= 0 && sender != expectedSlot {
		s.stats.BadPackets++
		return
	}
	if !bytes.Equal(b[32:64], s.cfg.Identity[:]) {
		s.sendAllHello(now)
		s.end(ErrIdentityMismatch)
		return
	}
	p := &s.peers[sender]
	s.notePeerHeader(now, p, &h)
	p.seen = true
	s.maybeStart(now)
}

func (s *NPlayerSession[I]) notePeerHeader(now time.Duration, p *nPeerState[I], h *header) bool {
	newest := !p.haveRecv || seqNewer(h.seq, p.recvSeq)
	if newest {
		p.haveRecv, p.recvSeq = true, h.seq
		p.echoUs, p.echoAt, p.haveEcho = h.sendUs, now, true
	}
	if h.hasEcho {
		d := micros(now) - h.echoUs - h.holdUs
		if !s.sentAny || (now-s.firstSendAt < staleEchoWindow && int32(h.echoUs-s.firstSend) < 0) {
			s.stats.StaleEchoes++
		} else if d < 1<<30 {
			sample := time.Duration(d) * time.Microsecond
			if s.status == StatusHandshake && !s.delayKnown {
				if sample > s.cfg.RTTCap {
					s.stats.RTTIgnored++
				} else {
					if p.hsCount == 0 || sample < p.hsMin {
						p.hsMin = sample
					}
					p.hsCount++
				}
			}
			if !p.haveRTT {
				p.rtt, p.haveRTT = sample, true
			} else {
				p.rtt += (sample - p.rtt) / 8
			}
		}
	}
	return newest
}

func (s *NPlayerSession[I]) maybeStart(now time.Duration) {
	if s.status != StatusHandshake {
		return
	}
	rem := s.activeMask.Without(s.me)
	allSeen := true
	enoughSamples := true
	var maxMinRTT time.Duration
	haveAnySample := false

	for m := uint32(rem); m != 0; m &= m - 1 {
		slot := bits.TrailingZeros32(m)
		p := &s.peers[slot]
		if !p.seen {
			allSeen = false
		}
		if p.hsCount < s.cfg.RTTSamples {
			enoughSamples = false
		}
		if p.hsCount > 0 {
			haveAnySample = true
			if p.hsMin > maxMinRTT {
				maxMinRTT = p.hsMin
			}
		}
	}
	if !allSeen {
		return
	}
	if !s.delayKnown {
		if s.firstPeer == 0 {
			s.firstPeer = now + 1
		}
		waited := now - (s.firstPeer - 1)
		switch {
		case enoughSamples || (haveAnySample && waited >= s.cfg.RTTWait):
			s.delay = SuggestDelay(maxMinRTT, s.cfg.FrameDuration, s.cfg.MaxRollback, s.cfg.MaxInputDelay)
		case waited >= s.cfg.RTTWait:
			s.delay = s.cfg.DelayFallback
			s.stats.DelayFallbacks++
		default:
			return
		}
		s.delayKnown = true
	}
	s.status = StatusRunning
	s.localNext = int64(s.delay)
	s.hsStart = now
}

func (s *NPlayerSession[I]) handleNInput(now time.Duration, expectedSlot int, b []byte) {
	pkt, ok := parseNInput(b, s.isz)
	if !ok || pkt.tag != s.tag || pkt.sender < 0 || pkt.sender >= s.maxPlayers || pkt.sender == s.me {
		s.stats.BadPackets++
		return
	}
	if expectedSlot >= 0 && pkt.sender != expectedSlot {
		s.stats.BadPackets++
		return
	}
	if !s.activeMask.Has(pkt.sender) {
		return
	}
	p := &s.peers[pkt.sender]
	newest := s.notePeerHeader(now, p, &pkt.header)
	if s.status == StatusHandshake {
		p.seen = true
		s.maybeStart(now)
		if s.status == StatusHandshake {
			return
		}
	}
	if newest {
		p.remFrame = int64(pkt.frame)
		rttFrames := float64(p.rtt) / float64(s.cfg.FrameDuration)
		sample := float64(s.frame) - (float64(pkt.frame) + rttFrames/2)
		if !p.haveAdv {
			p.adv, p.haveAdv = sample, true
		} else {
			p.adv += (sample - p.adv) * 0.25
		}
	}
	if a := int64(pkt.ack); a > s.localNext {
		s.stats.ImpossibleAcks++
	} else if a > p.ack {
		p.ack = a
	}

	futureLimit := s.localNext + s.win + int64(s.cfg.MaxInputDelay) + 4
inputs:
	for i := 0; i < pkt.count; i++ {
		f := int64(pkt.start) + int64(i)
		raw := pkt.entries[i*s.isz : (i+1)*s.isz]
		switch {
		case f < p.confirmed:
			s.stats.DuplicateEntries++
			if prev, ok := s.ring.GetConfirmed(f, pkt.sender); ok {
				s.codec.Put(s.checkBuf[0], prev)
				if !bytes.Equal(s.checkBuf[0], raw) {
					s.stats.ConflictingEntries++
				}
			}
		case f == p.confirmed:
			if f >= futureLimit {
				s.stats.FutureInputs++
				break inputs
			}
			in := s.codec.Get(raw)
			s.ring.SetConfirmed(f, pkt.sender, in)
			p.lastInput = in
			p.haveLast = true
			if f < s.frame {
				if usedIn, ok := s.ring.GetUsed(f, pkt.sender); ok {
					s.codec.Put(s.checkBuf[0], usedIn)
					if !bytes.Equal(s.checkBuf[0], raw) && (s.firstBad == noFrame || f < s.firstBad) {
						s.firstBad = f
					}
				}
			}
			p.confirmed++
		default:
			s.stats.BadPackets++
			break inputs
		}
	}

	for i := 0; i < pkt.nsums; i++ {
		se := pkt.sums[i]
		if driftErr := s.drift.RecordRemote(int64(se.frame), pkt.sender, se.sum); driftErr != nil {
			s.handleDrift(driftErr)
			if s.status == StatusEnded {
				return
			}
		}
	}
}

func (s *NPlayerSession[I]) makeHeader(typ byte, now time.Duration, p *nPeerState[I]) header {
	p.seq++
	sendUs := micros(now)
	if !s.sentAny {
		s.sentAny, s.firstSend, s.firstSendAt = true, sendUs, now
	}
	h := header{typ: typ, seq: p.seq, sendUs: sendUs}
	if p.haveEcho {
		h.hasEcho, h.echoUs, h.holdUs = true, p.echoUs, micros(now-p.echoAt)
	}
	return h
}

func (s *NPlayerSession[I]) sendAllHello(now time.Duration) {
	if s.cfg.RelayTransport != nil {
		h := s.makeHeader(nptHello, now, &s.peers[s.me])
		b := s.pkt[:nHelloLen]
		putNHeader(b, nptHello, s.tag, s.me, s.activeMask, &h)
		copy(b[32:64], s.cfg.Identity[:])
		if err := s.cfg.RelayTransport.Send(b); err == nil {
			s.stats.PacketsSent++
		}
	}
	for m := uint32(s.activeMask.Without(s.me)); m != 0; m &= m - 1 {
		slot := bits.TrailingZeros32(m)
		p := &s.peers[slot]
		if p.tr == nil {
			continue
		}
		h := s.makeHeader(nptHello, now, p)
		b := s.pkt[:nHelloLen]
		putNHeader(b, nptHello, s.tag, s.me, s.activeMask, &h)
		copy(b[32:64], s.cfg.Identity[:])
		if err := p.tr.Send(b); err == nil {
			s.stats.PacketsSent++
		}
	}
}

func (s *NPlayerSession[I]) sendInputTo(now time.Duration, tr Transport, p *nPeerState[I], peerAck, ourConfirmedOfPeer int64) {
	start := peerAck
	if min := s.localNext - int64(historyFrames-16); start < min {
		start = min
	}
	if start < 0 {
		start = 0
	}
	count := int(s.localNext - start)
	if max := maxNEntries(s.isz); count > max {
		count = max
	}
	if count < 0 {
		count = 0
	}
	nsums := s.nRecent
	n := nInputHdr + count*s.isz + nsums*sumLen
	b := s.pkt[:n]
	h := s.makeHeader(nptInput, now, p)
	putNHeader(b, nptInput, s.tag, s.me, s.activeMask, &h)
	binary.LittleEndian.PutUint32(b[32:], uint32(s.frame))
	binary.LittleEndian.PutUint32(b[36:], uint32(ourConfirmedOfPeer))
	binary.LittleEndian.PutUint32(b[40:], uint32(start))
	binary.LittleEndian.PutUint16(b[44:], uint16(count))
	b[46] = byte(nsums)
	o := nInputHdr
	for i := 0; i < count; i++ {
		in, _ := s.ring.GetConfirmed(start+int64(i), s.me)
		s.codec.Put(b[o:], in)
		o += s.isz
	}
	for i := 0; i < nsums; i++ {
		se := s.recentSum[i]
		binary.LittleEndian.PutUint32(b[o:], se.frame)
		binary.LittleEndian.PutUint64(b[o+4:], se.sum)
		b[o+12] = se.epoch
		o += sumLen
	}
	if err := tr.Send(b); err == nil {
		s.stats.PacketsSent++
	}
}

func (s *NPlayerSession[I]) sendAllInput(now time.Duration) {
	if s.cfg.RelayTransport != nil {
		minAck := s.localNext
		minConf := s.ConfirmedFrame()
		for m := uint32(s.activeMask.Without(s.me)); m != 0; m &= m - 1 {
			slot := bits.TrailingZeros32(m)
			if s.peers[slot].ack < minAck {
				minAck = s.peers[slot].ack
			}
		}
		s.sendInputTo(now, s.cfg.RelayTransport, &s.peers[s.me], minAck, minConf)
	}
	for m := uint32(s.activeMask.Without(s.me)); m != 0; m &= m - 1 {
		slot := bits.TrailingZeros32(m)
		p := &s.peers[slot]
		if p.tr == nil {
			continue
		}
		s.sendInputTo(now, p.tr, p, p.ack, p.confirmed)
	}
}

// ---- Compact 128-Tick Binary Replay Snapshot / Recorder (GNRP v1) ----

const (
	gnrpMagic           = "GNRP"
	gnrpVersion  uint16 = 1
	gnrpHdrSize         = 4 + 2 + 2 + 32 + 8 + 2 + 1 + 1 + 4 + 8 // 64 bytes
	gnrpFlagTick uint16 = 1 << 0
)

// ReplaySnapshotTick is one tick entry inside a ReplaySnapshot.
type ReplaySnapshotTick struct {
	ActiveMask   PlayerMask
	PackedInputs []byte // popcount(ActiveMask) * InputSize bytes, ascending slot order
	Checksum     uint64 // optional post-tick FNV-1a checksum when HasTickChecksums is true
}

// ReplaySnapshot is a compact, self-contained 128-tick binary replay snapshot
// encoded with the GNRP v1 codec.
type ReplaySnapshot struct {
	Identity         [32]byte
	BaseFrame        int64
	MaxPlayers       int
	InputSize        int
	HasTickChecksums bool
	InitialState     []byte
	FinalChecksum    uint64
	Ticks            []ReplaySnapshotTick
}

// Marshal encodes the ReplaySnapshot into the compact GNRP v1 binary format.
func (s *ReplaySnapshot) Marshal() ([]byte, error) {
	if len(s.Ticks) > ReplayWindowTicks {
		return nil, fmt.Errorf("%w: tick count %d exceeds %d", ErrReplayFormat, len(s.Ticks), ReplayWindowTicks)
	}
	if s.MaxPlayers < 1 || s.MaxPlayers > MaxNPlayers {
		return nil, fmt.Errorf("%w: invalid MaxPlayers %d", ErrReplayFormat, s.MaxPlayers)
	}
	if s.InputSize < 1 || s.InputSize > 64 {
		return nil, fmt.Errorf("%w: invalid InputSize %d", ErrReplayFormat, s.InputSize)
	}
	tickBytes := 0
	for i := range s.Ticks {
		want := s.Ticks[i].ActiveMask.Count() * s.InputSize
		if len(s.Ticks[i].PackedInputs) != want {
			return nil, fmt.Errorf("%w: tick %d input bytes=%d want %d", ErrReplayFormat, i, len(s.Ticks[i].PackedInputs), want)
		}
		tickBytes += 4 + want
		if s.HasTickChecksums {
			tickBytes += 8
		}
	}

	b := make([]byte, 0, gnrpHdrSize+len(s.InitialState)+tickBytes+8)
	le := binary.LittleEndian
	var flags uint16
	if s.HasTickChecksums {
		flags |= gnrpFlagTick
	}
	b = append(b, gnrpMagic...)
	b = le.AppendUint16(b, gnrpVersion)
	b = le.AppendUint16(b, flags)
	b = append(b, s.Identity[:]...)
	b = le.AppendUint64(b, uint64(s.BaseFrame))
	b = le.AppendUint16(b, uint16(len(s.Ticks)))
	b = append(b, byte(s.MaxPlayers))
	b = append(b, byte(s.InputSize))
	b = le.AppendUint32(b, uint32(len(s.InitialState)))
	b = le.AppendUint64(b, s.FinalChecksum)
	b = append(b, s.InitialState...)
	for i := range s.Ticks {
		tk := &s.Ticks[i]
		b = le.AppendUint32(b, uint32(tk.ActiveMask))
		if s.HasTickChecksums {
			b = le.AppendUint64(b, tk.Checksum)
		}
		b = append(b, tk.PackedInputs...)
	}
	return le.AppendUint64(b, Checksum(b)), nil
}

// UnmarshalGNRP decodes and validates a GNRP v1 binary replay snapshot.
func UnmarshalGNRP(b []byte) (*ReplaySnapshot, error) {
	if len(b) < gnrpHdrSize+8 || string(b[:4]) != gnrpMagic {
		return nil, ErrReplayFormat
	}
	le := binary.LittleEndian
	if v := le.Uint16(b[4:]); v != gnrpVersion {
		return nil, fmt.Errorf("%w: %d", ErrReplayVersion, v)
	}
	if le.Uint64(b[len(b)-8:]) != Checksum(b[:len(b)-8]) {
		return nil, fmt.Errorf("%w: trailer checksum", ErrReplayFormat)
	}
	flags := le.Uint16(b[6:])
	baseFrame := int64(le.Uint64(b[40:]))
	tickCount := int(le.Uint16(b[48:]))
	maxPlayers := int(b[50])
	inputSize := int(b[51])
	initLen := int(le.Uint32(b[52:]))
	finalSum := le.Uint64(b[56:])

	if tickCount > ReplayWindowTicks || maxPlayers < 1 || maxPlayers > MaxNPlayers || inputSize < 1 || inputSize > 64 {
		return nil, ErrReplayFormat
	}
	o := gnrpHdrSize
	payloadEnd := len(b) - 8
	if initLen < 0 || o+initLen > payloadEnd {
		return nil, fmt.Errorf("%w: initial state length", ErrReplayFormat)
	}
	snap := &ReplaySnapshot{
		BaseFrame:        baseFrame,
		MaxPlayers:       maxPlayers,
		InputSize:        inputSize,
		HasTickChecksums: flags&gnrpFlagTick != 0,
		InitialState:     append([]byte(nil), b[o:o+initLen]...),
		FinalChecksum:    finalSum,
		Ticks:            make([]ReplaySnapshotTick, tickCount),
	}
	copy(snap.Identity[:], b[8:40])
	o += initLen

	validSlots := FullPlayerMask(maxPlayers)
	for i := 0; i < tickCount; i++ {
		if o+4 > payloadEnd {
			return nil, fmt.Errorf("%w: truncated tick header", ErrReplayFormat)
		}
		mask := PlayerMask(le.Uint32(b[o:]))
		o += 4
		if mask&^validSlots != 0 {
			return nil, fmt.Errorf("%w: invalid player mask", ErrReplayFormat)
		}
		var tkSum uint64
		if snap.HasTickChecksums {
			if o+8 > payloadEnd {
				return nil, fmt.Errorf("%w: truncated tick checksum", ErrReplayFormat)
			}
			tkSum = le.Uint64(b[o:])
			o += 8
		}
		inLen := mask.Count() * inputSize
		if o+inLen > payloadEnd {
			return nil, fmt.Errorf("%w: truncated tick inputs", ErrReplayFormat)
		}
		snap.Ticks[i] = ReplaySnapshotTick{
			ActiveMask:   mask,
			PackedInputs: append([]byte(nil), b[o:o+inLen]...),
			Checksum:     tkSum,
		}
		o += inLen
	}
	if o != payloadEnd {
		return nil, fmt.Errorf("%w: trailing bytes", ErrReplayFormat)
	}
	return snap, nil
}

// VerifyReplaySnapshot re-simulates snap from InitialState using a fresh game
// and verifies per-tick (when present) and final FNV-1a checksums.
func VerifyReplaySnapshot[I any](snap *ReplaySnapshot, identity [32]byte, newGame func() Game[I], codec Codec[I]) error {
	if snap == nil {
		return ErrReplayFormat
	}
	if snap.Identity != identity {
		return ErrIdentityMismatch
	}
	isz := codec.Size()
	if snap.InputSize != isz || snap.MaxPlayers < 1 || snap.MaxPlayers > MaxNPlayers {
		return ErrReplayFormat
	}
	g := newGame()
	if err := g.Load(snap.InitialState); err != nil {
		return err
	}
	in := make([]I, snap.MaxPlayers)
	var zero I
	var buf []byte
	for i := range snap.Ticks {
		tk := &snap.Ticks[i]
		for p := 0; p < snap.MaxPlayers; p++ {
			in[p] = zero
		}
		off := 0
		var errBad error
		tk.ActiveMask.ForEach(func(slot int) {
			if slot >= snap.MaxPlayers || off+isz > len(tk.PackedInputs) {
				errBad = ErrReplayFormat
				return
			}
			in[slot] = codec.Get(tk.PackedInputs[off : off+isz])
			off += isz
		})
		if errBad != nil || off != len(tk.PackedInputs) {
			return ErrReplayFormat
		}
		g.Step(in)
		if snap.HasTickChecksums {
			buf = g.Save(buf[:0])
			got := Checksum(buf)
			if got != tk.Checksum {
				return &ReplayDivergeError{
					Frame: uint32(snap.BaseFrame + int64(i) + 1),
					Want:  tk.Checksum,
					Got:   got,
				}
			}
		}
	}
	if len(snap.Ticks) > 0 {
		buf = g.Save(buf[:0])
		if got := Checksum(buf); got != snap.FinalChecksum {
			return &ReplayDivergeError{
				Frame: uint32(snap.BaseFrame + int64(len(snap.Ticks))),
				Want:  snap.FinalChecksum,
				Got:   got,
			}
		}
	}
	return nil
}

type recorderSlot struct {
	frame        int64
	activeMask   PlayerMask
	packedInputs []byte
	preState     []byte
	postChecksum uint64
}

// ReplayRecorder records a rolling window of up to ReplayWindowTicks (128)
// confirmed N-player ticks and produces compact GNRP v1 binary snapshots.
// Steady-state RecordTick calls do not allocate.
type ReplayRecorder[I any] struct {
	identity   [32]byte
	maxPlayers int
	codec      Codec[I]
	isz        int
	withSums   bool

	slots [ReplayWindowTicks]recorderSlot
	head  int
	count int
}

// NewReplayRecorder creates a 128-tick rolling replay recorder.
func NewReplayRecorder[I any](identity [32]byte, maxPlayers int, codec Codec[I], includeTickChecksums bool) (*ReplayRecorder[I], error) {
	if codec == nil {
		return nil, errors.New("netplay: Codec is required")
	}
	if maxPlayers < 1 || maxPlayers > MaxNPlayers {
		return nil, fmt.Errorf("netplay: MaxPlayers must be 1..%d", MaxNPlayers)
	}
	isz := codec.Size()
	if isz < 1 || isz > 64 {
		return nil, errors.New("netplay: input size must be 1 to 64 bytes")
	}
	r := &ReplayRecorder[I]{
		identity:   identity,
		maxPlayers: maxPlayers,
		codec:      codec,
		isz:        isz,
		withSums:   includeTickChecksums,
	}
	for i := range r.slots {
		r.slots[i].packedInputs = make([]byte, 0, maxPlayers*isz)
		r.slots[i].preState = make([]byte, 0, 512)
	}
	return r, nil
}

// RecordTick appends one confirmed tick to the 128-tick rolling ring.
// preState is the deterministic Game.Save blob immediately before Step(inputs).
func (r *ReplayRecorder[I]) RecordTick(frame int64, activeMask PlayerMask, inputs []I, preState []byte, postTickChecksum uint64) {
	var idx int
	if r.count < ReplayWindowTicks {
		idx = (r.head + r.count) % ReplayWindowTicks
		r.count++
	} else {
		idx = r.head
		r.head = (r.head + 1) % ReplayWindowTicks
	}
	sl := &r.slots[idx]
	sl.frame = frame
	sl.activeMask = activeMask & FullPlayerMask(r.maxPlayers)
	sl.postChecksum = postTickChecksum
	sl.preState = append(sl.preState[:0], preState...)

	need := sl.activeMask.Count() * r.isz
	if cap(sl.packedInputs) < need {
		sl.packedInputs = make([]byte, need)
	} else {
		sl.packedInputs = sl.packedInputs[:need]
	}
	off := 0
	for m := uint32(sl.activeMask); m != 0; m &= m - 1 {
		slot := bits.TrailingZeros32(m)
		if slot < len(inputs) {
			r.codec.Put(sl.packedInputs[off:off+r.isz], inputs[slot])
		} else {
			var zero I
			r.codec.Put(sl.packedInputs[off:off+r.isz], zero)
		}
		off += r.isz
	}
}

// Len returns the number of ticks currently held in the 128-tick ring.
func (r *ReplayRecorder[I]) Len() int { return r.count }

// Snapshot materializes an immutable ReplaySnapshot covering the retained ticks.
func (r *ReplayRecorder[I]) Snapshot() *ReplaySnapshot {
	if r.count == 0 {
		return &ReplaySnapshot{
			Identity:         r.identity,
			MaxPlayers:       r.maxPlayers,
			InputSize:        r.isz,
			HasTickChecksums: r.withSums,
		}
	}
	oldest := &r.slots[r.head]
	newest := &r.slots[(r.head+r.count-1)%ReplayWindowTicks]
	snap := &ReplaySnapshot{
		Identity:         r.identity,
		BaseFrame:        oldest.frame,
		MaxPlayers:       r.maxPlayers,
		InputSize:        r.isz,
		HasTickChecksums: r.withSums,
		InitialState:     append([]byte(nil), oldest.preState...),
		FinalChecksum:    newest.postChecksum,
		Ticks:            make([]ReplaySnapshotTick, r.count),
	}
	for i := 0; i < r.count; i++ {
		sl := &r.slots[(r.head+i)%ReplayWindowTicks]
		snap.Ticks[i] = ReplaySnapshotTick{
			ActiveMask:   sl.activeMask,
			PackedInputs: append([]byte(nil), sl.packedInputs...),
			Checksum:     sl.postChecksum,
		}
	}
	return snap
}

// Marshal encodes the current 128-tick window in GNRP v1 binary format.
func (r *ReplayRecorder[I]) Marshal() ([]byte, error) {
	return r.Snapshot().Marshal()
}
