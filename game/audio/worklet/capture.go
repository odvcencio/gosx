package worklet

import (
	"encoding/binary"
	"errors"
	"fmt"
	"math"
)

// Capture packets carry recorded input from the rendering processor to the
// page and on to the application. They are pure Go values: the processor
// stamps them on the audio thread, the page validates them, and the
// application decides what a take means. A packet is never mixed into
// playback, and capture returns are independent of the record-buffer return
// that State.Apply asks for on a MsgMessage batch.

// Bounded capture geometry. A transfer pool holds exactly CaptureSlotCount
// slots of CaptureSlotFrames frames each, so a stalled page can delay a take
// but can never grow memory without bound.
const (
	CaptureSlotCount  = 32
	CaptureSlotFrames = 2048
	// CaptureSlotBytes is the size of one slot's buffer: stereo float32.
	CaptureSlotBytes = CaptureSlotFrames * 2 * 4
	// CaptureHeaderSize is the fixed little-endian header that precedes a
	// slot's PCM on the wire.
	CaptureHeaderSize = 72
	// CaptureMaxSafeInteger is the largest integer a JavaScript number holds
	// exactly (2^53-1). Wire counters above it would lose precision silently,
	// so packets reject them.
	CaptureMaxSafeInteger uint64 = (1 << 53) - 1
	// CaptureMaxClicks bounds the count-in clicks in one start packet.
	CaptureMaxClicks = 256
	// CaptureMaxCommandsBytes bounds the opaque command batch in a start packet.
	CaptureMaxCommandsBytes = 64 << 10
)

// CaptureFlags describe discontinuities at a chunk's first frame.
type CaptureFlags uint32

const (
	// CaptureFlagGap marks GapFrames missing frames before this chunk.
	CaptureFlagGap CaptureFlags = 1 << iota
	// CaptureFlagDiscontinuity marks a seek, swap, or epoch change at this
	// chunk: its engine or device frame is not the previous chunk's end.
	CaptureFlagDiscontinuity
	// CaptureFlagLeadIn marks a chunk wholly before engine frame 0 (preroll).
	CaptureFlagLeadIn
)

const captureKnownFlags = CaptureFlagGap | CaptureFlagDiscontinuity | CaptureFlagLeadIn

// CaptureClick is one count-in pulse. Frame is a signed engine frame, so
// clicks in the preroll before playback onset are negative. PulseFrames is
// the pulse length in frames.
type CaptureClick struct {
	Frame       int64
	Amplitude   float32
	PulseFrames int
}

// Click is an alias for CaptureClick.
type Click = CaptureClick

// CaptureStart opens a capture. LeadFrames is the number of preroll frames
// before engine frame 0; the first captured engine frame is -LeadFrames.
// Clicks are sorted, non-overlapping pulses inside that preroll. Commands is
// an opaque batch the host hands to the processor when capture starts.
// FreeRun means no transport onset is expected: frames count from
// -LeadFrames without a playback split point.
type CaptureStart struct {
	LeadFrames int64
	Clicks     []CaptureClick
	Commands   []byte
	FreeRun    bool
}

// Start is an alias for CaptureStart.
type Start = CaptureStart

// CaptureChunk is one slice of captured input. Seq counts chunks within a
// session. EngineEpoch and DeviceEpoch identify the clocks EngineFrame and
// DeviceFrame belong to; zero means not yet anchored. EngineFrame is signed:
// preroll before playback onset is negative. DeviceFrame counts frames on
// the input device. Rate, Period (the render quantum), Frames and Channels
// describe the slice. GapFrames counts frames missing immediately before
// this chunk. PCM is Frames*Channels little-endian interleaved float32.
type CaptureChunk struct {
	Seq         uint64
	EngineEpoch uint64
	DeviceEpoch uint64
	EngineFrame int64
	DeviceFrame uint64
	Rate        int
	Period      int
	Frames      int
	Channels    int
	Flags       CaptureFlags
	GapFrames   uint64
	PCM         []byte
}

// Chunk is an alias for CaptureChunk.
type Chunk = CaptureChunk

