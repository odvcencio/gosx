package bundle

import (
	"fmt"
	"m31labs.dev/gosx/render/gpu"
	"math"
)

func (r *Renderer) ensureShadowMaskLayout() error {
	if r.shadowMaskPipeline != nil {
		return nil
	}
	pipeline, err := r.newCasterPipeline(true)
	if err != nil {
		return err
	}
	layout := pipeline.GetBindGroupLayout(0)
	var groups [shadowLayerCount]gpu.BindGroup
	for i, buf := range r.shadowUniformBufs {
		group, err := r.device.CreateBindGroup(gpu.BindGroupDesc{
			Layout: layout, Entries: []gpu.BindGroupEntry{{Binding: 0, Buffer: buf, Size: 64}},
			Label: fmt.Sprintf("bundle.shadow.mask.cascade%d", i),
		})
		if err != nil {
			for _, g := range groups[:i] {
				g.Destroy()
			}
			pipeline.Destroy()
			return fmt.Errorf("bundle.shadow.mask.cascade%d: %w", i, err)
		}
		groups[i] = group
	}
	r.shadowMaskPipeline = pipeline
	r.shadowMaskLayout = pipeline.GetBindGroupLayout(1)
	r.shadowMaskGroups = groups
	return nil
}

func (r *Renderer) newShadowMask(buf gpu.Buffer, base gpu.TextureView) (gpu.BindGroup, error) {
	if err := r.ensureShadowMaskLayout(); err != nil {
		return nil, err
	}
	return r.device.CreateBindGroup(gpu.BindGroupDesc{
		Layout: r.shadowMaskLayout, Label: "bundle.shadow.mask.material",
		Entries: []gpu.BindGroupEntry{
			{Binding: 0, Buffer: buf, Size: materialUniformSize},
			{Binding: 1, TextureView: base},
			{Binding: 2, Sampler: r.materialSampler},
		},
	})
}

// Both pipelines use automatic layouts. Switching between them also
// changes the compatible group for the same cascade uniform buffer.
func (r *Renderer) bindShadowMask(pass gpu.RenderPassEncoder, layer int, previous *bool, mask gpu.BindGroup, uvs gpu.Buffer) {
	masked := mask != nil
	if *previous != masked {
		if masked {
			pass.SetPipeline(r.shadowMaskPipeline)
			pass.SetBindGroup(0, r.shadowMaskGroups[layer])
		} else {
			pass.SetPipeline(r.shadowPipeline)
			pass.SetBindGroup(0, r.shadowBindGrps[layer])
		}
		*previous = masked
	}
	if masked {
		pass.SetBindGroup(1, mask)
		pass.SetVertexBuffer(2, uvs)
	}
}

func staticMaskKey(key uint64, fp materialFingerprint) uint64 {
	const prime = 1099511628211
	if fp.look&lookDoubleSided != 0 {
		key = (key ^ uint64(lookDoubleSided)) * prime
	}
	if fp.alphaCutoff <= 0 {
		return key
	}
	key = (key ^ uint64(math.Float32bits(fp.alphaCutoff))) * prime
	key = (key ^ uint64(fp.opacity)) * prime
	for i := 0; i < len(fp.textureURL); i++ {
		key = (key ^ uint64(fp.textureURL[i])) * prime
	}
	return key
}
