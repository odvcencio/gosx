//go:build e2e

package e2e

import (
	"encoding/json"
	"fmt"
	"image"
	"slices"
	"strings"
	"testing"
	"time"

	"m31labs.dev/gosx/scene"
)

// countCompiles records every program the page links and every pipeline it
// creates, with enough of the source to tell them apart in a failure.
const countCompiles = `(() => {
	window.addEventListener("gosx:scene3d:pipeline-cache", () => { window.__cacheWarmed = true; });
	window.__compiled = [];
	const wrap = (type, name, label) => {
		if (!type) return;
		const original = type.prototype[name];
		type.prototype[name] = function (arg) {
			window.__compiled.push(label.call(this, arg));
			return original.apply(this, arguments);
		};
	};
	wrap(window.WebGL2RenderingContext, "linkProgram", function (program) {
		const source = (this.getAttachedShaders(program) || []).map((s) => this.getShaderSource(s)).join("\n");
		const names = [...source.matchAll(/uniform\s+\w+\s+(\w+)/g)].map((m) => m[1]);
		let hash = 0;
		for (let i = 0; i < source.length; i++) hash = (hash * 31 + source.charCodeAt(i)) | 0;
		return "program " + hash + " " + names.slice(0, 10).join(",");
	});
	for (const kind of ["Render", "Compute"]) {
		for (const suffix of ["", "Async"]) {
			wrap(window.GPUDevice, "create" + kind + "Pipeline" + suffix, (desc) => "pipeline " + (desc.label || kind));
		}
	}
})()`

// compileScene is a page whose compiles are counted.
type compileScene struct {
	*settingStudio
	url string
}

func openCompileScene(t *testing.T, backend string, props scene.Props) *compileScene {
	t.Helper()
	s := &compileScene{settingStudio: &settingStudio{backend: backend, patience: 20 * time.Second}}
	s.browser = newBrowserPage(t, e2eChromePath(t), renderUpgradeFlags(backend), settingWidth+80, settingHeight+80, countCompiles, 3*time.Minute)
	page := renderUpgradePage(t, "setting", settingWidth, settingHeight, s.props(t, props))
	s.url = renderUpgradeServer(t, e2eRepoRoot(t), page) + "/"
	t.Cleanup(func() {
		if t.Failed() {
			t.Log(s.browser.Console())
		}
	})
	s.load(t)
	return s
}

// load shows the page and waits until the scene, and its warm-up, are done.
func (s *compileScene) load(t *testing.T) {
	t.Helper()
	s.browser.navigate(t, s.url)
	s.waitForFrame(t)
	s.settle(t)
}

// settle waits until nothing new has compiled for a second and a half of
// drawing.
func (s *compileScene) settle(t *testing.T) []string {
	t.Helper()
	var made []string
	s.browser.eval(t, `(async () => {
		const mount = document.getElementById("setting"), start = performance.now();
		let count = -1, since = start, frames = 0;
		for (;;) {
			const now = performance.now(), warm = mount.getAttribute("data-gosx-scene3d-shaders");
			if (window.__compiled.length !== count) { count = window.__compiled.length; since = now; frames = 0; }
			// Frames too: a slow machine may not have drawn the change yet.
			if (now - since > 1500 && frames > 10 && warm !== "compiling" || now - start > 45000) return window.__compiled;
			await new Promise((r) => requestAnimationFrame(r));
			frames++;
		}
	})()`, &made)
	return made
}

// apply changes the running scene from one set of props to another and returns
// what that compiled.
func (s *compileScene) apply(t *testing.T, from, to scene.Props) []string {
	t.Helper()
	commands, err := json.Marshal(scene.DiffPropsCommands(from, to))
	if err != nil {
		t.Fatal(err)
	}
	var before int
	s.browser.eval(t, `window.__compiled.length`, &before)
	var ok bool
	s.browser.eval(t, fmt.Sprintf(`(async () => {
		const mount = document.getElementById("setting");
		while (mount.getAttribute("data-gosx-scene3d-command-ready") !== "true") await new Promise((r) => setTimeout(r, 20));
		await window.__gosx.scene3d.dispatchCommands(mount, %s);
		// A chunk the change asks for may arrive after the frame it drew.
		await new Promise((r) => setTimeout(r, 800));
		mount.dispatchEvent(new CustomEvent("gosx:scene3d:program-ready"));
		return true;
	})()`, commands), &ok)
	made := s.settle(t)
	if errs := s.browser.PageErrors(); len(errs) > 0 {
		t.Fatalf("page errors: %v", errs)
	}
	return made[before:]
}

