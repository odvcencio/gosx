package bundle

import (
	"bytes"
	"encoding/binary"
	"math"
	"slices"
	"strings"

	"m31labs.dev/gosx/engine"
	"m31labs.dev/gosx/render/gpu"
)

// The sea reflects the scene around it. The main pass stops before the sea, and its colors
// and depths go into smaller copies. The surface walks along the reflected ray through the
// copied depths and shows the color where the ray meets something. With "planar" reflections
// the meshes are also drawn upside down, as a camera below the water sees them, which shows
// their hidden sides. What neither has, the sea reflects as sky.

// oceanMirror holds the copies. It stays empty until a sea has reflections.
type oceanMirror struct {
	uniform  gpu.Buffer
	pipeline gpu.RenderPipeline
	textures [2]gpu.Texture // color, depth
	views    [2]gpu.TextureView
	size     [2]int
	group    gpu.BindGroup
	reads    [2]gpu.TextureView // what group binds
	color    [1]gpu.RenderPassColorAttachment
	depth    gpu.RenderPassDepthStencilAttachment
	scene    gpu.Buffer // the scene uniform of the camera below the water
}

const (
	mirrorUniformSize = 208
	mirrorSteps       = 20 // of the browser at full quality
)

const mirrorCopyWGSL = `
@group(0) @binding(0) var sceneColor : texture_2d<f32>;
@group(0) @binding(1) var sceneDepth : texture_depth_2d;

struct Corner {
  @builtin(position) position : vec4<f32>,
  @location(0) uv : vec2<f32>,
};

@vertex
fn vs_main(@builtin(vertex_index) vid : u32) -> Corner {
  let at = vec2<f32>(f32((vid << 1u) & 2u), f32(vid & 2u));
  return Corner(vec4<f32>(at.x * 2.0 - 1.0, 1.0 - at.y * 2.0, 0.0, 1.0), at);
}

struct Copy {
  @location(0) color : vec4<f32>,
  @builtin(frag_depth) depth : f32,
};

@fragment
fn fs_main(in : Corner) -> Copy {
  let size = vec2<i32>(textureDimensions(sceneColor));
  let px = clamp(vec2<i32>(in.uv * vec2<f32>(size)), vec2<i32>(0), size - vec2<i32>(1));
  return Copy(textureLoad(sceneColor, px, 0), textureLoad(sceneDepth, px, 0));
}
`

// mirrorWGSL fits oceanfft/reflect.wgsl of the browser into the shader of the native sea,
// where group 1 belongs to the waves.
func mirrorWGSL(browser string) string {
	return strings.NewReplacer(
		"@group(1) @binding(0)", "@group(0) @binding(3)",
		"@group(1) @binding(1) var reflectionSampler: sampler;", "",
		"reflectionSampler", "oceanSampler",
		"@group(1) @binding(2)", "@group(0) @binding(5)",
		"@group(1) @binding(3) var opaqueDepth: texture_2d<f32>;", "@group(0) @binding(6) var opaqueDepth: texture_depth_2d;",
		"@group(1) @binding(4)", "@group(0) @binding(7)",
		"reflection.settings.w", "ocean.p[7].w",
		"vec2i(dims)-1),0).r;", "vec2i(dims)-1),0);",
		// The native compiler has no select between vectors.
		"return select(pow((c+0.055)/1.055,vec3f(2.4)),c/12.92,c <= vec3f(0.04045));",
		"return vec3f(reflectionDecode(c.r),reflectionDecode(c.g),reflectionDecode(c.b));",
	).Replace(browser) + `
fn reflectionDecode(c: f32) -> f32 { return select(pow((max(c,0.0)+0.055)/1.055,2.4),c/12.92,c <= 0.04045); }
`
}

func reflectsScene(o *engine.RenderOcean) bool {
	return o.Reflections != nil && (strings.Contains(o.Reflections.Mode, "ssr") || strings.Contains(o.Reflections.Mode, "planar"))
}

// planarTarget holds what the camera below the water sees. An alpha of zero is sky.
func planarTarget() litTarget {
	return litTarget{name: "mirror", entryPoint: "fs_main", bones: mirrorBones, format: gpu.FormatRGBA16Float, mirror: true}
}

