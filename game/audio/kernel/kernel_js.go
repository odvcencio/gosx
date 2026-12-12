//go:build js && wasm

package kernel

import (
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"strconv"
	"sync"
	"syscall/js"
	"time"

	"m31labs.dev/gosx/client/jsutil"
	"m31labs.dev/gosx/game/audio"
	audiohost "m31labs.dev/gosx/game/audio/host"
	"m31labs.dev/gosx/game/audio/worklet"
)

// Config describes one kernel node.
type Config struct {
	// Mixer supplies the AudioContext and the bus the kernel plays on. Its host
	// must be the browser host (audio.HostJS).
	Mixer *audio.Mixer
	// Bus is the mixer bus the kernel output feeds. Default "music".
	Bus string
	// Level is the node's own gain before the bus, 0 to 1 or more. Zero
	// means unity. SetLevel and FadeOut change it on the audio clock, so two
	// kernels on one bus (a stinger over a loop) each keep their own level.
	Level float64
	// Backend is the kernel's record layout and capabilities.
	Backend worklet.Backend
	// WASM is the kernel module, a gosx_audio reactor.
	WASM []byte
	// Image is the kernel's data blob, for example a compiled score. Info is
	// the metadata the kernel's own tooling extracted from it.
	Image []byte
	Info  worklet.ImageInfo
	// ProcessorPrefix is the URL prefix where worklet.Handler is mounted, with
	// a trailing slash, for example "/assets/". The processor loads from
	// ProcessorPrefix + worklet.Path(). Required unless InlineProcessor is set.
	ProcessorPrefix string
	// InlineProcessor loads the processor from the copy compiled into the
	// program (worklet.DataURL) instead of from ProcessorPrefix. A static
	// export has no server to mount worklet.Handler on, so set it there; it
	// works from any folder and from the export's single HTML file opened from
	// disk. A page whose Content-Security-Policy allows no data: scripts must
	// serve worklet.Handler and set ProcessorPrefix instead.
	InlineProcessor bool
	// LatencyMS is the output latency the processor adds to its gap budget.
	LatencyMS float64
	// InputChannels is the channel count of the kernel node's single input:
	// 0 (the default) keeps no input, so attached sources change nothing,
	// and 1 or 2 creates one explicit discrete input, independent of the
	// output count. Connect an opened input with Node.ConnectInput.
	InputChannels int
	// ReadyTimeout bounds initialization. Default 10 seconds.
	ReadyTimeout time.Duration
}

// Node is a running kernel.
type Node struct {
	host *audiohost.HostJS
	node *audiohost.WorkletNodeJS
	gain audiohost.GainNode
	b    worklet.Backend

	mu        sync.Mutex
	state     worklet.State
	onRecords func(records []byte)
	onFault   func(code uint16)
	onTiming  func(worklet.Event)
	nextReq   int
	// clock is the transport clock the processor echoed in its ready
	// message (worklet.ClockExportsV1 in export mode, empty otherwise).
	clock string
	// latency is Config.LatencyMS. A timing request carries it, because the
	// processor takes the request's latency as its gap budget from then on.
	latency float64
	ready   chan struct{}
	failed  chan struct{}
}

