package scene

import (
	"math"
	"reflect"
	"testing"
)

func vlF(v float64) *float64 { return &v }

func vlVec3(x, y, z float64) *Vector3 { return &Vector3{X: x, Y: y, Z: z} }

func vlBaseProps() Props {
	return Props{
		Environment: Environment{
			AmbientColor:     "#101010",
			AmbientIntensity: 0.25,
			SkyColor:         "#a0b0c0",
			Exposure:         1,
			ToneMapping:      "aces",
		},
		Graph: Graph{Nodes: []Node{
			&DirectionalLight{ID: "sun", Color: "#ffffff", Intensity: 1, Direction: Vector3{X: 0, Y: -1, Z: 0}},
			&Group{ID: "group", Children: []Node{
				&PointLight{ID: "lamp", Color: "#ff0000", Intensity: 2, Position: Vector3{X: 1, Y: 2, Z: 3}, Range: 10},
				&HemisphereLight{ID: "hemi", SkyColor: "#aabbcc", GroundColor: "#112233", Intensity: 0.5},
				&Mesh{ID: "mesh1", Material: &CustomMaterial{Uniforms: map[string]any{"roughness": 0.3, "tint": "#000000"}}},
			}},
			&InstancedMesh{ID: "inst", Material: CustomMaterial{Uniforms: map[string]any{"amount": 1.0}}},
			&Points{ID: "pts", Material: &CustomMaterial{Uniforms: map[string]any{"size": 1.0}}},
			&SpotLight{ID: "spot", Color: "#00ff00", Intensity: 4, Position: Vector3{X: 0, Y: 5, Z: 0}, Direction: Vector3{X: 0, Y: -1, Z: 0}, Range: 30},
			&AmbientLight{ID: "amb", Color: "#404040", Intensity: 0.1},
		}},
		PostFX: PostFX{
			MaxPixels: 1024,
			Effects: []PostEffect{
				Bloom{Threshold: 0.1, Strength: 0.5, Radius: 0.2},
				Tonemap{Mode: TonemapACES, Exposure: 1, Contrast: 1},
				CustomPost{Name: "grade", Uniforms: map[string]any{"warmth": 0.1, "keep": true}},
				Vignette{Intensity: 0.2},
			},
		},
	}
}

func vlFindGroup(t *testing.T, p Props) *Group {
	t.Helper()
	g, ok := p.Graph.Nodes[1].(*Group)
	if !ok {
		t.Fatalf("node[1] = %T, want *Group", p.Graph.Nodes[1])
	}
	return g
}

