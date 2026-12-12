package worklet

import (
	"bytes"
	"encoding/binary"
	"math"
	"reflect"
	"testing"
)

func validCaptureStart() CaptureStart {
	return CaptureStart{
		LeadFrames: 48000,
		Clicks: []CaptureClick{
			{Frame: -48000, Amplitude: 0.2, PulseFrames: 32},
			{Frame: -24000, Amplitude: 0.12, PulseFrames: 32},
			{Frame: -1200, Amplitude: 0.12, PulseFrames: 16},
		},
		Commands: []byte{1, 2, 3},
	}
}

func validCaptureChunk() CaptureChunk {
	return CaptureChunk{
		Seq: 10, EngineEpoch: 1, DeviceEpoch: 2,
		EngineFrame: -128, DeviceFrame: 1000,
		Rate: 48000, Period: 128, Frames: 128, Channels: 2,
		Flags: CaptureFlagLeadIn,
		PCM:   make([]byte, 128*2*4),
	}
}

func TestCapturePacketStartAcceptsNegativePrerollClicks(t *testing.T) {
	if err := validCaptureStart().Validate(); err != nil {
		t.Fatalf("valid start rejected: %v", err)
	}
}

func TestCapturePacketStartRejectsBadClicksAndLead(t *testing.T) {
	cases := []struct {
		name   string
		mutate func(*CaptureStart)
	}{
		{"negative lead", func(s *CaptureStart) { s.LeadFrames = -1 }},
		{"lead overflow", func(s *CaptureStart) { s.LeadFrames = int64(CaptureMaxSafeInteger) + 1 }},
		{"unsorted clicks", func(s *CaptureStart) { s.Clicks[1].Frame, s.Clicks[2].Frame = s.Clicks[2].Frame, s.Clicks[1].Frame }},
		{"duplicate click", func(s *CaptureStart) { s.Clicks[1].Frame = s.Clicks[0].Frame }},
		{"overlapping clicks", func(s *CaptureStart) { s.Clicks[1].Frame = s.Clicks[0].Frame + 16 }},
		{"click before lead", func(s *CaptureStart) { s.Clicks[0].Frame = -s.LeadFrames - 1 }},
		{"click at onset", func(s *CaptureStart) { s.Clicks[2].Frame = 0 }},
		{"pulse crosses onset", func(s *CaptureStart) { s.Clicks[2].Frame = -8 }},
		{"zero amplitude", func(s *CaptureStart) { s.Clicks[0].Amplitude = 0 }},
		{"amplitude too large", func(s *CaptureStart) { s.Clicks[0].Amplitude = 1.01 }},
		{"amplitude NaN", func(s *CaptureStart) { s.Clicks[0].Amplitude = float32(math.NaN()) }},
		{"amplitude Inf", func(s *CaptureStart) { s.Clicks[0].Amplitude = float32(math.Inf(1)) }},
		{"zero pulse", func(s *CaptureStart) { s.Clicks[0].PulseFrames = 0 }},
		{"pulse too long", func(s *CaptureStart) { s.Clicks[0].PulseFrames = CaptureSlotFrames + 1 }},
		{"commands too large", func(s *CaptureStart) { s.Commands = make([]byte, CaptureMaxCommandsBytes+1) }},
	}
	for _, tc := range cases {
		s := validCaptureStart()
		tc.mutate(&s)
		if err := s.Validate(); err == nil {
			t.Errorf("%s: invalid start accepted: %+v", tc.name, s)
		}
	}
	// Clicks are optional and must fit the lead region even when free-running.
	s := validCaptureStart()
	s.FreeRun = true
	s.Clicks = s.Clicks[:0]
	if err := s.Validate(); err != nil {
		t.Fatalf("click-free free-run start rejected: %v", err)
	}
	s.Clicks = []CaptureClick{{Frame: 0, Amplitude: 0.2, PulseFrames: 32}}
	if err := s.Validate(); err == nil {
		t.Fatal("click at frame 0 accepted when free-running")
	}
	// Too many clicks is rejected before any sorting work matters.
	s = validCaptureStart()
	s.LeadFrames = int64(CaptureMaxSafeInteger)
	s.Clicks = make([]CaptureClick, CaptureMaxClicks+1)
	for i := range s.Clicks {
		s.Clicks[i] = CaptureClick{Frame: -s.LeadFrames + int64(i)*4096, Amplitude: 0.1, PulseFrames: 32}
	}
	if err := s.Validate(); err == nil {
		t.Fatal("oversized click list accepted")
	}
}

