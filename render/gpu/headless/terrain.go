package headless

import (
	"encoding/binary"
	"math"

	"m31labs.dev/gosx/det"
)

const (
	terrainVectors   = 37
	terrainLayers    = 4
	terrainShadowMax = 67
	terrainCascades  = 3
)

// terrain is what the shaders in render/bundle/terrain_shader.go read.
type terrain struct {
	p       [terrainVectors][4]float32
	heights []byte

	normals, splat textureBinding
	albedo, relief [terrainLayers]textureBinding
}

func (r *RenderPassEncoder) activeTerrain(group int) (*terrain, bool) {
	bound := r.bindGroups[group]
	if bound == nil {
		return nil, false
	}
	t := &terrain{}
	for _, entry := range bound.desc.Entries {
		buffer, ok := entry.Buffer.(*Buffer)
		if !ok || buffer == nil {
			continue
		}
		switch entry.Binding {
		case 0:
			for i := range t.p {
				t.p[i] = readVec4At(buffer.data, entry.Offset+16*i)
			}
		case 1:
			t.heights = buffer.data
		}
	}
	columns, rows := int(t.p[1][2]), int(t.p[1][3])
	return t, columns > 1 && rows > 1 && len(t.heights) >= 4*columns*rows
}

// drawTerrain is the CPU copy of vs_terrain and of the ground in the lit shader.
func (r *RenderPassEncoder) drawTerrain(kind string, instanceCount, firstInstance int, indices []byte) {
	target, ok := r.colorRasterTarget()
	ground, bound := r.activeTerrain(2)
	if !ok || !bound {
		return
	}
	target.pickID = 0
	material := r.activeMaterial()
	material.baseColorMap = textureBinding{layer: -1}
	program := newLitProgram(r.activeLighting(), material)
	program.normalsOnly, program.strengthOnly = kind == ".normals", kind == ".subsurface"
	program.instanceColor = [4]float32{1, 1, 1, 1}
	program.glassScale = 1
	program.ground = ground
	for _, entry := range r.bindGroups[1].desc.Entries {
		texture := boundTexture(entry)
		texture.tiled = true
		switch entry.Binding {
		case 1:
			ground.normals = texture
			ground.normals.tiled, ground.normals.clamped = false, true
		case 9:
			ground.splat = texture
			ground.splat.tiled, ground.splat.clamped = false, true
		case 5:
			ground.albedo[0] = texture
		case 6:
			ground.albedo[1] = texture
		case 7:
			ground.albedo[2] = texture
		case 11:
			ground.albedo[3] = texture
		case 8:
			ground.relief[0] = texture
		case 10:
			ground.relief[1] = texture
		case 3:
			ground.relief[2] = texture
		case 12:
			ground.relief[3] = texture
		}
	}
	mvp := r.activeMVP()
	r.fillTerrain(target, ground, &program, instanceCount, firstInstance, indices, func(at [3]float32, _ int) [4]float32 {
		return transformToClip(mvp, at)
	})
}

// drawTerrainShadow is the CPU copy of vs_terrain_shadow.
func (r *RenderPassEncoder) drawTerrainShadow(instanceCount, firstInstance int, indices []byte) {
	target, ok := r.depthRasterTarget()
	ground, bound := r.activeTerrain(0)
	if !ok || !bound {
		return
	}
	target.litSide = 1 // the pipeline culls front faces
	var lights *Buffer
	for _, entry := range r.bindGroups[0].desc.Entries {
		if entry.Binding == 2 {
			lights, _ = entry.Buffer.(*Buffer)
		}
	}
	if lights == nil || len(lights.data) < 64*terrainShadowMax {
		return
	}
	r.fillTerrain(target, ground, nil, instanceCount, firstInstance, indices, func(at [3]float32, shadowMap int) [4]float32 {
		clip := transformToClip(readMat4At(lights, 64*min(shadowMap, terrainShadowMax-1)), at)
		if shadowMap < terrainCascades {
			clip[2] = max(clip[2], -clip[3])
		}
		return clip
	})
}

