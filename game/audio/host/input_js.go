//go:build js && wasm

package audiohost

import (
	"context"
	"errors"
	"sync"
	"syscall/js"

	"m31labs.dev/gosx/client/jsutil"
)

// InputJS is one opened browser audio input. Opening it acquires the device
// but does not monitor it: nothing reaches the graph until Connect is called.
// Close stops the track and releases every callback exactly once.
type InputJS struct {
	host    *HostJS
	stream  js.Value
	track   js.Value
	source  js.Value
	ended   js.Func
	hasEnd  bool
	onState func(InputState)

	settings          InputSettings
	requestedDeviceID string
	state             InputState
	connected         bool
	worklet           *WorkletNodeJS
	closed            bool
	stopped           bool

	// Capture port state; see capture_js.go.
	onChunk            func(Chunk)
	capMu              sync.Mutex
	capPort            js.Value
	capMessage         js.Func
	capMessageError    js.Func
	capHasMessage      bool
	capHasMessageError bool
	capAttached        bool
	capAttachID        uint64
	capMsgSeq          uint64
	capNode            *WorkletNodeJS
	capStandalone      *WorkletNodeJS
	capStandaloneURL   string
	capSession         *CaptureSession
	capActive          bool
	capDraining        bool
	capBeginCh         chan error
	capStopDone        chan struct{}
	capStopEnd         End
	capStopErr         error
	capLastEnd         *End
	capLastEndErr      error
	capEndReason       CaptureEndReason
	capLastSeq         uint64
	capRing            [][]byte
	capRingNext        int
	capHeader          [CaptureHeaderSize]byte
	capBroken          error
	capCallbackErr     error
}

func inputSecureContext() bool {
	value := js.Global().Get("isSecureContext")
	return value.Type() == js.TypeBoolean && value.Bool()
}

func inputMediaDevices() (js.Value, bool) {
	navigator := js.Global().Get("navigator")
	if !navigator.Truthy() {
		return js.Undefined(), false
	}
	devices := navigator.Get("mediaDevices")
	if !devices.Truthy() || devices.Type() != js.TypeObject {
		return js.Undefined(), false
	}
	return devices, true
}

func (h *HostJS) ensureInputMaps() {
	if h.inputs == nil {
		h.inputs = make(map[*InputJS]struct{})
	}
}

func jsInputString(value js.Value, name string) string {
	field := value.Get(name)
	if field.Type() == js.TypeString {
		return field.String()
	}
	return ""
}

func jsInputBool(value js.Value, name string) *bool {
	field := value.Get(name)
	if field.Type() != js.TypeBoolean {
		return nil
	}
	result := new(bool)
	*result = field.Bool()
	return result
}

// inputSettlement is one settled browser promise.
type inputSettlement struct {
	value    js.Value
	rejected bool
}

// awaitInput waits for promise until it settles or ctx (or the host
// lifetime) is cancelled. The settlement handlers are always released: if
// the wait is abandoned, a goroutine keeps them until the browser settles
// the promise, then calls onLate with a late success so the caller can
// release whatever the browser granted after abandonment.
func (h *HostJS) awaitInput(ctx context.Context, promise js.Value, onLate func(js.Value)) (inputSettlement, error) {
	merged, cancel := context.WithCancel(ctx)
	defer cancel()
	stop := context.AfterFunc(h.lifetime, cancel)
	defer stop()

	settled := make(chan inputSettlement, 1)
	result := make(chan inputSettlement, 1)
	var mu sync.Mutex
	abandoned := false

	makeHandler := func(rejected bool) js.Func {
		return js.FuncOf(func(_ js.Value, args []js.Value) any {
			value := js.Undefined()
			if len(args) > 0 {
				value = args[0]
			}
			select {
			case settled <- inputSettlement{value: value, rejected: rejected}:
			default:
			}
			return nil
		})
	}
	onFulfilled, onRejected := makeHandler(false), makeHandler(true)
	go func() {
		defer onFulfilled.Release()
		defer onRejected.Release()
		settlement := <-settled
		mu.Lock()
		late := abandoned
		if !late {
			result <- settlement
		}
		mu.Unlock()
		if late && !settlement.rejected && onLate != nil {
			onLate(settlement.value)
		}
	}()

	js.Global().Get("Promise").Call("resolve", promise).Call("then", onFulfilled, onRejected)

	select {
	case settlement := <-result:
		return settlement, nil
	case <-merged.Done():
		mu.Lock()
		abandoned = true
		mu.Unlock()
		// The watcher may have delivered just before abandonment; that
		// settlement is ours to release, not the watcher's.
		select {
		case settlement := <-result:
			if !settlement.rejected && onLate != nil {
				onLate(settlement.value)
			}
		default:
		}
		if err := ctx.Err(); err != nil {
			return inputSettlement{}, err
		}
		return inputSettlement{}, ErrClosed
	}
}

