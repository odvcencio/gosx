//go:build js && wasm

package audiohost

import (
	"context"
	"errors"
	"runtime"
	"syscall/js"
	"testing"
	"time"
)

type inputFake struct {
	mediaDevices    js.Value
	mediaSource     js.Value
	lastTrack       js.Value
	lastStream      js.Value
	lastConstraints js.Value
	buildLateStream func() js.Value

	gumCalls          int
	enumerateCalls    int
	trackStops        int
	sourceConnects    int
	sourceDisconnects int
	addCount          int
	removeCount       int
	deviceChangeFn    js.Value

	labeled     bool
	includeMic1 bool

	gumErrName       string
	gumErrConstraint string
	enumErrName      string
	pending          bool
	pendingPromise   js.Value
	gumCalled        chan struct{}

	noTrack          bool
	omitSettings     bool
	forceEchoTrue    bool
	deliveredChannel int
}

func inputObject() js.Value { return js.Global().Get("Object").New() }

func inputArray(values ...js.Value) js.Value {
	array := js.Global().Get("Array").New()
	for i, value := range values {
		array.SetIndex(i, value)
	}
	return array
}

func inputDeviceObject(kind, id, label, group string) js.Value {
	device := inputObject()
	device.Set("kind", kind)
	device.Set("deviceId", id)
	device.Set("label", label)
	device.Set("groupId", group)
	return device
}

func (f *inputFake) domError(name, constraint string) js.Value {
	err := inputObject()
	err.Set("name", name)
	err.Set("message", name+" failed")
	if constraint != "" {
		err.Set("constraint", constraint)
	}
	return err
}

func (f *inputFake) resolved(value js.Value) js.Value {
	return js.Global().Get("Promise").Call("resolve", value)
}

func (f *inputFake) rejected(value js.Value) js.Value {
	return js.Global().Get("Promise").Call("reject", value)
}

func (f *inputFake) devices() js.Value {
	label := func(name string) string {
		if f.labeled {
			return name
		}
		return ""
	}
	devices := []js.Value{}
	if f.includeMic1 {
		devices = append(devices, inputDeviceObject("audioinput", "mic-1", label("Mic One"), "g1"))
	}
	devices = append(devices,
		inputDeviceObject("audioinput", "mic-2", label("Mic Two"), "g2"),
		inputDeviceObject("audiooutput", "spk-1", label("Speaker"), "g3"),
		inputDeviceObject("videoinput", "cam-1", label("Camera"), "g4"),
	)
	return inputArray(devices...)
}

func (f *inputFake) lateStream() js.Value { return f.buildLateStream() }

