package deformable

import (
	"math"
	"net/http/httptest"
	"strconv"
	"strings"
	"testing"

	"m31labs.dev/gosx/route"
	"m31labs.dev/gosx/scene"
)

func TestDeformableDemoSelectsServedEOSCheckpoint(t *testing.T) {
	if DefaultWeightsURL != "/models/eos-nedo-v4-96-q8.mll" {
		t.Errorf("DefaultWeightsURL = %q, want /models/eos-nedo-v4-96-q8.mll", DefaultWeightsURL)
	}
	if LiteWeightsURL != "/models/eos-nedo-v4-32-q8.mll" {
		t.Errorf("LiteWeightsURL = %q, want /models/eos-nedo-v4-32-q8.mll", LiteWeightsURL)
	}
	for _, tc := range []struct {
		query string
		model string
		want  string
	}{
		{"", DefaultOptimizerModel, DefaultWeightsURL},
		{"?model=" + LiteOptimizerModel, LiteOptimizerModel, LiteWeightsURL},
		{"?model=https://other.example/weights.mll", DefaultOptimizerModel, DefaultWeightsURL},
	} {
		req := httptest.NewRequest("GET", "/demos/deformable"+tc.query, nil)
		page, err := loadDeformableDemo(&route.RouteContext{Request: req}, route.FilePage{})
		if err != nil {
			t.Fatal(err)
		}
		data := page.(map[string]any)
		if got := data["model"]; got != tc.model {
			t.Errorf("%q: selected model = %v, want %q", tc.query, got, tc.model)
		}
		props := data["scene"].(scene.Props)
		if got := props.Deformables[0].Solver.OptimizerModel; got != tc.want {
			t.Errorf("%q: native Scene3D model = %q, want %q", tc.query, got, tc.want)
		}
		if !props.Deformables[0].Solver.WaitForOptimizer {
			t.Errorf("%q: WaitForOptimizer = false, want true (optimizer model %q is the allowlisted preload)", tc.query, tc.want)
		}
		choices := data["models"].([]sceneChoice)
		wantChoices := 2
		if len(choices) != wantChoices {
			t.Errorf("%q: models has %d choices, want %d", tc.query, len(choices), wantChoices)
		}
		active := 0
		for _, choice := range choices {
			if !choice.Current {
				continue
			}
			active++
			if got := httptest.NewRequest("GET", choice.Href, nil).URL.Query().Get("model"); got != tc.model {
				t.Errorf("%q: active model choice links to model=%q, want %q", tc.query, got, tc.model)
			}
		}
		if active != 1 {
			t.Errorf("%q: models has %d active choices, want 1", tc.query, active)
		}
	}
}

func TestDeformableChoicesKeepSelectedLookAndModel(t *testing.T) {
	req := httptest.NewRequest("GET", "/demos/deformable?material=wool&lighting=cyber-silk&model="+LiteOptimizerModel+"&k=10", nil)
	page, err := loadDeformableDemo(&route.RouteContext{Request: req}, route.FilePage{})
	if err != nil {
		t.Fatal(err)
	}
	for _, group := range []string{"presets", "models", "budgets", "surfaces", "lights"} {
		selected := 0
		for _, choice := range page.(map[string]any)[group].([]sceneChoice) {
			q := httptest.NewRequest("GET", choice.Href, nil).URL.Query()
			if choice.Current {
				selected++
			}
			for key, value := range map[string]string{"material": MaterialHeavyWool, "lighting": LightingCyberSilk, "model": LiteOptimizerModel, "k": "10"} {
				if !choice.Current && group == map[string]string{"material": "surfaces", "lighting": "lights", "model": "models", "k": "budgets"}[key] {
					continue
				}
				if q.Get(key) != value {
					t.Errorf("%s lost %s in %s", group, key, choice.Href)
				}
			}
		}
		if selected != 1 {
			t.Errorf("%s has %d active choices", group, selected)
		}
	}
}

