package bundle

import (
	"fmt"
	"math"
	"math/bits"
	"strings"

	"m31labs.dev/gosx/engine"
	"m31labs.dev/gosx/render/gpu"
)

// Glass bends the light of the scene behind it. The main pass stops after the opaque
// meshes, their picture goes into a texture with smaller and smaller copies, and the
// glass reads it along the bent ray: rough glass from a smaller copy. So glass shows
// no other glass, as in the browser.

const maxGlassLevels = 9

// glassWGSL fills one level of the copy from the level above it.
const glassWGSL = `
@group(0) @binding(0) var source : texture_2d<f32>;
@group(0) @binding(1) var smooth_sampler : sampler;

struct Corner {
  @builtin(position) position : vec4<f32>,
  @location(0) uv : vec2<f32>,
};

@vertex
fn vs_main(@builtin(vertex_index) vid : u32) -> Corner {
  let at = vec2<f32>(f32((vid << 1u) & 2u), f32(vid & 2u));
  return Corner(vec4<f32>(at.x * 2.0 - 1.0, 1.0 - at.y * 2.0, 0.0, 1.0), at);
}

@fragment
fn fs_main(in : Corner) -> @location(0) vec4<f32> {
  return vec4<f32>(textureSampleLevel(source, smooth_sampler, in.uv, 0.0).rgb, 1.0);
}
`

// glassLayer holds the copy of the opaque scene. It stays empty until a scene shows
// glass.
type glassLayer struct {
	glassTexture  gpu.Texture
	glassView     gpu.TextureView // all levels, for the lit shaders
	glassLevels   []gpu.TextureView
	glassGroups   []gpu.BindGroup // what each level reads
	glassSource   gpu.TextureView // what the first one reads
	glassSize     [2]int
	glassPipeline gpu.RenderPipeline
	glassSampler  gpu.Sampler
	glassTargets  [maxGlassLevels]gpu.RenderPassColorAttachment
	glassColors   [2]gpu.RenderPassColorAttachment
	glassDepth    gpu.RenderPassDepthStencilAttachment
}

// isGlass reports whether light passes through a material. It is the rule of the
// browser runtime.
func isGlass(mat *engine.RenderMaterial) bool {
	if !(mat.Transmission > 0) || mat.Metalness >= 1 || mat.Unlit {
		return false
	}
	switch strings.ToLower(strings.TrimSpace(mat.Kind)) {
	case "flat", "custom", "selena":
		return false
	}
	return true
}

func hasGlass(materials []engine.RenderMaterial) bool {
	for i := range materials {
		if isGlass(&materials[i]) {
			return true
		}
	}
	return false
}

// glassLevelCount is how many levels the copy of the scene has in this frame, or
// zero when nothing reads it.
func glassLevelCount(b *engine.RenderBundle, width, height int) int {
	if !hasGlass(b.Materials) {
		return 0
	}
	return min(maxGlassLevels, bits.Len(uint(max(width, height))))
}

// glassVolume packs the inside of a glass body: its thickness, its refractive index,
// one over the distance at which the light has its color, and the dispersion.
func glassVolume(mat *engine.RenderMaterial) (volume [4]float32, color [3]float32) {
	positive := func(v float64) float32 {
		if !(v > 0) {
			return 0
		}
		return float32(min(v, 1e6))
	}
	volume = [4]float32{positive(mat.Thickness), 1.5, 0, positive(mat.Dispersion)}
	if ior := mat.IOR; ior != nil {
		if _, ok := dielectricF0FromIOR(*ior); ok {
			volume[1] = float32(min(*ior, 1e6))
		}
	}
	if distance := mat.AttenuationDistance; distance > 0 {
		volume[2] = positive(1 / distance)
	}
	color = [3]float32{1, 1, 1}
	if c := mat.AttenuationColor; c != nil {
		for i, v := range c {
			if math.IsNaN(v) || math.IsInf(v, 0) {
				return volume, [3]float32{1, 1, 1}
			}
			color[i] = clamp01f(float32(v))
		}
	}
	return volume, color
}

