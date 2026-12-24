# Native and browser Scene3D comparison

Renders one typed Scene3D fixture twice and compares the pictures: once in a
native window on the system's own graphics API, and once in a browser with
WebGPU.

| System | Native graphics API | Window |
| --- | --- | --- |
| Windows (amd64, arm64) | Direct3D 12 | Win32 |
| Linux (amd64, arm64) | Vulkan | X11, or XWayland on a Wayland desktop |
| macOS (Apple silicon; Intel tested only on GitHub's virtual Mac) | Metal | AppKit |

The native profile passes the lowered SceneIR to `render/bundle.Renderer`,
which draws through [`render/gpu/native`](../../render/gpu/native). The browser
profile runs GoSX's browser Scene3D renderer. Each profile prints a SHA-256
digest of the scene payload, and the comparison fails unless the digests match.

- `basic` draws three overlapping solid-color meshes.
- `textured` draws a tiled floor and five objects with three inline PNG
  albedo maps. A directional light casts shadows onto the floor and objects.

Both use ACES at exposure 1, explicit environment lighting, FXAA and an sRGB
target of 640 × 360 pixels.

## Open the scene

Run from this directory. No C compiler is needed.

```sh
GOWORK=off CGO_ENABLED=0 go run . -fixture textured
```

The program refuses to start on a software graphics driver, because it would be
slow with no warning. Add `-allow-cpu` to accept one. `-smoke` checks the
window: it presents, resizes, minimizes, restores and exits.

## Compare with Chrome

From the repository root, with Chrome or Chromium installed:

```sh
scripts/test-native-scene-parity.sh
```

On a machine with no GPU:

```sh
NATIVE_ARGS=-allow-cpu BROWSER_ARGS=-software scripts/test-native-scene-parity.sh
```

Set `CHROME_PATH` to choose the browser. The
[Native Scene3D parity workflow](../../.github/workflows/native-scene-parity.yml)
runs this script on hosted Linux, macOS and Windows runners.

| Fixture | Changed pixels at tolerance 2 | Mean channel delta | Shadow checks |
| --- | ---: | ---: | --- |
| Basic | ≤200 | ≤0.40 | |
| Textured | ≤14,500 | ≤1.10 (Windows ≤1.15) | ≥6,000 changed per renderer and ≤500 mask disagreements |

Both fixtures also require identical pixel hashes from each renderer across two
independent launches.

Each comparison creates a new directory with both pictures, the profile logs, a
diff image and a JSON report. `-shadow-control` captures the fixture again with
shadow casting off, and fails if either renderer shows no shadow. The shadow
mask counts pixels that changed when shadows were disabled:
`-min-shadow-changed` sets its minimum area, and `-max-shadow-disagreement`
limits how many pixels appear in just one mask. `-tolerance`, `-max-changed` and
`-max-mean` set the other limits.

The native profile renders the captured frame into a readable texture and
copies it to the window. The browser profile exports its canvas in the first
complete-frame callback. Neither depends on window position or desktop scaling.

## Compare with WebView2 on a Windows GPU

The [Windows Scene3D parity workflow](../../.github/workflows/windows-scene-parity.yml)
runs the [PowerShell gate](../../scripts/test-desktop-scene-parity.ps1) on pushes
to `main` and manual runs. It uses the WebView2 profile (build tag
`scene_webview`) in place of Chrome. Set the repository variable
`SCENE3D_WINDOWS_GPU_RUNNER` to the label of an interactive Windows x64 runner
with a hardware Direct3D 12 adapter and the WebView2 Evergreen runtime.

Its limits are the same as above, except that `basic` allows 20 changed pixels
and a mean of 0.15. Set `SCENE3D_WINDOWS_ENFORCE_BUDGETS=false` in CI, or pass
`-MeasureOnly` locally, to skip the numeric limits.
