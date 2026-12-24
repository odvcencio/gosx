# Browser services for Go/WASM engines

Application engines can use typed GoSX packages instead of importing
`syscall/js` or reaching into renderer handles. Browser operations remain
implemented by the framework's Go/WASM host adapters and TypeScript runtime.
These packages do not replace application rules, simulation or wire protocols.

| Concern | Package and entry points | Ownership |
| --- | --- | --- |
| DOM and input | `client/browser`, `engine/wasm.Context.MountElement()` | Elements are live handles; dispose listeners explicitly. |
| Frame loop and gamepads | `game/host` | Stop the frame clock and release subscriptions on unmount. |
| Timers and attributes | `client/browser.Timeout`, `Interval`, `ObserveAttributes` | Stop timers and dispose observers on unmount. |
| HTTP | `client/browser.Fetch` | Pass a component context; cancellation aborts the request. |
| Storage | `game/storage.Local`, `Session` | `Read` distinguishes a missing key from denied access; `Keys` is a bounded snapshot. |
| Files the viewer keeps or brings | `client/browser.SaveFile`, `OpenFile`, `OpenFileContext` | Open the picker from a click or key press; `done` runs on its own goroutine. |
| WebSocket | `hub/socket.Dial` | Call `Dispose` on replacement/unmount; copy borrowed binary bytes before retention. |
| Hub protocol | `hub/client` | Uses the same socket transport; retains the Hub protocol and reconnect behavior. |
| Audio | `game/audio/host` | Close the host; stop/disconnect owned voices and graphs when their lifetimes end. |
| Retained graphics | `scene.NewSurface`, `scene.NewStreamWriter`, `scene.NewTextureWriter` | Dispose producer handles; the Scene3D mount retains renderer ownership. |
| Native capabilities | `client/browser` clipboard/fullscreen/desktop APIs | Start user-gesture operations synchronously and use context variants for pending completion. |

## DOM and event cost

`browser.Element` is an opaque value, without a public raw JavaScript escape.
`Element.On` returns an owned listener; an event reads individual fields only
when requested. Obtaining `Event.Target()` does not enumerate mouse, touch,
keyboard or controller data. Keep handles for stable DOM and suppress repeated
writes in the presentation layer when a value has not changed.

`browser.Markup` represents authored markup, not untrusted user text. Use
`SetText` for arbitrary strings. Replacing markup changes descendant identity;
discard cached handles to those descendants before the next update.

## Asynchronous lifetimes

Create a `context.WithCancel` for the mounted engine and cancel it in `Dispose`.
Use that context for `Fetch`, context variants of clipboard/fullscreen and
`Desktop().WithContext(ctx)`. DOM listeners, timers, observers, socket callbacks
and audio nodes also have explicit owners. A callback already executing may
dispose its owner safely. Application callbacks must still check their own
state after an asynchronous completion before mutating UI.

Timers and observers clear application closures even when a custom host throws
during cancellation. Disposal can retry native cancellation. If a malformed
host constructor retains a callback and then throws without returning its
native handle, GoSX keeps an inert handler rather than releasing a function
that the host might call later; no application callback remains attached.

`GuardRequests` is an optional path-based request policy. The server page opts
in with `ctx.Runtime().RequireFeature("browser-services")`; the feature loader
installs that service before mounting engines. Other runtime/lite pages do not
fetch it. Its hot forwarding path stays in JavaScript and preserves native
arguments and receivers. Dispose the guard to remove only its own policy.
Telemetry opt-out drops queued events and prevents unload beacons.

## Presses that survive a redraw

A browser sends `click` only when a press ends on the element it began on. If
your app rewrites the markup of a control panel while a button is held, the
pressed element is gone, no click arrives, and the press does nothing.
`client/browser/press` names each control by a stable attribute instead:

```go
import "m31labs.dev/gosx/client/browser/press"

b := press.Bind(press.Options{
    Root:  browser.CurrentDocument().ByID("panel"), // rewrite its children, not Root
    Attrs: []string{"data-group", "data-call", "data-control"},
    Act: func(p press.Press) {
        if el, ok := p.Element(); ok { // the DOM element acted on
            handle(p.Key, el)          // one call per press
        }
    },
})
defer b.Dispose()
```

`Attrs` lists the identifying attributes in priority order; a control's key is
the first one it carries, as `attr=value`. `Selector` (default `button`) picks
the pressable element. `Act` runs once per press:

- Pointer down records the key. Pointer up, when a redraw replaced the pressed
  element, acts on the element that now carries the key, if the pointer is
  within `Slack` pixels (default 12) of where it went down or is on the
  replacement. `Press.Replaced` is true.
