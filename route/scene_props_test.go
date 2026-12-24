package route

import (
	"encoding/json"
	"math"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"

	"m31labs.dev/gosx"
	"m31labs.dev/gosx/engine"
	"m31labs.dev/gosx/internal/sceneprobe"
	"m31labs.dev/gosx/motion"
	"m31labs.dev/gosx/scene"
)

func TestScene3DTypedPropsRetainSceneWhenAddingChildren(t *testing.T) {
	path := filepath.Join(t.TempDir(), "page.gsx")
	source := `package docs
func Page() Node {
 return <Scene3D {...data.scene}>
  <Mesh id="child" />
 </Scene3D>
}
`
	if err := os.WriteFile(path, []byte(source), 0600); err != nil {
		t.Fatal(err)
	}
	ctx := &RouteContext{Data: map[string]any{"scene": scene.Props{Graph: scene.NewGraph(scene.Mesh{ID: "typed", Geometry: scene.BoxGeometry{}})}}}
	if _, err := DefaultFileRenderer(ctx, FilePage{FilePath: path, Pattern: "/"}); err != nil {
		t.Fatal(err)
	}
	head := gosx.RenderHTML(ctx.Runtime().Head())
	for _, id := range []string{`"id":"typed"`, `"id":"child"`} {
		if !strings.Contains(head, id) {
			t.Fatalf("missing %s after merge", id)
		}
	}
}

func TestScene3DTypedMergeTargetsRetainUntouchedFields(t *testing.T) {
	path := filepath.Join(t.TempDir(), "page.gsx")
	source := `package docs
func Page() Node {
 return <Scene3D {...data.scene}>
  <Camera z={7} />
  <Environment fogDensity={0.02} />
  <PointLight id="child-light" intensity={2} />
  <PostFX.Vignette intensity={0.3} />
 </Scene3D>
}
`
	if err := os.WriteFile(path, []byte(source), 0600); err != nil {
		t.Fatal(err)
	}
	camera := scene.IRCamera{Kind: "perspective", X: 1, Y: 2, Z: 5, RotationX: 0.1, RotationY: 0.2, RotationZ: 0.3, FOV: 54, PortraitFOV: 48, Near: 0.1, Far: 96, TransitionMS: 250}
	light := scene.LightIR{ID: "typed-light", Kind: "directional", Color: "#abcdef", Intensity: 0.8}
	effect := scene.BloomIR{Threshold: 0.7, Strength: 0.4, Radius: 3}
	environment := scene.EnvironmentIR{AmbientColor: "#123456", AmbientIntensity: 0.5, FogColor: "#654321", FogDensity: 0.01, EnvMap: "/sky.hdr", Exposure: 1.2}
	wireObject := func(value any) map[string]any {
		t.Helper()
		raw, err := json.Marshal(value)
		if err != nil {
			t.Fatal(err)
		}
		var fields map[string]any
		if err := json.Unmarshal(raw, &fields); err != nil {
			t.Fatal(err)
		}
		return fields
	}
	for _, shape := range []string{"typed-fields", "typed-scene", "raw-scene"} {
		t.Run(shape, func(t *testing.T) {
			var sceneValue any = map[string]any{"environment": environment, "lights": []scene.LightIR{light}, "postEffects": []scene.PostEffectIR{effect}}
			if shape != "typed-fields" {
				sceneValue = scene.SceneIR{Environment: environment, Lights: []scene.LightIR{light}, PostEffects: []scene.PostEffectIR{effect}}
				if shape == "raw-scene" {
					raw, err := json.Marshal(sceneValue)
					if err != nil {
						t.Fatal(err)
					}
					sceneValue = json.RawMessage(raw)
				}
			}
			ctx := &RouteContext{Data: map[string]any{"scene": map[string]any{"camera": camera, "scene": sceneValue}}}
			if _, err := DefaultFileRenderer(ctx, FilePage{FilePath: path, Pattern: "/"}); err != nil {
				t.Fatal(err)
			}
			head := gosx.RenderHTML(ctx.Runtime().Head())
			_, tail, ok := strings.Cut(head, `<script id="gosx-manifest"`)
			if !ok {
				t.Fatal("missing engine manifest")
			}
			_, manifest, _ := strings.Cut(tail, ">")
			manifest, _, _ = strings.Cut(manifest, "</script>")
			var entries struct {
				Engines []struct{ Props json.RawMessage }
			}
			if err := json.Unmarshal([]byte(manifest), &entries); err != nil {
				t.Fatal(err)
			}
			if len(entries.Engines) != 1 {
				t.Fatalf("engines = %d, want 1", len(entries.Engines))
			}
			props := wireObject(entries.Engines[0].Props)
			wantCamera := wireObject(camera)
			wantCamera["z"] = float64(7)
			if !reflect.DeepEqual(props["camera"], wantCamera) {
				t.Errorf("camera = %#v, want %#v", props["camera"], wantCamera)
			}
			mergedScene := props["scene"].(map[string]any)
			wantEnvironment := wireObject(environment)
			wantEnvironment["fogDensity"] = 0.02
			if !reflect.DeepEqual(mergedScene["environment"], wantEnvironment) {
				t.Errorf("environment = %#v, want %#v", mergedScene["environment"], wantEnvironment)
			}
			for key, original := range map[string]any{"lights": light, "postEffects": effect} {
				records, _ := mergedScene[key].([]any)
				if len(records) != 2 || !reflect.DeepEqual(records[0], wireObject(original)) {
					t.Errorf("%s = %#v, want original record followed by child", key, records)
				}
			}
		})
	}
}

