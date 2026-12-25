package headless

import (
	"encoding/binary"

	"m31labs.dev/gosx/det"
)

// instanceSway copies windOffset in native-lit.wgsl. It holds the part of the
// formula that is the same for all vertices of an instance.
type instanceSway struct {
	amount    float32 // how far a vertex at the full height bends, before the direction
	height    float32
	direction [2]float32
}

func newInstanceSway(l *sceneLighting, model [16]float32, packed uint32) instanceSway {
	sway := halfToFloat32(uint16(packed))
	if sway <= 0 {
		return instanceSway{}
	}
	const turn = 6.2831853
	sin := func(v float32) float32 { return float32(det.Sin(float64(v))) }
	height := halfToFloat32(uint16(packed >> 16))
	x, z := model[12], model[14]
	along := float32(x*l.wind[0]) + float32(z*l.wind[1]) - float32(l.windGust[2]*l.wind[3])
	across := float32(x*l.wind[1]) - float32(z*l.wind[0])
	phase := along*turn/l.windGust[1] + float32(0.35*sin(across*turn/float32(l.windGust[1]*1.7)))
	flutter := 0.75 + float32(0.25*sin(float32(turn*l.windGust[3]*l.wind[3])+float32(x*0.37)+float32(z*0.53)))
	return instanceSway{
		amount:    float32(length3([3]float32{model[4], model[5], model[6]}) * sway * l.wind[2] * 0.1 * (1 + float32(l.windGust[0]*sin(phase))) * flutter * height),
		height:    height,
		direction: [2]float32{l.wind[0], l.wind[1]},
	}
}

func (s *instanceSway) offset(pos [3]float32) [3]float32 {
	up := clamp01f(pos[1] / s.height)
	bend := float32(s.amount * up * up)
	return [3]float32{float32(s.direction[0] * bend), float32(-0.3 * max(bend, -bend) * up), float32(s.direction[1] * bend)}
}

// readInstanceWind reads the last lane of an instance record. A record without room
// for it stands still.
func readInstanceWind(buf *Buffer, index, stride int) uint32 {
	offset := index*stride + 76
	if buf == nil || index < 0 || stride < instanceRecordStride || offset+4 > len(buf.data) {
		return 0
	}
	return binary.LittleEndian.Uint32(buf.data[offset:])
}
