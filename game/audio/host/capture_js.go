//go:build js && wasm

package audiohost

import (
	"context"
	"errors"
	"fmt"
	"syscall/js"
	"time"

	"m31labs.dev/gosx/client/jsutil"
	"m31labs.dev/gosx/game/audio/worklet"
)

// Capture delivery over a dedicated MessageChannel.
//
// The input is attached to its processor (the rendering worklet node it is
// connected to, or a silent capture-only node from ConnectStandalone) once,
// by posting {t:"input.attach",v:1,id,channels,port} on the node's main
// port. The transferred port then carries {t,id,seq,...} envelopes: page to
// processor "begin" (with maxFrames; zero is unlimited), "stop", "return"
// (one per chunk, transferring the chunk buffer back) and "detach";
// processor to page "armed", "started", "chunk" (a 72-byte header buffer and
// a PCM buffer), "end", "error" and "detach". The attachment id distinguishes
// a stale port from the live one; per session the chunk sequence is the one
// CaptureSession.Observe validates.
//
// Chunk PCM is copied once into a fixed Go ring and borrowed by the OnChunk
// callback only until it returns; a consumer that retains data must copy it
// synchronously. The transferred buffer is handed back to the processor from
// a defer, so a callback panic cannot strand a slot. No handler here ever
// waits: Begin and Stop park on channels in the caller's goroutine while the
// message callbacks only record state and resolve those channels.
const (
	// InputStateRecording means a capture session is running.
	InputStateRecording InputState = "recording"
	// InputStateDraining means Stop was sent and the final end is awaited.
	InputStateDraining InputState = "draining"
)

// captureBeginTimeout bounds Begin's wait for the processor's started reply,
// so Begin can never hang on a processor that died silently.
const captureBeginTimeout = 5 * time.Second

// captureRingSize is the number of borrowed PCM slots cycled through chunk
// delivery. It is fixed: delivery never allocates per chunk.
const captureRingSize = 4

// CaptureEndReason says how the last capture session ended. It is exposed
// through InputJS.CaptureEndReason, including for sessions the processor
// ended on its own (a frame limit).
type CaptureEndReason string

// Capture end reasons.
const (
	CaptureEndReasonStop    CaptureEndReason = "stop"
	CaptureEndReasonLimit   CaptureEndReason = "limit"
	CaptureEndReasonError   CaptureEndReason = "error"
	CaptureEndReasonDetach  CaptureEndReason = "detach"
	CaptureEndReasonTimeout CaptureEndReason = "timeout"
)

var errCaptureDetached = errors.New("audio: capture: processor detached the capture port")

// OnChunk registers fn to receive each captured chunk in session order. It
// runs on the capture port's message callback, with the chunk's PCM borrowed
// from a fixed ring: the bytes are valid only until fn returns, so copy them
// synchronously to retain them. fn must not block. A panic in fn is recovered
// (the chunk's buffer is still returned to the processor) and later chunks
// keep flowing. Passing nil drops later chunks while still validating and
// returning their buffers.
func (inp *InputJS) OnChunk(fn func(Chunk)) {
	inp.capMu.Lock()
	inp.onChunk = fn
	inp.capMu.Unlock()
}

// CaptureEndReason returns how the most recent capture session ended, or the
// zero value when none has ended yet.
func (inp *InputJS) CaptureEndReason() CaptureEndReason {
	inp.capMu.Lock()
	defer inp.capMu.Unlock()
	return inp.capEndReason
}

// Begin starts an unlimited capture session. It sends the begin envelope on
// the capture port and waits, bounded by captureBeginTimeout, for the
// processor's started reply. Call it from a goroutine.
func (inp *InputJS) Begin(start Start) error {
	return inp.BeginLimited(start, 0)
}