func mapInputPromiseError(settlement inputSettlement) (*InputError, InputState) {
	name, message, constraint := "", "", ""
	func() {
		defer func() { _ = recover() }()
		reason := settlement.value
		if reason.Type() == js.TypeObject {
			name = jsInputString(reason, "name")
			message = jsInputString(reason, "message")
			constraint = jsInputString(reason, "constraint")
		}
	}()
	if message == "" {
		message = jsutil.Describe(settlement.value)
	}
	if message == "" {
		message = name
	}
	cause := errors.New(message)
	switch name {
	case "NotAllowedError", "SecurityError":
		return inputError(InputErrorDenied, constraint, cause), InputStateDenied
	case "NotFoundError":
		return inputError(InputErrorNotFound, constraint, cause), InputStateMissing
	case "NotReadableError":
		return inputError(InputErrorNotReadable, constraint, cause), InputStateBusy
	case "OverconstrainedError":
		return inputError(InputErrorOverconstrained, constraint, cause), InputStateFailed
	case "AbortError":
		return inputError(InputErrorAborted, constraint, cause), InputStateFailed
	default:
		return inputError(InputErrorFailed, constraint, cause), InputStateFailed
	}
}

// EnumerateInputs lists the audio inputs the browser knows. It never prompts
// for permission, so labels and group IDs stay empty until an input has been
// opened; call it again after a grant to read them. Anonymous devices are
// retained. Call it from a goroutine.
func (h *HostJS) EnumerateInputs(ctx context.Context) (devices []InputDevice, err error) {
	defer recoverAudio("enumerate inputs", &err)
	if h.closed {
		return nil, ErrClosed
	}
	if ctx == nil {
		ctx = context.Background()
	}
	if err := ctx.Err(); err != nil {
		return nil, inputError(InputErrorAborted, "", err)
	}
	if !inputSecureContext() {
		return nil, inputError(InputErrorInsecureContext, "", errors.New("audio: input devices require a secure context"))
	}
	mediaDevices, ok := inputMediaDevices()
	if !ok || mediaDevices.Get("enumerateDevices").Type() != js.TypeFunction {
		return nil, inputError(InputErrorUnsupported, "", ErrUnsupported)
	}
	settlement, err := h.awaitInput(ctx, mediaDevices.Call("enumerateDevices"), nil)
	if err != nil {
		if h.closed {
			return nil, ErrClosed
		}
		return nil, inputError(InputErrorAborted, "", err)
	}
	if h.closed {
		return nil, ErrClosed
	}
	if err := ctx.Err(); err != nil {
		return nil, inputError(InputErrorAborted, "", err)
	}
	if settlement.rejected {
		inputErr, _ := mapInputPromiseError(settlement)
		return nil, inputErr
	}
	list := settlement.value
	if list.Type() != js.TypeObject {
		return nil, inputError(InputErrorFailed, "", errors.New("audio: enumerateDevices did not return a device list"))
	}
	length := list.Get("length")
	if length.Type() != js.TypeNumber {
		return nil, inputError(InputErrorFailed, "", errors.New("audio: enumerateDevices did not return a device list"))
	}
	for i := 0; i < length.Int(); i++ {
		device := list.Index(i)
		if device.Type() != js.TypeObject || jsInputString(device, "kind") != "audioinput" {
			continue
		}
		devices = append(devices, InputDevice{
			DeviceID: jsInputString(device, "deviceId"),
			Label:    jsInputString(device, "label"),
			GroupID:  jsInputString(device, "groupId"),
		})
	}
	return devices, nil
}