func TestScene3DProbeCapabilitiesTrimComputeKinds(t *testing.T) {
	path := filepath.Join(t.TempDir(), "page.gsx")
	if err := os.WriteFile(path, []byte(`package docs
func Page() Node {
 return <Scene3D capabilities="canvas" {...data.scene} />
}
`), 0600); err != nil {
		t.Fatal(err)
	}
	for _, kind := range []string{"compute-particles", " \tcompute-particles\n "} {
		for _, nested := range []bool{false, true} {
			props := map[string]any{"nodes": []map[string]any{{"kind": kind, "id": "  particles  "}}}
			if nested {
				props = map[string]any{"scene": props}
			}
			raw, err := json.Marshal(props)
			if err != nil {
				t.Fatal(err)
			}
			probe := sceneprobe.Decode(raw)
			if probe.Err != nil {
				t.Fatal(probe.Err)
			}
			legacy := validateScene3DCompilerCapabilities(raw, []engine.Capability{engine.CapCanvas})
			got := validateScene3DProbeCapabilities(probe, []engine.Capability{engine.CapCanvas})
			if legacy == nil || got == nil || got.Error() != legacy.Error() {
				t.Errorf("kind=%q nested=%v: probe error = %v, legacy = %v", kind, nested, got, legacy)
			}
			ctx := &RouteContext{Data: map[string]any{"scene": props}}
			if _, err := DefaultFileRenderer(ctx, FilePage{FilePath: path, Pattern: "/"}); err == nil || !strings.Contains(err.Error(), legacy.Error()) {
				t.Errorf("kind=%q nested=%v: route error = %v", kind, nested, err)
			}
		}
	}
}

// renderTypedSceneProps renders a page whose Scene3D receives typed
// scene.Props through a spread, the checked SSR path.
func renderTypedSceneProps(t *testing.T, props scene.Props) error {
	t.Helper()
	path := filepath.Join(t.TempDir(), "page.gsx")
	source := `package docs
func Page() Node {
 return <Scene3D {...data.scene} />
}
`
	if err := os.WriteFile(path, []byte(source), 0600); err != nil {
		t.Fatal(err)
	}
	ctx := &RouteContext{Data: map[string]any{"scene": props}}
	_, err := DefaultFileRenderer(ctx, FilePage{FilePath: path, Pattern: "/"})
	return err
}

func TestScene3DRouteReturnsErrorForNaNCoordinates(t *testing.T) {
	props := scene.Props{Graph: scene.NewGraph(scene.Mesh{
		ID: "hero", Geometry: scene.BoxGeometry{}, Position: scene.Vec3(math.NaN(), 0, 0),
	})}
	err := renderTypedSceneProps(t, props)
	if err == nil {
		t.Fatal("route rendering succeeded and lost the scene instead of returning the compile error")
	}
	if !strings.Contains(err.Error(), "finite") {
		t.Fatalf("route error = %q, want the finite-number compile error", err)
	}
}

func TestScene3DRouteReturnsErrorForCyclicGraph(t *testing.T) {
	group := &scene.Group{ID: "loop"}
	group.Children = []scene.Node{group}
	err := renderTypedSceneProps(t, scene.Props{Graph: scene.NewGraph(group)})
	if err == nil || !strings.Contains(err.Error(), "cycle") {
		t.Fatalf("route error = %v, want the cycle compile error", err)
	}
}

func TestScene3DRouteReturnsErrorForDuplicateIDs(t *testing.T) {
	props := scene.Props{Graph: scene.NewGraph(
		scene.Mesh{ID: "hero", Geometry: scene.BoxGeometry{}},
		scene.Mesh{ID: "hero", Geometry: scene.BoxGeometry{}},
	)}
	err := renderTypedSceneProps(t, props)
	if err == nil || !strings.Contains(err.Error(), "duplicate") {
		t.Fatalf("route error = %v, want the duplicate-ID compile error", err)
	}
}

// --- Review round 2 (S3D-01.r1) regression tests ---

func renderScene3DSource(t *testing.T, source string, data map[string]any) error {
	t.Helper()
	path := filepath.Join(t.TempDir(), "page.gsx")
	if err := os.WriteFile(path, []byte(source), 0600); err != nil {
		t.Fatal(err)
	}
	ctx := &RouteContext{Data: data}
	_, err := DefaultFileRenderer(ctx, FilePage{FilePath: path, Pattern: "/"})
	return err
}

func validTypedSceneProps() scene.Props {
	return scene.Props{Graph: scene.NewGraph(scene.Mesh{ID: "hero", Geometry: scene.BoxGeometry{}})}
}

func TestScene3DRouteReturnsErrorForNaNOverrideAfterValidSpread(t *testing.T) {
	err := renderScene3DSource(t, `package docs
func Page() Node {
 return <Scene3D {...data.scene} maxFPS={data.rate} />
}
`, map[string]any{"scene": validTypedSceneProps(), "rate": math.NaN()})
	if err == nil || !strings.Contains(err.Error(), "NaN") {
		t.Fatalf("route error = %v, want final-serialization error naming NaN", err)
	}
}

func TestScene3DRouteReturnsErrorForUnserializableOverride(t *testing.T) {
	err := renderScene3DSource(t, `package docs
func Page() Node {
 return <Scene3D {...data.scene} maxFPS={data.bad} />
}
`, map[string]any{"scene": validTypedSceneProps(), "bad": make(chan int)})
	if err == nil || !strings.Contains(err.Error(), "serialization") {
		t.Fatalf("route error = %v, want final-serialization error", err)
	}
}

func TestScene3DWrappedForwardingPreservesCheckedErrors(t *testing.T) {
	source := `package docs
func Viewer() Node {
 return <Scene3D {...props} />
}
func Page() Node {
 return <Viewer {...data.scene} />
}
`
	bad := scene.Props{Graph: scene.NewGraph(scene.Mesh{
		ID: "hero", Geometry: scene.BoxGeometry{}, Position: scene.Vec3(math.NaN(), 0, 0),
	})}
	err := renderScene3DSource(t, source, map[string]any{"scene": bad})
	if err == nil || !strings.Contains(err.Error(), "finite") {
		t.Fatalf("forwarded invalid scene error = %v, want the finite-number compile error", err)
	}
	err = renderScene3DSource(t, source, map[string]any{"scene": validTypedSceneProps()})
	if err != nil {
		t.Fatalf("forwarded valid scene rejected: %v", err)
	}
}

func TestScene3DComposableChildDuplicateID(t *testing.T) {
	err := renderScene3DSource(t, `package docs
func Page() Node {
 return <Scene3D {...data.scene}>
  <Mesh id="hero" />
 </Scene3D>
}
`, map[string]any{"scene": validTypedSceneProps()})
	if err == nil || !strings.Contains(err.Error(), "duplicate") || !strings.Contains(err.Error(), "hero") {
		t.Fatalf("route error = %v, want duplicate hero id error", err)
	}
}