func installInputFake(t *testing.T, fixture *browserAudioFixture) *inputFake {
	t.Helper()
	f := &inputFake{
		mediaDevices: inputObject(),
		mediaSource:  inputObject(),
		includeMic1:  true,
		gumCalled:    make(chan struct{}, 1),
	}
	fixture.method(f.mediaSource, "connect", func([]js.Value) any { f.sourceConnects++; return nil })
	fixture.method(f.mediaSource, "disconnect", func([]js.Value) any { f.sourceDisconnects++; return nil })
	fixture.method(fixture.ctx, "createMediaStreamSource", func(args []js.Value) any {
		f.lastStream = args[0]
		return f.mediaSource
	})

	makeTrack := func(settings js.Value) js.Value {
		track := inputObject()
		track.Set("readyState", "live")
		track.Set("kind", "audio")
		fixture.method(track, "stop", func([]js.Value) any {
			f.trackStops++
			track.Set("readyState", "ended")
			return nil
		})
		fixture.method(track, "getSettings", func([]js.Value) any { return settings })
		f.lastTrack = track
		return track
	}
	makeStream := func(track js.Value) js.Value {
		stream := inputObject()
		tracks := inputArray(track)
		fixture.method(stream, "getAudioTracks", func([]js.Value) any { return tracks })
		fixture.method(stream, "getTracks", func([]js.Value) any { return tracks })
		f.lastStream = stream
		return stream
	}
	f.buildLateStream = func() js.Value {
		settings := inputObject()
		settings.Set("deviceId", "mic-1")
		settings.Set("channelCount", 1)
		settings.Set("sampleRate", 48000)
		return makeStream(makeTrack(settings))
	}

	fixture.method(f.mediaDevices, "enumerateDevices", func([]js.Value) any {
		f.enumerateCalls++
		if f.enumErrName != "" {
			return f.rejected(f.domError(f.enumErrName, ""))
		}
		return f.resolved(f.devices())
	})
	fixture.method(f.mediaDevices, "getUserMedia", func(args []js.Value) any {
		f.gumCalls++
		f.lastConstraints = args[0]
		select {
		case f.gumCalled <- struct{}{}:
		default:
		}
		if f.pending {
			return f.pendingPromise
		}
		if f.gumErrName != "" {
			return f.rejected(f.domError(f.gumErrName, f.gumErrConstraint))
		}
		f.labeled = true // a grant reveals labels on the next enumeration
		constraints := args[0]
		audio := constraints.Get("audio")
		requestedChannels := 1
		if audio.Type() == js.TypeObject {
			if count := audio.Get("channelCount"); count.Type() == js.TypeObject {
				if exact := count.Get("exact"); exact.Type() == js.TypeNumber {
					requestedChannels = exact.Int()
				}
			}
		}
		boolSetting := func(name string, fallback bool) bool {
			if audio.Type() == js.TypeObject {
				if value := audio.Get(name); value.Type() == js.TypeBoolean {
					return value.Bool()
				}
			}
			return fallback
		}
		deviceID := "mic-default"
		if audio.Type() == js.TypeObject {
			if device := audio.Get("deviceId"); device.Type() == js.TypeObject {
				if exact := device.Get("exact"); exact.Type() == js.TypeString {
					deviceID = exact.String()
				}
			}
		}
		channels := requestedChannels
		if f.deliveredChannel != 0 {
			channels = f.deliveredChannel
		}
		echo := boolSetting("echoCancellation", true)
		if f.forceEchoTrue {
			echo = true
		}
		settings := inputObject()
		if !f.omitSettings {
			settings.Set("deviceId", deviceID)
			settings.Set("groupId", "g1")
			settings.Set("channelCount", channels)
			settings.Set("sampleRate", 48000)
			settings.Set("echoCancellation", echo)
			settings.Set("noiseSuppression", boolSetting("noiseSuppression", true))
			settings.Set("autoGainControl", boolSetting("autoGainControl", true))
		}
		track := makeTrack(settings)
		if f.noTrack {
			stream := inputObject()
			empty := inputArray()
			fixture.method(stream, "getAudioTracks", func([]js.Value) any { return empty })
			fixture.method(stream, "getTracks", func([]js.Value) any { return empty })
			f.lastStream = stream
			return f.resolved(stream)
		}
		return f.resolved(makeStream(track))
	})
	fixture.method(f.mediaDevices, "addEventListener", func(args []js.Value) any {
		if len(args) > 1 && args[0].String() == "devicechange" {
			f.deviceChangeFn = args[1]
			f.addCount++
		}
		return nil
	})
	fixture.method(f.mediaDevices, "removeEventListener", func(args []js.Value) any {
		if len(args) > 1 && args[0].String() == "devicechange" {
			f.removeCount++
		}
		return nil
	})

	nav := inputObject()
	nav.Set("mediaDevices", f.mediaDevices)
	global := js.Global()
	object := global.Get("Object")
	// The host runtime defines navigator as a getter-only global, so a
	// plain assignment would be silently ignored; redefine the property.
	oldDescriptor := object.Call("getOwnPropertyDescriptor", global, "navigator")
	object.Call("defineProperty", global, "navigator", map[string]any{
		"value": nav, "configurable": true, "writable": true,
	})
	oldSecure := global.Get("isSecureContext")
	global.Set("isSecureContext", true)
	t.Cleanup(func() {
		if oldDescriptor.Type() == js.TypeObject {
			object.Call("defineProperty", global, "navigator", oldDescriptor)
		} else {
			global.Delete("navigator")
		}
		if oldSecure.Type() == js.TypeUndefined {
			global.Delete("isSecureContext")
		} else {
			global.Set("isSecureContext", oldSecure)
		}
	})
	return f
}

func waitForInput(t *testing.T, what string, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(10 * time.Second)
	for time.Now().Before(deadline) {
		if cond() {
			return
		}
		runtime.Gosched()
		time.Sleep(5 * time.Millisecond)
	}
	t.Fatalf("timed out waiting for %s", what)
}

func pendingInputPromise() (js.Value, js.Value) {
	var resolve js.Value
	executor := js.FuncOf(func(_ js.Value, args []js.Value) any { resolve = args[0]; return nil })
	promise := js.Global().Get("Promise").New(executor)
	executor.Release()
	return promise, resolve
}

