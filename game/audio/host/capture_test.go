package audiohost

import (
	"testing"

	"m31labs.dev/gosx/game/audio/worklet"
)

// The host packet types are the worklet packet types: a chunk decoded on a
// capture channel is handed to OnChunk without a copying conversion.
var (
	_ worklet.CaptureStart = Start{}
	_ worklet.CaptureClick = Click{}
	_ worklet.CaptureChunk = Chunk{}
	_ worklet.CaptureEnd   = End{}
	_ worklet.CapturePool  = CapturePool{}
	_ worklet.CaptureSlot  = CaptureSlot{}
)

func validHostChunk() Chunk {
	return Chunk{
		Seq: 1, EngineEpoch: 1, DeviceEpoch: 1,
		EngineFrame: -128, DeviceFrame: 0,
		Rate: 48000, Period: 128, Frames: 128, Channels: 1,
		Flags: CaptureFlagLeadIn,
		PCM:   make([]byte, 128*4),
	}
}

func TestCapturePacketHostAliasesValidate(t *testing.T) {
	if CaptureSlotCount != worklet.CaptureSlotCount || CaptureSlotFrames != worklet.CaptureSlotFrames ||
		CaptureMaxSafeInteger != worklet.CaptureMaxSafeInteger || CaptureHeaderSize != worklet.CaptureHeaderSize {
		t.Fatal("host capture constants diverged from the worklet packet constants")
	}
	s := Start{
		LeadFrames: 48000,
		Clicks:     []Click{{Frame: -48000, Amplitude: 0.2, PulseFrames: 32}},
	}
	if err := s.Validate(); err != nil {
		t.Fatalf("host start rejected: %v", err)
	}
	s.Clicks[0].Amplitude = 2
	if err := s.Validate(); err == nil {
		t.Fatal("host start accepted an out-of-range click amplitude")
	}
	c := validHostChunk()
	if err := c.Validate(); err != nil {
		t.Fatalf("host chunk rejected: %v", err)
	}
	c.PCM = c.PCM[:len(c.PCM)-2]
	if err := c.Validate(); err == nil {
		t.Fatal("host chunk accepted a partial sample")
	}
	if err := (End{Seq: 1, TrailingGap: 5}).Validate(); err == nil {
		t.Fatal("host end accepted a trailing gap without Incomplete")
	}
}

func TestCapturePacketHostPoolAndHeader(t *testing.T) {
	p := NewCapturePool()
	slot, err := p.Acquire()
	if err != nil {
		t.Fatal(err)
	}
	pcm, err := slot.PCMFor(128, 1)
	if err != nil || len(pcm) != 512 {
		t.Fatalf("PCMFor = %d bytes, %v", len(pcm), err)
	}
	c := validHostChunk()
	c.PCM = pcm
	if err := c.Validate(); err != nil {
		t.Fatal(err)
	}
	h, err := c.MarshalHeader()
	if err != nil {
		t.Fatal(err)
	}
	back, err := DecodeCaptureHeader(h[:])
	if err != nil {
		t.Fatal(err)
	}
	if back.Seq != c.Seq || back.EngineFrame != c.EngineFrame || back.DeviceFrame != c.DeviceFrame ||
		back.Rate != c.Rate || back.Frames != c.Frames || back.Channels != c.Channels || back.Flags != c.Flags {
		t.Fatalf("host header round trip mismatch: %+v vs %+v", back, c)
	}
	if err := p.Return(slot); err != nil {
		t.Fatal(err)
	}
	if err := p.Return(slot); err == nil {
		t.Fatal("host pool accepted a duplicate return")
	}
	sess, err := NewCaptureSession(Start{LeadFrames: 48000})
	if err != nil {
		t.Fatal(err)
	}
	if err := sess.Observe(c); err != nil {
		t.Fatal(err)
	}
	if err := sess.Finish(End{Seq: c.Seq}); err != nil {
		t.Fatal(err)
	}
}
