# Native D3D12 and WebView2 Scene3D comparison

Both Windows amd64 profiles render the same typed Scene3D fixture at 640 × 360.
They print a SHA-256 digest of the scene payload, including the camera and
presentation settings. Both fixtures use ACES at exposure 1, explicit
environment lighting, and FXAA. WebView2 uses an sRGB canvas with one geometry
sample.

- `basic` draws three overlapping solid-color meshes.
- `textured` draws a tiled floor and five objects with three inline PNG
  albedo maps. A directional light casts shadows onto the floor and objects.

The native executable passes the lowered SceneIR to `render/bundle.Renderer`,
using GoGPU's D3D12 backend on a hardware adapter. WebView2 runs GoSX's browser
Scene3D renderer with WebGPU. The executable logs identify the backends and
print a matching scene digest when both use the same input.

The native fixture enables the production bundle's sRGB mode to match
WebView2's SDR color encoding. The comparison reports the remaining
differences in color, texture sampling, and shadows.

Build the profiles and comparison command from this directory.

```sh
GOWORK=off GOOS=windows GOARCH=amd64 CGO_ENABLED=0 go build -o scene-d3d12.exe .
GOWORK=off GOOS=windows GOARCH=amd64 CGO_ENABLED=0 go build -tags scene_webview -o scene-webview2.exe .
GOWORK=off GOOS=windows GOARCH=amd64 CGO_ENABLED=0 go build -o scene-compare.exe ./cmd/compare
```

For WebView2, install the Evergreen runtime and place the amd64
`WebView2Loader.dll` beside `scene-webview2.exe`. Pass the GoSX checkout or
runtime asset root as `-root`. Run the comparison on Windows.

```powershell
.\scene-compare.exe -root C:\src\gosx -fixture textured -repeat 2 -shadow-control
.\scene-compare.exe -root C:\src\gosx -fixture basic -repeat 2 -max-changed 20
```

Each invocation creates a new artifact directory under `-out`. It contains
both PNGs, renderer logs, a diff image, and a JSON report. The command verifies
the profiles reported the same fixture digest and rejects flat frames.
`-repeat` checks for identical pixel hashes across independent launches.
`-shadow-control` captures the same fixture again with shadow casting disabled
and writes a diff for each renderer. It fails if either renderer produces no
observable shadow change at the chosen tolerance. Set `-tolerance` for the
per-channel threshold and `-max-changed` to enforce a changed-pixel budget.
`-max-mean` also catches broad color drift. The shadow mask counts pixels
that changed when shadows were disabled. `-min-shadow-changed` sets its
minimum area per backend, and `-max-shadow-disagreement` limits how many
pixels appear in just one mask.

D3D12 renders the capture into a readable color target and copies the frame
to the swapchain. WebView2 exports its canvas in the first complete-frame
callback. Neither capture depends on window position or desktop scaling.

To compare saved frames separately, run the GoSX diff command.

```sh
gosx scene diff --json --tolerance 2 --out diff.png webview2.png d3d12.png
```

The standalone diff returns nonzero when it finds pixels outside the tolerance.
For a native window lifecycle check, run `scene-d3d12.exe -fixture textured -smoke`.

## Windows CI

The [Windows Scene3D parity workflow](../../.github/workflows/windows-scene-parity.yml)
runs the [PowerShell gate](../../scripts/test-desktop-scene-parity.ps1) on trusted
branch pushes and manual runs. Set the repository variable
`SCENE3D_WINDOWS_GPU_RUNNER` to the label of an interactive Windows x64 runner
with a hardware D3D12 adapter and the WebView2 Evergreen runtime. The script
builds the profiles and browser runtime from the checkout, verifies the
pinned SDK loader, and retains the captures and logs. CI records
measurements by default. Set
`SCENE3D_WINDOWS_ENFORCE_BUDGETS=true` after checking the candidate limits
below against repeated runs on the CI adapter. To record measurements
locally, pass `-MeasureOnly` to the PowerShell script.

| Fixture | Changed pixels at tolerance 2 | Mean channel delta | Shadow checks |
| --- | ---: | ---: | --- |
| Basic | ≤20 | ≤0.15 | |
| Textured | ≤14,500 | ≤1.10 | ≥6,000 changed per backend and ≤500 mask disagreements |

Both fixtures also require identical pixel hashes for each renderer across
two independent launches.