- If the element survived, pointer up does nothing and the browser's click acts,
  so one press is one action. A click the browser still sends for a press the
  release already acted on is dropped (within `EchoWindow`, default 500 ms).
- Release away from the control, a disabled replacement, or `pointercancel`
  means no action. Each pointer is tracked on its own, so two fingers on two
  buttons give two actions.

`Press.Element` returns the DOM element the press acted on (after a redraw,
the replacement); it returns false for a control that did not come from `Bind`.

`Root` must outlive the redraws: rewrite the markup inside `Root`, never `Root`
itself. The binding finds the replacement by searching `Root`, and it listens
for click on `Root`, so a replaced `Root` loses both. The binding listens on the window, so
a release still arrives after the pressed element left the page, and it never
captures the pointer. The decision logic is `press.Tracker`, which takes any
type that implements `press.Control` and can be tested without a browser.

## Files the viewer keeps or brings

`SaveFile` hands the viewer a file, for example a saved replay or a bug
report. The browser downloads the bytes under the name you give; where the
file goes, and whether the browser asks first, is the browser's choice.

```go
data, _ := json.Marshal(clip)
if err := browser.SaveFile("play-12.json", "application/json", data); err != nil {
	browser.LogError(err.Error())
}
```

`OpenFile` shows the browser's file picker and reads the chosen file whole.
Call it in reaction to a click or a key press: a browser opens the picker only
while a user gesture holds, and it does not count a controller's button as one.
`done` runs on its own goroutine, so hand the file to your frame loop instead of
drawing from it. Closing the picker gives `browser.ErrNoFile`; a file over
`FileRequest.MaxBytes` (64 MiB by default) gives `browser.ErrFileTooLarge` and
is not read. `OpenFileContext` gives up when its context ends.

```go
opened := make(chan browser.File, 1)
browser.OpenFile(browser.FileRequest{Accept: ".json"}, func(file browser.File, err error) {
	if err == nil {
		opened <- file
	}
})
// In the frame loop:
select {
case file := <-opened:
	load(file.Data)
default:
}
```

Neither call runs Go code inside a call into JavaScript: the picker's listeners
are a promise's native resolve function, and the download link is detached, so
no page listener sees its click. Native builds return an error.

## Go callbacks and calls into JavaScript

Some browser calls run callbacks before they return. `dispatchEvent`, `focus`,
`click` and `AbortController.abort` run listeners, `new Promise(executor)` runs
its executor, and a write to the shared signal store runs every subscriber.
When the callback is a Go function made with `js.FuncOf`, the Go runtime enters
Go while the call from Go into JavaScript is still on the stack. This is a
nested entry.

A nested entry can stop the program, however many goroutines make them. Go's
js/wasm runtime keeps the entries that are in progress on one stack, and each
entry allocates its record before it pushes it. If that allocation pauses the
entry, because it starts the first garbage collection of the process, another
goroutine can run first. A nested entry then goes onto the stack first and the
paused entry on top of it, against the order of the calls on the JavaScript
stack. The runtime resumes the wrong goroutine, and the program stops, usually
with `fatal error: traceback did not unwind completely`. The paused entry can be
any timer, event or promise callback. A program in which a single goroutine made
every nested entry stopped in 19 of 256 runs (`new Promise` with a Go executor)
and 46 of 256 runs (`dispatchEvent` with a Go listener) on go1.26.0, and in 14
and 31 of 256 runs on go1.26.10; the same programs with a native executor or
listener stopped in none. Keeping such calls on one goroutine does not prevent
it. The failure depends on the build and on timing, so a program can pass its
tests and still fail for a user.

GoSX keeps Go out of these calls:

- The waits in `Fetch`, `Context.Navigate`, the `Scene3D` calls and the context
  variants of clipboard and fullscreen do not nest. Their Go handlers only
  signal a channel, and the browser runs them after the call has returned.
  `jsutil.NewPromiseWithResolvers` gives your own code a pending Promise without
  a Go executor.
