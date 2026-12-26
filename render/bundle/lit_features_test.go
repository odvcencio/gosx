package bundle

import (
	"errors"
	"regexp"
	"strings"
	"testing"

	"m31labs.dev/gosx/engine"
	"m31labs.dev/gosx/render/gpu"
)

const allLitFeatures = litFeatures(1<<len(litFeatureNames) - 1)

func TestLitFeaturesMatchTheShader(t *testing.T) {
	declared := regexp.MustCompile(`const (USES_\w+) : bool = (true|false);`)
	for name, source := range map[string]string{"rigid": litWGSL, "skinned": skinnedLitWGSL()} {
		found := declared.FindAllStringSubmatch(source, -1)
		if len(found) != len(litFeatureNames) {
			t.Fatalf("%s: the shader has %d switches, the renderer %d", name, len(found), len(litFeatureNames))
		}
		for i, feature := range litFeatureNames {
			if found[i][1] != feature || found[i][2] != "true" {
				t.Errorf("%s: switch %d is %v, want %s, turned on", name, i, found[i][1:], feature)
			}
			if off := litSource(source, allLitFeatures&^(1<<i)); !strings.Contains(off, "const "+feature+" : bool = false;") || len(off) != len(source)+len("false")-len("true") {
				t.Errorf("%s: %s does not turn off alone", name, feature)
			}
		}
		if litSource(source, allLitFeatures) != source {
			t.Errorf("%s: all features change the shader", name)
		}
	}
}

func litFeatureScenes() map[litFeatures]engine.RenderBundle {
	sun := engine.RenderLight{Kind: "directional", DirectionY: -1, Intensity: 1}
	with := func(mat engine.RenderMaterial, lights ...engine.RenderLight) engine.RenderBundle {
		mat.Color = "#808080"
		b := lightsBundle(append([]engine.RenderLight{sun}, lights...)...)
		b.Materials = []engine.RenderMaterial{mat}
		return b
	}
	shadowed := with(engine.RenderMaterial{})
	shadowed.Lights[0].CastShadow = true
	image := with(engine.RenderMaterial{})
	image.Environment.EnvMap = "studio.hdr"
	clusters := with(engine.RenderMaterial{})
	clusters.Environment.World = &engine.RenderWorld{ClusteredLighting: true}
	probes := with(engine.RenderMaterial{})
	probes.Environment.World = &engine.RenderWorld{Probes: make([]engine.RenderEnvironmentProbe, 1)}
	return map[litFeatures]engine.RenderBundle{
		0:               with(engine.RenderMaterial{Roughness: 0.4, Metalness: 1, NormalMap: "bumps.png", RoughnessMap: "rough.png"}, engine.RenderLight{Kind: "point", Y: 2}, engine.RenderLight{Kind: "spot", Y: 2}),
		litShadow:       shadowed,
		litLocalShadows: with(engine.RenderMaterial{}, engine.RenderLight{Kind: "point", Y: 2, CastShadow: true}),
		litRectLights:   with(engine.RenderMaterial{}, engine.RenderLight{Kind: "rect-area", Y: 2, Width: 1, Height: 1}),
		litImageLight:   image,
		litProbes:       probes,
		litClusters:     clusters,
		litRelief:       with(engine.RenderMaterial{HeightMap: "bumps.png", ParallaxScale: 0.05}),
		litCoat:         with(engine.RenderMaterial{Clearcoat: 1}),
		litSheen:        with(engine.RenderMaterial{Sheen: 1}),
		litFilm:         with(engine.RenderMaterial{Iridescence: 1}),
		litStretch:      with(engine.RenderMaterial{Anisotropy: 0.5}),
		litGlass:        with(engine.RenderMaterial{Transmission: 1}),
		// The map of a layer needs the layer.
		litCoat | litLayerMaps: with(engine.RenderMaterial{Clearcoat: 1, ClearcoatRoughnessMap: "coat.png"}),
	}
}

func TestSceneTurnsOnOnlyWhatItUses(t *testing.T) {
	seen := litLight
	for want, b := range litFeatureScenes() {
		d := newFakeDevice()
		r, err := New(Config{Device: d, Surface: fakeSurface{}})
		if err != nil {
			t.Fatal(err)
		}
		if err := r.Frame(b, 16, 16, 0); err != nil {
			t.Fatal(err)
		}
		if r.lit.features != want|litLight {
			t.Errorf("a scene for %b turns on %b", want, r.lit.features)
		}
		if got := d.sourceOf(t, "bundle.lit"); got != litSource(litWGSL, want|litLight) {
			t.Errorf("a scene for %b compiles other features", want)
		}
		seen |= want
		r.Destroy()
	}
	if seen != allLitFeatures {
		t.Errorf("features without a scene: %b", allLitFeatures&^seen)
	}
}

