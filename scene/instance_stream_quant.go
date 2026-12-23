//gosx:deterministic

package scene

import (
	"errors"
	"fmt"
	"math"

	"m31labs.dev/gosx/det"
)

// InstanceStreamQuantizedTRS wire record, five little-endian uint32 words per
// instance (20 bytes):
//
//	word 0  position x (bits 0-15), position y (bits 16-31)   uint16 lattice steps
//	word 1  position z (bits 0-15), scale x (bits 16-31)      float16
//	word 2  scale y (bits 0-15), scale z (bits 16-31)         float16
//	word 3  rotation: smallest-three quaternion, see below
//	word 4  color: r | g<<8 | b<<16 | a<<24                   unorm8
//
// Position: world = origin + q*step per axis, with the frame's InstanceCell.
// The encoder picks step = nextFloat32Up(extent/65535), so the cell's maximum
// corner always lands on lattice index <= 65535 (assetpipe/quantize uses the
// same rounding for the same reason). The round trip error is at most step/2
// per axis, plus the float32 rounding of the decode.
//
// Rotation: bits 0-1 are the index (0 x, 1 y, 2 z, 3 w) of the quaternion's
// largest-magnitude component. That component is dropped and rebuilt as
// sqrt(1 - a^2 - b^2 - c^2) after the sign of the whole quaternion is flipped
// so the dropped component is non-negative. The other three components, in
// index order, sit in [-1/sqrt2, 1/sqrt2] and take 10 bits each: bits 2-11,
// 12-21 and 22-31, each mapped linearly onto that range. The component step
// is 2/sqrt2/1023 = 1.382e-3, so a stored component is off by at most 6.91e-4
// and the rotation by at most 5e-3 radians (0.29 degrees; random quaternions
// peak near 3.4e-3). The Go tests pin both bounds.
//
// Scale: IEEE half precision, round to nearest even. The relative error is at
// most 2^-11 for magnitudes from 2^-14 to 65504.
//
// The matrix a decoder builds is the one InstanceBatch.Place builds from the
// same fields: column-major, M = T * R * S.

const (
	quantizedTRSWords = 5
	instanceCellBytes = 24 // origin x,y,z + step x,y,z, float32 LE
	quantPositionMax  = 65535
	quantInvSqrt2     = 0.7071067811865476
	quantQuatMax      = 1023
)

// InstanceCell is the stream-level position lattice of an
// InstanceStreamQuantizedTRS frame: lattice index q on an axis decodes to
// Origin + q*Step.
type InstanceCell struct {
	Origin [3]float32
	Step   [3]float32
}

func (c InstanceCell) validate() error {
	for axis := 0; axis < 3; axis++ {
		if !finite32(c.Origin[axis]) || !finite32(c.Step[axis]) || c.Step[axis] <= 0 {
			return errors.New("scene: instance stream cell must have finite origin and positive finite step")
		}
	}
	return nil
}

// InstanceTRS is one decoded instance of an InstanceStreamQuantizedTRS frame.
// Rotation is an (x, y, z, w) quaternion; Color is normalized RGBA.
type InstanceTRS struct {
	Position [3]float32
	Rotation [4]float32
	Scale    [3]float32
	Color    [4]float32
}

func finite32(v float32) bool {
	return !math.IsNaN(float64(v)) && !math.IsInf(float64(v), 0)
}

// nextFloat32Up returns the smallest float32 that is not below value.
func nextFloat32Up(value float64) float32 {
	rounded := float32(value)
	if float64(rounded) >= value {
		return rounded
	}
	return math.Nextafter32(rounded, float32(math.Inf(1)))
}

