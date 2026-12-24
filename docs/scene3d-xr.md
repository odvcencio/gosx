# WebXR with Scene3D

A Scene3D scene can be viewed in a headset with one setting. You write no drawing code.

```go
scene.Props{
	Width:  960,
	Height: 540,
	XR:     &scene.XR{},
	// camera, objects, lights ...
}
```

The page shows an **Enter VR** button when the browser reports that the device supports the session. The button starts the session from your click, and reads **Exit XR** while it runs. Devices without WebXR see the ordinary scene and no button.

WebXR needs a secure context: HTTPS or `localhost`.

## Settings

```go
XR: &scene.XR{
	Mode:             scene.XRImmersiveVR,          // or scene.XRImmersiveAR
	ReferenceSpace:   scene.XRLocalFloor,           // XRLocal, XRBoundedFloor, XRUnbounded
	OptionalFeatures: []string{"hand-tracking"},
	EnterLabel:       "View in headset",
	ExitLabel:        "Back to the page",
},
```

| Field | Default | Notes |
| --- | --- | --- |
| `Mode` | `immersive-vr` | For AR, use a transparent background and `CanvasAlpha`. |
| `ReferenceSpace` | `local-floor` | A device without it falls back to `local-floor`, then `local`. |
| `RequiredFeatures`, `OptionalFeatures` | none | WebXR feature descriptors. A missing required feature stops the session. |
| `EnterLabel`, `ExitLabel` | `Enter VR` or `Enter AR`, `Exit XR` | Button text. |
| `Foveation` | 1 | 0 to 1, where the device supports fixed foveation. |
| `FramebufferScale` | device default | Resolution of the eye buffers. |

## What happens in the headset

- A WebGPU page in a browser that cannot run a WebGPU session (no `XRGPUBinding`) moves to WebGL2 before the button appears. The button stays hidden only when neither renderer can present.
- A page with `XR` downloads a small script that checks for headset support. The session code is a second script, downloaded only where the device supports the session, before the button appears.
- The headset starts at the scene camera, facing the way the camera faces. Looking up, down and around is up to the user. One scene unit is one meter.
- The session drives the scene's frames. Simulation, particles, animation and shadows run once per frame, and each eye draws the result. The page's frame loop returns when the session ends.
- A controller trigger or a hand pinch is a select. It runs the same pick handlers and publishes the same signals as a click. A tracked controller also hovers.

## What a session does not draw

What is skipped depends on the renderer:

| Renderer | Skipped in a session |
| --- | --- |
| WebGL2 | post-processing, planar and screen reflections, screen-space transmission (glass uses the environment instead), soft particle edges (particles stay hard-edged) |
| WebGPU | temporal anti-aliasing and motion blur |

Labels, sprites and HTML overlays are page elements and do not appear in the headset on either renderer.

While the session runs, the scene element lists what was skipped in `data-gosx-scene3d-dropped`, and the runtime reports a `renderer-feature-gap` event for each item.

## Scene element attributes

| Attribute | Value |
| --- | --- |
| `data-gosx-scene3d-xr` | `ready` or `presenting`; absent without headset support |
| `data-gosx-scene3d-xr-visibility` | the session's visibility state after it changes |
| `data-gosx-scene3d-xr-error` | why the last session did not start |

## Drawing the eyes yourself

A TypeScript page that does its own drawing can use the lower-level adapter. Load the `xr` chunk before the click, then call `startSession` inside the click handler.

```ts
type XRView = {
  eye: string;
  viewport: { x: number; y: number; width: number; height: number };
  viewMatrix: Float32Array;
  projectionMatrix: Float32Array;
};

const gl = document.querySelector("canvas")!.getContext("webgl2")!;
const api = (window as any).__gosx_scene3d_xr_api;

document.querySelector("#enter-xr")!.addEventListener("click", async () => {
  const xr = await api.startSession({
    gl,
    referenceSpaceType: "local-floor",
    renderView(view: XRView) {
      // The XR framebuffer is bound, with this eye's viewport and scissor.
      draw(gl, view.viewMatrix, view.projectionMatrix);
    },
    onEnd: () => console.log("session ended"),
    onError: (error: unknown) => console.error(error),
  });
  // Later: await xr.end();
});
```

To enter a session for a mounted scene from your own control, pass the scene element to `enter`, again inside a click handler:

```ts
const mount = document.querySelector<HTMLElement>("[data-gosx-scene3d]")!;
await (window as any).__gosx_scene3d_xr_api.enter(mount, { mode: "immersive-vr" });
```

The `xr` chunk is loaded on pages whose scene sets `XR`.