// prepareMirror makes the copies for a sea with reflections and writes its numbers.
// viewProj is the matrix of the main pass.
func (r *Renderer) prepareMirror(b *engine.RenderBundle, o *engine.RenderOcean, viewProj mat4, depthView gpu.TextureView, width, height int) error {
	m := &r.mirror
	if !reflectsScene(o) {
		r.releaseMirror()
		return nil
	}
	scale := within(o.Reflections.Resolution, 0.125, 1, 0.5)
	size := [2]int{max(1, int(math.Round(float64(width)*scale))), max(1, int(math.Round(float64(height)*scale)))}
	if m.size != size {
		m.release()
	}
	var err error
	if m.uniform == nil {
		if m.uniform, err = r.device.CreateBuffer(gpu.BufferDesc{Size: mirrorUniformSize, Usage: gpu.BufferUsageUniform | gpu.BufferUsageCopyDst, Label: "bundle.ocean.mirror.uniform"}); err != nil {
			return err
		}
	}
	if m.pipeline == nil {
		if m.pipeline, err = r.buildMirrorCopy(); err != nil {
			return err
		}
	}
	for i, format := range [...]gpu.TextureFormat{r.hdrFormat, r.depthFormat} {
		if m.textures[i] != nil {
			continue
		}
		texture, err := r.device.CreateTexture(gpu.TextureDesc{Width: size[0], Height: size[1], Format: format,
			Usage: gpu.TextureUsageRenderAttachment | gpu.TextureUsageTextureBinding, Label: "bundle.ocean.mirror"})
		if err != nil {
			return err
		}
		m.textures[i], m.views[i], m.size = texture, texture.CreateView(), size
	}
	if reads := [2]gpu.TextureView{r.hdrView, depthView}; m.group == nil || m.reads != reads {
		if m.group != nil {
			m.group.Destroy()
		}
		if m.group, err = r.device.CreateBindGroup(gpu.BindGroupDesc{Layout: m.pipeline.GetBindGroupLayout(0), Entries: []gpu.BindGroupEntry{
			{Binding: 0, TextureView: reads[0]}, {Binding: 1, TextureView: reads[1]},
		}, Label: "bundle.ocean.mirror.bindgroup"}); err != nil {
			return err
		}
		m.reads = reads
	}

	below, err := r.preparePlanar(b, o, viewProj, size)
	if err != nil {
		return err
	}

	// The browser's shader wants depths from 0 to 1, as the depth buffer has them.
	drawn := viewProj
	for column := range 4 {
		drawn[4*column+2] = (drawn[4*column+2] + drawn[4*column+3]) / 2
	}
	var block [mirrorUniformSize / 4]float32
	copy(block[:16], drawn[:])
	for i, v := range mat4Inverse(drawn) {
		block[16+i] = float32(v)
	}
	copy(block[32:48], below[:])
	block[48] = float32(within(o.Reflections.Strength, 0, 1, 1))
	if strings.Contains(o.Reflections.Mode, "ssr") {
		block[49] = mirrorSteps
	}
	if r.planar.active {
		block[50] = 1
	}
	data := make([]byte, mirrorUniformSize)
	putFloat32s(data, block[:])
	r.device.Queue().WriteBuffer(m.uniform, 0, data)
	return nil
}

// preparePlanar makes ready to draw the scene from below the water, and returns the matrix
// of that camera. It leaves r.planar inactive when nothing is to be drawn.
func (r *Renderer) preparePlanar(b *engine.RenderBundle, o *engine.RenderOcean, viewProj mat4, size [2]int) (mat4, error) {
	wanted := strings.Contains(o.Reflections.Mode, "planar") && (len(b.Objects) > 0 || slices.ContainsFunc(b.InstancedMeshes, func(mesh engine.RenderInstancedMesh) bool { return mesh.PlanarReflection }))
	if wanted && r.mirror.scene == nil {
		var err error
		if r.mirror.scene, err = r.device.CreateBuffer(gpu.BufferDesc{Size: sceneUniformSize, Usage: gpu.BufferUsageUniform | gpu.BufferUsageCopyDst, Label: "bundle.ocean.mirror.scene"}); err != nil {
			return mat4{}, err
		}
	}
	r.planar.scene = r.mirror.scene
	if err := r.prepareLitTarget(&r.planar, b, wanted, size[0], size[1]); err != nil || !r.planar.active {
		return mat4{}, err
	}
	level := float32(o.Level)
	below := mat4Mul(viewProj, mat4{1, 0, 0, 0, 0, -1, 0, 0, 0, 0, 1, 0, 0, 2 * level, 0, 1})

	r.device.Queue().WriteBuffer(r.mirror.scene, 0, sceneFromBelow(r.sceneUniformScratch[:], clipBelow(below, o.Level), level))
	return below, nil
}