func TestVisualLookApplyToProps(t *testing.T) {
	base := vlBaseProps()
	look := VisualLook{
		Environment: &Environment{
			AmbientColor:     "#202020",
			AmbientIntensity: 0.9,
			SkyColor:         "#ddeeff",
			Exposure:         2,
			ToneMapping:      "linear",
		},
		Lights: map[string]LightLook{
			"sun":  {Color: "#ffd700", Intensity: vlF(3), Direction: vlVec3(1, 0, 0)},
			"lamp": {Color: "#ff8800", Intensity: vlF(5), Position: vlVec3(9, 8, 7), Range: vlF(20)},
			"hemi": {Color: "#ddeeff", GroundColor: "#445566", Intensity: vlF(1.5)},
			"spot": {Intensity: vlF(8), Range: vlF(99)},
			// "amb" intentionally absent: untouched.
		},
		PostParams: map[string]map[string]float64{
			PostEffectKindBloom:    {"threshold": 0.9, "strength": 2},
			PostEffectKindTonemap:  {"exposure": 1.5, "contrast": 0.8},
			PostEffectKindVignette: {"intensity": 0.8},
		},
		PostUniforms: map[string]map[string]any{
			"grade": {"warmth": 0.7, "extra": "x"},
		},
		MaterialUniforms: map[string]map[string]any{
			"mesh1": {"roughness": 0.9},
			"inst":  {"amount": 7.0},
			"pts":   {"size": 42.0},
		},
		ObjectUniforms: map[string]map[string]any{
			"mesh1": {"objectFlag": true},
		},
	}

	out := look.ApplyToProps(base)

	// Environment replaced wholesale.
	if out.Environment.AmbientColor != "#202020" || out.Environment.Exposure != 2 || out.Environment.ToneMapping != "linear" {
		t.Errorf("environment = %+v, want look environment", out.Environment)
	}

	// Top-level directional light.
	sun, ok := out.Graph.Nodes[0].(*DirectionalLight)
	if !ok {
		t.Fatalf("sun = %T, want *DirectionalLight", out.Graph.Nodes[0])
	}
	if sun.Color != "#ffd700" || sun.Intensity != 3 || sun.Direction != (Vector3{X: 1, Y: 0, Z: 0}) {
		t.Errorf("sun = %+v, want color/intensity/direction from look", sun)
	}

	// Nested group children: point + hemisphere lights and mesh material.
	g := vlFindGroup(t, out)
	lamp, ok := g.Children[0].(*PointLight)
	if !ok {
		t.Fatalf("lamp = %T, want *PointLight", g.Children[0])
	}
	if lamp.Color != "#ff8800" || lamp.Intensity != 5 || lamp.Position != (Vector3{X: 9, Y: 8, Z: 7}) || lamp.Range != 20 {
		t.Errorf("lamp = %+v, want look values", lamp)
	}
	hemi, ok := g.Children[1].(*HemisphereLight)
	if !ok {
		t.Fatalf("hemi = %T, want *HemisphereLight", g.Children[1])
	}
	if hemi.SkyColor != "#ddeeff" || hemi.GroundColor != "#445566" || hemi.Intensity != 1.5 {
		t.Errorf("hemi = %+v, want sky/ground/intensity from look", hemi)
	}
	mesh, ok := g.Children[2].(*Mesh)
	if !ok {
		t.Fatalf("mesh = %T, want *Mesh", g.Children[2])
	}
	cm, ok := mesh.Material.(*CustomMaterial)
	if !ok {
		t.Fatalf("mesh material = %T, want *CustomMaterial", mesh.Material)
	}
	if cm.Uniforms["roughness"] != 0.9 || cm.Uniforms["tint"] != "#000000" || cm.Uniforms["objectFlag"] != true {
		t.Errorf("mesh uniforms = %v, want roughness=0.9 tint kept objectFlag=true", cm.Uniforms)
	}

	// InstancedMesh (value CustomMaterial) and Points materials.
	inst, ok := out.Graph.Nodes[2].(*InstancedMesh)
	if !ok {
		t.Fatalf("inst = %T, want *InstancedMesh", out.Graph.Nodes[2])
	}
	icm, ok := inst.Material.(CustomMaterial)
	if !ok {
		t.Fatalf("inst material = %T, want CustomMaterial", inst.Material)
	}
	if icm.Uniforms["amount"] != 7.0 {
		t.Errorf("inst uniforms = %v, want amount=7", icm.Uniforms)
	}
	pts, ok := out.Graph.Nodes[3].(*Points)
	if !ok {
		t.Fatalf("pts = %T, want *Points", out.Graph.Nodes[3])
	}
	if pts.Material == nil || pts.Material.Uniforms["size"] != 42.0 {
		t.Errorf("pts uniforms = %v, want size=42", pts.Material)
	}

	// Spot keeps untouched channels; ambient untouched entirely.
	spot := out.Graph.Nodes[4].(*SpotLight)
	if spot.Intensity != 8 || spot.Range != 99 || spot.Color != "#00ff00" || spot.Position != (Vector3{X: 0, Y: 5, Z: 0}) {
		t.Errorf("spot = %+v, want intensity/range only", spot)
	}
	amb := out.Graph.Nodes[5].(*AmbientLight)
	if amb.Color != "#404040" || amb.Intensity != 0.1 {
		t.Errorf("amb = %+v, want unchanged", amb)
	}

	// Post params.
	bloom, ok := out.PostFX.Effects[0].(Bloom)
	if !ok {
		t.Fatalf("effect[0] = %T, want Bloom", out.PostFX.Effects[0])
	}
	if bloom.Threshold != 0.9 || bloom.Strength != 2 || bloom.Radius != 0.2 {
		t.Errorf("bloom = %+v, want threshold/strength from look, radius kept", bloom)
	}
	tm, ok := out.PostFX.Effects[1].(Tonemap)
	if !ok {
		t.Fatalf("effect[1] = %T, want Tonemap", out.PostFX.Effects[1])
	}
	if tm.Exposure != 1.5 || tm.Contrast != 0.8 || tm.Mode != TonemapACES {
		t.Errorf("tonemap = %+v, want exposure/contrast from look, mode kept", tm)
	}
	// Custom post uniforms merged.
	cp, ok := out.PostFX.Effects[2].(CustomPost)
	if !ok {
		t.Fatalf("effect[2] = %T, want CustomPost", out.PostFX.Effects[2])
	}
	if cp.Uniforms["warmth"] != 0.7 || cp.Uniforms["keep"] != true || cp.Uniforms["extra"] != "x" {
		t.Errorf("custom post uniforms = %v, want warmth=0.7 keep=true extra=x", cp.Uniforms)
	}
	vig, ok := out.PostFX.Effects[3].(Vignette)
	if !ok {
		t.Fatalf("effect[3] = %T, want Vignette", out.PostFX.Effects[3])
	}
	if vig.Intensity != 0.8 {
		t.Errorf("vignette intensity = %v, want 0.8", vig.Intensity)
	}

	// Immutability: base must be completely unchanged.
	baseSun := base.Graph.Nodes[0].(*DirectionalLight)
	if baseSun.Color != "#ffffff" || baseSun.Intensity != 1 {
		t.Errorf("base sun mutated: %+v", baseSun)
	}
	if base.Environment.AmbientColor != "#101010" || base.Environment.Exposure != 1 {
		t.Errorf("base environment mutated: %+v", base.Environment)
	}
	bg := vlFindGroup(t, base)
	baseMesh := bg.Children[2].(*Mesh)
	baseCM := baseMesh.Material.(*CustomMaterial)
	if baseCM.Uniforms["roughness"] != 0.3 {
		t.Errorf("base mesh uniforms mutated: %v", baseCM.Uniforms)
	}
	if _, present := baseCM.Uniforms["objectFlag"]; present {
		t.Errorf("base mesh uniforms gained objectFlag: %v", baseCM.Uniforms)
	}
	baseBloom := base.PostFX.Effects[0].(Bloom)
	if baseBloom.Threshold != 0.1 {
		t.Errorf("base bloom mutated: %+v", baseBloom)
	}
	baseCP := base.PostFX.Effects[2].(CustomPost)
	if baseCP.Uniforms["warmth"] != 0.1 {
		t.Errorf("base custom post mutated: %v", baseCP.Uniforms)
	}
	if out.Graph.Nodes[0] == base.Graph.Nodes[0] {
		t.Errorf("applied props alias base sun node")
	}
	// Mutating the result must not leak into base.
	cm.Uniforms["roughness"] = 123.0
	if baseCM.Uniforms["roughness"] != 0.3 {
		t.Errorf("mutating result leaked into base: %v", baseCM.Uniforms)
	}
}

