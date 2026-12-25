package headless

import "math"

// brushedHighlight is the stretch of a highlight over a grooved surface. It
// mirrors the stretched functions of litWGSL.
type brushedHighlight struct {
	strength float32
	along    [3]float32
}

func newBrushedHighlight(anisotropy float32, turn [2]float32, frame tangentFrame, geomN, N [3]float32) brushedHighlight {
	strength := min(absf(anisotropy), 1)
	if !(strength > 0.0001) {
		return brushedHighlight{}
	}
	along, side, ok := frame.axes(geomN)
	if !ok {
		along = [3]float32{1, 0, 0}
		if absf(N[0]) > 0.999 {
			along = [3]float32{0, 1, 0}
		}
	}
	along = normalize3(subVec3(along, scaleVec3(N, dotVec3(N, along))))
	across := crossVec3(N, along)
	if dotVec3(across, side) < 0 {
		across = scaleVec3(across, -1)
	}
	return brushedHighlight{strength: strength, along: normalize3(add3(scaleVec3(along, turn[0]), scaleVec3(across, turn[1])))}
}

func (b *brushedHighlight) lobe(N, V, L, H [3]float32, roughness float32) float32 {
	T, B := b.along, crossVec3(N, b.along)
	a := float32(roughness * roughness)
	at := max(mix(a, 1, float32(b.strength*b.strength)), 0.0016)
	ab := max(a, 0.0016)
	q := [3]float32{dotVec3(T, H) / at, dotVec3(B, H) / ab, max(dotVec3(N, H), 0)}
	q2 := max(dotVec3(q, q), 1e-6)
	nv, nl := max(dotVec3(N, V), 0.0001), max(dotVec3(N, L), 0.0001)
	lv := float32(nl * length3([3]float32{float32(at * dotVec3(T, V)), float32(ab * dotVec3(B, V)), nv}))
	ll := float32(nv * length3([3]float32{float32(at * dotVec3(T, L)), float32(ab * dotVec3(B, L)), nl}))
	return 0.5 / float32(max(lv+ll, 0.00001)*math.Pi*at*ab*q2*q2)
}

// bentNormal mirrors stretchedNormal.
func (b *brushedHighlight) bentNormal(N, V [3]float32, roughness float32) [3]float32 {
	if b.strength == 0 {
		return N
	}
	B := crossVec3(N, b.along)
	across := crossVec3(B, V)
	bent := crossVec3(across, B)
	if dotVec3(across, across) < 1e-6 || dotVec3(bent, bent) < 1e-6 {
		return N
	}
	bent = normalize3(bent)
	weight := float32(b.strength * clamp01f(1-roughness))
	return normalize3([3]float32{mix(N[0], bent[0], weight), mix(N[1], bent[1], weight), mix(N[2], bent[2], weight)})
}
