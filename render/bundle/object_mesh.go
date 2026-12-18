package bundle

import (
	"encoding/binary"
	"fmt"
	"math"

	"m31labs.dev/gosx/engine"
	"m31labs.dev/gosx/render/gpu"
)

func (r *Renderer) prepareObjectMeshResources(b engine.RenderBundle) error {
	if len(b.Objects) == 0 {
		for key, res := range r.objectMeshCache {
			destroyObjectMeshResources(res)
			delete(r.objectMeshCache, key)
		}
		return nil
	}
	live := make(map[string]struct{})
	for i, object := range b.Objects {
		if !nativeObjectDrawable(b, object) {
			continue
		}
		key := objectMeshKey(i, object)
		res, err := r.ensureObjectMeshResources(key, i, b, object)
		if err != nil {
			return err
		}
		if res != nil {
			res.shadowMask = nil
			if object.CastShadow && object.MaterialIndex >= 0 && object.MaterialIndex < len(b.Materials) && b.Materials[object.MaterialIndex].AlphaCutoff > 0 {
				mat, err := r.ensureMaterial(resolveObjectMaterialFingerprint(b, object))
				if err != nil {
					return err
				}
				res.shadowMask = mat.shadowMask
			}
		}
		live[key] = struct{}{}
	}
	for key, res := range r.objectMeshCache {
		if _, ok := live[key]; ok {
			continue
		}
		destroyObjectMeshResources(res)
		delete(r.objectMeshCache, key)
	}
	return nil
}

// boardPainterPipelineKey namespaces the painter-order lit pipeline
// inside surfacePipelines, whose entries Renderer.Destroy releases.
const boardPainterPipelineKey = "__board_painter__"

// ensureBoardPainterPipeline builds (once) a lit pipeline variant for the
// 2D board: every board primitive lies at z=0, so the lit pipeline's
// CompareLess depth test lets the FIRST overlapping object win. The
// painter variant does not write depth and passes on equal depth, so
// later objects draw over earlier ones, as painter order requires.
func (r *Renderer) ensureBoardPainterPipeline() (gpu.RenderPipeline, error) {
	if r.surfacePipelines == nil {
		r.surfacePipelines = make(map[string]gpu.RenderPipeline)
	}
	if pipeline := r.surfacePipelines[boardPainterPipelineKey]; pipeline != nil {
		return pipeline, nil
	}
	shader, err := r.device.CreateShaderModule(gpu.ShaderDesc{
		SourceWGSL: litWGSL,
		Label:      "bundle.lit.boardPainter",
	})
	if err != nil {
		return nil, fmt.Errorf("bundle.ensureBoardPainterPipeline: %w", err)
	}
	pipeline, err := r.device.CreateRenderPipeline(gpu.RenderPipelineDesc{
		Vertex: gpu.VertexStageDesc{
			Module:     shader,
			EntryPoint: "vs_main",
			Buffers: []gpu.VertexBufferLayout{
				{ArrayStride: 12, StepMode: gpu.StepVertex, Attributes: []gpu.VertexAttribute{
					{ShaderLocation: 0, Offset: 0, Format: gpu.VertexFormatFloat32x3},
				}},
				{ArrayStride: 12, StepMode: gpu.StepVertex, Attributes: []gpu.VertexAttribute{
					{ShaderLocation: 1, Offset: 0, Format: gpu.VertexFormatFloat32x3},
				}},
				{ArrayStride: 12, StepMode: gpu.StepVertex, Attributes: []gpu.VertexAttribute{
					{ShaderLocation: 2, Offset: 0, Format: gpu.VertexFormatFloat32x3},
				}},
				{ArrayStride: 8, StepMode: gpu.StepVertex, Attributes: []gpu.VertexAttribute{
					{ShaderLocation: 3, Offset: 0, Format: gpu.VertexFormatFloat32x2},
				}},
				{ArrayStride: instanceRecordStride, StepMode: gpu.StepInstance, Attributes: []gpu.VertexAttribute{
					{ShaderLocation: 4, Offset: 0, Format: gpu.VertexFormatFloat32x4},
					{ShaderLocation: 5, Offset: 16, Format: gpu.VertexFormatFloat32x4},
					{ShaderLocation: 6, Offset: 32, Format: gpu.VertexFormatFloat32x4},
					{ShaderLocation: 7, Offset: 48, Format: gpu.VertexFormatFloat32x4},
					{ShaderLocation: 8, Offset: 64, Format: gpu.VertexFormatUint32x4},
				}},
			},
		},
		Fragment: gpu.FragmentStageDesc{
			Module:     shader,
			EntryPoint: "fs_main",
			Targets: []gpu.ColorTargetState{
				{Format: r.hdrFormat, Blend: alphaBlendState(), WriteMask: gpu.ColorWriteAll},
				{Format: gpu.FormatR32Uint, WriteMask: gpu.ColorWriteAll},
			},
		},
		Primitive: gpu.PrimitiveState{
			Topology:  gpu.TopologyTriangleList,
			CullMode:  gpu.CullNone,
			FrontFace: gpu.FrontFaceCCW,
		},
		DepthStencil: &gpu.DepthStencilState{
			Format:            r.depthFormat,
			DepthWriteEnabled: false,
			DepthCompare:      gpu.CompareLessEqual,
		},
		AutoLayout: true,
		Label:      "bundle.lit.boardPainter",
	})
	if err != nil {
		return nil, fmt.Errorf("bundle.ensureBoardPainterPipeline: %w", err)
	}
	r.surfacePipelines[boardPainterPipelineKey] = pipeline
	return pipeline, nil
}