// OnInputDevicesChanged registers fn to run on every browser devicechange
// event, including when no input is open. One listener serves the host and
// is released exactly once when the host closes.
func (h *HostJS) OnInputDevicesChanged(fn func()) {
	defer func() { _ = recover() }()
	if fn == nil || h.closed {
		return
	}
	h.ensureInputMaps()
	h.inputHandlers = append(h.inputHandlers, fn)
	h.ensureDeviceListener()
}

func (h *HostJS) ensureDeviceListener() {
	if h.deviceListenerRegistered || h.closed {
		return
	}
	mediaDevices, ok := inputMediaDevices()
	if !ok || mediaDevices.Get("addEventListener").Type() != js.TypeFunction {
		return
	}
	listener := js.FuncOf(func(_ js.Value, _ []js.Value) any {
		h.notifyInputDevicesChanged()
		return nil
	})
	registered := func() (done bool) {
		defer func() {
			if recover() != nil {
				done = false
			}
		}()
		mediaDevices.Call("addEventListener", "devicechange", listener)
		return true
	}()
	if !registered {
		listener.Release()
		return
	}
	h.deviceChange = listener
	h.hasDeviceChange = true
	h.deviceListenerRegistered = true
}

func (h *HostJS) releaseDeviceListener() {
	if !h.deviceListenerRegistered {
		return
	}
	h.deviceListenerRegistered = false
	if mediaDevices, ok := inputMediaDevices(); ok && h.hasDeviceChange {
		func() {
			defer func() { _ = recover() }()
			if mediaDevices.Get("removeEventListener").Type() == js.TypeFunction {
				mediaDevices.Call("removeEventListener", "devicechange", h.deviceChange)
			}
		}()
	}
	if h.hasDeviceChange {
		h.deviceChange.Release()
		h.hasDeviceChange = false
	}
	h.deviceChange = js.Func{}
}

func (h *HostJS) notifyInputDevicesChanged() {
	if h.closed {
		return
	}
	handlers := append([]func(){}, h.inputHandlers...)
	for _, handler := range handlers {
		handler()
	}
	go h.checkInputDevices()
}

func (h *HostJS) checkInputDevices() {
	devices, err := h.EnumerateInputs(context.Background())
	if err != nil {
		return
	}
	present := make(map[string]struct{}, len(devices))
	for _, device := range devices {
		if device.DeviceID != "" {
			present[device.DeviceID] = struct{}{}
		}
	}
	inputs := make([]*InputJS, 0, len(h.inputs))
	for input := range h.inputs {
		inputs = append(inputs, input)
	}
	for _, input := range inputs {
		deviceID := input.requestedDeviceID
		if deviceID == "" {
			deviceID = input.settings.DeviceID
		}
		if deviceID == "" || input.closed {
			continue
		}
		if _, ok := present[deviceID]; ok {
			if input.state == InputStateMissing {
				input.setState(InputStateArmed)
			}
		} else {
			input.setState(InputStateMissing)
		}
	}
}

func inputStreamTracks(stream js.Value) (tracks []js.Value) {
	defer func() {
		if recover() != nil {
			tracks = nil
		}
	}()
	if !stream.Truthy() {
		return nil
	}
	if stream.Get("getAudioTracks").Type() == js.TypeFunction {
		list := stream.Call("getAudioTracks")
		if list.Get("length").Type() == js.TypeNumber {
			for i := 0; i < list.Get("length").Int(); i++ {
				tracks = append(tracks, list.Index(i))
			}
			return tracks
		}
	}
	if stream.Get("getTracks").Type() == js.TypeFunction {
		list := stream.Call("getTracks")
		if list.Get("length").Type() == js.TypeNumber {
			for i := 0; i < list.Get("length").Int(); i++ {
				track := list.Index(i)
				if kind := jsInputString(track, "kind"); kind == "" || kind == "audio" {
					tracks = append(tracks, track)
				}
			}
		}
	}
	return tracks
}

func stopInputTrack(track js.Value) {
	func() {
		defer func() { _ = recover() }()
		if track.Truthy() && track.Get("stop").Type() == js.TypeFunction {
			track.Call("stop")
		}
	}()
}

func stopInputStreamTracks(stream js.Value) {
	for _, track := range inputStreamTracks(stream) {
		stopInputTrack(track)
	}
}

