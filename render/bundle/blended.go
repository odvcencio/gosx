package bundle

import (
	"cmp"
	"fmt"
	"slices"

	"m31labs.dev/gosx/engine"
	"m31labs.dev/gosx/render/gpu"
)

// blendedLayer holds what the renderer needs to draw see-through meshes: two
// pipelines that test depth without writing it, built on first use, and the draw
// order of the current frame.
type blendedLayer struct {
	blendedLit, blendedSkinnedLit               gpu.RenderPipeline
	blendedLitBindGrp, blendedSkinnedLitBindGrp gpu.BindGroup
	// blendedFor is the opaque scene bind group that the two above mirror. A new
	// environment map or a larger light buffer replaces it.
	blendedFor   gpu.BindGroup
	blendedDraws []blendedDraw
}

// blendedDraw names one see-through mesh, or one object when object is true.
type blendedDraw struct {
	depth  float64
	index  int
	object bool
	fp     materialFingerprint
}

// premultipliedBlendState blends the output of finish in litWGSL. An alpha of
// zero adds the color, so one pipeline serves alpha and additive materials.
func premultipliedBlendState() *gpu.BlendState {
	over := gpu.BlendComponent{SrcFactor: gpu.BlendOne, DstFactor: gpu.BlendOneMinusSrcAlpha, Operation: gpu.BlendOpAdd}
	return &gpu.BlendState{Color: over, Alpha: over}
}

func (r *Renderer) ensureBlendedPipelines() error {
	if r.blendedLit != nil && r.blendedSkinnedLit != nil {
		return nil
	}
	build := func(label, source string, desc func(gpu.ShaderModule) gpu.RenderPipelineDesc) (gpu.RenderPipeline, error) {
		shader, err := r.device.CreateShaderModule(gpu.ShaderDesc{SourceWGSL: source, Label: label})
		if err != nil {
			return nil, fmt.Errorf("bundle.ensureBlendedPipelines: %w", err)
		}
		d := desc(shader)
		d.Label = label
		d.Fragment.Targets[0].Blend = premultipliedBlendState()
		d.DepthStencil.DepthWriteEnabled = false
		d.DepthStencil.DepthCompare = gpu.CompareLessEqual
		pipeline, err := r.device.CreateRenderPipeline(d)
		if err != nil {
			return nil, fmt.Errorf("bundle.ensureBlendedPipelines: %w", err)
		}
		return pipeline, nil
	}
	var err error
	if r.blendedLit == nil {
		if r.blendedLit, err = build("bundle.lit.blended", litWGSL, r.litPipelineDesc); err != nil {
			return err
		}
	}
	if r.blendedSkinnedLit == nil {
		if r.blendedSkinnedLit, err = build("bundle.lit.skinned.blended", skinnedLitWGSL(), r.skinnedLitPipelineDesc); err != nil {
			return err
		}
	}
	return nil
}

// ensureBlendedSceneBindGroups mirrors the scene bind groups of the opaque
// pipelines.
func (r *Renderer) ensureBlendedSceneBindGroups(env engine.RenderEnvironment) error {
	if r.blendedFor == r.litBindGrp && r.blendedLitBindGrp != nil {
		return nil
	}
	textures, err := r.environmentTexture(env.EnvMap)
	if err != nil {
		return err
	}
	lit, err := r.createLitSceneBindGroup(r.blendedLit.GetBindGroupLayout(0), textures, "bundle.lit.blended.bindgroup")
	if err != nil {
		return fmt.Errorf("bundle.ensureBlendedSceneBindGroups: %w", err)
	}
	skinned, err := r.createLitSceneBindGroup(r.blendedSkinnedLit.GetBindGroupLayout(0), textures, "bundle.lit.skinned.blended.bindgroup")
	if err != nil {
		lit.Destroy()
		return fmt.Errorf("bundle.ensureBlendedSceneBindGroups: %w", err)
	}
	r.destroyBlendedSceneBindGroups()
	r.blendedLitBindGrp, r.blendedSkinnedLitBindGrp, r.blendedFor = lit, skinned, r.litBindGrp
	return nil
}

func (r *Renderer) destroyBlendedSceneBindGroups() {
	if r.blendedLitBindGrp != nil {
		r.blendedLitBindGrp.Destroy()
		r.blendedLitBindGrp = nil
	}
	if r.blendedSkinnedLitBindGrp != nil {
		r.blendedSkinnedLitBindGrp.Destroy()
		r.blendedSkinnedLitBindGrp = nil
	}
}

func (r *Renderer) destroyBlendedLayer() {
	r.destroyBlendedSceneBindGroups()
	if r.blendedLit != nil {
		r.blendedLit.Destroy()
	}
	if r.blendedSkinnedLit != nil {
		r.blendedSkinnedLit.Destroy()
	}
	r.blendedLayer = blendedLayer{}
}

