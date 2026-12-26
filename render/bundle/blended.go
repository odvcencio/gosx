package bundle

import (
	"cmp"
	"fmt"
	"slices"

	"m31labs.dev/gosx/engine"
	"m31labs.dev/gosx/render/gpu"
)

// blendedLayer holds what the renderer needs to draw see-through meshes: the
// pipelines, built on first use, and the draw order of the current frame.
type blendedLayer struct {
	blended      litVariant
	depthWriting litVariant // blended, for meshes that turn DepthWrite on
	depthless    litVariant // opaque, for meshes that turn it off
	blendedDraws []blendedDraw
}

// blendedDraw names one see-through mesh, or one object when object is true.
type blendedDraw struct {
	depth  float64
	index  int
	object bool
	writes bool // depth
	id     string
	fp     materialFingerprint
}

// premultipliedBlendState blends the output of finish in litWGSL. An alpha of
// zero adds the color, so one pipeline serves alpha and additive materials.
func premultipliedBlendState() *gpu.BlendState {
	over := gpu.BlendComponent{SrcFactor: gpu.BlendOne, DstFactor: gpu.BlendOneMinusSrcAlpha, Operation: gpu.BlendOpAdd}
	return &gpu.BlendState{Color: over, Alpha: over}
}

func (r *Renderer) ensureBlendedPipelines() error {
	return r.ensureLitVariant(&r.blended, "blended", func(d *gpu.RenderPipelineDesc) {
		d.Fragment.Targets[0].Blend = premultipliedBlendState()
		d.DepthStencil.DepthWriteEnabled = false
		d.DepthStencil.DepthCompare = gpu.CompareLessEqual
	})
}

// litVariant is a second pair of pipelines from the lit shaders, for a pass that
// draws the same meshes in another way.
type litVariant struct {
	rigid, skinned           gpu.RenderPipeline
	rigidScene, skinnedScene gpu.BindGroup
	// mirrors is the scene bind group of the opaque pipelines that the two above
	// copy. A new environment map or a larger light buffer replaces it.
	mirrors gpu.BindGroup
	scene   gpu.Buffer // the scene uniform, unless it is that of the opaque pipelines
}

// litVariantRecipes describes the pipelines of a variant. edit changes the
// description of an opaque one.
func (r *Renderer) litVariantRecipes(name string, edit func(*gpu.RenderPipelineDesc)) [2]litRecipe {
	recipes := [...]litRecipe{{desc: r.litPipelineDesc()}, {desc: r.skinnedLitPipelineDesc(), skinned: true}}
	recipes[0].desc.Label, recipes[1].desc.Label = "bundle.lit."+name, "bundle.lit.skinned."+name
	for i := range recipes {
		edit(&recipes[i].desc)
	}
	return recipes
}

// ensureLitVariant builds the pipelines that v lacks.
func (r *Renderer) ensureLitVariant(v *litVariant, name string, edit func(*gpu.RenderPipelineDesc)) error {
	if v.rigid != nil && v.skinned != nil {
		return nil
	}
	recipes := r.litVariantRecipes(name, edit)
	for i, into := range [...]*gpu.RenderPipeline{&v.rigid, &v.skinned} {
		if *into != nil {
			continue
		}
		pipeline, err := r.newLitPipeline(recipes[i])
		if err != nil {
			return fmt.Errorf("bundle.ensureLitVariant: %w", err)
		}
		*into = pipeline
	}
	return nil
}

// bindLitVariant mirrors the scene bind groups of the opaque pipelines.
func (r *Renderer) bindLitVariant(v *litVariant, name string, env engine.RenderEnvironment) error {
	if v.mirrors == r.litBindGrp && v.rigidScene != nil {
		return nil
	}
	textures, err := r.environment(env)
	if err != nil {
		return err
	}
	scene := v.scene
	if scene == nil {
		scene = r.sceneUniformBuf
	}
	rigid, err := r.createLitSceneBindGroup(v.rigid.GetBindGroupLayout(0), scene, textures, "bundle.lit."+name+".bindgroup")
	if err != nil {
		return fmt.Errorf("bundle.bindLitVariant: %w", err)
	}
	skinned, err := r.createLitSceneBindGroup(v.skinned.GetBindGroupLayout(0), scene, textures, "bundle.lit.skinned."+name+".bindgroup")
	if err != nil {
		rigid.Destroy()
		return fmt.Errorf("bundle.bindLitVariant: %w", err)
	}
	v.destroyScenes()
	v.rigidScene, v.skinnedScene, v.mirrors = rigid, skinned, r.litBindGrp
	return nil
}