// Start loads the processor module, compiles the kernel, creates the node,
// waits until the kernel has initialized, and connects it to the bus.
// Call Start from a goroutine and after a user gesture has resumed the context.
func Start(cfg Config) (*Node, error) {
	if cfg.Mixer == nil {
		return nil, errors.New("audio/kernel: Config.Mixer is required")
	}
	host, ok := cfg.Mixer.Host().(*audiohost.HostJS)
	if !ok {
		return nil, audiohost.ErrUnsupported
	}
	var processor string
	switch {
	case cfg.InlineProcessor:
		processor = worklet.DataURL()
	case cfg.ProcessorPrefix != "":
		processor = cfg.ProcessorPrefix + worklet.Path()
	default:
		return nil, errors.New("audio/kernel: Config.ProcessorPrefix or Config.InlineProcessor is required")
	}
	if err := cfg.Backend.Validate(); err != nil {
		return nil, err
	}
	if cfg.InputChannels < 0 || cfg.InputChannels > 2 {
		return nil, errors.New("audio/kernel: Config.InputChannels must be 0, 1 or 2")
	}
	if cfg.Bus == "" {
		cfg.Bus = audio.MusicBus
	}
	bus := cfg.Mixer.Bus(cfg.Bus)
	if bus == nil {
		return nil, fmt.Errorf("audio/kernel: mixer has no bus %q", cfg.Bus)
	}
	timeout := cfg.ReadyTimeout
	if timeout <= 0 {
		timeout = 10 * time.Second
	}
	if err := host.AddWorkletModule(processor); err != nil {
		return nil, err
	}
	module, err := host.CompileWASM(cfg.WASM)
	if err != nil {
		return nil, err
	}
	n := &Node{host: host, b: cfg.Backend, latency: cfg.LatencyMS, ready: make(chan struct{}), failed: make(chan struct{})}
	node, err := host.NewWASMWorklet(audiohost.WASMWorkletOptions{
		Module: module, Image: cfg.Image, Backend: cfg.Backend, Info: cfg.Info,
		ID: "kernel", LatencyMS: cfg.LatencyMS, InputChannels: cfg.InputChannels,
	})
	if err != nil {
		return nil, err
	}
	n.node = node
	node.OnMessage(n.onMessage)
	node.OnError(func(err error) { n.fail(err.Error()) })
	select {
	case <-n.ready:
		if err := clockEchoError(cfg.Backend.Transport, n.clockEcho()); err != nil {
			_ = node.Close()
			return nil, err
		}
	case <-n.failed:
		_ = node.Close()
		return nil, errors.New("audio/kernel: " + n.State().Error)
	case <-time.After(timeout):
		_ = node.Close()
		return nil, errors.New("audio/kernel: kernel did not initialize in time")
	}
	n.gain = host.CreateGain()
	level := cfg.Level
	if level <= 0 {
		level = 1
	}
	n.gain.SetGain(level)
	node.Connect(n.gain)
	n.gain.Connect(bus.Input())
	return n, nil
}

// SetLevel moves the node's gain to level over seconds (at once when seconds is
// zero or less), on the audio clock.
func (n *Node) SetLevel(level, seconds float64) {
	g, ok := n.gain.(audiohost.AutomatedGainNode)
	if n.gain == nil || level < 0 {
		return
	}
	if !ok || seconds <= 0 {
		n.gain.SetGain(level)
		return
	}
	now := n.host.CurrentTime()
	p := g.Gain()
	if p.HoldAt(now) != nil || p.LinearRamp(level, now+seconds) != nil {
		n.gain.SetGain(level)
	}
}

// FadeOut lowers the node to silence over seconds and then closes it, so a
// score can end without a click. Seconds of zero or less close it at once.
func (n *Node) FadeOut(seconds float64) {
	if seconds <= 0 {
		_ = n.Close()
		return
	}
	n.SetLevel(0, seconds)
	time.AfterFunc(time.Duration(seconds*float64(time.Second))+50*time.Millisecond, func() { _ = n.Close() })
}

func (n *Node) fail(text string) {
	n.mu.Lock()
	n.state.Apply(worklet.Event{Type: worklet.MsgError, Err: text})
	n.mu.Unlock()
	select {
	case <-n.failed:
	default:
		close(n.failed)
	}
}

// clockEchoError reports a missing or wrong transport-clock echo from the
// processor's ready message. A node whose backend asks for the exports clock
// must not be handed to the caller until the processor proves it is running
// that clock; legacy and unclocked backends echo nothing and always pass.
func clockEchoError(transport *worklet.Transport, got string) error {
	if transport == nil || transport.Clock != worklet.ClockExportsV1 {
		return nil
	}
	if got != worklet.ClockExportsV1 {
		return errors.New("audio/kernel: processor did not echo the exports-v1 clock")
	}
	return nil
}

