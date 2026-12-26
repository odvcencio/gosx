package bundle

import (
	"fmt"
	"math"

	"m31labs.dev/gosx/engine"
	"m31labs.dev/gosx/render/gpu"
)

const (
	terrainUniformSize = terrainVectors * 16
	// terrainShadowMaps is the length of terrainLights in terrainShadowWGSL.
	terrainShadowMaps = cascadeCount + maxLocalShadowMaps
	// terrainTarget names the ground in a diagnostic.
	terrainTarget = "environment.terrain"
)

// terrainLayer draws the ground of a scene.
type terrainLayer struct {
	terrain terrainResources
}

type terrainResources struct {
	model  *terrainModel
	source *engine.RenderTerrain // of this frame, or nil while there is nothing to draw

	heights, indices, uniform, material, lights gpu.Buffer
	patches                                     gpu.Buffer
	patchRoom                                   int // in the buffer
	normals, splat                              *textureResources
	splatSource                                 engine.RenderTerrainSplat
	sampler                                     gpu.Sampler

	views      [terrainTextures]gpu.TextureView // of the material bind groups
	generation int                              // counts up when a bind group has to be made again

	main, normalsPass, strengthsPass terrainPass
	shadowPipeline                   gpu.RenderPipeline
	shadowGroup                      gpu.BindGroup

	selection []float32
	drawn     [2]int                    // the first patch of the picture, and their number
	shadows   [terrainShadowMaps][2]int // the same for each shadow map
	block     [4 * terrainVectors]float32
}

// terrainTextures are the textures at bindings 1, 3 and 5 to 12 of the material.
const terrainTextures = 10

// terrainPass is a pipeline that draws the ground, with its bind groups.
type terrainPass struct {
	pipeline   gpu.RenderPipeline
	scene      gpu.BindGroup
	material   gpu.BindGroup
	ground     gpu.BindGroup
	mirrors    gpu.BindGroup // see litVariant
	generation int
}

func (p *terrainPass) destroyGroups() {
	for _, group := range [...]*gpu.BindGroup{&p.scene, &p.material, &p.ground} {
		if *group != nil {
			(*group).Destroy()
			*group = nil
		}
	}
	p.mirrors = nil
}

func (p *terrainPass) destroy() {
	p.destroyGroups()
	if p.pipeline != nil {
		p.pipeline.Destroy()
	}
	*p = terrainPass{}
}

func (t *terrainResources) passes() [3]*terrainPass {
	return [...]*terrainPass{&t.main, &t.normalsPass, &t.strengthsPass}
}

func (r *Renderer) terrainRecipe(name string, edit func(*gpu.RenderPipelineDesc)) litRecipe {
	recipe := litRecipe{desc: r.litPipelineDesc(), terrain: true}
	recipe.desc.Label = "bundle.lit.terrain" + name
	recipe.desc.Vertex = terrainVertexStage("vs_terrain")
	if edit != nil {
		edit(&recipe.desc)
	}
	return recipe
}

func terrainVertexStage(entry string) gpu.VertexStageDesc {
	return gpu.VertexStageDesc{EntryPoint: entry, Buffers: []gpu.VertexBufferLayout{{
		ArrayStride: 16, StepMode: gpu.StepInstance, Attributes: []gpu.VertexAttribute{{Format: gpu.VertexFormatFloat32x4}},
	}}}
}

// prepareTerrain gets the model of the ground ready, before the shadow maps take their
// size from it. A ground that appears late is left out until its shader is there.
func (r *Renderer) prepareTerrain(b *engine.RenderBundle) error {
	t := &r.terrain
	source := worldOf(b.Environment.World).Terrain
	t.source, t.drawn, t.shadows = nil, [2]int{}, [terrainShadowMaps][2]int{}
	if source == nil {
		r.releaseTerrain()
		return nil
	}
	if !t.model.fits(source) {
		model, err := newTerrainModel(source)
		if err != nil {
			r.releaseTerrain()
			r.clearPlaceholder(terrainTarget) // another fault may stand there
			r.notePlaceholder(terrainTarget, "the native renderer cannot draw this ground: "+err.Error())
			return nil
		}
		t.model = model
	}
	r.clearPlaceholder(terrainTarget)
	if t.main.pipeline == nil && !r.litRecipesReady([]litRecipe{r.terrainRecipe("", nil)}) {
		return nil
	}
	t.source = source
	return nil
}

