package bundle

import (
	"fmt"
	"math"
	"slices"

	"m31labs.dev/gosx/engine"
	"m31labs.dev/gosx/render/gpu"
)

// Local shadows are the shadows of every light but the one with the cascades:
// spot lights and further directional lights with one map each, and point lights
// with six. The maps are the layers of one depth array, fitted and compared as
// the browser renderers do. All maps get the size of the largest one that a light
// asks for, and every caster is drawn into each of them in every frame.

const (
	// maxLocalShadowMaps is the size of the browser's shadow atlas in tiles.
	maxLocalShadowMaps = 64
	// localShadowTexels bounds the texels of all maps together.
	localShadowTexels = 4096 * 4096
	localShadowSize   = 256 // of a light that names no size
	// localShadowRecordSize is the size of a LocalShadow in litWGSL.
	localShadowRecordSize = 80
)

// cubeFaces are the views of a point light: a direction and an up vector.
var cubeFaces = [6][2][3]float32{
	{{1, 0, 0}, {0, 1, 0}}, {{-1, 0, 0}, {0, 1, 0}},
	{{0, 1, 0}, {0, 0, -1}}, {{0, -1, 0}, {0, 0, 1}},
	{{0, 0, 1}, {0, 1, 0}}, {{0, 0, -1}, {0, 1, 0}},
}

// localShadowMap is one layer of the depth array.
type localShadowMap struct {
	uniform gpu.Buffer
	opaque  gpu.BindGroup
	masked  gpu.BindGroup // nil until a masked caster needs it
}

type localShadows struct {
	texture gpu.Texture // nil until a light needs a map
	view    gpu.TextureView
	layers  []gpu.TextureView
	size    int
	maps    []localShadowMap
	records gpu.Buffer
	matrix  []mat4 // of the maps of this frame
	// The places of the meshes and objects of this frame, for culling.
	meshes, objects []casterBox
}

// localShadowMapCount returns how many maps the shadow of a light takes, or zero
// for a light that casts none. primary is the light with the cascades.
func localShadowMapCount(lights []engine.RenderLight, index, primary int) int {
	if !lights[index].CastShadow || index == primary {
		return 0
	}
	switch lightKindCode(lights[index].Kind) {
	case lightKindDirectional, lightKindSpot, lightKindRectArea:
		return 1
	case lightKindPoint:
		return len(cubeFaces)
	}
	return 0
}

// localShadowFits reports whether the maps of a light fit behind those of the
// lights before it.
func localShadowFits(lights []engine.RenderLight, index, primary int) bool {
	used := 0
	for i := range lights[:index+1] {
		if count := localShadowMapCount(lights, i, primary); used+count <= maxLocalShadowMaps {
			used += count
		} else if i == index {
			return false
		}
	}
	return localShadowMapCount(lights, index, primary) > 0
}

// resolveLocalShadows fits the maps of this frame and writes the place of the
// first map of each light, plus one, into its record.
func (r *Renderer) resolveLocalShadows(b *engine.RenderBundle, primary int) error {
	r.local.matrix = r.local.matrix[:0]
	// Most scenes stop here: the box of the scene costs time for every instance.
	wanted := false
	for i := range b.Lights {
		wanted = wanted || localShadowMapCount(b.Lights, i, primary) > 0
	}
	if !wanted || len(b.Lights) > len(r.lightRecords) || !r.anyCaster(b) {
		return r.uploadLocalShadows(nil, localShadowSize)
	}
	lo, hi := r.sceneBounds(b)
	size := 0
	var records []float32
	for i := range b.Lights {
		if !localShadowFits(b.Lights, i, primary) {
			continue
		}
		light := &b.Lights[i]
		matrices := localShadowMatrices(light, lo, hi)
		if len(matrices) == 0 {
			continue
		}
		asked := light.ShadowSize
		if asked <= 0 {
			asked = localShadowSize
		}
		asked = min(max(asked, 128), 4096)
		size = max(size, asked)
		r.lightRecords[i][14] = float32(len(r.local.matrix) + 1)
		softness := max(0, float32(light.ShadowSoftness))
		for _, m := range matrices {
			r.local.matrix = append(r.local.matrix, m)
			records = append(append(records, m[:]...), r.lightRecords[i][13], softness, 1/float32(asked), 0)
		}
	}
	for size > 128 && len(r.local.matrix)*size*size > localShadowTexels {
		size /= 2
	}
	return r.uploadLocalShadows(records, max(size, 128))
}

// areaShadowAngle is half the angle that the shadow of an area light covers,
// seen from the center of the light, as in the browser.
const areaShadowAngle = 1.35