// prepareGlass builds the copy for a frame with levels of it. The lit bind groups
// hold the texture, so it runs before bindEnvironment.
func (r *Renderer) prepareGlass(levels, width, height int) error {
	if levels == 0 {
		return nil
	}
	if r.glassSampler == nil {
		sampler, err := r.device.CreateSampler(gpu.SamplerDesc{
			MagFilter: gpu.FilterLinear, MinFilter: gpu.FilterLinear, MipmapFilter: gpu.FilterLinear,
			AddressU: gpu.AddressClampToEdge, AddressV: gpu.AddressClampToEdge, AddressW: gpu.AddressClampToEdge,
			Label: "bundle.glass.sampler",
		})
		if err != nil {
			return fmt.Errorf("bundle.glass: %w", err)
		}
		r.glassSampler = sampler
	}
	if r.glassPipeline == nil {
		pipeline, err := r.temporalPass("bundle.glass.level", glassWGSL, "fs_main", r.hdrFormat)
		if err != nil {
			return err
		}
		r.glassPipeline = pipeline
	}
	if r.glassTexture == nil || r.glassSize != [2]int{width, height} {
		r.dropGlassTexture()
		texture, err := r.device.CreateTexture(gpu.TextureDesc{
			Width: width, Height: height, MipLevelCount: levels, Format: r.hdrFormat,
			Usage: gpu.TextureUsageRenderAttachment | gpu.TextureUsageTextureBinding, Label: "bundle.glass",
		})
		if err != nil {
			return fmt.Errorf("bundle.glass: %w", err)
		}
		r.glassTexture, r.glassView, r.glassSize = texture, texture.CreateView(), [2]int{width, height}
		for level := range levels {
			r.glassLevels = append(r.glassLevels, texture.CreateViewDesc(gpu.TextureViewDesc{BaseMipLevel: level, MipLevelCount: 1}))
		}
		r.envBindGroupKey = ""
	}
	if r.glassSource != r.hdrView {
		r.dropGlassGroups()
		source := r.hdrView
		for _, level := range r.glassLevels {
			group, err := r.device.CreateBindGroup(gpu.BindGroupDesc{Layout: r.glassPipeline.GetBindGroupLayout(0), Entries: []gpu.BindGroupEntry{
				{Binding: 0, TextureView: source}, {Binding: 1, Sampler: r.glassSampler},
			}, Label: "bundle.glass.bg"})
			if err != nil {
				return fmt.Errorf("bundle.glass: %w", err)
			}
			r.glassGroups = append(r.glassGroups, group)
			source = level
		}
		r.glassSource = r.hdrView
	}
	return nil
}

// recordGlass copies the picture of the opaque scene and opens the main pass again.
func (r *Renderer) recordGlass(enc gpu.CommandEncoder, depthView gpu.TextureView) gpu.RenderPassEncoder {
	for i, level := range r.glassLevels {
		r.glassTargets[i] = gpu.RenderPassColorAttachment{View: level, LoadOp: gpu.LoadOpClear, StoreOp: gpu.StoreOpStore}
		pass := enc.BeginRenderPass(gpu.RenderPassDesc{ColorAttachments: r.glassTargets[i : i+1], Label: "bundle.glass.level"})
		pass.SetPipeline(r.glassPipeline)
		pass.SetBindGroup(0, r.glassGroups[i])
		pass.Draw(3, 1, 0, 0)
		pass.End()
	}
	return r.resumeMain(enc, depthView)
}

// resumeMain opens the main pass again after a copy of its picture.
func (r *Renderer) resumeMain(enc gpu.CommandEncoder, depthView gpu.TextureView) gpu.RenderPassEncoder {
	for i, view := range [...]gpu.TextureView{r.hdrView, r.idBufferView} {
		r.glassColors[i] = gpu.RenderPassColorAttachment{View: view, LoadOp: gpu.LoadOpLoad, StoreOp: gpu.StoreOpStore}
	}
	r.glassDepth = gpu.RenderPassDepthStencilAttachment{View: depthView, DepthLoadOp: gpu.LoadOpLoad, DepthStoreOp: gpu.StoreOpStore, DepthClearValue: 1}
	return enc.BeginRenderPass(gpu.RenderPassDesc{ColorAttachments: r.glassColors[:], DepthStencilAttachment: &r.glassDepth, Label: "bundle.main.glass"})
}

func (r *Renderer) dropGlassGroups() {
	for _, group := range r.glassGroups {
		group.Destroy()
	}
	r.glassGroups, r.glassSource = r.glassGroups[:0], nil
}

func (r *Renderer) dropGlassTexture() {
	r.dropGlassGroups()
	if r.glassTexture != nil {
		r.glassTexture.Destroy()
	}
	r.glassTexture, r.glassView, r.glassLevels = nil, nil, r.glassLevels[:0]
}

func (r *Renderer) destroyGlass() {
	r.dropGlassTexture()
	if r.glassPipeline != nil {
		r.glassPipeline.Destroy()
	}
	if r.glassSampler != nil {
		r.glassSampler.Destroy()
	}
	r.glassLayer = glassLayer{}
}