- Go listeners added with `On`, Go subscribers added with `SubscribeSignal`
  (and so `ServeCalls`), and the netplay link's callbacks are
  `jsutil.Callback`s. When Go itself starts a call that makes the browser run
  them, they only record the call, and Go runs them after the JavaScript call
  has returned and before the Go function returns. These are the calls:
  `Element.Dispatch`, `Focus`, `Blur` and `Click`; `Element.CheckValidity` and
  `ReportValidity`, which fire `invalid` on each invalid control (and
  `ReportValidity` then focuses the first one); `Element.Remove`, and
  `SetText` and `ReplaceMarkup`, which remove the element's children (in Chrome
  for Testing 156, removing the node that has focus, or an ancestor of it, fires
  `blur` and `focusout` before the call returns; Firefox 146 and WebKit 26 fire
  neither); `DispatchResize`, `DispatchError`, `browser.Navigate` and
  `browser.Reload` (a navigation to a fragment of the current page fires
  `popstate` before it returns, and on a GoSX page the page's handler then
  dispatches `gosx:popstate`, `gosx:navigation:state` and `gosx:navigate` in the
  same call; a navigation to another document, and a reload, fire
  `beforeunload` before they return in Chrome and Firefox); `Context.Emit`, `Context.Navigate` (the page's `navigate` dispatches
  `gosx:navigation:state` before it first waits, and a same-document navigation
  also dispatches `gosx:navigate`), `Context.SetSignal`, `SetSignals`,
  `SetChangedSignals`, the main-thread batches of a `View`, the replay of the
  current value that `ServeCalls` asks for when it subscribes, and the netplay
  link's `Open` and `Signal`.

What this changes for your code:

- A Go listener of a dispatch that Go starts runs after the browser has
  delivered the event to every listener, page scripts included, in the order the
  browser called them. `PreventDefault`, `StopPropagation` and
  `StopImmediatePropagation` come too late to change that dispatch: a Go
  listener cannot cancel the click that `Click` performs. `Event.CurrentTarget`
  still names the element the listener is attached to. An event that the page
  raises, such as a user's click, still reaches a Go listener inside the
  browser's own dispatch, and the listener can cancel it.
- The same holds for every event that the browser or page code raises while Go
  is inside one of these calls, not only for the event that Go dispatches. A Go
  listener cannot cancel the default action of such an event. `Click` on a
  submit button submits its form, whatever a Go `submit` listener does, and so
  does a `requestSubmit` that a page script makes in reaction to `SetSignal` or
  `Emit`. In Chrome for Testing 156, a form whose Go `submit` listener called
  `PreventDefault` loaded its target frame once after `Click()` on its submit
  button and once after a `requestSubmit` made during `SetSignal`; the same
  `requestSubmit` started by a page timer loaded it zero times, because the Go
  listener cancelled it. `ReportValidity` reports the problem to the user (and
  focuses the first invalid control), whatever a Go `invalid` listener does,
  because the browser decides when it has delivered the events. A GoSX page
  starts its soft navigation when `browser.Navigate` to a fragment fires
  `popstate`, whatever a Go `gosx:popstate` listener does; that event is
  cancelable so that an application can claim a history entry, and a Go listener
  still claims the entries that the user's Back and Forward buttons make. To let
  Go code decide whether a form submits, whether the report appears or whether
  the page navigates, call that code directly instead of making the call.
- A Go `beforeunload` listener cannot stop a navigation that `browser.Navigate`
  starts to another document, or a `browser.Reload`, in Chrome and Firefox: the
  browser fires the event before the call returns, and the Go listener runs
  after it (WebKit fires the event later). The listener can still stop a
  navigation that the user starts. Run the unsaved-changes check in Go before
  you call `Navigate` or `Reload`.
- When the target is inside a shadow tree, `Event.Target` and
  `Event.RelatedTarget` may not name what they named during the dispatch. If the
  event's path ended inside a shadow tree, that is, the event never reached the
  document, the browser clears both after the dispatch, and a cleared one is an
  invalid `Element`. That is the case for an event that
  is not composed, such as every event that `Element.Dispatch` creates, and for a
  focus change between two elements of the same shadow tree (also between a
  shadow tree and one nested in it). Otherwise the browser leaves them as seen
  from the document: `Target` names the outermost shadow host, and
  `RelatedTarget` names the related element, or its outermost shadow host if it
  is inside a shadow tree. `Event.CurrentTarget` still names the element the
  listener is attached to. Chrome for Testing 156 behaves this way, and a
  Playwright probe of Firefox 146 and WebKit 26 gave the same targets; Safari
  itself was not tested.
- A Go `blur` or `focusout` listener that a removal triggers runs after the
  removal. In Chrome for Testing 156, a page listener of the same event ran
  before it and saw the element in the document; the Go listener sees an element
  that is out of the document (`Connected` reports false; `Parent` is invalid
  only if the removed node is the element itself), with its state intact, such
  as the value of a text field. Firefox 146 and WebKit 26 fire no `blur` or
  `focusout` on a removal, so no Go listener runs there. Save an inline edit
  before you remove its row, or call `Blur` first (`Blur` is covered), instead
  of relying on a `blur` listener.
