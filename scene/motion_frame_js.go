//go:build js && wasm

package scene

import (
	"errors"
	"fmt"
	"sync"
	"syscall/js"

	"m31labs.dev/gosx/client/jsutil"
)

// DispatchMotionFrame encodes and applies a motion frame to a mounted
// Scene3D engine identified by its stable mount/engine ID. It returns after
// enqueueing without blocking the browser event loop. A frame that arrives
// while the scene's models are still loading waits for them and then applies.
// The wait ends after ten seconds: the frame then takes its fallbacks, or fails
// with a "did not become ready" error that shows in motionFrames telemetry. A
// frame that arrives when no models are loading, because none are declared or
// the load failed, fails at once as not ready.
// When GPU-motion application is unavailable, optional fallbackCommands use
// the JSON command path, and optional fallbackPoseFrame falls back to the
// existing per-frame PoseFrame (GSP2) channel instead -- useful while migrating
// one crowd at a time, or on a backend that has not implemented the GPU-motion
// path yet. Async failures appear in motionFrames telemetry and
// gosx:scene3d:motion-frame-error.
func DispatchMotionFrame(target string, frame MotionFrame, fallbackCommands []Command) error {
	return DispatchMotionFrameAfterCommands(target, nil, frame, fallbackCommands, nil)
}

// DispatchMotionFrameAfterCommands enqueues one ordered transaction:
// prerequisite membership/appearance commands, then the motion frame, with
// optional JSON and PoseFrame fallbacks. The browser keeps at most one
// active and one latest pending transaction per target; stale pending frames
// are superseded, exactly like DispatchPoseFrameAfterCommands.
func DispatchMotionFrameAfterCommands(target string, beforeCommands []Command, frame MotionFrame, fallbackCommands []Command, fallbackPoseFrame *PoseFrame) error {
	return dispatchMotionBytes(target, beforeCommands, fallbackCommands, fallbackPoseFrame, func(encoder *MotionFrameEncoder) ([]byte, error) {
		return encoder.Encode(frame)
	})
}

// DispatchPartialMotionFrame encodes a GSP5 frame (only the changed agents,
// by slot) and applies it like DispatchMotionFrame. The client merges queued
// partial frames instead of dropping the older one, so every changed agent
// reaches the renderer.
func DispatchPartialMotionFrame(target string, frame PartialMotionFrame, fallbackCommands []Command) error {
	return DispatchPartialMotionFrameAfterCommands(target, nil, frame, fallbackCommands, nil)
}

// DispatchPartialMotionFrameAfterCommands is DispatchMotionFrameAfterCommands
// for a PartialMotionFrame.
func DispatchPartialMotionFrameAfterCommands(target string, beforeCommands []Command, frame PartialMotionFrame, fallbackCommands []Command, fallbackPoseFrame *PoseFrame) error {
	return dispatchMotionBytes(target, beforeCommands, fallbackCommands, fallbackPoseFrame, func(encoder *MotionFrameEncoder) ([]byte, error) {
		return encoder.EncodePartial(frame)
	})
}

func dispatchMotionBytes(target string, beforeCommands []Command, fallbackCommands []Command, fallbackPoseFrame *PoseFrame, encode func(*MotionFrameEncoder) ([]byte, error)) (err error) {
	defer func() {
		if recovered := recover(); recovered != nil {
			err = fmt.Errorf("enqueue Scene3D motion frame: %v", recovered)
		}
	}()
	if target == "" {
		return errors.New("scene motion frame target is empty")
	}
	encoder := motionEncoderPool.Get().(*MotionFrameEncoder)
	defer motionEncoderPool.Put(encoder)
	data, err := encode(encoder)
	if err != nil {
		return err
	}
	root := js.Global().Get("__gosx")
	if root.IsUndefined() || root.IsNull() {
		return errors.New("GoSX browser runtime is unavailable")
	}
	api := root.Get("scene3d")
	if api.IsUndefined() || api.IsNull() || api.Get("dispatchMotionFrame").Type() != js.TypeFunction {
		return errors.New("Scene3D motion frame dispatch is unavailable")
	}
	options := js.Undefined()
	if beforeCommands != nil || fallbackCommands != nil || fallbackPoseFrame != nil {
		options = js.Global().Get("Object").New()
	}
	if beforeCommands != nil {
		commands, encodeErr := poseCommandsJS(beforeCommands)
		if encodeErr != nil {
			return fmt.Errorf("encode Scene3D prerequisite commands: %w", encodeErr)
		}
		options.Set("beforeCommands", commands)
	}
	if fallbackCommands != nil {
		commands, encodeErr := poseCommandsJS(fallbackCommands)
		if encodeErr != nil {
			return fmt.Errorf("encode Scene3D fallback commands: %w", encodeErr)
		}
		options.Set("fallbackCommands", commands)
	}
	fallbackData := []byte(nil)
	if fallbackPoseFrame != nil {
		poseEncoder := poseEncoderPool.Get().(*PoseFrameEncoder)
		defer poseEncoderPool.Put(poseEncoder)
		var encodeErr error
		fallbackData, encodeErr = poseEncoder.Encode(*fallbackPoseFrame)
		if encodeErr != nil {
			return fmt.Errorf("encode Scene3D fallback pose frame: %w", encodeErr)
		}
	}
	frameJS, fallbackJS, lease := newMotionTransfer(data, fallbackData)
	defer func() {
		if lease != nil {
			lease.retire()
		}
	}()
	if fallbackPoseFrame != nil {
		options.Set("fallbackPoseFrame", fallbackJS)
	}
	promise := api.Call("dispatchMotionFrame", target, frameJS, options)
	if promise.IsUndefined() || promise.IsNull() || promise.Get("catch").Type() != js.TypeFunction {
		return errors.New("Scene3D motion frame dispatch did not return a Promise")
	}
	promise.Call("catch", motionFrameRejectionHandler())
	lease.releaseAfter(promise)
	lease = nil
	return nil
}

var (
	motionEncoderPool   = sync.Pool{New: func() any { return new(MotionFrameEncoder) }}
	motionRejectionOnce sync.Once
	motionRejectionFunc js.Func
)

func motionFrameRejectionHandler() js.Value {
	motionRejectionOnce.Do(func() {
		motionRejectionFunc = js.FuncOf(func(_ js.Value, args []js.Value) any {
			if len(args) > 0 {
				js.Global().Get("console").Call("error", "[gosx] Scene3D motion frame rejected:", jsutil.Describe(args[0]))
			}
			return nil
		})
	})
	return motionRejectionFunc.Value
}

// poseCommandsJS and poseFrameRejectionHandler's pattern are defined in
// pose_frame_js.go; poseCommandsJS is reused above unchanged.