func TestDeformableShortLabelsAndSelection(t *testing.T) {
	for _, tc := range []struct {
		slug, want string
	}{
		{MaterialVelvetSheen, "Velvet"},
		{MaterialBacklitSilk, "Silk"},
		{MaterialHeavyWool, "Wool"},
		{MaterialBrushedAlloy, "Alloy"},
		{LightingAtelier, "Daylight"},
		{LightingChiaroscuro, "Amber"},
		{LightingCyberSilk, "Neon"},
		{"unknown", "Fallback"},
	} {
		if got := shortLabel(tc.slug, "Fallback"); got != tc.want {
			t.Errorf("shortLabel(%q) = %q, want %q", tc.slug, got, tc.want)
		}
	}

	req := httptest.NewRequest("GET", "/demos/deformable?lighting=cyber-silk&material=wool&k=5", nil)
	page, err := loadDeformableDemo(&route.RouteContext{Request: req}, route.FilePage{})
	if err != nil {
		t.Fatal(err)
	}
	data := page.(map[string]any)
	if got, want := data["solverSummary"], "Solver settings · 5 iterations · v4 96-wide"; got != want {
		t.Errorf("solverSummary = %v, want %q", got, want)
	}
	for _, group := range []struct {
		name, wantSlug, wantLabel string
		want                      map[string]string
	}{
		{"surfaces", MaterialHeavyWool, "Wool", map[string]string{MaterialVelvetSheen: "Velvet", MaterialBacklitSilk: "Silk", MaterialHeavyWool: "Wool", MaterialBrushedAlloy: "Alloy"}},
		{"lights", LightingCyberSilk, "Neon", map[string]string{LightingAtelier: "Daylight", LightingChiaroscuro: "Amber", LightingCyberSilk: "Neon"}},
	} {
		choices := data[group.name].([]sceneChoice)
		if len(choices) != len(group.want) {
			t.Errorf("%s has %d choices, want %d", group.name, len(choices), len(group.want))
		}
		for _, choice := range choices {
			label, ok := group.want[choice.Slug]
			if !ok {
				t.Errorf("%s has non-canonical swatch %q", group.name, choice.Slug)
				continue
			}
			if choice.Label != label {
				t.Errorf("%s %q label = %q, want %q", group.name, choice.Slug, choice.Label, label)
			}
			if choice.Current && (choice.Slug != group.wantSlug || choice.Label != group.wantLabel) {
				t.Errorf("%s active choice = %q/%q, want %q/%q", group.name, choice.Slug, choice.Label, group.wantSlug, group.wantLabel)
			}
		}
	}
	active := 0
	for _, choice := range data["budgets"].([]sceneChoice) {
		if choice.Current {
			active++
			if choice.Label != "5" {
				t.Errorf("active budget = %q, want 5", choice.Label)
			}
		}
	}
	if active != 1 {
		t.Errorf("budgets has %d active choices, want 1", active)
	}
}

func TestLoadCyclesReachSurfaceAndRelease(t *testing.T) {
	for _, tc := range []struct {
		preset, id string
		// Signed displacement to first contact, from the initial mesh dimensions.
		contact float64
	}{
		{PresetTrampolineDrop, "trampoline-cannonball-mesh", 1.08 + .30 - 2.05},
		{PresetCrushShell, "crush-plate-mesh", .62 + .56 + .09 - 1.78},
		{PresetSquishyBar, "collision-sphere-mesh", 1.55 - .28 - .42 - .78},
	} {
		t.Run(tc.preset, func(t *testing.T) {
			cfg := SceneConfigForOptions(DemoOptions{Preset: tc.preset})
			ir := cfg.Scene.SceneIR()
			if len(ir.Animations) != 1 || len(ir.Animations[0].Channels) != 1 || !cfg.Scene.Deformables[0].UsePhysicsColliders {
				t.Fatal("missing collider or clip")
			}
			clip := ir.Animations[0]
			ch := clip.Channels[0]
			if ch.TargetID != tc.id || ch.Property != "translation" || len(ch.Times) < 3 || len(ch.Values) != 3*len(ch.Times) {
				t.Fatalf("invalid motion %+v", ch)
			}
			reached := false
			for i, at := range ch.Times {
				if i > 0 && at <= ch.Times[i-1] {
					t.Fatal("non-increasing times")
				}
				if ch.Values[3*i+1]/tc.contact > 1 {
					reached = true
				}
			}
			if !reached || ch.Times[0] != 0 || ch.Times[len(ch.Times)-1] != clip.Duration || ch.Values[1] != 0 || ch.Values[len(ch.Values)-2] != 0 {
				t.Fatal("expected a full load and release")
			}
		})
	}
}

func TestGelBarClampsOnlyLeftTetFace(t *testing.T) {
	cfg := SceneConfigForOptions(DemoOptions{Preset: PresetSquishyBar})
	pins := cfg.Scene.Deformables[0].PinnedVertices
	if len(pins) != 36 {
		t.Fatalf("got %d pins", len(pins))
	}
	for i, v := range pins {
		if v != i*6 {
			t.Fatalf("pin %d indexes %d", i, v)
		}
	}
}