// BeginLimited is Begin with a frame cap: maxRawFrames (zero for unlimited,
// otherwise a safe integer) goes in the begin envelope, and a processor that
// reaches it ends the session itself with reason "limit". The automatic end
// is left intact for a following Stop to return. Call it from a goroutine.
func (inp *InputJS) BeginLimited(start Start, maxRawFrames uint64) (err error) {
	defer recoverAudio("begin capture", &err)
	if inp == nil || inp.closed || inp.host == nil || inp.host.closed {
		return ErrClosed
	}
	if inp.state == InputStateEnded {
		return errors.New("audio: capture: input track has ended")
	}
	if maxRawFrames > CaptureMaxSafeInteger {
		return fmt.Errorf("audio: capture: frame limit %d exceeds the safe integer range", maxRawFrames)
	}
	session, err := NewCaptureSession(start)
	if err != nil {
		return err
	}
	if maxRawFrames > 0 && start.LeadFrames > 0 && maxRawFrames < uint64(start.LeadFrames) {
		return fmt.Errorf("audio: capture: frame limit %d is below lead frames %d", maxRawFrames, start.LeadFrames)
	}

	inp.capMu.Lock()
	if inp.capActive {
		inp.capMu.Unlock()
		return errors.New("audio: capture: a capture session is already in progress")
	}
	node := inp.capStandalone
	if node == nil {
		node = inp.worklet
	}
	if node == nil {
		inp.capMu.Unlock()
		return errors.New("audio: capture: input is not connected to a worklet node; connect it or call ConnectStandalone")
	}
	if node.closed || node.host == nil || node.host.closed {
		inp.capMu.Unlock()
		return ErrClosed
	}
	inp.capSession = session
	inp.capActive = true
	inp.capDraining = false
	inp.capLastSeq = 0
	inp.capBroken = nil
	inp.capLastEnd = nil
	inp.capLastEndErr = nil
	inp.capEndReason = ""
	inp.capStopDone = nil
	inp.capStopEnd = End{}
	inp.capStopErr = nil
	began := make(chan error, 1)
	inp.capBeginCh = began
	inp.capMu.Unlock()

	abandon := func(cause error) error {
		inp.capMu.Lock()
		if inp.capBeginCh == began {
			inp.capBeginCh = nil
		}
		if inp.capSession == session {
			inp.capSession = nil
			inp.capActive = false
			inp.capDraining = false
		}
		inp.capMu.Unlock()
		return cause
	}

	if err := inp.ensureCaptureAttached(node); err != nil {
		return abandon(err)
	}

	inp.capMu.Lock()
	attachID := inp.capAttachID
	inp.capMsgSeq++
	seq := inp.capMsgSeq
	port := inp.capPort
	inp.capMu.Unlock()
	if !port.Truthy() {
		return abandon(errors.New("audio: capture: capture port is not attached"))
	}

	clicks := make([]any, len(start.Clicks))
	for i, click := range start.Clicks {
		clicks[i] = map[string]any{
			"frame":       click.Frame,
			"amplitude":   float64(click.Amplitude),
			"pulseFrames": click.PulseFrames,
		}
	}
	var commands js.Value
	if len(start.Commands) > 0 {
		commands = jsutil.NewUint8ArrayFromBytes(start.Commands)
	} else {
		commands = js.Global().Get("Uint8Array").New(0)
	}
	message := map[string]any{
		"t": "begin", "v": 1, "id": attachID, "seq": seq,
		"maxFrames":  maxRawFrames,
		"leadFrames": start.LeadFrames, "freeRun": start.FreeRun,
		"clicks": clicks, "commands": commands,
	}
	if err := postCaptureMessage(port, message); err != nil {
		return abandon(err)
	}

	timer := time.NewTimer(captureBeginTimeout)
	defer timer.Stop()
	select {
	case startedErr := <-began:
		if startedErr != nil {
			return abandon(startedErr)
		}
		inp.setState(InputStateRecording)
		return nil
	case <-timer.C:
		return abandon(errors.New("audio: capture: processor did not start capture"))
	case <-inp.host.lifetime.Done():
		return abandon(ErrClosed)
	}
}

