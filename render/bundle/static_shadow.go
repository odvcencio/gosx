package bundle

import (
	"math"

	"m31labs.dev/gosx/engine"
	"m31labs.dev/gosx/render/gpu"
)

// The static shadow layer.
//
// A caster marked StaticShadow (engine.RenderInstancedMesh.StaticShadow or
// engine.RenderObject.StaticShadow) casts into one extra depth map instead of
// the cascades. The map is array layer staticShadowLayer of the shadow texture.
// It is fitted to the bounding box of the static casters, not to the camera, so
// it covers fixed geometry that lies far outside the cascades. It is drawn when
// the light direction or a static caster changes, and left alone otherwise.
// The lit shader reads it next to the cascades and takes the darker of the two.
//
// The browser renderers build the same layer (client/js/bootstrap-src
// sceneShadowStaticLightSpaceMatrix); the fit below mirrors it.

// staticShadowLayer is the array layer of the shadow map that holds the static
// layer. It follows the cascades.
const staticShadowLayer = cascadeCount

// shadowLayerCount is the layer count of the shadow texture: the cascades plus
// the static layer.
const shadowLayerCount = cascadeCount + 1

// staticShadowDepthBias is the depth bias the lit shader subtracts from the
// receiver depth in the static layer. The fit is a box of depth 4R for a
// bounding radius R, so one texel of a 2048 map is R/1024 wide: the bias is
// about six texels of world depth at any scale.
const staticShadowDepthBias = 0.0015

// staticShadowFrame is what one frame knows about the static layer.
type staticShadowFrame struct {
	// active is true when the frame has a static caster and a light that reads
	// the shadow map.
	active bool
	// matrix is the GL-clip light view-projection of the layer.
	matrix mat4
	// key identifies the light direction and the static casters. The layer is
	// drawn again when it changes.
	key uint64
}

// staticShadowLightMatrix fits one orthographic map to an axis-aligned box. It
// follows sceneShadowLightSpaceMatrix in the browser: the map spans the box's
// bounding sphere in light x and y, and 2R either side of its centre in depth,
// so receivers behind the casters, along the light, still land inside it.
func staticShadowLightMatrix(lightDir [3]float32, lo, hi [3]float32) mat4 {
	cx, cy, cz := (lo[0]+hi[0])*0.5, (lo[1]+hi[1])*0.5, (lo[2]+hi[2])*0.5
	ex, ey, ez := (hi[0]-lo[0])*0.5, (hi[1]-lo[1])*0.5, (hi[2]-lo[2])*0.5
	radius := float32(math.Sqrt(float64(float32(ex*ex) + float32(ey*ey) + float32(ez*ez))))
	if radius < 0.01 {
		radius = 10
	}
	frame := lightFrameMatrix(lightDir)
	// Centre in the light frame, then 2R in front of the eye.
	lx := float32(frame[0]*cx) + float32(frame[4]*cy) + float32(frame[8]*cz)
	ly := float32(frame[1]*cx) + float32(frame[5]*cy) + float32(frame[9]*cz)
	lz := float32(frame[2]*cx) + float32(frame[6]*cy) + float32(frame[10]*cz)
	view := mat4Mul(mat4Translate(-lx, -ly, -lz-2*radius), frame)
	proj := mat4Orthographic(2*radius, 0.01, 4*radius)
	return mat4Mul(proj, view)
}

