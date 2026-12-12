// Package worklet supplies GoSX's browser processor for WASM audio reactors.
// A backend supplies opaque project images and a declarative command layout;
// synthesis and image-format validation remain backend responsibilities.
package worklet

import (
	"encoding/json"
	"fmt"
)

const ProcessorName = "gosx-wasm-audio"

// ClockExportsV1 names the transport clock driven by the reactor's own
// next_bar and tick_frames exports. A transport with this Clock echoes it in
// the ready message before any command is sent; an empty Clock keeps the
// fixed ticks-per-bar clock.
const ClockExportsV1 = "exports-v1"

// Backend describes the gosx_audio reactor ABI without teaching the processor
// an engine's project format. ExportPrefix defaults to "gosx_audio_". Reactors
// export memory, _initialize, init(rate, maxFrames, channels), render(frames),
// out_ptr, cmd_ptr, cmd_cap, cmd_commit, msg_ptr, and msg_drain. Output is planar
// float32 with a MaxFrames stride. Commands and messages are opaque records.
// Optional capabilities returns a bit mask. SharedBank additionally requires
// bank_alloc, bank_install, bank_image_ptr, and bank_image_len; image upload uses
// project_alloc. SamplePool lets an image name recordings it needs (ImageInfo.Needs); the
// reactor then also exports pcm_alloc(idLow, idHigh, rate, frames, stereo), which reserves
// the planar float32 buffer of one recording before init and returns its byte address
// (0 refuses). No memory growth or allocation is needed in steady rendering.
// While the page holds the message buffer, later messages wait in the reactor's
// ring; a reactor whose ring can fill should report that with its FaultOpcode record.
// msg_drain must return at most MessageCapacity records per call, and a ring that
// filled during a page stall holds a full batch when draining resumes, so
// MessageCapacity must equal the reactor's own per-call drain limit.
// Optional msg_fault returns 0 while the reactor is healthy and 0x10000 plus the
// fault's 16-bit argument after it faults. The processor polls it, without draining,
// so a fault queued behind the parked message batch is still reported at once. It
// then keeps draining the faulted reactor until the ring is empty, so msg_drain
// must stay callable after a fault.
type Backend struct {
	ExportPrefix          string             `json:"prefix,omitempty"`
	MaxFrames             int                `json:"maxFrames"`
	Channels              int                `json:"channels"`
	CommandBytes          int                `json:"commandBytes"`
	MessageBytes          int                `json:"messageBytes"`
	MessageCapacity       int                `json:"messageCapacity"`
	SupportedCapabilities uint32             `json:"supportedCapabilities"`
	SharedBank            bool               `json:"sharedBank,omitempty"`
	SamplePool            bool               `json:"samplePool,omitempty"`
	FaultOpcode           uint8              `json:"faultOpcode,omitempty"`
	FaultArgumentOffset   int                `json:"faultArgumentOffset,omitempty"`
	OpcodeCapabilities    []OpcodeCapability `json:"opcodeCapabilities,omitempty"`
	Transport             *Transport         `json:"transport,omitempty"`
}

type OpcodeCapability struct {
	Opcode uint8  `json:"opcode"`
	Mask   uint32 `json:"mask"`
}