func (r *RenderPassEncoder) fillTerrain(target rasterTarget, ground *terrain, shading *litProgram, instanceCount, firstInstance int, indices []byte, project func(at [3]float32, shadowMap int) [4]float32) {
	tiles := r.vertexBuffers[0]
	if tiles == nil {
		return
	}
	quads := int(ground.p[2][1])
	corners := make([]clipVertex, (quads+1)*(quads+1))
	batch := newTriangleBatch()
	defer triangleBatches.Put(batch)
	var scratch [4]clipVertex
	for instance := firstInstance; instance < firstInstance+instanceCount && 16*instance+16 <= len(tiles.data); instance++ {
		tile := readVec4At(tiles.data, 16*instance)
		for i := range corners {
			at := ground.point(i%(quads+1), i/(quads+1), tile)
			corners[i] = clipVertex{
				clip: project(at, int(tile[3])/16), world: at,
				color: [4]float32{1, 1, 1, 1}, normal: [3]float32{0, 1, 0}, uv: ground.uv(at),
			}
		}
		for i := 0; i+6 <= len(indices); i += 6 {
			var triangle [3]clipVertex
			for k := range triangle {
				triangle[k] = corners[int(binary.LittleEndian.Uint16(indices[i+2*k:]))%len(corners)]
			}
			batch.addClipped(target, triangle, scratch[:0], shading)
		}
	}
	batch.flush(target, shading)
}

func (t *terrain) texel(x, z int) float32 {
	columns, rows := int(t.p[1][2]), int(t.p[1][3])
	return readFloat32(t.heights, 4*(clampIndex(z, rows)*columns+clampIndex(x, columns)))
}

func (t *terrain) grid(x, z float32) (gx, gz float32) {
	lastX, lastZ := t.p[1][2]-1, t.p[1][3]-1
	return clampRange(float32((x-t.p[0][0])/t.p[0][2]*lastX), 0, lastX), clampRange(float32((z-t.p[0][1])/t.p[0][3]*lastZ), 0, lastZ)
}

func (t *terrain) uv(at [3]float32) [2]float32 {
	x, z := t.grid(at[0], at[2])
	return [2]float32{(x + 0.5) / t.p[1][2], (z + 0.5) / t.p[1][3]}
}

// height mirrors terrainSurface.
func (t *terrain) height(x, z float32) float32 {
	gx, gz := t.grid(x, z)
	cellX := min(float32(math.Floor(float64(gx))), t.p[1][2]-2)
	cellZ := min(float32(math.Floor(float64(gz))), t.p[1][3]-2)
	fx, fz := gx-cellX, gz-cellZ
	column, row := int(cellX), int(cellZ)
	h00, h11 := t.texel(column, row), t.texel(column+1, row+1)
	var h float32
	if fx >= fz {
		h10 := t.texel(column+1, row)
		h = h00 + float32(fx*(h10-h00)) + float32(fz*(h11-h10))
	} else {
		h01 := t.texel(column, row+1)
		h = h00 + float32(fz*(h01-h00)) + float32(fx*(h11-h01))
	}
	return t.p[1][0] + float32(h*t.p[1][1])
}

// point mirrors terrainPoint for vertex i, j of a patch.
func (t *terrain) point(i, j int, tile [4]float32) [3]float32 {
	low := [2]float32{t.p[0][0], t.p[0][1]}
	high := [2]float32{low[0] + t.p[0][2], low[1] + t.p[0][3]}
	step := [2]float32{float32(i), float32(j)}
	place := func(slide float32) (out [3]float32) {
		var at [2]float32
		for axis := range at {
			odd := float32(int(step[axis]) % 2)
			grid := tile[axis] + float32(step[axis]*tile[2]) - float32(odd*tile[2]*slide)
			at[axis] = min(low[axis]+float32(grid*t.p[2][0]), high[axis])
		}
		return [3]float32{at[0], t.height(at[0], at[1]), at[1]}
	}
	start := place(0)
	away := subVec3(start, [3]float32{t.p[36][0], t.p[36][1], t.p[36][2]})
	distance := float32(math.Sqrt(float64(dotVec3(away, away))))
	morph := t.p[4+min(int(tile[3])%16, 11)]
	if slide := clamp01f(float32((distance - morph[0]) * morph[1])); slide > 0 {
		return place(slide)
	}
	return start
}

// terrainPixel holds the place of a pixel and how it changes to the next pixels.
type terrainPixel struct {
	at, dx, dy [3]float32
	normal     [3]float32
	weights    [3]float32
	triplanar  float32
}