// CaptureEnd closes a capture. Seq is the last chunk's sequence number, or
// zero when no chunk was emitted. TrailingGap counts frames missing after
// the last chunk before the stop took effect; a nonzero trailing gap means
// the take is incomplete.
type CaptureEnd struct {
	Seq         uint64
	TrailingGap uint64
	Incomplete  bool
}

// End is an alias for CaptureEnd.
type End = CaptureEnd

func captureSafeUint(v uint64) bool { return v <= CaptureMaxSafeInteger }

func captureSafeFrame(v int64) bool {
	return v >= -int64(CaptureMaxSafeInteger) && v <= int64(CaptureMaxSafeInteger)
}

// Validate checks a start packet: a bounded lead, sorted non-overlapping
// clicks wholly inside the preroll, and a bounded command batch.
func (s CaptureStart) Validate() error {
	if s.LeadFrames < 0 || !captureSafeFrame(s.LeadFrames) {
		return fmt.Errorf("audio: capture lead frames %d out of range", s.LeadFrames)
	}
	if len(s.Clicks) > CaptureMaxClicks {
		return fmt.Errorf("audio: capture start has %d clicks, more than %d", len(s.Clicks), CaptureMaxClicks)
	}
	if len(s.Commands) > CaptureMaxCommandsBytes {
		return fmt.Errorf("audio: capture start commands %d bytes exceed %d", len(s.Commands), CaptureMaxCommandsBytes)
	}
	var prevEnd int64
	for i, c := range s.Clicks {
		if err := c.validateInLead(s.LeadFrames); err != nil {
			return err
		}
		if i > 0 && c.Frame < prevEnd {
			return fmt.Errorf("audio: capture clicks %d overlaps or is out of order at frame %d", i, c.Frame)
		}
		prevEnd = c.Frame + int64(c.PulseFrames)
	}
	return nil
}

func (c CaptureClick) validateInLead(lead int64) error {
	if c.PulseFrames < 1 || c.PulseFrames > CaptureSlotFrames {
		return fmt.Errorf("audio: capture click pulse %d frames out of range", c.PulseFrames)
	}
	if math.IsNaN(float64(c.Amplitude)) || math.IsInf(float64(c.Amplitude), 0) || c.Amplitude == 0 ||
		c.Amplitude < -1 || c.Amplitude > 1 {
		return fmt.Errorf("audio: capture click amplitude %v out of range", c.Amplitude)
	}
	if !captureSafeFrame(c.Frame) || c.Frame < -lead {
		return fmt.Errorf("audio: capture click frame %d before lead of %d frames", c.Frame, lead)
	}
	if c.Frame+int64(c.PulseFrames) > 0 {
		return fmt.Errorf("audio: capture click at frame %d crosses playback onset", c.Frame)
	}
	return nil
}

// CapturePCMBytes returns the byte length of frames*channels interleaved
// little-endian float32, rejecting dimensions outside one capture slot
// before any multiplication can overflow.
func CapturePCMBytes(frames, channels int) (int, error) {
	if frames < 1 || frames > CaptureSlotFrames {
		return 0, fmt.Errorf("audio: capture frames %d out of range", frames)
	}
	if channels < 1 || channels > 2 {
		return 0, fmt.Errorf("audio: capture channels %d out of range", channels)
	}
	n := int64(frames) * int64(channels) * 4
	if n > CaptureSlotBytes {
		return 0, fmt.Errorf("audio: capture PCM %d bytes exceed one %d-byte slot", n, CaptureSlotBytes)
	}
	return int(n), nil
}

