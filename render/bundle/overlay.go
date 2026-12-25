package bundle

import (
	"cmp"
	"slices"

	"m31labs.dev/gosx/engine"
	"m31labs.dev/gosx/render/gpu"
)

// The depth bias of a mesh with Overlay "bias", the same as in the browser. A unit
// is one step of a 24-bit depth buffer. In the 32-bit float buffer of this renderer
// that holds from a depth of one half up, which with a perspective camera is all
// beyond twice the near distance.
const (
	overlayBiasUnits = -2000
	overlayBiasSlope = -2
)

// overlayMode is how a mesh draws over the rest of the scene.
type overlayMode uint8

const (
	overlayNone overlayMode = iota
	overlayAlways
	overlayBias
)

func overlayModeOf(name string) overlayMode {
	switch name {
	case "always":
		return overlayAlways
	case "bias":
		return overlayBias
	}
	return overlayNone
}

// overlayLayer holds the pipelines of the overlay meshes, built on first use.
type overlayLayer struct {
	overlays      [2]litVariant // by overlayMode, less one
	overlayDraws  []blendedDraw
	overlayColors [2]gpu.RenderPassColorAttachment
	overlayDepth  gpu.RenderPassDepthStencilAttachment
}

// collectOverlays lists the overlay meshes in r.overlayDraws by OverlayOrder, then as
// authored, and returns their number.
func (r *Renderer) collectOverlays(b engine.RenderBundle) int {
	draws := r.overlayDraws[:0]
	for i := range r.meshStates {
		if st := &r.meshStates[i]; st.drawable && st.overlay != overlayNone {
			draws = append(draws, blendedDraw{index: i, id: b.InstancedMeshes[i].ID, fp: st.fp})
		}
	}
	slices.SortStableFunc(draws, func(x, y blendedDraw) int {
		return cmp.Compare(b.InstancedMeshes[x.index].OverlayOrder, b.InstancedMeshes[y.index].OverlayOrder)
	})
	r.overlayDraws = draws
	return len(draws)
}

// prepareOverlays builds the pipelines that this frame needs before a pass opens.
func (r *Renderer) prepareOverlays(b engine.RenderBundle) error {
	if r.collectOverlays(b) == 0 {
		return nil
	}
	for i := range r.overlayDraws {
		mode := r.meshStates[r.overlayDraws[i].index].overlay
		v, name := &r.overlays[mode-1], overlayVariantName(mode)
		if err := r.ensureLitVariant(v, name, func(d *gpu.RenderPipelineDesc) {
			// An opaque material leaves the shader with an alpha of one, which
			// replaces what lies behind it.
			d.Fragment.Targets[0].Blend = premultipliedBlendState()
			d.DepthStencil.DepthWriteEnabled = false
			d.DepthStencil.DepthCompare = gpu.CompareAlways
			if mode == overlayBias {
				d.DepthStencil.DepthCompare = gpu.CompareLessEqual
				d.DepthStencil.DepthBias, d.DepthStencil.DepthBiasSlopeScale = overlayBiasUnits, overlayBiasSlope
			}
		}); err != nil {
			return err
		}
		if err := r.bindLitVariant(v, name, b.Environment, b.EnvironmentProbes); err != nil {
			return err
		}
	}
	return nil
}

func overlayVariantName(mode overlayMode) string {
	if mode == overlayBias {
		return "overlay.bias"
	}
	return "overlay.always"
}

// drawOverlays draws the overlay meshes after everything that blends. None of them
// writes depth, so within the overlays the order alone decides.
func (r *Renderer) drawOverlays(pass gpu.RenderPassEncoder, b engine.RenderBundle) error {
	for rest := r.overlayDraws; len(rest) > 0; {
		mode, count := r.meshStates[rest[0].index].overlay, 1
		for count < len(rest) && r.meshStates[rest[count].index].overlay == mode {
			count++
		}
		if err := r.drawBlended(pass, b, rest[:count], &r.overlays[mode-1]); err != nil {
			return err
		}
		rest = rest[count:]
	}
	return nil
}

// recordOverlays draws the overlays in a pass of their own, over the see-through
// meshes that weighted blending adds after the main pass.
func (r *Renderer) recordOverlays(enc gpu.CommandEncoder, b engine.RenderBundle, depthView gpu.TextureView) error {
	if !r.weightedActive || len(r.overlayDraws) == 0 {
		return nil
	}
	for i, view := range [...]gpu.TextureView{r.hdrView, r.idBufferView} {
		r.overlayColors[i] = gpu.RenderPassColorAttachment{View: view, LoadOp: gpu.LoadOpLoad, StoreOp: gpu.StoreOpStore}
	}
	r.overlayDepth = gpu.RenderPassDepthStencilAttachment{View: depthView, DepthLoadOp: gpu.LoadOpLoad, DepthStoreOp: gpu.StoreOpStore, DepthClearValue: 1}
	pass := enc.BeginRenderPass(gpu.RenderPassDesc{ColorAttachments: r.overlayColors[:], DepthStencilAttachment: &r.overlayDepth, Label: "bundle.overlay"})
	defer pass.End()
	return r.drawOverlays(pass, b)
}
