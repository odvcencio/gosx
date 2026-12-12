//go:build js && wasm

package audiohost

import (
	"context"
	"slices"
	"strings"
	"syscall/js"
	"testing"
	"time"
)

// fakeCaptureChannel replaces the MessageChannel global with a fake whose
// port pairs the test drives directly, standing in for the processor side
// (a later package is the real processor). Port messages the page sends are
// recorded, transfers included; messages to the page are delivered by
// invoking port1's onmessage, exactly as the browser would.
type fakeCaptureChannel struct {
	pairs []*fakeCapturePair
}

type fakeCapturePair struct {
	port1, port2 js.Value
	sent         []fakeCaptureSent
	closes       int
}

type fakeCaptureSent struct {
	message   js.Value
	transfers []js.Value
}

func installFakeCaptureChannel(t *testing.T, fixture *browserAudioFixture) *fakeCaptureChannel {
	t.Helper()
	fake := &fakeCaptureChannel{}
	original := js.Global().Get("MessageChannel")
	fixture.method(js.Global(), "MessageChannel", func([]js.Value) any {
		pair := &fakeCapturePair{port1: inputObject(), port2: inputObject()}
		for _, port := range []js.Value{pair.port1, pair.port2} {
			target := pair
			fixture.method(port, "postMessage", func(args []js.Value) any {
				sent := fakeCaptureSent{message: args[0]}
				if len(args) > 1 {
					list := args[1]
					for i := 0; i < list.Get("length").Int(); i++ {
						sent.transfers = append(sent.transfers, list.Index(i))
					}
				}
				target.sent = append(target.sent, sent)
				return nil
			})
			fixture.method(port, "start", func([]js.Value) any { return nil })
			fixture.method(port, "close", func([]js.Value) any { target.closes++; return nil })
			_ = target
		}
		fake.pairs = append(fake.pairs, pair)
		channel := inputObject()
		channel.Set("port1", pair.port1)
		channel.Set("port2", pair.port2)
		return channel
	})
	t.Cleanup(func() { js.Global().Set("MessageChannel", original) })
	return fake
}

func (p *fakeCapturePair) messages(t string) []js.Value {
	var out []js.Value
	for _, sent := range p.sent {
		if sent.message.Get("t").String() == t {
			out = append(out, sent.message)
		}
	}
	return out
}

func (p *fakeCapturePair) deliver(message map[string]any) {
	event := map[string]any{"data": message}
	p.port1.Get("onmessage").Invoke(event)
}

func captureWaitFor(t *testing.T, what string, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		if cond() {
			return
		}
		time.Sleep(2 * time.Millisecond)
	}
	t.Fatalf("timed out waiting for %s", what)
}

func captureChunkBuffer(header []byte, pcm []byte) (js.Value, js.Value) {
	headerBuf := js.Global().Get("ArrayBuffer").New(len(header))
	view := js.Global().Get("Uint8Array").New(headerBuf)
	js.CopyBytesToJS(view, header)
	pcmBuf := js.Global().Get("ArrayBuffer").New(len(pcm))
	view = js.Global().Get("Uint8Array").New(pcmBuf)
	js.CopyBytesToJS(view, pcm)
	return headerBuf, pcmBuf
}

func captureValidChunk(seq uint64, engineFrame int64, deviceFrame uint64) Chunk {
	frames := 128
	flags := CaptureFlags(0)
	if engineFrame < 0 {
		flags = CaptureFlagLeadIn
	}
	pcm := make([]byte, frames*4)
	for i := range pcm {
		pcm[i] = byte(seq*31 + uint64(i))
	}
	return Chunk{
		Seq: seq, EngineEpoch: 1, DeviceEpoch: 1,
		EngineFrame: engineFrame, DeviceFrame: deviceFrame,
		Rate: 48000, Period: frames, Frames: frames, Channels: 1,
		Flags: flags, PCM: pcm,
	}
}

