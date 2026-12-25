module m31labs.dev/gosx/examples/native-webgpu

go 1.26.0

toolchain go1.26.12

require (
	github.com/andybalholm/brotli v1.2.7 // indirect
	github.com/chromedp/cdproto v0.0.0-20260321001828-e3e3800016bc // indirect
	github.com/chromedp/chromedp v0.15.1 // indirect
	github.com/chromedp/sysutil v1.1.0 // indirect
	github.com/go-json-experiment/json v0.0.0-20260214004413-d219187c3433 // indirect
	github.com/go-webgpu/goffi v0.6.8 // indirect
	github.com/go-webgpu/webgpu v0.5.5 // indirect
	github.com/gobwas/httphead v0.1.0 // indirect
	github.com/gobwas/ws v1.5.0 // indirect
	github.com/gogpu/gpucontext v0.32.1 // indirect
	github.com/gogpu/gputypes v0.9.2 // indirect
	github.com/gogpu/naga v0.22.8 // indirect
	github.com/gogpu/wgpu v0.35.7 // indirect
	github.com/odvcencio/gotreesitter v1.0.0-rc.4.0.20261224103712-af445dde67b2 // indirect
	github.com/rivo/uniseg v0.4.7 // indirect
	golang.org/x/image v0.45.0 // indirect
	golang.org/x/net v0.64.0 // indirect
	golang.org/x/sys v0.50.0 // indirect
	m31labs.dev/prism v0.1.3 // indirect
	m31labs.dev/selena v0.10.1-0.20261221173005-13b0713d329d // indirect
)

require (
	m31labs.dev/gosx v0.62.0
	m31labs.dev/gosx/render/gpu/native v0.0.0
)

replace (
	m31labs.dev/gosx => ../..
	m31labs.dev/gosx/render/gpu/native => ../../render/gpu/native
)
