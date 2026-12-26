package bundle

import (
	"cmp"
	"fmt"
	"math"
	"slices"
	"strings"

	"m31labs.dev/gosx/engine"
	"m31labs.dev/gosx/render/gpu"
)

// The decals effect draws a box for each decal over the picture. The fragment
// shader finds the surface behind the pixel in the depth of the scene and paints it
// when it lies in the box, with the numbers of the browser. render/gpu/headless
// runs a CPU copy.

const (
	decalRecordStride  = 20 // scene.DecalRecordStride
	decalStride        = 80
	decalFrameSize     = 192
	decalMaterialSize  = 64
	decalVertices      = 36
	decalDefaultReach  = 120
	decalDefaultFade   = 0.1
	decalDefaultRough  = 0.8
	decalDefaultStart  = 65
	decalDefaultEnd    = 88
	decalSmallestEdge  = 1e-4
	decalMaterialSlots = 4
)

const decalsWGSL = `
struct DecalFrame {
  viewProj  : mat4x4<f32>,
  invProj   : mat4x4<f32>, // clip to world space
  eye       : vec4<f32>,
  direction : vec4<f32>, // toward the first directional light
  sun       : vec4<f32>,
  ambient   : vec4<f32>,
};

struct DecalMaterial {
  fade     : vec4<f32>, // cosines of the angle fade, edge fade, strength of the normal map
  surface  : vec4<f32>, // roughness, emissive intensity, 1 with a normal map, 1 with a roughness map
  emissive : vec4<f32>, // rgb, 1 with an emissive map
  color    : vec4<f32>, // rgb, 1 to multiply
};

@group(0) @binding(0) var<uniform> decal : DecalFrame;
@group(0) @binding(1) var sceneDepth : texture_depth_2d;
@group(1) @binding(0) var<uniform> look : DecalMaterial;
@group(1) @binding(1) var albedoMap : texture_2d<f32>;
@group(1) @binding(2) var normalMap : texture_2d<f32>;
@group(1) @binding(3) var roughnessMap : texture_2d<f32>;
@group(1) @binding(4) var emissiveMap : texture_2d<f32>;
@group(1) @binding(5) var decalSampler : sampler;

struct DecalInput {
  @builtin(position) pos : vec4<f32>,
  @location(0) @interpolate(flat) x : vec4<f32>, // an edge of the box, then one part of its center
  @location(1) @interpolate(flat) y : vec4<f32>,
  @location(2) @interpolate(flat) z : vec4<f32>,
  @location(3) @interpolate(flat) cell : vec4<f32>, // corner and size in the image
  @location(4) @interpolate(flat) tint : vec4<f32>,
};

@vertex
fn vs_main(
  @builtin(vertex_index) vid : u32,
  @location(0) x : vec4<f32>,
  @location(1) y : vec4<f32>,
  @location(2) z : vec4<f32>,
  @location(3) cell : vec4<f32>,
  @location(4) tint : vec4<f32>,
) -> DecalInput {
  var corners = array<u32, 36>(
    1u, 3u, 7u, 1u, 7u, 5u, 0u, 6u, 2u, 0u, 4u, 6u, 2u, 7u, 3u, 2u, 6u, 7u,
    0u, 1u, 5u, 0u, 5u, 4u, 4u, 5u, 7u, 4u, 7u, 6u, 0u, 2u, 3u, 0u, 3u, 1u,
  );
  let id = corners[vid];
  let corner = vec3<f32>(f32(id & 1u), f32((id >> 1u) & 1u), f32((id >> 2u) & 1u)) - vec3<f32>(0.5);
  let world = vec3<f32>(x.w, y.w, z.w) + x.xyz * corner.x + y.xyz * corner.y + z.xyz * corner.z;
  var clip = decal.viewProj * vec4<f32>(world, 1.0);
  clip.z = (clip.z + clip.w) * 0.5;
  return DecalInput(clip, x, y, z, cell, tint);
}

fn depthAt(px : vec2<i32>) -> f32 {
  return textureLoad(sceneDepth, clamp(px, vec2<i32>(0), vec2<i32>(textureDimensions(sceneDepth)) - vec2<i32>(1)), 0);
}

fn worldAt(px : vec2<i32>, depth : f32) -> vec3<f32> {
  let uv = (vec2<f32>(px) + vec2<f32>(0.5)) / vec2<f32>(textureDimensions(sceneDepth));
  let p = decal.invProj * vec4<f32>(uv.x * 2.0 - 1.0, 1.0 - uv.y * 2.0, depth * 2.0 - 1.0, 1.0);
  return p.xyz / p.w;
}

// surfaceStep is the way along the surface from one pixel to the next. It takes the
// nearer of the two neighbors, so that it stays on one surface.
fn surfaceStep(px : vec2<i32>, dir : vec2<i32>, p : vec3<f32>, depth : f32) -> vec3<f32> {
  let before = depthAt(px - dir);
  let after = depthAt(px + dir);
  let hasBefore = before < 0.999999;
  let hasAfter = after < 0.999999;
  let back = p - worldAt(px - dir, select(depth, before, hasBefore));
  let forth = worldAt(px + dir, select(depth, after, hasAfter)) - p;
  if (hasAfter && (!hasBefore || length(forth) < length(back))) {
    return forth;
  }
  return back;
}

fn inBox(in : DecalInput, d : vec3<f32>) -> vec3<f32> {
  return vec3<f32>(dot(in.x.xyz, d) / dot(in.x.xyz, in.x.xyz), dot(in.y.xyz, d) / dot(in.y.xyz, in.y.xyz), dot(in.z.xyz, d) / dot(in.z.xyz, in.z.xyz));
}

@fragment
fn fs_main(in : DecalInput) -> @location(0) vec4<f32> {
  let px = vec2<i32>(in.pos.xy);
  let depth = depthAt(px);
  if (depth >= 0.999999) {
    discard;
  }
  let p = worldAt(px, depth);
  let at = inBox(in, p - vec3<f32>(in.x.w, in.y.w, in.z.w));
  if (max(max(abs(at.x), abs(at.y)), abs(at.z)) > 0.5) {
    discard;
  }
  let dx = surfaceStep(px, vec2<i32>(1, 0), p, depth);
  let dy = surfaceStep(px, vec2<i32>(0, 1), p, depth);
  let toEye = decal.eye.xyz - p;
  var n = normalize(cross(dx, dy));
  if (dot(n, toEye) < 0.0) {
    n = -n;
  }
  let angle = smoothstep(look.fade.y, look.fade.x, dot(n, normalize(in.z.xyz)));
  let edges = vec3<f32>(1.0) - smoothstep(vec3<f32>(0.5 - look.fade.z), vec3<f32>(0.5), abs(at));
  let inset = vec2<f32>(0.5) / vec2<f32>(textureDimensions(albedoMap, 0));
  let uv = clamp(vec2<f32>(at.x + 0.5, 0.5 - at.y) * in.cell.zw + in.cell.xy, in.cell.xy + inset, in.cell.xy + in.cell.zw - inset);
  let ddx = inBox(in, dx).xy * vec2<f32>(1.0, -1.0) * in.cell.zw;
  let ddy = inBox(in, dy).xy * vec2<f32>(1.0, -1.0) * in.cell.zw;
  let albedo = textureSampleGrad(albedoMap, decalSampler, uv, ddx, ddy);
  let alpha = albedo.a * in.tint.a * edges.x * edges.y * edges.z * angle;
  if (alpha <= 0.002) {
    discard;
  }
  let base = albedo.rgb * in.tint.rgb * look.color.rgb;
  if (look.color.w > 0.5) {
    return vec4<f32>(mix(vec3<f32>(1.0), base, alpha), 0.0);
  }
  if (look.surface.z > 0.5) {
    let tilt = textureSampleGrad(normalMap, decalSampler, uv, ddx, ddy).xyz * 2.0 - vec3<f32>(1.0);
    n = normalize(n + (normalize(in.x.xyz) * tilt.x + normalize(in.y.xyz) * tilt.y) * look.fade.w);
  }
  var roughness = look.surface.x;
  if (look.surface.w > 0.5) {
    roughness = roughness * textureSampleGrad(roughnessMap, decalSampler, uv, ddx, ddy).g;
  }
  roughness = clamp(roughness, 0.04, 1.0);
  let facing = max(dot(n, decal.direction.xyz), 0.0);
  var light = base * (decal.ambient.rgb + decal.sun.rgb * facing);
  if (facing > 0.0) {
    let h = normalize(decal.direction.xyz + normalize(toEye));
    light = light + decal.sun.rgb * pow(max(dot(n, h), 0.0), 2.0 / (roughness * roughness) - 2.0) * (1.0 - roughness) * 0.25;
  }
  var glow = look.emissive.rgb * look.surface.y;
  if (look.emissive.w > 0.5) {
    glow = glow * textureSampleGrad(emissiveMap, decalSampler, uv, ddx, ddy).rgb;
  }
  return vec4<f32>(min(light + glow, vec3<f32>(65000.0)) * alpha, alpha);
}
`