// SetQuantizedTRS quantizes instances into the frame: it fits Cell to their
// position bounds, packs five words per instance into reusable storage and
// sets Kind, Count and the cell. BatchID and Revision remain caller-owned.
// The result is the same on every platform. It fails, leaving the frame
// unchanged, on a non-finite position, rotation, color or scale, or a scale
// magnitude above 65504 (the float16 maximum).
func (f *InstanceStreamFrame) SetQuantizedTRS(instances []InstanceTRS) error {
	var lo, hi [3]float64
	for i := range instances {
		in := &instances[i]
		for axis := 0; axis < 3; axis++ {
			p := float64(in.Position[axis])
			if !finite32(in.Position[axis]) || !finite32(in.Scale[axis]) || det.Abs(float64(in.Scale[axis])) > 65504 {
				return fmt.Errorf("scene: quantized instance %d has a non-finite position or scale, or a scale above 65504", i)
			}
			if i == 0 || p < lo[axis] {
				lo[axis] = p
			}
			if i == 0 || p > hi[axis] {
				hi[axis] = p
			}
		}
		for k := 0; k < 4; k++ {
			if !finite32(in.Rotation[k]) || !finite32(in.Color[k]) {
				return fmt.Errorf("scene: quantized instance %d has a non-finite rotation or color", i)
			}
		}
	}
	var cell InstanceCell
	for axis := 0; axis < 3; axis++ {
		cell.Origin[axis] = float32(lo[axis])
		// float32(lo) can round up past lo; step the origin down so every
		// position stays at or above it.
		if float64(cell.Origin[axis]) > lo[axis] {
			cell.Origin[axis] = math.Nextafter32(cell.Origin[axis], float32(math.Inf(-1)))
		}
		extent := hi[axis] - float64(cell.Origin[axis])
		cell.Step[axis] = 1
		if extent > 0 {
			cell.Step[axis] = nextFloat32Up(extent / quantPositionMax)
		}
	}
	needed := len(instances) * quantizedTRSWords
	if cap(f.Packed) < needed {
		f.Packed = make([]uint32, needed)
	} else {
		f.Packed = f.Packed[:needed]
	}
	for i := range instances {
		packQuantizedTRS(f.Packed[i*quantizedTRSWords:(i+1)*quantizedTRSWords], &instances[i], &cell)
	}
	f.Kind = InstanceStreamQuantizedTRS
	f.Count = len(instances)
	f.Cell = cell
	f.Data = nil
	return nil
}

func packQuantizedTRS(w []uint32, in *InstanceTRS, cell *InstanceCell) {
	var q [3]uint32
	for axis := 0; axis < 3; axis++ {
		step := float64(cell.Step[axis])
		lattice := det.Floor((float64(in.Position[axis])-float64(cell.Origin[axis]))/step + 0.5)
		if lattice < 0 {
			lattice = 0
		}
		if lattice > quantPositionMax {
			lattice = quantPositionMax
		}
		q[axis] = uint32(lattice)
	}
	w[0] = q[0] | q[1]<<16
	w[1] = q[2] | uint32(float16Bits(in.Scale[0]))<<16
	w[2] = uint32(float16Bits(in.Scale[1])) | uint32(float16Bits(in.Scale[2]))<<16
	w[3] = packQuaternion(in.Rotation)
	w[4] = unorm8(in.Color[0]) | unorm8(in.Color[1])<<8 | unorm8(in.Color[2])<<16 | unorm8(in.Color[3])<<24
}

func unorm8(v float32) uint32 {
	x := float64(v)
	if !(x > 0) {
		return 0
	}
	if x >= 1 {
		return 255
	}
	return uint32(det.Floor(float64(x*255) + 0.5))
}

// packQuaternion returns the smallest-three word for an (x, y, z, w)
// quaternion. A zero or non-finite-length input packs the identity.
func packQuaternion(r [4]float32) uint32 {
	q := [4]float64{float64(r[0]), float64(r[1]), float64(r[2]), float64(r[3])}
	norm2 := float64(q[0]*q[0]) + float64(q[1]*q[1]) + float64(q[2]*q[2]) + float64(q[3]*q[3])
	if !(norm2 > 1e-30) || math.IsInf(norm2, 0) {
		q = [4]float64{0, 0, 0, 1}
	} else {
		inv := 1 / det.Sqrt(norm2)
		for k := range q {
			q[k] = float64(q[k] * inv)
		}
	}
	largest := 0
	for k := 1; k < 4; k++ {
		if det.Abs(q[k]) > det.Abs(q[largest]) {
			largest = k
		}
	}
	sign := 1.0
	if q[largest] < 0 {
		sign = -1
	}
	word := uint32(largest)
	shift := uint(2)
	for k := 0; k < 4; k++ {
		if k == largest {
			continue
		}
		v := float64(q[k] * sign)
		unit := (v/quantInvSqrt2 + 1) * 0.5 // 0..1
		n := det.Floor(float64(unit*quantQuatMax) + 0.5)
		if n < 0 {
			n = 0
		}
		if n > quantQuatMax {
			n = quantQuatMax
		}
		word |= uint32(n) << shift
		shift += 10
	}
	return word
}