func vlLookA() VisualLook {
	return VisualLook{
		Environment: &Environment{
			AmbientColor:     "#000000",
			AmbientIntensity: 0,
			Exposure:         1,
			FogColor:         "#000000",
			FogDensity:       0,
		},
		Lights: map[string]LightLook{
			"sun": {Color: "#000000", Intensity: vlF(1), Position: vlVec3(0, 0, 0), Range: vlF(10)},
		},
		PostParams: map[string]map[string]float64{
			PostEffectKindBloom: {"threshold": 0, "strength": 1},
		},
		MaterialUniforms: map[string]map[string]any{
			"mesh1": {"mix": []float64{0, 10}, "tint": "#102030", "scalar": 2.0},
		},
		PostUniforms: map[string]map[string]any{
			"grade": {"level": 0.0},
		},
	}
}

func vlLookB() VisualLook {
	return VisualLook{
		Environment: &Environment{
			AmbientColor:     "#ffffff",
			AmbientIntensity: 2,
			Exposure:         3,
			FogColor:         "#ffffff",
			FogDensity:       1,
		},
		Lights: map[string]LightLook{
			"sun":  {Color: "#ffffff", Intensity: vlF(3), Position: vlVec3(10, 20, 30), Range: vlF(30)},
			"moon": {Color: "#808080", Intensity: vlF(9)},
		},
		PostParams: map[string]map[string]float64{
			PostEffectKindBloom:    {"threshold": 1, "strength": 3},
			PostEffectKindVignette: {"intensity": 4},
		},
		MaterialUniforms: map[string]map[string]any{
			"mesh1": {"mix": []float64{10, 30}, "tint": "#304050", "scalar": 6.0},
		},
		PostUniforms: map[string]map[string]any{
			"grade": {"level": 10.0},
		},
	}
}

