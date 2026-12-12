//go:build js && wasm

package audiohost

import (
	"context"
	"syscall/js"
	"testing"

	"m31labs.dev/gosx/game/audio/worklet"
)

type inputGraphTarget struct {
	connects    int
	disconnects int
	target      js.Value
}

func installGraphCapture(t *testing.T, fixture *browserAudioFixture, fake *inputFake) *inputGraphTarget {
	t.Helper()
	captured := &inputGraphTarget{}
	fixture.method(fake.mediaSource, "connect", func(args []js.Value) any {
		captured.connects++
		fake.sourceConnects++
		if len(args) > 0 {
			captured.target = args[0]
		}
		return nil
	})
	fixture.method(fake.mediaSource, "disconnect", func(args []js.Value) any {
		captured.disconnects++
		fake.sourceDisconnects++
		return nil
	})
	return captured
}

func newGraphWASMNode(t *testing.T, host *HostJS, module js.Value, inputChannels, outputChannels int) *WorkletNodeJS {
	t.Helper()
	backend := worklet.Backend{MaxFrames: 64, Channels: outputChannels, CommandBytes: 4, MessageBytes: 4, MessageCapacity: 8}
	node, err := host.NewWASMWorklet(WASMWorkletOptions{
		Module: module, Backend: backend, Image: []byte{1, 2}, ID: "synth",
		InputChannels: inputChannels,
	})
	if err != nil {
		t.Fatal(err)
	}
	return node
}

func TestInputGraphZeroInputDefaults(t *testing.T) {
	fixture := newBrowserAudioFixture(t)
	fake := installInputFake(t, fixture)
	captured := installGraphCapture(t, fixture, fake)
	host, err := NewHostJS()
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = host.Close() }()
	module, err := host.CompileWASM([]byte{0, 97, 115, 109, 1, 0, 0, 0})
	if err != nil {
		t.Fatal(err)
	}
	node := newGraphWASMNode(t, host, module, 0, 2)
	options := fixture.workletOptions
	if options.Get("numberOfInputs").Int() != 0 || options.Get("channelCount").Int() != 2 ||
		options.Get("outputChannelCount").Index(0).Int() != 2 || node.InputChannels() != 0 {
		t.Fatalf("zero input channels changed the old layout: inputs=%v channelCount=%v node=%d",
			options.Get("numberOfInputs"), options.Get("channelCount"), node.InputChannels())
	}
	input, err := host.OpenInput(context.Background(), InputOptions{Channels: 2, Raw: true})
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = input.Close() }()
	if err := input.ConnectWorklet(node); err == nil {
		t.Fatal("connected an input to a zero-input node")
	}
	if err := node.ConnectInput(input); err == nil {
		t.Fatal("zero-input node accepted ConnectInput")
	}
	if captured.connects != 0 || fake.sourceConnects != 0 {
		t.Fatal("rejected input was wired to the graph")
	}
	if _, err := host.NewWASMWorklet(WASMWorkletOptions{
		Module: module, InputChannels: 3,
		Backend: worklet.Backend{MaxFrames: 64, Channels: 2, CommandBytes: 4, MessageBytes: 4, MessageCapacity: 8},
	}); err == nil {
		t.Fatal("accepted three input channels")
	}
	if _, err := host.NewWASMWorklet(WASMWorkletOptions{
		Module: module, InputChannels: -1,
		Backend: worklet.Backend{MaxFrames: 64, Channels: 2, CommandBytes: 4, MessageBytes: 4, MessageCapacity: 8},
	}); err == nil {
		t.Fatal("accepted a negative input channel count")
	}
}

func TestInputGraphMonoToStereo(t *testing.T) {
	fixture := newBrowserAudioFixture(t)
	fake := installInputFake(t, fixture)
	captured := installGraphCapture(t, fixture, fake)
	host, err := NewHostJS()
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = host.Close() }()
	module, err := host.CompileWASM([]byte{0, 97, 115, 109, 1, 0, 0, 0})
	if err != nil {
		t.Fatal(err)
	}
	node := newGraphWASMNode(t, host, module, 1, 2)
	options := fixture.workletOptions
	if options.Get("numberOfInputs").Int() != 1 || options.Get("channelCount").Int() != 1 ||
		options.Get("channelCountMode").String() != "explicit" ||
		options.Get("channelInterpretation").String() != "discrete" ||
		options.Get("outputChannelCount").Index(0).Int() != 2 || node.InputChannels() != 1 {
		t.Fatalf("mono input / stereo output layout wrong: %+v node=%d", options, node.InputChannels())
	}
	input, err := host.OpenInput(context.Background(), InputOptions{Channels: 1, Raw: true})
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = input.Close() }()
	if err := node.ConnectInput(input); err != nil {
		t.Fatalf("mono input to mono-input node: %v", err)
	}
	if captured.connects != 1 || !captured.target.Equal(node.value) {
		t.Fatalf("source connected %d times, target is processor: %v", captured.connects, captured.target.Equal(node.value))
	}
	// A second checked connection of the same input must not silently fan out.
	other := newGraphWASMNode(t, host, module, 1, 2)
	if err := input.ConnectWorklet(other); err == nil {
		t.Fatal("one input fanned out to two worklet nodes")
	}
	if captured.connects != 1 {
		t.Fatalf("rejected fan-out still connected: %d", captured.connects)
	}
	_ = other.Close()
}

