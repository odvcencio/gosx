package fluid

import (
	"encoding/binary"
	"errors"
	"math"
)

const gridHeader = 20

// MarshalBinary records the exact state needed to resume a fixed-step
// simulation, including obstacle cells, dye, and staggered face velocities.
func (g *Grid) MarshalBinary() ([]byte, error) {
	if g == nil || len(g.density) == 0 {
		return nil, errors.New("fluid: uninitialized grid")
	}
	out := make([]byte, 0, gridHeader+5*len(g.solid)+4*(len(g.velocity[0].now)+len(g.velocity[1].now)+len(g.velocity[2].now)))
	out = append(out, "MAC1"...)
	for _, n := range g.size {
		out = binary.LittleEndian.AppendUint32(out, uint32(n))
	}
	out = binary.LittleEndian.AppendUint32(out, math.Float32bits(g.cellWidth))
	for _, solid := range g.solid {
		b := byte(0)
		if solid {
			b = 1
		}
		out = append(out, b)
	}
	out = appendFloats(out, g.density)
	for _, f := range g.velocity {
		out = appendFloats(out, f.now)
	}
	return out, nil
}

func appendFloats(out []byte, values []float32) []byte {
	for _, v := range values {
		out = binary.LittleEndian.AppendUint32(out, math.Float32bits(v))
	}
	return out
}

// UnmarshalBinary restores a snapshot. A malformed snapshot leaves the receiver
// unchanged. Step options and any predictor are supplied by the caller.
func (g *Grid) UnmarshalBinary(data []byte) error {
	if len(data) < gridHeader || string(data[:4]) != "MAC1" {
		return errors.New("fluid: invalid snapshot header")
	}
	var size [3]int
	n := 1
	for axis := range size {
		count := binary.LittleEndian.Uint32(data[4+4*axis:])
		if count == 0 || count > uint32(MaxCells/n) {
			return errors.New("fluid: invalid snapshot dimensions")
		}
		size[axis] = int(count)
		n *= size[axis]
	}
	faces := 3*n + n/size[0] + n/size[1] + n/size[2]
	if len(data) != gridHeader+5*n+4*faces {
		return errors.New("fluid: invalid snapshot length")
	}
	width := math.Float32frombits(binary.LittleEndian.Uint32(data[16:]))
	next, err := New(size, width)
	if err != nil {
		return err
	}
	for i, v := range data[gridHeader : gridHeader+n] {
		if v > 1 {
			return errors.New("fluid: invalid obstacle cell")
		}
		next.solid[i] = v == 1
	}
	cursor := gridHeader + n
	for i := range next.density {
		d := math.Float32frombits(binary.LittleEndian.Uint32(data[cursor:]))
		cursor += 4
		if !finite(d) || d < 0 || (next.solid[i] && d != 0) {
			return errors.New("fluid: invalid cell density")
		}
		next.density[i] = d
	}
	for axis, f := range next.velocity {
		for i := range f.now {
			v := math.Float32frombits(binary.LittleEndian.Uint32(data[cursor:]))
			cursor += 4
			if !finite(v) || (v != 0 && !next.openFace(axis, coords(i, f.size))) {
				return errors.New("fluid: invalid face velocity")
			}
			f.now[i] = v
		}
	}
	*g = *next
	return nil
}
