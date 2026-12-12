package audiohost

import "m31labs.dev/gosx/game/audio/worklet"

// Capture packets are defined once, in the worklet package that stamps them.
// The host re-exports them under the names its capture API uses (Start for
// Begin, Chunk for OnChunk callbacks, End from Stop), so a packet crosses
// from the processor to the application with no conversion copy. The host
// borrows a chunk's PCM only for the duration of the callback that delivers
// it; the slot returns to the bounded pool afterwards.
//
// Capture slot returns are independent of the worklet record-buffer return
// (worklet.State.Apply on a message batch): neither satisfies the other.

// Start is an alias for worklet.CaptureStart.
type Start = worklet.CaptureStart

// Click is an alias for worklet.CaptureClick.
type Click = worklet.CaptureClick

// Chunk is an alias for worklet.CaptureChunk.
type Chunk = worklet.CaptureChunk

// End is an alias for worklet.CaptureEnd.
type End = worklet.CaptureEnd

// CaptureSlot is an alias for worklet.CaptureSlot.
type CaptureSlot = worklet.CaptureSlot

// CapturePool is an alias for worklet.CapturePool.
type CapturePool = worklet.CapturePool

// CaptureSession is an alias for worklet.CaptureSession.
type CaptureSession = worklet.CaptureSession

// CaptureFlags is an alias for worklet.CaptureFlags.
type CaptureFlags = worklet.CaptureFlags

// Capture packet bounds and flags, forwarded from the worklet definitions.
const (
	CaptureSlotCount         = worklet.CaptureSlotCount
	CaptureSlotFrames        = worklet.CaptureSlotFrames
	CaptureSlotBytes         = worklet.CaptureSlotBytes
	CaptureHeaderSize        = worklet.CaptureHeaderSize
	CaptureMaxSafeInteger    = worklet.CaptureMaxSafeInteger
	CaptureMaxClicks         = worklet.CaptureMaxClicks
	CaptureMaxCommandsBytes  = worklet.CaptureMaxCommandsBytes
	CaptureFlagGap           = worklet.CaptureFlagGap
	CaptureFlagDiscontinuity = worklet.CaptureFlagDiscontinuity
	CaptureFlagLeadIn        = worklet.CaptureFlagLeadIn
)

// NewCapturePool creates the bounded capture transfer pool.
func NewCapturePool() *CapturePool { return worklet.NewCapturePool() }

// NewCaptureSession validates a start packet and opens its session.
func NewCaptureSession(start Start) (*CaptureSession, error) {
	return worklet.NewCaptureSession(start)
}

// DecodeCaptureHeader decodes a capture header received from the processor.
func DecodeCaptureHeader(h []byte) (Chunk, error) { return worklet.DecodeCaptureHeader(h) }

// CapturePCMBytes returns the PCM byte length for a chunk's dimensions.
func CapturePCMBytes(frames, channels int) (int, error) {
	return worklet.CapturePCMBytes(frames, channels)
}

// EncodeCapturePCM packs float32 samples as little-endian interleaved bytes.
func EncodeCapturePCM(samples []float32) []byte { return worklet.EncodeCapturePCM(samples) }

// DecodeCapturePCM unpacks little-endian PCM bytes into dst.
func DecodeCapturePCM(pcm []byte, dst []float32) error {
	return worklet.DecodeCapturePCM(pcm, dst)
}