func TestCapturePacketChunkAcceptsNegativePreroll(t *testing.T) {
	c := validCaptureChunk()
	if err := c.Validate(); err != nil {
		t.Fatalf("valid preroll chunk rejected: %v", err)
	}
	end, err := c.EndEngineFrame()
	if err != nil || end != 0 {
		t.Fatalf("end = %d, %v; want 0, nil", end, err)
	}
}

func TestCapturePacketChunkRejectsBadLengthsAndFlags(t *testing.T) {
	cases := []struct {
		name   string
		mutate func(*CaptureChunk)
	}{
		{"zero frames", func(c *CaptureChunk) { c.Frames = 0 }},
		{"frames over period", func(c *CaptureChunk) { c.Frames = c.Period + 1; c.PCM = make([]byte, c.Frames*8) }},
		{"zero period", func(c *CaptureChunk) { c.Period = 0 }},
		{"period too large", func(c *CaptureChunk) { c.Period = CaptureSlotFrames + 1 }},
		{"zero channels", func(c *CaptureChunk) { c.Channels = 0 }},
		{"three channels", func(c *CaptureChunk) { c.Channels = 3; c.PCM = make([]byte, c.Frames*3*4) }},
		{"rate too low", func(c *CaptureChunk) { c.Rate = 7999 }},
		{"rate too high", func(c *CaptureChunk) { c.Rate = 192001 }},
		{"short PCM", func(c *CaptureChunk) { c.PCM = c.PCM[:len(c.PCM)-4] }},
		{"long PCM", func(c *CaptureChunk) { c.PCM = append(c.PCM, 0, 0, 0, 0) }},
		{"nil PCM", func(c *CaptureChunk) { c.PCM = nil }},
		{"partial sample", func(c *CaptureChunk) { c.PCM = c.PCM[:len(c.PCM)-1] }},
		{"gap without flag", func(c *CaptureChunk) { c.GapFrames = 16 }},
		{"gap flag without gap", func(c *CaptureChunk) { c.Flags |= CaptureFlagGap }},
		{"lead flag on onset chunk", func(c *CaptureChunk) { c.EngineFrame = 0; c.Flags = 0 }}, // valid shape; replaced below
		{"unknown flag", func(c *CaptureChunk) { c.Flags |= 1 << 20 }},
	}
	for _, tc := range cases {
		c := validCaptureChunk()
		tc.mutate(&c)
		err := c.Validate()
		if tc.name == "lead flag on onset chunk" {
			// EngineFrame 0 with no flags is valid; the lead variant is checked next.
			if err != nil {
				t.Errorf("%s: onset chunk rejected: %v", tc.name, err)
			}
			continue
		}
		if err == nil {
			t.Errorf("%s: invalid chunk accepted: %+v", tc.name, c)
		}
	}
	// A lead-in flag must describe a chunk wholly before frame 0, and a chunk
	// must not straddle the onset split point.
	c := validCaptureChunk()
	c.EngineFrame = 0
	if err := c.Validate(); err == nil {
		t.Fatal("lead-in flag on onset chunk accepted")
	}
	c = validCaptureChunk()
	c.EngineFrame = -64
	c.Flags = 0
	if err := c.Validate(); err == nil {
		t.Fatal("chunk straddling engine frame 0 accepted")
	}
}

func TestCapturePacketChunkRejectsOverflowAndUnsafeCounters(t *testing.T) {
	cases := []struct {
		name   string
		mutate func(*CaptureChunk)
	}{
		{"seq unsafe", func(c *CaptureChunk) { c.Seq = CaptureMaxSafeInteger + 1 }},
		{"engine epoch unsafe", func(c *CaptureChunk) { c.EngineEpoch = CaptureMaxSafeInteger + 1 }},
		{"device epoch unsafe", func(c *CaptureChunk) { c.DeviceEpoch = CaptureMaxSafeInteger + 1 }},
		{"device frame unsafe", func(c *CaptureChunk) { c.DeviceFrame = CaptureMaxSafeInteger + 1 }},
		{"gap unsafe", func(c *CaptureChunk) { c.GapFrames = CaptureMaxSafeInteger + 1; c.Flags |= CaptureFlagGap }},
		{"engine frame unsafe", func(c *CaptureChunk) { c.EngineFrame = -int64(CaptureMaxSafeInteger) - 1; c.Flags = CaptureFlagLeadIn }},
		{"engine end unsafe", func(c *CaptureChunk) { c.EngineFrame = int64(CaptureMaxSafeInteger) - 64 }},
		{"device end unsafe", func(c *CaptureChunk) { c.DeviceFrame = CaptureMaxSafeInteger - 64 }},
		{"frames overflow int", func(c *CaptureChunk) { c.Frames = 1 << 62 }},
	}
	for _, tc := range cases {
		c := validCaptureChunk()
		tc.mutate(&c)
		if err := c.Validate(); err == nil {
			t.Errorf("%s: overflowing chunk accepted: %+v", tc.name, c)
		}
	}
	if _, err := CapturePCMBytes(1<<62, 2); err == nil {
		t.Fatal("overflowing PCM byte count accepted")
	}
	if _, err := CapturePCMBytes(CaptureSlotFrames+1, 2); err == nil {
		t.Fatal("oversized slot PCM accepted")
	}
	if n, err := CapturePCMBytes(128, 2); err != nil || n != 1024 {
		t.Fatalf("PCMBytes = %d, %v; want 1024, nil", n, err)
	}
}