func TestScene3DRouteTypedNilPropsNoPanic(t *testing.T) {
	err := renderScene3DSource(t, `package docs
func Page() Node {
 return <Scene3D {...data.scene} />
}
`, map[string]any{"scene": (*scene.Props)(nil)})
	if err == nil || !strings.Contains(err.Error(), "typed nil") {
		t.Fatalf("route error = %v, want typed-nil provider error without panic", err)
	}
}

type countingCheckedSpread struct {
	calls *int
	props map[string]any
}

func (c *countingCheckedSpread) CheckedSpreadProps() (map[string]any, error) {
	*c.calls++
	out := make(map[string]any, len(c.props))
	for k, v := range c.props {
		out[k] = v
	}
	return out, nil
}

func TestScene3DSpreadEvaluatedOncePerComponent(t *testing.T) {
	calls := 0
	provider := &countingCheckedSpread{calls: &calls, props: map[string]any{
		"scene": json.RawMessage(`{"objects":[{"id":"hero"}]}`),
	}}
	err := renderScene3DSource(t, `package docs
func Page() Node {
 return <Scene3D {...data.scene} />
}
`, map[string]any{"scene": provider})
	if err != nil {
		t.Fatal(err)
	}
	if calls != 1 {
		t.Fatalf("CheckedSpreadProps calls = %d, want exactly 1 per component render", calls)
	}
}

func renderScene3DManifest(t *testing.T, source string, data map[string]any, module FileModule) (scene.SceneIR, error) {
	t.Helper()
	var result scene.SceneIR
	err := decodeScene3DManifest(t, source, data, module, &result)
	return result, err
}

func decodeScene3DManifest(t *testing.T, source string, data map[string]any, module FileModule, dst any) error {
	t.Helper()
	var props struct{ Scene json.RawMessage }
	if err := decodeScene3DEngineProps(t, source, data, module, &props); err != nil {
		return err
	}
	return json.Unmarshal(props.Scene, dst)
}

func decodeScene3DEngineProps(t *testing.T, source string, data map[string]any, module FileModule, dst any) error {
	t.Helper()
	path := filepath.Join(t.TempDir(), "page.gsx")
	if err := os.WriteFile(path, []byte(source), 0600); err != nil {
		t.Fatal(err)
	}
	ctx := &RouteContext{Data: data}
	if _, err := renderFilePage(ctx, FilePage{FilePath: path, Pattern: "/"}, module, nil); err != nil {
		return err
	}
	head := gosx.RenderHTML(ctx.Runtime().Head())
	_, tail, ok := strings.Cut(head, `<script id="gosx-manifest"`)
	if !ok {
		t.Fatal("missing engine manifest")
	}
	_, manifest, _ := strings.Cut(tail, ">")
	manifest, _, _ = strings.Cut(manifest, "</script>")
	var entries struct {
		Engines []struct {
			Props json.RawMessage
		}
	}
	if err := json.Unmarshal([]byte(manifest), &entries); err != nil {
		t.Fatal(err)
	}
	if len(entries.Engines) != 1 {
		t.Fatalf("engines = %d, want 1", len(entries.Engines))
	}
	return json.Unmarshal(entries.Engines[0].Props, dst)
}

func TestScene3DEmptyMaps(t *testing.T) {
	type props struct {
		Camera scene.IRCamera
		Scene  *scene.SceneIR
	}
	for _, tc := range []struct {
		name, markup string
		check        func(props) bool
	}{
		{"scene", `<Scene3D scene={data.empty} />`, func(p props) bool {
			return p.Scene != nil && len(p.Scene.Objects) == 0
		}},
		{"mesh", `<Scene3D scene={data.empty}><Mesh id="hero" /></Scene3D>`, func(p props) bool {
			return p.Scene != nil && len(p.Scene.Objects) == 1 && p.Scene.Objects[0].ID == "hero"
		}},
		{"camera", `<Scene3D camera={data.empty}><Camera z={7} /></Scene3D>`, func(p props) bool {
			return p.Camera.Z == 7
		}},
		{"environment", `<Scene3D scene={data.base}><Environment fogDensity={0.02} /></Scene3D>`, func(p props) bool {
			return p.Scene != nil && p.Scene.Environment.FogDensity == 0.02
		}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			source := "package docs\nfunc Page() Node {\n return " + tc.markup + "\n}\n"
			data := map[string]any{"empty": map[string]any{}, "base": map[string]any{"environment": map[string]any{}}}
			var got props
			if err := decodeScene3DEngineProps(t, source, data, FileModule{}, &got); err != nil {
				t.Fatal(err)
			}
			if !tc.check(got) {
				t.Fatalf("unexpected manifest for %s: camera=%+v scene=%+v", tc.markup, got.Camera, got.Scene)
			}
		})
	}
}

func TestScene3DForwardingScope(t *testing.T) {
	bad := scene.Props{MaxFPS: math.NaN()}
	module := FileModule{Bindings: func(*RouteContext, FilePage, any) FileTemplateBindings {
		return FileTemplateBindings{Values: map[string]any{"provided": bad}}
	}}
	const nested = `package docs
func Viewer() Node {
 return <Scene3D {...props} />
}
func Wrapper() Node {
 return <Viewer {...props} />
}
func Page() Node {
 return <Wrapper {...provided} />
}
`
	if _, err := renderScene3DManifest(t, nested, nil, module); err == nil || !strings.Contains(err.Error(), "finite") {
		t.Errorf("bound nested wrapper lost spread failure: %v", err)
	}
	const unrelated = `package docs
func Caption() Node {
 return <span>label</span>
}
func Page() Node {
 return <div><Caption {...data.bad} /><Scene3D {...data.good} /></div>
}
`
	ir, err := renderScene3DManifest(t, unrelated, map[string]any{"bad": bad, "good": validTypedSceneProps()}, FileModule{})
	if err != nil || len(ir.Objects) != 1 || ir.Objects[0].ID != "hero" {
		t.Errorf("unrelated sibling scene: %v, objects=%d", err, len(ir.Objects))
	}
}

