//go:build js && wasm

package scene

import (
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"syscall/js"
)

// Surface is a typed client for an existing Scene3D mount. It does not own the
// renderer. Dispose releases its references without destroying that renderer.
type Surface struct {
	target             string
	mount              js.Value
	disposed           bool
	closed             chan struct{}
	frameSubscriptions []*frameSubscription
	frameRequestID     string
}

func NewSurface(target string) *Surface { return &Surface{target: target, closed: make(chan struct{})} }

// frameSubscription is one tracked Surface subscription (see
// trackFrameSubscription).
type frameSubscription struct {
	cancel func()
	done   bool
}

// trackFrameSubscription registers cancel and returns a wrapper that
// unregisters itself on first use, so canceled subscriptions do not
// accumulate until Dispose.
func (s *Surface) trackFrameSubscription(cancel func()) func() {
	entry := &frameSubscription{}
	wrapped := func() {
		if entry.done {
			return
		}
		entry.done = true
		s.removeFrameSubscription(entry)
		cancel()
	}
	entry.cancel = wrapped
	s.frameSubscriptions = append(s.frameSubscriptions, entry)
	return wrapped
}

func (s *Surface) removeFrameSubscription(entry *frameSubscription) {
	for i, e := range s.frameSubscriptions {
		if e == entry {
			s.frameSubscriptions = append(s.frameSubscriptions[:i], s.frameSubscriptions[i+1:]...)
			return
		}
	}
}

func (s *Surface) element() (js.Value, error) {
	if s == nil || s.disposed || s.target == "" {
		return js.Undefined(), errors.New("scene: surface is unavailable")
	}
	connected := false
	if s.mount.Truthy() {
		state := s.mount.Get("isConnected")
		connected = state.Type() != js.TypeBoolean || state.Bool()
	}
	if !connected {
		s.mount = js.Global().Get("document").Call("getElementById", s.target)
	}
	if !s.mount.Truthy() {
		return js.Undefined(), errors.New("scene: surface mount not found")
	}
	return s.mount, nil
}

func (s *Surface) renderer() (js.Value, error) {
	mount, err := s.element()
	if err != nil {
		return js.Undefined(), err
	}
	handle := mount.Get("__gosxScene3DHandle")
	if !handle.Truthy() {
		return js.Undefined(), errors.New("scene: renderer is not ready")
	}
	return handle, nil
}

// DispatchCommands transfers an owned command snapshot to the renderer. Later
// mutation of the Go command slices cannot alter an in-flight transaction.
// Use pose/instance streams for per-frame transforms; this is the graph path.
func (s *Surface) DispatchCommands(batch MountCommandBatch) (err error) {
	defer surfaceRecover(&err)
	if bridge, ok := workerBridge(); ok {
		return s.workerDispatchCommands(bridge, batch)
	}
	mount, err := s.element()
	if err != nil {
		return err
	}
	data, err := batch.Marshal()
	if err != nil {
		return err
	}
	detail := js.Global().Get("JSON").Call("parse", string(data))
	event := js.Global().Get("CustomEvent").New(MountCommandsEvent, map[string]any{"detail": detail})
	mount.Call("dispatchEvent", event)
	if batch.FrameRequest != nil {
		s.frameRequestID = batch.FrameRequest.ID
	}
	return nil
}

// PatchUniforms patches uniform values in place via DispatchCommands.
func (s *Surface) PatchUniforms(patches []UniformPatch) error {
	cmd, err := PatchUniformsCommand(patches)
	if err != nil {
		return err
	}
	return s.DispatchCommands(MountCommandBatch{Commands: []Command{cmd}})
}