// decalLayer runs the decals effect. It holds nothing while no frame asks for it.
type decalLayer struct {
	decalPipelines [2]gpu.RenderPipeline // lit, multiply
	decalSampler   gpu.Sampler
	decalUniform   gpu.Buffer
	decalWritten   [decalFrameSize]byte
	decalGroups    [2]gpu.BindGroup
	decalDepth     gpu.TextureView // what the groups read
	decalLooks     []decalLook

	decalMaterials []engine.RenderDecalMaterial // what decalBoxes was made of
	decalRecords   []float32
	decalBoxes     []decalBox // sorted
	decalBuffer    gpu.Buffer
	decalCapacity  int
	decalScratch   []byte
	decalUploaded  []byte
	decalRuns      []decalRun
}

// decalLook holds what the renderer made of one material.
type decalLook struct {
	uniform gpu.Buffer
	written [decalMaterialSize]byte
	maps    [decalMaterialSlots]*textureResources
	group   gpu.BindGroup
}

type decalBox struct {
	material int
	layer    float32
	center   [3]float32
	radius   float32
	data     [decalStride / 4]float32
}

// decalRun is a stretch of visible decals with one material.
type decalRun struct{ material, first, count int }

func (r *Renderer) destroyDecals() {
	r.dropDecalLooks()
	for _, group := range r.decalGroups {
		if group != nil {
			group.Destroy()
		}
	}
	for _, buffer := range []gpu.Buffer{r.decalUniform, r.decalBuffer} {
		if buffer != nil {
			buffer.Destroy()
		}
	}
	for _, pipeline := range r.decalPipelines {
		if pipeline != nil {
			pipeline.Destroy()
		}
	}
	r.decalLayer = decalLayer{}
}