- On the main thread, a Go subscriber of a shared signal that Go writes runs
  after the page's other subscribers of that write, and sees the whole batch. A
  subscriber that writes another signal has that write's subscribers finish
  before its own write returns, as before. In a worker, a write goes to the page
  as a message, and Go subscribers run later, when the page sends the value
  back.
- A Go listener that an earlier Go listener disposes during the same dispatch
  does not run, as in the browser. Go listeners that dispatch another event see
  that event's listeners finish before they continue.

Use `jsutil.NewCallback` where you would use `js.FuncOf` for a listener,
subscriber or notification that JavaScript may call while Go is inside a call,
and make that call with `jsutil.Call` instead of `js.Value.Call`. A function made
with `js.FuncOf`, and a `dispatchEvent`, `focus` or `click` made with
`js.Value.Call`, still nest when Go listeners are attached. Where you can, call
the Go consumers directly and dispatch the DOM event only for page scripts.

Other `browser` calls can also make the browser run listeners before they
return, and they are not covered. In Chrome for Testing 156, `Element.Append`
and `InsertBefore` do so when they move the focused element (`blur` and
`focusout`) or insert an iframe (`load`), `AppendMarkup` does so for an iframe
(`load`), and `SetHidden` does so for the focused element (`blur` and
`focusout`), and so does `SetAttr` with the name `hidden`. A Go listener of such an event runs inside the call. Call `Blur` on
the focused element before you move or hide it: `Blur` is covered, and nothing
is left to blur later. The other methods of the package were not checked against
this list.

`jsutil.DocumentContext` does not nest either. The browser aborts the document
signal inside the call that starts a navigation, and Go starts one with
`Context.Navigate` or with a `location.assign` call through `syscall/js`. The
context listens with a native function and cancels from a goroutine. It ends a
few microtasks after the abort, once the call that started the navigation has
returned, and not inside that call. So after Go starts a navigation, a request
that Go starts before the program next returns to JavaScript passes the
`Fetch` check of the context and goes out; the browser aborts it a moment later.
To refuse such a request, call `DocumentContext` again right before it: it reads
the signal at once, so a call made after the abort returns a context that is
already canceled.

Go's standard library nests in a browser too. A write to `os.Stdout` or
`os.Stderr`, which includes `fmt.Println` and the `log` package, makes
`wasm_exec.js` call a Go callback before its `fs.write` returns. In Chrome for
Testing 156 with the `wasm_exec.js` of go1.26.0, each write was one nested entry;
Node's host calls the callback later and shows none. GoSX cannot change that.
`browser.LogError` calls `console.error` without a Go callback.

Not covered: the island runtime built with TinyGo has its own scheduler. The
evidence above is for the standard Go toolchain, and the focus and click host
operations of the TinyGo runtime were not tested. The `examples/*-spike`
programs keep their own Go Promise executors.

## Retained instance streaming

Mount geometry and materials with ordinary typed scene commands. A
`scene.StreamWriter` updates an existing primitive batch. Call `Prepare`
before a group of writes; it finds the current renderer handle and loads the
shared codec if needed. Until ready, keep the normal declaration fallback.

`Apply` encodes into retained Go storage and copies into retained JavaScript
storage. The renderer consumes the view synchronously; a subsequent call may
overwrite it safely. `Apply` performs no DOM lookup or JSON conversion.
It rejects reentrant writes, which could otherwise corrupt an active view.
For skinned animation, use the existing typed `PoseFrame`/`MotionFrame` paths.
To pose a skinned model from your own simulation clock, see
[sampled clip frames](scene3d-clip-frames.md).

