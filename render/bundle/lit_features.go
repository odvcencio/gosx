package bundle

import (
	"fmt"
	"slices"
	"strings"

	"m31labs.dev/gosx/engine"
	"m31labs.dev/gosx/render/gpu"
)

// litFeatures are the parts of the lit shader that many scenes do without. Leaving
// them out matters most on Direct3D 12, whose compiler needs ten times as long for
// all of them as for a plain scene.
type litFeatures uint32

const (
	litShadow litFeatures = 1 << iota
	litLocalShadows
	litRectLights
	litImageLight
	litProbes
	litRelief
	litLayerMaps
	litCoat
	litSheen
	litFilm
	litStretch
	litGlass
	litClusters
	litLight // the color, which the passes for normals and strengths leave out
)

// litFeatureNames are the constants of the shader, in the order of the bits.
var litFeatureNames = [...]string{
	"USES_SHADOW", "USES_LOCAL_SHADOWS", "USES_RECT_LIGHTS", "USES_IMAGE_LIGHT", "USES_PROBES", "USES_RELIEF",
	"USES_LAYER_MAPS", "USES_COAT", "USES_SHEEN", "USES_FILM", "USES_STRETCH", "USES_GLASS", "USES_CLUSTERS", "USES_LIGHT",
}

// litSource turns off the features that a lit shader does not need.
func litSource(source string, features litFeatures) string {
	for i, name := range litFeatureNames {
		if features&(1<<i) == 0 {
			source = strings.Replace(source, "const "+name+" : bool = true;", "const "+name+" : bool = false;", 1)
		}
	}
	return source
}

// materialFeatures lists what the uniform of a material turns on in the shader.
func materialFeatures(fp *materialFingerprint) (features litFeatures) {
	for _, use := range [...]struct {
		on      bool
		feature litFeatures
	}{
		{fp.parallaxScale != 0, litRelief},
		{fp.layerMaps != "", litLayerMaps},
		{fp.clearcoat != 0, litCoat},
		{fp.sheenLayer != [4]float32{}, litSheen},
		{fp.iridescence != 0, litFilm},
		{fp.anisotropy != 0, litStretch},
		{fp.transmission != 0, litGlass},
	} {
		if use.on {
			features |= use.feature
		}
	}
	return features
}

// sceneFeatures lists what a frame needs. shadowLight is the light of the cascades,
// or -1. A material that no mesh uses counts too, because one soon may.
func (r *Renderer) sceneFeatures(b *engine.RenderBundle, shadowLight int) litFeatures {
	features := litLight
	if shadowLight >= 0 {
		features |= litShadow
	}
	for i := range b.Lights {
		if lightKindCode(b.Lights[i].Kind) == lightKindRectArea {
			features |= litRectLights
		}
		if localShadowMapCount(b.Lights, i, shadowLight) > 0 {
			features |= litLocalShadows
		}
	}
	world := worldOf(b.Environment.World)
	if b.Environment.EnvMap+world.IBL.Radiance+world.IBL.Irradiance+world.IBL.BRDFLUT != "" {
		features |= litImageLight
	}
	if world.ClusteredLighting {
		features |= litClusters
	}
	if len(world.Probes) > 0 {
		features |= litProbes
	}
	r.materialFPs.reset(len(b.Materials))
	for i := range b.Materials {
		r.materialFPs.lookup(b.Materials, i)
		features |= materialFeatures(&r.materialFPs.fps[i])
	}
	return features
}

// litRecipe describes one pipeline of the lit shader, without its shader modules.
type litRecipe struct {
	desc    gpu.RenderPipelineDesc
	skinned bool
	terrain bool
}

func (recipe *litRecipe) source(features litFeatures) (string, error) {
	source := litWGSL
	if recipe.skinned {
		source = skinnedLitWGSL()
	}
	if recipe.terrain {
		var err error
		if source, err = terrainLitSource(); err != nil {
			return "", err
		}
	}
	switch recipe.desc.Fragment.EntryPoint {
	case "fs_main":
	case "fs_weighted":
		source += weightedWGSL
	default:
		features &= litRelief // moves the texture that bends the normal
	}
	return litSource(source, features), nil
}

