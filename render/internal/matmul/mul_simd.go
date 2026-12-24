//go:build go1.28 && gosx_simd && goexperiment.simdstable && (amd64 || arm64 || wasm)

package matmul

import "simd/archsimd"

// Mat4 sets dst to a times b. The matrices are column-major. dst may be a or b.
func Mat4(dst, a, b *[16]float32) {
	if !available {
		mulScalar(dst, a, b)
		return
	}
	columns := load(a)
	c0 := columns.times(b[0], b[1], b[2], b[3])
	c1 := columns.times(b[4], b[5], b[6], b[7])
	c2 := columns.times(b[8], b[9], b[10], b[11])
	c3 := columns.times(b[12], b[13], b[14], b[15])
	c0.StoreArray((*[4]float32)(dst[0:]))
	c1.StoreArray((*[4]float32)(dst[4:]))
	c2.StoreArray((*[4]float32)(dst[8:]))
	c3.StoreArray((*[4]float32)(dst[12:]))
}

// Each replaces every whole matrix in ms with a times that matrix. It rounds
// each matrix to float32 first.
func Each(a *[16]float32, ms []float64) {
	if !available {
		eachScalar(a, ms)
		return
	}
	columns := load(a)
	for ms = ms[:len(ms)/16*16]; len(ms) >= 4; ms = ms[4:] {
		m := (*[4]float64)(ms)
		c := columns.times(float32(m[0]), float32(m[1]), float32(m[2]), float32(m[3]))
		c.ConvertToFloat64().StoreArray((*[2]float64)(m[0:]))
		c.HiToLo().ConvertToFloat64().StoreArray((*[2]float64)(m[2:]))
	}
}

// matrix holds the four columns of a matrix.
type matrix struct{ c0, c1, c2, c3 archsimd.Float32x4 }

func load(a *[16]float32) matrix {
	return matrix{
		archsimd.LoadFloat32x4Array((*[4]float32)(a[0:])),
		archsimd.LoadFloat32x4Array((*[4]float32)(a[4:])),
		archsimd.LoadFloat32x4Array((*[4]float32)(a[8:])),
		archsimd.LoadFloat32x4Array((*[4]float32)(a[12:])),
	}
}

// times multiplies the matrix by one column. It starts from zero because the
// plain Go version does: that turns a sum of negative zeros into zero.
func (m matrix) times(x, y, z, w float32) archsimd.Float32x4 {
	var zero archsimd.Float32x4
	return zero.Add(m.c0.Mul(archsimd.BroadcastFloat32x4(x))).
		Add(m.c1.Mul(archsimd.BroadcastFloat32x4(y))).
		Add(m.c2.Mul(archsimd.BroadcastFloat32x4(z))).
		Add(m.c3.Mul(archsimd.BroadcastFloat32x4(w)))
}