// OnFrameSubmitted subscribes to requested renderer submissions on this exact
// mount. Cancel releases the JS callback; Dispose cancels every subscription.
// The callback does not run for attempted, skipped, or partial frames.
func (s *Surface) OnFrameSubmitted(handler func(MountFrameSubmission)) (cancel func(), err error) {
	defer surfaceRecover(&err)
	if handler == nil {
		return nil, errors.New("scene: frame submission handler is nil")
	}
	if bridge, ok := workerBridge(); ok {
		return s.workerOnFrameSubmitted(bridge, handler)
	}
	mount, err := s.element()
	if err != nil {
		return nil, err
	}
	active := true
	callback := js.FuncOf(func(_ js.Value, args []js.Value) any {
		if !active || s.disposed || len(args) == 0 || !args[0].Get("target").Equal(mount) || !s.mount.Equal(mount) {
			return nil
		}
		var receipt MountFrameSubmission
		raw := js.Global().Get("JSON").Call("stringify", args[0].Get("detail")).String()
		if json.Unmarshal([]byte(raw), &receipt) == nil && receipt.RequestID != "" && receipt.Revision > 0 &&
			receipt.CommandRevision >= receipt.Revision && receipt.HydrationGeneration > 0 && receipt.FrameSerial > 0 {
			if s.frameRequestID == receipt.RequestID {
				s.frameRequestID = ""
			}
			handler(receipt)
		}
		return nil
	})
	mount.Call("addEventListener", MountFrameSubmittedEvent, callback)
	cancel = func() {
		if active {
			active = false
			mount.Call("removeEventListener", MountFrameSubmittedEvent, callback)
			callback.Release()
		}
	}
	return s.trackFrameSubscription(cancel), nil
}

// OnGraphicsReset subscribes to GPU context and device resets on this mount.
// The renderer rebuilds its resources without a page reload; the handler only
// needs to pause or resume game state. Cancel releases the JS callback, and
// Dispose cancels every subscription. Worker-hosted surfaces cannot observe
// DOM events and return an error.
func (s *Surface) OnGraphicsReset(handler func(GraphicsReset)) (cancel func(), err error) {
	defer surfaceRecover(&err)
	if handler == nil {
		return nil, errors.New("scene: graphics reset handler is nil")
	}
	if _, ok := workerBridge(); ok {
		return nil, errWorkerDOM
	}
	mount, err := s.element()
	if err != nil {
		return nil, err
	}
	active := true
	callback := js.FuncOf(func(_ js.Value, args []js.Value) any {
		if !active || s.disposed || len(args) == 0 || !args[0].Get("target").Equal(mount) {
			return nil
		}
		var reset GraphicsReset
		raw := js.Global().Get("JSON").Call("stringify", args[0].Get("detail")).String()
		if json.Unmarshal([]byte(raw), &reset) == nil && (reset.Phase == GraphicsResetLost || reset.Phase == GraphicsResetRestored) {
			handler(reset)
		}
		return nil
	})
	mount.Call("addEventListener", MountGraphicsResetEvent, callback)
	cancel = func() {
		if active {
			active = false
			mount.Call("removeEventListener", MountGraphicsResetEvent, callback)
			callback.Release()
		}
	}
	return s.trackFrameSubscription(cancel), nil
}

// OnFirstCompleteFrame calls handler when the renderer submits a frame with
// nothing pending (FrameStats.PendingResources is 0): once per start of the
// count, so once after the mount starts and again after a context loss or a
// renderer swap. If the mount already drew a complete frame, the handler is
// not called for it: read FrameStats.CompleteFrames first. A page that shows a
// still until its scene is ready reads FailedResources in the handler to tell a
// loaded scene from one drawn with placeholders. Cancel releases the JS
// callback, and Dispose cancels every subscription. Worker-hosted surfaces
// cannot observe DOM events and return an error, as FrameStats does.
func (s *Surface) OnFirstCompleteFrame(handler func()) (cancel func(), err error) {
	defer surfaceRecover(&err)
	if handler == nil {
		return nil, errors.New("scene: first complete frame handler is nil")
	}
	if _, ok := workerBridge(); ok {
		return nil, errWorkerDOM
	}
	mount, err := s.element()
	if err != nil {
		return nil, err
	}
	active := true
	callback := js.FuncOf(func(_ js.Value, args []js.Value) any {
		if !active || s.disposed || len(args) == 0 || !args[0].Get("target").Equal(mount) {
			return nil
		}
		handler()
		return nil
	})
	mount.Call("addEventListener", MountFirstCompleteFrameEvent, callback)
	cancel = func() {
		if active {
			active = false
			mount.Call("removeEventListener", MountFirstCompleteFrameEvent, callback)
			callback.Release()
		}
	}
	return s.trackFrameSubscription(cancel), nil
}