// Transport enables musical-boundary image replacement. With nil Transport,
// rendering starts when initialization completes and commands stay opaque.
// Offsets address little-endian fields within each command. A replacement
// receives a seek/play pair with Target in byte 1, then queued launch commands.
// Clock selects who owns musical time. Empty keeps the fixed clock:
// TicksPerBar is positive and every QuantizedOpcodes command is stamped at
// the next bar. ClockExportsV1 requires a positive SeekUnit and zero
// TicksPerBar; the reactor's exports drive bar lines and seek words, and
// BarMatch, when set, limits bar stamping to matching commands (without it
// every listed opcode is stamped). In export mode SeekBarOffset and
// SeekTickOffset address the quotient and remainder seek words.
type Transport struct {
	Play               uint8         `json:"play"`
	Stop               uint8         `json:"stop"`
	Seek               uint8         `json:"seek"`
	Target             uint8         `json:"target"`
	TicksPerBeat       int           `json:"ticksPerBeat"`
	TicksPerBar        int           `json:"ticksPerBar"`
	SeekBarOffset      int           `json:"seekBarOffset"`
	SeekTickOffset     int           `json:"seekTickOffset"`
	BoundaryTickOffset int           `json:"boundaryTickOffset"`
	QuantizedOpcodes   []uint8       `json:"quantizedOpcodes,omitempty"`
	Clock              string        `json:"clock,omitempty"`
	SeekUnit           uint32        `json:"seekUnit,omitempty"`
	BarMatch           *CommandMatch `json:"barMatch,omitempty"`
}

// CommandMatch identifies a bar request in a quantized launch command: the
// little-endian uint32 at Offset equals Value.
type CommandMatch struct {
	Offset int    `json:"offset"`
	Value  uint32 `json:"value"`
}

// ImageInfo is extracted and validated by the backend before image upload.
// RequiredCapabilities is checked against the actual initialized WASM module.
type ImageInfo struct {
	TempoMilli           int    `json:"tempoMilli"`
	RequiredCapabilities uint32 `json:"requiredCapabilities"`
	// Needs lists the recordings the image reads. The page sends each to the
	// sample pool first (see SampleMessage); a node whose image names one the
	// pool lacks refuses to start.
	Needs []SampleNeed `json:"needs,omitempty"`
}

// Options converts the metadata to the structured-cloneable object the
// processor reads: the same fields for a new node and for a replacement image.
func (i ImageInfo) Options() map[string]any {
	needs := make([]any, len(i.Needs))
	for k, n := range i.Needs {
		needs[k] = map[string]any{"id": SampleKey(n.ID), "rate": n.Rate, "frames": n.Frames, "stereo": n.Stereo}
	}
	return map[string]any{"tempoMilli": i.TempoMilli, "requiredCapabilities": float64(i.RequiredCapabilities), "needs": needs}
}

// SampleNeed is one recording an image reads, named by the 64-bit ID the
// backend gave it. Frames is per channel; a stereo recording is planar.
type SampleNeed struct {
	ID     uint64 `json:"-"`
	Rate   int    `json:"rate"`
	Frames int    `json:"frames"`
	Stereo bool   `json:"stereo"`
}

// SampleKey is the pool's name for an ID: 16 lowercase hex digits.
func SampleKey(id uint64) string { return fmt.Sprintf("%016x", id) }

// Validate checks one recording's declared size against the limits the processor enforces.
func (n SampleNeed) Validate() error {
	if n.Rate < 8000 || n.Rate > 192000 || n.Frames < 1 || n.Frames > 8<<20 {
		return fmt.Errorf("audio: invalid sample %s", SampleKey(n.ID))
	}
	return nil
}

// MaxSampleBytes is the most the processor's pool holds, in bytes of float32.
const MaxSampleBytes = 192 << 20