func (n *Node) clockEcho() string {
	n.mu.Lock()
	defer n.mu.Unlock()
	return n.clock
}

// decode turns a processor message into an Event. Binary payloads are copied
// out of the transferred buffer before the buffer goes back to the processor.
func decode(data js.Value) worklet.Event {
	ev := worklet.Event{Type: data.Get("t").String()}
	switch ev.Type {
	case worklet.MsgReady:
		if c := data.Get("clock"); c.Type() == js.TypeString {
			ev.Clock = c.String()
		}
	case worklet.MsgSwapped, worklet.MsgActive:
		if r := data.Get("r"); r.Type() == js.TypeString {
			ev.Request = r.String()
		}
		if ev.Type == worklet.MsgActive {
			if v := data.Get("tick"); v.Type() == js.TypeNumber {
				ev.Tick = int64(v.Int())
			}
			if v := data.Get("epoch"); v.Type() == js.TypeNumber {
				ev.Epoch = uint64(v.Int())
			}
			if v := data.Get("contextFrame"); v.Type() == js.TypeNumber {
				ev.ContextFrame = uint64(v.Int())
			}
		}
	case worklet.MsgMessage:
		count := data.Get("n").Int()
		ev.Frames = data.Get("f").Float()
		if count > 0 {
			ev.Records = make([]byte, count)
			js.CopyBytesToGo(ev.Records, js.Global().Get("Uint8Array").New(data.Get("bytes"), 0, count))
		}
	case worklet.MsgState:
		ev.Playing = data.Get("p").Truthy()
	case worklet.MsgFault:
		ev.Fault = uint16(data.Get("a").Int())
	case worklet.MsgError, worklet.MsgReject:
		ev.Err = data.Get("e").String()
		if r := data.Get("r"); r.Type() == js.TypeString {
			ev.Request = r.String()
		}
	case worklet.MsgTiming:
		ev.Underruns = data.Get("u").Int()
		ev.MemoryBytes = data.Get("m").Int()
		ev.Frames = data.Get("f").Float()
		ev.Histogram = histogram(data.Get("d"))
	}
	return ev
}

// histogram copies the processor's timing histogram, a Uint32Array.
func histogram(d js.Value) []uint32 {
	if d.Type() != js.TypeObject || d.Get("BYTES_PER_ELEMENT").Int() != 4 {
		return nil
	}
	raw := make([]byte, d.Get("byteLength").Int())
	js.CopyBytesToGo(raw, js.Global().Get("Uint8Array").New(d.Get("buffer"), d.Get("byteOffset"), len(raw)))
	out := make([]uint32, len(raw)/4)
	for i := range out {
		out[i] = binary.LittleEndian.Uint32(raw[i*4:])
	}
	return out
}

func (n *Node) onMessage(data js.Value) {
	ev := decode(data)
	n.mu.Lock()
	if ev.Type == worklet.MsgReady {
		n.clock = ev.Clock
	}
	giveBack := n.state.Apply(ev)
	records, fault, timing := n.onRecords, n.onFault, n.onTiming
	n.mu.Unlock()

	switch ev.Type {
	case worklet.MsgReady:
		close(n.ready)
	case worklet.MsgError:
		select {
		case <-n.failed:
		default:
			close(n.failed)
		}
	case worklet.MsgMessage:
		if giveBack {
			// The buffer must go back before the processor drains again.
			buf := data.Get("bytes")
			_ = n.node.PostMessage(map[string]any{"t": "b", "bytes": buf}, buf)
		}
		if records != nil && len(ev.Records) > 0 {
			records(ev.Records)
		}
	case worklet.MsgFault:
		if fault != nil {
			fault(ev.Fault)
		}
	case worklet.MsgTiming:
		if timing != nil {
			timing(ev)
		}
	}
}