func TestCapturePacketHeaderRoundTripAndOverflow(t *testing.T) {
	c := validCaptureChunk()
	h, err := c.MarshalHeader()
	if err != nil {
		t.Fatal(err)
	}
	if len(h) != CaptureHeaderSize {
		t.Fatalf("header length = %d", len(h))
	}
	// Little-endian fields at their documented offsets.
	if got := binary.LittleEndian.Uint64(h[0:8]); got != c.Seq {
		t.Fatalf("seq wire = %d", got)
	}
	if got := int64(binary.LittleEndian.Uint64(h[24:32])); got != c.EngineFrame {
		t.Fatalf("engine frame wire = %d", got)
	}
	back, err := DecodeCaptureHeader(h[:])
	if err != nil {
		t.Fatal(err)
	}
	back.PCM = c.PCM
	if !reflect.DeepEqual(back, c) {
		t.Fatalf("round trip mismatch:\n got %+v\nwant %+v", back, c)
	}
	if _, err := DecodeCaptureHeader(h[:len(h)-1]); err == nil {
		t.Fatal("truncated header accepted")
	}
	bad := h
	bad[CaptureHeaderSize-1] = 1 // reserved word
	if _, err := DecodeCaptureHeader(bad[:]); err == nil {
		t.Fatal("header with nonzero reserved word accepted")
	}
	bad = h
	binary.LittleEndian.PutUint64(bad[0:8], CaptureMaxSafeInteger+1)
	if _, err := DecodeCaptureHeader(bad[:]); err == nil {
		t.Fatal("header with unsafe seq accepted")
	}
	bad = h
	binary.LittleEndian.PutUint32(bad[56:60], 1<<30) // frames
	if _, err := DecodeCaptureHeader(bad[:]); err == nil {
		t.Fatal("header with oversized frames accepted")
	}
	// A header without PCM still marshals: PCM travels as the slot buffer.
	headOnly := validCaptureChunk()
	headOnly.PCM = nil
	if _, err := headOnly.MarshalHeader(); err != nil {
		t.Fatalf("header-only chunk rejected: %v", err)
	}
}

func TestCapturePacketPCMIsLittleEndianInterleaved(t *testing.T) {
	samples := []float32{1, -0.5, 0.25}
	pcm := EncodeCapturePCM(samples)
	if len(pcm) != 12 {
		t.Fatalf("pcm length = %d", len(pcm))
	}
	for i, s := range samples {
		if got := binary.LittleEndian.Uint32(pcm[i*4:]); got != math.Float32bits(s) {
			t.Fatalf("sample %d wire = %#x, want %#x", i, got, math.Float32bits(s))
		}
	}
	out := make([]float32, 3)
	if err := DecodeCapturePCM(pcm, out); err != nil {
		t.Fatal(err)
	}
	if out[0] != 1 || out[1] != -0.5 || out[2] != 0.25 {
		t.Fatalf("decoded = %v", out)
	}
	if err := DecodeCapturePCM(pcm[:len(pcm)-1], out); err == nil {
		t.Fatal("partial sample accepted")
	}
	if err := DecodeCapturePCM(pcm, out[:2]); err == nil {
		t.Fatal("destination length mismatch accepted")
	}
}

