//go:build go1.28 && gosx_simd && goexperiment.simdstable

package matmul

import "simd/archsimd"

// available reports whether this processor has AVX, which Float32x4 needs.
var available = archsimd.X86.AVX()