func TestVisualLookInterpolate(t *testing.T) {
	a, b := vlLookA(), vlLookB()

	// t=0 -> a exactly.
	at0 := InterpolateVisualLook(a, b, 0)
	if at0.Environment == nil || at0.Environment.AmbientColor != "#000000" || at0.Environment.Exposure != 1 {
		t.Errorf("t=0 environment = %+v, want a", at0.Environment)
	}
	if got := at0.Lights["sun"].Intensity; got == nil || *got != 1 {
		t.Errorf("t=0 sun intensity = %v, want 1", got)
	}
	if mix, ok := at0.MaterialUniforms["mesh1"]["mix"].([]float64); !ok || len(mix) != 2 || mix[0] != 0 || mix[1] != 10 {
		t.Errorf("t=0 mix = %v, want [0 10]", at0.MaterialUniforms["mesh1"]["mix"])
	}
	// Clamped below 0.
	below := InterpolateVisualLook(a, b, -3)
	if below.Environment.Exposure != 1 {
		t.Errorf("t=-3 exposure = %v, want clamped to a (1)", below.Environment.Exposure)
	}
	// Mutating the t=0 copy must not mutate a.
	at0.MaterialUniforms["mesh1"]["mix"].([]float64)[0] = 999
	if a.MaterialUniforms["mesh1"]["mix"].([]float64)[0] != 0 {
		t.Errorf("endpoint copy aliases input a")
	}

	// t=1 -> b exactly.
	at1 := InterpolateVisualLook(a, b, 1)
	if at1.Environment.AmbientColor != "#ffffff" || at1.Environment.Exposure != 3 {
		t.Errorf("t=1 environment = %+v, want b", at1.Environment)
	}
	if got := at1.Lights["sun"].Intensity; got == nil || *got != 3 {
		t.Errorf("t=1 sun intensity = %v, want 3", got)
	}
	if mix := at1.MaterialUniforms["mesh1"]["mix"].([]float64); mix[0] != 10 || mix[1] != 30 {
		t.Errorf("t=1 mix = %v, want [10 30]", mix)
	}
	above := InterpolateVisualLook(a, b, 7)
	if above.Environment.Exposure != 3 {
		t.Errorf("t=7 exposure = %v, want clamped to b (3)", above.Environment.Exposure)
	}

	// Midpoint.
	mid := InterpolateVisualLook(a, b, 0.5)
	if mid.Environment.AmbientColor != "#808080" {
		t.Errorf("mid ambient = %q, want #808080 (hex lerp)", mid.Environment.AmbientColor)
	}
	if math.Abs(float64(mid.Environment.AmbientIntensity)-1) > 1e-9 || mid.Environment.Exposure != 2 || mid.Environment.FogDensity != 0.5 {
		t.Errorf("mid environment numerics = %+v, want ambientIntensity=1 exposure=2 fogDensity=0.5", mid.Environment)
	}
	sun := mid.Lights["sun"]
	if sun.Color != "#808080" {
		t.Errorf("mid sun color = %q, want #808080", sun.Color)
	}
	if sun.Intensity == nil || *sun.Intensity != 2 {
		t.Errorf("mid sun intensity = %v, want 2", sun.Intensity)
	}
	if sun.Position == nil || *sun.Position != (Vector3{X: 5, Y: 10, Z: 15}) {
		t.Errorf("mid sun position = %v, want (5,10,15)", sun.Position)
	}
	if sun.Range == nil || *sun.Range != 20 {
		t.Errorf("mid sun range = %v, want 20", sun.Range)
	}
	// One-sided light carried over unchanged.
	if moon, ok := mid.Lights["moon"]; !ok || moon.Color != "#808080" || moon.Intensity == nil || *moon.Intensity != 9 {
		t.Errorf("mid moon = %+v (present %v), want b-only light", mid.Lights["moon"], ok)
	}
	bloom := mid.PostParams[PostEffectKindBloom]
	if bloom["threshold"] != 0.5 || bloom["strength"] != 2 {
		t.Errorf("mid bloom = %v, want threshold=0.5 strength=2", bloom)
	}
	// One-sided post param kind carried over.
	if vig := mid.PostParams[PostEffectKindVignette]; vig["intensity"] != 4 {
		t.Errorf("mid vignette = %v, want intensity=4 from b", vig)
	}
	mix := mid.MaterialUniforms["mesh1"]["mix"].([]float64)
	if mix[0] != 5 || mix[1] != 20 {
		t.Errorf("mid mix slice = %v, want [5 20]", mix)
	}
	if tint := mid.MaterialUniforms["mesh1"]["tint"]; tint != "#203040" {
		t.Errorf("mid tint = %v, want #203040 (hex lerp)", tint)
	}
	if scalar := mid.MaterialUniforms["mesh1"]["scalar"]; scalar != 4.0 {
		t.Errorf("mid scalar = %v, want 4", scalar)
	}
	if level := mid.PostUniforms["grade"]["level"]; level != 5.0 {
		t.Errorf("mid post level = %v, want 5", level)
	}
}

