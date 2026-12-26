package bundle

import (
	"fmt"

	"m31labs.dev/gosx/engine"
	"m31labs.dev/gosx/render/gpu"
)

// litTarget holds what the solid meshes write with another entry point of the lit
// shader, for the screen effects that need it.
type litTarget struct {
	litVariant
	targets    [2]gpu.Texture // what the entry point writes, then depth
	views      [2]gpu.TextureView
	size       [2]int
	active     bool
	color      [1]gpu.RenderPassColorAttachment
	depth      gpu.RenderPassDepthStencilAttachment
	name       string
	entryPoint string
	bones      int // the place in BonePalette.variants
	format     gpu.TextureFormat
	clear      gpu.Color
	mirror     bool // it shows the scene upside down, without terrain
}

// normalsTarget holds the normal in world space and the roughness, both from 0 to 1.
// What no mesh covers faces +Z with a middling roughness, as in the browser.
func normalsTarget() litTarget {
	return litTarget{name: "normals", entryPoint: "fs_normals", bones: normalsBones, format: gpu.FormatRGBA16Float,
		clear: gpu.Color{R: 0.5, G: 0.5, B: 1, A: 0.5}}
}

// normalsInput is what an effect binds for the normals. Without a target of them its
// shader reads none, and any texture will do.
func (r *Renderer) normalsInput() gpu.TextureView {
	if r.normals.views[0] == nil {
		return r.hdrView
	}
	return r.normals.views[0]
}

// prepareLitTarget builds the target when an effect of this frame reads it and the
// frame has a solid mesh.
func (r *Renderer) prepareLitTarget(t *litTarget, b *engine.RenderBundle, wanted bool, width, height int) error {
	if !wanted {
		if t.targets[0] != nil {
			t.release()
		}
		t.active = false
		return nil
	}
	t.active = r.terrain.source != nil || r.drawsSolidMesh(b)
	if !t.active {
		return nil
	}
	if t.size != [2]int{width, height} {
		t.destroyTextures()
	}
	for i, format := range [...]gpu.TextureFormat{t.format, r.depthFormat} {
		if t.targets[i] != nil {
			continue
		}
		usage := gpu.TextureUsageRenderAttachment
		if i == 0 {
			usage |= gpu.TextureUsageTextureBinding
		}
		texture, err := r.device.CreateTexture(gpu.TextureDesc{Width: width, Height: height, Format: format, Usage: usage, Label: "bundle." + t.name + ".target"})
		if err != nil {
			return fmt.Errorf("bundle.%s: %w", t.name, err)
		}
		t.targets[i], t.views[i] = texture, texture.CreateView()
	}
	t.size = [2]int{width, height}
	if err := r.ensureLitVariant(&t.litVariant, t.name, t.edit); err != nil {
		return err
	}
	return r.bindLitVariant(&t.litVariant, t.name, b.Environment)
}

// edit turns the description of an opaque pipeline into one for this target.
func (t *litTarget) edit(d *gpu.RenderPipelineDesc) {
	d.Fragment.EntryPoint = t.entryPoint
	d.Fragment.Targets = []gpu.ColorTargetState{{Format: t.format, WriteMask: gpu.ColorWriteAll}}
	if t.mirror {
		d.Primitive.FrontFace = gpu.FrontFaceCW
	}
}

func (r *Renderer) drawsSolidMesh(b *engine.RenderBundle) bool {
	for i := range r.meshStates {
		if r.meshStates[i].solid() {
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

// recordLitTarget draws the solid meshes of the main pass again. The colors that
// the shader also works out are dropped by the compiler of the driver.
func (r *Renderer) recordLitTarget(enc gpu.CommandEncoder, t *litTarget, b *engine.RenderBundle) error {
	if !t.active {
		return nil
	}
	t.color[0] = gpu.RenderPassColorAttachment{View: t.views[0], LoadOp: gpu.LoadOpClear, StoreOp: gpu.StoreOpStore, ClearValue: t.clear}
	t.depth = gpu.RenderPassDepthStencilAttachment{View: t.views[1], DepthLoadOp: gpu.LoadOpClear, DepthStoreOp: gpu.StoreOpDiscard, DepthClearValue: 1}
	pass := enc.BeginRenderPass(gpu.RenderPassDesc{ColorAttachments: t.color[:], DepthStencilAttachment: &t.depth, Label: "bundle." + t.name})
	defer pass.End()
	for _, skinned := range [...]bool{false, true} {
		pipeline, scene := t.rigid, t.rigidScene
		if skinned {
			pipeline, scene = t.skinned, t.skinnedScene
		}
		pass.SetPipeline(pipeline)
		pass.SetBindGroup(0, scene)
		for i := range r.meshStates {
			st := &r.meshStates[i]
			if !st.solid() || st.skinned != skinned || t.mirror && !b.InstancedMeshes[i].PlanarReflection {
				continue
			}
			material, err := r.variantMaterial(&t.litVariant, t.name, st.fp, skinned)
			if err != nil {
				return err
			}
			if !skinned {
				r.drawRigidMesh(pass, st, b.InstancedMeshes[i].ID, material, t.mirror)
				continue
			}
			bones, err := r.meshBones(b.InstancedMeshes[i], pipeline, t.bones)
			if err != nil {
				return err
			}
			if err := r.drawSkinnedMesh(pass, st, b.InstancedMeshes[i], material, bones, t.mirror); err != nil {
				return err
			}
		}
	}
	switch t {
	case &r.normals:
		r.drawTerrain(pass, &r.terrain.normalsPass)
	case &r.strengths:
		r.drawTerrain(pass, &r.terrain.strengthsPass)
	}
	if len(b.Objects) == 0 || IsOrthoCamera2D(b.Camera) {
		return nil
	}
	pass.SetPipeline(t.rigid)
	pass.SetBindGroup(0, t.rigidScene)
	for i := range b.Objects {
		if !nativeObjectDrawable(b, b.Objects[i]) {
			continue
		}
		fp := resolveObjectMaterialFingerprint(b, b.Objects[i])
		if fp.blended() {
			continue
		}
		material, err := r.variantMaterial(&t.litVariant, t.name, fp, false)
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
		return nil, fmt.Errorf("bundle.%s: %w", name, err)
	}
	material.surfaceBindGroups[key] = group
	return group, nil
}

func (t *litTarget) destroyTextures() {
	for i, texture := range t.targets {
		if texture != nil {
			texture.Destroy()
		}
		t.targets[i], t.views[i] = nil, nil
	}
}

// release keeps the pipelines, because the groups of the materials and the bone
// palettes belong to their layouts.
func (t *litTarget) release() {
	t.destroyTextures()
	t.destroyScenes()
}
