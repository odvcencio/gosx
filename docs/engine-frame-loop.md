# Loops in a Go WASM engine: wait for a frame

A loop that runs on the page must wait for the browser's next animation frame
between iterations. Use `wasm.EachFrame`.

```go
go func() {
    _ = wasm.EachFrame(ctx, func(f wasm.Frame) error {
        // f.Time is the frame timestamp in ms. f.Delta is the ms since the
        // previous frame, and zero on the first frame and after a hidden page.
        // view is the engine's wasm.Scene3D (see Context.Scene3DByID).
        return view.SetCamera(ctx, nextCamera(f.Delta/1000))
    })
}()
```

`EachFrame` blocks, so start it from a goroutine, never from the `Factory`.
It returns when `ctx` is done (with `ctx.Err()`), when the step returns an
error, or with nil when the step returns `wasm.StopFrames`.

## PixelSurface: palette snapping before present

`engine.PixelSurface("PaletteSurface", 320, 180)` declares a managed RGBA
framebuffer. Set its `Runtime` to `engine.RuntimeGoWASM` and `WASMPath` to
your compiled module, then render that config as a surface engine. The
default `ScalePixelPerfect` uses the largest whole scale that fits, centred
with letterboxing. A mount smaller than the logical buffer uses smooth
fractional scaling. Pointer coordinates use the same transform.

Build a palette LUT once, then call `palette.Snap` after drawing and before
copying the pixels to the runtime and calling `present`. This complete engine
module presents a fixed gradient; save it as `main.go` in an engine package
and build with `GOWORK=off GOOS=js GOARCH=wasm go build -o palette.wasm .`:

```go
package main

import (
    "syscall/js"

    "m31labs.dev/gosx/engine/wasm"
    "m31labs.dev/gosx/render/palette"
)

func main() {
    // One LUT shared by all mounts of this module. Supply your own colours.
    lut, err := palette.BuildLUT([]uint32{
        0x000000, 0x444444, 0x888888, 0xcccccc, 0xffffff,
    }, nil)
    if err != nil {
        panic(err)
    }
    err = wasm.Register("PaletteSurface", func(ctx wasm.Context) (wasm.Handle, error) {
        frame := ctx.Value().Get("runtime").Call("pixelSurface")
        w, h := frame.Get("width").Int(), frame.Get("height").Int()
        pixels := make([]byte, w*h*4)
        for y := 0; y < h; y++ {
            for x := 0; x < w; x++ {
                i := (y*w + x) * 4
                v := byte(x * 255 / max(1, w-1))
                pixels[i], pixels[i+1], pixels[i+2], pixels[i+3] = v, v, v, 255
            }
        }
        // Draw a fresh frame before each Snap; snapping changes pixels in place.
        // Use the camera's integer world position as origin when scrolling.
        palette.Snap(pixels, w, h, lut, 0, 0, 0.15)
        js.CopyBytesToJS(frame.Get("pixels"), pixels)
        frame.Call("present")
        return wasm.HandleFunc(func() {}), nil
    })
    if err != nil {
        panic(err)
    }
    select {}
}
```

For animation, reuse both the LUT and pixel slice inside `wasm.EachFrame`
(start it in a goroutine and cancel it when the handle is disposed). Snap
allocates nothing and preserves alpha and exact palette RGB values. It
indexes sRGB cell centres, so arbitrary colours are quantized before nearest
search; cells containing exact palette colours are pinned. Strength is the
dither transition width: 0 gives hard edges, 0.15 narrow seams, and 1 the full
ordered gradient. The 4x4 Bayer pattern (the pixelcore grade matrix, integer thresholds from `palette.SnapThresholds`, shared with the GPU grade) uses `(x+originX, y+originY)`; each scrolling
layer needs its own world origin and snap before composition.

To customize LUT construction, start with `opts := palette.DefaultOptions()`
and pass `&opts` to `BuildLUT`. Size defaults to 64. `MaxDitherDist` defaults
to 0.25 in chroma-weighted Oklab; `ChromaWeight` defaults to 4 and keeps
partners within similar hues. `DeadZone` defaults to 0.08 and removes small
partner amounts. Other zero-valued options are literal. The package also
provides `DitherPick`, `DitherStep` and `DitherThreshold` for bake-time seams;
nil dither options select pixelcore's defaults.

Use `s := engine.ScaleOf(w, h)` for resolution-dependent defaults:
`s.Px(12)` rounds a length, `s.Len(46)` keeps fractional precision,
`s.Count(120)` scales with area, and `s.Fx(0.5)` / `s.Fy(0.2)` place a point
within the frame. `s.K` is the shorter side divided by 360; width, height and
area ratio are available on the value. Nonzero pixel lengths have magnitude
at least 1; zero stays zero and negative lengths keep their sign. Keep
single-pixel lines, dither cells, time and explicit caller sizes unscaled.

## Why a loop needs the wait

A Go WASM engine on the main thread shares one thread with the page. The
browser draws, handles clicks and runs timers only when Go is blocked on
something that ends in a browser event. A promise that is already resolved
does not count: the browser runs it before it goes back to its own work.