func captureSendChunk(t *testing.T, pair *fakeCapturePair, attachID uint64, chunk Chunk) js.Value {
	t.Helper()
	header, err := chunk.MarshalHeader()
	if err != nil {
		t.Fatal(err)
	}
	headerBuf, pcmBuf := captureChunkBuffer(header[:], chunk.PCM)
	pair.deliver(map[string]any{
		"t": "chunk", "id": float64(attachID), "seq": float64(chunk.Seq),
		"header": headerBuf, "pcm": pcmBuf,
	})
	return pcmBuf
}

// captureSendSlotChunk sends chunk as a real processor does: its PCM at the
// start of a whole CaptureSlotBytes buffer, the header giving its length.
func captureSendSlotChunk(t *testing.T, pair *fakeCapturePair, attachID uint64, chunk Chunk) {
	t.Helper()
	header, err := chunk.MarshalHeader()
	if err != nil {
		t.Fatal(err)
	}
	slot := make([]byte, CaptureSlotBytes)
	copy(slot, chunk.PCM)
	for i := len(chunk.PCM); i < len(slot); i++ {
		slot[i] = 0xA5 // bytes past the chunk must never reach the consumer
	}
	headerBuf, pcmBuf := captureChunkBuffer(header[:], slot)
	pair.deliver(map[string]any{
		"t": "chunk", "id": float64(attachID), "seq": float64(chunk.Seq),
		"header": headerBuf, "pcm": pcmBuf,
	})
}

// captureRig is one input connected to a manually built worklet node whose
// main port the test records, plus the fake capture channel.
type captureRig struct {
	fixture  *browserAudioFixture
	fake     *inputFake
	channel  *fakeCaptureChannel
	host     *HostJS
	input    *InputJS
	node     *WorkletNodeJS
	main     js.Value
	mainSent []js.Value
}

func newCaptureRig(t *testing.T) *captureRig {
	t.Helper()
	rig := &captureRig{fixture: newBrowserAudioFixture(t)}
	rig.fake = installInputFake(t, rig.fixture)
	rig.channel = installFakeCaptureChannel(t, rig.fixture)
	host, err := NewHostJS()
	if err != nil {
		t.Fatal(err)
	}
	rig.host = host
	t.Cleanup(func() { _ = host.Close() })

	rig.main = inputObject()
	rig.fixture.method(rig.main, "postMessage", func(args []js.Value) any {
		rig.mainSent = append(rig.mainSent, args[0])
		return nil
	})
	nodeValue := inputObject()
	rig.fixture.method(nodeValue, "connect", func(args []js.Value) any { return args[0] })
	rig.fixture.method(nodeValue, "disconnect", func([]js.Value) any { return nil })
	rig.fixture.method(nodeValue, "close", func([]js.Value) any { return nil })
	rig.node = &WorkletNodeJS{host: host, value: nodeValue, port: rig.main, numberOfInputs: 1, inputChannels: 1}
	host.worklets[rig.node] = struct{}{}

	input, err := host.OpenInput(context.Background(), InputOptions{Channels: 1, Raw: true})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = input.Close() })
	rig.input = input
	if err := input.ConnectWorklet(rig.node); err != nil {
		t.Fatal(err)
	}
	return rig
}

func (r *captureRig) attachMessages() []js.Value {
	var out []js.Value
	for _, msg := range r.mainSent {
		if msg.Get("t").String() == "input.attach" {
			out = append(out, msg)
		}
	}
	return out
}

// beginAsync runs Begin in a goroutine, answers the new begin envelope with
// started, and returns the capture pair and Begin's result.
func (r *captureRig) beginAsync(t *testing.T, limited uint64, start Start) (*fakeCapturePair, error) {
	t.Helper()
	before := 0
	if n := len(r.channel.pairs); n > 0 {
		before = len(r.channel.pairs[n-1].messages("begin"))
	}
	done := make(chan error, 1)
	go func() {
		var err error
		if limited == 0 {
			err = r.input.Begin(start)
		} else {
			err = r.input.BeginLimited(start, limited)
		}
		done <- err
	}()
	var pair *fakeCapturePair
	captureWaitFor(t, "begin message", func() bool {
		if len(r.channel.pairs) == 0 {
			return false
		}
		pair = r.channel.pairs[len(r.channel.pairs)-1]
		if len(r.channel.pairs) > 1 {
			before = 0
		}
		return len(pair.messages("begin")) > before
	})
	begins := pair.messages("begin")
	last := begins[len(begins)-1]
	attachID := uint64(last.Get("id").Int())
	pair.deliver(map[string]any{"t": "started", "id": float64(attachID), "seq": last.Get("seq").Float()})
	select {
	case err := <-done:
		return pair, err
	case <-time.After(5 * time.Second):
		t.Fatal("Begin did not return after started")
		return pair, nil
	}
}