func TestScene3DComposableEachSpreads(t *testing.T) {
	const source = `package docs
func Page() Node {
 return <Scene3D><Each of={data.items}><Mesh {...item} /></Each></Scene3D>
}
`
	for _, ids := range [][2]string{{"left", "right"}, {}} {
		calls := [2]int{}
		items := []any{
			&countingCheckedSpread{calls: &calls[0], props: map[string]any{"id": ids[0], "x": 1}},
			&countingCheckedSpread{calls: &calls[1], props: map[string]any{"id": ids[1], "x": 9}},
		}
		ir, err := renderScene3DManifest(t, source, map[string]any{"items": items}, FileModule{})
		if err != nil || len(ir.Objects) != 2 || ir.Objects[0].ID != ids[0] || ir.Objects[1].ID != ids[1] ||
			ir.Objects[0].X != 1 || ir.Objects[1].X != 9 || calls != [2]int{1, 1} {
			t.Errorf("ids %q: err=%v, calls=%v, count=%d, want independent x=1 and x=9", ids, err, calls, len(ir.Objects))
		}
	}
	items := []any{map[string]any{"x": 1}, scene.Props{MaxFPS: math.NaN()}}
	if err := renderScene3DSource(t, source, map[string]any{"items": items}); err == nil || !strings.Contains(err.Error(), "finite") {
		t.Errorf("second child failure: %v", err)
	}
}

func TestScene3DComposableMergeErrors(t *testing.T) {
	const source = `package docs
func Page() Node {
 return <Scene3D {...data.scene} scene={data.override}><Mesh id="child" /></Scene3D>
}
`
	for name, value := range map[string]any{
		"malformed":      json.RawMessage(`{"objects":[`),
		"unserializable": make(chan int),
		"wrong shape":    json.RawMessage(`[]`),
		"invalid record": json.RawMessage(`{"objects":[42]}`),
		"bad collection": map[string]any{"objects": make(chan int)},
	} {
		t.Run(name, func(t *testing.T) {
			err := renderScene3DSource(t, source, map[string]any{"scene": validTypedSceneProps(), "override": value})
			if err == nil || !strings.Contains(err.Error(), "scene") {
				t.Errorf("expected scene merge error, got %v", err)
			}
		})
	}
}

func TestScene3DComposableHTML(t *testing.T) {
	const source = `package docs
func Page() Node {
 return <Scene3D {...data.scene}><HTML id={data.id} html="second" /></Scene3D>
}
`
	data := map[string]any{"scene": scene.Props{Graph: scene.NewGraph(scene.HTML{ID: "typed", Markup: "first"})}, "id": "child"}
	ir, err := renderScene3DManifest(t, source, data, FileModule{})
	if err != nil || len(ir.HTML) != 2 || ir.HTML[0].ID != "typed" || ir.HTML[0].HTML != "first" || ir.HTML[1].ID != "child" || ir.HTML[1].HTML != "second" {
		t.Errorf("merged HTML = %+v, err=%v", ir.HTML, err)
	}
	data["id"] = "typed"
	if err := renderScene3DSource(t, source, data); err == nil || !strings.Contains(err.Error(), "duplicate") || !strings.Contains(err.Error(), "typed") {
		t.Errorf("HTML collision: %v", err)
	}
}

func BenchmarkScene3DRouteLargeGeometry(b *testing.B) {
	positions := make([]float64, 0, 256*9)
	for i := 0; i < 256; i++ {
		positions = append(positions, 0, 0, 0, 1, 0, 0, 0, 1, 0)
	}
	nodes := make([]scene.Node, 48)
	for i := range nodes {
		nodes[i] = scene.Mesh{Geometry: scene.BufferGeometry{Positions: positions}, Position: scene.Vec3(float64(i), 0, 0)}
	}
	data := map[string]any{"scene": scene.Props{Graph: scene.NewGraph(nodes...)}}
	for _, tc := range []struct{ name, child string }{{"typed", ""}, {"composable", `<Mesh id="added" />`}} {
		b.Run(tc.name, func(b *testing.B) {
			path := filepath.Join(b.TempDir(), "page.gsx")
			source := "package docs\nfunc Page() Node {\n return <Scene3D {...data.scene}>" + tc.child + "</Scene3D>\n}\n"
			if err := os.WriteFile(path, []byte(source), 0600); err != nil {
				b.Fatal(err)
			}
			page := FilePage{FilePath: path, Pattern: "/"}
			b.ReportAllocs()
			for b.Loop() {
				ctx := &RouteContext{Data: data}
				if _, err := DefaultFileRenderer(ctx, page); err != nil {
					b.Fatal(err)
				}
				if len(gosx.RenderHTML(ctx.Runtime().Head())) < len(nodes)*len(positions) {
					b.Fatal("missing geometry in manifest")
				}
			}
		})
	}
}

func TestScene3DOverrideDuplicateWithoutChildren(t *testing.T) {
	const source = `package docs
func Page() Node {
 return <Scene3D {...data.scene} scene={data.override} />
}
`
	override := json.RawMessage(`{"objects":[{"id":"hero"}],"html":[{"id":"hero"}]}`)
	err := renderScene3DSource(t, source, map[string]any{"scene": validTypedSceneProps(), "override": override})
	if err == nil || !strings.Contains(err.Error(), "duplicate") || !strings.Contains(err.Error(), "hero") {
		t.Fatalf("unchecked override collision: %v", err)
	}
}

func TestScene3DOverrideContainers(t *testing.T) {
	const source = `package docs
func Page() Node {
 return <Scene3D scene={data.override} />
}
`
	m := map[string]any{}
	m["again"] = m
	s := make([]any, 1)
	s[0] = s
	var deep any = 1
	for i := 0; i < 512; i++ {
		deep = []any{deep}
	}
	for name, value := range map[string]any{"map": m, "slice": s, "deep": deep} {
		t.Run(name, func(t *testing.T) {
			err := renderScene3DSource(t, source, map[string]any{"override": map[string]any{"nested": value}})
			if err == nil || !strings.Contains(err.Error(), "nested") || !(strings.Contains(err.Error(), "cycle") || strings.Contains(err.Error(), "depth")) {
				t.Fatalf("expected bounded override error, got %v", err)
			}
		})
	}
	buf := []any{1, nil}
	buf[1] = buf[:1]
	shared := map[string]any{"nested": buf}
	override := map[string]any{"objects": []any{map[string]any{"id": "a", "uniforms": shared}, map[string]any{"id": "b", "uniforms": shared}}}
	ir, err := renderScene3DManifest(t, source, map[string]any{"override": override}, FileModule{})
	if err != nil || len(ir.Objects) != 2 {
		t.Fatalf("shared value: %v, objects=%d", err, len(ir.Objects))
	}
}