// sourceOf returns the shader of the newest pipeline with a label.
func (d *fakeDevice) sourceOf(t *testing.T, label string) string {
	t.Helper()
	for i := len(d.pipelines) - 1; i >= 0; i-- {
		if d.pipelines[i].desc.Label == label {
			return d.pipelines[i].desc.Fragment.Module.(*fakeShader).src
		}
	}
	t.Fatalf("pipeline %q was not built", label)
	return ""
}

// compiledBytes counts the source that is left for a compiler of an entry point: the
// functions it can reach, without the branches that a switch turns off.
func compiledBytes(t *testing.T, source, entry string) int {
	t.Helper()
	off := map[string]bool{}
	for _, m := range regexp.MustCompile(`const (USES_\w+) : bool = false;`).FindAllStringSubmatch(source, -1) {
		off[m[1]] = true
	}
	branch := regexp.MustCompile(`if \((USES_\w+|hasLayerMap)\b`)
	for at := 0; ; {
		m := branch.FindStringSubmatchIndex(source[at:])
		if m == nil {
			break
		}
		start, name := at+m[0], source[at+m[2]:at+m[3]]
		if name == "hasLayerMap" {
			name = "USES_LAYER_MAPS"
		}
		if !off[name] {
			at += m[1]
			continue
		}
		end := start + strings.Index(source[start:], "{")
		for depth := 0; ; end++ {
			switch source[end] {
			case '{':
				depth++
			case '}':
				depth--
			}
			if depth == 0 {
				break
			}
		}
		source, at = source[:start]+source[end+1:], start
	}
	if off["USES_LIGHT"] { // the shader returns here
		start := strings.Index(source, "if (!USES_LIGHT)")
		source = source[:start] + source[start+strings.Index(source[start:], "\n}"):]
	}
	bodies := map[string]string{}
	for _, m := range regexp.MustCompile(`(?ms)^fn (\w+)\(.*?^}`).FindAllStringSubmatch(source, -1) {
		bodies[m[1]] = m[0]
	}
	call := regexp.MustCompile(`\b(\w+)\(`)
	reached, total := map[string]bool{entry: true}, 0
	for queue := []string{entry}; len(queue) > 0; queue = queue[1:] {
		body := bodies[queue[0]]
		if body == "" {
			t.Fatalf("no function %q", queue[0])
		}
		total += len(body)
		for _, m := range call.FindAllStringSubmatch(body, -1) {
			if _, ok := bodies[m[1]]; ok && !reached[m[1]] {
				reached[m[1]] = true
				queue = append(queue, m[1])
			}
		}
	}
	return total
}

// Direct3D's compiler takes 0.5 s for the shader of a plain scene and 6 s for all
// features. This test needs no clock to notice a feature that has no switch.
func TestPlainLitShaderStaysSmall(t *testing.T) {
	all := compiledBytes(t, litWGSL, "shadeSurface")
	for _, c := range []struct {
		name     string
		features litFeatures
		limit    int
	}{
		{"a plain scene", litShadow | litLight, 26000},
		{"the normals of a scene", litRelief, 12000},
	} {
		got := compiledBytes(t, litSource(litWGSL, c.features), "shadeSurface")
		t.Logf("%s: %d of %d bytes", c.name, got, all)
		if got > c.limit {
			t.Errorf("%s compiles %d bytes of the lit shader, want at most %d; give the new part a switch in lit_features.go", c.name, got, c.limit)
		}
	}
	for i, name := range litFeatureNames {
		if less := compiledBytes(t, litSource(litWGSL, allLitFeatures&^(1<<i)), "shadeSurface"); less >= all && name != "USES_LIGHT" {
			t.Errorf("%s leaves nothing out", name)
		}
	}
}

// backgroundDevice keeps the work until the test runs it.
type backgroundDevice struct {
	*fakeDevice
	work []func()
	fail error
	// complete is what FrameMustBeComplete reports.
	complete bool
}

func (d *backgroundDevice) Background(work func()) { d.work = append(d.work, work) }

func (d *backgroundDevice) FrameMustBeComplete() bool { return d.complete }

func (d *backgroundDevice) finish() {
	for _, work := range d.work {
		work()
	}
	d.work = nil
}

func (d *backgroundDevice) CreateRenderPipeline(desc gpu.RenderPipelineDesc) (gpu.RenderPipeline, error) {
	if d.fail != nil {
		return nil, d.fail
	}
	return d.fakeDevice.CreateRenderPipeline(desc)
}