func (v *litVariant) destroyScenes() {
	for _, group := range [...]*gpu.BindGroup{&v.rigidScene, &v.skinnedScene} {
		if *group != nil {
			(*group).Destroy()
			*group = nil
		}
	}
}

func (v *litVariant) destroy() {
	v.destroyScenes()
	for _, pipeline := range [...]gpu.RenderPipeline{v.rigid, v.skinned} {
		if pipeline != nil {
			pipeline.Destroy()
		}
	}
	*v = litVariant{}
}

// drawBlendedMeshes draws the see-through instanced meshes and objects of one
// pass, the farthest first, and by ID at the same depth. Instances of one mesh keep
// their authored order.
func (r *Renderer) drawBlendedMeshes(pass gpu.RenderPassEncoder, b *engine.RenderBundle, viewProj mat4, additive bool) error {
	if r.collectBlended(b, viewProj, additive) == 0 {
		return nil
	}
	if err := r.ensureBlendedPipelines(); err != nil {
		return err
	}
	if err := r.bindLitVariant(&r.blended, "blended", b.Environment); err != nil {
		return err
	}
	for rest := r.blendedDraws; len(rest) > 0; {
		count := 1
		for count < len(rest) && rest[count].writes == rest[0].writes {
			count++
		}
		v := &r.blended
		if rest[0].writes {
			v = &r.depthWriting
			if err := r.ensureDepthVariant(v, "blended.depth", b, premultipliedBlendState()); err != nil {
				return err
			}
		}
		if err := r.drawBlended(pass, b, rest[:count], v); err != nil {
			return err
		}
		rest = rest[count:]
	}
	return nil
}

// ensureDepthVariant builds the pipelines for one side of DepthWrite: a mesh with a
// blend state writes depth, an opaque one does not.
func (r *Renderer) ensureDepthVariant(v *litVariant, name string, b *engine.RenderBundle, blend *gpu.BlendState) error {
	if err := r.ensureLitVariant(v, name, func(d *gpu.RenderPipelineDesc) {
		d.Fragment.Targets[0].Blend = blend
		d.DepthStencil.DepthWriteEnabled = blend != nil
		d.DepthStencil.DepthCompare = gpu.CompareLessEqual
	}); err != nil {
		return err
	}
	return r.bindLitVariant(v, name, b.Environment)
}

// drawDepthless draws the opaque meshes that turn DepthWrite off. As in the browser
// they come after the other opaque ones, in their authored order.
func (r *Renderer) drawDepthless(pass gpu.RenderPassEncoder, b *engine.RenderBundle) error {
	draws := r.blendedDraws[:0]
	for i := range r.meshStates {
		if st := &r.meshStates[i]; st.solid() && turnedOff(st.depthWrite) {
			draws = append(draws, blendedDraw{index: i, id: b.InstancedMeshes[i].ID, fp: st.fp})
		}
	}
	if !IsOrthoCamera2D(b.Camera) {
		for i := range b.Objects {
			if !turnedOff(b.Objects[i].DepthWrite) || !nativeObjectDrawable(b, b.Objects[i]) {
				continue
			}
			if fp := resolveObjectMaterialFingerprint(b, b.Objects[i]); !fp.blended() {
				draws = append(draws, blendedDraw{index: i, object: true, id: b.Objects[i].ID, fp: fp})
			}
		}
	}
	r.blendedDraws = draws
	if len(draws) == 0 {
		return nil
	}
	if err := r.ensureDepthVariant(&r.depthless, "depthless", b, nil); err != nil {
		return err
	}
	return r.drawBlended(pass, b, draws, &r.depthless)
}

// blendedWrites reports whether a see-through mesh writes depth. Clear glass does by
// default, so its near side hides its far side.
func blendedWrites(fp *materialFingerprint, option *bool) bool {
	return turnedOn(option) || option == nil && fp.look&lookGlass != 0 && dequantize(fp.opacity) >= 1
}

func turnedOff(option *bool) bool { return option != nil && !*option }

func turnedOn(option *bool) bool { return option != nil && *option }