// build may run beside a frame, so it touches nothing of the renderer.
func (recipe *litRecipe) build(device gpu.Device, features litFeatures) (gpu.RenderPipeline, error) {
	desc := recipe.desc
	source, err := recipe.source(features)
	if err != nil {
		return nil, err
	}
	shader, err := device.CreateShaderModule(gpu.ShaderDesc{SourceWGSL: source, Label: desc.Label})
	if err != nil {
		return nil, fmt.Errorf("%s: %w", desc.Label, err)
	}
	defer shader.Destroy()
	desc.Vertex.Module, desc.Fragment.Module = shader, shader
	pipeline, err := device.CreateRenderPipeline(desc)
	if err != nil {
		return nil, fmt.Errorf("%s: %w", desc.Label, err)
	}
	return pipeline, nil
}

// litShaders keeps the pipelines of the lit shader in step with the scene.
type litShaders struct {
	features litFeatures
	recipes  []litRecipe // of all pipelines in use
	ready    []litResult // built beside the frames, and not in use yet
	work     *litWork
	waits    bool // the frame waits for its shaders, as the first one does
}

type litResult struct {
	label    string
	pipeline gpu.RenderPipeline
}

// litWork builds pipelines beside the frames. Its results are read after done closes.
type litWork struct {
	features litFeatures
	recipes  []litRecipe
	built    []litResult
	err      error
	done     chan struct{}
}

func (w *litWork) finished() bool {
	select {
	case <-w.done:
		return true
	default:
		return false
	}
}

func destroyResults(results []litResult) {
	for _, result := range results {
		result.pipeline.Destroy()
	}
}

// newLitPipeline returns a pipeline of the lit shader for the features in use.
func (r *Renderer) newLitPipeline(recipe litRecipe) (gpu.RenderPipeline, error) {
	label := recipe.desc.Label
	named := func(have litRecipe) bool { return have.desc.Label == label }
	if !slices.ContainsFunc(r.lit.recipes, named) {
		r.lit.recipes = append(r.lit.recipes, recipe)
	}
	if i := slices.IndexFunc(r.lit.ready, func(have litResult) bool { return have.label == label }); i >= 0 {
		pipeline := r.lit.ready[i].pipeline
		r.lit.ready = slices.Delete(r.lit.ready, i, i+1)
		return pipeline, nil
	}
	return recipe.build(r.device, r.lit.features)
}

// lateRecipes lists the pipelines in use that a batch did not build.
func (r *Renderer) lateRecipes(built []litResult) (late []litRecipe) {
	for i := range r.lit.recipes {
		label := r.lit.recipes[i].desc.Label
		if !slices.ContainsFunc(built, func(have litResult) bool { return have.label == label }) {
			late = append(late, r.lit.recipes[i])
		}
	}
	return late
}

// startLitWork builds recipes beside the frames, one batch at a time, and adds them
// to the results of an earlier batch. It reports false on a device that cannot.
func (r *Renderer) startLitWork(features litFeatures, recipes []litRecipe, built []litResult) bool {
	device, ok := r.device.(gpu.BackgroundDevice)
	if !ok {
		return false
	}
	if r.lit.work != nil {
		return true
	}
	work := &litWork{features: features, recipes: slices.Clone(recipes), built: built, done: make(chan struct{})}
	r.lit.work = work
	device.Background(func() {
		defer close(work.done)
		for i := range work.recipes {
			pipeline, err := work.recipes[i].build(device, work.features)
			if err != nil {
				work.err = err
				return
			}
			work.built = append(work.built, litResult{work.recipes[i].desc.Label, pipeline})
		}
	})
	return true
}