func TestInputDeviceEnumerationFiltersAnonymousAndRetriesAfterPermission(t *testing.T) {
	fixture := newBrowserAudioFixture(t)
	fake := installInputFake(t, fixture)
	host, err := NewHostJS()
	if err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
	devices, err := host.EnumerateInputs(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if len(devices) != 2 || devices[0].DeviceID != "mic-1" || devices[0].Label != "" || devices[1].DeviceID != "mic-2" {
		t.Fatalf("anonymous audio inputs not retained/filtered: %+v", devices)
	}
	if fake.gumCalls != 0 {
		t.Fatal("enumeration prompted for permission")
	}
	// Permission granted by opening an input; a retry now reveals labels.
	input, err := host.OpenInput(ctx, InputOptions{DeviceID: "mic-1", Channels: 1, Raw: true})
	if err != nil {
		t.Fatal(err)
	}
	if err := input.Close(); err != nil {
		t.Fatal(err)
	}
	devices, err = host.EnumerateInputs(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if len(devices) != 2 || devices[0].Label != "Mic One" {
		t.Fatalf("labels not revealed after permission: %+v", devices)
	}
	// Secure-context refusal happens before enumeration.
	js.Global().Set("isSecureContext", false)
	_, err = host.EnumerateInputs(ctx)
	var inputErr *InputError
	if !errors.As(err, &inputErr) || inputErr.Code != InputErrorInsecureContext {
		t.Fatalf("insecure enumeration: %v", err)
	}
	js.Global().Set("isSecureContext", true)
	// A cancelled context refuses before touching the browser.
	cancelled, cancel := context.WithCancel(ctx)
	cancel()
	before := fake.enumerateCalls
	_, err = host.EnumerateInputs(cancelled)
	if !errors.Is(err, context.Canceled) {
		t.Fatalf("cancelled enumeration: %v", err)
	}
	var aborted *InputError
	if !errors.As(err, &aborted) || aborted.Code != InputErrorAborted || fake.enumerateCalls != before {
		t.Fatalf("cancelled enumeration touched browser or lost code: %v calls=%d", err, fake.enumerateCalls)
	}
	_ = host.Close()
}

func TestInputDeviceOpenRawConstraintsSettingsAndRelease(t *testing.T) {
	fixture := newBrowserAudioFixture(t)
	fake := installInputFake(t, fixture)
	host, err := NewHostJS()
	if err != nil {
		t.Fatal(err)
	}
	var states []InputState
	input, err := host.OpenInput(context.Background(), InputOptions{
		DeviceID: "mic-1",
		Channels: 2,
		Raw:      true,
		OnState:  func(state InputState) { states = append(states, state) },
	})
	if err != nil {
		t.Fatal(err)
	}
	if len(states) != 2 || states[0] != InputStateRequesting || states[1] != InputStateArmed {
		t.Fatalf("states during open: %v", states)
	}
	audio := fake.lastConstraints.Get("audio")
	if got := audio.Get("deviceId").Get("exact").String(); got != "mic-1" {
		t.Fatalf("deviceId exact constraint: %q", got)
	}
	if audio.Get("channelCount").Get("exact").Int() != 2 {
		t.Fatal("channelCount exact constraint lost")
	}
	for _, name := range []string{"echoCancellation", "noiseSuppression", "autoGainControl"} {
		value := audio.Get(name)
		if value.Type() != js.TypeBoolean || value.Bool() {
			t.Fatalf("raw %s constraint = %v", name, value)
		}
	}
	settings := input.Settings()
	if settings.DeviceID != "mic-1" || settings.ChannelCount != 2 || settings.SampleRate != 48000 ||
		settings.EchoCancellation == nil || *settings.EchoCancellation ||
		settings.NoiseSuppression == nil || *settings.NoiseSuppression ||
		settings.AutoGainControl == nil || *settings.AutoGainControl {
		t.Fatalf("reported settings: %+v", settings)
	}
	// Registering OnState after open replays the current state.
	replayed := []InputState{}
	input.OnState(func(state InputState) { replayed = append(replayed, state) })
	if len(replayed) != 1 || replayed[0] != InputStateArmed {
		t.Fatalf("replayed state: %v", replayed)
	}
	if fake.sourceConnects != 0 {
		t.Fatal("input monitored before Connect")
	}
	input.Connect(host.CreateGain())
	if fake.sourceConnects != 1 {
		t.Fatalf("connects = %d", fake.sourceConnects)
	}
	input.Disconnect()
	if fake.sourceDisconnects != 1 {
		t.Fatalf("disconnects = %d", fake.sourceDisconnects)
	}
	// Track end is surfaced; it does not stop the track itself.
	fake.lastTrack.Get("onended").Invoke()
	if input.State() != InputStateEnded {
		t.Fatalf("state after track ended: %v", input.State())
	}
	if err := input.Close(); err != nil {
		t.Fatal(err)
	}
	if fake.trackStops != 1 || !fake.lastTrack.Get("onended").IsNull() {
		t.Fatalf("close did not stop/release track exactly once: stops=%d onended=%v", fake.trackStops, fake.lastTrack.Get("onended"))
	}
	if err := input.Close(); err != nil || fake.trackStops != 1 || fake.sourceDisconnects != 1 {
		t.Fatal("second close repeated release")
	}
	if input.State() != InputStateClosed {
		t.Fatalf("state after close: %v", input.State())
	}
	_ = host.Close()
}

func TestInputDeviceOpenProcessedOptInAndInvalidOptions(t *testing.T) {
	fixture := newBrowserAudioFixture(t)
	fake := installInputFake(t, fixture)
	host, err := NewHostJS()
	if err != nil {
		t.Fatal(err)
	}
	input, err := host.OpenInput(context.Background(), InputOptions{Channels: 1, Processed: true})
	if err != nil {
		t.Fatal(err)
	}
	audio := fake.lastConstraints.Get("audio")
	for _, name := range []string{"echoCancellation", "noiseSuppression", "autoGainControl"} {
		if value := audio.Get(name); value.Type() != js.TypeBoolean || !value.Bool() {
			t.Fatalf("processed opt-in %s constraint = %v", name, value)
		}
	}
	if err := input.Close(); err != nil {
		t.Fatal(err)
	}
	before := fake.gumCalls
	_, err = host.OpenInput(context.Background(), InputOptions{Channels: 3})
	var inputErr *InputError
	if !errors.As(err, &inputErr) || inputErr.Code != InputErrorInvalid {
		t.Fatalf("three channels: %v", err)
	}
	_, err = host.OpenInput(context.Background(), InputOptions{Raw: true, Processed: true})
	if !errors.As(err, &inputErr) || inputErr.Code != InputErrorInvalid {
		t.Fatalf("raw+processed: %v", err)
	}
	if fake.gumCalls != before {
		t.Fatal("invalid options reached getUserMedia")
	}
	// Unreported settings stay unknown rather than being invented.
	fake.omitSettings = true
	unknown, err := host.OpenInput(context.Background(), InputOptions{Raw: true})
	if err != nil {
		t.Fatal(err)
	}
	settings := unknown.Settings()
	if settings.EchoCancellation != nil || settings.ChannelCount != 0 || settings.DeviceID != "" {
		t.Fatalf("unknown settings invented: %+v", settings)
	}
	_ = unknown.Close()
	_ = host.Close()
}

func TestInputDeviceOpenErrorCodesAndStates(t *testing.T) {
	fixture := newBrowserAudioFixture(t)
	fake := installInputFake(t, fixture)
	host, err := NewHostJS()
	if err != nil {
		t.Fatal(err)
	}
	cases := []struct {
		name       string
		constraint string
		code       InputErrorCode
		state      InputState
	}{
		{"NotAllowedError", "", InputErrorDenied, InputStateDenied},
		{"NotFoundError", "", InputErrorNotFound, InputStateMissing},
		{"NotReadableError", "", InputErrorNotReadable, InputStateBusy},
		{"OverconstrainedError", "deviceId", InputErrorOverconstrained, InputStateFailed},
	}
	for _, tc := range cases {
		fake.gumErrName = tc.name
		fake.gumErrConstraint = tc.constraint
		var states []InputState
		input, err := host.OpenInput(context.Background(), InputOptions{
			DeviceID: "mic-1",
			Raw:      true,
			OnState:  func(state InputState) { states = append(states, state) },
		})
		if input != nil {
			t.Fatalf("%s: input returned with error", tc.name)
		}
		var inputErr *InputError
		if !errors.As(err, &inputErr) || inputErr.Code != tc.code || inputErr.Constraint != tc.constraint {
			t.Fatalf("%s: err = %v code=%+v", tc.name, err, inputErr)
		}
		if len(states) != 2 || states[0] != InputStateRequesting || states[1] != tc.state {
			t.Fatalf("%s: states %v", tc.name, states)
		}
	}
	fake.gumErrName = ""
	// Raw delivery that still reports processing on is refused and released.
	fake.forceEchoTrue = true
	before := fake.trackStops
	if _, err := host.OpenInput(context.Background(), InputOptions{Raw: true}); err == nil {
		t.Fatal("raw request accepted a processed track")
	}
	if fake.trackStops != before+1 {
		t.Fatalf("refused raw track stops=%d want %d", fake.trackStops, before+1)
	}
	fake.forceEchoTrue = false
	// A stream with no audio track is a failure, not a silent empty input.
	fake.noTrack = true
	if _, err := host.OpenInput(context.Background(), InputOptions{}); err == nil {
		t.Fatal("accepted a stream with no audio track")
	}
	_ = host.Close()
}

func TestInputDeviceAbortAndLateSuccessStopsTrack(t *testing.T) {
	fixture := newBrowserAudioFixture(t)
	fake := installInputFake(t, fixture)
	host, err := NewHostJS()
	if err != nil {
		t.Fatal(err)
	}
	pendingPromise, resolve := pendingInputPromise()
	fake.pendingPromise = pendingPromise
	fake.pending = true

	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() {
		_, err := host.OpenInput(ctx, InputOptions{DeviceID: "mic-1"})
		done <- err
	}()
	<-fake.gumCalled
	cancel()
	err = <-done
	if !errors.Is(err, context.Canceled) {
		t.Fatalf("abort: %v", err)
	}
	var inputErr *InputError
	if !errors.As(err, &inputErr) || inputErr.Code != InputErrorAborted {
		t.Fatalf("abort code: %v", err)
	}
	// The browser grant arrives after abandonment; its track must be stopped.
	resolve.Invoke(fake.lateStream())
	waitForInput(t, "late track stop", func() bool { return fake.trackStops == 1 })
	_ = host.Close()
}

func TestInputDeviceHostCloseReleasesInputAndPendingGrant(t *testing.T) {
	fixture := newBrowserAudioFixture(t)
	fake := installInputFake(t, fixture)
	host, err := NewHostJS()
	if err != nil {
		t.Fatal(err)
	}
	input, err := host.OpenInput(context.Background(), InputOptions{DeviceID: "mic-1"})
	if err != nil {
		t.Fatal(err)
	}
	if fake.addCount != 1 {
		t.Fatalf("devicechange listeners = %d", fake.addCount)
	}
	if err := host.Close(); err != nil {
		t.Fatal(err)
	}
	waitForInput(t, "input closure on host close", func() bool {
		return input.State() == InputStateClosed && fake.trackStops == 1 && fake.removeCount == 1
	})
	if err := host.Close(); err != nil || fake.removeCount != 1 {
		t.Fatal("host close released the device listener twice")
	}

	// A grant pending at close resolves late and is stopped, never opened.
	fixture2 := newBrowserAudioFixture(t)
	fake2 := installInputFake(t, fixture2)
	host2, err := NewHostJS()
	if err != nil {
		t.Fatal(err)
	}
	pendingPromise, resolve := pendingInputPromise()
	fake2.pendingPromise = pendingPromise
	fake2.pending = true
	done := make(chan error, 1)
	go func() {
		_, err := host2.OpenInput(context.Background(), InputOptions{})
		done <- err
	}()
	<-fake2.gumCalled
	if err := host2.Close(); err != nil {
		t.Fatal(err)
	}
	if err := <-done; !errors.Is(err, ErrClosed) {
		t.Fatalf("pending open at host close: %v", err)
	}
	resolve.Invoke(fake2.lateStream())
	waitForInput(t, "late grant stop after host close", func() bool { return fake2.trackStops == 1 })
}

func TestInputDeviceChangeMarksMissingAndNotifiesHost(t *testing.T) {
	fixture := newBrowserAudioFixture(t)
	fake := installInputFake(t, fixture)
	host, err := NewHostJS()
	if err != nil {
		t.Fatal(err)
	}
	changes := 0
	host.OnInputDevicesChanged(func() { changes++ })
	input, err := host.OpenInput(context.Background(), InputOptions{DeviceID: "mic-1"})
	if err != nil {
		t.Fatal(err)
	}
	var states []InputState
	input.OnState(func(state InputState) { states = append(states, state) })
	states = states[:0]
	fake.includeMic1 = false
	if fake.deviceChangeFn.Type() != js.TypeFunction {
		t.Fatal("devicechange listener was not registered")
	}
	fake.deviceChangeFn.Invoke()
	if changes != 1 {
		t.Fatalf("host devicechange notifications = %d", changes)
	}
	waitForInput(t, "missing state", func() bool { return input.State() == InputStateMissing })
	found := false
	for _, state := range states {
		found = found || state == InputStateMissing
	}
	if !found {
		t.Fatalf("OnState did not report missing: %v", states)
	}
	_ = input.Close()
	_ = host.Close()
	waitForInput(t, "device listener removal", func() bool { return fake.removeCount == 1 })
}