`Scene3D.Dispatch`, `SetCamera`, `SetOrbit` and `Live` each wait for a promise
that the Scene3D command bridge resolves at once. A loop made only of those
calls moves from one resolved promise to the next and the page never gets a
turn. It does not draw, it ignores input, and the tab freezes. An app that hit
this hid it with `time.Sleep(16 * time.Millisecond)`, which works but guesses
the frame time. The test `TestSceneCallLoopWithoutAFrameWaitStarvesThePage`
(`engine/wasm/frames_js_test.go`) reproduces the freeze: the browser runs no
task during 3,000 resolved-promise calls. `TestEachFrameLoopKeepsThePageResponsive`
shows the same calls inside `EachFrame`, with browser tasks running between every
two frames.

Plain Go work with nothing to wait on cannot be interrupted at all: the Go
scheduler does not return to the browser while any goroutine can run. Do a bounded
amount of work per frame, or move the work to a worker engine
(`Thread: engine.ThreadWorker`, see `engine-worker.md`).

## What `EachFrame` does for you

- Runs `step` at most once per visible frame, at the display's rate.
- Pauses while the page is hidden and resumes when it is shown. No frame
  request stays queued while hidden. The first frame after a hidden page has
  `Delta` 0, so a simulation does not take one long step.
- Stops cleanly: cancelling `ctx` cancels the pending frame request.
- In an engine worker it uses the worker's frame clock (60 Hz by default, see
  `engine-worker.md`), so the same loop runs on either thread.

## Other ways to wait for a frame

| Need | Use |
|---|---|
| Repeat once per frame | `wasm.EachFrame` |
| Wait for one frame, then continue | `wasm.NextFrame(ctx)` |
| A finite animation: sample commands over a duration | `Scene3D.PlayFrames` |
| Move the camera between two poses | `Scene3D.TransitionCamera` |
| A fixed-step simulation with interpolation | `game/loop.Driver` |
| A game that draws into a Scene3D every frame | `game/loop.Driver` on `host.NewSceneFrameSource` (below) |

`PlayFrames`, `TransitionCamera` and `game/loop.Driver` already wait for frames,
so a loop written with them needs nothing more.

## A game loop inside the Scene3D frame

A game on the page's main thread should not run its own
`requestAnimationFrame` next to the Scene3D renderer's. With two loops, the
poses a game writes in its frame are drawn one display frame later, or in the
wrong frame when the two drift apart. Let the renderer own the frame instead:

1. Create a `game.Runtime`.
2. Create a `host.SceneFrameSource` for the Scene3D mount's element id.
3. Drive the runtime with a `loop.Driver` on that source.
4. In the render callback, write this frame's poses through a
   `scene.StreamWriter` (the binary instance stream) and the camera through a
   `scene.CameraWriter`.

Do not call `Scene3D.SetCamera`, `Dispatch`, `Live` or `Ready` inside the
render callback. Each waits on a promise, and the callback runs inside a
JavaScript call, where Go cannot wait for one. `CameraWriter`, `StreamWriter`
and `animgraph.Dispatch` return before the renderer builds the frame.

```go
rt := game.New(game.Config{
    FixedStep: time.Second / 60,
    CatchUp:   game.CatchUpLag, // netplay and replays: never drop a step
})
frames := host.NewSceneFrameSource("arena") // the Scene3D mount's id
stream := scene.NewStreamWriter("arena")
driver := loop.New(rt, frames)
driver.Start(func(alpha float64, frame game.Frame) {
    if !stream.Prepare() {
        return // the instance-stream codec is still loading
    }
    // Blend the previous and current simulation state by alpha, then
    // encode the instance transforms into one frame.
    _, _ = stream.Apply(scene.InstanceStreamFrame{
        BatchID: "units", Revision: frame.Index, Kind: scene.InstanceStreamTransform,
        Count: len(units), Data: interpolatedMatrices(alpha),
    })
    if camera.Prepare() { // camera := scene.NewCameraWriter("arena")
        _, _ = camera.ApplyPerspective(director.Update(frame.Delta.Seconds()).Perspective(0.1, 500))
    }
})
defer driver.Stop()
```

Each display frame then runs in this order:

1. The renderer's `requestAnimationFrame` fires.
2. The renderer calls the source's frame hook with the frame time and the
   milliseconds since the last hook frame (0 on the first one, and after the
   mount could not draw because it was hidden or out of view).
3. The driver steps the runtime: `PhaseUpdate`, the fixed steps the clock
   allows, `PhaseLateUpdate` and `PhaseRender`.
4. The driver calls your render callback with the interpolation alpha. The
   poses you write there land in the renderer's retained buffers at once.
5. The driver hands the alpha to the source (`host.FrameAlphaSink`). The hook
   returns it to the renderer, which stores it as `bundle.simAlpha` and in
   `handle.getTelemetry().frameHook.alpha`. The built-in renderer does not
   blend streamed instances itself, so write already-interpolated poses.
6. The renderer builds the frame and draws it, with your poses.