// Stop ends the running session: it sends stop, then waits for the
// processor's end. Chunks the processor sends before that end (including a
// final partial chunk) are delivered to OnChunk, in order, before Stop
// resolves. If the session already ended on its own (for example at a
// BeginLimited limit), Stop returns that intact end without sending another
// stop. A cancelled ctx resolves Stop with an incomplete end naming the last
// delivered chunk; Stop never hangs waiting for an ended track or a silent
// processor. Call it from a goroutine.
func (inp *InputJS) Stop(ctx context.Context) (end End, err error) {
	defer recoverAudio("stop capture", &err)
	if inp == nil || inp.closed || inp.host == nil || inp.host.closed {
		return End{}, ErrClosed
	}
	if ctx == nil {
		ctx = context.Background()
	}

	inp.capMu.Lock()
	if inp.capLastEnd != nil && !inp.capActive {
		stored := *inp.capLastEnd
		storedErr := inp.capLastEndErr
		inp.capLastEnd = nil
		inp.capLastEndErr = nil
		inp.capMu.Unlock()
		return stored, storedErr
	}
	if !inp.capActive {
		inp.capMu.Unlock()
		return End{}, errors.New("audio: capture: no capture session is in progress")
	}
	done := inp.capStopDone
	sendStop := false
	if done == nil {
		done = make(chan struct{})
		inp.capStopDone = done
		inp.capDraining = true
		sendStop = true
	}
	port := inp.capPort
	attachID := inp.capAttachID
	inp.capMsgSeq++
	seq := inp.capMsgSeq
	inp.capMu.Unlock()

	if sendStop {
		if !port.Truthy() {
			return End{}, errors.New("audio: capture: capture port is not attached")
		}
		if err := postCaptureMessage(port, map[string]any{"t": "stop", "id": attachID, "seq": seq}); err != nil {
			inp.capMu.Lock()
			if inp.capStopDone == done {
				inp.capStopDone = nil
			}
			inp.capSession = nil
			inp.capActive = false
			inp.capDraining = false
			last := inp.capLastSeq
			inp.capEndReason = CaptureEndReasonError
			inp.capMu.Unlock()
			inp.setState(InputStateArmed)
			return End{Seq: last, Incomplete: true}, err
		}
		inp.setState(InputStateDraining)
	}

	select {
	case <-done:
		inp.capMu.Lock()
		result, resultErr := inp.capStopEnd, inp.capStopErr
		inp.capMu.Unlock()
		return result, resultErr
	case <-ctx.Done():
		return inp.abandonStop(done, ctx.Err())
	case <-inp.host.lifetime.Done():
		return inp.abandonStop(done, ErrClosed)
	}
}

// abandonStop resolves a Stop whose wait was given up on (ctx or host gone):
// the session is sealed incomplete at the last delivered chunk, late chunks
// are dropped (their buffers still returned), and the input is re-armed.
func (inp *InputJS) abandonStop(done chan struct{}, cause error) (End, error) {
	inp.capMu.Lock()
	if inp.capStopDone == done {
		// Still pending: seal the session here.
		inp.capStopDone = nil
		inp.capDraining = false
		inp.capActive = false
		inp.capSession = nil
		inp.capEndReason = CaptureEndReasonTimeout
		last := inp.capLastSeq
		inp.capMu.Unlock()
		inp.setState(InputStateArmed)
		return End{Seq: last, Incomplete: true}, cause
	}
	inp.capMu.Unlock()
	// The end arrived concurrently; take its stored result.
	<-done
	inp.capMu.Lock()
	result, resultErr := inp.capStopEnd, inp.capStopErr
	inp.capMu.Unlock()
	return result, resultErr
}

