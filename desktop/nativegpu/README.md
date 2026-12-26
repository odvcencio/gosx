# GoSX Native GPU Desktop (`m31labs.dev/gosx/desktop/nativegpu`)

Zero-WebView, `CGO_ENABLED=0` native GPU desktop stack for GoSX. This module is
nested so its GPU, font, and platform window dependencies stay isolated from the
core `m31labs.dev/gosx` module.

## Packages

- `displaylist` — GPU-neutral 2D drawing commands (rounded rects, gradients, drop
  and inset shadows, backdrop blur and filter fields, text runs, RGBA images,
  lines, rounded clips).
- `input` — platform-independent window/input events (including HiDPI `Scale`)
  and native GPU surface handles.
- `window` — zero-CGO native desktop windows using `goffi` (Linux X11, Windows
  Win32, macOS AppKit/`CAMetalLayer`), pure-Go Linux Wayland registry probe,
  clipboard, cursor shapes, and a deterministic headless window for tests and
  offscreen rendering.
- `compositor` — batched instanced `wgpu` (Vulkan/DX12/Metal) 2D compositor
  with `textlayout` glyph atlas, WOFF1 & WOFF2 decoding, two-pass separable
  `BackdropBlur`, `InsetShadow`, `Filter*`, HiDPI fractional scaling, and a
  pure-Go anti-aliased software fallback.
- `app` — minimal host loop wiring `window`, `compositor`, and `displaylist`.

## Cross-Platform `CGO_ENABLED=0` Support

Builds cleanly with `CGO_ENABLED=0` on:

- `linux/amd64` (X11 via `goffi`)
- `windows/amd64` (Win32 via `golang.org/x/sys/windows`)
- `darwin/arm64` (AppKit / `CAMetalLayer` via `goffi`)

## Working with This Module

Always run Go commands inside `desktop/nativegpu/` with `GOWORK=off`:

```sh
cd desktop/nativegpu
GOWORK=off go vet ./...
GOWORK=off go test -race -count=1 ./...
GOWORK=off CGO_ENABLED=0 GOOS=linux   GOARCH=amd64 go build ./...
GOWORK=off CGO_ENABLED=0 GOOS=windows GOARCH=amd64 go build ./...
GOWORK=off CGO_ENABLED=0 GOOS=darwin  GOARCH=arm64 go build ./...
```

Some `compositor` tests draw on a GPU, through Vulkan on Linux, and skip
themselves without one. Set `GOSX_REQUIRE_GPU=1` to make them fail instead, as CI
does. On a machine that has no graphics card, install Mesa's software driver
(`mesa-vulkan-drivers` on Debian and Ubuntu).

## Minimal Usage

```go
package main

import (
	"log"

	"m31labs.dev/gosx/desktop/nativegpu/app"
	"m31labs.dev/gosx/desktop/nativegpu/displaylist"
)

func main() {
	err := app.Run(app.Config{
		Title:  "Hello GoSX",
		Width:  800,
		Height: 600,
		Render: func(w, h int, scale float32) displaylist.Frame {
			b := displaylist.NewBuilder(w, h, scale, displaylist.RGBA(18, 22, 30, 255))
			b.FillRect(
				displaylist.Rect{X: 40, Y: 40, W: 240, H: 120},
				displaylist.UniformRadius(12),
				displaylist.RGBA(59, 130, 246, 255),
				0,
				displaylist.Color{},
				displaylist.Gradient{},
			)
			return b.Frame()
		},
	})
	if err != nil {
		log.Fatal(err)
	}
}
```