func (c CaptureChunk) validateHeader(checkPCM bool) error {
	if !captureSafeUint(c.Seq) || !captureSafeUint(c.EngineEpoch) || !captureSafeUint(c.DeviceEpoch) ||
		!captureSafeUint(c.DeviceFrame) || !captureSafeUint(c.GapFrames) {
		return errors.New("audio: capture chunk counter exceeds the safe integer range")
	}
	if !captureSafeFrame(c.EngineFrame) {
		return fmt.Errorf("audio: capture engine frame %d exceeds the safe integer range", c.EngineFrame)
	}
	if c.Rate < 8000 || c.Rate > 192000 {
		return fmt.Errorf("audio: capture rate %d out of range", c.Rate)
	}
	if c.Period < 1 || c.Period > CaptureSlotFrames {
		return fmt.Errorf("audio: capture period %d out of range", c.Period)
	}
	if c.Frames < 1 || c.Frames > c.Period {
		return fmt.Errorf("audio: capture chunk of %d frames exceeds its %d-frame period", c.Frames, c.Period)
	}
	want, err := CapturePCMBytes(c.Frames, c.Channels)
	if err != nil {
		return err
	}
	if checkPCM && len(c.PCM) != want {
		return fmt.Errorf("audio: capture chunk PCM is %d bytes, want %d for %d frames in %d channels",
			len(c.PCM), want, c.Frames, c.Channels)
	}
	if c.Flags&^captureKnownFlags != 0 {
		return fmt.Errorf("audio: capture chunk flags %#x are not defined", uint32(c.Flags))
	}
	if (c.GapFrames > 0) != (c.Flags&CaptureFlagGap != 0) {
		return fmt.Errorf("audio: capture chunk gap of %d frames disagrees with its flags %#x", c.GapFrames, uint32(c.Flags))
	}
	// The end of the slice must stay exact in a JavaScript number too.
	if c.EngineFrame > int64(CaptureMaxSafeInteger)-int64(c.Frames) {
		return errors.New("audio: capture chunk engine end exceeds the safe integer range")
	}
	if c.DeviceFrame > CaptureMaxSafeInteger-uint64(c.Frames) {
		return errors.New("audio: capture chunk device end exceeds the safe integer range")
	}
	// Slices are split at playback onset, so no chunk straddles frame 0 and
	// the lead-in flag describes exactly the chunks before it.
	if c.EngineFrame < 0 && c.EngineFrame+int64(c.Frames) > 0 {
		return errors.New("audio: capture chunk straddles engine frame 0")
	}
	if (c.EngineFrame < 0) != (c.Flags&CaptureFlagLeadIn != 0) {
		return fmt.Errorf("audio: capture chunk at engine frame %d disagrees with its lead-in flag %#x", c.EngineFrame, uint32(c.Flags))
	}
	return nil
}

// Validate checks a complete chunk, including that its PCM length matches
// its dimensions exactly (no partial samples). The PCM bytes themselves are
// not inspected.
func (c CaptureChunk) Validate() error { return c.validateHeader(true) }

// EndEngineFrame returns the signed engine frame just after this chunk.
func (c CaptureChunk) EndEngineFrame() (int64, error) {
	if err := c.validateHeader(false); err != nil {
		return 0, err
	}
	return c.EngineFrame + int64(c.Frames), nil
}

// EndDeviceFrame returns the device frame just after this chunk.
func (c CaptureChunk) EndDeviceFrame() (uint64, error) {
	if err := c.validateHeader(false); err != nil {
		return 0, err
	}
	return c.DeviceFrame + uint64(c.Frames), nil
}

// MarshalHeader encodes the fixed little-endian header: seq, engine epoch
// and device epoch as uint64 at offsets 0, 8 and 16; the signed engine frame
// at 24; device frame at 32; gap frames at 40; rate, period, frames and
// channels as uint32 at 48..64; flags at 64; and a zero reserved word at 68.
// A chunk with nil PCM marshals header-only; PCM travels separately as the
// slot buffer.
func (c CaptureChunk) MarshalHeader() ([CaptureHeaderSize]byte, error) {
	var h [CaptureHeaderSize]byte
	if err := c.validateHeader(c.PCM != nil); err != nil {
		return h, err
	}
	binary.LittleEndian.PutUint64(h[0:8], c.Seq)
	binary.LittleEndian.PutUint64(h[8:16], c.EngineEpoch)
	binary.LittleEndian.PutUint64(h[16:24], c.DeviceEpoch)
	binary.LittleEndian.PutUint64(h[24:32], uint64(c.EngineFrame))
	binary.LittleEndian.PutUint64(h[32:40], c.DeviceFrame)
	binary.LittleEndian.PutUint64(h[40:48], c.GapFrames)
	binary.LittleEndian.PutUint32(h[48:52], uint32(c.Rate))
	binary.LittleEndian.PutUint32(h[52:56], uint32(c.Period))
	binary.LittleEndian.PutUint32(h[56:60], uint32(c.Frames))
	binary.LittleEndian.PutUint32(h[60:64], uint32(c.Channels))
	binary.LittleEndian.PutUint32(h[64:68], uint32(c.Flags))
	return h, nil
}

