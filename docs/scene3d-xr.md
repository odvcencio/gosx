# WebXR with Scene3D

Scene3D’s WebXR helper connects a WebGL2 context to an immersive session. Your application supplies a draw callback for each eye.

## Load the helper

Load the XR feature chunk before the user presses the button. Replace the URL with the generated XR chunk URL for your build. The generated runtime exposes the loader and XR API on `window`.

```js
async function loadXR() {
  await window.__gosx_scene3d_api.ensureLazyChunkLoaded("xr", {
    resolveChunk: () => "/gosx/bootstrap-feature-scene3d-xr.js",
    throwOnError: true,
  });
}
```

Call `loadXR()` during page setup. Enable your session button after the promise resolves.

## Start a session from a gesture

Call `startSession` directly in a click handler while the browser recognizes the user gesture. Your `renderView` callback receives each eye’s viewport, view matrix and projection matrix.

```js
const canvas = document.querySelector("canvas");
const gl = canvas.getContext("webgl2");
let xrHandle;

async function enterXR() {
  try {
    xrHandle = await window.__gosx_scene3d_xr_api.startSession({
      gl,
      mode: "immersive-vr",
      referenceSpaceType: "local-floor",
      renderView(view) {
        // The helper binds the XR framebuffer and sets this eye's viewport.
        // Draw your scene using view.viewMatrix and view.projectionMatrix.
        drawScene(gl, {
          view: view.viewMatrix,
          projection: view.projectionMatrix,
          eye: view.eye,
        });
      },
      onEnd() {
        xrHandle = undefined;
        showXRButton();
      },
      onError(error) {
        console.error("WebXR rendering failed", error);
      },
    });
    hideXRButton();
  } catch (error) {
    console.error("Could not start WebXR", error);
  }
}

document.querySelector("#enter-xr").addEventListener("click", enterXR);
```

The helper binds the XR framebuffer and sets the viewport and scissor for each view. Use the supplied matrices for each draw. It restores the previous framebuffer, viewport and scissor settings afterward. Call `await xrHandle.end()` to leave XR. `onEnd` also runs when a user exits through their headset.

Use a secure context such as HTTPS or localhost. Handle session rejection and keep the regular view available for browsers or devices that lack your requested immersive mode.