func (t *terrainResources) origin() [3]float64 {
	return [3]float64{t.source.MinX, t.source.BaseY, t.source.MinZ}
}

// box holds the ground of this frame, or is empty.
func (t *terrainResources) box() casterBox {
	if t.source == nil {
		return emptyBox()
	}
	root, origin, shape := &t.model.nodes[len(t.model.nodes)-1], t.origin(), &t.model.shape
	return casterBox{
		lo: [3]float32{float32(origin[0]), float32(origin[1] + float64(root.low[0])), float32(origin[2])},
		hi: [3]float32{float32(origin[0] + shape.sizeX), float32(origin[1] + float64(root.high[0])), float32(origin[2] + shape.sizeZ)},
	}
}

func (t *terrainResources) casts() bool { return t.source != nil && t.source.CastShadow }

// selectTerrain picks the patches of the picture and of all shadow maps, and uploads what
// the vertex stages read. cascades is false when the light with them casts nothing.
func (r *Renderer) selectTerrain(b *engine.RenderBundle, viewProj mat4, height int, cascadeMatrices [cascadeCount]mat4, cascades bool) error {
	t := &r.terrain
	if t.source == nil {
		return nil
	}
	if err := r.uploadTerrain(); err != nil {
		return fmt.Errorf("bundle.terrain: %w", err)
	}
	eye := [3]float64{b.Camera.X, b.Camera.Y, b.Camera.Z}
	ranges := t.model.ranges(height, cameraFOV(b.Camera), positive(t.source.PixelError, 1), t.source.LODErrors)
	pick := func(scale float64) bool {
		scaled := ranges
		for level := range len(t.model.nodes) - 1 {
			scaled[level] *= scale
		}
		s := terrainSelection{model: t.model, origin: t.origin(), eye: eye, ranges: &scaled, limit: terrainMaxPatches, patches: t.selection[:0]}
		run := func(matrix mat4, cascade bool) (span [2]int) {
			planes := extractFrustumPlanes(matrix)
			if cascade {
				planes[4] = [4]float32{} // the ground in front of the map is moved into it
			}
			s.planes = &planes
			span[0] = len(s.patches) / 4
			s.run()
			span[1] = len(s.patches)/4 - span[0]
			return span
		}
		t.drawn = run(viewProj, false)
		if t.source.CastShadow {
			s.limit = t.drawn[1] + terrainMaxCasters
			for i := range cascadeCount {
				if cascades {
					s.mark = float32(16 * i)
					t.shadows[i] = run(cascadeMatrices[i], true)
				}
			}
			for i, matrix := range r.local.matrix {
				s.mark = float32(16 * (cascadeCount + i))
				t.shadows[cascadeCount+i] = run(matrix, false)
			}
		}
		t.selection = s.patches
		if !s.overflow {
			ranges = scaled
		}
		return !s.overflow
	}
	if !pick(1) {
		// All levels come closer by the same factor until the patches fit, so the detail
		// changes slowly and no patch is left out.
		coarse, fine := 0.0, 1.0
		full := ranges
		for range 14 {
			middle := (coarse + fine) / 2
			if ranges = full; pick(middle) {
				coarse = middle
			} else {
				fine = middle
			}
		}
		ranges = full
		pick(coarse)
	}
	return r.writeTerrain(b, &ranges, cascadeMatrices)
}