// warmScene is a lit, shadowed floor and cube, plus nodes.
func warmScene(effects []scene.PostEffect, nodes ...scene.Node) scene.Props {
	graph := append([]scene.Node{
		scene.DirectionalLight{ID: "sun", Color: "#ffffff", Intensity: 1.5, Direction: scene.Vector3{X: -0.4, Y: -1, Z: -0.5}, CastShadow: true, ShadowSize: 512},
		scene.Mesh{ID: "floor", Geometry: scene.BoxGeometry{Width: 8, Height: 0.2, Depth: 8}, Position: scene.Vector3{Y: -1}, Material: scene.StandardMaterial{Color: "#808080", Roughness: 0.8}, ReceiveShadow: true},
		scene.Mesh{ID: "cube", Geometry: scene.CubeGeometry{Size: 1}, Material: scene.StandardMaterial{Color: "#4080c0", Roughness: 0.5}, CastShadow: true},
	}, nodes...)
	// A slow frame would otherwise shed the effect whose compiles are counted.
	return scene.Props{
		AdaptiveQuality: scene.Bool(false),
		Background:      "#101820",
		Camera:          scene.PerspectiveCamera{Position: scene.Vector3{Y: 1, Z: 5}, FOV: 50, Near: 0.1, Far: 50},
		Environment:     scene.Environment{AmbientColor: "#ffffff", AmbientIntensity: 0.3},
		PostFX:          scene.PostFX{Effects: effects},
		Graph:           scene.NewGraph(graph...),
	}
}

func instancedSpheres(count int, material scene.Material) scene.InstancedMesh {
	positions := make([]scene.Vector3, count)
	for i := range positions {
		positions[i] = scene.Vector3{X: float64(i%16)*0.3 - 2.3, Y: float64(i/16%16) * 0.1, Z: -float64(i/256) - 1}
	}
	return scene.InstancedMesh{ID: fmt.Sprintf("spheres-%d", count), Count: count, Geometry: scene.SphereGeometry{Radius: 0.12, Segments: 8}, Material: material, Positions: positions, CastShadow: true}
}

// lobeMapped needs the lobe-map shader variant, which compiles on first use.
func lobeMapped(colour string) scene.StandardMaterial {
	return scene.StandardMaterial{Color: colour, Roughness: 0.4, Clearcoat: 1, ClearcoatRoughnessMap: "/models/blackglass/beach-v2-mr.png"}
}

