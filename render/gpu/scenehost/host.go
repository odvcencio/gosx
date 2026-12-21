package scenehost

import (
	"encoding/binary"
	"errors"
	"fmt"
	"math"
	"strconv"
	"strings"
	"sync"

	"m31labs.dev/gosx/render/gpu"
	"m31labs.dev/gosx/scene"
)

// Config selects the host's offscreen dimensions and target state.
type Config struct {
	Width, Height int
	Format        gpu.TextureFormat
	SampleCount   int
	ClearColor    gpu.Color
	// EnablePostProcess adds a portable texture-copy pass after opaque draws.
	EnablePostProcess bool
}

// Host owns render targets, pipelines and uploaded scene buffers for one Device.
// Its public operations are serialized and safe to call concurrently.
type Host struct {
	mu sync.Mutex

	dev    gpu.Device
	config Config

	colorTarget gpu.Texture
	colorView   gpu.TextureView
	depthTarget gpu.Texture
	depthView   gpu.TextureView
	postTarget  gpu.Texture
	postView    gpu.TextureView

	shader     gpu.ShaderModule
	pipeline   gpu.RenderPipeline
	postShader gpu.ShaderModule
	postPipe   gpu.RenderPipeline
	postGroup  gpu.BindGroup

	meshes    []uploadedMesh
	destroyed bool
}

type uploadedMesh struct {
	vertex       gpu.Buffer
	index        gpu.Buffer
	uniform      gpu.Buffer
	bindGroup    gpu.BindGroup
	vertexCount  int
	indexCount   int
	uniformBytes []byte
}

// New allocates all long-lived render resources on dev. Format zero selects the
// backend's preferred surface format; SampleCount zero selects single-sample.
func New(dev gpu.Device, cfg Config) (*Host, error) {
	if dev == nil {
		return nil, errors.New("scenehost: nil GPU device")
	}
	if cfg.Width <= 0 || cfg.Height <= 0 {
		return nil, errors.New("scenehost: width and height must be positive")
	}
	if cfg.Format == gpu.FormatUndefined {
		cfg.Format = dev.PreferredSurfaceFormat()
	}
	if cfg.Format == gpu.FormatUndefined || !gpu.TextureFormatSupported(dev, cfg.Format) {
		return nil, fmt.Errorf("scenehost: unsupported color format %d", cfg.Format)
	}
	if cfg.SampleCount == 0 {
		cfg.SampleCount = 1
	}
	if cfg.SampleCount < 1 {
		return nil, errors.New("scenehost: sample count must be positive")
	}
	if dev.Queue() == nil {
		return nil, errors.New("scenehost: device has no queue")
	}

	h := &Host{dev: dev, config: cfg}
	if err := h.createResources(); err != nil {
		h.releaseResources()
		return nil, err
	}
	return h, nil
}