func coated(b engine.RenderBundle) engine.RenderBundle {
	b.Materials = []engine.RenderMaterial{{Color: "#808080", Clearcoat: 1}}
	return b
}

// checkLitGroups checks that every bind group of the main pass comes from the layout
// of the pipeline that it is used with.
func checkLitGroups(t *testing.T, r *Renderer) {
	t.Helper()
	layout := r.litPipeline.(*fakePipeline).layout
	if r.litBindGrp.(*fakeBindGroup).desc.Layout != gpu.BindGroupLayout(layout) {
		t.Error("the scene bind group belongs to another pipeline")
	}
	for _, material := range r.materialCache {
		if material.bindGroup.(*fakeBindGroup).desc.Layout != gpu.BindGroupLayout(layout) {
			t.Error("a material bind group belongs to another pipeline")
		}
	}
}

func TestNewFeatureIsBuiltBesideTheFrames(t *testing.T) {
	d := &backgroundDevice{fakeDevice: newFakeDevice()}
	r, err := New(Config{Device: d, Surface: fakeSurface{}})
	if err != nil {
		t.Fatal(err)
	}
	defer r.Destroy()
	defer d.finish() // Destroy waits for it
	plain := lightsBundle(engine.RenderLight{Kind: "directional", DirectionY: -1})
	draw := func(b engine.RenderBundle) {
		t.Helper()
		if err := r.Frame(b, 16, 16, 0); err != nil {
			t.Fatal(err)
		}
		checkLitGroups(t, r)
	}
	draw(plain)
	if len(d.work) != 0 || r.Stats().ShadersPending {
		t.Fatal("the first frame did not wait for its shaders")
	}
	first, built := r.litPipeline, len(d.pipelines)

	for range 3 {
		draw(coated(plain))
	}
	if r.litPipeline != first || len(d.pipelines) != built || len(d.work) != 1 || !r.Stats().ShadersPending {
		t.Fatalf("a frame with a new feature: %d pipelines built and %d batches started, pending %v; want none, one and true",
			len(d.pipelines)-built, len(d.work), r.Stats().ShadersPending)
	}
	d.finish()
	draw(coated(plain))
	if r.litPipeline == first || r.lit.features&litCoat == 0 || r.Stats().ShadersPending {
		t.Fatal("the built shaders are not in use")
	}
	if len(d.pipelines) != built+2 {
		t.Errorf("the change built %d pipelines, want the rigid and the skinned one", len(d.pipelines)-built)
	}
	draw(plain)
	draw(coated(plain))
	if len(d.pipelines) != built+2 || len(d.work) != 0 {
		t.Error("a feature that went off and on again was built again")
	}

	d.fail = errors.New("no memory")
	film := coated(plain)
	film.Materials[0].Iridescence = 1
	draw(film)
	d.finish()
	if err := r.Frame(film, 16, 16, 0); !errors.Is(err, d.fail) {
		t.Fatalf("error %v, want the one of the build", err)
	}
	d.fail = nil
	draw(film)
	d.finish()
	draw(film)
	if r.lit.features&litFilm == 0 {
		t.Error("the renderer did not try again")
	}
}

// A blend variant that appears while a feature is built must not stop the frame that
// starts to use the feature.
func TestLateVariantIsBuiltBesideTheFrames(t *testing.T) {
	d := &backgroundDevice{fakeDevice: newFakeDevice()}
	r, err := New(Config{Device: d, Surface: fakeSurface{}})
	if err != nil {
		t.Fatal(err)
	}
	defer r.Destroy()
	defer d.finish()
	b := lightsBundle(engine.RenderLight{Kind: "directional", DirectionY: -1})
	draw := func() (built int) {
		t.Helper()
		before := len(d.pipelines)
		if err := r.Frame(b, 16, 16, 0); err != nil {
			t.Fatal(err)
		}
		return len(d.pipelines) - before
	}
	draw()
	b = coated(b)
	draw()
	b.Materials[0].Opacity, b.Materials[0].BlendMode = 0.5, "alpha"
	draw() // blends without the coat
	d.finish()
	if built := draw(); built != 0 || r.lit.features&litCoat != 0 || !r.Stats().ShadersPending {
		t.Fatalf("the frame built %d pipelines and uses %b, want to wait for the late one", built, r.lit.features)
	}
	d.finish()
	if built := draw(); built != 0 || r.lit.features&litCoat == 0 || r.Stats().ShadersPending {
		t.Fatalf("the frame built %d pipelines and uses %b, want everything built beside it", built, r.lit.features)
	}
}