// unpackQuaternion is the inverse of packQuaternion, returning (x, y, z, w).
func unpackQuaternion(word uint32) [4]float64 {
	largest := int(word & 3)
	var q [4]float64
	sum := 0.0
	shift := uint(2)
	for k := 0; k < 4; k++ {
		if k == largest {
			continue
		}
		n := float64((word >> shift) & quantQuatMax)
		v := float64((n/quantQuatMax*2 - 1) * quantInvSqrt2)
		q[k] = v
		sum += float64(v * v)
		shift += 10
	}
	rest := 1 - sum
	if rest < 0 {
		rest = 0
	}
	q[largest] = det.Sqrt(rest)
	return q
}

// float16Bits converts v to IEEE half precision, rounding to nearest even.
// Magnitudes above 65504 saturate to the largest finite half.
func float16Bits(v float32) uint16 {
	b := math.Float32bits(v)
	sign := uint16(b>>16) & 0x8000
	exp := int((b >> 23) & 0xff)
	mant := b & 0x7fffff
	switch {
	case exp == 0xff: // Inf or NaN: callers reject these; saturate
		return sign | 0x7bff
	case exp > 142: // exponent above half range
		return sign | 0x7bff
	case exp >= 113: // normal half
		half := uint32(exp-112)<<10 | mant>>13
		rem := mant & 0x1fff
		if rem > 0x1000 || (rem == 0x1000 && half&1 == 1) {
			half++
		}
		if half > 0x7bff {
			half = 0x7bff
		}
		return sign | uint16(half)
	case exp >= 102: // subnormal half
		full := mant | 0x800000
		shift := uint(126 - exp) // 14..24
		half := full >> shift
		rem := full & (1<<shift - 1)
		mid := uint32(1) << (shift - 1)
		if rem > mid || (rem == mid && half&1 == 1) {
			half++
		}
		return sign | uint16(half)
	default:
		return sign
	}
}

// float16Value is the exact float32 value of a half precision pattern.
func float16Value(h uint16) float32 {
	sign := float32(1)
	if h&0x8000 != 0 {
		sign = -1
	}
	exp := int(h>>10) & 0x1f
	mant := float32(h & 0x3ff)
	switch exp {
	case 0:
		return float32(sign * float32(mant*(1.0/16777216))) // 2^-24
	case 31:
		return float32(math.Inf(int(sign)))
	default:
		return float32(sign * float32((1+mant/1024)*float32(math.Ldexp(1, exp-15))))
	}
}

// QuantizedTRS decodes the frame's instances. It is the Go reference of the
// decode the browser runtime and the GPU perform: position is
// fma(q, step, origin) in float32 (here as one float64 multiply-add rounded
// once to float32), rotation is rebuilt from smallest-three, scale is the
// exact half value and color is unorm8/255.
func (f InstanceStreamFrame) QuantizedTRS() ([]InstanceTRS, error) {
	if f.Kind != InstanceStreamQuantizedTRS {
		return nil, fmt.Errorf("scene: %s frame is not quantized", f.Kind)
	}
	if len(f.Packed) != f.Count*quantizedTRSWords {
		return nil, fmt.Errorf("scene: instance stream packed length %d does not match count %d", len(f.Packed), f.Count)
	}
	if err := f.Cell.validate(); err != nil {
		return nil, err
	}
	out := make([]InstanceTRS, f.Count)
	for i := range out {
		w := f.Packed[i*quantizedTRSWords:]
		q := [3]uint32{w[0] & 0xffff, w[0] >> 16, w[1] & 0xffff}
		for axis := 0; axis < 3; axis++ {
			out[i].Position[axis] = float32(math.FMA(float64(q[axis]), float64(f.Cell.Step[axis]), float64(f.Cell.Origin[axis])))
		}
		rot := unpackQuaternion(w[3])
		for k := 0; k < 4; k++ {
			out[i].Rotation[k] = float32(rot[k])
		}
		out[i].Scale = [3]float32{float16Value(uint16(w[1] >> 16)), float16Value(uint16(w[2])), float16Value(uint16(w[2] >> 16))}
		for k := 0; k < 4; k++ {
			out[i].Color[k] = float32((w[4]>>(8*uint(k)))&0xff) / 255
		}
	}
	return out, nil
}
