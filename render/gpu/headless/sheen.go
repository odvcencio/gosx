package headless

import (
	"math"

	"m31labs.dev/gosx/det"
)

// fabricSheen is a layer of fibers over the material. It mirrors the fuzz
// functions of litWGSL.
type fabricSheen struct {
	color           [3]float32
	peak, roughness float32
	// low and high are the ends of the albedo curve, and power its shape.
	low, high, power float32
	// curve holds the factors of fuzzCurve, and half its value at 0.5.
	curve [5]float32
	half  float32
	// share and towardView, the albedo and the shadowing toward the camera, are the
	// only fields that depend on the pixel.
	share, towardView float32
}

// newFabricSheen works out what the pixels of a material have in common.
func newFabricSheen(params [4]float32) fabricSheen {
	s := fabricSheen{color: [3]float32{params[0], params[1], params[2]}, roughness: clampRange(params[3], 0.07, 1)}
	peak := max(s.color[0], s.color[1], s.color[2])
	if !(peak > 0.0001) {
		return s
	}
	s.peak = peak
	s.low, s.high = mix(0.008, 0.32, float32(s.roughness*s.roughness)), mix(0.92, 0.56, float32(math.Sqrt(float64(s.roughness))))
	s.power = mix(5, 1.6, s.roughness)
	rest := 1 - float32(s.roughness*s.roughness)
	w := float32(rest * rest)
	s.curve = [5]float32{mix(21.5473, 25.3245, w), mix(3.82987, 3.32435, w), mix(0.19823, 0.16801, w), mix(-1.97760, -1.27393, w), mix(-4.32054, -4.85967, w)}
	s.half = s.at(0.5)
	return s
}

// seen returns the layer for a pixel that is seen at this angle.
func (s fabricSheen) seen(NdotV float32) fabricSheen {
	if s.peak > 0 {
		s.share, s.towardView = s.albedo(NdotV), s.lambda(max(NdotV, 0.0001))
	}
	return s
}

func (s *fabricSheen) lobe(NdotH, NdotV, NdotL float32) float32 {
	alpha := float32(s.roughness * s.roughness)
	sin2h := max(1-float32(NdotH*NdotH), 0.0078125)
	d := float32((2 + 1/alpha) * powf(sin2h, 0.5/alpha) / (2 * math.Pi))
	nv, nl := max(NdotV, 0.0001), max(NdotL, 0.0001)
	return d / float32((1+s.towardView+s.lambda(nl))*max(float32(4*nv*nl), 0.0001))
}

func (s *fabricSheen) lambda(x float32) float32 {
	if x < 0.5 {
		return float32(det.Exp(float64(s.at(x))))
	}
	return float32(det.Exp(float64(float32(2*s.half) - s.at(1-x))))
}

func (s *fabricSheen) at(x float32) float32 {
	c := &s.curve
	return c[0]/(1+float32(c[1]*powf(max(x, 0.0001), c[2]))) + float32(c[3]*x) + c[4]
}

func (s *fabricSheen) albedo(cosine float32) float32 {
	return clamp01f(s.low + float32((s.high-s.low)*powf(1-clamp01f(cosine), s.power)))
}

func powf(x, y float32) float32 { return float32(det.Pow(float64(x), float64(y))) }

// sheenSurroundings mirrors fuzzSurroundings.
func (l *sceneLighting) sheenSurroundings(N [3]float32) [3]float32 {
	gain, rotation, levels := l.envParams[0], l.envParams[1], l.envParams[3]
	switch {
	case levels > 0:
		return scaleVec3(l.samplePanorama(N, levels-1), gain)
	case levels < 0:
		return scaleVec3(l.irradiance.sampleCubeLevel(rotateEnvY(N, rotation), 0), gain)
	case l.envParams[2] != 0 && l.envCube.bound():
		return scaleVec3(l.envCube.sampleCube(rotateEnvY(N, rotation)), float32(gain*l.envParams[2]))
	}
	return [3]float32{}
}