func (r *Renderer) dropDecalLooks() {
	for i := range r.decalLooks {
		if r.decalLooks[i].group != nil {
			r.decalLooks[i].group.Destroy()
		}
		if r.decalLooks[i].uniform != nil {
			r.decalLooks[i].uniform.Destroy()
		}
	}
	r.decalLooks = nil
}

// prepareDecals sorts and culls the decals and writes their numbers. drawn is the
// matrix of the main pass.
func (r *Renderer) prepareDecals(b *engine.RenderBundle, effects []nativePostFXEffect, drawn mat4, depthView gpu.TextureView) error {
	r.decalRuns = r.decalRuns[:0]
	index := nativeEffectIndex(effects, nativePostFXDecals)
	if index < 0 {
		if r.decalUniform != nil {
			r.destroyDecals()
		}
		return nil
	}
	effect := &b.PostEffects[effects[index].order]
	if !slices.Equal(r.decalMaterials, effect.Materials) {
		r.dropDecalLooks()
		r.decalMaterials = slices.Clone(effect.Materials)
		r.decalLooks = make([]decalLook, len(effect.Materials))
		r.decalRecords = nil
		r.decalBoxes = r.decalBoxes[:0]
	}
	if !slices.Equal(r.decalRecords, effect.Records) {
		r.decalRecords = append(r.decalRecords[:0], effect.Records...)
		r.decalBoxes = sortedDecals(r.decalBoxes[:0], effect.Records, effect.Materials)
	}
	reach := effect.Params["maxDistance"]
	if !(reach > 0) {
		reach = decalDefaultReach
	}
	r.cullDecals(extractFrustumPlanes(drawn), b.Camera, float32(reach))
	if len(r.decalRuns) == 0 {
		return nil
	}
	if err := r.ensureDecals(depthView); err != nil {
		return err
	}
	if data := decalFrame(b, drawn); data != r.decalWritten {
		r.device.Queue().WriteBuffer(r.decalUniform, 0, data[:])
		r.decalWritten = data
	}
	for _, run := range r.decalRuns {
		if err := r.prepareDecalLook(run.material); err != nil {
			return err
		}
	}
	return r.uploadDecals()
}

