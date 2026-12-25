package headless

import (
	"math"
	"math/bits"

	"m31labs.dev/gosx/det"
	"m31labs.dev/gosx/render/internal/litmaps"
)

func (m *materialState) hasLayerMap(which int) bool {
	return m.layerMask&(1<<which) != 0 && m.layerMaps != nil
}

// readLayerMap mirrors the function of that name in litWGSL.
func (m *materialState) readLayerMap(which int, uv [2]float32) (out [4]float32) {
	t := m.layerMaps
	layer := bits.OnesCount32(m.layerMask & (1<<which - 1))
	if layer >= t.layers {
		return [4]float32{1, 1, 1, 1}
	}
	x, y := float32(uv[0]*float32(t.width))-0.5, float32(uv[1]*float32(t.height))-0.5
	x0, y0 := math.Floor(float64(x)), math.Floor(float64(y))
	tx, ty := x-float32(x0), y-float32(y0)
	left, right := wrapTextureIndex(int(x0), t.width), wrapTextureIndex(int(x0)+1, t.width)
	top, bottom := wrapTextureIndex(int(y0), t.height), wrapTextureIndex(int(y0)+1, t.height)
	data := t.levelData(0)
	at := func(x, y, c int) float32 {
		return float32(data[((layer*t.height+y)*t.width+x)*4+c]) / 255
	}
	for c := range out {
		out[c] = mix(mix(at(left, top, c), at(right, top, c), tx), mix(at(left, bottom, c), at(right, bottom, c), tx), ty)
	}
	return out
}

// layerMapLight decodes one sRGB channel.
func layerMapLight(encoded float32) float32 {
	if encoded <= 0.04045 {
		return encoded / 12.92
	}
	return float32(det.Pow((float64(encoded)+0.055)/1.055, 2.4))
}

func (m *materialState) mappedCoatRoughness(uv [2]float32) float32 {
	roughness := m.coatRoughness
	if m.hasLayerMap(litmaps.MappedCoatRoughness) {
		roughness = float32(roughness * m.readLayerMap(litmaps.MappedCoatRoughness, uv)[1])
	}
	return clampRange(roughness, roughnessFloor, 1)
}

// mappedCoatNormal bends coatN, the normal of the side that is seen.
func (m *materialState) mappedCoatNormal(f fragment, geomN, coatN [3]float32) [3]float32 {
	if !m.hasLayerMap(litmaps.MappedCoatNormal) {
		return coatN
	}
	along, side, ok := f.frame.axes(geomN)
	texel := m.readLayerMap(litmaps.MappedCoatNormal, f.uv)
	bump := [3]float32{float32((float32(texel[0]*2) - 1) * m.coatNormalScale), float32((float32(texel[1]*2) - 1) * m.coatNormalScale), float32(texel[2]*2) - 1}
	if !ok || !(dotVec3(bump, bump) > 1e-12) {
		return coatN
	}
	return normalize3(add3(add3(scaleVec3(along, bump[0]), scaleVec3(side, bump[1])), scaleVec3(coatN, bump[2])))
}

func (m *materialState) mappedSheen(uv [2]float32) fabricSheen {
	tinted, rough := m.hasLayerMap(litmaps.MappedSheenColor), m.hasLayerMap(litmaps.MappedSheenRoughness)
	if !tinted && !rough {
		return m.sheen
	}
	params := m.sheenParams
	if tinted {
		texel := m.readLayerMap(litmaps.MappedSheenColor, uv)
		for i := range 3 {
			params[i] = float32(params[i] * layerMapLight(texel[i]))
		}
	}
	if rough {
		params[3] = float32(params[3] * m.readLayerMap(litmaps.MappedSheenRoughness, uv)[3])
	}
	return newFabricSheen(params)
}

func (m *materialState) filmThickness(uv [2]float32) float32 {
	if !m.hasLayerMap(litmaps.MappedFilmThickness) {
		return m.film[1]
	}
	return mix(m.filmLeast, m.film[1], m.readLayerMap(litmaps.MappedFilmThickness, uv)[1])
}

// mappedStretch returns the strength of the stretched highlight, and the cosine and
// the sine of its angle.
func (m *materialState) mappedStretch(uv [2]float32) (float32, [2]float32) {
	turn := m.stretchTurn
	if !m.hasLayerMap(litmaps.MappedStretch) {
		return m.anisotropy, turn
	}
	texel := m.readLayerMap(litmaps.MappedStretch, uv)
	x, y := float32(texel[0]*2)-1, float32(texel[1]*2)-1
	if square := float32(x*x) + float32(y*y); square > 1e-6 {
		if m.anisotropy < 0 {
			// The map alone gives the direction, so a negative strength turns nothing.
			turn = [2]float32{turn[1], -turn[0]}
		}
		scale := 1 / float32(math.Sqrt(float64(square)))
		x, y = float32(x*scale), float32(y*scale)
		turn = [2]float32{float32(turn[0]*x) - float32(turn[1]*y), float32(turn[1]*x) + float32(turn[0]*y)}
	}
	return float32(min(absf(m.anisotropy), 1) * texel[2]), turn
}

func (m *materialState) mappedTransmission(uv [2]float32) float32 {
	if !m.hasLayerMap(litmaps.MappedTransmission) {
		return 1
	}
	return m.readLayerMap(litmaps.MappedTransmission, uv)[0]
}

func (m *materialState) mappedThickness(uv [2]float32) float32 {
	if !m.hasLayerMap(litmaps.MappedThickness) {
		return m.glass[0]
	}
	return float32(m.glass[0] * m.readLayerMap(litmaps.MappedThickness, uv)[1])
}