func (r *Renderer) writeTerrain(b *engine.RenderBundle, ranges *terrainRanges, cascadeMatrices [cascadeCount]mat4) error {
	t := &r.terrain
	queue := r.device.Queue()
	if count := len(t.selection) / 4; count > t.patchRoom {
		room := max(count+count/2, 256)
		buffer, err := r.device.CreateBuffer(gpu.BufferDesc{Size: 16 * room, Usage: gpu.BufferUsageVertex | gpu.BufferUsageCopyDst, Label: "bundle.terrain.patches"})
		if err != nil {
			return fmt.Errorf("bundle.terrain: %w", err)
		}
		if t.patches != nil {
			t.patches.Destroy()
		}
		t.patches, t.patchRoom = buffer, room
	}
	if len(t.selection) > 0 {
		queue.WriteBuffer(t.patches, 0, float32sToBytes(t.selection))
	}
	albedo, err := r.terrainTextures()
	if err != nil {
		return fmt.Errorf("bundle.terrain: %w", err)
	}
	t.putBlock(b.Camera, ranges, albedo, r.srgbColors)
	queue.WriteBuffer(t.uniform, 0, float32sToBytes(t.block[:]))
	fp := materialFromRender(engine.RenderMaterial{Color: "#ffffff", Roughness: 1}).receiving(t.source.ReceiveShadow)
	queue.WriteBuffer(t.material, 0, materialUniformBytes(fp))
	if !t.source.CastShadow {
		return nil
	}
	matrices := make([]float32, 0, 16*terrainShadowMaps)
	for _, matrix := range cascadeMatrices {
		matrices = append(matrices, matrix[:]...)
	}
	for _, matrix := range r.local.matrix {
		matrices = append(matrices, matrix[:]...)
	}
	queue.WriteBuffer(t.lights, 0, float32sToBytes(matrices))
	return r.buildTerrainShadow()
}

// putBlock fills terrain.p like sceneTerrainUniforms in terrain.ts.
func (t *terrainResources) putBlock(camera engine.RenderCamera, ranges *terrainRanges, textures [terrainMaxLayers][2]bool, srgb bool) {
	s, shape := t.source, &t.model.shape
	clear(t.block[:])
	put := func(vector int, values ...float64) {
		for i, v := range values {
			t.block[4*vector+i] = float32(v)
		}
	}
	flag := func(on bool) float64 {
		if on {
			return 1
		}
		return 0
	}
	put(0, s.MinX, s.MinZ, shape.sizeX, shape.sizeZ)
	put(1, s.BaseY, shape.scale, float64(shape.columns), float64(shape.rows))
	put(2, shape.space, terrainPatchQuads, float64(min(max(1, len(s.Layers)), terrainMaxLayers)), positive(s.TriplanarSlope, 35))
	put(3, 0, 1, 1)
	if t.splat != nil {
		put(3, 1, float64(t.splatSource.Columns), float64(t.splatSource.Rows))
	}
	for level := range terrainMaxLevels {
		if level >= len(t.model.nodes)-1 {
			put(4+level, 1e30)
			continue
		}
		var start float64
		if level > 0 {
			start = ranges[level-1]
		}
		morph := start + float64((1-terrainMorph)*(ranges[level]-start))
		// The morph ends 1% early, so rounding cannot stop it short of the next level.
		put(4+level, morph, 1/math.Max(1e-6, (ranges[level]-morph)*0.99))
	}
	for i := range terrainMaxLayers {
		var layer engine.RenderTerrainLayer
		if i < len(s.Layers) {
			layer = s.Layers[i]
		} else if len(s.Layers) > 0 {
			layer = s.Layers[0]
		}
		color := parseCSSColor(layer.Color, [3]float32{128.0 / 255, 128.0 / 255, 128.0 / 255})
		if srgb {
			for k, v := range color {
				color[k] = float32(linearizeSRGB(float64(v)))
			}
		}
		low, high := layer.MinHeight, layer.MaxHeight
		if low == 0 && high == 0 {
			low, high = -1e6, 1e6
		}
		flattest, steepest := layer.MinSlope, positive(layer.MaxSlope, 90)
		if flattest <= 0 {
			flattest = -1e6
		}
		if steepest >= 90 {
			steepest = 1e6
		}
		at := 16 + 4*i
		put(at, float64(color[0]), float64(color[1]), float64(color[2]), positive(layer.Roughness, 0.9))
		put(at+1, math.Max(0.01, positive(layer.Scale, 4)), flag(textures[i][0]), flag(textures[i][1]))
		put(at+2, low, high, math.Max(1e-3, positive(layer.HeightBlend, 2)))
		put(at+3, flattest, steepest, math.Max(1e-3, positive(layer.SlopeBlend, 6)))
	}
	put(36, camera.X, camera.Y, camera.Z)
}