func TestInputGraphMismatch(t *testing.T) {
	fixture := newBrowserAudioFixture(t)
	fake := installInputFake(t, fixture)
	captured := installGraphCapture(t, fixture, fake)
	host, err := NewHostJS()
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = host.Close() }()
	module, err := host.CompileWASM([]byte{0, 97, 115, 109, 1, 0, 0, 0})
	if err != nil {
		t.Fatal(err)
	}
	stereoNode := newGraphWASMNode(t, host, module, 2, 2)
	monoNode := newGraphWASMNode(t, host, module, 1, 1)

	mono, err := host.OpenInput(context.Background(), InputOptions{Channels: 1, Raw: true})
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = mono.Close() }()
	if err := mono.ConnectWorklet(stereoNode); err == nil {
		t.Fatal("mono input accepted by stereo-input node")
	}
	stereo, err := host.OpenInput(context.Background(), InputOptions{Channels: 2, Raw: true})
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = stereo.Close() }()
	if err := stereo.ConnectWorklet(monoNode); err == nil {
		t.Fatal("stereo input accepted by mono-input node")
	}
	if captured.connects != 0 {
		t.Fatalf("mismatched inputs were connected: %d", captured.connects)
	}
	// Exact matches still work after the rejections.
	if err := mono.ConnectWorklet(monoNode); err != nil {
		t.Fatalf("exact mono match rejected: %v", err)
	}
	if captured.connects != 1 {
		t.Fatalf("exact match connects = %d", captured.connects)
	}
}

func TestInputGraphCrossContext(t *testing.T) {
	fixture := newBrowserAudioFixture(t)
	fake := installInputFake(t, fixture)
	captured := installGraphCapture(t, fixture, fake)
	host, err := NewHostJS()
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = host.Close() }()
	module, err := host.CompileWASM([]byte{0, 97, 115, 109, 1, 0, 0, 0})
	if err != nil {
		t.Fatal(err)
	}
	node := newGraphWASMNode(t, host, module, 1, 2)

	// A second host on a second (fake) AudioContext.
	fixture2 := newBrowserAudioFixture(t)
	fake2 := installInputFake(t, fixture2)
	host2, err := NewHostJS()
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = host2.Close() }()
	otherInput, err := host2.OpenInput(context.Background(), InputOptions{Channels: 1, Raw: true})
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = otherInput.Close() }()
	if err := otherInput.ConnectWorklet(node); err == nil {
		t.Fatal("input from another context connected to the node")
	}
	if err := node.ConnectInput(otherInput); err == nil {
		t.Fatal("node accepted an input from another context")
	}
	if fake2.sourceConnects != 0 || captured.connects != fake.sourceConnects {
		t.Fatalf("cross-context input wired: fake2=%d fake=%d", fake2.sourceConnects, fake.sourceConnects)
	}
}

func TestInputGraphDoubleClose(t *testing.T) {
	openPair := func(t *testing.T) (*browserAudioFixture, *inputFake, *inputGraphTarget, *HostJS, *WorkletNodeJS, *InputJS) {
		t.Helper()
		fixture := newBrowserAudioFixture(t)
		fake := installInputFake(t, fixture)
		captured := installGraphCapture(t, fixture, fake)
		host, err := NewHostJS()
		if err != nil {
			t.Fatal(err)
		}
		module, err := host.CompileWASM([]byte{0, 97, 115, 109, 1, 0, 0, 0})
		if err != nil {
			t.Fatal(err)
		}
		node := newGraphWASMNode(t, host, module, 1, 2)
		input, err := host.OpenInput(context.Background(), InputOptions{Channels: 1, Raw: true})
		if err != nil {
			t.Fatal(err)
		}
		if err := input.ConnectWorklet(node); err != nil {
			t.Fatal(err)
		}
		return fixture, fake, captured, host, node, input
	}

	// Closing the input first disconnects the source exactly once.
	_, fake, captured, host, node, input := openPair(t)
	if err := input.Close(); err != nil {
		t.Fatal(err)
	}
	if err := node.Close(); err != nil {
		t.Fatal(err)
	}
	if captured.disconnects != 1 || fake.sourceDisconnects != 1 {
		t.Fatalf("input-first close disconnects = %d/%d", captured.disconnects, fake.sourceDisconnects)
	}
	if err := input.Close(); err != nil {
		t.Fatal(err)
	}
	if err := node.Close(); err != nil {
		t.Fatal(err)
	}
	if captured.disconnects != 1 {
		t.Fatalf("double close repeated the disconnect: %d", captured.disconnects)
	}
	_ = host.Close()

	// Closing the node first disconnects the source exactly once, and the
	// later input close does not repeat it.
	_, fake, captured, host, node, input = openPair(t)
	if err := node.Close(); err != nil {
		t.Fatal(err)
	}
	if captured.disconnects != 1 {
		t.Fatalf("node-first close disconnects = %d", captured.disconnects)
	}
	if err := input.Close(); err != nil {
		t.Fatal(err)
	}
	if err := node.Close(); err != nil {
		t.Fatal(err)
	}
	if err := input.Close(); err != nil {
		t.Fatal(err)
	}
	if captured.disconnects != 1 || fake.sourceDisconnects != 1 {
		t.Fatalf("node-first double close disconnects = %d/%d", captured.disconnects, fake.sourceDisconnects)
	}
	_ = host.Close()
}