func inputTrackSettings(track js.Value) (settings InputSettings) {
	defer func() { _ = recover() }()
	if !track.Truthy() || track.Get("getSettings").Type() != js.TypeFunction {
		return settings
	}
	reported := track.Call("getSettings")
	if !reported.Truthy() || reported.Type() != js.TypeObject {
		return settings
	}
	settings.DeviceID = jsInputString(reported, "deviceId")
	settings.GroupID = jsInputString(reported, "groupId")
	if value := reported.Get("channelCount"); value.Type() == js.TypeNumber {
		settings.ChannelCount = int(value.Float())
	}
	if value := reported.Get("sampleRate"); value.Type() == js.TypeNumber {
		settings.SampleRate = int(value.Float())
	}
	settings.EchoCancellation = jsInputBool(reported, "echoCancellation")
	settings.NoiseSuppression = jsInputBool(reported, "noiseSuppression")
	settings.AutoGainControl = jsInputBool(reported, "autoGainControl")
	return settings
}

func boolReportedOn(flag *bool) bool { return flag != nil && *flag }

// OpenInput acquires one audio input from the browser. The exact device (when
// DeviceID is set) and channel count are requested. Unless Processed is set,
// echo cancellation, noise suppression and automatic gain control are
// requested off and a track reporting any of them on is stopped and refused.
// Call it from a goroutine: it waits for the permission prompt. Cancelling
// ctx, or closing the host, abandons the wait; a grant that arrives later
// has its tracks stopped.
func (h *HostJS) OpenInput(ctx context.Context, options InputOptions) (input *InputJS, err error) {
	defer recoverAudio("open input", &err)
	if h.closed {
		return nil, ErrClosed
	}
	if ctx == nil {
		ctx = context.Background()
	}
	channels, processed, err := validateInputOptions(options)
	if err != nil {
		return nil, err
	}
	if err := ctx.Err(); err != nil {
		return nil, inputError(InputErrorAborted, "", err)
	}
	if !inputSecureContext() {
		return nil, inputError(InputErrorInsecureContext, "", errors.New("audio: input devices require a secure context"))
	}
	mediaDevices, ok := inputMediaDevices()
	if !ok || mediaDevices.Get("getUserMedia").Type() != js.TypeFunction {
		return nil, inputError(InputErrorUnsupported, "", ErrUnsupported)
	}

	emit := func(state InputState) {
		if options.OnState != nil {
			options.OnState(state)
		}
	}
	emit(InputStateRequesting)

	audio := map[string]any{
		"channelCount": map[string]any{"exact": channels},
	}
	if options.DeviceID != "" {
		audio["deviceId"] = map[string]any{"exact": options.DeviceID}
	}
	processing := processed
	for _, name := range []string{"echoCancellation", "noiseSuppression", "autoGainControl"} {
		audio[name] = processing
	}
	constraints := map[string]any{"audio": audio, "video": false}

	settlement, err := h.awaitInput(ctx, mediaDevices.Call("getUserMedia", constraints), stopInputStreamTracks)
	if err != nil {
		if h.closed {
			return nil, ErrClosed
		}
		emit(InputStateFailed)
		return nil, inputError(InputErrorAborted, "", err)
	}
	if settlement.rejected {
		inputErr, state := mapInputPromiseError(settlement)
		emit(state)
		return nil, inputErr
	}
	stream := settlement.value

	if h.closed {
		stopInputStreamTracks(stream)
		return nil, ErrClosed
	}
	if err := ctx.Err(); err != nil {
		stopInputStreamTracks(stream)
		emit(InputStateFailed)
		return nil, inputError(InputErrorAborted, "", err)
	}

	tracks := inputStreamTracks(stream)
	if len(tracks) == 0 {
		stopInputStreamTracks(stream)
		emit(InputStateFailed)
		return nil, inputError(InputErrorFailed, "", errors.New("audio: input stream has no audio track"))
	}
	track := tracks[0]
	settings := inputTrackSettings(track)
	if !processed && (boolReportedOn(settings.EchoCancellation) ||
		boolReportedOn(settings.NoiseSuppression) || boolReportedOn(settings.AutoGainControl)) {
		stopInputStreamTracks(stream)
		emit(InputStateFailed)
		return nil, inputError(InputErrorFailed, "", errors.New("audio: input reported browser processing for a raw request"))
	}

	source := h.ctx.Call("createMediaStreamSource", stream)
	h.ensureInputMaps()
	input = &InputJS{
		host:              h,
		stream:            stream,
		track:             track,
		source:            source,
		settings:          settings,
		requestedDeviceID: options.DeviceID,
		state:             InputStateArmed,
		onState:           options.OnState,
	}
	h.inputs[input] = struct{}{}
	input.attachTrackEnded()
	h.ensureDeviceListener()
	emit(InputStateArmed)
	return input, nil
}

