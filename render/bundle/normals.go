package bundle

import (
	"fmt"

	"m31labs.dev/gosx/engine"
	"m31labs.dev/gosx/render/gpu"
)

// normalsLayer holds a target with the normal in world space and the roughness of
// the solid meshes, both from 0 to 1, for the screen effects that need them.
type normalsLayer struct {
	normals        litVariant
	normalsTargets [2]gpu.Texture // normals, then depth
	normalsViews   [2]gpu.TextureView
	normalsSize    [2]int
	normalsActive  bool
	normalsColor   [1]gpu.RenderPassColorAttachment
	normalsDepth   gpu.RenderPassDepthStencilAttachment
}

// normalsInput is what an effect binds for the normals. Without a target of them its
// shader reads none, and any texture will do.
func (r *Renderer) normalsInput() gpu.TextureView {
	if r.normalsViews[0] == nil {
		return r.hdrView
	}
	return r.normalsViews[0]
}

// prepareNormals builds the target when an effect of this frame reads it and the
// frame has a solid mesh. Without one the effects take the normals from the depth.
func (r *Renderer) prepareNormals(b engine.RenderBundle, wanted bool, width, height int) error {
	if !wanted {
		if r.normalsTargets[0] != nil {
			r.destroyNormals()
		}
		r.normalsActive = false
		return nil
	}
	r.normalsActive = r.drawsSolidMesh(b)
	if !r.normalsActive {
		return nil
	}
	if r.normalsSize != [2]int{width, height} {
		r.destroyNormalsTargets()
	}
	for i, format := range [...]gpu.TextureFormat{gpu.FormatRGBA16Float, r.depthFormat} {
		if r.normalsTargets[i] != nil {
			continue
		}
		usage := gpu.TextureUsageRenderAttachment
		if i == 0 {
			usage |= gpu.TextureUsageTextureBinding
		}
		texture, err := r.device.CreateTexture(gpu.TextureDesc{Width: width, Height: height, Format: format, Usage: usage, Label: "bundle.normals.target"})
		if err != nil {
			return fmt.Errorf("bundle.normals: %w", err)
		}
		r.normalsTargets[i], r.normalsViews[i] = texture, texture.CreateView()
	}
	r.normalsSize = [2]int{width, height}
	if err := r.ensureLitVariant(&r.normals, "normals", func(d *gpu.RenderPipelineDesc) {
		d.Fragment.EntryPoint = "fs_normals"
		d.Fragment.Targets = []gpu.ColorTargetState{{Format: gpu.FormatRGBA16Float, WriteMask: gpu.ColorWriteAll}}
	}); err != nil {
		return err
	}
	return r.bindLitVariant(&r.normals, "normals", b.Environment)
}

func (r *Renderer) drawsSolidMesh(b engine.RenderBundle) bool {
	for i := range r.meshStates {
		if r.meshStates[i].drawable && !r.meshStates[i].fp.blended() {
			return true
		}
	}
	if IsOrthoCamera2D(b.Camera) {
		return false
	}
	for i := range b.Objects {
		if nativeObjectDrawable(b, b.Objects[i]) {
			if fp := resolveObjectMaterialFingerprint(b, b.Objects[i]); !fp.blended() {
				return true
			}
		}
	}
	return false
}

// recordNormals draws the solid meshes of the main pass again. The colors that
// the shader also works out are dropped by the compiler of the driver.
func (r *Renderer) recordNormals(enc gpu.CommandEncoder, b engine.RenderBundle) error {
	if !r.normalsActive {
		return nil
	}
	// What no mesh covers faces +Z with a middling roughness, as in the browser.
	r.normalsColor[0] = gpu.RenderPassColorAttachment{View: r.normalsViews[0], LoadOp: gpu.LoadOpClear, StoreOp: gpu.StoreOpStore, ClearValue: gpu.Color{R: 0.5, G: 0.5, B: 1, A: 0.5}}
	r.normalsDepth = gpu.RenderPassDepthStencilAttachment{View: r.normalsViews[1], DepthLoadOp: gpu.LoadOpClear, DepthStoreOp: gpu.StoreOpDiscard, DepthClearValue: 1}
	pass := enc.BeginRenderPass(gpu.RenderPassDesc{ColorAttachments: r.normalsColor[:], DepthStencilAttachment: &r.normalsDepth, Label: "bundle.normals"})
	defer pass.End()
	for _, skinned := range [...]bool{false, true} {
		pipeline, scene := r.normals.rigid, r.normals.rigidScene
		if skinned {
			pipeline, scene = r.normals.skinned, r.normals.skinnedScene
		}
		pass.SetPipeline(pipeline)
		pass.SetBindGroup(0, scene)
		for i := range r.meshStates {
			st := &r.meshStates[i]
			if !st.drawable || st.skinned != skinned || st.fp.blended() {
				continue
			}
			material, err := r.variantMaterial(&r.normals, "normals", st.fp, skinned)
			if err != nil {
				return err
			}
			if !skinned {
				r.drawRigidMesh(pass, st, b.InstancedMeshes[i].ID, material)
				continue
			}
			bones, err := r.meshBones(b.InstancedMeshes[i], pipeline, normalsBones)
			if err != nil {
				return err
			}
			if err := r.drawSkinnedMesh(pass, st, b.InstancedMeshes[i], material, bones); err != nil {
				return err
			}
		}
	}
	if len(b.Objects) == 0 || IsOrthoCamera2D(b.Camera) {
		return nil
	}
	pass.SetPipeline(r.normals.rigid)
	pass.SetBindGroup(0, r.normals.rigidScene)
	for i := range b.Objects {
		if !nativeObjectDrawable(b, b.Objects[i]) {
			continue
		}
		fp := resolveObjectMaterialFingerprint(b, b.Objects[i])
		if fp.blended() {
			continue
		}
		material, err := r.variantMaterial(&r.normals, "normals", fp, false)
		if err != nil {
			return err
		}
		if err := r.drawObjectMesh(pass, b, i, fp, material); err != nil {
			return err
		}
	}
	return nil
}

// variantMaterial binds a material for the pipelines of v, which have layouts of
// their own. The group lives as long as the material.
func (r *Renderer) variantMaterial(v *litVariant, name string, fp materialFingerprint, skinned bool) (gpu.BindGroup, error) {
	material, err := r.ensureMaterial(fp)
	if err != nil {
		return nil, err
	}
	key, pipeline := name, v.rigid
	if skinned {
		key, pipeline = name+".skinned", v.skinned
	}
	if group := material.surfaceBindGroups[key]; group != nil {
		return group, nil
	}
	textures, err := r.materialTextures(fp)
	if err != nil {
		return nil, err
	}
	group, err := r.createMaterialBindGroup(pipeline.GetBindGroupLayout(1), material.buf, &textures, "bundle.material."+key+".bindgroup")
	if err != nil {
		return nil, fmt.Errorf("bundle.normals: %w", err)
	}
	material.surfaceBindGroups[key] = group
	return group, nil
}

func (r *Renderer) destroyNormalsTargets() {
	for i, texture := range r.normalsTargets {
		if texture != nil {
			texture.Destroy()
		}
		r.normalsTargets[i], r.normalsViews[i] = nil, nil
	}
}

// destroyNormals keeps the pipelines, because the groups of the materials and the
// bone palettes belong to their layouts.
func (r *Renderer) destroyNormals() {
	r.destroyNormalsTargets()
	r.normals.destroyScenes()
}
