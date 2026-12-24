//go:build !go1.28 || !gosx_simd || !goexperiment.simdstable || !(amd64 || arm64 || wasm)

package matmul

// Mat4 sets dst to a times b. The matrices are column-major. dst may be a or b.
func Mat4(dst, a, b *[16]float32) { mulScalar(dst, a, b) }

// Each replaces every whole matrix in ms with a times that matrix. It rounds
// each matrix to float32 first.
func Each(a *[16]float32, ms []float64) { eachScalar(a, ms) }
