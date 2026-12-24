package bundle

import (
	"bytes"
	"fmt"

	"m31labs.dev/gosx/engine"
	"m31labs.dev/gosx/render/gpu"
)

const (
	wideLineStride      = 72 // two ends, two colors, the gap and one unused value
	wideLineUniformSize = 80
)

// wideLineWGSL draws each segment as a rectangle on the screen, like
// WGSL_THICK_LINE_VERTEX in the browser runtime. It also cuts a segment at the
// near plane, where the browser draws a line that starts behind the camera in a
// wrong direction.
const wideLineWGSL = `
struct WideLineUniforms {
  viewProj : mat4x4<f32>,
  viewport : vec4<f32>,
};

@group(0) @binding(0) var<uniform> lines : WideLineUniforms;

struct VSOut {
  @builtin(position) pos : vec4<f32>,
  @location(0) color : vec4<f32>,
  // x = dash, y = gap, z / w = pixels from the first end.
  @location(1) dash : vec4<f32>,
};

struct FSOut {
  @location(0) color  : vec4<f32>,
  @location(1) pickId : u32,
};

@vertex
fn vs_main(
  @builtin(vertex_index) vertexIndex : u32,
  @location(0) endA : vec4<f32>, // w = width
  @location(1) endB : vec4<f32>, // w = dash
  @location(2) colorA : vec4<f32>,
  @location(3) colorB : vec4<f32>,
  @location(4) gap : vec2<f32>,
) -> VSOut {
  var corners = array<vec2<f32>, 6>(
    vec2<f32>(0.0, -0.5), vec2<f32>(0.0, 0.5), vec2<f32>(1.0, 0.5),
    vec2<f32>(0.0, -0.5), vec2<f32>(1.0, 0.5), vec2<f32>(1.0, -0.5),
  );
  let corner = corners[vertexIndex];
  let clipA = lines.viewProj * vec4<f32>(endA.xyz, 1.0);
  let clipB = lines.viewProj * vec4<f32>(endB.xyz, 1.0);
  // The distance to the near plane, in the OpenGL form of clip space.
  let nearA = clipA.z + clipA.w;
  let nearB = clipB.z + clipB.w;
  var tailAt = 0.0;
  var tipAt = 1.0;
  if (nearA < 0.0 && nearB > 0.0) {
    tailAt = nearA / (nearA - nearB);
  }
  if (nearB < 0.0 && nearA > 0.0) {
    tipAt = nearA / (nearA - nearB);
  }
  let first = mix(clipA, clipB, tailAt);
  let last = mix(clipA, clipB, tipAt);
  let half = lines.viewport.xy * 0.5;
  let step = (last.xy / max(last.w, 0.0001) - first.xy / max(first.w, 0.0001)) * half;
  let span = length(step);
  var along = vec2<f32>(1.0, 0.0);
  if (span >= 0.0001) {
    along = step / span;
  }

  var out : VSOut;
  let base = mix(first, last, corner.x);
  let shift = vec2<f32>(-along.y, along.x) * corner.y * endA.w / half;
  out.pos = vec4<f32>(base.xy + shift * base.w, (base.z + base.w) * 0.5, base.w);
  out.color = mix(colorA, colorB, mix(tailAt, tipAt, corner.x));
  out.dash = vec4<f32>(endB.w, gap.x, span * corner.x * base.w, base.w);
  return out;
}

@fragment
fn fs_main(in : VSOut) -> FSOut {
  if (in.dash.x > 0.0 && (in.dash.z / in.dash.w) % (in.dash.x + in.dash.y) > in.dash.x) {
    discard;
  }
  var out : FSOut;
  out.color = in.color;
  out.pickId = 0u;
  return out;
}
`

// wideLineLayer holds what draws the objects with a LineWidth above one or with
// dashes. All of it is built on first use.
type wideLineLayer struct {
	widePipelines [3]worldLinePipelineSet // one for each of worldLinePasses
	wideUniform   gpu.Buffer
	wideBuffer    gpu.Buffer
	wideCapacity  int
	wideScratch   []byte
	wideUploaded  []byte
	wideRanges    [3]worldLineRange // counts of segments
}

func isWideLine(object *engine.RenderObject) bool { return object.LineWidth > 1 || object.LineDash }

// appendWideLine packs the segments of one object. Positions hold three values
// and colors four values per vertex.
func (r *Renderer) appendWideLine(object *engine.RenderObject, positions []float64, color func(vertex int) [4]float64) {
	width := max(1, object.LineWidth)
	var dash, gap float64
	if object.LineDash {
		if dash = object.DashSize; dash <= 0 {
			dash = width * 2.5
		}
		if gap = object.GapSize; gap <= 0 {
			gap = dash
		}
	}
	for i := 0; i+6 <= len(positions); i += 6 {
		p, a, b := positions[i:i+6], color(i/3), color(i/3+1)
		record := [wideLineStride / 4]float32{
			float32(p[0]), float32(p[1]), float32(p[2]), float32(width),
			float32(p[3]), float32(p[4]), float32(p[5]), float32(dash),
			float32(a[0]), float32(a[1]), float32(a[2]), float32(a[3]),
			float32(b[0]), float32(b[1]), float32(b[2]), float32(b[3]),
			float32(gap),
		}
		start := len(r.wideScratch)
		r.wideScratch = append(r.wideScratch, make([]byte, wideLineStride)...)
		putFloat32s(r.wideScratch[start:], record[:])
	}
}