// TestScene3DWarmupCounts lists variants in Props.ShaderWarmup, then adds
// draws that use them: the additions must compile nothing. The same additions
// without the list must compile something, or the count would prove nothing.
func TestScene3DWarmupCounts(t *testing.T) {
	coat := lobeMapped("#c03030")
	sheen := lobeMapped("#30c060")
	cutout := scene.StandardMaterial{Color: "#d0b040", Roughness: 0.6, Texture: "/models/blackglass/wake-foam.png", AlphaCutoff: scene.Cutoff(0.5)}
	plain := scene.StandardMaterial{Color: "#d06030", Roughness: 0.5}
	mesh := func(id string, x float64, m scene.Material) scene.Mesh {
		return scene.Mesh{ID: id, Geometry: scene.SphereGeometry{Radius: 0.4, Segments: 16}, Position: scene.Vector3{X: x, Y: 0.8}, Material: m, CastShadow: true}
	}
	soft := scene.ComputeParticles{ID: "spray", Count: 64, Emitter: scene.ParticleEmitter{Kind: "sphere", Radius: 0.5, Rate: 64, Lifetime: 2},
		Material: scene.ParticleMaterial{Color: "#ffffff", Size: 0.2, Opacity: 0.8, BlendMode: scene.BlendAlpha, SoftDistance: 0.5}}
	tone := []scene.PostEffect{scene.Tonemap{Mode: scene.TonemapACES, Exposure: 1}}
	with := func(extra ...scene.PostEffect) []scene.PostEffect {
		return append(append([]scene.PostEffect{}, tone...), extra...)
	}
	post := func(name string, effect scene.PostEffect) warmCase {
		return warmCase{name: name, effects: tone, warm: &scene.ShaderWarmup{PostEffectVariants: []scene.PostEffect{effect}}, later: warmScene(with(effect))}
	}
	agx := scene.Tonemap{Mode: scene.TonemapAgX, Exposure: 1}
	cases := []warmCase{
		{name: "lobe maps", warm: &scene.ShaderWarmup{Materials: []scene.WarmupMaterial{{Material: coat}}},
			later: warmScene(nil, mesh("coat", -1.4, coat))},
		{name: "instanced lobes", warm: &scene.ShaderWarmup{Materials: []scene.WarmupMaterial{{Material: sheen, Instances: 8, CastShadow: true}}},
			later: warmScene(nil, instancedSpheres(8, sheen))},
		{name: "cutout shadow", warm: &scene.ShaderWarmup{Materials: []scene.WarmupMaterial{{Material: cutout, CastShadow: true}}},
			later: warmScene(nil, mesh("cutout", 1.4, cutout))},
		{name: "instanced double sided", warm: &scene.ShaderWarmup{Materials: []scene.WarmupMaterial{{Material: plain, Instances: 300, DoubleSided: true, CastShadow: true}}},
			later: warmScene(nil, instancedSpheres(300, scene.StandardMaterial{Color: "#d06030", Roughness: 0.5, DoubleSided: scene.Bool(true)}))},
		{name: "particles", effects: tone, warm: &scene.ShaderWarmup{Particles: []scene.WarmupParticles{{Blend: scene.BlendAlpha, Soft: true, Compute: true}}},
			later: warmScene(tone, soft)},
		post("contact shadows", scene.ContactShadows{}),
		post("smaa", scene.SMAA{}),
		post("motion blur", scene.MotionBlur{}),
		post("taa", scene.TAA{}),
		// Every listed variant of one effect, not only the first.
		{name: "motion blur variants", effects: tone,
			warm:  &scene.ShaderWarmup{PostEffectVariants: []scene.PostEffect{scene.MotionBlur{Quality: scene.MotionBlurLow}, scene.MotionBlur{Quality: scene.MotionBlurHigh}}},
			later: warmScene(with(scene.MotionBlur{Quality: scene.MotionBlurHigh}))},
		// AgX draws in the pass grain and haze share; a slow device sheds those
		// two, so they cannot be counted on every machine.
		{name: "agx", effects: tone, warm: &scene.ShaderWarmup{PostEffectVariants: []scene.PostEffect{agx}},
			later: warmScene([]scene.PostEffect{agx})},
		// The renderer adds the tone curve to a chain that has none.
		{name: "bloom alone", warm: &scene.ShaderWarmup{PostEffectVariants: []scene.PostEffect{scene.Bloom{}}},
			later: warmScene([]scene.PostEffect{scene.Bloom{}})},
		// It brings a second render target, and with it other draw programs.
		{name: "specular bloom", effects: tone, warm: &scene.ShaderWarmup{PostEffectVariants: []scene.PostEffect{scene.Bloom{Source: scene.BloomSourceSpecular}}},
			later: warmScene(append([]scene.PostEffect{scene.Bloom{Source: scene.BloomSourceSpecular}}, tone...))},
		post("decals", floorDecals()),
	}
	// A decal added at run time draws only once its chunk is on the page, which
	// a listed depth effect arranges.
	decals := &cases[len(cases)-1]
	decals.cold = &scene.ShaderWarmup{PostEffects: []string{"motionBlur"}}
	decals.warm.PostEffects = decals.cold.PostEffects
	for _, backend := range []string{"webgl", "webgpu"} {
		t.Run(backend, func(t *testing.T) {
			t.Parallel() // most of a case is waiting for the scene to settle
			for _, c := range cases {
				t.Run(c.name, func(t *testing.T) { c.run(t, backend) })
			}
		})
	}
}

type warmCase struct {
	name    string
	effects []scene.PostEffect // the chain from the start
	warm    *scene.ShaderWarmup
	cold    *scene.ShaderWarmup // the list of the page compared against
	later   scene.Props
}