// FrameStats reads the mount's frame meter: frames a second, the main
// thread's and the GPU's time a frame, the renderer, the GPU and the quality
// tier, over the last drawn frames. Read it a few times a second at most; a
// worker-hosted surface cannot reach the mount and returns an error.
func (s *Surface) FrameStats() (stats FrameStats, err error) {
	defer surfaceRecover(&err)
	if _, ok := workerBridge(); ok {
		return stats, errWorkerDOM
	}
	handle, err := s.renderer()
	if err != nil {
		return stats, err
	}
	if handle.Get("getFrameStats").Type() != js.TypeFunction {
		return stats, errors.New("scene: renderer has no frame meter")
	}
	raw := js.Global().Get("JSON").Call("stringify", handle.Call("getFrameStats")).String()
	err = json.Unmarshal([]byte(raw), &stats)
	return stats, err
}

// Diagnostics reads the mount's pass, shader and compute budget telemetry.
func (s *Surface) Diagnostics() (stats FrameDiagnostics, err error) {
	defer surfaceRecover(&err)
	if _, ok := workerBridge(); ok {
		return stats, errWorkerDOM
	}
	handle, err := s.renderer()
	if err != nil {
		return stats, err
	}
	if handle.Get("getFrameDiagnostics").Type() != js.TypeFunction {
		return stats, errors.New("scene: renderer has no frame diagnostics")
	}
	raw := js.Global().Get("JSON").Call("stringify", handle.Call("getFrameDiagnostics")).String()
	err = json.Unmarshal([]byte(raw), &stats)
	return stats, err
}

// CancelFrameRequest cancels only the matching pending request on this mount.
func (s *Surface) CancelFrameRequest(id string) (err error) {
	defer surfaceRecover(&err)
	if id == "" {
		return errors.New("scene: frame request cancellation ID is empty")
	}
	if bridge, ok := workerBridge(); ok {
		return s.workerCancelFrameRequest(bridge, id)
	}
	mount, err := s.element()
	if err != nil {
		return err
	}
	event := js.Global().Get("CustomEvent").New(MountFrameCancelEvent, map[string]any{"detail": map[string]any{"id": id}})
	mount.Call("dispatchEvent", event)
	if s.frameRequestID == id {
		s.frameRequestID = ""
	}
	return nil
}

func (s *Surface) Update(options SurfaceOptions) (err error) {
	defer surfaceRecover(&err)
	partial := map[string]any{}
	if options.MaxFrameRate != nil {
		fps := *options.MaxFrameRate
		if math.IsNaN(fps) || math.IsInf(fps, 0) || fps < 0 {
			return errors.New("scene: invalid frame rate")
		}
		partial["maxFrameRate"] = fps
	}
	if options.PostFXMaxPixels != nil {
		if *options.PostFXMaxPixels < 0 {
			return errors.New("scene: invalid post-FX pixel budget")
		}
		partial["postFXMaxPixels"] = *options.PostFXMaxPixels
	}
	if options.QualityRung != nil {
		if *options.QualityRung < -1 {
			return errors.New("scene: invalid quality rung")
		}
		partial["qualityRung"] = *options.QualityRung
	}
	if options.HoldQualityPromotion != nil {
		partial["holdQualityPromotion"] = *options.HoldQualityPromotion
	}
	if options.AdaptiveCooldownMS != nil {
		v := *options.AdaptiveCooldownMS
		if v < 0 || math.IsNaN(v) || math.IsInf(v, 0) {
			return errors.New("scene: invalid adaptive cooldown")
		}
		partial["adaptiveCooldownMS"] = v
	}
	if options.AdaptiveSevereCooldownMS != nil {
		v := *options.AdaptiveSevereCooldownMS
		if v < 0 || math.IsNaN(v) || math.IsInf(v, 0) {
			return errors.New("scene: invalid adaptive severe cooldown")
		}
		partial["adaptiveSevereCooldownMS"] = v
	}
	if options.AutoQualityGovernor != nil {
		gov := options.AutoQualityGovernor.Resolve()
		partial["autoQualityGovernor"] = autoQualityGovernorSceneIR(gov).legacyProps()
		partial["adaptiveCooldownMS"] = gov.CooldownMS
		partial["adaptiveSevereCooldownMS"] = gov.SevereCooldownMS
	}
	if len(partial) == 0 {
		return nil
	}
	if bridge, ok := workerBridge(); ok {
		return s.workerUpdate(bridge, partial)
	}
	handle, err := s.renderer()
	if err != nil {
		return err
	}
	handle.Call("updateSceneProps", js.ValueOf(partial))
	return nil
}