// ConnectStandalone attaches this input to a capture-only processor
// node loaded from processorURL, instead of a rendering worklet node: the
// node has one input connected to it, its output is connected to the host
// destination (it carries only validated count-in clicks, never input),
// and capture attaches to it on first use. It is an error to call it while the input is
// connected to a worklet node, or twice with different URLs; repeating it
// with the same URL is a no-op. Closing the input closes the standalone
// node. Call it from a goroutine (it loads the module).
func (inp *InputJS) ConnectStandalone(processorURL string) (err error) {
	defer recoverAudio("connect standalone capture", &err)
	if inp == nil || inp.closed || inp.host == nil || inp.host.closed {
		return ErrClosed
	}
	if processorURL == "" {
		return errors.New("audio: capture: standalone processor URL is empty")
	}
	inp.capMu.Lock()
	if inp.capStandalone != nil {
		same := inp.capStandaloneURL == processorURL
		inp.capMu.Unlock()
		if same {
			return nil
		}
		return errors.New("audio: capture: input already has a standalone capture processor")
	}
	if inp.worklet != nil {
		inp.capMu.Unlock()
		return errors.New("audio: capture: input is already connected to a worklet node")
	}
	inp.capMu.Unlock()

	if err := inp.host.AddWorkletModule(processorURL); err != nil {
		return err
	}
	channels := inp.deliveredChannels()
	if channels == 0 {
		channels = inp.settings.ChannelCount
	}
	if channels == 0 {
		channels = 1
	}
	node, err := inp.host.NewWorklet(worklet.ProcessorName, WorkletOptions{
		NumberOfInputs:        1,
		NumberOfOutputs:       1,
		ChannelCount:          channels,
		ChannelCountMode:      "explicit",
		ChannelInterpretation: "discrete",
		OutputChannelCount:    []int{channels},
	})
	if err != nil {
		return err
	}
	if err := inp.ConnectWorklet(node); err != nil {
		_ = node.Close()
		return err
	}
	node.Connect(inp.host.Destination())
	inp.capMu.Lock()
	inp.capStandalone = node
	inp.capStandaloneURL = processorURL
	inp.capMu.Unlock()
	if err := inp.ensureCaptureAttached(node); err != nil {
		inp.capMu.Lock()
		inp.capStandalone = nil
		inp.capStandaloneURL = ""
		inp.capMu.Unlock()
		_ = node.Close()
		return err
	}
	return nil
}

func postCaptureMessage(port js.Value, message map[string]any) (err error) {
	defer func() {
		if recovered := recover(); recovered != nil {
			err = fmt.Errorf("audio: capture: post message: %v", recovered)
		}
	}()
	port.Call("postMessage", message)
	return nil
}