func vlCommandDataMap(t *testing.T, cmd Command) map[string]any {
	t.Helper()
	v := reflect.ValueOf(cmd.Data)
	if !v.IsValid() || v.Kind() != reflect.Map {
		t.Fatalf("command data = %T (%v), want a map patch", cmd.Data, cmd.Data)
	}
	out := make(map[string]any, v.Len())
	iter := v.MapRange()
	for iter.Next() {
		out[iter.Key().String()] = iter.Value().Interface()
	}
	return out
}

func TestVisualLookTransitionCommands(t *testing.T) {
	look := VisualLook{
		Environment: &Environment{AmbientColor: "#202020", Exposure: 2, ToneMapping: "aces"},
		Lights: map[string]LightLook{
			"sun":  {Color: "#ffd700", Intensity: vlF(3), Direction: vlVec3(1, 0, 0)},
			"lamp": {Intensity: vlF(5), Position: vlVec3(9, 8, 7), Range: vlF(20)},
			"hemi": {Color: "#ddeeff", GroundColor: "#445566"},
		},
		PostParams: map[string]map[string]float64{
			PostEffectKindBloom:   {"threshold": 0.9},
			PostEffectKindTonemap: {"exposure": 1.5},
		},
		PostUniforms: map[string]map[string]any{
			"grade": {"warmth": 0.7},
		},
		MaterialUniforms: map[string]map[string]any{
			"mesh1": {"roughness": 0.9},
		},
		ObjectUniforms: map[string]map[string]any{
			"mesh1": {"objectFlag": true},
		},
	}

	cmds, err := look.TransitionCommands()
	if err != nil {
		t.Fatalf("TransitionCommands: %v", err)
	}
	if len(cmds) == 0 {
		t.Fatalf("TransitionCommands returned no commands")
	}

	// Determinism: a second call must produce identical commands.
	cmds2, err := look.TransitionCommands()
	if err != nil {
		t.Fatalf("TransitionCommands again: %v", err)
	}
	if !reflect.DeepEqual(cmds, cmds2) {
		t.Errorf("TransitionCommands not deterministic:\nfirst:  %#v\nsecond: %#v", cmds, cmds2)
	}

	// Light commands appear in sorted ID order with expected patch keys.
	var lightIDs []string
	patches := map[string]map[string]any{}
	for _, cmd := range cmds {
		if cmd.Kind == CommandSetLight {
			lightIDs = append(lightIDs, cmd.ObjectID)
			patches[cmd.ObjectID] = vlCommandDataMap(t, cmd)
		}
	}
	if !reflect.DeepEqual(lightIDs, []string{"hemi", "lamp", "sun"}) {
		t.Errorf("light command order = %v, want [hemi lamp sun]", lightIDs)
	}
	if patches["sun"]["color"] != "#ffd700" || patches["sun"]["intensity"] != 3.0 {
		t.Errorf("sun patch = %v, want color/intensity", patches["sun"])
	}
	if patches["sun"]["directionX"] != 1.0 || patches["sun"]["directionY"] != 0.0 || patches["sun"]["directionZ"] != 0.0 {
		t.Errorf("sun direction patch = %v, want directionX/Y/Z", patches["sun"])
	}
	if patches["lamp"]["x"] != 9.0 || patches["lamp"]["y"] != 8.0 || patches["lamp"]["z"] != 7.0 || patches["lamp"]["range"] != 20.0 {
		t.Errorf("lamp patch = %v, want x/y/z/range", patches["lamp"])
	}
	if patches["hemi"]["color"] != "#ddeeff" || patches["hemi"]["groundColor"] != "#445566" {
		t.Errorf("hemi patch = %v, want color/groundColor", patches["hemi"])
	}
	// DirectionalLight must not receive position keys.
	if _, present := patches["sun"]["x"]; present {
		t.Errorf("sun patch unexpectedly contains position: %v", patches["sun"])
	}

	// Empty look -> no commands, no error.
	empty, err := VisualLook{}.TransitionCommands()
	if err != nil || len(empty) != 0 {
		t.Errorf("empty look commands = %v, %v; want none", empty, err)
	}
}