For host-written Selena data textures (spectra, scope traces, lookup
tables), see [data textures](scene3d-selena.md#data-textures);
`scene.TextureWriter` uses the same binary path.

`InstanceStreamFrame.Encode()` returns an independently owned byte slice.
`EncodeInto(dst)` may alias `dst`; its bytes are valid until that storage is
reused. The shared codec can be preloaded without invisible warm-up actors.

Use `InstanceStreamTransform` for a fixed count of matrices. For changing
counts and colors, pack an `InstanceStreamTransformColor` snapshot in Go:

```go
frame := scene.InstanceStreamFrame{BatchID: "sparks", Revision: nextRevision}
frame.SetTransformColors([]scene.InstanceTransformColor{{
    Transform: [16]float32{1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 2, 3, 4, 1},
    Color: [4]float32{1, .25, 0, 1}, // normalized RGBA, multiplied by material
}})
applied, err := writer.Apply(frame)
```

Retain the frame to reuse its packing storage. Matrices are local to the
declared parent; colors are finite normalized RGBA floats, as on the numeric
runtime color path. Use CSS channel values divided by 255; for `#808080`, each RGB channel is `128.0/255`.
The snapshot publishes count, transforms and colors together; source arrays
may be reused when `Apply` returns. A zero count hides the instances while
keeping the declaration available for re-growth. Indices remain positional.
Geometry, materials, parent and custom attributes remain declared; changes
to those fields, including attributes tied to new membership, require a
normal declaration. A removed batch rejects streams. Re-declaring batches
starts a new revision lifetime and drops frames queued during codec loading.
Until `Prepare` succeeds or when `Apply` returns false, retain the normal
declaration fallback. Skinned models continue to use `PoseFrame`.

### Massive instancing: quantized TRS streams

A batch of tens of thousands of moving instances can use
`InstanceStreamQuantizedTRS` (kind 3). Each instance is 20 bytes on the wire,
against 64 for `InstanceStreamTransform` and 80 for `InstanceStreamTransformColor`:

| Field | Encoding |
| --- | --- |
| Position | 16 bits per axis, fixed point inside one stream-level cell (origin and step per axis) |
| Rotation | smallest-three quaternion, 10 bits per component and a 2-bit index |
| Scale | three float16 values |
| Color | RGBA, 8 bits per channel |

```go
frame := scene.InstanceStreamFrame{BatchID: "swarm", Revision: nextRevision}
err := frame.SetQuantizedTRS([]scene.InstanceTRS{{
    Position: [3]float32{12, 0.5, -4},
    Rotation: [4]float32{0, 0.38, 0, 0.92}, // x, y, z, w; normalized for you
    Scale:    [3]float32{0.3, 0.3, 0.3},
    Color:    [4]float32{1, 0.5, 0.2, 1},
}})
applied, err := writer.Apply(frame)
```

`SetQuantizedTRS` fits the cell to the positions of that frame, so it follows
a moving swarm. It rounds each step up, so the largest position never falls off
the lattice. The error bounds, pinned by `scene/instance_stream_quant_test.go`:

- position: at most half a step per axis (the step is the cell extent divided by
  65,535, so a 100-metre cell resolves about 0.8 mm);
- rotation: at most 5e-3 radians (0.29 degrees; random rotations peak near
  0.19 degrees);
- scale: at most 2^-11 relative, for magnitudes from 2^-14 to 65,504;
- color: at most half of 1/255.

Count semantics match `InstanceStreamTransformColor`: each frame replaces the
count, poses and colors, and a zero count hides the batch. Use it where a
batch is large and 0.2-degree rotation steps are invisible; keep
`InstanceStreamTransformColor` for batches that need exact float matrices
(shear, non-uniform parent scale, exact picking).

On WebGPU with `Props.GPUDriven`, the GPU-driven instancing host keeps the
packed records in a 24-byte-per-instance buffer (five wire words and a mesh
index) instead of the 96-byte record, and expands them in WGSL: one `fma` per
position axis, the quaternion to a matrix, float16 scale and unorm color. The
cull kernel and the draw shaders read the same expansion, so shadows and
culling see the same poses. The host picks one record layout per frame from the
first eligible batch. If that batch is not quantized, quantized batches are
expanded to matrices.

Everywhere else the batch falls back to Kind 0 behaviour on the CPU. WebGL2,
classic WebGPU draws, picking, level-of-detail batches, batches with a
`parentNode`, a transform ring or a mirrored instance read `transforms` and
`colors`, which expand the packed words to matrices once per revision.
`window.__gosx_scene3d_quantized_cpu_expansions` counts those expansions; it
stays at zero while the GPU host owns the batch. `InstanceBatch` does not
stream kind 3; build the frames with `SetQuantizedTRS`.

## Build only the application module

Configure standard Go/WASM packages in `gosx.config.json`:

```json
{"build":{"goWASM":{"client":"./client"}}}
```

```sh
gosx build --go-wasm-only --output dist/go-wasm .
```

This emits a manifest, hashed WASM with Brotli/gzip siblings, and a loader from
the project's standard Go toolchain. It runs no hooks, component discovery,
server build or runtime compiler. Consume the manifest instead of guessing
hashed paths, and use the matching loader. Full `gosx build` includes
the same module pipeline alongside the rest of the application build.