// ensureCaptureAttached sends the one input.attach for node on its main port
// (re-attaching when the node changed), creating the dedicated channel and
// its handlers first so no early reply is missed.
func (inp *InputJS) ensureCaptureAttached(node *WorkletNodeJS) error {
	inp.capMu.Lock()
	if inp.capAttached && inp.capNode == node {
		inp.capMu.Unlock()
		return nil
	}
	oldPort, oldMessage, oldError := inp.capPort, inp.capMessage, inp.capMessageError
	oldHasMessage, oldHasError := inp.capHasMessage, inp.capHasMessageError
	oldID := inp.capAttachID
	inp.capPort = js.Undefined()
	inp.capMessage, inp.capMessageError = js.Func{}, js.Func{}
	inp.capHasMessage, inp.capHasMessageError = false, false
	inp.capAttached = false
	inp.capNode = nil
	inp.capMu.Unlock()
	if oldPort.Truthy() {
		inp.teardownCapturePort(oldPort, oldMessage, oldError, oldHasMessage, oldHasError, oldID)
	}

	constructor := js.Global().Get("MessageChannel")
	if constructor.Type() != js.TypeFunction {
		return ErrUnsupported
	}
	var channel js.Value
	func() {
		defer func() { _ = recover() }()
		channel = constructor.New()
	}()
	if !channel.Truthy() {
		return errors.New("audio: capture: MessageChannel is unavailable")
	}
	port1, port2 := channel.Get("port1"), channel.Get("port2")
	if !port1.Truthy() || !port2.Truthy() {
		return errors.New("audio: capture: MessageChannel did not return both ports")
	}

	messageFn := js.FuncOf(func(_ js.Value, args []js.Value) any {
		inp.handleCaptureMessage(args)
		return nil
	})
	errorFn := js.FuncOf(func(_ js.Value, _ []js.Value) any {
		inp.handleCaptureErrorMessage("audio: capture: port message could not be deserialized")
		return nil
	})
	registered := func() (done bool) {
		defer func() {
			if recover() != nil {
				done = false
			}
		}()
		port1.Set("onmessage", messageFn)
		port1.Set("onmessageerror", errorFn)
		if port1.Get("start").Type() == js.TypeFunction {
			port1.Call("start")
		}
		return true
	}()
	if !registered {
		messageFn.Release()
		errorFn.Release()
		return errors.New("audio: capture: could not register capture port handlers")
	}

	channels := inp.deliveredChannels()
	if channels == 0 {
		channels = node.inputChannels
	}
	if channels == 0 {
		return errors.New("audio: capture: browser did not report the input channel count")
	}

	inp.capMu.Lock()
	inp.capAttachID++
	attachID := inp.capAttachID
	inp.capPort = port1
	inp.capMessage, inp.capMessageError = messageFn, errorFn
	inp.capHasMessage, inp.capHasMessageError = true, true
	inp.capAttached = true
	inp.capNode = node
	inp.capMu.Unlock()

	attach := map[string]any{
		"t": "input.attach", "v": 1, "id": attachID,
		"channels": channels, "port": port2,
	}
	if err := node.PostMessage(attach, port2); err != nil {
		inp.capMu.Lock()
		if inp.capAttachID == attachID {
			inp.capAttached = false
			inp.capNode = nil
			inp.capPort = js.Undefined()
		}
		inp.capMu.Unlock()
		inp.teardownCapturePort(port1, messageFn, errorFn, true, true, attachID)
		return err
	}
	return nil
}

// teardownCapturePort tells the processor (on its last known id) that the
// page end is going away, then unregisters and releases the port handlers.
func (inp *InputJS) teardownCapturePort(port js.Value, messageFn, errorFn js.Func, hasMessage, hasError bool, attachID uint64) {
	func() {
		defer func() { _ = recover() }()
		if port.Truthy() {
			inp.capMu.Lock()
			inp.capMsgSeq++
			seq := inp.capMsgSeq
			inp.capMu.Unlock()
			_ = postCaptureMessage(port, map[string]any{"t": "detach", "id": attachID, "seq": seq})
			port.Set("onmessage", js.Null())
			port.Set("onmessageerror", js.Null())
			if port.Get("close").Type() == js.TypeFunction {
				port.Call("close")
			}
		}
	}()
	if hasMessage {
		messageFn.Release()
	}
	if hasError {
		errorFn.Release()
	}
}

// releaseCapture runs from InputJS.Close: it detaches the capture port,
// resolves any pending Begin or Stop, and closes a standalone node.
func (inp *InputJS) releaseCapture() {
	inp.capMu.Lock()
	port, messageFn, errorFn := inp.capPort, inp.capMessage, inp.capMessageError
	hasMessage, hasError := inp.capHasMessage, inp.capHasMessageError
	attachID := inp.capAttachID
	inp.capPort = js.Undefined()
	inp.capMessage, inp.capMessageError = js.Func{}, js.Func{}
	inp.capHasMessage, inp.capHasMessageError = false, false
	inp.capAttached = false
	inp.capNode = nil
	inp.capSession = nil
	inp.capActive = false
	inp.capDraining = false
	began := inp.capBeginCh
	inp.capBeginCh = nil
	done := inp.capStopDone
	inp.capStopDone = nil
	if done != nil {
		inp.capStopEnd = End{Seq: inp.capLastSeq, Incomplete: true}
		inp.capStopErr = ErrClosed
	}
	standalone := inp.capStandalone
	inp.capStandalone = nil
	inp.capStandaloneURL = ""
	inp.capMu.Unlock()

	if began != nil {
		select {
		case began <- ErrClosed:
		default:
		}
	}
	if done != nil {
		close(done)
	}
	if port.Truthy() {
		inp.teardownCapturePort(port, messageFn, errorFn, hasMessage, hasError, attachID)
	}
	if standalone != nil {
		_ = standalone.Close()
	}
}

