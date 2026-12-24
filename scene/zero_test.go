package scene

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"image/png"
	"math"
	"strings"
	"testing"
)

func TestZeroReachesTheBrowserWhereAPlainZeroKeepsTheDefault(t *testing.T) {
	intensity := func(value float64) float64 {
		data, err := json.Marshal(VignetteIR{Intensity: value})
		if err != nil {
			t.Fatal(err)
		}
		var sent struct{ Intensity float64 }
		if err := json.Unmarshal(data, &sent); err != nil {
			t.Fatal(err)
		}
		return sent.Intensity
	}
	if got := intensity(0); got != 1 {
		t.Errorf("Intensity 0 is sent as %v, want the default 1", got)
	}
	if got := intensity(Zero); got != Zero {
		t.Errorf("Intensity Zero is sent as %v, want %v", got, Zero)
	}
}

func TestZeroSurvivesOmitemptyAndSinglePrecision(t *testing.T) {
	data, err := json.Marshal(struct {
		Speed float64 `json:"speed,omitempty"`
	}{Zero})
	if err != nil {
		t.Fatal(err)
	}
	if string(data) != `{"speed":1e-30}` {
		t.Errorf("encoded as %s", data)
	}
	// GPU uniforms are float32. A value that rounded to 0 there would still be
	// right; a value that did not reach the uniform would not.
	if float32(Zero) == 0 || 1+float32(Zero) != 1 {
		t.Errorf("float32(Zero) = %v must be above 0 and vanish next to 1", float32(Zero))
	}
}