// sortedDecals reads the packed records. Higher layers land on top, and in one layer
// the later record does.
func sortedDecals(out []decalBox, records []float32, materials []engine.RenderDecalMaterial) []decalBox {
	for ; len(records) >= decalRecordStride; records = records[decalRecordStride:] {
		if at := records[18]; at >= 0 && at < float32(len(materials)) {
			out = append(out, readDecal(records[:decalRecordStride], int(at), &materials[int(at)]))
		}
	}
	slices.SortStableFunc(out, func(a, b decalBox) int { return cmp.Compare(a.layer, b.layer) })
	return out
}

func readDecal(record []float32, index int, material *engine.RenderDecalMaterial) decalBox {
	number := func(i int, unset float32) float32 {
		if v := float64(record[i]); math.IsNaN(v) || math.IsInf(v, 0) {
			return unset
		}
		return record[i]
	}
	box := decalBox{material: index, layer: number(16, 0), center: [3]float32{number(0, 0), number(1, 0), number(2, 0)}}
	x, y, z, w := number(4, 0), number(5, 0), number(6, 0), number(7, 1)
	axes := [3][3]float32{
		{1 - 2*(y*y+z*z), 2 * (x*y + w*z), 2 * (x*z - w*y)},
		{2 * (x*y - w*z), 1 - 2*(x*x+z*z), 2 * (y*z + w*x)},
		{2 * (x*z + w*y), 2 * (y*z - w*x), 1 - 2*(x*x+y*y)},
	}
	var diagonal float32
	for i, axis := range axes {
		size := max(number(8+i, 1), decalSmallestEdge)
		diagonal += size * size
		for c := range axis {
			box.data[i*4+c] = axis[c] * size
		}
		box.data[i*4+3] = box.center[i]
	}
	box.radius = 0.5 * float32(math.Sqrt(float64(diagonal)))
	columns, rows := max(material.Columns, 1), max(material.Rows, 1)
	frame := int(min(max(number(11, 0), 0), 1<<24))
	copy(box.data[12:], []float32{
		float32(frame%columns) / float32(columns), float32(frame/columns%rows) / float32(rows), 1 / float32(columns), 1 / float32(rows),
	})
	for c := range 3 {
		box.data[16+c] = float32(linearizeSRGB(float64(number(12+c, 1))))
	}
	box.data[19] = number(15, 1) * min(max(number(3, 1), 0), 1)
	return box
}

// cullDecals packs the decals in view and within reach of the camera.
func (r *Renderer) cullDecals(planes [6][4]float32, camera engine.RenderCamera, reach float32) {
	r.decalScratch = r.decalScratch[:0]
	eye := [3]float32{float32(camera.X), float32(camera.Y), float32(camera.Z)}
	visible := 0
	for i := range r.decalBoxes {
		box := &r.decalBoxes[i]
		dx, dy, dz := box.center[0]-eye[0], box.center[1]-eye[1], box.center[2]-eye[2]
		if far := reach + box.radius; dx*dx+dy*dy+dz*dz > far*far || outsidePlanes(&planes, box.center, box.radius) {
			continue
		}
		start := len(r.decalScratch)
		r.decalScratch = slices.Grow(r.decalScratch, decalStride)[:start+decalStride]
		putFloat32s(r.decalScratch[start:], box.data[:])
		if last := len(r.decalRuns) - 1; last >= 0 && r.decalRuns[last].material == box.material {
			r.decalRuns[last].count++
		} else {
			r.decalRuns = append(r.decalRuns, decalRun{material: box.material, first: visible, count: 1})
		}
		visible++
	}
}

func outsidePlanes(planes *[6][4]float32, center [3]float32, radius float32) bool {
	for i := range planes {
		p := &planes[i]
		if p[0]*center[0]+p[1]*center[1]+p[2]*center[2]+p[3] < -radius {
			return true
		}
	}
	return false
}