func TestScene3DNamedAndBoundForwarding(t *testing.T) {
	bad := scene.Props{MaxFPS: math.NaN()}
	for name, body := range map[string]string{
		"named":        `<Scene3D scene={props.scene} />`,
		"indexed":      `<Scene3D scene={props["scene"]} />`,
		"nested":       `<Viewer scene={props.scene} />`,
		"bound":        `<Bound {...props} />`,
		"bound field":  `<Bound scene={props.scene} />`,
		"direct bound": `<Bound {...data.bad} />`,
	} {
		t.Run(name, func(t *testing.T) {
			source := `package docs
func Viewer() Node {
 return <Scene3D scene={props.scene} />
}
func Wrapper() Node {
 return ` + body + `
}
func Page() Node {
 return <Wrapper {...data.bad} />
}
`
			called := false
			module := FileModule{Bindings: func(*RouteContext, FilePage, any) FileTemplateBindings {
				return FileTemplateBindings{Components: map[string]any{"Bound": func(props map[string]any) gosx.Node {
					called = true
					return gosx.Text("invalid")
				}}}
			}}
			path := filepath.Join(t.TempDir(), "page.gsx")
			if err := os.WriteFile(path, []byte(source), 0600); err != nil {
				t.Fatal(err)
			}
			ctx := &RouteContext{Data: map[string]any{"bad": bad}}
			_, err := renderFilePage(ctx, FilePage{FilePath: path, Pattern: "/"}, module, nil)
			if called || err == nil || !strings.Contains(err.Error(), "MaxFPS") {
				t.Fatalf("called=%v, expected original checked error, got %v", called, err)
			}
		})
	}
}

func TestScene3DComposableReservedIDs(t *testing.T) {
	const source = `package docs
func Viewer() Node {
 return <Scene3D {...props}><Mesh id={data.id} /></Scene3D>
}
func Page() Node {
 return <Viewer {...data.typed} />
}
`
	levels := []scene.LODLevel{{Node: scene.Mesh{ID: "level"}}}
	for _, tc := range []struct {
		id   string
		node scene.Node
	}{
		{"hero", scene.Group{ID: "hero"}},
		{"hero", scene.Group{ID: "hero", Children: []scene.Node{scene.Mesh{ID: "child"}}}},
		{"hero", scene.LODGroup{ID: "hero", Levels: levels}},
		{"scene-lod-group-1", scene.LODGroup{Levels: levels}},
		{"axes", scene.AxesHelper{ID: "axes"}},
		{"axes-x", scene.AxesHelper{ID: "axes"}},
		{"scene-axes-helper-1-x", scene.AxesHelper{}},
	} {
		typed := scene.Props{Graph: scene.NewGraph(tc.node)}
		err := renderScene3DSource(t, source, map[string]any{"id": tc.id, "typed": &typed})
		if err == nil || !strings.Contains(err.Error(), "duplicate") || !strings.Contains(err.Error(), tc.id) {
			t.Errorf("%T %s: %v", tc.node, tc.id, err)
		}
	}
	for _, helper := range []string{"AxesHelper", "TransformControls"} {
		child := strings.Replace(source, "<Mesh ", "<"+helper+" ", 1)
		err := renderScene3DSource(t, child, map[string]any{"id": "hero", "typed": validTypedSceneProps()})
		if err == nil || !strings.Contains(err.Error(), "duplicate") || !strings.Contains(err.Error(), "hero") {
			t.Errorf("helper base %s: %v", helper, err)
		}
	}
	const override = `package docs
func Page() Node {
 return <Scene3D {...data.typed} scene={data.other}><Mesh id="hero" /></Scene3D>
}
`
	typed := scene.Props{Graph: scene.NewGraph(scene.Group{ID: "hero"}, scene.Mesh{ID: "other"})}
	if err := renderScene3DSource(t, override, map[string]any{"typed": typed, "other": json.RawMessage(`{"objects":[]}`)}); err != nil {
		t.Errorf("replaced scene retained old ids: %v", err)
	}
}

func TestScene3DAdditionalSpreadPreservesScene(t *testing.T) {
	const source = `package docs
func Page() Node {
 return <Scene3D {...data.typed} {...data.settings}><Mesh id="hero" /></Scene3D>
}
`
	typed := scene.Props{Graph: scene.NewGraph(scene.Group{ID: "hero"}, scene.Mesh{ID: "other"})}
	err := renderScene3DSource(t, source, map[string]any{"typed": typed, "settings": scene.Props{MaxFPS: 30}})
	if err == nil || !strings.Contains(err.Error(), "duplicate") || !strings.Contains(err.Error(), "hero") {
		t.Fatalf("settings spread lost flattened group identity: %v", err)
	}
}

func TestScene3DUnusedTypedNamespace(t *testing.T) {
	const source = `package docs
func Viewer() Node {
 return <Scene3D><Mesh id="hero" /></Scene3D>
}
func Page() Node {
 return <Viewer {...data.typed} />
}
`
	typed := scene.Props{Graph: scene.NewGraph(scene.Group{ID: "hero"})}
	if err := renderScene3DSource(t, source, map[string]any{"typed": typed}); err != nil {
		t.Fatalf("unused scene leaked into independent component: %v", err)
	}
}