// localShadowMatrices returns the views of the maps of a light, with clip depth
// from -w to w. A spot light whose cone does not fit in one view has none.
func localShadowMatrices(light *engine.RenderLight, lo, hi [3]float32) []mat4 {
	at := [3]float32{float32(light.X), float32(light.Y), float32(light.Z)}
	view := mat4Translate(-at[0], -at[1], -at[2])
	reach := float32(light.Range)
	if lightKindCode(light.Kind) == lightKindPoint {
		far := reach
		if far <= 1e-20 { // scene.Zero is no limit
			var square float32
			for axis, v := range at {
				d := max(abs32(lo[axis]-v), abs32(hi[axis]-v))
				square += float32(d * d)
			}
			far = float32(math.Sqrt(float64(square))) * 1.05
		}
		far = max(far, 0.5)
		projection := mat4Perspective(math.Pi/2, 1, min(0.1, far*0.05), far)
		out := make([]mat4, 0, len(cubeFaces))
		for _, face := range cubeFaces {
			out = append(out, mat4Mul(projection, mat4Mul(mat4LookAt([3]float32{}, face[0], face[1]), view)))
		}
		return out
	}

	direction := normalize3(float32(light.DirectionX), float32(light.DirectionY), float32(light.DirectionZ))
	if light.DirectionX == 0 && light.DirectionY == 0 && light.DirectionZ == 0 {
		direction = [3]float32{0, -1, 0}
	}
	if lightKindCode(light.Kind) == lightKindDirectional {
		return []mat4{staticShadowLightMatrix(direction, lo, hi)}
	}
	angle := float32(light.Angle)
	if angle <= 0 {
		angle = math.Pi / 6
	}
	if lightKindCode(light.Kind) == lightKindRectArea {
		angle = areaShadowAngle
	}
	if angle >= math.Pi/2 {
		return nil
	}
	// The map reaches the farthest corner of the scene in front of the light.
	var far float32
	for corner := range 8 {
		var depth float32
		for axis := range 3 {
			c := lo[axis]
			if corner>>axis&1 != 0 {
				c = hi[axis]
			}
			depth += float32((c - at[axis]) * direction[axis])
		}
		far = max(far, depth)
	}
	if far <= 0 {
		far = 10
	}
	if reach > 1e-20 {
		far = min(far, reach)
	}
	near := min(0.1, max(0.01, far*0.001))
	if near >= far {
		near = far * 0.5
	}
	// A corner exactly at the far plane must not fall behind it by rounding.
	projection := mat4Perspective(2*angle, 1, near, far*1.001)
	return []mat4{mat4Mul(projection, mat4Mul(lightFrameMatrix(direction), view))}
}

func abs32(v float32) float32 { return max(v, -v) }

func (r *Renderer) anyCaster(b *engine.RenderBundle) bool {
	return r.terrain.casts() || slices.ContainsFunc(r.meshStates, func(st meshFrameState) bool { return st.drawable && st.castShadow }) ||
		slices.ContainsFunc(b.Objects, func(o engine.RenderObject) bool { return o.CastShadow && nativeObjectDrawable(b, o) })
}

// casterBox holds a mesh with all its instances, or a world-space object. An
// empty box, with lo above hi, belongs to one that is not drawn.
type casterBox struct{ lo, hi [3]float32 }

func emptyBox() casterBox {
	inf := float32(math.Inf(1))
	return casterBox{[3]float32{inf, inf, inf}, [3]float32{-inf, -inf, -inf}}
}

func (c *casterBox) grow(x, y, z, pad float32) {
	for axis, v := range [3]float32{x, y, z} {
		c.lo[axis], c.hi[axis] = min(c.lo[axis], v-pad), max(c.hi[axis], v+pad)
	}
}

// outside reports whether the whole box lies behind one of the planes.
func (c *casterBox) outside(planes *[6][4]float32) bool {
	for _, plane := range planes {
		distance := plane[3]
		for axis := range 3 {
			corner := c.lo[axis]
			if plane[axis] > 0 {
				corner = c.hi[axis]
			}
			distance += float32(plane[axis] * corner)
		}
		if distance < 0 {
			return true
		}
	}
	return false
}

func instancesBox(transforms []float64, count int, radius float32) casterBox {
	box := emptyBox()
	for inst := 0; inst < count && inst*16+15 < len(transforms); inst++ {
		model := mat4FromFloat64(transforms[inst*16 : inst*16+16])
		box.grow(model[12], model[13], model[14], instanceCullRadius(radius, model))
	}
	return box
}

