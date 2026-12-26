package bundle

import (
	"fmt"
	"math"
	"slices"
	"strings"

	"m31labs.dev/gosx/engine"
	"m31labs.dev/gosx/render/gpu"
)

const worldLineWGSL = `
struct Scene {
  viewProj : mat4x4<f32>,
};

@group(0) @binding(0) var<uniform> scene : Scene;

struct VSOut {
  @builtin(position) pos : vec4<f32>,
  @location(0) color : vec4<f32>,
};

struct FSOut {
  @location(0) color  : vec4<f32>,
  @location(1) pickId : u32,
};

@vertex
fn vs_main(
  @location(0) pos : vec3<f32>,
  @location(1) color : vec4<f32>,
) -> VSOut {
  var out : VSOut;
  out.pos = scene.viewProj * vec4<f32>(pos, 1.0);
  // viewProj carries OpenGL clip depth (-w..w); remap z into WebGPU's 0..w
  // range at the pass boundary. CPU/headless clipping consumes the GL form.
  out.pos.z = (out.pos.z + out.pos.w) * 0.5;
  out.color = color;
  return out;
}

@fragment
fn fs_main(in : VSOut) -> FSOut {
  var out : FSOut;
  out.color = in.color;
  out.pickId = 0u;
  return out;
}
`

// worldLineLayer holds the pipelines for opaque and additive lines, built on
// first use, and the vertex range of each pass in the shared buffers.
type worldLineLayer struct {
	worldLineOpaque, worldLineAdditive worldLinePipelineSet
	worldLineRanges                    [3]worldLineRange
}

type worldLinePipelineSet struct {
	pipeline  gpu.RenderPipeline
	bindGroup gpu.BindGroup
}

type worldLineRange struct{ first, count int }

// worldLinePasses lists the passes in the order of the ranges.
var worldLinePasses = [3]string{surfacePassOpaque, surfacePassAlpha, surfacePassAdditive}

func (r *Renderer) buildWorldLinePipeline() error {
	pipeline, err := r.newWorldLinePipeline("bundle.worldLine", surfacePassAlpha)
	if err != nil {
		return err
	}
	r.worldLinePipeline = pipeline
	r.worldLineBGLayout = pipeline.GetBindGroupLayout(0)
	return nil
}

// newWorldLinePipeline builds the pipeline of one pass. Only opaque lines write
// depth, as in the browser runtime.
func (r *Renderer) newWorldLinePipeline(label, mode string) (gpu.RenderPipeline, error) {
	shader, err := r.device.CreateShaderModule(gpu.ShaderDesc{SourceWGSL: worldLineWGSL, Label: label})
	if err != nil {
		return nil, fmt.Errorf("bundle.newWorldLinePipeline: %w", err)
	}
	pipeline, err := r.device.CreateRenderPipeline(gpu.RenderPipelineDesc{
		Vertex: gpu.VertexStageDesc{
			Module:     shader,
			EntryPoint: "vs_main",
			Buffers: []gpu.VertexBufferLayout{
				{ArrayStride: 12, StepMode: gpu.StepVertex, Attributes: []gpu.VertexAttribute{
					{ShaderLocation: 0, Offset: 0, Format: gpu.VertexFormatFloat32x3},
				}},
				{ArrayStride: 16, StepMode: gpu.StepVertex, Attributes: []gpu.VertexAttribute{
					{ShaderLocation: 1, Offset: 0, Format: gpu.VertexFormatFloat32x4},
				}},
			},
		},
		Fragment: gpu.FragmentStageDesc{
			Module:     shader,
			EntryPoint: "fs_main",
			Targets: []gpu.ColorTargetState{
				{Format: r.hdrFormat, Blend: surfaceBlendState(mode), WriteMask: gpu.ColorWriteAll},
				{Format: gpu.FormatR32Uint, WriteMask: gpu.ColorWriteAll},
			},
		},
		Primitive: gpu.PrimitiveState{
			Topology:  gpu.TopologyLineList,
			CullMode:  gpu.CullNone,
			FrontFace: gpu.FrontFaceCCW,
		},
		DepthStencil: &gpu.DepthStencilState{
			Format:            r.depthFormat,
			DepthWriteEnabled: mode == surfacePassOpaque,
			DepthCompare:      gpu.CompareLessEqual,
		},
		AutoLayout: true,
		Label:      label,
	})
	if err != nil {
		return nil, fmt.Errorf("bundle.newWorldLinePipeline: %w", err)
	}
	return pipeline, nil
}

