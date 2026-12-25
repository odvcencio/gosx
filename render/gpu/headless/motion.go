package headless

import "strings"

// rasterizeMotion is the CPU copy of the motion shaders in render/bundle. The
// rasterizer carries the place before in its color and the distances in its world
// position, and a last step turns them into the vector of the pixel.
func (r *RenderPassEncoder) rasterizeMotion(vertexCount, instanceCount int) {
	target, ok := r.colorRasterTarget()
	group := r.bindGroups[0]
	if !ok || group == nil || target.tex == nil {
		return
	}
	uniform, ok := group.desc.Entries[0].Buffer.(*Buffer)
	if !ok || uniform == nil || len(uniform.data) < 160 {
		return
	}
	current, previous := readMat4At(uniform, 0), readMat4At(uniform, 64)
	nowRow, beforeRow := readVec4At(uniform.data, 128), readVec4At(uniform.data, 144)
	shading := &litProgram{motion: &motionProgram{depth: postBindTexture(group, 1)}}
	skinned := strings.Contains(r.pipeline.desc.Label, "skinned")
	var bones, previousBones *Buffer
	if skinned {
		palettes := r.bindGroups[1]
		if palettes == nil || len(palettes.desc.Entries) < 2 {
			return
		}
		bones, _ = palettes.desc.Entries[0].Buffer.(*Buffer)
		previousBones, _ = palettes.desc.Entries[1].Buffer.(*Buffer)
		if bones == nil || previousBones == nil {
			return
		}
	}
	pose := func(palette *Buffer, vertex int, model [16]float32, pos [3]float32) ([4]float32, bool) {
		joints, okJ := readJoints(r.vertexBuffers[3], vertex)
		weights, okW := readWeights(r.vertexBuffers[4], vertex)
		bind, okB := readMat4Stride(r.vertexBuffers[5], vertex, 64)
		at, _, okS := skinVertex(palette, 0, len(palette.data)/64, pos, [3]float32{}, joints, weights)
		return mulMat4Vec4(model, mulMat4Vec4(bind, at)), okJ && okW && okB && okS
	}
	stride := r.pipeline.desc.Vertex.Buffers[1].ArrayStride
	var tri [3]clipVertex
	var scratch [4]clipVertex
	batch := newTriangleBatch()
	defer triangleBatches.Put(batch)
	for inst := range instanceCount {
		model, okNow := readMat4Stride(r.vertexBuffers[1], inst, stride)
		old, okOld := readMat4Stride(r.vertexBuffers[2], inst, 64)
		if !okNow || !okOld {
			return
		}
		for base := 0; base+2 < vertexCount; base += 3 {
			valid := true
			for i := range tri {
				pos, ok := readVec3(r.vertexBuffers[0], base+i)
				var now, before [4]float32
				if skinned {
					var okBefore bool
					now, valid = pose(bones, base+i, model, pos)
					before, okBefore = pose(previousBones, base+i, old, pos)
					ok = ok && valid && okBefore
				} else {
					from, okFrom := readVec3(r.vertexBuffers[3], base+i)
					ok = ok && okFrom
					now = mulMat4Vec4(model, [4]float32{pos[0], pos[1], pos[2], 1})
					before = mulMat4Vec4(old, [4]float32{from[0], from[1], from[2], 1})
				}
				if !ok {
					valid = false
					break
				}
				tri[i] = clipVertex{clip: mulMat4Vec4(current, now), color: mulMat4Vec4(previous, before),
					world: [3]float32{dot4(nowRow, now), dot4(beforeRow, before)}}
			}
			if valid {
				batch.addClipped(target, tri, scratch[:0], shading)
			}
		}
		batch.flush(target, shading)
	}
}

type motionProgram struct{ depth *Texture }

// pixel is fs_main, or fs_mask when the pass reads the depth of the scene.
func (m *motionProgram) pixel(target rasterTarget, x, y int, depth float32, before [4]float32, distances [3]float32) ([4]float32, bool) {
	if m.depth != nil {
		return [4]float32{0, 0, 0, -1}, ndcToDepth(depth) <= readDepth(m.depth, 0, x, y)
	}
	if before[3] <= 0 {
		return [4]float32{}, true
	}
	nowX := (float32(x) + 0.5) / float32(target.width)
	nowY := (float32(y) + 0.5) / float32(target.height)
	return [4]float32{
		float32(before[0]/before[3]*0.5) + 0.5 - nowX, 0.5 - float32(before[1]/before[3]*0.5) - nowY,
		clampRange(distances[0], 0, 60000), clampRange(distances[1], 0.001, 60000),
	}, true
}