func (c warmCase) run(t *testing.T, backend string) {
	initial := warmScene(c.effects)
	unlisted := initial
	unlisted.ShaderWarmup = c.cold
	cold := openCompileScene(t, backend, unlisted)
	if made := cold.apply(t, initial, c.later); len(made) == 0 {
		t.Fatal("the additions compile nothing even without a warm-up")
	}
	listed := initial
	listed.ShaderWarmup = c.warm
	warmed := openCompileScene(t, backend, listed)
	if made := warmed.apply(t, initial, c.later); len(made) != 0 {
		t.Errorf("the warm-up left %d compiles for later:\n%s", len(made), strings.Join(made, "\n"))
	}
	if console := fmt.Sprint(warmed.browser.Console()); strings.Contains(console, "compile failed") {
		t.Errorf("the warm-up built a broken program:\n%s", console)
	}
}

// Props.PipelineWarmup entries in the backend's language compile with the first
// frame, and only those.
func TestScene3DPipelineWarmup(t *testing.T) {
	const glslVertex = "#version 300 es\nvoid main(){gl_Position=vec4(float(gl_VertexID));}"
	const glslFragment = "#version 300 es\nprecision mediump float;uniform float listedInPipelineWarmup;out vec4 color;void main(){color=vec4(listedInPipelineWarmup);}"
	props := warmScene(nil)
	props.PipelineWarmup = []scene.PipelineWarmupDescriptor{
		{"label": "listed-gl", "vertexGLSL": glslVertex, "fragmentGLSL": glslFragment},
		{"label": "listed-render", "wgsl": "@vertex fn v() -> @builtin(position) vec4f { return vec4f(); }\n@fragment fn f() -> @location(0) vec4f { return vec4f(); }",
			"descriptor": map[string]any{"vertex": map[string]any{"entryPoint": "v"}, "fragment": map[string]any{"entryPoint": "f", "targets": []any{map[string]any{"format": "rgba16float"}}}}},
		{"label": "listed-compute", "kind": "compute-pipeline", "wgslSources": map[string]any{"compute": "@compute @workgroup_size(1) fn c() {}"}},
	}
	for backend, want := range map[string][]string{"webgl": {"listedInPipelineWarmup"}, "webgpu": {"pipeline listed-render", "pipeline listed-compute"}} {
		t.Run(backend, func(t *testing.T) {
			s := openCompileScene(t, backend, props)
			made := strings.Join(s.settle(t), "\n")
			for _, label := range want {
				if strings.Count(made, label) != 1 {
					t.Errorf("%q compiled %d times, want once:\n%s", label, strings.Count(made, label), made)
				}
			}
			if errs := s.browser.PageErrors(); len(errs) > 0 {
				t.Fatalf("page errors: %v", errs)
			}
		})
	}
}

// The pipeline cache stores what one visit compiled and compiles it on the
// next, before the frame that needs it, and no pipeline twice.
func TestScene3DPipelineIDBCache(t *testing.T) {
	coat := lobeMapped("#c03030")
	props := warmScene(nil)
	props.Environment.PipelineIDBCache = &scene.PipelineIDBCacheConfig{Enabled: true, DBName: "warm-test", MaxEntries: 64}
	later := warmScene(nil, instancedSpheres(8, coat))
	later.Environment.PipelineIDBCache = props.Environment.PipelineIDBCache
	for _, backend := range []string{"webgl", "webgpu"} {
		t.Run(backend, func(t *testing.T) {
			s := openCompileScene(t, backend, props)
			first := s.apply(t, props, later)
			if len(first) == 0 {
				t.Fatal("the first visit compiled nothing for the addition")
			}
			// The set is stored a second after the last compile, later on a busy
			// page: wait until it holds what the addition needed.
			want := ""
			if backend == "webgpu" {
				want = "gosx-texture-mips-rgba8unorm"
			}
			var stored int
			s.browser.eval(t, fmt.Sprintf(`(async () => {
				const read = () => new Promise((resolve) => {
					const open = indexedDB.open("warm-test");
					open.onsuccess = () => {
						const db = open.result;
						if (!db.objectStoreNames.length) return resolve([]);
						const all = db.transaction(db.objectStoreNames[0]).objectStore(db.objectStoreNames[0]).getAll();
						all.onsuccess = () => { db.close(); resolve(all.result); };
					};
					open.onerror = () => resolve([]);
				});
				for (const start = performance.now();;) {
					const records = await read();
					// The list of the set is written last.
					const list = records.find((r) => r.key.startsWith("manifest:"));
					if (list && JSON.stringify(list).includes(%q) || performance.now() - start > 20000) return records.length;
					await new Promise((r) => setTimeout(r, 100));
				}
			})()`, want), &stored)
			if stored < 1 || stored > 64 {
				t.Fatalf("the warm-test database holds %d records, want 1 to 64", stored)
			}
			s.load(t)
			if backend == "webgpu" {
				// One slow compile can outlast a quiet spell; the cache says when it is done.
				s.browser.waitFor(t, `window.__cacheWarmed === true`, time.Minute, "the pipeline cache warm-up")
			}
			loaded := s.settle(t)
			again := s.apply(t, props, later)
			// WebGPU shares the pipeline it compiled from the cache. WebGL2
			// links its own program, which the browser then finds compiled.
			if backend == "webgpu" && len(again) != 0 {
				t.Errorf("the second visit still compiled %d for the addition:\n%s", len(again), strings.Join(again, "\n"))
			}
			for _, label := range again {
				if !slices.Contains(loaded, label) {
					t.Errorf("the second visit first compiled %q after the addition asked for it", label)
				}
			}
		})
	}
}

