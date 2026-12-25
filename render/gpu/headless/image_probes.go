package headless

import "math"

// probeVolume mirrors ProbeVolume in litWGSL.
type probeVolume struct {
	influenceMinFade, influenceMaxIntensity          [4]float32
	projectionMinCube, projectionMax, positionMaxLod [4]float32
}

func readProbeVolume(data []byte, offset int) probeVolume {
	return probeVolume{
		influenceMinFade:      readVec4At(data, offset),
		influenceMaxIntensity: readVec4At(data, offset+16),
		projectionMinCube:     readVec4At(data, offset+32),
		projectionMax:         readVec4At(data, offset+48),
		positionMaxLod:        readVec4At(data, offset+64),
	}
}

func insideBox(p [3]float32, low, high [4]float32) float32 {
	edge := float32(math.MaxFloat32)
	for axis := range p {
		edge = min(edge, p[axis]-low[axis], high[axis]-p[axis])
	}
	return edge
}

func probeRay(p, ray [3]float32, probe *probeVolume) [3]float32 {
	low, high := &probe.projectionMinCube, &probe.projectionMax
	edge := insideBox(p, *low, *high)
	if edge <= 0 {
		return ray
	}
	reach := float32(1e20)
	for axis := range ray {
		switch {
		case absf(ray[axis]) < 0.000001:
		case ray[axis] > 0:
			reach = min(reach, (high[axis]-p[axis])/ray[axis])
		default:
			reach = min(reach, (low[axis]-p[axis])/ray[axis])
		}
	}
	var hit [3]float32
	for axis := range hit {
		hit[axis] = p[axis] + float32(reach*ray[axis]) - probe.positionMaxLod[axis]
	}
	turned := scaleVec3(hit, float32(1/math.Sqrt(float64(max(dotVec3(hit, hit), 1e-12)))))
	share := smoothstep(0, probe.influenceMinFade[3], edge)
	for axis := range turned {
		turned[axis] = mix(ray[axis], turned[axis], share)
	}
	return turned
}

func (l *sceneLighting) probeDFG(NdotV, roughness float32) [2]float32 {
	if l.probeInfo[1] > 0 {
		return l.bakedDFG(NdotV, roughness)
	}
	return approximateDFG(NdotV, roughness)
}

// probeLight is the CPU copy of probeLight in litWGSL.
func (l *sceneLighting) probeLight(around, p, N, V [3]float32, NdotV float32, baseColor, f0 [3]float32, f90 float32, specF0 [3]float32, specF90, metalness, roughness, coat, coatRoughness, ao float32) [3]float32 {
	var covered float32
	var irradiance, radiance, coatRadiance [3]float32
	mirrored := reflect3(V, N)
	for i := range l.probeVolumes[:min(int(l.probeInfo[0]), len(l.probeVolumes))] {
		probe := &l.probeVolumes[i]
		edge := insideBox(p, probe.influenceMinFade, probe.influenceMaxIntensity)
		if edge <= 0 {
			continue
		}
		weight := smoothstep(0, probe.influenceMinFade[3], edge)
		strength := float32(weight * probe.influenceMaxIntensity[3])
		cube, maxLod := int(probe.projectionMinCube[3]), probe.positionMaxLod[3]
		ray := probeRay(p, mirrored, probe)
		covered += weight
		irradiance = add3(irradiance, scaleVec3(l.irradiance.sampleCubeArrayLevel(N, cube, 0), strength))
		radiance = add3(radiance, scaleVec3(l.envCube.sampleCubeArrayLevel(ray, cube, float32(roughness*maxLod)), strength))
		if coat > 0 {
			coatRadiance = add3(coatRadiance, scaleVec3(l.envCube.sampleCubeArrayLevel(ray, cube, float32(coatRoughness*maxLod)), strength))
		}
	}
	if covered <= 0 {
		return around
	}
	light := splitSum(irradiance, radiance, baseColor, f0, f90, specF0, specF90, metalness, l.probeDFG(NdotV, roughness))
	if coat > 0 {
		dfg := l.probeDFG(NdotV, coatRoughness)
		edge := float32((float32(dielectricF0*dfg[0]) + dfg[1]) * coat)
		for i := range light {
			light[i] = mix(light[i], coatRadiance[i], edge)
		}
	}
	rest, share := max(1-covered, 0), ao/max(covered, 1)
	for i := range light {
		light[i] = float32(around[i]*rest) + float32(light[i]*share)
	}
	return light
}