func (r *Renderer) drawObjectMeshes(pass gpu.RenderPassEncoder, b engine.RenderBundle) error {
	if len(b.Objects) == 0 {
		return nil
	}
	pipeline := r.litPipeline
	if IsOrthoCamera2D(b.Camera) {
		painter, err := r.ensureBoardPainterPipeline()
		if err != nil {
			return err
		}
		pipeline = painter
	}
	pass.SetPipeline(pipeline)
	pass.SetBindGroup(0, r.litBindGrp)
	for i, object := range b.Objects {
		if !nativeObjectDrawable(b, object) {
			continue
		}
		res := r.objectMeshCache[objectMeshKey(i, object)]
		if res == nil || res.vertexCount == 0 || res.instance == nil {
			continue
		}
		key := objectMeshKey(i, object)
		fp := resolveObjectMaterialFingerprint(b, object)
		mat, err := r.ensureMaterial(fp)
		if err != nil {
			return fmt.Errorf("bundle.objectMesh: ensure material: %w", err)
		}
		posBuf, normBuf := r.objectVertexDrawSource(key, object.ID, res.positions, res.normals)
		pass.SetBindGroup(1, mat.bindGroup)
		pass.SetVertexBuffer(0, posBuf)
		pass.SetVertexBuffer(1, res.colors)
		pass.SetVertexBuffer(2, normBuf)
		pass.SetVertexBuffer(3, res.uvs)
		pass.SetVertexBuffer(4, res.instance)
		pass.Draw(res.vertexCount, 1, 0, 0)
	}
	return nil
}

func resolveObjectMaterialFingerprint(b engine.RenderBundle, object engine.RenderObject) materialFingerprint {
	if object.MaterialIndex < 0 || object.MaterialIndex >= len(b.Materials) {
		return defaultVertexColorMaterial()
	}
	return materialFromRender(b.Materials[object.MaterialIndex])
}

func objectMeshKey(index int, object engine.RenderObject) string {
	return fmt.Sprintf("%d:%s:%d:%d:%d", index, object.ID, object.MaterialIndex, object.VertexOffset, object.VertexCount)
}

func nativeObjectDrawable(b engine.RenderBundle, object engine.RenderObject) bool {
	if object.ViewCulled || object.VertexCount < 3 || object.VertexCount%3 != 0 {
		return false
	}
	if !objectComponentRangeOK(b.WorldPositions, object, 3) {
		return false
	}
	// Legacy engine-VM objects use WorldPositions as line-list data and do not
	// carry normals or UVs. Require at least one mesh attribute stream so the
	// native path does not reinterpret helper lines as triangles.
	return objectComponentRangeOK(b.WorldNormals, object, 3) || objectComponentRangeOK(b.WorldUVs, object, 2)
}

