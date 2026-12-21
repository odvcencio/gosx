module m31labs.dev/gosx/examples/native-webgpu

go 1.26

require golang.org/x/sys v0.47.0

require (
	github.com/andybalholm/brotli v1.2.2 // indirect
	github.com/go-webgpu/goffi v0.6.8 // indirect
	github.com/go-webgpu/webgpu v0.5.5 // indirect
	github.com/gogpu/gpucontext v0.32.1 // indirect
	github.com/odvcencio/gotreesitter v1.0.0-rc.2.0.20261206233540-b2a69f5a301a // indirect
	github.com/rivo/uniseg v0.4.7 // indirect
	golang.org/x/image v0.38.0 // indirect
	golang.org/x/net v0.52.0 // indirect
	m31labs.dev/prism v0.1.3 // indirect
	m31labs.dev/selena v0.10.1-0.20261221023211-92bc2cf30711 // indirect
)

require (
	github.com/gogpu/gputypes v0.9.2
	github.com/gogpu/naga v0.22.8
	github.com/gogpu/wgpu v0.35.7
	m31labs.dev/gosx v0.25.2
)

replace m31labs.dev/gosx => ../..