// ConnectInput wires an opened browser input directly into the kernel
// node's single input. It is checked: the input must be open, must belong
// to the same audio context as the kernel, and the channel count it
// delivered must match Config.InputChannels exactly. A kernel started with
// InputChannels 0 has no input and refuses every connection, leaving its
// output untouched. Closing the kernel or the input disconnects the source
// exactly once.
func (n *Node) ConnectInput(input *audiohost.InputJS) error {
	if n == nil || n.node == nil {
		return errors.New("audio/kernel: node is not started")
	}
	return input.ConnectWorklet(n.node)
}

// OnMessages sets the handler for engine message records. fn runs inside a
// JavaScript callback, so it must not block; copy what it needs. The records
// argument is a whole number of Backend.MessageBytes records.
func (n *Node) OnMessages(fn func(records []byte)) {
	n.mu.Lock()
	n.onRecords = fn
	n.mu.Unlock()
}

// OnFault sets the handler for reactor faults. Playback has stopped by then.
func (n *Node) OnFault(fn func(code uint16)) {
	n.mu.Lock()
	n.onFault = fn
	n.mu.Unlock()
}

// OnTiming sets the handler for RequestTiming replies.
func (n *Node) OnTiming(fn func(worklet.Event)) {
	n.mu.Lock()
	n.onTiming = fn
	n.mu.Unlock()
}

// Send posts a batch of command records, a whole number of Backend.CommandBytes
// records. The processor rejects the whole batch if any record is invalid.
func (n *Node) Send(batch []byte) error {
	if err := n.b.CheckCommands(batch); err != nil {
		return err
	}
	return n.node.PostMessage(map[string]any{"t": "c", "bytes": jsutil.NewUint8ArrayFromBytes(batch)})
}

// Replace swaps the data blob (for example a new score) without a new module.
// For a kernel with a Transport, the swap lands on the next bar line.
func (n *Node) Replace(image []byte, info worklet.ImageInfo) error {
	if err := n.b.ValidateImage(info); err != nil {
		return err
	}
	n.mu.Lock()
	n.nextReq++
	id := strconv.Itoa(n.nextReq)
	n.mu.Unlock()
	return n.node.PostMessage(map[string]any{
		"t": "i", "r": id,
		"i":    jsutil.NewUint8ArrayFromBytes(image).Get("buffer"),
		"info": info.Options(),
	})
}

// RequestTiming asks the processor for its CPU-time histogram and underrun
// count; the reply goes to the OnTiming handler. The request restates
// Config.LatencyMS: the processor counts a render call as an underrun when it
// comes later than that latency plus one block, and a request without it
// would set the latency to zero.
func (n *Node) RequestTiming() error {
	return n.node.PostMessage(map[string]any{"t": "q", "l": n.latency})
}

// ResetTiming clears the processor's CPU-time histogram.
func (n *Node) ResetTiming() error { return n.node.PostMessage(map[string]any{"t": "p"}) }

// State returns a copy of the node's state.
func (n *Node) State() worklet.State {
	n.mu.Lock()
	defer n.mu.Unlock()
	s := n.state
	if s.Fault != nil {
		f := *s.Fault
		s.Fault = &f
	}
	return s
}

// WaitFor blocks until pred holds for the node's state, or ctx ends. Call it
// from a goroutine.
func (n *Node) WaitFor(ctx context.Context, pred func(worklet.State) bool) error {
	for {
		if pred(n.State()) {
			return nil
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(10 * time.Millisecond):
		}
	}
}

// Close stops the kernel and disconnects the node.
func (n *Node) Close() error {
	n.mu.Lock()
	if n.state.Closed {
		n.mu.Unlock()
		return nil
	}
	n.state.Closed = true
	n.mu.Unlock()
	err := n.node.Close()
	if n.gain != nil {
		n.gain.Disconnect()
	}
	return err
}