func objectComponentRangeOK(values []float64, object engine.RenderObject, components int) bool {
	if components <= 0 || object.VertexOffset < 0 || object.VertexCount <= 0 {
		return false
	}
	start := object.VertexOffset * components
	end := start + object.VertexCount*components
	return start >= 0 && start <= end && end <= len(values)
}

// bytesHash64 returns a 4-lane FNV-1a hash of data. Each lane starts from
// the FNV offset basis (advanced by the prime for distinct lane seeds) and
// folds in one 8-byte little-endian word per 32-byte block; remaining words
// cycle through the lanes and any tail bytes fold into the first lane.
// The lanes are then combined in order together with the length, so a
// change to any byte changes the result (up to FNV collision odds).
func bytesHash64(data []byte) uint64 {
	const (
		fnvOffset64 = 14695981039346656037
		fnvPrime64  = 1099511628211
	)
	h0 := uint64(fnvOffset64)
	h1 := h0 * fnvPrime64
	h2 := h1 * fnvPrime64
	h3 := h2 * fnvPrime64
	i := 0
	for ; i+32 <= len(data); i += 32 {
		h0 = (h0 ^ binary.LittleEndian.Uint64(data[i:i+8])) * fnvPrime64
		h1 = (h1 ^ binary.LittleEndian.Uint64(data[i+8:i+16])) * fnvPrime64
		h2 = (h2 ^ binary.LittleEndian.Uint64(data[i+16:i+24])) * fnvPrime64
		h3 = (h3 ^ binary.LittleEndian.Uint64(data[i+24:i+32])) * fnvPrime64
	}
	lane := 0
	for ; i+8 <= len(data); i += 8 {
		word := binary.LittleEndian.Uint64(data[i : i+8])
		switch lane {
		case 0:
			h0 = (h0 ^ word) * fnvPrime64
		case 1:
			h1 = (h1 ^ word) * fnvPrime64
		case 2:
			h2 = (h2 ^ word) * fnvPrime64
		default:
			h3 = (h3 ^ word) * fnvPrime64
		}
		lane++
	}
	for _, b := range data[i:] {
		h0 = (h0 ^ uint64(b)) * fnvPrime64
	}
	h := h0
	h = (h ^ h1) * fnvPrime64
	h = (h ^ h2) * fnvPrime64
	h = (h ^ h3) * fnvPrime64
	h = (h ^ uint64(len(data))) * fnvPrime64
	return h
}