// uploadTerrain makes the buffers and textures that this ground lacks.
func (r *Renderer) uploadTerrain() error {
	t := &r.terrain
	buffer := func(into *gpu.Buffer, size int, usage gpu.BufferUsage, name string, data []byte) error {
		if *into != nil {
			return nil
		}
		made, err := r.device.CreateBuffer(gpu.BufferDesc{Size: size, Usage: usage | gpu.BufferUsageCopyDst, Label: "bundle.terrain." + name})
		if err != nil {
			return err
		}
		if data != nil {
			r.device.Queue().WriteBuffer(made, 0, data)
		}
		*into = made
		t.generation++
		return nil
	}
	if t.indices == nil {
		if err := buffer(&t.indices, 2*terrainIndexCount, gpu.BufferUsageIndex, "indices", terrainIndices()); err != nil {
			return err
		}
	}
	for _, b := range [...]struct {
		into *gpu.Buffer
		size int
		name string
	}{{&t.uniform, terrainUniformSize, "uniform"}, {&t.material, materialUniformSize, "material"}, {&t.lights, 64 * terrainShadowMaps, "lights"}} {
		if err := buffer(b.into, b.size, gpu.BufferUsageUniform, b.name, nil); err != nil {
			return err
		}
	}
	if t.sampler == nil {
		sampler, err := r.device.CreateSampler(gpu.SamplerDesc{
			MagFilter: gpu.FilterLinear, MinFilter: gpu.FilterLinear, MipmapFilter: gpu.FilterLinear,
			AddressU: gpu.AddressClampToEdge, AddressV: gpu.AddressClampToEdge, AddressW: gpu.AddressClampToEdge, Label: "bundle.terrain.sampler",
		})
		if err != nil {
			return err
		}
		t.sampler = sampler
	}
	if !t.model.uploaded {
		t.releaseShape()
		if err := buffer(&t.heights, 4*len(t.model.heights), gpu.BufferUsageStorage, "heights", float32sToBytes(t.model.heights)); err != nil {
			return err
		}
		var err error
		if t.normals, err = r.terrainTexture("normals", t.model.normalMap()); err != nil {
			return err
		}
		t.model.uploaded = true
	}
	return r.uploadTerrainSplat()
}

func (r *Renderer) uploadTerrainSplat() error {
	t := &r.terrain
	var splat engine.RenderTerrainSplat
	if s := t.source.Splat; s != nil && s.Columns > 0 && s.Rows > 0 && len(s.Data) == 4*s.Columns*s.Rows {
		splat = *s
	}
	have := &t.splatSource
	if have.Columns == splat.Columns && have.Rows == splat.Rows && (len(splat.Data) == 0 || &have.Data[0] == &splat.Data[0]) {
		return nil
	}
	if t.splat != nil {
		t.splat.tex.Destroy()
		t.splat = nil
	}
	t.splatSource = splat
	if len(splat.Data) == 0 {
		return nil
	}
	var err error
	t.splat, err = r.terrainTexture("splat", []terrainMip{{splat.Columns, splat.Rows, splat.Data}})
	return err
}

func (r *Renderer) terrainTexture(name string, mips []terrainMip) (*textureResources, error) {
	texture, err := r.device.CreateTexture(gpu.TextureDesc{Width: mips[0].width, Height: mips[0].height, Format: gpu.FormatRGBA8Unorm,
		Usage: gpu.TextureUsageTextureBinding | gpu.TextureUsageCopyDst, MipLevelCount: len(mips), Label: "bundle.terrain." + name})
	if err != nil {
		return nil, err
	}
	for level, mip := range mips {
		r.device.Queue().WriteTextureLevel(texture, level, mip.data, 4*mip.width, mip.width, mip.height)
	}
	return &textureResources{tex: texture, view: texture.CreateView(), format: gpu.FormatRGBA8Unorm}, nil
}

// terrainTextures finds the textures of the layers, and reports which there are. A layer
// whose texture cannot be read shows its color, as in the browser.
func (r *Renderer) terrainTextures() (has [terrainMaxLayers][2]bool, err error) {
	t := &r.terrain
	white, err := r.ensureFallbackTexture()
	if err != nil {
		return has, err
	}
	// The order is that of bindings 1, 3 and 5 to 12.
	views := [terrainTextures]gpu.TextureView{t.normals.view}
	for i := 1; i < len(views); i++ {
		views[i] = white.view
	}
	const splat = 6 // binding 9
	if t.splat != nil {
		views[splat] = t.splat.view
	}
	places := [terrainMaxLayers][2]int{{2, 5}, {3, 7}, {4, 1}, {8, 9}}
	for i := range min(len(t.source.Layers), terrainMaxLayers) {
		layer := &t.source.Layers[i]
		for k, url := range [2]string{layer.Albedo, layer.Normal} {
			texture, err := r.readableTexture(url, k == 1, "the native renderer could not read this texture, so the ground shows without it; use a PNG or JPEG file or data URL, or register the pixels with RegisterRGBATexture")
			if err != nil {
				return has, err
			}
			if texture != nil {
				views[places[i][k]], has[i][k] = texture.view, true
			}
		}
	}
	if views != t.views {
		t.views = views
		t.generation++
	}
	return has, nil
}