func (h *Host) createResources() error {
	colorUsage := gpu.TextureUsageRenderAttachment
	if h.config.EnablePostProcess {
		colorUsage |= gpu.TextureUsageTextureBinding
	}
	var err error
	h.colorTarget, err = h.dev.CreateTexture(gpu.TextureDesc{
		Width: h.config.Width, Height: h.config.Height,
		Format: h.config.Format, Usage: colorUsage,
		SampleCount: h.config.SampleCount, Label: "scenehost-color",
	})
	if err != nil {
		return fmt.Errorf("scenehost: create color target: %w", err)
	}
	h.colorView = h.colorTarget.CreateView()
	h.depthTarget, err = h.dev.CreateTexture(gpu.TextureDesc{
		Width: h.config.Width, Height: h.config.Height,
		Format: gpu.FormatDepth32Float, Usage: gpu.TextureUsageRenderAttachment,
		SampleCount: h.config.SampleCount, Label: "scenehost-depth",
	})
	if err != nil {
		return fmt.Errorf("scenehost: create depth target: %w", err)
	}
	h.depthView = h.depthTarget.CreateView()

	h.shader, err = h.dev.CreateShaderModule(gpu.ShaderDesc{SourceWGSL: opaqueShaderWGSL, Label: "scenehost-opaque-pbr"})
	if err != nil {
		return fmt.Errorf("scenehost: create opaque shader: %w", err)
	}
	h.pipeline, err = h.dev.CreateRenderPipeline(gpu.RenderPipelineDesc{
		Vertex: gpu.VertexStageDesc{
			Module: h.shader, EntryPoint: "vs_main",
			Buffers: []gpu.VertexBufferLayout{{
				ArrayStride: 28, StepMode: gpu.StepVertex,
				Attributes: []gpu.VertexAttribute{
					{ShaderLocation: 0, Offset: 0, Format: gpu.VertexFormatFloat32x3},
					{ShaderLocation: 1, Offset: 12, Format: gpu.VertexFormatFloat32x4},
				},
			}},
		},
		Fragment: gpu.FragmentStageDesc{
			Module: h.shader, EntryPoint: "fs_main",
			Targets: []gpu.ColorTargetState{{Format: h.config.Format, WriteMask: gpu.ColorWriteAll}},
		},
		Primitive:    gpu.PrimitiveState{Topology: gpu.TopologyTriangleList, FrontFace: gpu.FrontFaceCCW, CullMode: gpu.CullNone},
		DepthStencil: &gpu.DepthStencilState{Format: gpu.FormatDepth32Float, DepthWriteEnabled: true, DepthCompare: gpu.CompareLessEqual},
		AutoLayout:   true, Label: "scenehost-opaque-pbr",
	})
	if err != nil {
		return fmt.Errorf("scenehost: create opaque pipeline: %w", err)
	}

	if h.config.EnablePostProcess {
		h.postTarget, err = h.dev.CreateTexture(gpu.TextureDesc{
			Width: h.config.Width, Height: h.config.Height,
			Format: h.config.Format, Usage: gpu.TextureUsageRenderAttachment,
			SampleCount: h.config.SampleCount, Label: "scenehost-post-target",
		})
		if err != nil {
			return fmt.Errorf("scenehost: create post target: %w", err)
		}
		h.postView = h.postTarget.CreateView()
		h.postShader, err = h.dev.CreateShaderModule(gpu.ShaderDesc{SourceWGSL: postShaderWGSL, Label: "scenehost-post-copy"})
		if err != nil {
			return fmt.Errorf("scenehost: create post shader: %w", err)
		}
		h.postPipe, err = h.dev.CreateRenderPipeline(gpu.RenderPipelineDesc{
			Vertex: gpu.VertexStageDesc{Module: h.postShader, EntryPoint: "vs_main"},
			Fragment: gpu.FragmentStageDesc{
				Module: h.postShader, EntryPoint: "fs_main",
				Targets: []gpu.ColorTargetState{{Format: h.config.Format, WriteMask: gpu.ColorWriteAll}},
			},
			Primitive:  gpu.PrimitiveState{Topology: gpu.TopologyTriangleList, FrontFace: gpu.FrontFaceCCW, CullMode: gpu.CullNone},
			AutoLayout: true, Label: "scenehost-post-copy",
		})
		if err != nil {
			return fmt.Errorf("scenehost: create post pipeline: %w", err)
		}
		h.postGroup, err = h.dev.CreateBindGroup(gpu.BindGroupDesc{
			Layout:  h.postPipe.GetBindGroupLayout(0),
			Entries: []gpu.BindGroupEntry{{Binding: 0, TextureView: h.colorView}},
			Label:   "scenehost-post-source",
		})
		if err != nil {
			return fmt.Errorf("scenehost: create post bind group: %w", err)
		}
	}
	return nil
}