// surface mirrors terrainSurfaceAt. It takes the derivatives of a GPU, over the block of
// two by two pixels that holds x and y.
func (t *terrain) surface(f *fragment, verts [3]rasterVertex, x, y int) {
	left, top := x&^1, y&^1
	xa, xb := surfacePoint(verts, left, y), surfacePoint(verts, left+1, y)
	ya, yb := surfacePoint(verts, x, top), surfacePoint(verts, x, top+1)
	pixel := terrainPixel{at: f.world, dx: subVec3(xb.world, xa.world), dy: subVec3(yb.world, ya.world)}
	ux := [2]float32{xb.uv[0] - xa.uv[0], xb.uv[1] - xa.uv[1]}
	uy := [2]float32{yb.uv[0] - ya.uv[0], yb.uv[1] - ya.uv[1]}

	N := t.normals.sampleLevel(f.uv[0], f.uv[1], t.normals.isotropicLevel(ux, uy))
	for i := range N {
		N[i] = float32(N[i]*2) - 1
	}
	N = normalize3(N)
	pixel.normal = N
	slope := float32(float64(det.Acos(float64(clampRange(N[1], -1, 1))) * (180 / math.Pi)))
	if edge := t.p[2][3]; edge < 89.5 {
		pixel.triplanar = smoothstep(edge-5, edge+5, slope)
	}
	w := [3]float32{}
	for i := range w {
		square := float32(N[i] * N[i])
		w[i] = float32(square * square)
	}
	w = scaleVec3(w, 1/max(w[0]+w[1]+w[2], 1e-5))
	pixel.weights = w
	colors := pixel // projects without the top on cliffs
	cliff := 1 - smoothstep(0.55, 0.75, absf(N[1]))
	sideways := max(absf(N[0])+absf(N[2]), 1e-5)
	for i, side := range [3]float32{absf(N[0]) / sideways, 0, absf(N[2]) / sideways} {
		colors.weights[i] = mix(w[i], side, cliff)
	}

	paint := [3]float32{1, 1, 1}
	if t.p[3][0] > 0.5 {
		var uv [2]float32
		for i, v := range [2]float32{(f.world[0] - t.p[0][0]) / t.p[0][2], (f.world[2] - t.p[0][1]) / t.p[0][3]} {
			size := max(t.p[3][1+i], 1)
			uv[i] = (float32(clamp01f(v)*(size-1)) + 0.5) / size
		}
		paint = t.splat.sampleLevel(uv[0], uv[1], 0)
	}

	albedo := t.layerColor(0, &colors)
	base := luma(albedo)
	rough := t.p[16][3]
	normal := t.layerNormal(0, &pixel)
	for i := 1; i < min(int(t.p[2][2]), terrainLayers); i++ {
		heights, slopes := t.p[18+4*i], t.p[19+4*i]
		m := float32(terrainMask(heights, f.world[1]) * terrainMask(slopes, slope) * paint[i-1])
		if m <= 0.001 {
			continue
		}
		color := t.layerColor(i, &colors)
		contrast := clamp01f(0.5 + float32((luma(color)-base)*2))
		sharp := smoothstep(0.12, 0.88, float32(det.Pow(float64(clamp01f(m)), 0.75))+float32((contrast-0.5)*0.28))
		blend := mix(m, sharp, 0.7)
		relief := t.layerNormal(i, &pixel)
		for k := range albedo {
			albedo[k] = mix(albedo[k], color[k], blend)
			normal[k] = mix(normal[k], relief[k], blend)
		}
		rough = mix(rough, t.p[16+4*i][3], blend)
		normal = normalize3(normal)
	}
	macro := terrainNoise(float32(f.world[0]*0.012), float32(f.world[2]*0.012)) - 0.5
	f.base = scaleVec3(albedo, 1+float32(macro*0.16))
	f.groundNormal = normal
	f.groundRoughness = clampRange(rough+float32(macro*0.16), roughnessFloor, 1)
}

func luma(c [3]float32) float32 {
	return dotVec3(c, [3]float32{0.299, 0.587, 0.114})
}

func terrainMask(limits [4]float32, v float32) float32 {
	b := float32(limits[2] * 0.5)
	return float32(smoothstep(limits[0]-b, limits[0]+b, v) * (1 - smoothstep(limits[1]-b, limits[1]+b, v)))
}