func TestCapturePort(t *testing.T) {
	rig := newCaptureRig(t)
	fixture, host, input, node := rig.fixture, rig.host, rig.input, rig.node
	_ = fixture

	if input.State() != InputStateArmed {
		t.Fatalf("initial state = %v, want armed", input.State())
	}

	var events []string
	var copied [][]byte
	input.OnChunk(func(chunk Chunk) {
		copied = append(copied, append([]byte(nil), chunk.PCM...))
		events = append(events, "chunk")
	})

	// Concurrent main-port traffic: a message handler on the node must keep
	// working while capture runs, and record-buffer returns (b) still post.
	mainMessages := 0
	node.OnMessage(func(js.Value) { mainMessages++ })

	start := Start{LeadFrames: 48000}
	pair, err := rig.beginAsync(t, 0, start)
	if err != nil {
		t.Fatalf("begin: %v", err)
	}

	attaches := rig.attachMessages()
	if len(attaches) != 1 {
		t.Fatalf("attach messages = %d, want exactly 1 on first begin: %v", len(attaches), rig.mainSent)
	}
	attach := attaches[0]
	if attach.Get("v").Int() != 1 || attach.Get("id").Int() != 1 || attach.Get("channels").Int() != 1 {
		t.Fatalf("attach envelope = v:%v id:%v channels:%v", attach.Get("v"), attach.Get("id"), attach.Get("channels"))
	}
	if attach.Get("port").Type() != js.TypeObject {
		t.Fatal("attach did not carry the dedicated port")
	}
	if input.State() != InputStateRecording {
		t.Fatalf("state after started = %v, want recording", input.State())
	}

	// Two chunks delivered; a main-port message interleaves harmlessly.
	// The first chunk arrives in a whole slot buffer, as from the real
	// processor; the second in a buffer of exactly its length.
	c1 := captureValidChunk(1, -128, 0)
	captureSendSlotChunk(t, pair, 1, c1)
	rig.main.Get("onmessage").Invoke(map[string]any{"data": map[string]any{"t": "m"}})
	if err := node.PostMessage(map[string]any{"t": "b", "bytes": js.Global().Get("ArrayBuffer").New(4)}); err != nil {
		t.Fatal(err)
	}
	c2 := captureValidChunk(2, 0, 128)
	captureSendChunk(t, pair, 1, c2)
	if mainMessages != 1 {
		t.Fatalf("main port messages during capture = %d, want 1", mainMessages)
	}
	if len(copied) != 2 || !slices.Equal(copied[0], c1.PCM) || !slices.Equal(copied[1], c2.PCM) {
		t.Fatalf("delivered chunks = %d, want the two sent chunks byte for byte", len(copied))
	}
	returns := pair.messages("return")
	if len(returns) != 2 || returns[0].Get("seq").Int() != 1 || returns[1].Get("seq").Int() != 2 {
		t.Fatalf("chunk returns = %v, want seq 1 and 2", returns)
	}

	// Stop: a final partial chunk sent after stop but before end is
	// delivered before Stop resolves.
	type stopResult struct {
		end End
		err error
	}
	stopDone := make(chan stopResult, 1)
	go func() {
		end, err := input.Stop(context.Background())
		stopDone <- stopResult{end, err}
	}()
	captureWaitFor(t, "stop message", func() bool { return len(pair.messages("stop")) > 0 })
	if input.State() != InputStateDraining {
		t.Fatalf("state during stop = %v, want draining", input.State())
	}
	c3 := captureValidChunk(3, 128, 256)
	captureSendChunk(t, pair, 1, c3)
	pair.deliver(map[string]any{"t": "end", "id": float64(1), "seq": float64(3), "reason": "stop"})
	select {
	case result := <-stopDone:
		if result.err != nil {
			t.Fatalf("stop: %v", result.err)
		}
		if result.end.Seq != 3 || result.end.Incomplete {
			t.Fatalf("stop end = %+v, want seq 3 complete", result.end)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("Stop did not resolve after end")
	}
	events = append(events, "stopped")
	wantEvents := []string{"chunk", "chunk", "chunk", "stopped"}
	if !slices.Equal(events, wantEvents) {
		t.Fatalf("delivery order = %v, want %v (final chunk before stop resolves)", events, wantEvents)
	}
	if input.State() != InputStateArmed {
		t.Fatalf("state after stop = %v, want armed", input.State())
	}
	if input.CaptureEndReason() != CaptureEndReasonStop {
		t.Fatalf("end reason = %v, want stop", input.CaptureEndReason())
	}

	// BeginLimited refuses a limit below the lead by name, before any
	// message is sent.
	beginsBefore := len(pair.messages("begin"))
	if err := input.BeginLimited(Start{LeadFrames: 512}, 100); err == nil || !strings.Contains(err.Error(), "frame limit 100 is below lead frames 512") {
		t.Fatalf("BeginLimited(lead 512, limit 100) = %v, want the named frame-limit refusal", err)
	}
	if got := len(pair.messages("begin")); got != beginsBefore {
		t.Fatalf("refused BeginLimited sent a begin message: %d, want %d", got, beginsBefore)
	}

	// BeginLimited: a limit round-trip. The automatic end (reason limit)
	// ends the session, is exposed as state, and a following Stop returns
	// the intact end without another stop message. The limit (256) covers
	// the lead (128), as BeginLimited requires.
	if _, err := rig.beginAsync(t, 256, Start{LeadFrames: 128}); err != nil {
		t.Fatalf("begin limited: %v", err)
	}
	begins := pair.messages("begin")
	if begins[len(begins)-1].Get("maxFrames").Int() != 256 {
		t.Fatalf("limited begin maxFrames = %v, want 256", begins[len(begins)-1].Get("maxFrames"))
	}
	if len(rig.attachMessages()) != 1 {
		t.Fatalf("attach sent again on second begin: %d attaches", len(rig.attachMessages()))
	}
	cl := captureValidChunk(1, -128, 0)
	captureSendChunk(t, pair, 1, cl)
	pair.deliver(map[string]any{"t": "end", "id": float64(1), "seq": float64(1), "reason": "limit"})
	captureWaitFor(t, "armed after limit", func() bool { return input.State() == InputStateArmed })
	if input.CaptureEndReason() != CaptureEndReasonLimit {
		t.Fatalf("end reason after limit = %v, want limit", input.CaptureEndReason())
	}
	stopsBefore := len(pair.messages("stop"))
	end, err := input.Stop(context.Background())
	if err != nil || end.Seq != 1 {
		t.Fatalf("stop after limit = %+v, %v; want the intact limit end seq 1", end, err)
	}
	if len(pair.messages("stop")) != stopsBefore {
		t.Fatal("stop after an automatic limit sent a second stop")
	}
	_ = host
}

func TestCapturePortLostReturnsPanicAndBadChunks(t *testing.T) {
	rig := newCaptureRig(t)
	input := rig.input
	delivered := []uint64{}
	input.OnChunk(func(chunk Chunk) {
		delivered = append(delivered, chunk.Seq)
		if chunk.Seq == 2 {
			panic("consumer callback failed")
		}
	})
	pair, err := rig.beginAsync(t, 0, Start{LeadFrames: 48000})
	if err != nil {
		t.Fatal(err)
	}

	// Lost returns: the fake processor (this test) simply never looks at
	// return messages. More chunks than the Go ring holds must still flow.
	for seq := uint64(1); seq <= 6; seq++ {
		engine := int64(-128) + int64(seq-1)*128
		device := (seq - 1) * 128
		captureSendChunk(t, pair, 1, captureValidChunk(seq, engine, device))
	}
	if len(delivered) != 6 {
		t.Fatalf("delivered = %v, want seqs 1..6 despite lost returns and a callback panic at seq 2", delivered)
	}
	returns := pair.messages("return")
	if len(returns) != 6 {
		t.Fatalf("returns posted = %d, want one per chunk including the panicking one", len(returns))
	}

	// A chunk from a stale attachment id is ignored, and a chunk whose
	// header does not decode is dropped; the correctly sequenced chunk
	// that follows still lands.
	stale := captureValidChunk(7, 640, 768)
	captureSendChunk(t, pair, 99, stale)
	bad := captureValidChunk(7, 640, 768)
	header, err := bad.MarshalHeader()
	if err != nil {
		t.Fatal(err)
	}
	header[68] = 1 // reserved word must be zero
	headerBuf, badPCM := captureChunkBuffer(header[:], bad.PCM)
	pair.deliver(map[string]any{"t": "chunk", "id": float64(1), "seq": float64(7), "header": headerBuf, "pcm": badPCM})
	// A payload shorter than the header's PCM length, or longer than a
	// slot, is dropped too.
	returnsBefore := len(pair.messages("return"))
	for _, size := range []int{len(bad.PCM) - 4, CaptureSlotBytes + 4} {
		header, err := captureValidChunk(7, 640, 768).MarshalHeader()
		if err != nil {
			t.Fatal(err)
		}
		headerBuf, pcmBuf := captureChunkBuffer(header[:], make([]byte, size))
		pair.deliver(map[string]any{"t": "chunk", "id": float64(1), "seq": float64(7), "header": headerBuf, "pcm": pcmBuf})
		if len(delivered) != 6 {
			t.Fatalf("a %d-byte payload for a %d-byte chunk was delivered: %v", size, len(bad.PCM), delivered)
		}
	}
	if got := len(pair.messages("return")) - returnsBefore; got != 2 {
		t.Fatalf("returns for the two size-refused payloads = %d, want 2 (each slot goes back to the pool)", got)
	}
	good := captureValidChunk(7, 640, 768)
	captureSendChunk(t, pair, 1, good)
	if len(delivered) != 7 || delivered[6] != 7 {
		t.Fatalf("delivered after stale/bad chunks = %v, want 1..7 with only the good seq 7", delivered)
	}

	// Clean stop.
	stopDone := make(chan error, 1)
	go func() { _, err := input.Stop(context.Background()); stopDone <- err }()
	captureWaitFor(t, "stop", func() bool { return len(pair.messages("stop")) > 0 })
	pair.deliver(map[string]any{"t": "end", "id": float64(1), "seq": float64(7), "reason": "stop"})
	if err := <-stopDone; err != nil {
		t.Fatalf("stop: %v", err)
	}
}

func TestCapturePortStopTimeoutAndDetach(t *testing.T) {
	rig := newCaptureRig(t)
	input := rig.input

	delivered := 0
	input.OnChunk(func(Chunk) { delivered++ })

	// Stop timeout: no end arrives; Stop resolves incomplete, never hangs.
	pair, err := rig.beginAsync(t, 0, Start{LeadFrames: 48000})
	if err != nil {
		t.Fatal(err)
	}
	captureSendChunk(t, pair, 1, captureValidChunk(1, -128, 0))
	ctx, cancel := context.WithCancel(context.Background())
	type stopResult struct {
		end End
		err error
	}
	stopDone := make(chan stopResult, 1)
	go func() {
		end, err := input.Stop(ctx)
		stopDone <- stopResult{end, err}
	}()
	captureWaitFor(t, "stop message", func() bool { return len(pair.messages("stop")) > 0 })
	cancel()
	select {
	case result := <-stopDone:
		if result.err == nil {
			t.Fatal("timed-out stop returned no error")
		}
		if !result.end.Incomplete || result.end.Seq != 1 {
			t.Fatalf("timed-out stop end = %+v, want incomplete seq 1", result.end)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("Stop hung after ctx cancel")
	}
	if input.State() != InputStateArmed {
		t.Fatalf("state after stop timeout = %v, want armed", input.State())
	}
	// A late chunk for the abandoned session is dropped, not delivered.
	captureSendChunk(t, pair, 1, captureValidChunk(2, 0, 128))
	if delivered != 1 {
		t.Fatalf("late chunk after timeout delivered: %d chunks", delivered)
	}

	// Detachment before started fails Begin promptly.
	rig2 := newCaptureRig(t)
	beginDone := make(chan error, 1)
	go func() { beginDone <- rig2.input.Begin(Start{LeadFrames: 48000}) }()
	var pair2 *fakeCapturePair
	captureWaitFor(t, "begin message (detach rig)", func() bool {
		if len(rig2.channel.pairs) == 0 {
			return false
		}
		pair2 = rig2.channel.pairs[len(rig2.channel.pairs)-1]
		return len(pair2.messages("begin")) > 0
	})
	pair2.deliver(map[string]any{"t": "detach", "id": float64(1), "seq": float64(0), "reason": "detached"})
	select {
	case err := <-beginDone:
		if err == nil {
			t.Fatal("Begin succeeded after detach")
		}
	case <-time.After(5 * time.Second):
		t.Fatal("Begin hung after detach")
	}
	if rig2.input.CaptureEndReason() != CaptureEndReasonDetach {
		t.Fatalf("end reason after detach = %v, want detach", rig2.input.CaptureEndReason())
	}

	// Before any attachment, Begin on an unconnected input fails instead
	// of hanging.
	rig3fixture := newBrowserAudioFixture(t)
	_ = installInputFake(t, rig3fixture)
	_ = installFakeCaptureChannel(t, rig3fixture)
	host3, err := NewHostJS()
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = host3.Close() }()
	lonely, err := host3.OpenInput(context.Background(), InputOptions{Channels: 1, Raw: true})
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = lonely.Close() }()
	if err := lonely.Begin(Start{LeadFrames: 48000}); err == nil {
		t.Fatal("Begin succeeded with no worklet node attached")
	}
}