func TestScene3DComposableControls(t *testing.T) {
	typed := scene.Props{Graph: scene.NewGraph(scene.Group{ID: "flat", Position: scene.Vec3(1, 2, 3), Children: []scene.Node{
		scene.Mesh{ID: "hero", Position: scene.Vec3(4, 5, 6)},
	}}, scene.Group{
		ID: "spinner", Position: scene.Vec3(10, 0, 0), Spin: scene.Rotate(0, 1, 0),
		Children: []scene.Node{scene.Mesh{ID: "inside", Position: scene.Vec3(4, 5, 6)}},
	}, scene.Points{ID: "dust"})}
	for _, tc := range []struct {
		target, before, after, overrides, parent string
		want                                     scene.Vector3
	}{
		{target: "hero", want: scene.Vec3(5, 7, 9)},
		{target: "flat", want: scene.Vec3(1, 2, 3)},
		{target: "child", before: `<Mesh id="child" x={7} y={4} z={2} />`, want: scene.Vec3(7, 4, 2)},
		{target: "model", before: `<Model id="model" src="a.glb" y={4} />`, want: scene.Vec3(0, 4, 0)},
		{target: "override", before: `<Mesh id="override" x={1} y={2} z={3} />`, overrides: `x={9} z={0}`, want: scene.Vec3(9, 2, 0)},
		{target: "spinner", parent: "spinner"},
		{target: "inside", parent: "spinner", want: scene.Vec3(4, 5, 6)},
		{target: "later", after: `<Mesh id="later" />`},
		{target: "absent"},
		{target: "dust"},
	} {
		t.Run(tc.target, func(t *testing.T) {
			source := `package docs
func Viewer() Node {
 return <Scene3D scene={props.scene}>` + tc.before + `<TransformControls id="gizmo" target={data.target} mode="rotate" ` + tc.overrides + ` />` + tc.after + `</Scene3D>
}
func Page() Node {
 return <Viewer {...data.typed} />
}
`
			// Legacy composable lines use an array-valued "segments" field.
			// Inspect the actual manifest coordinates without coercing the geometry.
			var ir struct {
				Objects []struct {
					ID, ParentNode string
					X, Y, Z        float64
				}
				Groups []scene.GroupIR
			}
			err := decodeScene3DManifest(t, source, map[string]any{"typed": typed, "target": tc.target}, FileModule{}, &ir)
			if tc.parent == "" && tc.want == (scene.Vector3{}) {
				if err == nil || !strings.Contains(err.Error(), "unresolved") || !strings.Contains(err.Error(), tc.target) {
					t.Errorf("wanted unresolved target, got %v", err)
				}
				return
			}
			if err != nil {
				t.Fatal(err)
			}
			if tc.parent != "" && (len(ir.Groups) != 1 || ir.Groups[0].ID != tc.parent || ir.Groups[0].X != 10) {
				t.Fatalf("unexpected retained group: %+v", ir.Groups)
			}
			count := 0
			for _, obj := range ir.Objects {
				if strings.HasPrefix(obj.ID, "gizmo-") {
					count++
					if got := scene.Vec3(obj.X, obj.Y, obj.Z); got != tc.want || obj.ParentNode != tc.parent {
						t.Fatalf("%s at %v under %q, want %v under %q", obj.ID, got, obj.ParentNode, tc.want, tc.parent)
					}
				}
			}
			if count != 4 {
				t.Fatalf("got %d handles", count)
			}
		})
	}
}

func TestScene3DComposableBackendCaps(t *testing.T) {
	const source = `package docs
func Page() Node {
 return <Scene3D {...data.typed}><WaterSystem id="water" objectKind="mesh" objectTextureResolution={256} /></Scene3D>
}
`
	for _, gated := range []bool{false, true} {
		mesh := scene.Mesh{ID: "hero", Geometry: scene.BoxGeometry{}}
		typed := scene.Props{}
		if gated {
			typed.RequireWebGL = scene.Bool(true)
			mesh.Material = scene.CustomMaterial{FragmentWGSL: "wgsl"}
		}
		typed.Graph = scene.NewGraph(mesh)
		ir, err := renderScene3DManifest(t, source, map[string]any{"typed": typed}, FileModule{})
		if err != nil {
			t.Fatal(err)
		}
		typed.Graph = scene.NewGraph(mesh, scene.WaterSystem{ID: "water", ObjectKind: "mesh", ObjectTextureResolution: 256})
		want := typed.SceneIR().BackendCaps
		if !reflect.DeepEqual(ir.BackendCaps, want) {
			t.Errorf("gated=%v, merged caps=%+v, want %+v", gated, ir.BackendCaps, want)
		}
	}
}

func TestScene3DDirectNamedProps(t *testing.T) {
	const source = `package docs
func Page() Node {
 return <Scene3D scene={data.scene} />
}
`
	g := &scene.Group{}
	g.Children = []scene.Node{g}
	valid := validTypedSceneProps()
	for _, tc := range []struct {
		name  string
		value any
		want  string
	}{
		{"nan", scene.Props{Graph: scene.NewGraph(scene.Mesh{Position: scene.Vec3(math.NaN(), 0, 0)})}, "finite"},
		{"nil", (*scene.Props)(nil), "nil"},
		{"valid", &valid, ""},
		{"cycle", &scene.Props{Graph: scene.NewGraph(g)}, "cycle"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			ir, err := renderScene3DManifest(t, source, map[string]any{"scene": tc.value}, FileModule{})
			if tc.want != "" {
				if err == nil || !strings.Contains(err.Error(), tc.want) {
					t.Fatalf("want %s, got %v", tc.want, err)
				}
			} else if err != nil || len(ir.Objects) != 1 || ir.Objects[0].ID != "hero" {
				t.Fatalf("named scene: %v, objects=%d", err, len(ir.Objects))
			}
		})
	}
}

func TestScene3DHelperNamespace(t *testing.T) {
	for _, tag := range []string{"AxesHelper", "TransformControls"} {
		helper := "<" + tag + ` id="hero" />`
		mesh := `<Mesh id="hero" />`
		for _, tc := range []struct{ children, raw, id string }{
			{mesh + helper, "{}", "hero"},
			{helper + mesh, "{}", "hero"},
			{helper, `{"objects":[{"id":"hero"}]}`, "hero"},
			{helper + `<Mesh id="hero-x" />`, "{}", "hero-x"},
			{`<Mesh id="hero-x" />` + helper, "{}", "hero-x"},
			{helper + `<AxesHelper id="hero-x" />`, "{}", "hero-x"},
		} {
			source := `package docs
func Page() Node {
 return <Scene3D scene={data.raw}>` + tc.children + `</Scene3D>
}
`
			err := renderScene3DSource(t, source, map[string]any{"raw": json.RawMessage(tc.raw)})
			if err == nil || !strings.Contains(err.Error(), "duplicate") || !strings.Contains(err.Error(), tc.id) {
				t.Errorf("%s %s: %v", tc.raw, tc.children, err)
			}
		}
	}
}