// terrainNoise mirrors terrainMacroNoise. The hash rounds like the GPU's.
func terrainNoise(x, z float32) float32 {
	hash := func(x, z float32) float32 {
		wave := float32(float32(det.Sin(float64(float32(x*127.1)+float32(z*311.7)))) * 43758.5453)
		return wave - float32(math.Floor(float64(wave)))
	}
	cellX, cellZ := float32(math.Floor(float64(x))), float32(math.Floor(float64(z)))
	fx, fz := x-cellX, z-cellZ
	ux, uz := float32(fx*fx*(3-float32(2*fx))), float32(fz*fz*(3-float32(2*fz)))
	return mix(mix(hash(cellX, cellZ), hash(cellX+1, cellZ), ux), mix(hash(cellX, cellZ+1), hash(cellX+1, cellZ+1), ux), uz)
}

// taps reads an image from above, and on slopes along x and along z.
func (p *terrainPixel) taps(image textureBinding, scale float32) (above, alongX, alongZ [3]float32) {
	read := func(u, v int) [3]float32 {
		pick := func(from [3]float32) [2]float32 {
			return [2]float32{float32(from[u] * scale), float32(from[v] * scale)}
		}
		return image.sampleGrad(pick(p.at), pick(p.dx), pick(p.dy))
	}
	above = read(0, 2)
	if p.triplanar > 0.001 {
		alongX, alongZ = read(2, 1), read(0, 1)
	}
	return above, alongX, alongZ
}

func (t *terrain) layerColor(layer int, p *terrainPixel) [3]float32 {
	a, b := t.p[16+4*layer], t.p[17+4*layer]
	color := [3]float32{a[0], a[1], a[2]}
	if b[1] < 0.5 {
		return color
	}
	above, alongX, alongZ := p.taps(t.albedo[layer], 1/b[0])
	for i := range color {
		c := above[i]
		if p.triplanar > 0.001 {
			c = mix(c, float32(alongX[i]*p.weights[0])+float32(c*p.weights[1])+float32(alongZ[i]*p.weights[2]), p.triplanar)
		}
		color[i] = float32(color[i] * c)
	}
	return color
}

// layerNormal mirrors terrainLayerNormal and terrainPerturb.
func (t *terrain) layerNormal(layer int, p *terrainPixel) [3]float32 {
	N, b := p.normal, t.p[17+4*layer]
	if b[2] < 0.5 {
		return N
	}
	above, alongX, alongZ := p.taps(t.relief[layer], 1/b[0])
	for i := range above {
		above[i], alongX[i], alongZ[i] = float32(above[i]*2)-1, float32(alongX[i]*2)-1, float32(alongZ[i]*2)-1
	}
	nY := normalize3([3]float32{above[0] + N[0], float32(N[1] * above[2]), above[1] + N[2]})
	if p.triplanar <= 0.001 {
		return nY
	}
	nX := normalize3([3]float32{float32(N[0] * alongX[2]), alongX[1] + N[1], alongX[0] + N[2]})
	nZ := normalize3([3]float32{alongZ[0] + N[0], alongZ[1] + N[1], float32(N[2] * alongZ[2])})
	blend := normalize3(add3(add3(scaleVec3(nX, p.weights[0]), scaleVec3(nY, p.weights[1])), scaleVec3(nZ, p.weights[2])))
	for i := range nY {
		nY[i] = mix(nY[i], blend[i], p.triplanar)
	}
	return normalize3(nY)
}

// isotropicLevel is the mip level that a sampler without anisotropy takes.
func (b textureBinding) isotropicLevel(ddx, ddy [2]float32) float32 {
	if b.tex == nil {
		return 0
	}
	length := func(d [2]float32) float64 {
		x, y := float64(float64(d[0])*float64(b.tex.width)), float64(float64(d[1])*float64(b.tex.height))
		return float64(x*x) + float64(y*y)
	}
	long := math.Max(length(ddx), length(ddy))
	if long <= 1 {
		return 0
	}
	return float32(float64(det.Log2(long) * 0.5))
}

// sampleGrad is textureSampleGrad with the sampler of the materials.
func (b textureBinding) sampleGrad(uv, ddx, ddy [2]float32) [3]float32 {
	if b.tex == nil {
		return [3]float32{1, 1, 1}
	}
	taps, step, lod := footprint(b.tex, ddx, ddy)
	var out [3]float32
	for i := range taps {
		t := (float32(i)+0.5)/float32(taps) - 0.5
		color := b.sampleLevel(uv[0]+float32(step[0]*t), uv[1]+float32(step[1]*t), lod)
		for c := range out {
			out[c] += color[c] / float32(taps)
		}
	}
	return out
}