// DecodeCaptureHeader decodes a fixed header. The result carries no PCM:
// attach a slot buffer of the declared dimensions, then Validate. Oversized
// dimensions are rejected here, before any buffer is sized from them.
func DecodeCaptureHeader(h []byte) (CaptureChunk, error) {
	if len(h) != CaptureHeaderSize {
		return CaptureChunk{}, fmt.Errorf("audio: capture header is %d bytes, want %d", len(h), CaptureHeaderSize)
	}
	if binary.LittleEndian.Uint32(h[68:72]) != 0 {
		return CaptureChunk{}, errors.New("audio: capture header reserved word is nonzero")
	}
	rate := binary.LittleEndian.Uint32(h[48:52])
	period := binary.LittleEndian.Uint32(h[52:56])
	frames := binary.LittleEndian.Uint32(h[56:60])
	channels := binary.LittleEndian.Uint32(h[60:64])
	flags := binary.LittleEndian.Uint32(h[64:68])
	if rate > 192000 || period > CaptureSlotFrames || frames > CaptureSlotFrames || channels > 2 ||
		CaptureFlags(flags)&^captureKnownFlags != 0 {
		return CaptureChunk{}, errors.New("audio: capture header dimensions out of range")
	}
	c := CaptureChunk{
		Seq:         binary.LittleEndian.Uint64(h[0:8]),
		EngineEpoch: binary.LittleEndian.Uint64(h[8:16]),
		DeviceEpoch: binary.LittleEndian.Uint64(h[16:24]),
		EngineFrame: int64(binary.LittleEndian.Uint64(h[24:32])),
		DeviceFrame: binary.LittleEndian.Uint64(h[32:40]),
		GapFrames:   binary.LittleEndian.Uint64(h[40:48]),
		Rate:        int(rate),
		Period:      int(period),
		Frames:      int(frames),
		Channels:    int(channels),
		Flags:       CaptureFlags(flags),
	}
	if err := c.validateHeader(false); err != nil {
		return CaptureChunk{}, err
	}
	return c, nil
}

// EncodeCapturePCM packs float32 samples as little-endian bytes.
func EncodeCapturePCM(samples []float32) []byte {
	out := make([]byte, len(samples)*4)
	for i, s := range samples {
		binary.LittleEndian.PutUint32(out[i*4:], math.Float32bits(s))
	}
	return out
}

// DecodeCapturePCM unpacks little-endian bytes into dst, which must hold
// exactly len(pcm)/4 samples; a partial sample is an error.
func DecodeCapturePCM(pcm []byte, dst []float32) error {
	if len(pcm)%4 != 0 || len(pcm)/4 != len(dst) {
		return fmt.Errorf("audio: capture PCM is %d bytes for %d samples", len(pcm), len(dst))
	}
	for i := range dst {
		dst[i] = math.Float32frombits(binary.LittleEndian.Uint32(pcm[i*4:]))
	}
	return nil
}

// Validate checks an end packet on its own: safe counters, and a trailing
// gap only on an incomplete take.
func (e CaptureEnd) Validate() error {
	if !captureSafeUint(e.Seq) || !captureSafeUint(e.TrailingGap) {
		return errors.New("audio: capture end counter exceeds the safe integer range")
	}
	if e.TrailingGap > 0 && !e.Incomplete {
		return errors.New("audio: capture end has a trailing gap but is not incomplete")
	}
	return nil
}