func TestVisualLookTransitionCommandsErrors(t *testing.T) {
	cases := []struct {
		name string
		look VisualLook
	}{
		{"unknown post kind", VisualLook{PostParams: map[string]map[string]float64{"bogusKind": {"x": 1}}}},
		{"bogus post param", VisualLook{PostParams: map[string]map[string]float64{PostEffectKindBloom: {"nope": 1}}}},
		{"empty light id", VisualLook{Lights: map[string]LightLook{"": {Color: "#ffffff"}}}},
		{"empty object uniform id", VisualLook{ObjectUniforms: map[string]map[string]any{"": {"a": 1.0}}}},
		{"empty material uniform id", VisualLook{MaterialUniforms: map[string]map[string]any{"": {"a": 1.0}}}},
		{"empty post uniform name", VisualLook{PostUniforms: map[string]map[string]any{"": {"a": 1.0}}}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			cmds, err := tc.look.TransitionCommands()
			if err == nil {
				t.Errorf("expected error, got commands %v", cmds)
			}
			if cmds != nil {
				t.Errorf("commands on error = %v, want nil", cmds)
			}
		})
	}
}

func TestVisualLookCommandTransitionCoalescesUniforms(t *testing.T) {
	from := VisualLook{
		ObjectUniforms: map[string]map[string]any{
			"zeta":  {"amount": 0.0},
			"alpha": {"amount": 0.0},
		},
		MaterialUniforms: map[string]map[string]any{
			"zmat": {"amount": 100.0},
			"amat": {"amount": 100.0},
		},
	}
	to := VisualLook{
		ObjectUniforms: map[string]map[string]any{
			"zeta":  {"amount": 10.0},
			"alpha": {"amount": 10.0},
		},
		MaterialUniforms: map[string]map[string]any{
			"zmat": {"amount": 200.0},
			"amat": {"amount": 200.0},
		},
	}

	transition, err := from.CommandTransition(to)
	if err != nil {
		t.Fatalf("CommandTransition: %v", err)
	}
	// Both poses must contain exactly one coalesced PatchUniforms command,
	// with object patches (sorted by ID) before material patches (sorted
	// by ID): two separate kind-19 commands would collide on key "19:".
	wantTargets := []UniformTargetKind{UniformTargetObject, UniformTargetObject, UniformTargetMaterial, UniformTargetMaterial}
	wantIDs := []string{"alpha", "zeta", "amat", "zmat"}
	for label, cmds := range map[string][]Command{"from": transition.From, "to": transition.To} {
		var patchCmds []Command
		for _, cmd := range cmds {
			if cmd.Kind == CommandPatchUniforms {
				patchCmds = append(patchCmds, cmd)
			}
		}
		if len(patchCmds) != 1 {
			t.Fatalf("%s: PatchUniforms commands = %d, want exactly 1 (%+v)", label, len(patchCmds), cmds)
		}
		patches, ok := patchCmds[0].Data.(map[string]any)["patches"].([]UniformPatch)
		if !ok {
			t.Fatalf("%s: patches = %T, want []UniformPatch", label, patchCmds[0].Data.(map[string]any)["patches"])
		}
		if len(patches) != len(wantIDs) {
			t.Fatalf("%s: patches = %d, want %d", label, len(patches), len(wantIDs))
		}
		for i, p := range patches {
			if p.Target != wantTargets[i] || p.ID != wantIDs[i] {
				t.Errorf("%s: patch[%d] = %s/%s, want %s/%s", label, i, p.Target, p.ID, wantTargets[i], wantIDs[i])
			}
		}
	}

	player, err := transition.Prepare()
	if err != nil {
		t.Fatalf("Prepare: %v", err)
	}
	mid, err := player.Sample(0.5)
	if err != nil {
		t.Fatalf("Sample(0.5): %v", err)
	}
	var sampled []Command
	for _, cmd := range mid {
		if cmd.Kind == CommandPatchUniforms {
			sampled = append(sampled, cmd)
		}
	}
	if len(sampled) != 1 {
		t.Fatalf("sampled PatchUniforms commands = %d, want 1: %+v", len(sampled), mid)
	}
	// After the JSON round-trip in Prepare, patches are []any of maps.
	patches, ok := sampled[0].Data.(map[string]any)["patches"].([]any)
	if !ok || len(patches) != len(wantIDs) {
		t.Fatalf("sampled patches = %v, want %d patches (none dropped)", sampled[0].Data, len(wantIDs))
	}
	wantAmounts := []float64{5, 5, 150, 150}
	for i, raw := range patches {
		patch, ok := raw.(map[string]any)
		if !ok {
			t.Fatalf("sampled patch[%d] = %T, want map", i, raw)
		}
		if patch["target"] != string(wantTargets[i]) || patch["id"] != wantIDs[i] {
			t.Errorf("sampled patch[%d] = %v/%v, want %s/%s", i, patch["target"], patch["id"], wantTargets[i], wantIDs[i])
		}
		uniforms, ok := patch["uniforms"].(map[string]any)
		if !ok {
			t.Fatalf("sampled patch[%d] uniforms = %T, want map", i, patch["uniforms"])
		}
		if uniforms["amount"] != wantAmounts[i] {
			t.Errorf("sampled patch[%d] (%s) amount = %v, want %v", i, wantIDs[i], uniforms["amount"], wantAmounts[i])
		}
	}

	// Errors from either endpoint propagate.
	bad := VisualLook{ObjectUniforms: map[string]map[string]any{"": {"a": 1.0}}}
	if _, err := from.CommandTransition(bad); err == nil {
		t.Error("CommandTransition to invalid look: expected error")
	}
	if _, err := bad.CommandTransition(to); err == nil {
		t.Error("CommandTransition from invalid look: expected error")
	}
}