// prepareTerrainPass builds a pipeline for the ground, and the bind groups that changed.
func (r *Renderer) prepareTerrainPass(p *terrainPass, recipe litRecipe, b *engine.RenderBundle) error {
	t := &r.terrain
	if p.pipeline == nil {
		pipeline, err := r.newLitPipeline(recipe)
		if err != nil {
			return fmt.Errorf("bundle.terrain: %w", err)
		}
		p.pipeline = pipeline
	}
	if p.scene != nil && p.mirrors == r.litBindGrp && p.generation == t.generation {
		return nil
	}
	p.destroyGroups()
	env, err := r.environment(b.Environment)
	if err != nil {
		return err
	}
	if p.scene, err = r.createLitSceneBindGroup(p.pipeline.GetBindGroupLayout(0), r.sceneUniformBuf, env, "bundle.terrain.scene"); err != nil {
		return fmt.Errorf("bundle.terrain: %w", err)
	}
	entries := []gpu.BindGroupEntry{
		{Binding: 0, Buffer: t.material, Size: materialUniformSize},
		{Binding: 1, TextureView: t.views[0]},
		{Binding: 2, Sampler: r.materialSampler},
		{Binding: 3, TextureView: t.views[1]},
		{Binding: 4, Sampler: t.sampler},
	}
	for i, view := range t.views[2:] {
		entries = append(entries, gpu.BindGroupEntry{Binding: 5 + i, TextureView: view})
	}
	if p.material, err = r.device.CreateBindGroup(gpu.BindGroupDesc{Layout: p.pipeline.GetBindGroupLayout(1), Entries: entries, Label: "bundle.terrain.material"}); err != nil {
		return fmt.Errorf("bundle.terrain: %w", err)
	}
	if p.ground, err = r.device.CreateBindGroup(gpu.BindGroupDesc{
		Layout: p.pipeline.GetBindGroupLayout(2),
		Entries: []gpu.BindGroupEntry{
			{Binding: 0, Buffer: t.uniform, Size: terrainUniformSize},
			{Binding: 1, Buffer: t.heights, Size: 4 * len(t.model.heights)},
		},
		Label: "bundle.terrain.ground",
	}); err != nil {
		return fmt.Errorf("bundle.terrain: %w", err)
	}
	p.mirrors, p.generation = r.litBindGrp, t.generation
	return nil
}

// prepareTerrainPasses follows bindEnvironment, whose bind groups it copies.
func (r *Renderer) prepareTerrainPasses(b *engine.RenderBundle) error {
	t := &r.terrain
	if t.source == nil {
		return nil
	}
	if err := r.prepareTerrainPass(&t.main, r.terrainRecipe("", nil), b); err != nil {
		return err
	}
	for _, target := range [...]struct {
		lit  *litTarget
		pass *terrainPass
	}{{&r.normals, &t.normalsPass}, {&r.strengths, &t.strengthsPass}} {
		if target.lit.active {
			if err := r.prepareTerrainPass(target.pass, r.terrainRecipe("."+target.lit.name, target.lit.edit), b); err != nil {
				return err
			}
		}
	}
	return nil
}

func (r *Renderer) drawTerrain(pass gpu.RenderPassEncoder, p *terrainPass) {
	t := &r.terrain
	if t.source == nil || t.drawn[1] == 0 {
		return
	}
	pass.SetPipeline(p.pipeline)
	pass.SetBindGroup(0, p.scene)
	pass.SetBindGroup(1, p.material)
	pass.SetBindGroup(2, p.ground)
	pass.SetVertexBuffer(0, t.patches)
	pass.SetIndexBuffer(t.indices, gpu.IndexFormatUint16)
	pass.DrawIndexed(terrainIndexCount, t.drawn[1], 0, 0, t.drawn[0])
}