func TestCapturePortStandalone(t *testing.T) {
	rig := newCaptureRig(t)
	// A second host/input without a rendering node. The shared fixture
	// worklet port postMessage (structuredClone) is replaced by a recorder
	// so the attach transfer of the fake port is observable.
	fixture := rig.fixture
	var mainSent []js.Value
	fixture.method(fixture.port, "postMessage", func(args []js.Value) any {
		mainSent = append(mainSent, args[0])
		return nil
	})
	var nodeConnects []js.Value
	fixture.method(fixture.worklet, "connect", func(args []js.Value) any {
		if len(args) > 0 {
			nodeConnects = append(nodeConnects, args[0])
			return args[0]
		}
		return nil
	})
	_ = rig

	host2, err := NewHostJS()
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = host2.Close() }()
	input2, err := host2.OpenInput(context.Background(), InputOptions{Channels: 1, Raw: true})
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = input2.Close() }()

	if err := input2.ConnectStandalone("capture-processor.js"); err != nil {
		t.Fatalf("ConnectStandalone: %v", err)
	}
	if fixture.moduleURL.String() != "capture-processor.js" {
		t.Fatalf("standalone module URL = %v", fixture.moduleURL)
	}
	attaches := 0
	for _, msg := range mainSent {
		if msg.Get("t").String() == "input.attach" {
			attaches++
			if msg.Get("channels").Int() != 1 {
				t.Fatalf("standalone attach channels = %v, want 1", msg.Get("channels"))
			}
		}
	}
	if attaches != 1 {
		t.Fatalf("standalone attaches = %d, want 1", attaches)
	}
	if rig.fake.sourceConnects == 0 {
		t.Fatal("standalone input source was never connected to its node")
	}
	if len(nodeConnects) != 1 {
		t.Fatalf("standalone node connects = %d, want 1 to the host destination", len(nodeConnects))
	}
	if !nodeConnects[0].Equal(jsValueOf(host2.Destination())) {
		t.Fatal("standalone node was not connected to the host destination")
	}
}