// uploadWideLines sends what appendWideLine packed.
func (r *Renderer) uploadWideLines(viewProj mat4, width, height int) error {
	if len(r.wideScratch) == 0 {
		if r.wideBuffer != nil {
			r.wideBuffer.Destroy()
			r.wideBuffer, r.wideCapacity, r.wideUploaded = nil, 0, nil
		}
		return nil
	}
	if r.wideUniform == nil {
		uniform, err := r.device.CreateBuffer(gpu.BufferDesc{Size: wideLineUniformSize, Usage: gpu.BufferUsageUniform | gpu.BufferUsageCopyDst, Label: "bundle.wideLine.uniform"})
		if err != nil {
			return fmt.Errorf("bundle.wideLine: %w", err)
		}
		r.wideUniform = uniform
	}
	block := make([]byte, wideLineUniformSize)
	putFloat32s(block, append(viewProj[:], float32(max(1, width)), float32(max(1, height)), 0, 0))
	r.device.Queue().WriteBuffer(r.wideUniform, 0, block)
	if len(r.wideScratch) > r.wideCapacity {
		capacity := max(len(r.wideScratch), r.wideCapacity*2)
		buffer, err := r.device.CreateBuffer(gpu.BufferDesc{Size: capacity, Usage: gpu.BufferUsageVertex | gpu.BufferUsageCopyDst, Label: "bundle.wideLine.segments"})
		if err != nil {
			return fmt.Errorf("bundle.wideLine: %w", err)
		}
		if r.wideBuffer != nil {
			r.wideBuffer.Destroy()
		}
		r.wideBuffer, r.wideCapacity, r.wideUploaded = buffer, capacity, nil
	}
	if !bytes.Equal(r.wideScratch, r.wideUploaded) {
		r.device.Queue().WriteBuffer(r.wideBuffer, 0, r.wideScratch)
		r.wideScratch, r.wideUploaded = r.wideUploaded, r.wideScratch
	}
	return nil
}

func (r *Renderer) drawWideLines(pass gpu.RenderPassEncoder, index int) error {
	span := r.wideRanges[index]
	if span.count == 0 {
		return nil
	}
	set, err := r.wideLinePipeline(index)
	if err != nil {
		return err
	}
	pass.SetPipeline(set.pipeline)
	pass.SetBindGroup(0, set.bindGroup)
	pass.SetVertexBuffer(0, r.wideBuffer)
	pass.Draw(6, span.count, 0, span.first)
	return nil
}

func (r *Renderer) wideLinePipeline(index int) (worldLinePipelineSet, error) {
	set := &r.widePipelines[index]
	if set.pipeline != nil {
		return *set, nil
	}
	mode := worldLinePasses[index]
	label := "bundle.wideLine." + mode
	shader, err := r.device.CreateShaderModule(gpu.ShaderDesc{SourceWGSL: wideLineWGSL, Label: label})
	if err != nil {
		return *set, fmt.Errorf("bundle.wideLine: %w", err)
	}
	attributes := make([]gpu.VertexAttribute, 5)
	for i := range attributes {
		attributes[i] = gpu.VertexAttribute{ShaderLocation: i, Offset: i * 16, Format: gpu.VertexFormatFloat32x4}
	}
	attributes[4].Format = gpu.VertexFormatFloat32x2
	pipeline, err := r.device.CreateRenderPipeline(gpu.RenderPipelineDesc{
		Vertex: gpu.VertexStageDesc{Module: shader, EntryPoint: "vs_main", Buffers: []gpu.VertexBufferLayout{
			{ArrayStride: wideLineStride, StepMode: gpu.StepInstance, Attributes: attributes},
		}},
		Fragment: gpu.FragmentStageDesc{Module: shader, EntryPoint: "fs_main", Targets: []gpu.ColorTargetState{
			{Format: r.hdrFormat, Blend: surfaceBlendState(mode), WriteMask: gpu.ColorWriteAll},
			{Format: gpu.FormatR32Uint, WriteMask: gpu.ColorWriteAll},
		}},
		Primitive: gpu.PrimitiveState{Topology: gpu.TopologyTriangleList, CullMode: gpu.CullNone, FrontFace: gpu.FrontFaceCCW},
		DepthStencil: &gpu.DepthStencilState{
			Format: r.depthFormat, DepthWriteEnabled: mode == surfacePassOpaque, DepthCompare: gpu.CompareLessEqual,
		},
		AutoLayout: true,
		Label:      label,
	})
	if err != nil {
		return *set, fmt.Errorf("bundle.wideLine: %w", err)
	}
	group, err := r.device.CreateBindGroup(gpu.BindGroupDesc{
		Layout:  pipeline.GetBindGroupLayout(0),
		Entries: []gpu.BindGroupEntry{{Binding: 0, Buffer: r.wideUniform, Size: wideLineUniformSize}},
		Label:   label + ".bindgroup",
	})
	if err != nil {
		pipeline.Destroy()
		return *set, fmt.Errorf("bundle.wideLine: %w", err)
	}
	*set = worldLinePipelineSet{pipeline, group}
	return *set, nil
}

func (r *Renderer) destroyWideLines() {
	for _, set := range r.widePipelines {
		if set.pipeline != nil {
			set.bindGroup.Destroy()
			set.pipeline.Destroy()
		}
	}
	for _, buffer := range [...]gpu.Buffer{r.wideUniform, r.wideBuffer} {
		if buffer != nil {
			buffer.Destroy()
		}
	}
	r.wideLineLayer = wideLineLayer{}
}