func (r *Renderer) uploadDecals() error {
	if r.decalBuffer == nil || r.decalCapacity < len(r.decalScratch) {
		capacity := max(len(r.decalScratch), 2*r.decalCapacity, 16*decalStride)
		buffer, err := r.device.CreateBuffer(gpu.BufferDesc{Size: capacity, Usage: gpu.BufferUsageVertex | gpu.BufferUsageCopyDst, Label: "bundle.decals.instances"})
		if err != nil {
			return fmt.Errorf("bundle.decals: %w", err)
		}
		if r.decalBuffer != nil {
			r.decalBuffer.Destroy()
		}
		r.decalBuffer, r.decalCapacity, r.decalUploaded = buffer, capacity, r.decalUploaded[:0]
	}
	if !slices.Equal(r.decalUploaded, r.decalScratch) {
		r.device.Queue().WriteBuffer(r.decalBuffer, 0, r.decalScratch)
		r.decalUploaded = append(r.decalUploaded[:0], r.decalScratch...)
	}
	return nil
}

func (r *Renderer) ensureDecals(depthView gpu.TextureView) error {
	if r.decalUniform == nil {
		if err := r.buildDecals(); err != nil {
			r.destroyDecals()
			return fmt.Errorf("bundle.decals: %w", err)
		}
	}
	if r.decalDepth == depthView {
		return nil
	}
	for i, pipeline := range r.decalPipelines {
		group, err := r.device.CreateBindGroup(gpu.BindGroupDesc{Layout: pipeline.GetBindGroupLayout(0), Entries: []gpu.BindGroupEntry{
			{Binding: 0, Buffer: r.decalUniform, Size: decalFrameSize}, {Binding: 1, TextureView: depthView},
		}, Label: "bundle.decals.bg"})
		if err != nil {
			return fmt.Errorf("bundle.decals: %w", err)
		}
		if r.decalGroups[i] != nil {
			r.decalGroups[i].Destroy()
		}
		r.decalGroups[i] = group
	}
	r.decalDepth = depthView
	return nil
}

func (r *Renderer) buildDecals() error {
	shader, err := r.device.CreateShaderModule(gpu.ShaderDesc{SourceWGSL: decalsWGSL, Label: "bundle.decals"})
	if err != nil {
		return err
	}
	over := gpu.BlendComponent{SrcFactor: gpu.BlendOne, DstFactor: gpu.BlendOneMinusSrcAlpha, Operation: gpu.BlendOpAdd}
	for i, pass := range [...]struct {
		label string
		blend gpu.BlendState
	}{
		{"bundle.decals", gpu.BlendState{Color: over, Alpha: over}},
		{"bundle.decals.multiply", gpu.BlendState{
			Color: gpu.BlendComponent{SrcFactor: gpu.BlendDst, DstFactor: gpu.BlendZero, Operation: gpu.BlendOpAdd},
			Alpha: gpu.BlendComponent{SrcFactor: gpu.BlendZero, DstFactor: gpu.BlendOne, Operation: gpu.BlendOpAdd},
		}},
	} {
		attributes := make([]gpu.VertexAttribute, 5)
		for at := range attributes {
			attributes[at] = gpu.VertexAttribute{ShaderLocation: at, Offset: at * 16, Format: gpu.VertexFormatFloat32x4}
		}
		if r.decalPipelines[i], err = r.device.CreateRenderPipeline(gpu.RenderPipelineDesc{
			Vertex: gpu.VertexStageDesc{Module: shader, EntryPoint: "vs_main", Buffers: []gpu.VertexBufferLayout{
				{ArrayStride: decalStride, StepMode: gpu.StepInstance, Attributes: attributes},
			}},
			Fragment: gpu.FragmentStageDesc{Module: shader, EntryPoint: "fs_main", Targets: []gpu.ColorTargetState{
				{Format: r.hdrFormat, WriteMask: gpu.ColorWriteAll, Blend: &pass.blend},
			}},
			// The back of a box stays in view when the camera is inside it.
			Primitive:  gpu.PrimitiveState{Topology: gpu.TopologyTriangleList, CullMode: gpu.CullFront, FrontFace: gpu.FrontFaceCCW},
			AutoLayout: true,
			Label:      pass.label,
		}); err != nil {
			return err
		}
	}
	if r.decalSampler, err = r.device.CreateSampler(gpu.SamplerDesc{
		AddressU: gpu.AddressClampToEdge, AddressV: gpu.AddressClampToEdge, AddressW: gpu.AddressClampToEdge,
		MagFilter: gpu.FilterLinear, MinFilter: gpu.FilterLinear, MipmapFilter: gpu.FilterLinear, MaxAnisotropy: 4, Label: "bundle.decals.sampler",
	}); err != nil {
		return err
	}
	uniform, err := r.device.CreateBuffer(gpu.BufferDesc{Size: decalFrameSize, Usage: gpu.BufferUsageUniform | gpu.BufferUsageCopyDst, Label: "bundle.decals.uniform"})
	if err != nil {
		return err
	}
	r.decalUniform, r.decalWritten = uniform, [decalFrameSize]byte{}
	return nil
}