func (b Backend) Validate() error {
	if b.MaxFrames < 1 || b.MaxFrames > 4096 || b.Channels < 1 || b.Channels > 8 ||
		b.CommandBytes < 1 || b.CommandBytes > 1024 || b.MessageBytes < 1 || b.MessageBytes > 1024 ||
		b.MessageCapacity < 1 || b.MessageCapacity > 4096 {
		return fmt.Errorf("audio: invalid WASM buffer layout")
	}
	if b.FaultOpcode != 0 && (b.FaultArgumentOffset < 0 || b.FaultArgumentOffset+2 > b.MessageBytes) {
		return fmt.Errorf("audio: invalid WASM fault layout")
	}
	for _, c := range b.OpcodeCapabilities {
		if c.Mask == 0 || c.Mask & ^b.SupportedCapabilities != 0 {
			return fmt.Errorf("audio: invalid WASM opcode capability")
		}
	}
	if t := b.Transport; t != nil {
		exports := t.Clock == ClockExportsV1
		if t.Clock != "" && !exports {
			return fmt.Errorf("audio: unknown WASM transport clock %q", t.Clock)
		}
		if exports != (t.SeekUnit > 0) {
			return fmt.Errorf("audio: invalid WASM transport clock")
		}
		if exports && t.TicksPerBar != 0 || !exports && t.TicksPerBar < 1 {
			return fmt.Errorf("audio: invalid WASM transport layout")
		}
		if !exports && t.BarMatch != nil {
			return fmt.Errorf("audio: invalid WASM transport bar match")
		}
		if t.BarMatch != nil && (t.BarMatch.Offset < 2 || t.BarMatch.Offset+4 > b.CommandBytes) {
			return fmt.Errorf("audio: invalid WASM transport bar match")
		}
		if t.Play == t.Stop || t.Play == t.Seek || t.Stop == t.Seek || t.TicksPerBeat < 1 || b.CommandBytes < 2 ||
			t.SeekBarOffset < 2 || t.SeekBarOffset+4 > b.CommandBytes ||
			t.SeekTickOffset < 2 || t.SeekTickOffset+4 > b.CommandBytes ||
			t.BoundaryTickOffset < 2 || t.BoundaryTickOffset+8 > b.CommandBytes {
			return fmt.Errorf("audio: invalid WASM transport layout")
		}
		overlap := func(a, aWidth, b, bWidth int) bool {
			return a < b+bWidth && b < a+aWidth
		}
		if overlap(t.SeekBarOffset, 4, t.SeekTickOffset, 4) ||
			overlap(t.SeekBarOffset, 4, t.BoundaryTickOffset, 8) ||
			overlap(t.SeekTickOffset, 4, t.BoundaryTickOffset, 8) ||
			t.BarMatch != nil && overlap(t.BarMatch.Offset, 4, t.BoundaryTickOffset, 8) {
			return fmt.Errorf("audio: overlapping WASM transport fields")
		}
		var seen [256]bool
		for _, op := range t.QuantizedOpcodes {
			if seen[op] || op == t.Play || op == t.Stop || op == t.Seek {
				return fmt.Errorf("audio: quantized WASM transport opcode")
			}
			seen[op] = true
		}
	}
	return nil
}

func (b Backend) ValidateImage(info ImageInfo) error {
	if info.RequiredCapabilities & ^b.SupportedCapabilities != 0 || b.Transport != nil && info.TempoMilli <= 0 {
		return fmt.Errorf("audio: invalid WASM image metadata")
	}
	if len(info.Needs) != 0 && !b.SamplePool {
		return fmt.Errorf("audio: image needs samples but the backend has no sample pool")
	}
	for _, n := range info.Needs {
		if err := n.Validate(); err != nil {
			return err
		}
	}
	return nil
}

// Options converts validated Go data to a structured-cloneable object. It
// contains no executable source or engine-specific image parsing code.
func (b Backend) Options() (map[string]any, error) {
	if err := b.Validate(); err != nil {
		return nil, err
	}
	raw, err := json.Marshal(b)
	if err != nil {
		return nil, err
	}
	var options map[string]any
	if err := json.Unmarshal(raw, &options); err != nil {
		return nil, err
	}
	// encoding/json writes a []uint8 as a base64 string, but the processor
	// iterates quantizedOpcodes as numbers; replace it with numeric entries.
	if b.Transport != nil && len(b.Transport.QuantizedOpcodes) > 0 {
		if tr, ok := options["transport"].(map[string]any); ok {
			opcodes := make([]any, len(b.Transport.QuantizedOpcodes))
			for i, op := range b.Transport.QuantizedOpcodes {
				opcodes[i] = float64(op)
			}
			tr["quantizedOpcodes"] = opcodes
		}
	}
	return options, nil
}