// staticShadowBounds returns the box of every static caster, and a key that
// changes when the casters, their transforms or their geometry change. ok is
// false when the frame has none.
func (r *Renderer) staticShadowBounds(b engine.RenderBundle) (lo, hi [3]float32, key uint64, ok bool) {
	const (
		offset = uint64(14695981039346656037)
		prime  = uint64(1099511628211)
	)
	key = offset
	lo = [3]float32{float32(math.Inf(1)), float32(math.Inf(1)), float32(math.Inf(1))}
	hi = [3]float32{float32(math.Inf(-1)), float32(math.Inf(-1)), float32(math.Inf(-1))}
	grow := func(x, y, z, pad float32) {
		for axis, v := range [3]float32{x, y, z} {
			if v-pad < lo[axis] {
				lo[axis] = v - pad
			}
			if v+pad > hi[axis] {
				hi[axis] = v + pad
			}
		}
	}
	for i := range r.meshStates {
		st := &r.meshStates[i]
		if !st.drawable || !st.castShadow || !st.staticShadow {
			continue
		}
		ok = true
		transforms := b.InstancedMeshes[i].Transforms
		key = (key ^ bytesHash64(float64Bytes(liveTransforms(transforms, st.instanceCount)))) * prime
		key = staticMaskKey(key, st.fp)
		if st.meshVertices != nil {
			key = (key ^ st.meshVertices.hash) * prime
		}
		for _, c := range []byte(st.key) {
			key = (key ^ uint64(c)) * prime
		}
		for inst := 0; inst < st.instanceCount && inst*16+15 < len(transforms); inst++ {
			m := transforms[inst*16 : inst*16+16]
			var model mat4
			for k := range model {
				model[k] = float32(m[k])
			}
			grow(model[12], model[13], model[14], instanceCullRadius(st.radius, model))
		}
	}
	for _, object := range b.Objects {
		if !object.CastShadow || !object.StaticShadow || !nativeObjectDrawable(b, object) {
			continue
		}
		if object.MaterialIndex >= 0 && object.MaterialIndex < len(b.Materials) && (b.Materials[object.MaterialIndex].AlphaCutoff > 0 || b.Materials[object.MaterialIndex].DoubleSided) {
			key = staticMaskKey(key, resolveObjectMaterialFingerprint(b, object))
			if objectComponentRangeOK(b.WorldUVs, object, 2) {
				start := object.VertexOffset * 2
				key = (key ^ bytesHash64(float64Bytes(b.WorldUVs[start:start+object.VertexCount*2]))) * prime
			}
		}
		ok = true
		start := object.VertexOffset * 3
		end := start + object.VertexCount*3
		key = (key ^ bytesHash64(float64Bytes(b.WorldPositions[start:end]))) * prime
		for k := start; k < end; k += 3 {
			x, y, z := b.WorldPositions[k], b.WorldPositions[k+1], b.WorldPositions[k+2]
			grow(float32(x), float32(y), float32(z), 0)
		}
	}
	return lo, hi, key, ok
}

// resolveStaticShadow decides whether the frame has a static layer and fits it.
// shadowLightIndex is the light that reads the shadow map, or -1.
func (r *Renderer) resolveStaticShadow(b engine.RenderBundle, lightDir [3]float32, shadowLightIndex int) staticShadowFrame {
	if shadowLightIndex < 0 {
		return staticShadowFrame{}
	}
	lo, hi, key, ok := r.staticShadowBounds(b)
	if !ok {
		return staticShadowFrame{}
	}
	matrix := staticShadowLightMatrix(lightDir, lo, hi)
	for _, v := range matrix {
		if math.IsNaN(float64(v)) || math.IsInf(float64(v), 0) {
			return staticShadowFrame{}
		}
	}
	for _, v := range lightDir {
		key = (key ^ uint64(math.Float32bits(v))) * 1099511628211
	}
	return staticShadowFrame{active: true, matrix: matrix, key: key}
}

// recordStaticShadowPass draws the static casters into the static layer when
// the layer is stale, and does nothing when the light and the casters match the
// last drawn layer. The pass ignores the camera: nothing is culled.
func (r *Renderer) recordStaticShadowPass(enc gpu.CommandEncoder, b engine.RenderBundle, frame staticShadowFrame) bool {
	if !frame.active || (r.staticShadowDrawn && r.staticShadowKey == frame.key) {
		return false
	}
	r.shadowDepthAttachment[staticShadowLayer] = gpu.RenderPassDepthStencilAttachment{
		View:            r.shadowLayerViews[staticShadowLayer],
		DepthLoadOp:     gpu.LoadOpClear,
		DepthStoreOp:    gpu.StoreOpStore,
		DepthClearValue: 1.0,
	}
	pass := enc.BeginRenderPass(gpu.RenderPassDesc{
		DepthStencilAttachment: &r.shadowDepthAttachment[staticShadowLayer],
		Label:                  "bundle.shadow.static",
	})
	pass.SetPipeline(r.shadowPipeline)
	pass.SetBindGroup(0, r.shadowBindGrps[staticShadowLayer])
	masked := false
	for i := range r.meshStates {
		st := &r.meshStates[i]
		if !st.drawable || !st.castShadow || !st.staticShadow {
			continue
		}
		r.bindShadowMask(pass, staticShadowLayer, &masked, st.mat.shadowMask, st.prim.uvs)
		pass.SetVertexBuffer(0, st.prim.positions)
		pass.SetVertexBuffer(1, st.cull.inputBuf)
		pass.Draw(st.vertexCount, st.instanceCount, 0, 0)
	}
	for i, object := range b.Objects {
		if !object.CastShadow || !object.StaticShadow || !nativeObjectDrawable(b, object) {
			continue
		}
		res := r.objectMeshCache[objectMeshKey(i, object)]
		if res == nil || res.vertexCount == 0 || res.instance == nil {
			continue
		}
		r.bindShadowMask(pass, staticShadowLayer, &masked, res.shadowMask, res.uvs)
		pass.SetVertexBuffer(0, res.positions)
		pass.SetVertexBuffer(1, res.instance)
		pass.Draw(res.vertexCount, 1, 0, 0)
	}
	pass.End()
	return true
}