// collectBlended lists the see-through meshes of one kind in r.blendedDraws, the
// farthest first, and returns their number.
func (r *Renderer) collectBlended(b *engine.RenderBundle, viewProj mat4, additive bool) int {
	draws := r.blendedDraws[:0]
	wanted := func(fp *materialFingerprint) bool {
		return fp.blended() && (fp.look&lookAdditive != 0) == additive
	}
	for i := range r.meshStates {
		if st := &r.meshStates[i]; st.drawable && st.overlay == overlayNone && wanted(&st.fp) {
			draws = append(draws, blendedDraw{
				depth: transformsDepth(viewProj, b.InstancedMeshes[i].Transforms, st.center), index: i, writes: blendedWrites(&st.fp, st.depthWrite), id: b.InstancedMeshes[i].ID, fp: st.fp,
			})
		}
	}
	if !IsOrthoCamera2D(b.Camera) {
		for i := range b.Objects {
			if !nativeObjectDrawable(b, b.Objects[i]) {
				continue
			}
			if fp := resolveObjectMaterialFingerprint(b, b.Objects[i]); wanted(&fp) {
				bounds := b.Objects[i].Bounds
				draws = append(draws, blendedDraw{
					depth: pointDepth(viewProj, (bounds.MinX+bounds.MaxX)/2, (bounds.MinY+bounds.MaxY)/2, (bounds.MinZ+bounds.MaxZ)/2),
					index: i, object: true, writes: blendedWrites(&fp, b.Objects[i].DepthWrite), id: b.Objects[i].ID, fp: fp,
				})
			}
		}
	}
	r.blendedDraws = draws
	slices.SortStableFunc(draws, func(x, y blendedDraw) int {
		return cmp.Or(cmp.Compare(y.depth, x.depth), cmp.Compare(x.id, y.id))
	})
	return len(draws)
}

// drawBlended draws meshes with the pipelines of v. The material holds bind groups
// for those of r.blended.
func (r *Renderer) drawBlended(pass gpu.RenderPassEncoder, b *engine.RenderBundle, draws []blendedDraw, v *litVariant) error {
	name, use := "", blendedBones
	switch v {
	case &r.weighted:
		name, use = "weighted", weightedBones
	case &r.overlays[overlayAlways-1]:
		name, use = overlayVariantName(overlayAlways), overlayAlwaysBones
	case &r.overlays[overlayBias-1]:
		name, use = overlayVariantName(overlayBias), overlayBiasBones
	case &r.depthless:
		name, use = "depthless", depthlessBones
	case &r.depthWriting:
		name, use = "blended.depth", depthWritingBones
	}
	var current gpu.RenderPipeline
	for i := range draws {
		draw := &draws[i]
		skinned := !draw.object && r.meshStates[draw.index].skinned
		pipeline, scene := v.rigid, v.rigidScene
		if skinned {
			pipeline, scene = v.skinned, v.skinnedScene
		}
		if pipeline != current {
			pass.SetPipeline(pipeline)
			pass.SetBindGroup(0, scene)
			current = pipeline
		}
		var material gpu.BindGroup
		var err error
		if name != "" {
			if material, err = r.variantMaterial(v, name, draw.fp, skinned); err != nil {
				return err
			}
		} else if !draw.object {
			material = r.meshStates[draw.index].mat.bindGroup
			if skinned {
				material = r.meshStates[draw.index].mat.skinnedBindGroup
			}
		}
		switch {
		case draw.object:
			err = r.drawObjectMesh(pass, b, draw.index, draw.fp, material)
		case skinned:
			st, mesh := &r.meshStates[draw.index], b.InstancedMeshes[draw.index]
			var bones gpu.BindGroup
			if bones, err = r.meshBones(mesh, v.skinned, use); err == nil {
				err = r.drawSkinnedMesh(pass, st, mesh, material, bones, false)
			}
		default:
			st := &r.meshStates[draw.index]
			r.drawRigidMesh(pass, st, b.InstancedMeshes[draw.index].ID, material, false)
		}
		if err != nil {
			return err
		}
	}
	return nil
}

// transformsDepth is the depth of the middle of a batch.
func transformsDepth(viewProj mat4, transforms []float64, center [3]float64) float64 {
	var x, y, z float64
	count := len(transforms) / 16
	for i := range count {
		m := transforms[i*16 : i*16+16]
		x += float64(m[0]*center[0]) + float64(m[4]*center[1]) + float64(m[8]*center[2]) + m[12]
		y += float64(m[1]*center[0]) + float64(m[5]*center[1]) + float64(m[9]*center[2]) + m[13]
		z += float64(m[2]*center[0]) + float64(m[6]*center[1]) + float64(m[10]*center[2]) + m[14]
	}
	n := float64(max(1, count))
	return pointDepth(viewProj, x/n, y/n, z/n)
}

