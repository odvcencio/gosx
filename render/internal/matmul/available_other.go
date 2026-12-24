//go:build go1.28 && gosx_simd && goexperiment.simdstable && (arm64 || wasm)

package matmul

// available is true: every arm64 processor has 128-bit vectors, and a WebAssembly
// runtime without them refuses to load the module.
const available = true
