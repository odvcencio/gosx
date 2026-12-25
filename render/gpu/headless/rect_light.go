package headless

import (
	"math"

	"m31labs.dev/gosx/det"
)

// rectLTCFit reads the table of rectangular lights as litWGSL does: four terms of
// the inverse matrix, and the weights of F0 and F90.
func (l *sceneLighting) rectLTCFit(NdotV, roughness float64) (inverse [4]float64, amplitude [2]float64) {
	const size, entry = 64, 32
	if len(l.rectTable) < size*size*entry {
		return [4]float64{1, 0, 1, 0}, amplitude
	}
	u := float64(math.Sqrt(1-math.Max(0.001, math.Min(1, NdotV))) * (size - 1))
	v := float64(math.Max(0.02, math.Min(1, roughness)) * (size - 1))
	x, y := math.Min(math.Floor(u), size-2), math.Min(math.Floor(v), size-2)
	fx, fy := u-x, v-y
	for i, weight := range [4]float64{float64((1 - fx) * (1 - fy)), float64(fx * (1 - fy)), float64((1 - fx) * fy), float64(fx * fy)} {
		at := (int(x) + i%2 + size*(int(y)+i/2)) * entry
		matrix, factors := readVec4At(l.rectTable, at), readVec4At(l.rectTable, at+16)
		for j := range inverse {
			inverse[j] += float64(weight * float64(matrix[j]))
		}
		for j := range amplitude {
			amplitude[j] += float64(weight * float64(factors[j]))
		}
	}
	return inverse, amplitude
}

// rectFormFactor is the CPU copy of the function in litWGSL.
func rectFormFactor(center, halfWidth, halfHeight [3]float64) float64 {
	var corners [4][3]float64
	for i, sign := range [4][2]float64{{1, -1}, {-1, -1}, {-1, 1}, {1, 1}} {
		for j := range center {
			corners[i][j] = center[j] + float64(sign[0]*halfWidth[j]) + float64(sign[1]*halfHeight[j])
		}
		length := math.Sqrt(dot64(corners[i], corners[i]))
		for j := range center {
			corners[i][j] /= length
		}
	}
	var edges [3]float64
	for i, v1 := range corners {
		v2 := corners[(i+1)%4]
		x := dot64(v1, v2)
		y := math.Abs(x)
		thetaSinTheta := (0.8543985 + float64((0.4965155+float64(0.0145206*y))*y)) / (3.4175940 + float64((4.1616724+y)*y))
		if x <= 0 {
			thetaSinTheta = 0.5/math.Sqrt(math.Max(1-float64(x*x), 1e-7)) - thetaSinTheta
		}
		edge := cross64(v2, v1)
		for j := range edges {
			edges[j] += float64(edge[j] * thetaSinTheta)
		}
	}
	squared := dot64(edges, edges)
	return math.Max((squared+edges[2])/(math.Sqrt(squared)+1), 0)
}

// rectAreaRadiance is the CPU copy of rectAreaLightRadiance in litWGSL.
func (p *litProgram) rectAreaRadiance(light *sceneLight, world, normal, view, albedo, behind, f0 [3]float32, f90, metalness, roughness, NdotV float32) (out [3]float32) {
	wide := func(v [3]float32) [3]float64 { return [3]float64{float64(v[0]), float64(v[1]), float64(v[2])} }
	center, halfWidth, halfHeight := wide(light.position), wide(light.halfWidth), wide(light.halfHeight)
	N, V := wide(normal), wide(view)
	for i := range center {
		center[i] -= float64(world[i])
	}
	if light.coneAngle == 2 {
		across := cross64(halfWidth, center)
		length := math.Sqrt(dot64(across, across))
		if length <= float64(1e-5*math.Sqrt(dot64(halfWidth, halfWidth))) {
			return out
		}
		radius := halfHeight[0]
		for i := range across {
			halfHeight[i] = float64(across[i] / length * radius)
		}
	}
	if dot64(cross64(halfWidth, halfHeight), center) < 0 {
		if light.coneAngle == 0 {
			return out
		}
		for i := range halfHeight {
			halfHeight[i] = -halfHeight[i]
		}
	}
	facing := dot64(N, V)
	tangent := [3]float64{V[0] - float64(N[0]*facing), V[1] - float64(N[1]*facing), V[2] - float64(N[2]*facing)}
	if dot64(tangent, tangent) < 1e-8 {
		other := [3]float64{0, 0, 1}
		if math.Abs(N[2]) > 0.999 {
			other = [3]float64{1, 0, 0}
		}
		tangent = cross64(other, N)
	}
	length := math.Sqrt(dot64(tangent, tangent))
	for i := range tangent {
		tangent[i] /= length
	}
	side := cross64(N, tangent)
	vectors := [3][3]float64{center, halfWidth, halfHeight}
	for i, v := range vectors {
		vectors[i] = [3]float64{dot64(tangent, v), dot64(side, v), dot64(N, v)}
	}
	diffuse, through := rectFormFactor(vectors[0], vectors[1], vectors[2]), 0.0
	if max(behind[0], behind[1], behind[2]) > 0 {
		// The same rectangle, seen from the other side.
		turned := vectors
		for i := range turned {
			turned[i][1], turned[i][2] = -turned[i][1], -turned[i][2]
		}
		through = rectFormFactor(turned[0], turned[1], turned[2])
	}
	if diffuse <= 0 && through <= 0 {
		return out
	}
	k, amplitude := p.lighting.rectLTCFit(float64(NdotV), float64(roughness))
	for i, v := range vectors {
		vectors[i] = [3]float64{float64(k[0]*v[0]) + float64(k[1]*v[2]), float64(k[2] * v[1]), float64(k[3]*v[0]) + v[2]}
	}
	highlight := 0.0
	if diffuse > 0 {
		highlight = rectFormFactor(vectors[0], vectors[1], vectors[2])
	}

	distance := math.Sqrt(dot64(center, center))
	fade := det.Pow(math.Max(distance, 1), 2-float64(light.decay))
	if light.firstMap > 0 && p.material.look&lookNoShadow == 0 {
		fade = float64(fade * float64(p.lighting.sampleLocalShadow(light, world)))
	}
	if limit := float64(light.rangeLimit); limit > 0 {
		ratio := math.Max(0, math.Min(1, 1-det.Pow(distance/limit, 4)))
		fade = float64(fade * ratio * ratio)
	}
	for i := range out {
		specular := float64(float64(f0[i])*amplitude[0]) + float64((float64(f90)-float64(f0[i]))*amplitude[1])
		surface := float64(float64(albedo[i])*(1-float64(metalness))*diffuse) + float64(specular*highlight) + float64(float64(behind[i])*through)
		out[i] = float32(float64(light.color[i]) * float64(light.intensity) * fade * surface)
	}
	return out
}

func cross64(a, b [3]float64) [3]float64 {
	return [3]float64{
		float64(a[1]*b[2]) - float64(a[2]*b[1]),
		float64(a[2]*b[0]) - float64(a[0]*b[2]),
		float64(a[0]*b[1]) - float64(a[1]*b[0]),
	}
}