// Each row is a value that must reach the browser as the author wrote it, or as
// the default the field's comment names.
func TestAuthoredValuesReachTheBrowser(t *testing.T) {
	wire := func(value any) string {
		data, err := json.Marshal(value)
		if err != nil {
			t.Fatal(err)
		}
		return string(data)
	}
	camera := func(p Props) string { return wire(p.LegacyProps()["camera"]) }
	effects := func(list ...PostEffect) string {
		return wire(Props{PostFX: PostFX{Effects: list}}.SceneIR().PostEffects)
	}
	mesh := func(material Material) string {
		return wire(Props{Graph: NewGraph(Mesh{ID: "m", Geometry: CubeGeometry{Size: 1}, Material: material})}.SceneIR().Objects[0])
	}
	light := func(node Node) string { return wire(Props{Graph: NewGraph(node)}.SceneIR().Lights[0]) }
	fog := func(c VolumetricFogConfig, sky *Sky) string {
		c.Enabled = true
		return wire(Props{Environment: Environment{VolumetricFog: &c, Sky: sky}}.SceneIR().Environment.VolumetricFog)
	}
	wireframe := func(m Material) string { return mesh(m) }

	for _, row := range []struct {
		name, got string
		want      []string
		not       []string
	}{
		{name: "pointer post effects", got: effects(&Tonemap{}, &Bloom{}, &Vignette{}, (*SSAO)(nil), &ColorGrade{}),
			want: []string{effects(Tonemap{}, Bloom{}, Vignette{}, ColorGrade{})}},
		{name: "empty orthographic camera", got: camera(Props{OrthographicCamera: &OrthographicCamera{}}),
			want: []string{`{"kind":"orthographic"}`}},
		{name: "empty orthographic camera in the IR", got: wire(Props{OrthographicCamera: &OrthographicCamera{}}.CanonicalIR().Camera),
			want: []string{`"kind":"orthographic"`}},
		{name: "camera on the floor plane", got: camera(Props{Camera: PerspectiveCamera{Position: Vec3(0, 10, 0)}}),
			want: []string{`"x":0`, `"y":10`, `"z":0`}},
		{name: "orthographic camera at z 0", got: camera(Props{OrthographicCamera: &OrthographicCamera{Position: Vec3(2, 0, 0)}}),
			want: []string{`"z":0`}},
		{name: "camera without a position", got: camera(Props{Camera: PerspectiveCamera{FOV: 40}}),
			want: []string{`{"fov":40}`}},
		{name: "camera at the origin", got: camera(Props{Camera: PerspectiveCamera{Position: Vector3{Z: Zero}}}),
			want: []string{`"x":0`, `"z":1e-30`}},
		{name: "camera record", got: wire(IRCamera{Kind: "perspective", Y: 3}),
			want: []string{`"x":0`, `"z":0`, `"rotationX":0`, `"rotationY":0`, `"rotationZ":0`}},
		{name: "presentation view", got: wire(PresentationView{ID: "a", Camera: IRCamera{Y: 3, Z: 8}}),
			want: []string{`"x":0`, `"rotationY":0`, `"portraitFOV":0`, `"fov":75`, `"zoom":1`, `"id":"a"`, `"label":""`}},
		{name: "presentation view without a camera", got: wire(PresentationView{ID: "helm", Vessel: true}),
			want: []string{`"camera":{}`, `"vessel":true`}},
		{name: "period without an hour", got: wire(PresentationPeriod{ID: "p"}), not: []string{`"hour"`}},
		{name: "period at midnight", got: wire(PresentationPeriod{ID: "p", Hour: Zero}), want: []string{`"hour":1e-30`}},
		{name: "noon sun toward -Z", got: wire(DayCycle{SunAzimuth: Zero}), want: []string{`"sunAzimuth":1e-30`}},
		{name: "area light at the origin", got: wire(AreaLight{ID: "a"}), want: []string{`"position":{}`}},
		{name: "area light switched off", got: wire(AreaLight{Intensity: Zero}), want: []string{`"intensity":1e-30`}},
		{name: "light switched off", got: light(PointLight{ID: "l", Intensity: Zero}), want: []string{`"intensity":1e-30`}},
		{name: "mirror-smooth material", got: mesh(StandardMaterial{Roughness: Zero}), want: []string{`"roughness":1e-30`}},
		{name: "zeros over an imported material", got: wire(Props{Graph: NewGraph(Model{ID: "m", Src: "/m.glb", Material: StandardMaterial{Roughness: Zero, Metalness: Zero, Clearcoat: Zero}})}.SceneIR().Models[0]),
			want: []string{`"roughness":1e-30`, `"metalness":1e-30`, `"clearcoat":1e-30`}},
		{name: "label at its top left", got: wire(Props{Graph: NewGraph(Label{ID: "l", Text: "t", AnchorX: Zero, AnchorY: Zero, OffsetY: Zero})}.SceneIR().Labels[0]),
			want: []string{`"anchorX":1e-30`, `"anchorY":1e-30`, `"offsetY":1e-30`}},
		{name: "invisible sprite", got: wire(Props{Graph: NewGraph(Sprite{ID: "s", Src: "/s.png", Opacity: Zero, AnchorX: Zero, AnchorY: Zero})}.SceneIR().Sprites[0]),
			want: []string{`"opacity":1e-30`, `"anchorX":1e-30`, `"anchorY":1e-30`}},
		{name: "invisible HTML", got: wire(Props{Graph: NewGraph(HTML{ID: "h", Markup: "x", Opacity: Zero, AnchorX: Zero, AnchorY: Zero})}.SceneIR().HTML[0]),
			want: []string{`"opacity":1e-30`, `"anchorX":1e-30`, `"anchorY":1e-30`}},
		{name: "fog left unset", got: fog(VolumetricFogConfig{}, nil), want: []string{`"heightFalloff":0.08`, `"anisotropy":0.62`}, not: []string{`sunColor`}},
		{name: "fog with its own sun colour", got: fog(VolumetricFogConfig{SunColor: [3]float64{1, 0, 0}}, nil), want: []string{`"sunColor":[1,0,0]`}},
		{name: "even fog", got: fog(VolumetricFogConfig{HeightFalloff: Zero, Anisotropy: Zero}, nil),
			want: []string{`"heightFalloff":1e-30`, `"anisotropy":1e-30`}},
		{name: "fog under the sky's sun", got: fog(VolumetricFogConfig{}, &Sky{Mode: "physical", SunDirection: Vec3(1, 0, 0)}),
			want: []string{`"sunDirection":[1,0,0]`}},
		{name: "fog with its own sun", got: fog(VolumetricFogConfig{SunDirection: [3]float64{0, 1, 0}}, &Sky{Mode: "physical", SunDirection: Vec3(1, 0, 0)}),
			want: []string{`"sunDirection":[0,1,0]`}},
		{name: "flat material", got: wireframe(FlatMaterial{}), want: []string{`"wireframe":false`}},
		{name: "ghost material", got: wireframe(GhostMaterial{}), want: []string{`"wireframe":false`}},
		{name: "glass material", got: wireframe(GlassMaterial{}), want: []string{`"wireframe":false`}},
		{name: "glow material", got: wireframe(GlowMaterial{}), want: []string{`"wireframe":false`}},
		{name: "matte material", got: wireframe(MatteMaterial{}), want: []string{`"wireframe":false`}},
		{name: "wireframe asked for", got: wireframe(FlatMaterial{Wireframe: Bool(true)}), want: []string{`"wireframe":true`}},
	} {
		for _, want := range row.want {
			if !strings.Contains(row.got, want) {
				t.Errorf("%s: %s lacks %s", row.name, row.got, want)
			}
		}
		for _, not := range row.not {
			if strings.Contains(row.got, not) {
				t.Errorf("%s: %s must not have %s", row.name, row.got, not)
			}
		}
	}
}