func TestVisualLookLerp(t *testing.T) {
	a, b := vlLookA(), vlLookB()
	mid := a.Lerp(b, 0.5)
	if mid.Environment.AmbientColor != "#808080" || mid.Environment.Exposure != 2 {
		t.Errorf("Lerp(0.5) environment = %+v, want #808080/exposure 2", mid.Environment)
	}
	if sun := mid.Lights["sun"]; sun.Color != "#808080" || sun.Intensity == nil || *sun.Intensity != 2 {
		t.Errorf("Lerp(0.5) sun = %+v, want #808080/intensity 2", sun)
	}
	if at0 := a.Lerp(b, 0); at0.Environment.Exposure != 1 || at0.Lights["sun"].Color != "#000000" {
		t.Errorf("Lerp(0) = %+v, want a", at0.Environment)
	}
	if at1 := a.Lerp(b, 1); at1.Environment.Exposure != 3 || at1.Lights["sun"].Color != "#ffffff" {
		t.Errorf("Lerp(1) = %+v, want b", at1.Environment)
	}
	if clamped := a.Lerp(b, 7); clamped.Environment.Exposure != 3 {
		t.Errorf("Lerp(7) exposure = %v, want clamped to b", clamped.Environment.Exposure)
	}
	if !reflect.DeepEqual(mid, InterpolateVisualLook(a, b, 0.5)) {
		t.Errorf("Lerp(0.5) != InterpolateVisualLook(a, b, 0.5)")
	}
}