// decalFrame packs the camera and the light that reaches decals: everything
// ambient, and the first directional light.
func decalFrame(b *engine.RenderBundle, drawn mat4) (out [decalFrameSize]byte) {
	var values [decalFrameSize / 4]float32
	copy(values[:16], drawn[:])
	for i, v := range mat4Inverse(drawn) {
		values[16+i] = float32(v)
	}
	copy(values[32:], []float32{float32(b.Camera.X), float32(b.Camera.Y), float32(b.Camera.Z)})
	ambient := values[44:47]
	add := func(to []float32, color string, strength float64) {
		if !(strength > 0) {
			return
		}
		for c, channel := range decalColor(color) {
			to[c] += channel * float32(strength)
		}
	}
	add(ambient, b.Environment.AmbientColor, b.Environment.AmbientIntensity)
	add(ambient, b.Environment.SkyColor, b.Environment.SkyIntensity*0.5)
	add(ambient, b.Environment.GroundColor, b.Environment.GroundIntensity*0.25)
	sun := false
	for i := range b.Lights {
		light := &b.Lights[i]
		strength := light.Intensity
		if strength == 0 {
			strength = 1
		}
		switch strings.ToLower(strings.TrimSpace(light.Kind)) {
		case "ambient":
			add(ambient, light.Color, strength)
		case "hemisphere":
			add(ambient, light.Color, strength*0.5)
		case "directional":
			if sun {
				continue
			}
			sun = true
			x, y, z := light.DirectionX, light.DirectionY, light.DirectionZ
			length := math.Sqrt(x*x + y*y + z*z)
			if length == 0 {
				y, length = -1, 1
			}
			copy(values[36:], []float32{float32(-x / length), float32(-y / length), float32(-z / length)})
			add(values[40:43], light.Color, strength)
		}
	}
	putFloat32s(out[:], values[:])
	return out
}

// decalColor reads a color into linear light. An empty one is white.
func decalColor(value string) [3]float32 {
	color, ok := tryParseCSSColor(value)
	if !ok {
		color = parseCSSColor("#"+value, [3]float32{1, 1, 1})
	}
	for c := range color {
		color[c] = float32(linearizeSRGB(float64(color[c])))
	}
	return color
}