func TestCapturePacketPoolBoundedReuseAndOwnership(t *testing.T) {
	p := NewCapturePool()
	if p == nil || p.Available() != CaptureSlotCount || p.InUse() != 0 {
		t.Fatalf("new pool available=%d inUse=%d", p.Available(), p.InUse())
	}
	slots := make([]CaptureSlot, 0, CaptureSlotCount)
	seen := map[int]bool{}
	for i := 0; i < CaptureSlotCount; i++ {
		s, err := p.Acquire()
		if err != nil {
			t.Fatalf("acquire %d: %v", i, err)
		}
		if seen[s.Index] || len(s.PCM) != CaptureSlotBytes || cap(s.PCM) != CaptureSlotBytes {
			t.Fatalf("slot %+v duplicated or wrong size", s.Index)
		}
		seen[s.Index] = true
		slots = append(slots, s)
	}
	if _, err := p.Acquire(); err == nil {
		t.Fatal("33rd slot acquired from a 32-slot pool")
	}
	// Detached and foreign buffers cannot be returned.
	detached := slots[0]
	detached.PCM = nil
	if err := p.Return(detached); err == nil {
		t.Fatal("detached (nil PCM) slot returned")
	}
	foreign := slots[0]
	foreign.PCM = make([]byte, CaptureSlotBytes)
	if err := p.Return(foreign); err == nil {
		t.Fatal("foreign PCM slot returned")
	}
	short := slots[0]
	short.PCM = short.PCM[:0]
	if err := p.Return(short); err == nil {
		// An empty but full-capacity slice shares the backing array; if the
		// pool accepts it, the pointer check must still pin ownership.
		if short.PCM == nil {
			t.Fatal("empty slot accepted")
		}
	}
	if p.InUse() != CaptureSlotCount {
		t.Fatalf("failed returns changed inUse to %d", p.InUse())
	}
	// Return one slot; bounded reuse hands it back.
	victim := slots[5]
	if err := p.Return(victim); err != nil {
		t.Fatal(err)
	}
	if err := p.Return(victim); err == nil {
		t.Fatal("duplicate return accepted")
	}
	reused, err := p.Acquire()
	if err != nil {
		t.Fatal(err)
	}
	if reused.Index != victim.Index || reused.Generation == victim.Generation {
		t.Fatalf("reused slot = %+v, want index %d with a fresh generation", reused, victim.Index)
	}
	// The stale copy must not free the live holder's slot.
	if err := p.Return(victim); err == nil {
		t.Fatal("stale-generation return accepted")
	}
	if err := p.Return(reused); err != nil {
		t.Fatalf("live holder return after stale attempt: %v", err)
	}
	for i, s := range slots {
		if i == 5 {
			continue
		}
		if err := p.Return(s); err != nil {
			t.Fatalf("return slot %d: %v", i, err)
		}
	}
	if p.Available() != CaptureSlotCount || p.InUse() != 0 {
		t.Fatalf("drained pool available=%d inUse=%d", p.Available(), p.InUse())
	}
	// Repeated reuse keeps working and generations keep advancing.
	for i := 0; i < 100; i++ {
		s, err := p.Acquire()
		if err != nil {
			t.Fatal(err)
		}
		if err := p.Return(s); err != nil {
			t.Fatalf("reuse %d: %v", i, err)
		}
	}
}

func TestCapturePacketPoolSlotSubslice(t *testing.T) {
	p := NewCapturePool()
	s, err := p.Acquire()
	if err != nil {
		t.Fatal(err)
	}
	pcm, err := s.PCMFor(128, 2)
	if err != nil || len(pcm) != 1024 {
		t.Fatalf("PCMFor = %d bytes, %v", len(pcm), err)
	}
	pcm[0] = 0x7f
	if s.PCM[0] != 0x7f {
		t.Fatal("slot PCM does not share its backing array")
	}
	if _, err := s.PCMFor(CaptureSlotFrames+1, 2); err == nil {
		t.Fatal("oversized PCMFor accepted")
	}
	if _, err := s.PCMFor(128, 3); err == nil {
		t.Fatal("3-channel PCMFor accepted")
	}
	// Returning a subslice-sized view of the same backing array is fine.
	s.PCM = pcm
	if err := p.Return(s); err != nil {
		t.Fatalf("returning subslice view: %v", err)
	}
}

func TestCapturePacketRecordBufferReturnIndependent(t *testing.T) {
	// Capture slot returns are independent of the record-buffer return that
	// State.Apply asks for on a MsgMessage batch: neither satisfies the other.
	p := NewCapturePool()
	s, err := p.Acquire()
	if err != nil {
		t.Fatal(err)
	}
	var st State
	if !st.Apply(Event{Type: MsgMessage}) {
		t.Fatal("message batch must ask for its record buffer back")
	}
	if err := p.Return(s); err != nil {
		t.Fatal(err)
	}
	if !st.Apply(Event{Type: MsgMessage}) {
		t.Fatal("returning a capture slot satisfied the record-buffer return")
	}
}