// SetDeformableTimeScale scales GPU deformable simulation dt on this surface
// without rebuilding pipelines. Use 0 to freeze cloth while paused, <1 for
// slow motion, and 1 for real-time play.
func (s *Surface) SetDeformableTimeScale(scale float64) (err error) {
	defer surfaceRecover(&err)
	if math.IsNaN(scale) || math.IsInf(scale, 0) || scale < 0 || scale > 4 {
		return errors.New("scene: invalid deformable time scale")
	}
	if _, ok := workerBridge(); ok {
		return errWorkerDOM
	}
	handle, err := s.renderer()
	if err != nil {
		return err
	}
	if handle.Get("setDeformableTimeScale").Type() == js.TypeFunction {
		handle.Call("setDeformableTimeScale", scale)
	}
	return nil
}

// SetDeformableWind sets an additive world-space wind impulse vector (m/s)
// applied to GPU deformables on this surface without rebuilding pipelines.
func (s *Surface) SetDeformableWind(x, y, z float64) (err error) {
	defer surfaceRecover(&err)
	if math.IsNaN(x) || math.IsInf(x, 0) || math.IsNaN(y) || math.IsInf(y, 0) || math.IsNaN(z) || math.IsInf(z, 0) {
		return errors.New("scene: invalid deformable wind vector")
	}
	if _, ok := workerBridge(); ok {
		return errWorkerDOM
	}
	handle, err := s.renderer()
	if err != nil {
		return err
	}
	if handle.Get("setDeformableWind").Type() == js.TypeFunction {
		handle.Call("setDeformableWind", x, y, z)
	}
	return nil
}

// Resize changes backing pixels only when needed. CSS layout remains owned by
// the mount. Call Update after a change to schedule a redraw of a static scene.
func (s *Surface) Resize(width, height int) (changed bool, err error) {
	defer surfaceRecover(&err)
	if width < 1 || height < 1 || width > 65536 || height > 65536 {
		return false, errors.New("scene: invalid backing dimensions")
	}
	if _, ok := workerBridge(); ok {
		return false, errWorkerDOM
	}
	mount, err := s.element()
	if err != nil {
		return false, err
	}
	canvas := mount.Call("querySelector", "canvas")
	if !canvas.Truthy() {
		return false, errors.New("scene: surface canvas is unavailable")
	}
	if canvas.Get("width").Int() != width {
		canvas.Set("width", width)
		changed = true
	}
	if canvas.Get("height").Int() != height {
		canvas.Set("height", height)
		changed = true
	}
	return changed, nil
}

func (s *Surface) Dispose() {
	if s != nil && !s.disposed {
		if s.frameRequestID != "" {
			_ = s.CancelFrameRequest(s.frameRequestID)
		}
		subs := s.frameSubscriptions
		s.frameSubscriptions = nil
		for _, sub := range subs {
			sub.cancel()
		}
		if s.closed != nil {
			close(s.closed)
		}
		s.disposed = true
		s.mount = js.Undefined()
	}
}

func surfaceRecover(err *error) {
	if value := recover(); value != nil {
		*err = fmt.Errorf("scene: browser surface: %v", value)
	}
}

// ContextLoss owns a diagnostic WebGL context-loss extension, when available.
type ContextLoss struct{ extension js.Value }

// LoseContext exercises the browser's actual recovery path. It returns an
// error on WebGPU or when WEBGL_lose_context is unavailable; no fake reset is
// reported as a successful device recovery.
func (s *Surface) LoseContext() (loss *ContextLoss, err error) {
	defer surfaceRecover(&err)
	if _, ok := workerBridge(); ok {
		return nil, errWorkerDOM
	}
	mount, err := s.element()
	if err != nil {
		return nil, err
	}
	canvases := mount.Call("querySelectorAll", "canvas")
	for i := 0; i < canvases.Length(); i++ {
		canvas := canvases.Index(i)
		for _, name := range []string{"webgl2", "webgl"} {
			context := canvas.Call("getContext", name)
			if !context.Truthy() {
				continue
			}
			extension := context.Call("getExtension", "WEBGL_lose_context")
			if !extension.Truthy() {
				continue
			}
			extension.Call("loseContext")
			return &ContextLoss{extension: extension}, nil
		}
	}
	return nil, errors.New("scene: WEBGL_lose_context is unavailable")
}
func (c *ContextLoss) Restore() (err error) {
	defer surfaceRecover(&err)
	if c != nil && c.extension.Truthy() {
		c.extension.Call("restoreContext")
	}
	return nil
}