func TestScene3DMergedVerdict(t *testing.T) {
	base := validTypedSceneProps()
	for i := 0; i < 8; i++ {
		base.Graph.Nodes = append(base.Graph.Nodes, scene.PointLight{})
	}
	for _, tc := range []struct {
		child string
		node  scene.Node
	}{
		{`<Environment envMap="studio.hdr" />`, nil},
		{`<PointLight />`, scene.PointLight{}},
		{`<CustomMaterial name="paint" fragmentWGSL="wgsl" /><Mesh id="shader" material="paint" />`, scene.Mesh{ID: "shader", Material: scene.CustomMaterial{FragmentWGSL: "wgsl"}}},
		{`<Mesh id="shader" customFragmentWGSL="wgsl" />`, scene.Mesh{ID: "shader", Material: scene.CustomMaterial{FragmentWGSL: "wgsl"}}},
	} {
		want := base
		if tc.node == nil {
			want.Environment.EnvironmentMap = "studio.hdr"
		} else {
			want.Graph = scene.NewGraph(append(append([]scene.Node{}, base.Graph.Nodes...), tc.node)...)
		}
		expected := want.SceneIR().BackendCaps
		raw, err := json.Marshal(base.SceneIR())
		if err != nil {
			t.Fatal(err)
		}
		for attr, value := range map[string]any{"{...data.base}": base, "scene={data.base}": json.RawMessage(raw), "scene={data.named}": &base} {
			source := `package docs
func Page() Node {
 return <Scene3D ` + attr + `>` + tc.child + `</Scene3D>
}
`
			ir, err := renderScene3DManifest(t, source, map[string]any{"base": value, "named": value}, FileModule{})
			if err != nil || !reflect.DeepEqual(ir.BackendCaps, expected) {
				t.Errorf("%s %s: %v, got %+v want %+v", attr, tc.child, err, ir.BackendCaps, expected)
			}
		}
	}
}

func TestScene3DReplaceEnvironmentPreservesGates(t *testing.T) {
	const source = `package docs
func Page() Node {
 return <Scene3D scene={data.scene}><Environment envMap="" /><PointLight /></Scene3D>
}
`
	for _, gated := range []bool{false, true} {
		mesh := scene.Mesh{ID: "hero", Material: scene.CustomMaterial{FragmentWGSL: "wgsl"}}
		base := scene.Props{Graph: scene.NewGraph(mesh), RequireWebGL: scene.Bool(gated)}
		base.Environment.EnvironmentMap = "old.hdr"
		raw, err := json.Marshal(base.SceneIR())
		if err != nil {
			t.Fatal(err)
		}
		want := scene.Props{Graph: scene.NewGraph(mesh, scene.PointLight{}), RequireWebGL: scene.Bool(gated)}
		for _, value := range []any{base, json.RawMessage(raw)} {
			ir, err := renderScene3DManifest(t, source, map[string]any{"scene": value}, FileModule{})
			if err != nil || !reflect.DeepEqual(ir.BackendCaps, want.SceneIR().BackendCaps) {
				t.Errorf("%T gated=%v: %v, got %+v want %+v", value, gated, err, ir.BackendCaps, want.SceneIR().BackendCaps)
			}
		}
	}
}

func TestScene3DWrapperScalarPreservesScene(t *testing.T) {
	const source = `package docs
func Viewer() Node {
 return <Scene3D {...data.other} maxFPS={props.maxFPS}>CHILD</Scene3D>
}
func Page() Node {
 return <Viewer {...data.wrapper} />
}
`
	wrapper := validTypedSceneProps()
	wrapper.MaxFPS = 30
	flat := scene.Group{ID: "flat", Position: scene.Vec3(7, 0, 0)}
	for _, graph := range []scene.Graph{scene.NewGraph(flat), scene.NewGraph(flat, scene.Mesh{ID: "other"})} {
		data := map[string]any{"wrapper": wrapper, "other": scene.Props{Graph: graph}}
		render := func(child string) error {
			return renderScene3DSource(t, strings.Replace(source, "CHILD", child, 1), data)
		}
		if err := render(`<Mesh id="flat" />`); err == nil || !strings.Contains(err.Error(), "duplicate") || !strings.Contains(err.Error(), "flat") {
			t.Errorf("lost group reservation: %v", err)
		}
		if err := render(`<Mesh id="hero" />`); err != nil {
			t.Errorf("unrelated wrapper leaked its mesh: %v", err)
		}
		var result struct {
			Objects []struct {
				ID string
				X  float64
			}
		}
		controls := strings.Replace(source, "CHILD", `<TransformControls id="move" target="flat" />`, 1)
		if err := decodeScene3DManifest(t, controls, data, FileModule{}, &result); err != nil {
			t.Error(err)
			continue
		}
		if len(result.Objects) < 3 || result.Objects[len(result.Objects)-1].X != 7 {
			t.Errorf("controls lost flat's position: %+v", result.Objects)
		}
	}
}

func TestScene3DQuotedCapabilities(t *testing.T) {
	for _, tc := range []struct{ quoted, expression string }{
		{`<WaterSystem objectTextureResolution="256" />`, `<WaterSystem objectTextureResolution={256} />`},
		{`<WaterSystem objectShadowResolution="256" waveSpeed="0.2" paused="false" />`, `<WaterSystem objectShadowResolution={256} waveSpeed={0.2} paused={false} />`},
		{`<Mesh transmission="0.5" />`, `<Mesh transmission={0.5} />`},
		{`<Mesh pickable="true" lineDash="false" />`, `<Mesh pickable={true} lineDash={false} />`},
		{`<Environment clusteredLighting="true" />`, `<Environment clusteredLighting={true} />`},
	} {
		t.Run(tc.quoted, func(t *testing.T) {
			caps := func(child string) json.RawMessage {
				source := "package docs\nfunc Page() Node {\n return <Scene3D {...data.scene}>" + child + "</Scene3D>\n}\n"
				// Only the projection is typed. The manifest retains quoted attributes.
				var result struct{ BackendCaps json.RawMessage }
				if err := decodeScene3DManifest(t, source, map[string]any{"scene": validTypedSceneProps()}, FileModule{}, &result); err != nil {
					t.Fatal(err)
				}
				return result.BackendCaps
			}
			want := caps(tc.expression)
			if got := caps(tc.quoted); len(want) == 0 || !reflect.DeepEqual(got, want) {
				t.Errorf("got %s, want %s", got, want)
			}
		})
	}
}