func (r *Renderer) buildTerrainShadow() error {
	t := &r.terrain
	if t.shadowPipeline == nil {
		shader, err := r.device.CreateShaderModule(gpu.ShaderDesc{SourceWGSL: terrainShadowSource(), Label: "bundle.terrain.shadow"})
		if err != nil {
			return fmt.Errorf("bundle.terrain: %w", err)
		}
		defer shader.Destroy()
		desc := gpu.RenderPipelineDesc{
			Vertex:   terrainVertexStage("vs_terrain_shadow"),
			Fragment: gpu.FragmentStageDesc{Module: shader, EntryPoint: "fs_terrain_shadow"},
			// Only the slopes that the light does not reach go into the map, as in the
			// browser. The others would shade themselves.
			Primitive:    gpu.PrimitiveState{Topology: gpu.TopologyTriangleList, CullMode: gpu.CullFront, FrontFace: gpu.FrontFaceCCW},
			DepthStencil: &gpu.DepthStencilState{Format: gpu.FormatDepth32Float, DepthWriteEnabled: true, DepthCompare: gpu.CompareLess},
			AutoLayout:   true,
			Label:        "bundle.terrain.shadow",
		}
		desc.Vertex.Module = shader
		if t.shadowPipeline, err = r.device.CreateRenderPipeline(desc); err != nil {
			return fmt.Errorf("bundle.terrain: %w", err)
		}
	}
	if t.shadowGroup != nil {
		return nil
	}
	group, err := r.device.CreateBindGroup(gpu.BindGroupDesc{
		Layout: t.shadowPipeline.GetBindGroupLayout(0),
		Entries: []gpu.BindGroupEntry{
			{Binding: 0, Buffer: t.uniform, Size: terrainUniformSize},
			{Binding: 1, Buffer: t.heights, Size: 4 * len(t.model.heights)},
			{Binding: 2, Buffer: t.lights, Size: 64 * terrainShadowMaps},
		},
		Label: "bundle.terrain.shadow.bindgroup",
	})
	if err != nil {
		return fmt.Errorf("bundle.terrain: %w", err)
	}
	t.shadowGroup = group
	return nil
}

// drawTerrainShadow draws the ground into a map: a cascade, or a local map behind them.
func (r *Renderer) drawTerrainShadow(pass gpu.RenderPassEncoder, index int) {
	t := &r.terrain
	if t.shadows[index][1] == 0 {
		return
	}
	pass.SetPipeline(t.shadowPipeline)
	pass.SetBindGroup(0, t.shadowGroup)
	pass.SetVertexBuffer(0, t.patches)
	pass.SetIndexBuffer(t.indices, gpu.IndexFormatUint16)
	pass.DrawIndexed(terrainIndexCount, t.shadows[index][1], 0, 0, t.shadows[index][0])
}

// releaseShape destroys what holds the heights.
func (t *terrainResources) releaseShape() {
	if t.shadowGroup != nil {
		t.shadowGroup.Destroy()
		t.shadowGroup = nil
	}
	if t.heights != nil {
		t.heights.Destroy()
		t.heights = nil
	}
	if t.normals != nil {
		t.normals.tex.Destroy()
		t.normals = nil
	}
}

// releaseTerrain frees a ground that is gone. Its pipelines stay for the next one.
func (r *Renderer) releaseTerrain() {
	t := &r.terrain
	if t.model == nil {
		return
	}
	t.releaseShape()
	for _, p := range t.passes() {
		p.destroyGroups()
	}
	if t.splat != nil {
		t.splat.tex.Destroy()
	}
	t.model, t.splat, t.splatSource = nil, nil, engine.RenderTerrainSplat{}
	r.clearPlaceholder(terrainTarget)
}

func (r *Renderer) destroyTerrain() {
	r.releaseTerrain()
	t := &r.terrain
	for _, p := range t.passes() {
		p.destroy()
	}
	for _, buffer := range [...]gpu.Buffer{t.indices, t.uniform, t.material, t.lights, t.patches} {
		if buffer != nil {
			buffer.Destroy()
		}
	}
	if t.shadowPipeline != nil {
		t.shadowPipeline.Destroy()
	}
	if t.sampler != nil {
		t.sampler.Destroy()
	}
	r.terrain = terrainResources{}
}