func (r *Renderer) ensureObjectMeshResources(key string, index int, b engine.RenderBundle, object engine.RenderObject) (*objectMeshResources, error) {
	positions := objectPositionBytes(b, object)
	colors := objectColorBytes(b, object)
	normals := objectNormalBytes(b, object)
	uvs := objectUVBytes(b, object)
	instance := objectInstanceBytes(r.pickBaseForObject(index))
	if len(positions) == 0 || len(colors) == 0 || len(normals) == 0 || len(uvs) == 0 || len(instance) == 0 {
		return nil, nil
	}
	if cached := r.objectMeshCache[key]; cached != nil &&
		cached.positionLen == len(positions) &&
		cached.colorLen == len(colors) &&
		cached.normalLen == len(normals) &&
		cached.uvLen == len(uvs) &&
		cached.instanceLen == len(instance) {
		posH, colH, normH, uvH, instH := bytesHash64(positions), bytesHash64(colors), bytesHash64(normals), bytesHash64(uvs), bytesHash64(instance)
		if !cached.haveHashes || cached.posHash != posH {
			r.device.Queue().WriteBuffer(cached.positions, 0, positions)
		}
		if !cached.haveHashes || cached.colorHash != colH {
			r.device.Queue().WriteBuffer(cached.colors, 0, colors)
		}
		if !cached.haveHashes || cached.normalHash != normH {
			r.device.Queue().WriteBuffer(cached.normals, 0, normals)
		}
		if !cached.haveHashes || cached.uvHash != uvH {
			r.device.Queue().WriteBuffer(cached.uvs, 0, uvs)
		}
		if !cached.haveHashes || cached.instanceHash != instH {
			r.device.Queue().WriteBuffer(cached.instance, 0, instance)
		}
		cached.posHash = posH
		cached.colorHash = colH
		cached.normalHash = normH
		cached.uvHash = uvH
		cached.instanceHash = instH
		cached.haveHashes = true
		cached.vertexCount = object.VertexCount
		return cached, nil
	}
	if old := r.objectMeshCache[key]; old != nil {
		destroyObjectMeshResources(old)
	}
	posBuf, err := r.uploadVertexBytes(positions, "bundle.object.positions:"+key)
	if err != nil {
		return nil, err
	}
	colorBuf, err := r.uploadVertexBytes(colors, "bundle.object.colors:"+key)
	if err != nil {
		posBuf.Destroy()
		return nil, err
	}
	normalBuf, err := r.uploadVertexBytes(normals, "bundle.object.normals:"+key)
	if err != nil {
		posBuf.Destroy()
		colorBuf.Destroy()
		return nil, err
	}
	uvBuf, err := r.uploadVertexBytes(uvs, "bundle.object.uvs:"+key)
	if err != nil {
		posBuf.Destroy()
		colorBuf.Destroy()
		normalBuf.Destroy()
		return nil, err
	}
	instanceBuf, err := r.uploadVertexBytes(instance, "bundle.object.instance:"+key)
	if err != nil {
		posBuf.Destroy()
		colorBuf.Destroy()
		normalBuf.Destroy()
		uvBuf.Destroy()
		return nil, err
	}
	res := &objectMeshResources{
		positions:    posBuf,
		colors:       colorBuf,
		normals:      normalBuf,
		uvs:          uvBuf,
		instance:     instanceBuf,
		positionLen:  len(positions),
		colorLen:     len(colors),
		normalLen:    len(normals),
		uvLen:        len(uvs),
		instanceLen:  len(instance),
		vertexCount:  object.VertexCount,
		posHash:      bytesHash64(positions),
		colorHash:    bytesHash64(colors),
		normalHash:   bytesHash64(normals),
		uvHash:       bytesHash64(uvs),
		instanceHash: bytesHash64(instance),
		haveHashes:   true,
	}
	r.objectMeshCache[key] = res
	return res, nil
}

func objectPositionBytes(b engine.RenderBundle, object engine.RenderObject) []byte {
	start := object.VertexOffset * 3
	end := start + object.VertexCount*3
	if start < 0 || end > len(b.WorldPositions) || start > end {
		return nil
	}
	return float64sToFloat32Bytes(b.WorldPositions[start:end])
}

func objectColorBytes(b engine.RenderBundle, object engine.RenderObject) []byte {
	out := make([]float32, object.VertexCount*3)
	if objectComponentRangeOK(b.WorldColors, object, 4) {
		start := object.VertexOffset * 4
		for i := 0; i < object.VertexCount; i++ {
			src := start + i*4
			dst := i * 3
			out[dst+0] = float32(b.WorldColors[src+0])
			out[dst+1] = float32(b.WorldColors[src+1])
			out[dst+2] = float32(b.WorldColors[src+2])
		}
		return float32sToBytes(out)
	}
	if objectComponentRangeOK(b.WorldColors, object, 3) {
		start := object.VertexOffset * 3
		for i := 0; i < object.VertexCount; i++ {
			src := start + i*3
			dst := i * 3
			out[dst+0] = float32(b.WorldColors[src+0])
			out[dst+1] = float32(b.WorldColors[src+1])
			out[dst+2] = float32(b.WorldColors[src+2])
		}
		return float32sToBytes(out)
	}
	color := [3]float32{0.8, 0.8, 0.8}
	if object.MaterialIndex >= 0 && object.MaterialIndex < len(b.Materials) {
		color = parseCSSColor(b.Materials[object.MaterialIndex].Color, color)
	}
	for i := 0; i < object.VertexCount; i++ {
		dst := i * 3
		out[dst+0] = color[0]
		out[dst+1] = color[1]
		out[dst+2] = color[2]
	}
	return float32sToBytes(out)
}

func objectNormalBytes(b engine.RenderBundle, object engine.RenderObject) []byte {
	if objectComponentRangeOK(b.WorldNormals, object, 3) {
		start := object.VertexOffset * 3
		end := start + object.VertexCount*3
		return float64sToFloat32Bytes(b.WorldNormals[start:end])
	}
	return flatObjectNormalBytes(b, object)
}