// The builder helpers read a plain 0 as "use the default".
func TestBehaviorHelpersReadZeroAsTheDefault(t *testing.T) {
	number := func(p *float64) float64 {
		if p == nil {
			return math.NaN()
		}
		return *p
	}
	shadow := func(opacity float64) StandardMaterial {
		return ContactShadow(ContactShadowOptions{Opacity: opacity}).Material.(StandardMaterial)
	}
	floor := func(roughness float64) float64 {
		return MirrorFloor(MirrorFloorOptions{Roughness: roughness}).Material.(StandardMaterial).Roughness
	}
	turn := func(speed float64) float64 {
		return New().EnableTurntable(speed).Props().ControlRotateSpeed
	}
	for _, row := range []struct {
		name      string
		got, want float64
	}{
		{"contact shadow opacity left unset", number(shadow(0).Opacity), 0.24},
		{"contact shadow opacity Zero", number(shadow(Zero).Opacity), Zero},
		{"mirror floor roughness left unset", floor(0), 0.06},
		{"mirror floor roughness Zero is the minimum", floor(Zero), 0.02},
		{"turntable speed left unset", turn(0), 0.72},
		{"turntable speed Zero is the minimum", turn(Zero), 0.1},
	} {
		if row.got != row.want {
			t.Errorf("%s = %v, want %v", row.name, row.got, row.want)
		}
	}
	data, err := base64.StdEncoding.DecodeString(strings.TrimPrefix(shadow(0).Texture, "data:image/png;base64,"))
	if err != nil {
		t.Fatalf("contact shadow texture: %v", err)
	}
	edge, err := png.Decode(bytes.NewReader(data))
	if err != nil {
		t.Fatalf("contact shadow texture: %v", err)
	}
	alpha := func(x, y int) uint32 { _, _, _, a := edge.At(x, y).RGBA(); return a >> 8 }
	size := edge.Bounds().Dx()
	if centre, rim, corner := alpha(size/2, size/2), alpha(0, size/2), alpha(0, 0); centre < 200 || rim > 8 || corner != 0 {
		t.Errorf("contact shadow alpha: centre %d, rim %d, corner %d; want a soft round edge", centre, rim, corner)
	}
}
