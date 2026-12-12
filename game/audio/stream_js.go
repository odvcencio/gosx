//go:build js && wasm

package audio

import (
	"errors"
	"fmt"
	"math"
	"syscall/js"

	"m31labs.dev/gosx/client/jsutil"
)

type jsStreamBackend struct {
	elem   js.Value
	bus    string
	routed bool
}

func openPlatformStream(opts StreamOptions) (streamBackend, error) {
	doc := js.Global().Get("document")
	if doc.IsUndefined() || doc.IsNull() {
		return nil, errors.New("audio: document unavailable for streaming")
	}
	elem := doc.Call("createElement", "audio")
	if elem.IsUndefined() || elem.IsNull() {
		return nil, errors.New("audio: failed to create audio element")
	}
	elem.Set("preload", opts.Preload)
	if opts.CrossOrigin != "" {
		elem.Set("crossOrigin", opts.CrossOrigin)
	}
	elem.Set("loop", opts.Loop)
	elem.Set("volume", opts.Volume)
	elem.Set("src", opts.URL)

	b := &jsStreamBackend{
		elem: elem,
		bus:  opts.Bus,
	}
	b.tryRoute()
	return b, nil
}

func (b *jsStreamBackend) tryRoute() {
	if b.routed || b.elem.IsUndefined() || b.elem.IsNull() {
		return
	}
	gosx := js.Global().Get("__gosx")
	if gosx.IsUndefined() || gosx.IsNull() {
		return
	}
	mixer := gosx.Get("audioMixer")
	if mixer.IsUndefined() || mixer.IsNull() {
		return
	}
	route := mixer.Get("routeElement")
	if route.Type() != js.TypeFunction {
		return
	}
	if mixer.Call("routeElement", b.elem, b.bus).Bool() {
		b.routed = true
	}
}

func (b *jsStreamBackend) beginPlay() (wait func() error, err error) {
	defer func() {
		if r := recover(); r != nil {
			err = fmt.Errorf("audio: stream play: %v", r)
		}
	}()
	b.tryRoute()
	gosx := js.Global().Get("__gosx")
	if !gosx.IsUndefined() && !gosx.IsNull() {
		mixer := gosx.Get("audioMixer")
		if !mixer.IsUndefined() && !mixer.IsNull() && mixer.Get("context").Type() == js.TypeFunction {
			ctx := mixer.Call("context")
			if !ctx.IsUndefined() && !ctx.IsNull() && ctx.Get("state").String() == "suspended" && ctx.Get("resume").Type() == js.TypeFunction {
				ctx.Call("resume")
			}
		}
	}
	promise := b.elem.Call("play")
	if promise.IsUndefined() || promise.IsNull() {
		return nil, nil
	}
	// Observe the one play() promise to settlement: a rejection (autoplay
	// policy, bad resource) reaches the caller instead of surfacing as an
	// unhandled rejection on a finally-chain nobody kept.
	return func() error {
		if _, err := jsutil.AwaitPromise(promise); err != nil {
			return fmt.Errorf("audio: stream play: %w", err)
		}
		return nil
	}, nil
}

func (b *jsStreamBackend) Pause() {
	b.elem.Call("pause")
}

func (b *jsStreamBackend) Stop() {
	b.elem.Call("pause")
	b.elem.Set("currentTime", 0)
}

func (b *jsStreamBackend) Close() {
	b.elem.Call("pause")
	b.elem.Set("src", "")
	if b.elem.Get("load").Type() == js.TypeFunction {
		b.elem.Call("load")
	}
	b.elem = js.Undefined()
	b.routed = false
}

func (b *jsStreamBackend) SetLoop(loop bool) {
	b.elem.Set("loop", loop)
}

func (b *jsStreamBackend) SetVolume(volume float64) {
	b.elem.Set("volume", volume)
}

func (b *jsStreamBackend) SetPlaybackRate(rate float64) {
	b.elem.Set("playbackRate", rate)
}

func (b *jsStreamBackend) Seek(seconds float64) {
	b.elem.Set("currentTime", seconds)
}

func (b *jsStreamBackend) Position() float64 {
	v := b.elem.Get("currentTime").Float()
	if math.IsNaN(v) || math.IsInf(v, 0) || v < 0 {
		return 0
	}
	return v
}

func (b *jsStreamBackend) Duration() float64 {
	v := b.elem.Get("duration").Float()
	if math.IsNaN(v) || math.IsInf(v, 0) || v < 0 {
		return 0
	}
	return v
}

func (b *jsStreamBackend) Playing() bool {
	return !b.elem.Get("paused").Bool() && !b.elem.Get("ended").Bool()
}

func (b *jsStreamBackend) Routed() bool {
	return b.routed
}