// pointsBox is the box of a list of coordinates. The plain comparisons take a
// fraction of the time of min and max, which look for NaN.
func pointsBox(points []float64) casterBox {
	inf := math.Inf(1)
	x0, y0, z0, x1, y1, z1 := inf, inf, inf, -inf, -inf, -inf
	for ; len(points) >= 3; points = points[3:] {
		x, y, z := points[0], points[1], points[2]
		if x < x0 {
			x0 = x
		}
		if x > x1 {
			x1 = x
		}
		if y < y0 {
			y0 = y
		}
		if y > y1 {
			y1 = y
		}
		if z < z0 {
			z0 = z
		}
		if z > z1 {
			z1 = z
		}
	}
	return casterBox{[3]float32{float32(x0), float32(y0), float32(z0)}, [3]float32{float32(x1), float32(y1), float32(z1)}}
}

// sceneBounds is the box of everything that a frame draws, casters and
// receivers. It keeps the box of each mesh and object for drawCasters.
func (r *Renderer) sceneBounds(b *engine.RenderBundle) (lo, hi [3]float32) {
	whole := emptyBox()
	r.local.meshes, r.local.objects = r.local.meshes[:0], r.local.objects[:0]
	keep := func(list *[]casterBox, box casterBox) {
		*list = append(*list, box)
		for axis := range 3 {
			whole.lo[axis], whole.hi[axis] = min(whole.lo[axis], box.lo[axis]), max(whole.hi[axis], box.hi[axis])
		}
	}
	for i := range r.meshStates {
		st := &r.meshStates[i]
		box := emptyBox()
		if st.drawable {
			mesh := &b.InstancedMeshes[i]
			st.compared = true
			st.held = st.cull.holds(mesh.Transforms, liveColors(mesh.Colors, st.instanceCount), st.instanceCount, st.pickBase, windLane(mesh.Wind))
			if st.held && st.cull.haveBox && st.cull.boxRadius == st.radius {
				box = st.cull.box
			} else {
				box = instancesBox(mesh.Transforms, st.instanceCount, st.radius)
				st.cull.haveBox = false
			}
		}
		keep(&r.local.meshes, box)
	}
	for _, object := range b.Objects {
		box := emptyBox()
		if nativeObjectDrawable(b, object) {
			start := object.VertexOffset * 3
			box = pointsBox(b.WorldPositions[start : start+object.VertexCount*3])
		}
		keep(&r.local.objects, box)
	}
	ground := r.terrain.box()
	for axis := range 3 {
		whole.lo[axis], whole.hi[axis] = min(whole.lo[axis], ground.lo[axis]), max(whole.hi[axis], ground.hi[axis])
	}
	return whole.lo, whole.hi
}

// uploadLocalShadows makes room for the maps of this frame. A scene without them
// binds the cascades in their place, which the shader never reads there.
func (r *Renderer) uploadLocalShadows(records []float32, size int) error {
	s := &r.local
	count := len(s.matrix)
	if count > 0 && (size != s.size || count > len(s.layers)) {
		texture, err := r.device.CreateTexture(gpu.TextureDesc{
			// Two layers at least, so that the view is one of an array.
			Width: size, Height: size, DepthOrArrayLayers: max(count, 2), Format: gpu.FormatDepth32Float,
			Usage: gpu.TextureUsageRenderAttachment | gpu.TextureUsageTextureBinding, Label: "bundle.shadow.local",
		})
		if err != nil {
			return fmt.Errorf("bundle: create the shadow maps: %w", err)
		}
		if s.texture != nil {
			s.texture.Destroy()
		}
		s.texture, s.view, s.size, s.layers = texture, texture.CreateView(), size, s.layers[:0]
		for i := range count {
			s.layers = append(s.layers, texture.CreateLayerView(i))
		}
		r.envBindGroupKey = "" // the lit bind groups hold the old texture
	}
	if s.records == nil {
		buffer, err := r.device.CreateBuffer(gpu.BufferDesc{Size: maxLocalShadowMaps * localShadowRecordSize,
			Usage: gpu.BufferUsageStorage | gpu.BufferUsageCopyDst, Label: "bundle.shadow.local.records"})
		if err != nil {
			return fmt.Errorf("bundle: create the records of the shadow maps: %w", err)
		}
		s.records = buffer
	}
	if count == 0 {
		return nil
	}
	r.device.Queue().WriteBuffer(s.records, 0, float32sToBytes(records))
	for i := range s.matrix {
		if i == len(s.maps) {
			uniform, err := r.device.CreateBuffer(gpu.BufferDesc{Size: shadowUniformSize, Usage: gpu.BufferUsageUniform | gpu.BufferUsageCopyDst, Label: "bundle.shadow.local.uniforms"})
			if err != nil {
				return fmt.Errorf("bundle: create the uniforms of shadow map %d: %w", i, err)
			}
			opaque, err := r.newShadowGroup(r.shadowBGLayout, uniform)
			if err != nil {
				uniform.Destroy()
				return err
			}
			s.maps = append(s.maps, localShadowMap{uniform: uniform, opaque: opaque})
		}
		// The 1 is ShadowUniforms.sides.x.
		r.device.Queue().WriteBuffer(s.maps[i].uniform, 0, float32sToBytes(append(s.matrix[i][:], 1, 0, 0, 0)))
	}
	return nil
}