// A saved picture must hold every effect of its frame, also one that has just appeared
// and one whose shaders are being built.
func TestSavedFrameWaitsForItsShaders(t *testing.T) {
	plain := lightsBundle(engine.RenderLight{Kind: "directional", DirectionY: -1})
	glass := coated(plain)
	glass.Materials[0].Opacity, glass.Materials[0].BlendMode = 0.5, "alpha"
	glass.PostEffects = []engine.RenderPostEffect{{Kind: "wboit"}}
	for _, before := range [][]engine.RenderBundle{{plain}, {plain, glass}, {plain, coated(plain)}} {
		d := &backgroundDevice{fakeDevice: newFakeDevice()}
		r, err := New(Config{Device: d, Surface: fakeSurface{}})
		if err != nil {
			t.Fatal(err)
		}
		for _, b := range before {
			if err := r.Frame(b, 16, 16, 0); err != nil {
				t.Fatal(err)
			}
		}
		go d.finish()
		d.complete = true
		if err := r.Frame(glass, 16, 16, 0); err != nil {
			t.Fatal(err)
		}
		if r.lit.features&litCoat == 0 || !r.weightedActive || r.Stats().ShadersPending {
			t.Errorf("after %d frames, the picture lacks effects: features %b, weighted %v, pending %v",
				len(before), r.lit.features, r.weightedActive, r.Stats().ShadersPending)
		}
		r.Destroy()
	}
}

// Glass scatters no light in its body. Without the part that shows what is behind it,
// it would be black, so it has to stay solid until that part is ready.
func TestGlassIsSolidUntilItsShaderIsReady(t *testing.T) {
	for name, source := range map[string]string{"rigid": litWGSL, "skinned": skinnedLitWGSL()} {
		off, body := strings.Index(source, "if (!USES_GLASS) { transmission = 0.0; }"), strings.Index(source, "frontColor * (1.0 - transmission)")
		if off < 0 || body < off {
			t.Errorf("%s: glass loses its body without USES_GLASS", name)
		}
	}
}

func TestNewFeatureWithoutBackground(t *testing.T) {
	d := newFakeDevice()
	r, err := New(Config{Device: d, Surface: fakeSurface{}})
	if err != nil {
		t.Fatal(err)
	}
	defer r.Destroy()
	plain := lightsBundle(engine.RenderLight{Kind: "directional", DirectionY: -1})
	for _, b := range []engine.RenderBundle{plain, coated(plain)} {
		if err := r.Frame(b, 16, 16, 0); err != nil {
			t.Fatal(err)
		}
		checkLitGroups(t, r)
	}
	if r.lit.features&litCoat == 0 || r.Stats().ShadersPending {
		t.Error("the frame does not show the coat")
	}
}

// Weighted blending has a fragment shader of its own, so it waits like a feature.
func TestWeightedBlendingIsBuiltBesideTheFrames(t *testing.T) {
	d := &backgroundDevice{fakeDevice: newFakeDevice()}
	r, err := New(Config{Device: d, Surface: fakeSurface{}})
	if err != nil {
		t.Fatal(err)
	}
	defer r.Destroy()
	defer d.finish() // Destroy waits for it
	b := lightsBundle(engine.RenderLight{Kind: "directional", DirectionY: -1})
	b.Materials = []engine.RenderMaterial{{Color: "#808080", Opacity: 0.5, BlendMode: "alpha"}}
	draw := func() {
		t.Helper()
		if err := r.Frame(b, 16, 16, 0); err != nil {
			t.Fatal(err)
		}
	}
	draw()
	b.PostEffects = []engine.RenderPostEffect{{Kind: "wboit"}}
	draw()
	if r.weightedActive || len(d.work) != 1 {
		t.Fatalf("weighted blending: active %v with %d batches, want sorted meshes meanwhile", r.weightedActive, len(d.work))
	}
	d.finish()
	draw()
	if !r.weightedActive || r.Stats().ShadersPending {
		t.Error("weighted blending never starts")
	}
}

func TestDestroyWaitsForShaders(t *testing.T) {
	d := &backgroundDevice{fakeDevice: newFakeDevice()}
	r, err := New(Config{Device: d, Surface: fakeSurface{}})
	if err != nil {
		t.Fatal(err)
	}
	plain := lightsBundle(engine.RenderLight{Kind: "directional", DirectionY: -1})
	for _, b := range []engine.RenderBundle{plain, coated(plain)} {
		if err := r.Frame(b, 16, 16, 0); err != nil {
			t.Fatal(err)
		}
	}
	work, before := r.lit.work, len(d.pipelines)
	go d.finish()
	r.Destroy()
	if !work.finished() {
		t.Fatal("Destroy returned while shaders were built")
	}
	for _, pipeline := range d.pipelines[before:] {
		if !pipeline.destroyed {
			t.Errorf("%s was not destroyed", pipeline.desc.Label)
		}
	}
}