func TestScene3DChildAliases(t *testing.T) {
	typed := scene.Props{Graph: scene.NewGraph(scene.Mesh{ID: "hero"}, scene.Group{ID: "flat"})}
	render := func(children string) error {
		source := "package docs\nfunc Page() Node {\n return <Scene3D {...data.typed}>" + children + "</Scene3D>\n}\n"
		return renderScene3DSource(t, source, map[string]any{"typed": typed})
	}
	for _, tc := range []struct{ children, id string }{
		{`<Mesh Id="hero" />`, "hero"},
		{`<Mesh Id="flat" />`, "flat"},
		{`<AxesHelper Id="hero" />`, "hero"},
		{`<AxesHelper id="axes" /><TransformControls Id="axes" />`, "axes"},
		{`<AxesHelper Id="axes" /><Mesh Id="axes-x" />`, "axes-x"},
	} {
		if err := render(tc.children); err == nil || !strings.Contains(err.Error(), "duplicate") || !strings.Contains(err.Error(), tc.id) {
			t.Errorf("%s: expected duplicate %s, got %v", tc.children, tc.id, err)
		}
	}
	if err := render(`<Mesh id="child" Id="hero" /><TransformControls target="child" />`); err != nil {
		t.Errorf("canonical id must win: %v", err)
	}
	if err := render(`<Mesh Id="child" /><TransformControls target="child" />`); err != nil {
		t.Errorf("aliased anchor: %v", err)
	}
}

func TestScene3DAnonymousHelperIDs(t *testing.T) {
	for _, tc := range []struct {
		children string
		want     string
	}{
		{`<AxesHelper /><TransformControls mode="rotate" />`, "scene-axes-helper-x scene-axes-helper-y scene-axes-helper-z scene-transform-controls-x scene-transform-controls-y scene-transform-controls-z scene-transform-controls-ring"},
		{`<GridHelper /><GridHelper /><BoxHelper /><BoxHelper />`, "scene-grid-helper scene-grid-helper-child-2 scene-box-helper scene-box-helper-child-2"},
		{`<Each of={data.items}><AxesHelper /></Each>`, "scene-axes-helper-x scene-axes-helper-y scene-axes-helper-z scene-axes-helper-child-2-x scene-axes-helper-child-2-y scene-axes-helper-child-2-z"},
	} {
		source := `package docs
func Page() Node {
 return <Scene3D>` + tc.children + `</Scene3D>
}
`
		var ir struct{ Objects []struct{ ID string } }
		err := decodeScene3DManifest(t, source, map[string]any{"items": []int{1, 2}}, FileModule{}, &ir)
		if err != nil {
			t.Error(err)
			continue
		}
		var ids []string
		for _, object := range ir.Objects {
			ids = append(ids, object.ID)
		}
		if strings.Join(ids, " ") != tc.want {
			t.Errorf("%s: got %v, want %s", tc.children, ids, tc.want)
		}
	}
}

type customSceneSpread struct{ scene.Props }

func (s customSceneSpread) GoSXSpreadProps() map[string]any {
	s.Graph = scene.NewGraph(scene.Mesh{ID: "custom", Geometry: scene.BoxGeometry{}})
	return s.Props.GoSXSpreadProps()
}

type checkedSceneSpread struct{ customSceneSpread }

func (checkedSceneSpread) GoSXUseCheckedSpread() {}

func TestScene3DCustomSpreadOverride(t *testing.T) {
	const source = `package docs
func Page() Node {
 return <Scene3D {...data.scene} />
}
`
	wrapper := customSceneSpread{validTypedSceneProps()}
	for _, tc := range []struct {
		value any
		want  string
	}{{wrapper, "custom"}, {&wrapper, "custom"}, {checkedSceneSpread{wrapper}, "hero"}} {
		value := tc.value
		ir, err := renderScene3DManifest(t, source, map[string]any{"scene": value}, FileModule{})
		if err != nil || len(ir.Objects) != 1 || ir.Objects[0].ID != tc.want {
			t.Errorf("%T: err=%v, expected mesh %q, got %d objects", value, err, tc.want, len(ir.Objects))
		}
	}
}

// A mesh spread into a template keeps its material animations: they reach the
// scene's motion program beside those of the typed scene.
func TestScene3DSpreadMeshKeepsMaterialAnims(t *testing.T) {
	pulse := []scene.MaterialUniformAnim{{Uniform: "emissive", Arity: 1, Times: []float64{0, 1}, Values: []float64{0, 1}, Loop: true}}
	box := scene.BoxGeometry{Width: 1, Height: 1, Depth: 1}
	got, err := renderScene3DManifest(t, `package docs
func Page() Node {
 return <Scene3D {...data.scene}>
  <Mesh {...data.lamp} />
  <InstancedMesh {...data.lamps} />
 </Scene3D>
}
`, map[string]any{
		"scene": scene.Props{Graph: scene.NewGraph(scene.Mesh{ID: "first", Geometry: box, MaterialAnims: pulse})},
		"lamp":  scene.Mesh{ID: "lamp", Geometry: box, MaterialAnims: pulse}.SpreadProps(),
		"lamps": scene.InstancedMesh{ID: "lamps", Count: 1, Geometry: box, MaterialAnims: pulse}.SpreadProps(),
	}, FileModule{})
	if err != nil {
		t.Fatal(err)
	}
	_, refs, _, err := motion.DecodeProgram(got.MaterialMotionProgram)
	if err != nil {
		t.Fatal(err)
	}
	if want := []string{"first", "lamp", "instanced:lamps"}; !reflect.DeepEqual(refs, want) {
		t.Errorf("animated records = %q, want %q", refs, want)
	}
}