// sceneFromBelow copies the scene uniform of the main pass for the mirrored camera. The
// clusters of lights belong to the main one, so the copy goes through all lights.
func sceneFromBelow(scene []byte, viewProj mat4, level float32) []byte {
	const camera, clusters = 64 + cascadeCount*64, 64 + cascadeCount*64 + 736
	block := bytes.Clone(scene)
	putFloat32s(block, viewProj[:])
	eye := math.Float32frombits(binary.LittleEndian.Uint32(block[camera+4:]))
	putFloat32s(block[camera+4:], []float32{2*level - eye})
	clear(block[clusters : clusters+16])
	return block
}

// clipBelow moves the near plane of a camera to the level of the water, so that what stands
// below it doesn't show. It is Lengyel's oblique near plane, for depths from -1 to 1.
func clipBelow(viewProj mat4, level float64) mat4 {
	inverse := mat4Inverse(viewProj)
	// The plane y = level, first in the space of the world and then in that of the picture.
	var plane [4]float64
	for i := range plane {
		plane[i] = inverse[4*i+1] - float64(level*inverse[4*i+3])
	}
	corner := math.Abs(plane[0]) + math.Abs(plane[1]) + plane[2] + plane[3]
	if math.Abs(corner) < 1e-6 {
		return viewProj
	}
	world := [4]float64{0, 1, 0, -level}
	for i := range world {
		viewProj[4*i+2] = float32(2*world[i]/corner) - viewProj[4*i+3]
	}
	return viewProj
}

func (r *Renderer) buildMirrorCopy() (gpu.RenderPipeline, error) {
	shader, err := r.device.CreateShaderModule(gpu.ShaderDesc{SourceWGSL: mirrorCopyWGSL, Label: "bundle.ocean.mirror"})
	if err != nil {
		return nil, err
	}
	return r.device.CreateRenderPipeline(gpu.RenderPipelineDesc{
		Vertex:       gpu.VertexStageDesc{Module: shader, EntryPoint: "vs_main"},
		Fragment:     gpu.FragmentStageDesc{Module: shader, EntryPoint: "fs_main", Targets: []gpu.ColorTargetState{{Format: r.hdrFormat, WriteMask: gpu.ColorWriteAll}}},
		Primitive:    gpu.PrimitiveState{Topology: gpu.TopologyTriangleList, CullMode: gpu.CullNone, FrontFace: gpu.FrontFaceCCW},
		DepthStencil: &gpu.DepthStencilState{Format: r.depthFormat, DepthWriteEnabled: true, DepthCompare: gpu.CompareAlways},
		AutoLayout:   true,
		Label:        "bundle.ocean.mirror",
	})
}

// recordMirror copies the picture so far and draws the scene from below the water.
func (r *Renderer) recordMirror(enc gpu.CommandEncoder, b *engine.RenderBundle) error {
	m := &r.mirror
	m.color[0] = gpu.RenderPassColorAttachment{View: m.views[0], LoadOp: gpu.LoadOpClear, StoreOp: gpu.StoreOpStore}
	m.depth = gpu.RenderPassDepthStencilAttachment{View: m.views[1], DepthLoadOp: gpu.LoadOpClear, DepthStoreOp: gpu.StoreOpStore, DepthClearValue: 1}
	pass := enc.BeginRenderPass(gpu.RenderPassDesc{ColorAttachments: m.color[:], DepthStencilAttachment: &m.depth, Label: "bundle.ocean.mirror"})
	pass.SetPipeline(m.pipeline)
	pass.SetBindGroup(0, m.group)
	pass.Draw(3, 1, 0, 0)
	pass.End()
	return r.recordLitTarget(enc, &r.planar, b)
}

// releaseMirror drops everything of the reflections that depends on the size of the frame.
func (r *Renderer) releaseMirror() {
	r.mirror.release()
	r.planar.release()
	r.planar.active = false
}

// release drops the copies and keeps what doesn't depend on their size.
func (m *oceanMirror) release() {
	if m.group != nil {
		m.group.Destroy()
	}
	for _, texture := range m.textures {
		if texture != nil {
			texture.Destroy()
		}
	}
	*m = oceanMirror{uniform: m.uniform, pipeline: m.pipeline, scene: m.scene}
}

func (m *oceanMirror) destroy() {
	m.release()
	if m.pipeline != nil {
		m.pipeline.Destroy()
	}
	for _, buffer := range [...]gpu.Buffer{m.uniform, m.scene} {
		if buffer != nil {
			buffer.Destroy()
		}
	}
	*m = oceanMirror{}
}