// CaptureSlot is a checked-out transfer buffer. PCM shares the pool's
// backing array for the slot's whole lifetime; a slot presented back with a
// nil, empty, resized, or foreign PCM is detached and rejected. Generation
// advances on every return, so a stale copy of a returned slot cannot free
// its next holder.
type CaptureSlot struct {
	Index      int
	Generation uint64
	PCM        []byte
}

// PCMFor returns the slot's buffer sized for frames*channels interleaved
// float32, sharing the backing array.
func (s CaptureSlot) PCMFor(frames, channels int) ([]byte, error) {
	n, err := CapturePCMBytes(frames, channels)
	if err != nil {
		return nil, err
	}
	if cap(s.PCM) < n {
		return nil, fmt.Errorf("audio: capture slot %d buffer holds %d bytes, want %d", s.Index, cap(s.PCM), n)
	}
	return s.PCM[:n], nil
}

// CapturePool is the bounded set of transfer slots crossing from the
// processor to the page. It is not safe for concurrent use; capture messages
// are handled on one thread.
type CapturePool struct {
	buffers    [][]byte
	generation []uint64
	inUse      []bool
	free       []int
}

// NewCapturePool preallocates all CaptureSlotCount slot buffers.
func NewCapturePool() *CapturePool {
	p := &CapturePool{
		buffers:    make([][]byte, CaptureSlotCount),
		generation: make([]uint64, CaptureSlotCount),
		inUse:      make([]bool, CaptureSlotCount),
		free:       make([]int, 0, CaptureSlotCount),
	}
	for i := CaptureSlotCount - 1; i >= 0; i-- {
		p.buffers[i] = make([]byte, CaptureSlotBytes)
		p.generation[i] = 1
		p.free = append(p.free, i)
	}
	return p
}

// Acquire checks out one slot, or fails when all CaptureSlotCount are in use.
func (p *CapturePool) Acquire() (CaptureSlot, error) {
	if p == nil || len(p.free) == 0 {
		return CaptureSlot{}, errors.New("audio: capture slot pool exhausted")
	}
	idx := p.free[len(p.free)-1]
	p.free = p.free[:len(p.free)-1]
	p.inUse[idx] = true
	return CaptureSlot{Index: idx, Generation: p.generation[idx], PCM: p.buffers[idx]}, nil
}

// Check reports whether slot is a live checkout from this pool right now,
// without changing pool state.
func (p *CapturePool) Check(slot CaptureSlot) error {
	if p == nil {
		return errors.New("audio: capture slot pool is nil")
	}
	if slot.Index < 0 || slot.Index >= CaptureSlotCount {
		return fmt.Errorf("audio: capture slot index %d out of range", slot.Index)
	}
	if !p.inUse[slot.Index] {
		return fmt.Errorf("audio: capture slot %d is not checked out", slot.Index)
	}
	if slot.Generation != p.generation[slot.Index] {
		return fmt.Errorf("audio: capture slot %d generation %d is stale", slot.Index, slot.Generation)
	}
	if len(slot.PCM) == 0 || cap(slot.PCM) != CaptureSlotBytes {
		return fmt.Errorf("audio: capture slot %d buffer is detached", slot.Index)
	}
	if &slot.PCM[0] != &p.buffers[slot.Index][0] {
		return fmt.Errorf("audio: capture slot %d buffer is not owned by the pool", slot.Index)
	}
	return nil
}

// Return hands a checked-out slot back for reuse. A duplicate return, a
// stale generation, or a detached buffer is an error and changes nothing.
func (p *CapturePool) Return(slot CaptureSlot) error {
	if err := p.Check(slot); err != nil {
		return err
	}
	p.inUse[slot.Index] = false
	p.generation[slot.Index]++
	if p.generation[slot.Index] == 0 {
		p.generation[slot.Index] = 1
	}
	p.free = append(p.free, slot.Index)
	return nil
}

// InUse returns how many slots are checked out.
func (p *CapturePool) InUse() int {
	if p == nil {
		return 0
	}
	return CaptureSlotCount - len(p.free)
}