While a hook is registered the mount draws every frame, at the pacing its
props select (see `FramePacing` in `scene.Props`), even when the scene clock is
paused or the page asks for reduced motion: the game pauses its own time with
`rt.SetPaused`. The game profiles (`game.InteractiveProfile`,
`FightingProfile`, `FirstPersonProfile`) ask for `"vsync-divisor"` pacing
unless the scene props set one: the mount renders on every k-th display
refresh, with the smallest k whose refreshes cover the frame's cost. A frame
that takes longer than one refresh then lands on every second refresh, evenly,
instead of on a fixed timer that drifts against the display. A hook frame in which nothing changed (the hook wrote nothing, and
the camera, viewport and scene are as they were) draws the last render bundle
again instead of building a new one; `handle.getTelemetry().bundle` counts
builds and reuses. When a bundle is built, a typed array whose values did not
change keeps last frame's array, so the renderer can skip its upload. When the driver stops, the source unregisters and the mount goes
back to drawing only when something changes. The renderer's JavaScript API is
`handle.setFrameHook(fn)` on the mount's `__gosxScene3DHandle`; it returns a
function that removes the hook, and one hook replaces the previous one.

Until the mount's renderer is ready, after the mount is disposed, and in an
engine worker, `SceneFrameSource` steps on a plain `FrameSourceJS` instead, so
the game runs from its first frame. A worker engine's renderer is on the page,
out of reach of a synchronous call: its frames come from the worker frame clock,
and its streamed frames reach the page one message later.

### What one frame costs

Per-frame data takes binary paths. Avoid the JSON ones in a frame loop:

| Per-frame work | Use | Not |
|---|---|---|
| Instance transforms | `scene.StreamWriter.Apply` (one copy into a reused JS buffer, applied synchronously) | `Scene3D.Dispatch` (JSON, one promise per call) |
| Camera | `scene.CameraWriter.Apply` (synchronous; writes only the fields that changed) | `Scene3D.SetCamera` (JSON, and it waits on a promise) |
| Skinned characters and where they stand | `animgraph.Dispatch` with `Instance.SetRoot` (one binary frame for pose and placement) | a pose frame plus a transform command per character |
| Frame scheduling | `FrameSourceJS` and `SceneFrameSource` (one `js.Func` for the source's life, one browser request per frame) | a new `js.FuncOf` per frame |
| Gamepads | `host.NewGamepadReader()` (reused buffers; reads a pad again only when its timestamp changes) with `gamepad.Poller` | `host.NavigatorSource{}` (fresh slices every poll) |
| Worker input | `host.NewForwardedInput()` (one binary record per event through `__gosx.worker.onInputBytes`) | parsing the JSON of `onInput` |

`game.Runtime.Step` itself allocates nothing in steady state, and it runs the
scene builder only after `InvalidateScene` (see `game/README.md`).

### A frame-rate readout for the player

The mount keeps a frame meter over its last 120 drawn frames (about two
seconds at 60 frames a second): when each frame was drawn, the main thread's
work for it (from the frame's start, the engine's hook included, until the
renderer submitted it), and the GPU's time whenever the renderer's GPU timer
reported one (WebGPU timestamps, or `EXT_disjoint_timer_query_webgl2` on
WebGL). Recording costs a few stores a frame; the statistics are worked out
only when read. A game reads it to show the player his own numbers:

```go
surface := scene.NewSurface("arena")
stats, err := surface.FrameStats() // twice a second is plenty
if err == nil {
	line := fmt.Sprintf("%.0f fps · CPU %.1f ms · GPU %.1f ms · %s · %s",
		stats.FPS, stats.CPUMS, stats.GPUMS, stats.Tier, stats.Backend)
	_ = line
}
```

`GPUTimer` is empty, and the GPU times are 0, when the browser exposes no GPU
timer. `Adapter` is the GPU as the browser names it, `Tier` the quality tier
the governor chose. The GPU time is sampled only while the mount has a quality
governor (`AdaptiveBudget` or a quality ladder), because the governor polls the
timer and the meter keeps what it read.

## Hand the frame loop to another driver

`handle.setFrameDriver(driver)` lets an external loop, such as a WebXR session,
own the mount's frames. It returns a function that hands them back, and
`setFrameDriver(null)` does the same.

```ts
const release = handle.setFrameDriver({
  requestFrame: (callback) => session.requestAnimationFrame((time, frame) =>
    callback(time, { views: viewsFor(frame) })),
  cancelFrame: (id) => session.cancelAnimationFrame(id),
  onEnd: (ended) => {
    session.addEventListener("end", ended);
    return () => session.removeEventListener("end", ended);
  },
  released: (reason) => {},
});
```

Each frame may also carry `camera`, one scene camera that covers every view.
Without it the mount derives one from the views. Either way it applies to that
frame only: `handle.getCamera()` and the camera output signal keep the page's
camera.

While a driver is installed, every frame it delivers is drawn. The frame cap,
frame pacing and page visibility do not apply, and scene changes wait for the
next driver frame. A paused scene still draws each frame with its clock frozen.
The mount releases the driver when it ends, when `requestFrame` throws, when
the renderer is replaced and when the mount is disposed; `released` receives
the reason.
