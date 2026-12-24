// Package matmul multiplies the 4x4 float32 matrices of the native renderer.
//
// The default build uses plain Go. A build with -tags gosx_simd and Go 1.28 or
// later uses the simd/archsimd package on amd64, arm64 and wasm. Both give the
// same bits: neither fuses a multiply with an add, and both add in one order.
package matmul

// mulScalar sets dst to a times b. The matrices are column-major. dst may be a
// or b.
func mulScalar(dst, a, b *[16]float32) {
	var out [16]float32
	for col := 0; col < 4; col++ {
		b0, b1, b2, b3 := b[col*4], b[col*4+1], b[col*4+2], b[col*4+3]
		for row := 0; row < 4; row++ {
			// The conversions keep the compiler from fusing a product into the sum.
			sum := 0 + float32(a[row]*b0)
			sum += float32(a[4+row] * b1)
			sum += float32(a[8+row] * b2)
			sum += float32(a[12+row] * b3)
			out[col*4+row] = sum
		}
	}
	*dst = out
}

// eachScalar replaces every whole matrix in ms with a times that matrix.
func eachScalar(a *[16]float32, ms []float64) {
	for ; len(ms) >= 16; ms = ms[16:] {
		m := (*[16]float64)(ms)
		var b [16]float32
		for i, v := range m {
			b[i] = float32(v)
		}
		mulScalar(&b, a, &b)
		for i, v := range b {
			m[i] = float64(v)
		}
	}
}