func TestCapturePacketSessionContinuityAndEnd(t *testing.T) {
	sess, err := NewCaptureSession(validCaptureStart())
	if err != nil {
		t.Fatal(err)
	}
	c := validCaptureChunk()
	if err := sess.Observe(c); err != nil {
		t.Fatal(err)
	}
	// Engine and device cursors must continue unless flagged.
	next := validCaptureChunk()
	next.Seq = 11
	next.EngineFrame = 0
	next.DeviceFrame = 1128
	next.Flags = 0
	if err := sess.Observe(next); err != nil {
		t.Fatalf("continuous chunk rejected: %v", err)
	}
	jump := next
	jump.Seq = 12
	jump.EngineFrame = 4096
	jump.DeviceFrame = 4096
	if err := sess.Observe(jump); err == nil {
		t.Fatal("unflagged engine jump accepted")
	}
	jump.Flags = CaptureFlagDiscontinuity
	if err := sess.Observe(jump); err != nil {
		t.Fatalf("flagged discontinuity rejected: %v", err)
	}
	// Sequence gaps are rejected even with a discontinuity flag.
	jump.Seq = 14
	jump.EngineFrame = 4224
	jump.DeviceFrame = 4224
	if err := sess.Observe(jump); err == nil {
		t.Fatal("sequence gap accepted")
	}
	// Rate changes mid-session are rejected.
	jump.Seq = 13
	jump.Rate = 44100
	if err := sess.Observe(jump); err == nil {
		t.Fatal("rate change accepted")
	}
	goodEnd := CaptureEnd{Seq: 12}
	if err := sess.Finish(goodEnd); err != nil {
		t.Fatalf("finish: %v", err)
	}
	late := validCaptureChunk()
	late.Seq = 13
	if err := sess.Observe(late); err == nil {
		t.Fatal("chunk observed after finish")
	}
	if err := sess.Finish(goodEnd); err == nil {
		t.Fatal("second finish accepted")
	}

	// End validation: seq must name the last chunk, and a trailing gap means
	// the take is incomplete.
	sess2, err := NewCaptureSession(validCaptureStart())
	if err != nil {
		t.Fatal(err)
	}
	if err := sess2.Observe(validCaptureChunk()); err != nil {
		t.Fatal(err)
	}
	if err := sess2.Finish(CaptureEnd{Seq: 99}); err == nil {
		t.Fatal("end with wrong seq accepted")
	}
	if err := sess2.Finish(CaptureEnd{Seq: 10, TrailingGap: 128}); err == nil {
		t.Fatal("trailing gap without Incomplete accepted")
	}
	if err := sess2.Finish(CaptureEnd{Seq: 10, TrailingGap: CaptureMaxSafeInteger + 1, Incomplete: true}); err == nil {
		t.Fatal("unsafe trailing gap accepted")
	}
	if err := sess2.Finish(CaptureEnd{Seq: 10, TrailingGap: 128, Incomplete: true}); err != nil {
		t.Fatalf("incomplete end with gap rejected: %v", err)
	}
}

func TestCapturePacketSessionRejectsStaleEpochs(t *testing.T) {
	sess, err := NewCaptureSession(validCaptureStart())
	if err != nil {
		t.Fatal(err)
	}
	if err := sess.Observe(validCaptureChunk()); err != nil {
		t.Fatal(err)
	}
	stale := validCaptureChunk()
	stale.Seq = 11
	stale.EngineFrame = 0
	stale.DeviceFrame = 1128
	stale.Flags = 0
	stale.EngineEpoch = 0 // epoch went backwards / reset without a flag
	if err := sess.Observe(stale); err == nil {
		t.Fatal("unflagged epoch change accepted")
	}
	stale.Flags = CaptureFlagDiscontinuity
	if err := sess.Observe(stale); err != nil {
		t.Fatalf("flagged epoch change rejected: %v", err)
	}
}

func TestCapturePacketEndValidationStandalone(t *testing.T) {
	if err := (CaptureEnd{Seq: 3}).Validate(); err != nil {
		t.Fatal(err)
	}
	if err := (CaptureEnd{Seq: 3, TrailingGap: 9}).Validate(); err == nil {
		t.Fatal("trailing gap without Incomplete accepted standalone")
	}
	if err := (CaptureEnd{Seq: CaptureMaxSafeInteger + 1}).Validate(); err == nil {
		t.Fatal("unsafe end seq accepted")
	}
	if err := (CaptureEnd{TrailingGap: CaptureMaxSafeInteger + 1, Incomplete: true}).Validate(); err == nil {
		t.Fatal("unsafe trailing gap accepted standalone")
	}
	// Header bytes are little endian: spot check no stray bytes are set.
	c := validCaptureChunk()
	h, err := c.MarshalHeader()
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(h[68:72], []byte{0, 0, 0, 0}) {
		t.Fatalf("reserved word = %v, want zero", h[68:72])
	}
}