// pointDepth is the clip-space z of a point, which grows with the distance from
// the camera plane for both kinds of camera.
func pointDepth(m mat4, x, y, z float64) float64 {
	return float64(float64(m[2])*x) + float64(float64(m[6])*y) + float64(float64(m[10])*z) + float64(m[14])
}

// drawInstances draws the copies that the main camera sees. everyCopy is for another camera,
// which also sees copies that the cull pass left out. Copies from an outside compute pass
// are drawn as they come.
func drawInstances(pass gpu.RenderPassEncoder, st *meshFrameState, instances, args gpu.Buffer, everyCopy bool) {
	if everyCopy && st.cull != nil && instances == st.cull.outputBuf {
		pass.SetVertexBuffer(4, st.cull.inputBuf)
		pass.Draw(st.vertexCount, st.instanceCount, 0, 0)
		return
	}
	pass.SetVertexBuffer(4, instances)
	pass.DrawIndirect(args, 0)
}

// drawRigidMesh draws one instanced mesh with the pipeline that the pass holds.
func (r *Renderer) drawRigidMesh(pass gpu.RenderPassEncoder, st *meshFrameState, id string, material gpu.BindGroup, everyCopy bool) {
	inst, args, ok := r.instanceDrawSource(st)
	if !ok {
		// Unreachable: prepareMeshStates gives every drawable slot cull
		// resources. Skip rather than bind a nil buffer, which would fault the
		// device.
		return
	}
	posBuf, normBuf := r.instancedVertexDrawSource(st, id)
	pass.SetBindGroup(1, material)
	pass.SetVertexBuffer(0, posBuf)
	pass.SetVertexBuffer(1, st.prim.colors)
	pass.SetVertexBuffer(2, normBuf)
	pass.SetVertexBuffer(3, st.prim.uvs)
	drawInstances(pass, st, inst, args, everyCopy)
}

// drawSkinnedMesh draws one skinned mesh with the pipeline that the pass holds.
func (r *Renderer) drawSkinnedMesh(pass gpu.RenderPassEncoder, st *meshFrameState, im engine.RenderInstancedMesh, material, bones gpu.BindGroup, everyCopy bool) error {
	inst, args, ok := r.instanceDrawSource(st)
	if !ok {
		return nil
	}
	skin, err := r.ensureSkinBuffers(st.key, st.vertexCount, im)
	if err != nil {
		return err
	}
	posBuf, normBuf := r.instancedVertexDrawSource(st, im.ID)
	pass.SetBindGroup(1, material)
	pass.SetBindGroup(2, bones)
	pass.SetVertexBuffer(0, posBuf)
	pass.SetVertexBuffer(1, st.prim.colors)
	pass.SetVertexBuffer(2, normBuf)
	pass.SetVertexBuffer(3, st.prim.uvs)
	pass.SetVertexBuffer(5, skin.joints)
	pass.SetVertexBuffer(6, skin.weights)
	pass.SetVertexBuffer(7, skin.bindPose)
	drawInstances(pass, st, inst, args, everyCopy)
	return nil
}

// meshBones is the bone palette of a mesh, bound for pipeline. Each pair of
// skinned pipelines has a layout of its own.
func (r *Renderer) meshBones(im engine.RenderInstancedMesh, pipeline gpu.RenderPipeline, use int) (gpu.BindGroup, error) {
	palette := r.bonePaletteForMesh(im)
	if palette == nil || palette.Buffer == nil {
		return nil, fmt.Errorf("bundle.Frame: skinned mesh %q has no bone palette", im.ID)
	}
	if palette.pipelines[use] != pipeline {
		group, err := r.createPaletteBindGroup(pipeline.GetBindGroupLayout(2), palette.Buffer, palette.Capacity)
		if err != nil {
			return nil, fmt.Errorf("bundle.Frame: bone palette of %q: %w", im.ID, err)
		}
		if old := palette.groups[use]; old != nil {
			old.Destroy()
		}
		palette.groups[use], palette.pipelines[use] = group, pipeline
	}
	return palette.groups[use], nil
}