// prepareLit gives the lit pipelines the features that a frame needs. The first frame
// waits for them. A later one that needs more goes on without the new ones while
// they are built, so the picture never stops. Features stay on: a scene that turns
// one off and on again compiles nothing. A frame whose picture is saved waits too.
func (r *Renderer) prepareLit(needed litFeatures) error {
	if r.litPipeline == nil && r.lit.work == nil {
		r.lit.waits = true
		r.lit.features |= needed
		return r.ensureLitPipelines()
	}
	device, ok := r.device.(gpu.BackgroundDevice)
	r.lit.waits = r.litPipeline == nil || ok && device.FrameMustBeComplete()
	if r.lit.waits && r.lit.work != nil {
		<-r.lit.work.done
	}
	if work := r.lit.work; work != nil && work.finished() {
		r.lit.work = nil
		if work.err != nil {
			destroyResults(work.built)
			return fmt.Errorf("bundle.prepareLit: %w", work.err)
		}
		if work.features != r.lit.features {
			// A pipeline that came into use meanwhile has to be built too, or this
			// frame would stop for it.
			if late := r.lateRecipes(work.built); len(late) > 0 && !r.lit.waits {
				r.startLitWork(work.features, late, work.built)
				return r.ensureLitPipelines()
			}
			r.dropLitPipelines()
			r.lit.features = work.features
		}
		r.lit.ready = append(r.lit.ready, work.built...)
	}
	if needed&^r.lit.features != 0 {
		all := needed | r.lit.features
		if r.lit.waits || !r.startLitWork(all, r.lit.recipes, nil) {
			r.dropLitPipelines()
			r.lit.features = all
		}
	}
	return r.ensureLitPipelines()
}

// litVariantReady reports whether a frame may use a variant whose fragment shader
// no other pipeline has. If not, the variant is being built beside the frames.
func (r *Renderer) litVariantReady(v *litVariant, name string, edit func(*gpu.RenderPipelineDesc)) bool {
	if r.lit.waits || v.rigid != nil && v.skinned != nil {
		return true
	}
	recipes := r.litVariantRecipes(name, edit)
	return r.litRecipesReady(recipes[:])
}

// litRecipesReady is litVariantReady for pipelines that do not exist yet.
func (r *Renderer) litRecipesReady(recipes []litRecipe) bool {
	last := recipes[len(recipes)-1].desc.Label
	return r.lit.waits || slices.ContainsFunc(r.lit.ready, func(have litResult) bool { return have.label == last }) ||
		!r.startLitWork(r.lit.features, recipes, nil)
}

func (r *Renderer) ensureLitPipelines() error {
	if r.litPipeline != nil {
		return nil
	}
	var err error
	if r.litPipeline, err = r.newLitPipeline(litRecipe{desc: r.litPipelineDesc()}); err != nil {
		return fmt.Errorf("bundle.ensureLitPipelines: %w", err)
	}
	if r.skinnedLitPipeline, err = r.newLitPipeline(litRecipe{desc: r.skinnedLitPipelineDesc(), skinned: true}); err != nil {
		r.litPipeline.Destroy()
		r.litPipeline = nil
		return fmt.Errorf("bundle.ensureLitPipelines: %w", err)
	}
	r.litBGLayout, r.litMaterialLayout = r.litPipeline.GetBindGroupLayout(0), r.litPipeline.GetBindGroupLayout(1)
	r.skinnedLitBGLayout, r.skinnedLitMaterialLayout = r.skinnedLitPipeline.GetBindGroupLayout(0), r.skinnedLitPipeline.GetBindGroupLayout(1)
	r.envBindGroupKey = ""
	return nil
}

func (r *Renderer) litVariants() [9]*litVariant {
	return [...]*litVariant{&r.blended, &r.depthWriting, &r.depthless, &r.overlays[0], &r.overlays[1], &r.weighted,
		&r.normals.litVariant, &r.strengths.litVariant, &r.planar.litVariant}
}

// dropLitPipelines also drops the bind groups, because each belongs to the pipeline
// that it was made for. The next frame makes what it needs again.
func (r *Renderer) dropLitPipelines() {
	destroyResults(r.lit.ready)
	r.lit.ready = nil
	for _, v := range r.litVariants() {
		v.destroy()
	}
	for _, p := range r.terrain.passes() {
		p.destroy()
	}
	for _, group := range [...]*gpu.BindGroup{&r.litBindGrp, &r.skinnedLitBindGrp} {
		if *group != nil {
			(*group).Destroy()
			*group = nil
		}
	}
	for _, pipeline := range [...]*gpu.RenderPipeline{&r.litPipeline, &r.skinnedLitPipeline} {
		if *pipeline != nil {
			(*pipeline).Destroy()
			*pipeline = nil
		}
	}
	r.dropMaterials(func(*materialFingerprint) bool { return true })
	r.envBindGroupKey = ""
}

// destroyLit waits for the work beside the frames, which uses the device.
func (r *Renderer) destroyLit() {
	if work := r.lit.work; work != nil {
		<-work.done
		destroyResults(work.built)
	}
	r.dropLitPipelines()
	r.lit = litShaders{}
}