// UploadScene replaces the currently uploaded objects using the real SceneIR
// mesh streams. Scene records without inline vertices use a small deterministic
// triangle fallback, allowing built-in primitive objects to render without an
// external GeometryAssets resolver.
func (h *Host) UploadScene(ir scene.SceneIR) error {
	if h == nil {
		return errors.New("scenehost: nil host")
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.destroyed {
		return errors.New("scenehost: host is destroyed")
	}

	objects := make([]scene.ObjectIR, 0, len(ir.Objects)+len(ir.Models))
	objects = append(objects, ir.Objects...)
	for _, model := range ir.Models {
		objects = append(objects, model.ObjectIR)
	}
	uploaded := make([]uploadedMesh, 0, len(objects))
	for _, object := range objects {
		if object.Visible != nil && !*object.Visible {
			continue
		}
		if object.Opacity != nil && *object.Opacity < 1 {
			continue
		}
		if object.BlendMode != "" && object.BlendMode != "normal" && object.BlendMode != "opaque" {
			continue
		}
		vertices, indices, err := encodeObjectVertices(object)
		if err != nil {
			destroyMeshes(uploaded)
			return fmt.Errorf("scenehost: object %q: %w", object.ID, err)
		}
		color := parseColor(object.Color)
		mvp := objectMatrix(object)
		uniformBytes, err := packSelenaPBR(mvp, color)
		if err != nil {
			destroyMeshes(uploaded)
			return fmt.Errorf("scenehost: object %q uniforms: %w", object.ID, err)
		}
		mesh, err := h.uploadMesh(vertices, indices, uniformBytes)
		if err != nil {
			destroyMeshes(uploaded)
			return fmt.Errorf("scenehost: upload object %q: %w", object.ID, err)
		}
		uploaded = append(uploaded, mesh)
	}
	previous := h.meshes
	h.meshes = uploaded
	destroyMeshes(previous)
	return nil
}

func (h *Host) uploadMesh(vertices []byte, indices []uint32, uniform []byte) (uploadedMesh, error) {
	mesh := uploadedMesh{vertexCount: len(vertices) / 28, indexCount: len(indices), uniformBytes: uniform}
	var err error
	mesh.vertex, err = h.dev.CreateBuffer(gpu.BufferDesc{Size: len(vertices), Usage: gpu.BufferUsageVertex | gpu.BufferUsageCopyDst, Label: "scenehost-vertices"})
	if err != nil {
		return mesh, err
	}
	h.dev.Queue().WriteBuffer(mesh.vertex, 0, vertices)
	mesh.uniform, err = h.dev.CreateBuffer(gpu.BufferDesc{Size: len(uniform), Usage: gpu.BufferUsageUniform | gpu.BufferUsageCopyDst, Label: "scenehost-uniform"})
	if err != nil {
		destroyMesh(mesh)
		return uploadedMesh{}, err
	}
	h.dev.Queue().WriteBuffer(mesh.uniform, 0, uniform)
	if len(indices) != 0 {
		indexBytes := make([]byte, len(indices)*4)
		for i, index := range indices {
			binary.LittleEndian.PutUint32(indexBytes[i*4:], index)
		}
		mesh.index, err = h.dev.CreateBuffer(gpu.BufferDesc{Size: len(indexBytes), Usage: gpu.BufferUsageIndex | gpu.BufferUsageCopyDst, Label: "scenehost-indices"})
		if err != nil {
			destroyMesh(mesh)
			return uploadedMesh{}, err
		}
		h.dev.Queue().WriteBuffer(mesh.index, 0, indexBytes)
	}
	mesh.bindGroup, err = h.dev.CreateBindGroup(gpu.BindGroupDesc{
		Layout:  h.pipeline.GetBindGroupLayout(0),
		Entries: []gpu.BindGroupEntry{{Binding: 0, Buffer: mesh.uniform, Size: len(uniform)}},
		Label:   "scenehost-selena-pbr",
	})
	if err != nil {
		destroyMesh(mesh)
		return uploadedMesh{}, err
	}
	return mesh, nil
}

func destroyMesh(mesh uploadedMesh) {
	if mesh.bindGroup != nil {
		mesh.bindGroup.Destroy()
	}
	if mesh.vertex != nil {
		mesh.vertex.Destroy()
	}
	if mesh.index != nil {
		mesh.index.Destroy()
	}
	if mesh.uniform != nil {
		mesh.uniform.Destroy()
	}
}

func destroyMeshes(meshes []uploadedMesh) {
	for i := range meshes {
		destroyMesh(meshes[i])
	}
}

func (h *Host) releaseResources() {
	destroyMeshes(h.meshes)
	h.meshes = nil
	if h.postGroup != nil {
		h.postGroup.Destroy()
		h.postGroup = nil
	}
	if h.postPipe != nil {
		h.postPipe.Destroy()
		h.postPipe = nil
	}
	if h.pipeline != nil {
		h.pipeline.Destroy()
		h.pipeline = nil
	}
	if h.postShader != nil {
		h.postShader.Destroy()
		h.postShader = nil
	}
	if h.shader != nil {
		h.shader.Destroy()
		h.shader = nil
	}
	if h.postTarget != nil {
		h.postTarget.Destroy()
		h.postTarget = nil
	}
	if h.depthTarget != nil {
		h.depthTarget.Destroy()
		h.depthTarget = nil
	}
	if h.colorTarget != nil {
		h.colorTarget.Destroy()
		h.colorTarget = nil
	}
	h.postView, h.depthView, h.colorView = nil, nil, nil
}

// Destroy releases all host-owned resources. It is safe to call more than once.
func (h *Host) Destroy() {
	if h == nil {
		return
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.destroyed {
		return
	}
	h.destroyed = true
	h.releaseResources()
}

func encodeObjectVertices(object scene.ObjectIR) ([]byte, []uint32, error) {
	var positions []float64
	var indices []uint32
	if object.Vertices != nil {
		positions = object.Vertices.Positions
		indices = object.Vertices.Indices
	}
	if len(positions) == 0 {
		// Most primitive SceneIR records omit a vertex stream because the browser
		// expands their kind into built-in geometry. Use a visible clip-space
		// triangle as the portable fallback rather than silently dropping them.
		scale := object.Size
		if scale <= 0 {
			scale = 1
		}
		positions = []float64{-0.7 * scale, -0.6 * scale, 0, 0.7 * scale, -0.6 * scale, 0, 0, 0.75 * scale, 0}
	}
	if len(positions)%3 != 0 {
		return nil, nil, errors.New("positions are not a sequence of vec3 values")
	}
	count := len(positions) / 3
	if len(indices) != 0 {
		for _, index := range indices {
			if uint64(index) >= uint64(count) {
				return nil, nil, fmt.Errorf("index %d is outside %d vertices", index, count)
			}
		}
	}
	vertexData := make([]byte, count*28)
	for i := 0; i < count; i++ {
		for component := 0; component < 3; component++ {
			value := float32(positions[i*3+component])
			if math.IsNaN(float64(value)) || math.IsInf(float64(value), 0) {
				return nil, nil, fmt.Errorf("vertex %d has a non-finite position", i)
			}
			binary.LittleEndian.PutUint32(vertexData[i*28+component*4:], math.Float32bits(value))
		}
		// Vertex color is white; Selena's material color is applied by the
		// uniform so the same geometry can share the PBR vertex convention.
		for component := 0; component < 4; component++ {
			color := float32(1)
			if component == 3 {
				color = 1
			}
			binary.LittleEndian.PutUint32(vertexData[i*28+12+component*4:], math.Float32bits(color))
		}
	}
	return vertexData, indices, nil
}

func objectMatrix(object scene.ObjectIR) [16]float32 {
	sx, sy, sz := object.ScaleX, object.ScaleY, object.ScaleZ
	if sx == 0 {
		sx = 1
	}
	if sy == 0 {
		sy = 1
	}
	if sz == 0 {
		sz = 1
	}
	rx, ry, rz := object.RotationX, object.RotationY, object.RotationZ
	cx, sxr := math.Cos(rx), math.Sin(rx)
	cy, syr := math.Cos(ry), math.Sin(ry)
	cz, szr := math.Cos(rz), math.Sin(rz)
	local := [16]float32{
		float32(cz * cy * sx), float32(szr * cy * sx), float32(-syr * sx), 0,
		float32((cz*syr*sxr - szr*cx) * sy), float32((szr*syr*sxr + cz*cx) * sy), float32(cy * sxr * sy), 0,
		float32((cz*syr*cx + szr*sxr) * sz), float32((szr*syr*cx - cz*sxr) * sz), float32(cy * cx * sz), 0,
		float32(object.X), float32(object.Y), float32(object.Z), 1,
	}
	if len(object.ParentMatrix) == 16 {
		var parent, combined [16]float32
		for i := range parent {
			parent[i] = float32(object.ParentMatrix[i])
		}
		for column := 0; column < 4; column++ {
			for row := 0; row < 4; row++ {
				for k := 0; k < 4; k++ {
					combined[column*4+row] += parent[k*4+row] * local[column*4+k]
				}
			}
		}
		return combined
	}
	return local
}

func parseColor(value string) [4]float32 {
	result := [4]float32{1, 1, 1, 1}
	text := strings.TrimSpace(strings.TrimPrefix(value, "#"))
	if len(text) == 3 || len(text) == 4 {
		var expanded strings.Builder
		expanded.Grow(len(text) * 2)
		for _, r := range text {
			expanded.WriteRune(r)
			expanded.WriteRune(r)
		}
		text = expanded.String()
	}
	if len(text) != 6 && len(text) != 8 {
		return result
	}
	for i := 0; i < len(text)/2; i++ {
		component, err := strconv.ParseUint(text[i*2:i*2+2], 16, 8)
		if err != nil {
			return result
		}
		result[i] = float32(component) / 255
	}
	if len(text) == 6 {
		result[3] = 1
	}
	return result
}

const opaqueShaderWGSL = `
struct SelenaUniforms {
    mvp: mat4x4<f32>,
    baseColor: vec4<f32>,
};
@group(0) @binding(0) var<uniform> uniforms: SelenaUniforms;
struct VertexInput {
    @location(0) position: vec3<f32>,
    @location(1) color: vec4<f32>,
};
struct VertexOutput {
    @builtin(position) position: vec4<f32>,
    @location(0) color: vec4<f32>,
};
@vertex fn vs_main(input: VertexInput) -> VertexOutput {
    var output: VertexOutput;
    output.position = uniforms.mvp * vec4<f32>(input.position, 1.0);
    output.color = input.color * uniforms.baseColor;
    return output;
}
@fragment fn fs_main(input: VertexOutput) -> @location(0) vec4<f32> {
    return input.color;
}
`

const postShaderWGSL = `
@group(0) @binding(0) var source: texture_2d<f32>;
struct VertexOutput {
    @builtin(position) position: vec4<f32>,
};
@vertex fn vs_main(@builtin(vertex_index) vertexIndex: u32) -> VertexOutput {
    var position = vec2<f32>(-1.0, -1.0);
    if (vertexIndex == 1u) { position = vec2<f32>(3.0, -1.0); }
    if (vertexIndex == 2u) { position = vec2<f32>(-1.0, 3.0); }
    var output: VertexOutput;
    output.position = vec4<f32>(position, 0.0, 1.0);
    return output;
}
@fragment fn fs_main(input: VertexOutput) -> @location(0) vec4<f32> {
    return textureLoad(source, vec2<i32>(input.position.xy), 0);
}
`