func (inp *InputJS) attachTrackEnded() {
	inp.ended = js.FuncOf(func(_ js.Value, _ []js.Value) any {
		if !inp.closed {
			inp.setState(InputStateEnded)
		}
		return nil
	})
	inp.hasEnd = true
	inp.track.Set("onended", inp.ended)
}

func (inp *InputJS) clearTrackEnded() {
	func() {
		defer func() { _ = recover() }()
		if inp.track.Truthy() {
			inp.track.Set("onended", js.Null())
		}
	}()
	if inp.hasEnd {
		inp.ended.Release()
		inp.hasEnd = false
	}
}

func (inp *InputJS) setState(state InputState) {
	if inp.closed || inp.state == state {
		return
	}
	inp.state = state
	if inp.onState != nil {
		inp.onState(state)
	}
}

// Settings returns the settings the browser track reported, with unreported
// settings left zero or nil.
func (inp *InputJS) Settings() InputSettings {
	settings := inp.settings
	copyBool := func(flag *bool) *bool {
		if flag == nil {
			return nil
		}
		result := new(bool)
		*result = *flag
		return result
	}
	settings.EchoCancellation = copyBool(inp.settings.EchoCancellation)
	settings.NoiseSuppression = copyBool(inp.settings.NoiseSuppression)
	settings.AutoGainControl = copyBool(inp.settings.AutoGainControl)
	return settings
}

// State returns the input's current lifecycle state.
func (inp *InputJS) State() InputState { return inp.state }

// OnState replaces the state handler and immediately replays the current
// state to it. Passing nil clears the handler.
func (inp *InputJS) OnState(fn func(InputState)) {
	inp.onState = fn
	if fn != nil {
		fn(inp.state)
	}
}

// Connect wires the input's media stream source into dst. The input is not
// audible anywhere until Connect is called. Monitoring is the caller's
// choice: connect it only to a silent capture path unless monitoring the
// performer is intended.
func (inp *InputJS) Connect(dst Node) {
	if worklet, ok := dst.(*WorkletNodeJS); ok {
		// A worklet destination always goes through the checked path, so the
		// generic Node wiring cannot silently attach this source to a
		// zero-input, mismatched or cross-context processor.
		_ = inp.ConnectWorklet(worklet)
		return
	}
	if inp.closed || inp.host.closed || dst == nil {
		return
	}
	target := jsValueOf(dst)
	if !target.Truthy() {
		return
	}
	inp.source.Call("connect", target)
	inp.connected = true
}

// Disconnect unwires the input's media stream source from every destination.
func (inp *InputJS) Disconnect() {
	if inp.closed || !inp.connected {
		return
	}
	inp.connected = false
	if inp.worklet != nil {
		delete(inp.worklet.connectedInputs, inp)
		inp.worklet = nil
	}
	inp.source.Call("disconnect")
}

// Close disconnects the source, stops the track, and releases the track
// callback exactly once. It is idempotent.
func (inp *InputJS) Close() (err error) {
	defer recoverAudio("close input", &err)
	return inp.close()
}

func (inp *InputJS) close() error {
	if inp.closed {
		return nil
	}
	inp.closed = true
	handler := inp.onState
	inp.onState = nil
	inp.state = InputStateClosed
	if handler != nil {
		handler(InputStateClosed)
	}
	inp.clearTrackEnded()
	inp.releaseCapture()
	if inp.worklet != nil {
		delete(inp.worklet.connectedInputs, inp)
		inp.worklet = nil
	}
	if inp.connected {
		inp.connected = false
		inp.source.Call("disconnect")
	}
	if !inp.stopped {
		inp.stopped = true
		stopInputTrack(inp.track)
	}
	delete(inp.host.inputs, inp)
	return nil
}

var _ Node = (*InputJS)(nil)