// worldLinePipelineFor returns the pipeline and the scene bind group of a pass.
func (r *Renderer) worldLinePipelineFor(mode string) (worldLinePipelineSet, error) {
	set := &r.worldLineOpaque
	switch mode {
	case surfacePassAlpha:
		return worldLinePipelineSet{r.worldLinePipeline, r.worldLineBindGrp}, nil
	case surfacePassAdditive:
		set = &r.worldLineAdditive
	}
	if set.pipeline != nil {
		return *set, nil
	}
	label := "bundle.worldLine." + mode
	pipeline, err := r.newWorldLinePipeline(label, mode)
	if err != nil {
		return worldLinePipelineSet{}, err
	}
	bindGroup, err := r.device.CreateBindGroup(gpu.BindGroupDesc{
		Layout:  pipeline.GetBindGroupLayout(0),
		Entries: []gpu.BindGroupEntry{{Binding: 0, Buffer: r.sceneUniformBuf, Size: sceneUniformSize}},
		Label:   label + ".bindgroup",
	})
	if err != nil {
		pipeline.Destroy()
		return worldLinePipelineSet{}, fmt.Errorf("bundle.worldLinePipelineFor: %w", err)
	}
	*set = worldLinePipelineSet{pipeline, bindGroup}
	return *set, nil
}

func (r *Renderer) destroyWorldLineLayer() {
	for _, set := range [...]worldLinePipelineSet{r.worldLineOpaque, r.worldLineAdditive} {
		if set.pipeline != nil {
			set.bindGroup.Destroy()
			set.pipeline.Destroy()
		}
	}
	r.worldLineLayer = worldLineLayer{}
}

// uploadWorldLines fills the line buffers for the frame and records the vertex
// range of each pass.
func (r *Renderer) uploadWorldLines(b *engine.RenderBundle, viewProj mat4, width, height int) error {
	r.wideScratch = r.wideScratch[:0]
	positions, colors, ranges := r.worldLineBufferBytes(b)
	r.worldLineRanges = ranges
	if err := r.uploadWideLines(viewProj, width, height); err != nil {
		return err
	}
	if len(positions) == 0 {
		destroyWorldLineResources(r.worldLineCache)
		r.worldLineCache = nil
		return nil
	}
	_, err := r.ensureWorldLineBuffers(positions, colors, len(positions)/12)
	return err
}

// drawWorldLines draws the lines of one pass.
func (r *Renderer) drawWorldLines(pass gpu.RenderPassEncoder, mode string) error {
	index := slices.Index(worldLinePasses[:], mode)
	if err := r.drawWideLines(pass, index); err != nil {
		return err
	}
	span := r.worldLineRanges[index]
	if span.count == 0 {
		return nil
	}
	set, err := r.worldLinePipelineFor(mode)
	if err != nil {
		return err
	}
	pass.SetPipeline(set.pipeline)
	pass.SetBindGroup(0, set.bindGroup)
	pass.SetVertexBuffer(0, r.worldLineCache.positions)
	pass.SetVertexBuffer(1, r.worldLineCache.colors)
	pass.Draw(span.count, 1, span.first, 0)
	return nil
}