func flatObjectNormalBytes(b engine.RenderBundle, object engine.RenderObject) []byte {
	start := object.VertexOffset * 3
	end := start + object.VertexCount*3
	if start < 0 || end > len(b.WorldPositions) || start > end {
		return nil
	}
	out := make([]float32, object.VertexCount*3)
	for tri := 0; tri+2 < object.VertexCount; tri += 3 {
		p0 := objectPositionAt(b, object, tri)
		p1 := objectPositionAt(b, object, tri+1)
		p2 := objectPositionAt(b, object, tri+2)
		n := triangleNormal(p0, p1, p2)
		for j := 0; j < 3; j++ {
			dst := (tri + j) * 3
			out[dst+0] = n[0]
			out[dst+1] = n[1]
			out[dst+2] = n[2]
		}
	}
	return float32sToBytes(out)
}

func objectPositionAt(b engine.RenderBundle, object engine.RenderObject, vertex int) [3]float32 {
	idx := (object.VertexOffset + vertex) * 3
	if idx < 0 || idx+2 >= len(b.WorldPositions) {
		return [3]float32{}
	}
	return [3]float32{
		float32(b.WorldPositions[idx+0]),
		float32(b.WorldPositions[idx+1]),
		float32(b.WorldPositions[idx+2]),
	}
}

func objectUVBytes(b engine.RenderBundle, object engine.RenderObject) []byte {
	if objectComponentRangeOK(b.WorldUVs, object, 2) {
		start := object.VertexOffset * 2
		end := start + object.VertexCount*2
		return float64sToFloat32Bytes(b.WorldUVs[start:end])
	}
	return make([]byte, object.VertexCount*2*4)
}

func objectUVAt(b engine.RenderBundle, object engine.RenderObject, vertex int) [2]float32 {
	idx := (object.VertexOffset + vertex) * 2
	if idx < 0 || idx+1 >= len(b.WorldUVs) {
		return [2]float32{}
	}
	return [2]float32{float32(b.WorldUVs[idx]), float32(b.WorldUVs[idx+1])}
}

func raycastWorldObject(ray pickRay, b engine.RenderBundle, object engine.RenderObject) (primitiveHit, bool) {
	var best primitiveHit
	best.depth = float32(math.Inf(1))
	found := false
	for tri := 0; tri+2 < object.VertexCount; tri += 3 {
		p0 := objectPositionAt(b, object, tri)
		p1 := objectPositionAt(b, object, tri+1)
		p2 := objectPositionAt(b, object, tri+2)
		dist, u, v, ok := rayIntersectsTriangle(ray.origin, ray.dir, p0, p1, p2)
		if !ok || dist >= best.depth {
			continue
		}
		w := 1 - u - v
		best = primitiveHit{
			triangleIndex: tri / 3,
			localPosition: barycentric3(p0, p1, p2, w, u, v),
			worldPosition: [3]float32{
				ray.origin[0] + float32(ray.dir[0]*dist),
				ray.origin[1] + float32(ray.dir[1]*dist),
				ray.origin[2] + float32(ray.dir[2]*dist),
			},
			uv:    barycentric2(objectUVAt(b, object, tri), objectUVAt(b, object, tri+1), objectUVAt(b, object, tri+2), w, u, v),
			depth: dist,
		}
		found = true
	}
	return best, found
}

func objectInstanceBytes(pickBase uint32) []byte {
	return instanceRecordBytes([]float64{
		1, 0, 0, 0,
		0, 1, 0, 0,
		0, 0, 1, 0,
		0, 0, 0, 1,
	}, 1, pickBase)
}

func destroyObjectMeshResources(res *objectMeshResources) {
	if res == nil {
		return
	}
	if res.positions != nil {
		res.positions.Destroy()
	}
	if res.colors != nil {
		res.colors.Destroy()
	}
	if res.normals != nil {
		res.normals.Destroy()
	}
	if res.uvs != nil {
		res.uvs.Destroy()
	}
	if res.instance != nil {
		res.instance.Destroy()
	}
}