// Available returns how many slots can still be acquired.
func (p *CapturePool) Available() int {
	if p == nil {
		return 0
	}
	return len(p.free)
}

// CaptureSession validates the chunk stream of one capture against its
// start: sequence numbers advance by one, rate/period/channels stay fixed,
// and engine/device frames continue unless a chunk is flagged as a
// discontinuity (seek, swap, or epoch change) or accounts for missing
// frames with GapFrames. A rejected chunk or end changes no session state.
type CaptureSession struct {
	start       CaptureStart
	seen        bool
	ended       bool
	lastSeq     uint64
	rate        int
	period      int
	channels    int
	engineEpoch uint64
	deviceEpoch uint64
	engineEnd   int64
	deviceEnd   uint64
}

// NewCaptureSession validates start and keeps its own copy of clicks and
// commands, so later caller mutation cannot rewrite the session.
func NewCaptureSession(start CaptureStart) (*CaptureSession, error) {
	if err := start.Validate(); err != nil {
		return nil, err
	}
	cp := CaptureStart{
		LeadFrames: start.LeadFrames,
		FreeRun:    start.FreeRun,
		Clicks:     append([]CaptureClick(nil), start.Clicks...),
		Commands:   append([]byte(nil), start.Commands...),
	}
	return &CaptureSession{start: cp}, nil
}

// Observe validates one chunk against the session and advances it.
func (s *CaptureSession) Observe(c CaptureChunk) error {
	if s == nil {
		return errors.New("audio: capture session is nil")
	}
	if s.ended {
		return errors.New("audio: capture session already ended")
	}
	if err := c.Validate(); err != nil {
		return err
	}
	engineEnd, err := c.EndEngineFrame()
	if err != nil {
		return err
	}
	deviceEnd, err := c.EndDeviceFrame()
	if err != nil {
		return err
	}
	if s.seen {
		if c.Seq != s.lastSeq+1 {
			return fmt.Errorf("audio: capture seq %d, want %d", c.Seq, s.lastSeq+1)
		}
		if c.Rate != s.rate || c.Period != s.period || c.Channels != s.channels {
			return fmt.Errorf("audio: capture dimensions changed mid-session")
		}
		discontinuity := c.Flags&CaptureFlagDiscontinuity != 0
		if !discontinuity && (c.EngineEpoch != s.engineEpoch || c.DeviceEpoch != s.deviceEpoch) {
			return errors.New("audio: capture epoch changed without a discontinuity flag")
		}
		// Missing captured frames advance both cursors by the gap; anything
		// else must be an explicitly flagged discontinuity.
		wantEngine := s.engineEnd + int64(c.GapFrames)
		wantDevice := s.deviceEnd + c.GapFrames
		if !discontinuity && (c.EngineFrame != wantEngine || c.DeviceFrame != wantDevice) {
			return fmt.Errorf("audio: capture chunk at engine %d/device %d, want engine %d/device %d",
				c.EngineFrame, c.DeviceFrame, wantEngine, wantDevice)
		}
	}
	s.seen = true
	s.lastSeq = c.Seq
	s.rate, s.period, s.channels = c.Rate, c.Period, c.Channels
	s.engineEpoch, s.deviceEpoch = c.EngineEpoch, c.DeviceEpoch
	s.engineEnd = engineEnd
	s.deviceEnd = deviceEnd
	return nil
}

// Finish validates the end packet against what was observed. Seq must name
// the last observed chunk (zero if none was observed). A failed Finish
// leaves the session open.
func (s *CaptureSession) Finish(e CaptureEnd) error {
	if s == nil {
		return errors.New("audio: capture session is nil")
	}
	if s.ended {
		return errors.New("audio: capture session already ended")
	}
	if err := e.Validate(); err != nil {
		return err
	}
	if s.seen && e.Seq != s.lastSeq {
		return fmt.Errorf("audio: capture end seq %d, last chunk seq %d", e.Seq, s.lastSeq)
	}
	if !s.seen && e.Seq != 0 {
		return fmt.Errorf("audio: capture end seq %d but no chunk was observed", e.Seq)
	}
	s.ended = true
	return nil
}