func TestReplayKeepsFixedBudgetAndFoldSurface(t *testing.T) {
	for query, want := range map[string]int{"2": 2, "5": 5, "10": 10, "20": 20, "3": 10} {
		req := httptest.NewRequest("GET", "/demos/deformable?preset=cloth-fold&material=wool&k="+query, nil)
		page, err := loadDeformableDemo(&route.RouteContext{Request: req}, route.FilePage{})
		if err != nil {
			t.Fatal(err)
		}
		data := page.(map[string]any)
		props := data["scene"].(scene.Props)
		solver := props.Deformables[0].Solver
		if solver.Iterations != want || len(solver.TierIterations) > 0 || len(props.QualityLadder) > 0 {
			t.Fatalf("k=%s solver=%+v", query, solver)
		}
		replay := httptest.NewRequest("GET", data["replay"].(string), nil).URL.Query()
		if replay.Get("k") != strconv.Itoa(want) || replay.Get("preset") != PresetClothFold || replay.Get("material") != MaterialHeavyWool {
			t.Fatalf("replay %v", replay)
		}
		for _, node := range props.Graph.Nodes {
			if mesh, ok := node.(scene.Mesh); ok && mesh.ID == PresetClothFold {
				material, ok := mesh.Material.(scene.CustomMaterial)
				if !ok {
					t.Fatalf("fold material = %T, want scene.CustomMaterial", mesh.Material)
				}
				if material.ShaderBackend != "selena" {
					t.Fatalf("fold shader backend = %q, want %q", material.ShaderBackend, "selena")
				}
				if material.ShaderLayout["kind"] != "surface" {
					t.Fatalf("fold shader layout kind = %q, want %q", material.ShaderLayout["kind"], "surface")
				}
				if !strings.Contains(material.FragmentWGSL, "selenaSurface") {
					t.Fatal("fold custom material FragmentWGSL has no Selena surface hook")
				}
				if !strings.Contains(material.FragmentGLSL, "selenaSurface") {
					t.Fatal("fold custom material FragmentGLSL has no Selena surface hook")
				}
				want := standardMaterialForPreset(MaterialHeavyWool)
				if material.StandardMaterial.Color != want.Color {
					t.Fatal("fold overwrote wool color")
				}
				if material.StandardMaterial.Roughness != want.Roughness {
					t.Fatal("fold overwrote wool roughness")
				}
			}
		}
	}
}

func TestHeroCapeCollidersClearDrapeAndArm(t *testing.T) {
	cfg := SceneConfigForOptions(DemoOptions{Preset: PresetHeroCape})
	ir := cfg.Scene.SceneIR()
	objects := map[string]scene.ObjectIR{}
	for _, obj := range ir.Objects {
		objects[obj.ID] = obj
	}
	ball, arm, cape := objects["collision-sphere-mesh"], objects["hero-capsule-mesh"], objects[PresetHeroCape]
	if ball.Radius <= 0 || arm.Height <= 0 || cape.Vertices == nil || len(cape.Vertices.Positions) == 0 {
		t.Fatal("missing cape or moving colliders")
	}
	// An XY spin and a YZ translation must stay in separate X ranges.
	if arm.X+arm.Height/2+arm.RadiusTop >= ball.X-ball.Radius {
		t.Fatal("arm sweep overlaps the sphere lane")
	}
	ch := ir.Animations[0].Channels[0]
	if ch.TargetID != ball.ID || len(ch.Values) < 6 {
		t.Fatal("missing sphere motion")
	}
	margin := cfg.Scene.Deformables[0].Solver.ContactRadius
	hit := false
	p := cape.Vertices.Positions
	for i := 0; i < len(p); i += 3 {
		x, y, z := p[i], p[i+1], p[i+2]
		if z+margin >= ball.Z-ball.Radius {
			t.Fatalf("sphere starts inside the cape at vertex %d", i/3)
		}
		dx, dy := -math.Sin(arm.RotationZ), math.Cos(arm.RotationZ)
		u := max(-arm.Height/2, min(arm.Height/2, (x-arm.X)*dx+(y-arm.Y)*dy))
		if math.Hypot(math.Hypot(x-arm.X-u*dx, y-arm.Y-u*dy), z-arm.Z) <= arm.RadiusTop+margin {
			t.Fatalf("arm starts inside the cape at vertex %d", i/3)
		}
		for k := 0; k+2 < len(ch.Values); k += 3 {
			if math.Hypot(math.Hypot(x-ball.X-ch.Values[k], y-ball.Y-ch.Values[k+1]), z-ball.Z-ch.Values[k+2]) < ball.Radius {
				hit = true
			}
		}
	}
	if !hit {
		t.Fatal("sphere no longer reaches the drape")
	}
}