// worldLineBufferBytes returns the vertex streams of all lines, sorted by pass.
// A bundle without objects holds one stream with an alpha of its own.
func (r *Renderer) worldLineBufferBytes(b *engine.RenderBundle) ([]byte, []byte, [3]worldLineRange) {
	var ranges [3]worldLineRange
	r.wideRanges = ranges
	if len(b.Objects) == 0 {
		vertexCount := worldLineVertexCount(b)
		if vertexCount <= 0 {
			return nil, nil, ranges
		}
		ranges[1].count = vertexCount
		return float64sToFloat32Bytes(b.WorldPositions[:vertexCount*3]), worldLineColorBytes(b.WorldColors, vertexCount), ranges
	}
	display := r.displayParams(b)
	var positions, colors []float64
	for pass, mode := range worldLinePasses {
		ranges[pass].first = len(positions) / 3
		r.wideRanges[pass].first = len(r.wideScratch) / wideLineStride
		for _, object := range b.Objects {
			// An odd vertex has no partner to draw a line to.
			count := object.VertexCount &^ 1
			if count <= 0 || object.ViewCulled || nativeObjectDrawable(b, object) || !objectComponentRangeOK(b.WorldPositions, object, 3) {
				continue
			}
			look := worldLineLookOf(b, object)
			if look.mode != mode {
				continue
			}
			start := object.VertexOffset
			if isWideLine(&object) {
				colored := objectComponentRangeOK(b.WorldColors, object, 4)
				r.appendWideLine(&object, b.WorldPositions[start*3:(start+count)*3], func(vertex int) [4]float64 {
					color := [4]float64{1, 1, 1, 1}
					if colored {
						color = [4]float64(b.WorldColors[(start+vertex)*4 : (start+vertex)*4+4])
					}
					color = look.shade(color)
					for c := range 3 {
						color[c] = r.authoredColor(color[c], display)
					}
					return color
				})
				continue
			}
			positions = append(positions, b.WorldPositions[start*3:(start+count)*3]...)
			if objectComponentRangeOK(b.WorldColors, object, 4) {
				for i := start * 4; i < (start+count)*4; i += 4 {
					rgba := look.shade([4]float64(b.WorldColors[i : i+4]))
					colors = append(colors, rgba[:]...)
				}
			} else {
				for range count {
					rgba := look.shade([4]float64{1, 1, 1, 1})
					colors = append(colors, rgba[:]...)
				}
			}
		}
		ranges[pass].count = len(positions)/3 - ranges[pass].first
		r.wideRanges[pass].count = len(r.wideScratch)/wideLineStride - r.wideRanges[pass].first
	}
	if len(positions) == 0 {
		return nil, nil, ranges
	}
	for i := range colors {
		if i%4 != 3 {
			colors[i] = r.authoredColor(colors[i], display)
		}
	}
	return float64sToFloat32Bytes(positions), float64sToFloat32Bytes(colors), ranges
}

// worldLineLook is what the material of a line object does to its colors.
type worldLineLook struct {
	mode, kind        string
	opacity, emissive float64
}

func worldLineLookOf(b *engine.RenderBundle, object engine.RenderObject) worldLineLook {
	look := worldLineLook{mode: materialPassName(object.RenderPass), opacity: 1}
	if object.MaterialIndex >= 0 && object.MaterialIndex < len(b.Materials) {
		mat := b.Materials[object.MaterialIndex]
		look.kind = strings.ToLower(strings.TrimSpace(mat.Kind))
		look.opacity, look.emissive = float64(materialOpacity(mat)), mat.Emissive
		if look.mode == "" {
			switch flags := materialLook(mat, float32(look.opacity)); {
			case flags&lookAdditive != 0:
				look.mode = surfacePassAdditive
			case flags&lookBlended != 0:
				look.mode = surfacePassAlpha
			}
		}
	}
	if look.mode == "" {
		look.mode = surfacePassOpaque
	}
	return look
}