func TestVisualLookHexColorInterpolation(t *testing.T) {
	cases := []struct {
		name string
		a, b string
		t    float64
		want string
	}{
		{"rrggbb unchanged", "#000000", "#ffffff", 0.5, "#808080"},
		{"rgb both", "#000", "#fff", 0.5, "#808080"},
		{"rgb uppercase", "#FFF", "#000", 0.5, "#808080"},
		{"rgb to rrggbb opaque", "#000", "#ffffff", 0.5, "#808080"},
		{"rgba both", "#0000", "#ffff", 0.5, "#80808080"},
		{"rrggbbaa both", "#00000000", "#ffffffff", 0.5, "#80808080"},
		{"rgb to rrggbbaa alpha", "#000", "#ffffff00", 0.5, "#80808080"},
		{"rrggbbaa to rgb alpha", "#00000000", "#fff", 0.5, "#80808080"},
		{"rgba nibble duplicated", "#f008", "#0008", 0.5, "#80000088"},
		{"quarter rgb", "#102030", "#405060", 0.25, "#1c2c3c"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got, ok := vlLerpHexColor(tc.a, tc.b, tc.t); !ok || got != tc.want {
				t.Errorf("vlLerpHexColor(%q, %q, %v) = %q, %v; want %q", tc.a, tc.b, tc.t, got, ok, tc.want)
			}
			lookA := VisualLook{Lights: map[string]LightLook{"sun": {Color: tc.a}}}
			lookB := VisualLook{Lights: map[string]LightLook{"sun": {Color: tc.b}}}
			if got := lookA.Lerp(lookB, tc.t).Lights["sun"].Color; got != tc.want {
				t.Errorf("Lerp light color %q/%q = %q, want %q", tc.a, tc.b, got, tc.want)
			}
		})
	}
	if _, ok := vlLerpHexColor("#12", "#ffffff", 0.5); ok {
		t.Errorf("vlLerpHexColor invalid length: expected !ok")
	}
	if _, ok := vlLerpHexColor("#gggggg", "#ffffff", 0.5); ok {
		t.Errorf("vlLerpHexColor invalid digits: expected !ok")
	}
	// Invalid colours step at t=0.5 through the public interpolation path.
	bad := VisualLook{Lights: map[string]LightLook{"sun": {Color: "#12"}}}
	good := VisualLook{Lights: map[string]LightLook{"sun": {Color: "#ffffff"}}}
	if got := bad.Lerp(good, 0.25).Lights["sun"].Color; got != "#12" {
		t.Errorf("invalid color before midpoint = %q, want #12", got)
	}
	if got := bad.Lerp(good, 0.5).Lights["sun"].Color; got != "#ffffff" {
		t.Errorf("invalid color at midpoint = %q, want #ffffff", got)
	}
}
