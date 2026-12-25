package headless

import "math"

// bakedLight is the CPU copy of bakedLight in litWGSL: the split-sum light of the
// baked radiance and irradiance cubes.
func (l *sceneLighting) bakedLight(N, mirrored, baseColor, f0 [3]float32, f90 float32, specF0 [3]float32, specF90, metalness, roughness float32, dfg [2]float32) [3]float32 {
	rotation, maxLod := l.envParams[1], -l.envParams[3]-1
	irradiance := l.irradiance.sampleCubeLevel(rotateEnvY(N, rotation), 0)
	radiance := l.envCube.sampleCubeLevel(rotateEnvY(mirrored, rotation), float32(roughness*maxLod))
	return scaleVec3(splitSum(irradiance, radiance, baseColor, f0, f90, specF0, specF90, metalness, dfg), l.envParams[0])
}

func splitSum(irradiance, radiance, baseColor, f0 [3]float32, f90 float32, specF0 [3]float32, specF90, metalness float32, dfg [2]float32) [3]float32 {
	single, dielectric := singleScatter(f0, f90, dfg), singleScatter(specF0, specF90, dfg)
	extra := multiscatter(dielectric, specF0, dfg)
	kD := float32((1 - max(dielectric[0]+extra[0], dielectric[1]+extra[1], dielectric[2]+extra[2])) * (1 - metalness))
	bounced := multiscatter(single, f0, dfg)
	var out [3]float32
	for i := range out {
		out[i] = float32(irradiance[i]*baseColor[i]*kD) + float32(radiance[i]*single[i]) + float32(irradiance[i]*bounced[i])
	}
	return out
}

func singleScatter(f0 [3]float32, f90 float32, dfg [2]float32) [3]float32 {
	grazing := float32(f90 * dfg[1])
	return [3]float32{float32(f0[0]*dfg[0]) + grazing, float32(f0[1]*dfg[0]) + grazing, float32(f0[2]*dfg[0]) + grazing}
}

// multiscatter is the light that bounces between the facets of a rough surface.
func multiscatter(single, f0 [3]float32, dfg [2]float32) [3]float32 {
	lost := 1 - dfg[0] - dfg[1]
	var out [3]float32
	for i := range out {
		average := f0[i] + (1-f0[i])/21
		out[i] = float32(lost*single[i]*average) / (1 - float32(lost*average))
	}
	return out
}

// bakedDFG reads the BRDF table, which stops at its edges.
func (l *sceneLighting) bakedDFG(NdotV, roughness float32) [2]float32 {
	if l.panorama.tex == nil || l.panorama.tex.width <= 0 || l.panorama.tex.height <= 0 {
		return approximateDFG(NdotV, roughness)
	}
	u, v := 0.5/float32(l.panorama.tex.width), 0.5/float32(l.panorama.tex.height)
	texel := l.panorama.sampleLevel(clampRange(NdotV, u, 1-u), clampRange(roughness, v, 1-v), 0)
	return [2]float32{texel[0], texel[1]}
}

// sampleCubeLevel is textureSampleLevel on a cube with linear filters.
func (b textureBinding) sampleCubeLevel(dir [3]float32, lod float32) [3]float32 {
	return b.sampleCubeArrayLevel(dir, 0, lod)
}

func (b textureBinding) sampleCubeArrayLevel(dir [3]float32, cube int, lod float32) [3]float32 {
	face, u, v, ok := cubeFace(dir)
	if !ok || b.tex == nil || b.tex.layers < 6*(cube+1) {
		return [3]float32{1, 1, 1}
	}
	lod = max(0, min(lod, float32(b.tex.mipLevels-1)))
	level := int(lod)
	color := b.tex.cubeTexel(cube, face, level, u, v)
	if t := lod - float32(level); t > 0 {
		next := b.tex.cubeTexel(cube, face, level+1, u, v)
		for i := range color {
			color[i] = mix(color[i], next[i], t)
		}
	}
	return color
}

func (t *Texture) cubeTexel(cube, face, level int, u, v float32) [3]float32 {
	size, _ := mipSize(t.width, t.height, level)
	x, y := float32(u*float32(size))-0.5, float32(v*float32(size))-0.5
	x0, y0 := math.Floor(float64(x)), math.Floor(float64(y))
	tx, ty := x-float32(x0), y-float32(y0)
	c00, c10 := t.cubeNeighbor(cube, face, level, size, int(x0), int(y0)), t.cubeNeighbor(cube, face, level, size, int(x0)+1, int(y0))
	c01, c11 := t.cubeNeighbor(cube, face, level, size, int(x0), int(y0)+1), t.cubeNeighbor(cube, face, level, size, int(x0)+1, int(y0)+1)
	var out [3]float32
	for i := range out {
		out[i] = mix(mix(c00[i], c10[i], tx), mix(c01[i], c11[i], tx), ty)
	}
	return out
}

// cubeNeighbor reads a texel that may lie one step past an edge of its face, and
// so on the face beside it.
func (t *Texture) cubeNeighbor(cube, face, level, size, x, y int) [3]float32 {
	if x < 0 || y < 0 || x >= size || y >= size {
		s, r := float32(2*x+1)/float32(size)-1, float32(2*y+1)/float32(size)-1
		dir := [6][3]float32{{1, -r, -s}, {-1, -r, s}, {s, 1, r}, {s, -1, -r}, {s, -r, 1}, {-s, -r, -1}}[face]
		next, u, v, _ := cubeFace(dir)
		face, x, y = next, clampIndex(int(u*float32(size)), size), clampIndex(int(v*float32(size)), size)
	}
	return t.levelTexel(level, cube*6+face, x, y)
}

// probeDiffuse is the CPU copy of probeDiffuse in litWGSL.
func (l *sceneLighting) probeDiffuse(N [3]float32) [3]float32 {
	xy, yz, zz, zx := float32(N[0]*N[1]), float32(N[1]*N[2]), float32(N[2]*N[2]), float32(N[2]*N[0])
	difference := float32(N[0]*N[0]) - float32(N[1]*N[1])
	var out [3]float32
	for i := range out {
		a, b := &l.probeSH[i], &l.probeSH[3+i]
		light := float32(a[0]*N[0]) + float32(a[1]*N[1]) + float32(a[2]*N[2]) + a[3]
		light += float32(b[0]*xy) + float32(b[1]*yz) + float32(b[2]*zz) + float32(b[3]*zx)
		out[i] = max(0, light+float32(l.probeSH[6][i]*difference))
	}
	return out
}