func captureDataUint(data js.Value, name string) (uint64, bool) {
	value := data.Get(name)
	if value.Type() != js.TypeNumber {
		return 0, false
	}
	f := value.Float()
	if f < 0 || f > float64(CaptureMaxSafeInteger) {
		return 0, false
	}
	return uint64(f), true
}

func (inp *InputJS) handleCaptureMessage(args []js.Value) {
	defer func() { _ = recover() }()
	if len(args) == 0 {
		return
	}
	data := args[0].Get("data")
	if !data.Truthy() {
		return
	}
	kind := jsInputString(data, "t")
	attachID, ok := captureDataUint(data, "id")
	if !ok {
		return
	}
	seq, _ := captureDataUint(data, "seq")

	inp.capMu.Lock()
	live := inp.capAttached && attachID == inp.capAttachID && !inp.closed
	inp.capMu.Unlock()
	if !live {
		return
	}

	switch kind {
	case "armed":
		if inp.state != InputStateRecording && inp.state != InputStateDraining {
			inp.setState(InputStateArmed)
		}
	case "started":
		inp.capMu.Lock()
		began := inp.capBeginCh
		if began != nil {
			inp.capBeginCh = nil
		}
		inp.capMu.Unlock()
		if began != nil {
			select {
			case began <- nil:
			default:
			}
		}
	case "chunk":
		inp.deliverCaptureChunk(data, seq)
	case "end":
		inp.handleCaptureEnd(data)
	case "error":
		message := jsInputString(data, "message")
		if message == "" {
			message = "processor reported a capture error"
		}
		inp.handleCaptureErrorMessage(message)
	case "detach":
		inp.handleCaptureDetach()
	}
}

// sealCaptureLocked ends the live session (if any) under capMu: it stores the
// end for a pending Stop, or as the intact automatic end a later Stop
// returns, resolves the begin and stop waiters' channels' state, and clears
// the session. It returns the channels to resolve after unlocking.
func (inp *InputJS) sealCaptureLocked(end End, cause error, reason CaptureEndReason) (began chan error, done chan struct{}) {
	began = inp.capBeginCh
	inp.capBeginCh = nil
	done = inp.capStopDone
	if done != nil {
		inp.capStopDone = nil
		inp.capStopEnd = end
		inp.capStopErr = cause
	} else if inp.capActive || inp.capSession != nil {
		stored := end
		inp.capLastEnd = &stored
		inp.capLastEndErr = cause
	}
	inp.capSession = nil
	inp.capActive = false
	inp.capDraining = false
	inp.capEndReason = reason
	return began, done
}

func resolveBegin(began chan error, err error) {
	if began == nil {
		return
	}
	select {
	case began <- err:
	default:
	}
}