// prepareDecalLook binds the textures of a material. It asks for them in every
// frame, because the host can register new pixels under an old name.
func (r *Renderer) prepareDecalLook(index int) error {
	material, look := &r.decalMaterials[index], &r.decalLooks[index]
	var maps [decalMaterialSlots]*textureResources
	for i, url := range [...]string{material.Albedo, material.NormalMap, material.RoughnessMap, material.EmissiveMap} {
		texture, err := r.ensureMaterialTexture(url, i == 1 || i == 2)
		if err == nil && !textureIs2D(texture) {
			texture, err = r.ensureFallbackTexture()
		}
		if err != nil {
			return fmt.Errorf("bundle.decals: %w", err)
		}
		maps[i] = texture
	}
	multiply := decalMultiplies(material)
	if look.uniform == nil {
		uniform, err := r.device.CreateBuffer(gpu.BufferDesc{Size: decalMaterialSize, Usage: gpu.BufferUsageUniform | gpu.BufferUsageCopyDst, Label: "bundle.decals.material"})
		if err != nil {
			return fmt.Errorf("bundle.decals: %w", err)
		}
		look.uniform = uniform
	}
	data := decalLookData(material, [3]bool{maps[1] != r.fallbackTexture, maps[2] != r.fallbackTexture, maps[3] != r.fallbackTexture}, multiply)
	if data != look.written {
		r.device.Queue().WriteBuffer(look.uniform, 0, data[:])
		look.written = data
	}
	if look.group != nil && look.maps == maps {
		return nil
	}
	group, err := r.device.CreateBindGroup(gpu.BindGroupDesc{Layout: r.decalPipeline(multiply).GetBindGroupLayout(1), Entries: []gpu.BindGroupEntry{
		{Binding: 0, Buffer: look.uniform, Size: decalMaterialSize},
		{Binding: 1, TextureView: maps[0].view}, {Binding: 2, TextureView: maps[1].view},
		{Binding: 3, TextureView: maps[2].view}, {Binding: 4, TextureView: maps[3].view},
		{Binding: 5, Sampler: r.decalSampler},
	}, Label: "bundle.decals.material.bg"})
	if err != nil {
		return fmt.Errorf("bundle.decals: %w", err)
	}
	if look.group != nil {
		look.group.Destroy()
	}
	look.group, look.maps = group, maps
	return nil
}

func decalMultiplies(material *engine.RenderDecalMaterial) bool {
	return strings.EqualFold(strings.TrimSpace(material.Blend), "multiply")
}

func (r *Renderer) decalPipeline(multiply bool) gpu.RenderPipeline {
	if multiply {
		return r.decalPipelines[1]
	}
	return r.decalPipelines[0]
}

func decalLookData(material *engine.RenderDecalMaterial, has [3]bool, multiply bool) (out [decalMaterialSize]byte) {
	or := func(value, unset float64) float64 {
		if value == 0 {
			return unset
		}
		return value
	}
	flag := func(on bool) float32 {
		if on {
			return 1
		}
		return 0
	}
	cosine := func(degrees float64) float32 { return float32(math.Cos(degrees * math.Pi / 180)) }
	emissive, color := decalColor(material.EmissiveColor), decalColor(material.Color)
	putFloat32s(out[:], []float32{
		cosine(or(material.AngleFadeStart, decalDefaultStart)), cosine(or(material.AngleFadeEnd, decalDefaultEnd)),
		float32(min(max(or(material.EdgeFade, decalDefaultFade), 0.001), 0.5)), float32(or(material.NormalStrength, 1)),
		float32(min(max(or(material.Roughness, decalDefaultRough), 0.02), 1)), float32(max(material.EmissiveIntensity, 0)), flag(has[0]), flag(has[1]),
		emissive[0], emissive[1], emissive[2], flag(has[2]),
		color[0], color[1], color[2], flag(multiply),
	})
	return out
}

// recordDecals blends the decals into the picture in target.
func (r *Renderer) recordDecals(enc gpu.CommandEncoder, target gpu.TextureView) {
	if len(r.decalRuns) == 0 {
		return
	}
	r.postAttachments[postSlotDecals] = gpu.RenderPassColorAttachment{View: target, LoadOp: gpu.LoadOpLoad, StoreOp: gpu.StoreOpStore}
	pass := enc.BeginRenderPass(gpu.RenderPassDesc{ColorAttachments: r.postAttachments[postSlotDecals : postSlotDecals+1], Label: "bundle.decals"})
	pass.SetVertexBuffer(0, r.decalBuffer)
	for i, run := range r.decalRuns {
		multiply := decalMultiplies(&r.decalMaterials[run.material])
		if i == 0 || multiply != decalMultiplies(&r.decalMaterials[r.decalRuns[i-1].material]) {
			pass.SetPipeline(r.decalPipeline(multiply))
			group := r.decalGroups[0]
			if multiply {
				group = r.decalGroups[1]
			}
			pass.SetBindGroup(0, group)
		}
		pass.SetBindGroup(1, r.decalLooks[run.material].group)
		pass.Draw(decalVertices, run.count, 0, run.first)
	}
	pass.End()
}
