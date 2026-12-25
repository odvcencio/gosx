package headless

import "math"

// clearCoat is a second GGX layer over the material, with the reflectance of an
// index of refraction of 1.5. Its normal ignores the normal map.
type clearCoat struct {
	strength, roughness float32
	normal              [3]float32
}

// light returns the part of a light that the coat keeps from the surface below,
// and the light that it reflects. It mirrors coatLobe in litWGSL.
func (c clearCoat) light(V, L, H [3]float32, NdotL, VdotH float32) (fresnel, light float32) {
	away := clamp01f(1 - VdotH)
	square := float32(away * away)
	fresnel = float32((dielectricF0 + float32((1-dielectricF0)*float32(square*square*away))) * c.strength)
	if NdotL <= 0.0001 {
		return fresnel, 0
	}
	nl := max(0, dotVec3(c.normal, L))
	weight := min(nl/max(NdotL, 0.01), 4)
	roughness := max(c.roughness, coatRoughnessFloor)
	lobe := float32(distributionGGX(dotVec3(c.normal, H), roughness) * smithVisibility(max(0, dotVec3(c.normal, V)), nl, roughness))
	return fresnel, min(float32(lobe*fresnel*weight), coatLightLimit)
}

// smithVisibility is the exact height-correlated Smith term over 4 NdotV NdotL.
func smithVisibility(NdotV, NdotL, roughness float32) float32 {
	a := float32(roughness * roughness)
	a2 := float32(a * a)
	lv := float32(NdotL * float32(math.Sqrt(float64(float32(NdotV*NdotV*(1-a2))+a2))))
	ll := float32(NdotV * float32(math.Sqrt(float64(float32(NdotL*NdotL*(1-a2))+a2))))
	return 0.5 / max(lv+ll, 1e-5)
}

// coatEdge is how much of the light around the surface the coat mirrors.
func (l *sceneLighting) coatEdge(coat clearCoat, V [3]float32) float32 {
	NdotV := max(0, dotVec3(coat.normal, V))
	dfg := approximateDFG(NdotV, coat.roughness)
	if l.envParams[3] < 0 {
		dfg = l.bakedDFG(NdotV, coat.roughness)
	}
	return float32((float32(dielectricF0*dfg[0]) + dfg[1]) * coat.strength)
}

// coatReflection mirrors the function of the same name in litWGSL.
func (l *sceneLighting) coatReflection(direction [3]float32, roughness float32) [3]float32 {
	gain, levels := l.envParams[0], l.envParams[3]
	switch {
	case levels > 0:
		return scaleVec3(l.samplePanorama(direction, float32(roughness*(levels-1))), gain)
	case levels < 0:
		return scaleVec3(l.envCube.sampleCubeLevel(rotateEnvY(direction, l.envParams[1]), float32(roughness*(-levels-1))), gain)
	case l.envParams[2] != 0 && l.envCube.bound():
		return scaleVec3(l.envCube.sampleCube(rotateEnvY(direction, l.envParams[1])), float32(gain*l.envParams[2]))
	}
	return [3]float32{}
}