// Decal lighting reads any CSS colour: "rgb()" draws as the same "#rrggbb".
func TestScene3DWarmupDecalColours(t *testing.T) {
	lit := func(colour string) scene.Props {
		p := warmScene([]scene.PostEffect{floorDecals()})
		p.Environment.AmbientColor, p.Environment.AmbientIntensity = colour, 0.8
		// No sun: it would light the white decal past the ambient colour.
		p.Graph = scene.NewGraph(scene.Mesh{ID: "floor", Geometry: scene.BoxGeometry{Width: 8, Height: 0.2, Depth: 8}, Position: scene.Vector3{Y: -1}, Material: scene.StandardMaterial{Color: "#808080", Roughness: 0.8}})
		return p
	}
	runSettingCases(t, []settingCase{
		{name: "rgb ambient on decals", without: lit("#ff2828"), with: lit("rgb(255, 40, 40)"), check: func(without, with image.Image) error {
			if n := differingPixels(without, with, 8); n > 20 {
				return fmt.Errorf("rgb() and #rrggbb draw %d pixels differently", n)
			}
			return nil
		}},
	})
}

func floorDecals(pools ...string) scene.Decals {
	return scene.Decals{Materials: []scene.DecalMaterial{{Name: "m"}}, Pools: pools,
		Items: []scene.ProjectedDecal{{Material: "m", Position: scene.Vector3{X: -2, Y: -0.9}, Size: scene.Vector3{X: 1.4, Y: 1.4, Z: 1}}}}
}

// Every named decal pool draws, past the eighth too.
func TestScene3DWarmupDecalPools(t *testing.T) {
	names := make([]string, 9)
	for i := range names {
		names[i] = fmt.Sprintf("pool%d", i)
	}
	pool := scene.NewDecalPool(scene.DecalPoolConfig{Name: names[8], Capacity: 1})
	pool.Spawn(scene.DecalSpawn{Position: scene.Vector3{X: 1.8, Y: -0.9}, Normal: scene.Vector3{Y: 1}, Size: scene.Vector3{X: 1.4, Y: 1.4, Z: 1}})
	records, err := json.Marshal(pool.Records())
	if err != nil {
		t.Fatal(err)
	}
	for _, backend := range []string{"webgl", "webgpu"} {
		t.Run(backend, func(t *testing.T) {
			s := openSettingStudio(t, backend)
			s.mount(t, warmScene([]scene.PostEffect{floorDecals(names...)}))
			before, err := s.settled(t, false, func(image.Image) error { return nil })
			if err != nil {
				t.Fatal(err)
			}
			var ok bool
			s.browser.eval(t, fmt.Sprintf(`(() => {
				window.__gosx_scene3d_decal_pools = { %q: { data: new Float32Array(%s), count: 1, revision: 1 } };
				// A still scene draws no frame by itself.
				document.getElementById("setting").dispatchEvent(new CustomEvent("gosx:scene3d:program-ready"));
				return true;
			})()`, names[8], records), &ok)
			after, err := s.settled(t, false, func(after image.Image) error { return changesPixels(300, 20)(before, after) })
			s.keep(t, "decal-pool-nine-without", before)
			s.keep(t, "decal-pool-nine-with", after)
			if err != nil {
				t.Error(err)
			}
		})
	}
}