func (inp *InputJS) handleCaptureEnd(data js.Value) {
	seq, ok := captureDataUint(data, "seq")
	inp.capMu.Lock()
	if !ok {
		seq = inp.capLastSeq
	}
	var trailing uint64
	if value := data.Get("trailingGap"); value.Type() == js.TypeNumber && value.Float() >= 0 {
		trailing = uint64(value.Float())
	}
	if inp.capSession == nil && inp.capStopDone == nil && !inp.capActive {
		// A late end for a session Stop already gave up on.
		inp.capMu.Unlock()
		return
	}
	incomplete := data.Get("incomplete").Type() == js.TypeBoolean && data.Get("incomplete").Bool()
	end := End{Seq: seq, TrailingGap: trailing, Incomplete: incomplete}
	var cause error
	if session := inp.capSession; session != nil {
		if finishErr := session.Finish(end); finishErr != nil {
			cause = finishErr
			end.Seq = inp.capLastSeq
			end.Incomplete = true
		}
	}
	reason := CaptureEndReasonStop
	switch jsInputString(data, "reason") {
	case "limit":
		reason = CaptureEndReasonLimit
	case "error":
		reason = CaptureEndReasonError
	case "detach":
		reason = CaptureEndReasonDetach
	}
	began, done := inp.sealCaptureLocked(end, cause, reason)
	inp.capMu.Unlock()

	resolveBegin(began, cause)
	if done != nil {
		close(done)
	}
	if reason == CaptureEndReasonError {
		inp.setState(InputStateFailed)
	} else {
		inp.setState(InputStateArmed)
	}
}

func (inp *InputJS) handleCaptureDetach() {
	inp.capMu.Lock()
	port, messageFn, errorFn := inp.capPort, inp.capMessage, inp.capMessageError
	hasMessage, hasError := inp.capHasMessage, inp.capHasMessageError
	attachID := inp.capAttachID
	inp.capPort = js.Undefined()
	inp.capMessage, inp.capMessageError = js.Func{}, js.Func{}
	inp.capHasMessage, inp.capHasMessageError = false, false
	inp.capAttached = false
	inp.capNode = nil
	end := End{Seq: inp.capLastSeq, Incomplete: true}
	began, done := inp.sealCaptureLocked(end, errCaptureDetached, CaptureEndReasonDetach)
	inp.capMu.Unlock()

	resolveBegin(began, errCaptureDetached)
	if done != nil {
		close(done)
	}
	if port.Truthy() {
		inp.teardownCapturePort(port, messageFn, errorFn, hasMessage, hasError, attachID)
	}
	inp.setState(InputStateArmed)
}

func (inp *InputJS) handleCaptureErrorMessage(message string) {
	cause := errors.New("audio: capture: " + message)
	inp.capMu.Lock()
	end := End{Seq: inp.capLastSeq, Incomplete: true}
	began, done := inp.sealCaptureLocked(end, cause, CaptureEndReasonError)
	inp.capMu.Unlock()

	resolveBegin(began, cause)
	if done != nil {
		close(done)
	}
	inp.setState(InputStateFailed)
}

// deliverCaptureChunk validates one chunk against the session, copies its PCM
// once into the fixed ring, and hands the borrowed slice to OnChunk. The
// transferred buffer is returned to the processor from a defer, whatever the
// callback (or validation) does.
func (inp *InputJS) deliverCaptureChunk(data js.Value, seq uint64) {
	buffer := data.Get("pcm")
	headerValue := data.Get("header")
	defer func() {
		if recovered := recover(); recovered != nil {
			inp.capMu.Lock()
			inp.capCallbackErr = fmt.Errorf("audio: capture: chunk callback: %v", recovered)
			inp.capMu.Unlock()
		}
		inp.returnCaptureBuffer(seq, buffer)
	}()

	if !buffer.Truthy() || !headerValue.Truthy() {
		return
	}
	if !copyCaptureBytes(inp.capHeader[:], headerValue) {
		return
	}
	chunk, err := DecodeCaptureHeader(inp.capHeader[:])
	if err != nil {
		return
	}
	// A processor transfers its whole slot buffer, so the payload may be
	// longer than the chunk; the header says how many bytes are PCM.
	want, err := CapturePCMBytes(chunk.Frames, chunk.Channels)
	if n := captureBufferLength(buffer); err != nil || n < want || n > CaptureSlotBytes {
		return
	}

	inp.capMu.Lock()
	session, onChunk := inp.capSession, inp.onChunk
	if session == nil || !inp.capActive {
		inp.capMu.Unlock()
		return
	}
	if inp.capRing == nil {
		inp.capRing = make([][]byte, captureRingSize)
		for i := range inp.capRing {
			inp.capRing[i] = make([]byte, CaptureSlotBytes)
		}
	}
	slot := inp.capRing[inp.capRingNext%captureRingSize]
	inp.capRingNext++
	inp.capMu.Unlock()

	if !copyCapturePrefix(slot[:want], buffer) {
		return
	}
	chunk.PCM = slot[:want]
	if err := session.Observe(chunk); err != nil {
		inp.capMu.Lock()
		inp.capBroken = err
		inp.capMu.Unlock()
		return
	}
	inp.capMu.Lock()
	inp.capLastSeq = chunk.Seq
	inp.capMu.Unlock()

	if onChunk != nil {
		onChunk(chunk)
	}
}