func (r *Renderer) newShadowGroup(layout gpu.BindGroupLayout, uniform gpu.Buffer) (gpu.BindGroup, error) {
	group, err := r.device.CreateBindGroup(gpu.BindGroupDesc{
		Layout: layout, Label: "bundle.shadow.local.bindgroup",
		Entries: []gpu.BindGroupEntry{{Binding: 0, Buffer: uniform, Size: shadowUniformSize}},
	})
	if err != nil {
		return nil, fmt.Errorf("bundle: create the bind group of a shadow map: %w", err)
	}
	return group, nil
}

func (r *Renderer) recordLocalShadowPasses(enc gpu.CommandEncoder, b *engine.RenderBundle) error {
	for i := range r.local.matrix {
		m := &r.local.maps[i]
		// The pipeline of masked casters appears with the first of them.
		if m.masked == nil && r.shadowMaskPipeline != nil {
			masked, err := r.newShadowGroup(r.shadowMaskPipeline.GetBindGroupLayout(0), m.uniform)
			if err != nil {
				return err
			}
			m.masked = masked
		}
		pass := enc.BeginRenderPass(gpu.RenderPassDesc{
			DepthStencilAttachment: &gpu.RenderPassDepthStencilAttachment{
				View: r.local.layers[i], DepthLoadOp: gpu.LoadOpClear, DepthStoreOp: gpu.StoreOpStore, DepthClearValue: 1,
			},
			Label: "bundle.shadow.local",
		})
		planes := extractFrustumPlanes(r.local.matrix[i])
		r.drawCasters(pass, b, shadowGroups{m.opaque, m.masked}, false, &planes)
		r.drawTerrainShadow(pass, cascadeCount+i)
		pass.End()
	}
	return nil
}

// drawCasters draws whole casters: all of them, or only the static ones. With
// planes it skips a mesh whose box in r.local lies outside of them. A mesh that a
// skeleton or a compute pass moves can leave its box, so it is never skipped.
func (r *Renderer) drawCasters(pass gpu.RenderPassEncoder, b *engine.RenderBundle, groups shadowGroups, staticOnly bool, planes *[6][4]float32) {
	pass.SetPipeline(r.shadowPipeline)
	pass.SetBindGroup(0, groups.opaque)
	masked := false
	for i := range r.meshStates {
		st := &r.meshStates[i]
		if !st.drawable || !st.castShadow || (staticOnly && !st.staticShadow) {
			continue
		}
		positions := st.prim.positions
		if !staticOnly {
			positions, _ = r.instancedVertexDrawSource(st, b.InstancedMeshes[i].ID)
		}
		if planes != nil && !st.skinned && positions == st.prim.positions && r.local.meshes[i].outside(planes) {
			continue
		}
		r.bindShadowMask(pass, groups, &masked, st.mat.shadowMask, st.prim.uvs)
		pass.SetVertexBuffer(0, positions)
		pass.SetVertexBuffer(1, st.cull.inputBuf)
		pass.Draw(st.vertexCount, st.instanceCount, 0, 0)
	}
	for i, object := range b.Objects {
		if !object.CastShadow || (staticOnly && !object.StaticShadow) || !nativeObjectDrawable(b, object) {
			continue
		}
		key := objectMeshKey(i, object)
		res := r.objectMeshCache[key]
		if res == nil || res.vertexCount == 0 || res.instance == nil {
			continue
		}
		positions := res.positions
		if !staticOnly {
			positions, _ = r.objectVertexDrawSource(key, object.ID, res.positions, res.normals)
		}
		if planes != nil && positions == res.positions && r.local.objects[i].outside(planes) {
			continue
		}
		r.bindShadowMask(pass, groups, &masked, res.shadowMask, res.uvs)
		pass.SetVertexBuffer(0, positions)
		pass.SetVertexBuffer(1, res.instance)
		pass.Draw(res.vertexCount, 1, 0, 0)
	}
}

func (r *Renderer) destroyLocalShadows() {
	for _, m := range r.local.maps {
		if m.masked != nil {
			m.masked.Destroy()
		}
		m.opaque.Destroy()
		m.uniform.Destroy()
	}
	if r.local.texture != nil {
		r.local.texture.Destroy()
	}
	if r.local.records != nil {
		r.local.records.Destroy()
	}
	r.local = localShadows{}
}