// shade does the work of WGSL_SCENE_COLOR_FRAGMENT in the browser runtime, which
// tints the lines of some material kinds.
func (l worldLineLook) shade(c [4]float64) [4]float64 {
	c[3] *= l.opacity
	mix := func(to [3]float64, t float64) {
		for i := range to {
			c[i] += (to[i] - c[i]) * t
		}
	}
	gain := 1.0
	switch l.kind {
	case "ghost":
		mix([3]float64{0.84, 0.94, 1}, 0.216)
		c[3] *= 0.9
	case "glass":
		mix([3]float64{0.92, 0.98, 1}, 0.392)
		c[3] *= 0.84
	case "glow":
		gain = 1 + math.Max(l.emissive, 0)*0.75
	case "matte":
		gain = 0.824
	}
	for i := range 3 {
		c[i] = math.Min(math.Max(c[i]*gain, 0), 1)
	}
	c[3] = math.Min(math.Max(c[3], 0), 1)
	return c
}

func worldLineVertexCount(b *engine.RenderBundle) int {
	vertexCount := b.WorldVertexCount
	if vertexCount <= 0 {
		vertexCount = len(b.WorldPositions) / 3
	}
	vertexCount = min(vertexCount, len(b.WorldPositions)/3)
	if len(b.WorldColors) > 0 {
		vertexCount = min(vertexCount, len(b.WorldColors)/4)
	}
	if vertexCount%2 != 0 {
		vertexCount--
	}
	if vertexCount < 0 {
		return 0
	}
	return vertexCount
}

func (r *Renderer) ensureWorldLineBuffers(positions, colors []byte, vertexCount int) (*worldLineResources, error) {
	if cached := r.worldLineCache; cached != nil && cached.positionLen == len(positions) && cached.colorLen == len(colors) {
		posH, colH := bytesHash64(positions), bytesHash64(colors)
		if !cached.haveHashes || cached.posHash != posH {
			r.device.Queue().WriteBuffer(cached.positions, 0, positions)
		}
		if !cached.haveHashes || cached.colorHash != colH {
			r.device.Queue().WriteBuffer(cached.colors, 0, colors)
		}
		cached.posHash = posH
		cached.colorHash = colH
		cached.haveHashes = true
		cached.vertexCount = vertexCount
		return cached, nil
	}
	destroyWorldLineResources(r.worldLineCache)
	posBuf, err := r.device.CreateBuffer(gpu.BufferDesc{
		Size:  len(positions),
		Usage: gpu.BufferUsageVertex | gpu.BufferUsageCopyDst,
		Label: "bundle.worldLine.positions",
	})
	if err != nil {
		r.worldLineCache = nil
		return nil, fmt.Errorf("bundle.worldLine: create positions buffer: %w", err)
	}
	colorBuf, err := r.device.CreateBuffer(gpu.BufferDesc{
		Size:  len(colors),
		Usage: gpu.BufferUsageVertex | gpu.BufferUsageCopyDst,
		Label: "bundle.worldLine.colors",
	})
	if err != nil {
		posBuf.Destroy()
		r.worldLineCache = nil
		return nil, fmt.Errorf("bundle.worldLine: create colors buffer: %w", err)
	}
	res := &worldLineResources{
		positions:   posBuf,
		colors:      colorBuf,
		positionLen: len(positions),
		colorLen:    len(colors),
		vertexCount: vertexCount,
		posHash:     bytesHash64(positions),
		colorHash:   bytesHash64(colors),
		haveHashes:  true,
	}
	r.worldLineCache = res
	r.device.Queue().WriteBuffer(posBuf, 0, positions)
	r.device.Queue().WriteBuffer(colorBuf, 0, colors)
	return res, nil
}

func worldLineColorBytes(colors []float64, vertexCount int) []byte {
	if len(colors) >= vertexCount*4 {
		return float64sToFloat32Bytes(colors[:vertexCount*4])
	}
	values := make([]float32, vertexCount*4)
	for i := 0; i < vertexCount; i++ {
		values[i*4+0] = 1
		values[i*4+1] = 1
		values[i*4+2] = 1
		values[i*4+3] = 1
	}
	return float32sToBytes(values)
}

func destroyWorldLineResources(res *worldLineResources) {
	if res == nil {
		return
	}
	if res.positions != nil {
		res.positions.Destroy()
	}
	if res.colors != nil {
		res.colors.Destroy()
	}
}
