module m31labs.dev/gosx/desktop/nativegpu

go 1.26.0

toolchain go1.26.12

require (
	github.com/andybalholm/brotli v1.2.7
	github.com/go-webgpu/goffi v0.6.8
	github.com/gogpu/gputypes v0.9.2
	github.com/gogpu/wgpu v0.35.7
	golang.org/x/image v0.49.0
	golang.org/x/sys v0.51.0
	m31labs.dev/gosx v0.69.1
)

require (
	github.com/go-webgpu/webgpu v0.5.5 // indirect
	github.com/gogpu/gpucontext v0.32.1 // indirect
	github.com/gogpu/naga v0.22.8 // indirect
	github.com/rivo/uniseg v0.4.7 // indirect
	golang.org/x/text v0.45.0 // indirect
)

replace m31labs.dev/gosx => ../..
