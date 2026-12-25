package headless

import "m31labs.dev/gosx/render/internal/litmaps"

// thinSurface splits the color of a surface that lets light through, such as a leaf
// or a lampshade. Without a share, front and even are the color and the rest is zero.
type thinSurface struct {
	share  float32
	front  [3]float32 // the color under light from the side that is seen
	even   [3]float32 // the color under light from both sides
	body   [3]float32 // the color of the light that shines through
	behind [3]float32 // body, less what the surface reflects
}

// shineThrough mirrors the function of that name in litWGSL, and the lines after its
// call.
func (m *materialState) shineThrough(uv [2]float32, baseColor, specF0 [3]float32, metalness, transmission float32) thinSurface {
	thin := m.thin
	if !(thin[3] > 0) {
		return thinSurface{front: baseColor, even: baseColor}
	}
	if m.hasLayerMap(litmaps.MappedThin) {
		thin[3] = float32(thin[3] * m.readLayerMap(litmaps.MappedThin, uv)[3])
	}
	if m.hasLayerMap(litmaps.MappedThinColor) {
		tint := m.readLayerMap(litmaps.MappedThinColor, uv)
		for i := range 3 {
			thin[i] = float32(thin[i] * layerMapLight(tint[i]))
		}
	}
	out := thinSurface{share: thin[3], front: scaleVec3(baseColor, 1-thin[3])}
	enters := float32((1 - metalness) * (1 - max(specF0[0], specF0[1], specF0[2])))
	for i := range 3 {
		through := float32(thin[i] * thin[3])
		out.even[i] = out.front[i] + through
		out.body[i] = float32(through * (1 - transmission))
		out.behind[i] = float32(out.body[i] * enters)
	}
	return out
}