func captureBufferLength(value js.Value) int {
	length := value.Get("byteLength")
	if length.Type() != js.TypeNumber {
		return -1
	}
	return length.Int()
}

// copyCaptureBytes copies a whole ArrayBuffer (or typed-array view) payload
// into dst, which must match its length exactly.
func copyCaptureBytes(dst []byte, value js.Value) (ok bool) {
	defer func() {
		if recover() != nil {
			ok = false
		}
	}()
	if captureBufferLength(value) != len(dst) {
		return false
	}
	var view js.Value
	if value.Get("BYTES_PER_ELEMENT").Type() == js.TypeNumber {
		view = value
	} else {
		view = js.Global().Get("Uint8Array").New(value)
	}
	return js.CopyBytesToGo(dst, view) == len(dst)
}

// copyCapturePrefix copies the first len(dst) bytes of an ArrayBuffer (or
// typed-array view) payload into dst. The payload may be longer than dst.
func copyCapturePrefix(dst []byte, value js.Value) (ok bool) {
	defer func() {
		if recover() != nil {
			ok = false
		}
	}()
	if captureBufferLength(value) < len(dst) {
		return false
	}
	var view js.Value
	if value.Get("BYTES_PER_ELEMENT").Type() == js.TypeNumber {
		view = js.Global().Get("Uint8Array").New(value.Get("buffer"), value.Get("byteOffset"), len(dst))
	} else {
		view = js.Global().Get("Uint8Array").New(value, 0, len(dst))
	}
	return js.CopyBytesToGo(dst, view) == len(dst)
}

// returnCaptureBuffer hands a chunk's transferred buffer back to the
// processor with a return envelope, so its bounded pool can reuse the slot.
// A view into a larger buffer is not transferred (that would detach its
// siblings); processors transfer whole slot buffers.
func (inp *InputJS) returnCaptureBuffer(seq uint64, buffer js.Value) {
	defer func() { _ = recover() }()
	if !buffer.Truthy() {
		return
	}
	transfer := buffer
	if buffer.Get("BYTES_PER_ELEMENT").Type() == js.TypeNumber {
		if buffer.Get("byteOffset").Int() != 0 {
			return
		}
		transfer = buffer.Get("buffer")
		if !transfer.Truthy() || captureBufferLength(transfer) != captureBufferLength(buffer) {
			return
		}
	}
	inp.capMu.Lock()
	port, attachID, attached := inp.capPort, inp.capAttachID, inp.capAttached
	inp.capMu.Unlock()
	if !attached || !port.Truthy() {
		return
	}
	list := make([]any, 1)
	list[0] = transfer
	// The buffer goes in the message as well as the transfer list: a
	// transferred buffer the message does not reference never reaches the
	// processor, which then allocates a new one.
	port.Call("postMessage", map[string]any{"t": "return", "id": attachID, "seq": seq, "pcm": transfer}, list)
}