// drawBlendedMeshes draws the see-through instanced meshes and objects of one
// pass, the farthest first. Instances of one mesh keep their authored order.
func (r *Renderer) drawBlendedMeshes(pass gpu.RenderPassEncoder, b engine.RenderBundle, viewProj mat4, additive bool) error {
	draws := r.blendedDraws[:0]
	wanted := func(fp *materialFingerprint) bool {
		return fp.blended() && (fp.look&lookAdditive != 0) == additive
	}
	for i := range r.meshStates {
		if st := &r.meshStates[i]; st.drawable && wanted(&st.fp) {
			draws = append(draws, blendedDraw{
				depth: transformsDepth(viewProj, b.InstancedMeshes[i].Transforms, st.center), index: i, fp: st.fp,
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
					index: i, object: true, fp: fp,
				})
			}
		}
	}
	r.blendedDraws = draws
	if len(draws) == 0 {
		return nil
	}
	slices.SortStableFunc(draws, func(x, y blendedDraw) int { return cmp.Compare(y.depth, x.depth) })
	if err := r.ensureBlendedPipelines(); err != nil {
		return err
	}
	if err := r.ensureBlendedSceneBindGroups(b.Environment); err != nil {
		return err
	}
	var current gpu.RenderPipeline
	for i := range draws {
		draw := &draws[i]
		skinned := !draw.object && r.meshStates[draw.index].skinned
		pipeline, scene := r.blendedLit, r.blendedLitBindGrp
		if skinned {
			pipeline, scene = r.blendedSkinnedLit, r.blendedSkinnedLitBindGrp
		}
		if pipeline != current {
			pass.SetPipeline(pipeline)
			pass.SetBindGroup(0, scene)
			current = pipeline
		}
		var err error
		switch {
		case draw.object:
			err = r.drawObjectMesh(pass, b, draw.index, draw.fp)
		case skinned:
			err = r.drawSkinnedMesh(pass, &r.meshStates[draw.index], b.InstancedMeshes[draw.index])
		default:
			r.drawRigidMesh(pass, &r.meshStates[draw.index], b.InstancedMeshes[draw.index].ID)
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

// drawRigidMesh draws one instanced mesh with the pipeline that the pass holds.
func (r *Renderer) drawRigidMesh(pass gpu.RenderPassEncoder, st *meshFrameState, id string) {
	inst, args, ok := r.instanceDrawSource(st)
	if !ok {
		// Unreachable: prepareMeshStates gives every drawable slot cull
		// resources. Skip rather than bind a nil buffer, which would fault the
		// device.
		return
	}
	posBuf, normBuf := r.instancedVertexDrawSource(st, id)
	pass.SetBindGroup(1, st.mat.bindGroup)
	pass.SetVertexBuffer(0, posBuf)
	pass.SetVertexBuffer(1, st.prim.colors)
	pass.SetVertexBuffer(2, normBuf)
	pass.SetVertexBuffer(3, st.prim.uvs)
	pass.SetVertexBuffer(4, inst)
	pass.DrawIndirect(args, 0)
}

// drawSkinnedMesh draws one skinned mesh with the pipeline that the pass holds.
func (r *Renderer) drawSkinnedMesh(pass gpu.RenderPassEncoder, st *meshFrameState, im engine.RenderInstancedMesh) error {
	inst, args, ok := r.instanceDrawSource(st)
	if !ok {
		return nil
	}
	skin, err := r.ensureSkinBuffers(st.key, st.vertexCount, im)
	if err != nil {
		return err
	}
	palette := r.bonePaletteForMesh(im)
	if palette == nil || palette.bindGroup == nil {
		return fmt.Errorf("bundle.Frame: skinned mesh %q has no bone palette", im.ID)
	}
	bones := palette.bindGroup
	if st.fp.blended() {
		if palette.blendedBindGroup == nil {
			palette.blendedBindGroup, err = r.createPaletteBindGroup(r.blendedSkinnedLit.GetBindGroupLayout(2), palette.Buffer, palette.Capacity)
			if err != nil {
				return fmt.Errorf("bundle.Frame: bone palette of %q: %w", im.ID, err)
			}
		}
		bones = palette.blendedBindGroup
	}
	posBuf, normBuf := r.instancedVertexDrawSource(st, im.ID)
	pass.SetBindGroup(1, st.mat.skinnedBindGroup)
	pass.SetBindGroup(2, bones)
	pass.SetVertexBuffer(0, posBuf)
	pass.SetVertexBuffer(1, st.prim.colors)
	pass.SetVertexBuffer(2, normBuf)
	pass.SetVertexBuffer(3, st.prim.uvs)
	pass.SetVertexBuffer(5, skin.joints)
	pass.SetVertexBuffer(6, skin.weights)
	pass.SetVertexBuffer(7, skin.bindPose)
	pass.SetVertexBuffer(4, inst)
	pass.DrawIndirect(args, 0)
	return nil
}
