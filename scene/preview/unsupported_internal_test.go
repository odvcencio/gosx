package preview

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"image"
	"image/color"
	"image/png"
	"reflect"
	"regexp"
	"slices"
	"strings"
	"testing"

	"m31labs.dev/gosx/engine"
	"m31labs.dev/gosx/scene"
)

// TestEverySceneFieldIsClassified fails when a scene struct gains a field that
// no table names. Decide whether the native renderer draws the new field. If it
// does not, add the field to the ignored list so that the frame reports it.
func TestEverySceneFieldIsClassified(t *testing.T) {
	join := func(a, b fieldTable) fieldTable {
		return fieldTable{a.drawn + " " + b.drawn, a.ignored + " " + b.ignored, a.elsewhere + " " + b.elsewhere, a.inert + " " + b.inert}
	}
	for _, tc := range []struct {
		sample any
		table  fieldTable
	}{
		{scene.SceneIR{}, sceneFields},
		{scene.EnvironmentIR{}, environmentFields},
		{scene.ObjectIR{}, join(objectFields, objectMaterialFields)},
		{scene.InstancedMeshIR{}, join(instanceFields, instanceMaterialFields)},
		{scene.ModelIR{}, modelFields},
		{scene.MeshInstanceIR{}, modelInstanceFields},
		{scene.PointsIR{}, pointFields},
		{scene.LabelIR{}, labelFields},
		{scene.SpriteIR{}, spriteFields},
		{scene.LightIR{}, lightFields},
		{scene.WaterSystemIR{}, waterFields},
		{scene.Props{}, propsFields},
	} {
		kind := reflect.TypeOf(tc.sample)
		listed := map[string]int{}
		for _, list := range []string{tc.table.drawn, tc.table.ignored, tc.table.elsewhere, tc.table.inert} {
			for _, name := range strings.Fields(list) {
				listed[name]++
				if _, ok := kind.FieldByName(name); !ok {
					t.Errorf("%s has no field %s; remove it from the table", kind, name)
				}
			}
		}
		for _, field := range reflect.VisibleFields(kind) {
			name := field.Name
			if field.Anonymous {
				continue // Its own fields follow.
			}
			if len(field.Index) > 1 && listed[kind.Field(field.Index[0]).Name] == 1 {
				continue // The table names the embedded struct, which has a table of its own.
			}
			if kind == reflect.TypeFor[scene.WaterSystemIR]() && waterShaderField.MatchString(name) {
				continue
			}
			if listed[name] != 1 {
				t.Errorf("%s.%s is in %d lists of its field table, want exactly 1", kind, name, listed[name])
			}
		}
	}
}

var waterShaderField = regexp.MustCompile(`(WGSL|WGSLRef|GLSL|GLES|Source|SourceFiles|Backend|ShaderDescriptors)$`)

// probeValues holds the values that show a field in the probe scene, where the
// general value of setProbe does not.
var probeValues = map[string]any{
	"EnvMap": "/env/studio.hdr", "ToneMapping": "none", "MaterialKind": "glow", "BlendMode": "additive",
	"RenderPass": "alpha", "Kind": "box", "Src": testImageURL(4, 8), "Fit": "cover", "Overflow": "ellipsis", "Font": "14px monospace", "LineHeight": 16.0, "WhiteSpace": "pre", "TextAlign": "right", "Background": "#ff0000", "BorderColor": "#ff0000", "MaxLines": 2, "MaxWidth": 70.0, "AnchorX": 0.1, "AnchorY": 0.9, "OffsetX": 5.0, "OffsetY": 5.0, "Segments": 5, "Style": "glow", "MinPixelSize": 14, "Roughness": 0.95, "IOR": 2.2,
	"SpecularAA": &scene.GeometricSpecularAA{Variance: 0.5, Threshold: 0.5},
}

// setProbe gives one field a value that differs from what the native renderer
// does by default.
func setProbe(t *testing.T, name string, field reflect.Value) {
	t.Helper()
	if value, ok := probeValues[name]; ok {
		if field.Kind() == reflect.Pointer && reflect.TypeOf(value) != field.Type() {
			field.Set(reflect.New(field.Type().Elem()))
			field = field.Elem()
		}
		field.Set(reflect.ValueOf(value).Convert(field.Type()))
		return
	}
	if neutral, ok := neutralValues[name]; ok {
		if field.Kind() == reflect.Pointer {
			field.Set(reflect.New(field.Type().Elem()))
			field = field.Elem()
		}
		if on, ok := neutral.(bool); ok {
			field.SetBool(!on)
			return
		}
	}
	switch field.Kind() {
	case reflect.Pointer:
		field.Set(reflect.New(field.Type().Elem()))
		if enabled := reflect.Indirect(field.Elem()); enabled.Kind() == reflect.Struct {
			if on := enabled.FieldByName("Enabled"); on.Kind() == reflect.Bool {
				on.SetBool(true)
			}
			return
		}
		setProbe(t, "", field.Elem())
	case reflect.Bool:
		field.SetBool(true)
	case reflect.Int, reflect.Int64:
		field.SetInt(3)
	case reflect.Uint8:
		field.SetUint(3)
	case reflect.Float64:
		field.SetFloat(0.4)
	case reflect.String:
		value := "#ff3366"
		if strings.HasSuffix(name, "Map") || name == "Texture" {
			value = "/missing/" + name + ".png"
		}
		field.SetString(value)
	case reflect.Array:
		for i := range field.Len() {
			setProbe(t, "", field.Index(i))
		}
	case reflect.Slice:
		field.Set(reflect.MakeSlice(field.Type(), 1, 1))
		if field.Index(0).Kind() != reflect.Struct {
			setProbe(t, "", field.Index(0))
		}
	case reflect.Map:
		field.Set(reflect.MakeMap(field.Type()))
		field.SetMapIndex(reflect.ValueOf("probe"), reflect.New(field.Type().Elem()).Elem())
	case reflect.Struct:
		for i := range field.NumField() {
			if field.Field(i).CanSet() {
				setProbe(t, "", field.Field(i))
			}
		}
	default:
		t.Fatalf("no probe value for %s of type %s", name, field.Type())
	}
}

// probeScene has a lit mesh of each kind. Every material layer is on, so a
// field that only changes one layer still has something to change.
func probeScene() scene.SceneIR {
	on, half := true, 0.5
	object := scene.ObjectIR{
		ID: "object", Kind: "sphere", Radius: 0.8, X: -0.9, Color: "#8899aa", CastShadow: true, ReceiveShadow: true,
		Clearcoat: 0.6, Sheen: 0.6, Transmission: 0.3, Iridescence: 0.5, Anisotropy: 0.5, Emissive: &half, Pickable: &on,
	}
	mesh := scene.InstancedMeshIR{
		ID: "instances", Kind: "sphere", Radius: 0.8, Count: 1, Color: "#8899aa", CastShadow: true, ReceiveShadow: true,
		Transforms: trsMatrix(0.9, 0, 0, 0.2, 0.3, 0, 1, 1, 1),
		Clearcoat:  0.6, Sheen: 0.6, Transmission: 0.3, Iridescence: 0.5, Anisotropy: 0.5, Emissive: &half,
	}
	floor := scene.ObjectIR{ID: "floor", Kind: "box", Width: 6, Height: 0.1, Depth: 6, Y: -1, Color: "#777777", ReceiveShadow: true}
	return scene.SceneIR{
		Objects: []scene.ObjectIR{object, floor}, InstancedMeshes: []scene.InstancedMeshIR{mesh},
		Lights: []scene.LightIR{{ID: "sun", Kind: "directional", Color: "#ffffff", DirectionX: -0.4, DirectionY: -1, DirectionZ: -0.5, Intensity: 1.2, CastShadow: true}},
		Environment: scene.EnvironmentIR{AmbientColor: "#ffffff", AmbientIntensity: 0.2,
			SkyColor: "#aaccff", SkyIntensity: 0.2, GroundColor: "#443322", GroundIntensity: 0.2},
	}
}

// probePoints is a point in front of the meshes.
func probePoints() scene.PointsIR {
	return scene.PointsIR{ID: "cloud", Count: 1, Positions: []float64{-0.4, 0.2, 0.5}, Z: 1.5, Size: 9, Color: "#40c0a0"}
}

func probeLabel() scene.LabelIR {
	return scene.LabelIR{ID: "name", Text: "a  b\nccc ddd eee", X: 0.6, Y: 0.2, Z: 0.5, OffsetY: 1, AnchorY: 0.5, ShiftX: 0.6, DriftPhase: 0.8, MaxLines: 1, MaxWidth: 50, Font: "8px Go", LineHeight: 12}
}

// probeSprite is a picture that is twice as wide as high, half in front of the
// ball.
func probeSprite() scene.SpriteIR {
	return scene.SpriteIR{ID: "flag", Src: testImageURL(8, 4), X: -0.4, Y: 0.2, Z: 0.5, Width: 1, Height: 1, ShiftX: 0.1, DriftPhase: 0.3}
}

// testImageURL returns a picture with a different color in each quarter.
func testImageURL(width, height int) string {
	img := image.NewNRGBA(image.Rect(0, 0, width, height))
	for y := range height {
		for x := range width {
			c := color.NRGBA{R: 220, G: 60, B: 40, A: 255}
			if x >= width/2 {
				c.R, c.G = 40, 200
			}
			if y >= height/2 {
				c.B = 230
			}
			img.SetNRGBA(x, y, c)
		}
	}
	var out bytes.Buffer
	if err := png.Encode(&out, img); err != nil {
		panic(err)
	}
	return "data:image/png;base64," + base64.StdEncoding.EncodeToString(out.Bytes())
}

func renderProbe(t *testing.T, ir scene.SceneIR) *Result {
	t.Helper()
	result, err := RenderIR(ir, Options{Width: 40, Height: 30, Time: 0.5, Background: "#101010",
		Camera: &scene.PerspectiveCamera{Position: scene.Vec3(0, 0.4, 4), FOV: 50}})
	if err != nil {
		t.Fatal(err)
	}
	return result
}

// probedRecords pairs each table with a way to reach its record in a scene.
var probedRecords = []struct {
	name  string
	code  string
	table fieldTable
	at    func(*scene.SceneIR) reflect.Value
}{
	{"environment", "environment", environmentFields, func(ir *scene.SceneIR) reflect.Value { return reflect.ValueOf(&ir.Environment).Elem() }},
	{"object", "object", objectFields, func(ir *scene.SceneIR) reflect.Value { return reflect.ValueOf(&ir.Objects[0]).Elem() }},
	{"object-material", "material", objectMaterialFields, func(ir *scene.SceneIR) reflect.Value { return reflect.ValueOf(&ir.Objects[0]).Elem() }},
	{"instance", "object", instanceFields, func(ir *scene.SceneIR) reflect.Value { return reflect.ValueOf(&ir.InstancedMeshes[0]).Elem() }},
	{"instance-material", "material", instanceMaterialFields, func(ir *scene.SceneIR) reflect.Value {
		return reflect.ValueOf(&ir.InstancedMeshes[0]).Elem()
	}},
	{"points", "points", pointFields, func(ir *scene.SceneIR) reflect.Value { return reflect.ValueOf(&ir.Points[0]).Elem() }},
	{"label", "label", labelFields, func(ir *scene.SceneIR) reflect.Value { return reflect.ValueOf(&ir.Labels[0]).Elem() }},
	{"sprite", "sprite", spriteFields, func(ir *scene.SceneIR) reflect.Value { return reflect.ValueOf(&ir.Sprites[0]).Elem() }},
	{"light", "light", lightFields, func(ir *scene.SceneIR) reflect.Value { return reflect.ValueOf(&ir.Lights[0]).Elem() }},
	{"water", "water", waterFields, func(ir *scene.SceneIR) reflect.Value { return reflect.ValueOf(&ir.WaterSystems[0]).Elem() }},
	{"scene", "scene", sceneFields, func(ir *scene.SceneIR) reflect.Value { return reflect.ValueOf(ir).Elem() }},
}

func messageFor(result *Result, code string) string {
	for _, d := range result.Bundle.Diagnostics {
		if d.Code == code {
			return d.Message
		}
	}
	return ""
}

// TestIgnoredFieldsChangeNoPixelAndAreReported sets one ignored field at a time.
// A changed pixel means that the native renderer now draws the field, and that
// the field belongs in the drawn list.
func TestIgnoredFieldsChangeNoPixelAndAreReported(t *testing.T) {
	base := renderProbe(t, probeScene())
	for _, d := range base.Bundle.Diagnostics {
		t.Errorf("a scene with drawn fields only reports %s: %s", d.Code, d.Message)
	}
	pool := probeScene()
	pool.WaterSystems = []scene.WaterSystemIR{{ID: "pool"}}
	water := renderProbe(t, pool)
	sky := probeScene()
	sky.Points = []scene.PointsIR{probePoints()}
	cloud := renderProbe(t, sky)
	page := probeScene()
	page.Sprites = []scene.SpriteIR{probeSprite()}
	flag := renderProbe(t, page)
	page.Sprites, page.Labels = nil, []scene.LabelIR{probeLabel()}
	title := renderProbe(t, page)
	for _, record := range probedRecords {
		for _, name := range strings.Fields(record.table.ignored) {
			t.Run(record.name+"/"+name, func(t *testing.T) {
				t.Parallel()
				ir, base := probeScene(), base
				if record.name == "points" {
					ir.Points, base = []scene.PointsIR{probePoints()}, cloud
				}
				if record.name == "label" {
					ir.Labels, base = []scene.LabelIR{probeLabel()}, title
				}
				if record.name == "sprite" {
					ir.Sprites, base = []scene.SpriteIR{probeSprite()}, flag
				}
				if record.name == "water" {
					ir.WaterSystems = []scene.WaterSystemIR{{ID: "pool"}}
					base = water
				}
				value := record.at(&ir)
				field, _ := value.Type().FieldByName(name)
				setProbe(t, name, value.FieldByName(name))
				result := renderProbe(t, ir)
				if !bytes.Equal(result.Image.Pix, base.Image.Pix) {
					t.Errorf("%s changes the frame; move it to the drawn list", name)
				}
				code := "scene.preview." + record.code + "_fields_ignored"
				if message := messageFor(result, code); !strings.Contains(message, authoredName(field)) {
					t.Errorf("%s changes nothing and %s does not name it: %q", name, code, message)
				}
			})
		}
	}
}

// TestDrawnFieldsChangeAPixelAndAreNotReported is the other half: a field that
// shades must not be called ignored.
func TestDrawnFieldsChangeAPixelAndAreNotReported(t *testing.T) {
	base := renderProbe(t, probeScene())
	// These fields name records or work together with a second field. Other tests
	// in this package cover them.
	paired := strings.Fields("ID ParentNode Segments RadialSegments TubularSegments Size Width Height Depth RadiusTop " +
		"RadiusBottom Tube StaticShadow RenderPass Count CompressedTransforms TransformStride ParentMatrix " +
		"GroundColor Angle Penumbra Range Decay X Y Z OcclusionStrength MetalnessMap HeightMap ParallaxScale AlphaCutoff " +
		"SpecularIntensityMap FogColor NormalScale DoubleSided Coefficients " +
		// TestPointCloudsFollowTheirRecord covers these fields of a point cloud.
		"Positions Sizes CompressedPositions CompressedSizes PositionStride Generator DepthWrite SpinX SpinY SpinZ " +
		// TestSpritesFollowTheirRecord and the label tests of render/bundle cover these.
		"Priority Occlude Collision " +
		// TestRimLightFollowsItsFields covers these.
		"RimColor RimPower " +
		// TestLightSpreadsUnderSkin covers Subsurface.
		// TestLayerMapsReadTheirChannel and TestClearcoatNormalMapBendsOnlyTheCoat cover these.
		"IridescenceThicknessMin ClearcoatRoughnessMap ClearcoatNormalMap ClearcoatNormalScale SheenColorMap SheenRoughnessMap " +
		"IridescenceThicknessMap AnisotropyMap TransmissionMap ThicknessMap Subsurface DiffuseTransmissionMap DiffuseTransmissionColorMap " +
		// A box has flat sides. TestSpecularAAWidensHighlightsOfCurvedMeshes covers it.
		"SpecularAA " +
		// TestGlassFollowsItsFields covers these.
		"Thickness AttenuationDistance AttenuationColor Dispersion " +
		// TestWindBendsAMesh and TestWindLeavesWhatDoesNotSway cover it.
		"Wind " +
		// It changes no picture. TestNativeColumnMatchesTheRenderer covers it.
		"ClusteredLighting " +
		// TestOneLevelOfDetailDraws covers these.
		"LODGroup LODLevel LODMinDistance LODMaxDistance LODCenter")
	on, lineFields := true, strings.Fields("Points LineSegments LineWidth LineDash DashSize GapSize")
	for _, record := range probedRecords {
		if record.name == "scene" || record.name == "water" {
			continue
		}
		for _, name := range strings.Fields(record.table.drawn) {
			if slices.Contains(paired, name) && !(record.name == "object" && len(name) == 1) || record.name+name == "lightKind" {
				continue
			}
			if record.name == "object" && (strings.HasPrefix(name, "Shift") || strings.HasPrefix(name, "Drift")) {
				continue // TestMovingMeshes covers these.
			}
			t.Run(record.name+"/"+name, func(t *testing.T) {
				t.Parallel()
				ir, base := probeScene(), base
				if record.name == "points" {
					ir.Points = []scene.PointsIR{probePoints()}
					base = renderProbe(t, ir)
				}
				if record.name == "label" {
					ir.Labels = []scene.LabelIR{probeLabel()}
					base = renderProbe(t, ir)
				}
				if record.name == "sprite" {
					ir.Sprites = []scene.SpriteIR{probeSprite()}
					base = renderProbe(t, ir)
				}
				value := record.at(&ir)
				if strings.HasPrefix(name, "EnvIntensity") || name == "EnvRotation" {
					ir.Environment.EnvMap = "/env/studio.hdr"
					base := renderProbe(t, ir)
					setProbe(t, name, value.FieldByName(name))
					if bytes.Equal(renderProbe(t, ir).Image.Pix, base.Image.Pix) {
						t.Errorf("%s changes no pixel; move it to the ignored list", name)
					}
					return
				}
				field := value.FieldByName(name)
				if slices.Contains(lineFields, name) && record.name != "points" {
					// These fields say something about a record of lines only.
					value.FieldByName("Kind").SetString("lines")
					value.FieldByName("Points").Set(reflect.ValueOf(acrossLine().Points))
					value.FieldByName("LineDash").Set(reflect.ValueOf(&on))
					base = renderProbe(t, ir)
				}
				if strings.HasPrefix(name, "DiffuseTransmission") && name != "DiffuseTransmission" {
					setProbe(t, "DiffuseTransmission", value.FieldByName("DiffuseTransmission")) // The rest colors it.
					base = renderProbe(t, ir)
				}
				if strings.HasPrefix(name, "Outline") {
					value.FieldByName("Selected").SetBool(true) // Only a selected mesh has an outline.
					base = renderProbe(t, ir)
				}
				if strings.HasPrefix(name, "Overlay") {
					// An overlay shows through a box in front, and the later of two hides the other.
					cover := scene.ObjectIR{ID: "cover", Kind: "box", Width: 1, Height: 1, Depth: 1, Z: 1.5, Color: "#2040ff"}
					if name == "OverlayOrder" {
						cover.Overlay, cover.OverlayOrder = "always", 1
						value.FieldByName("Overlay").SetString("always")
					}
					ir.Objects = append(ir.Objects, cover)
					value = record.at(&ir)
					base = renderProbe(t, ir)
				}
				switch name {
				case "Terrain":
					field.Set(reflect.ValueOf((&scene.Terrain{Heightmap: &scene.Heightmap{Columns: 2, Rows: 2, Data: []uint16{0, 0, 0, 0}}, Width: 8}).SceneIR()))
				case "Overlay":
					value.FieldByName(name).SetString("always")
				case "OverlayOrder":
					value.FieldByName(name).SetInt(2)
				case "Points":
					field.Set(reflect.ValueOf([]scene.Vector3{scene.Vec3(0, 1, 0), scene.Vec3(0, -1, 0)}))
				case "LineSegments":
					value.FieldByName("Points").Set(reflect.ValueOf([]scene.Vector3{scene.Vec3(-1, 0, 0), scene.Vec3(1, 0, 0), scene.Vec3(0, 1, 0)}))
					base = renderProbe(t, ir)
					field.Set(reflect.ValueOf([][2]int{{0, 1}}))
				case "LineWidth", "DashSize", "GapSize", "OutlineWidth":
					field.SetFloat(7)
				case "LineDash":
					field.Set(reflect.ValueOf(new(bool)))
				case "BlendMode":
					if glass := value.FieldByName("Transmission"); glass.IsValid() {
						glass.SetFloat(0) // Glass has a blend mode of its own.
						base = renderProbe(t, ir)
					}
					setProbe(t, name, field)
				case "Transforms":
					field.Set(reflect.ValueOf(trsMatrix(0.5, 0.3, 0, 0, 0, 0, 1, 1, 1)))
				case "CastShadow":
					field.SetBool(false)
				case "ReceiveShadow":
					ir.Objects = append(ir.Objects, scene.ObjectIR{ID: "roof", Kind: "box", Width: 6, Height: 0.1, Depth: 6, Y: 1.6, CastShadow: true})
					value = record.at(&ir)
					base = renderProbe(t, ir)
					value.FieldByName(name).SetBool(false)
				case "PlanarReflection":
					// Glass is not in the mirror, so the probe is a plain box here.
					ir.Objects = []scene.ObjectIR{{ID: "probe", Kind: "box", Width: 2, Height: 2, Depth: 0.2, Color: "#ff0000"}}
					ir.Environment.Ocean = &scene.Ocean{Level: -0.4, Reflections: &scene.OceanReflections{Mode: "planar"}}
					base = renderProbe(t, ir)
					record.at(&ir).FieldByName(name).Set(reflect.ValueOf(scene.Bool(false)))
				case "Vertices":
					field.Set(reflect.ValueOf(&scene.MeshVertices{Positions: []float64{-1, -1, 0, 1, -1, 0, 0, 1, 0}}))
				default:
					setProbe(t, name, field)
				}
				result := renderProbe(t, ir)
				if bytes.Equal(result.Image.Pix, base.Image.Pix) {
					t.Errorf("%s changes no pixel; move it to the ignored list", name)
				}
				for _, d := range result.Bundle.Diagnostics {
					if strings.HasSuffix(d.Code, "_fields_ignored") {
						t.Errorf("%s shades and must not be reported: %s", name, d.Message)
					}
				}
			})
		}
	}
}

// TestDroppedRecordsAreReported covers the records that draw nothing. The poster
// gate rejects an image with such a record.
func TestDroppedRecordsAreReported(t *testing.T) {
	base := renderProbe(t, probeScene())
	off := false
	for _, tc := range []struct {
		code string
		add  func(*scene.SceneIR)
	}{
		{"splat", func(ir *scene.SceneIR) { ir.Splats = []scene.SplatIR{{ID: "probe"}} }},
		{"ribbon", func(ir *scene.SceneIR) { ir.Ribbons = []scene.RibbonIR{{ID: "probe"}} }},
		{"deformable", func(ir *scene.SceneIR) { ir.Deformables = []scene.DeformableIR{{ID: "probe"}} }},
		{"", func(ir *scene.SceneIR) { ir.Deformables = []scene.DeformableIR{{ID: "probe", Enabled: &off}} }},
		{"model", func(ir *scene.SceneIR) { ir.Models = []scene.ModelIR{{ObjectIR: scene.ObjectIR{ID: "probe"}}} }},
		{"label", func(ir *scene.SceneIR) { ir.Labels = []scene.LabelIR{{ID: "probe"}} }},
		{"sprite", func(ir *scene.SceneIR) { ir.Sprites = []scene.SpriteIR{{ID: "probe"}} }},
		{"html", func(ir *scene.SceneIR) { ir.HTML = []scene.HTMLIR{{ID: "probe"}} }},
	} {
		ir := probeScene()
		tc.add(&ir)
		result := renderProbe(t, ir)
		if !bytes.Equal(result.Image.Pix, base.Image.Pix) {
			t.Errorf("a %s record now draws; remove its diagnostic", tc.code)
		}
		dropped := droppedRecords(result.Bundle.Diagnostics)
		if tc.code == "" {
			if len(dropped) != 0 {
				t.Errorf("a disabled record is reported: %+v", dropped)
			}
		} else if len(dropped) != 1 || dropped[0].Code != "scene.preview.unsupported_"+tc.code || dropped[0].Target != "probe" {
			t.Errorf("%s: dropped = %+v, want one entry", tc.code, dropped)
		}
	}
}

// TestShadowRequestsThatChangeNothingAreReported covers the shadow settings of
// lights, whose effect depends on the kind of light.
func TestShadowRequestsThatChangeNothingAreReported(t *testing.T) {
	// ReceiveShadow used to be ignored and named here.
	ir := probeScene()
	base := renderProbe(t, ir)
	ir.Objects[1].ReceiveShadow = false
	result := renderProbe(t, ir)
	if bytes.Equal(result.Image.Pix, base.Image.Pix) {
		t.Error("the floor keeps its shadow without ReceiveShadow")
	}
	if message := messageFor(result, "scene.preview.object_fields_ignored"); strings.Contains(message, "receiveShadow") {
		t.Errorf("receiveShadow is drawn and must not be named: %q", message)
	}

	ir = probeScene()
	lamp := scene.LightIR{ID: "lamp", Kind: "hemisphere", Color: "#ffffff", Intensity: 0.5}
	ir.Lights = append(ir.Lights, lamp)
	base = renderProbe(t, ir)
	ir.Lights[1].CastShadow = true
	result = renderProbe(t, ir)
	if !bytes.Equal(result.Image.Pix, base.Image.Pix) {
		t.Error("a hemisphere light now casts a shadow; update countShadowRequests")
	}
	if message := messageFor(result, "scene.preview.light_fields_ignored"); !strings.Contains(message, "castShadow(1)") {
		t.Errorf("castShadow is not named: %q", message)
	}

	// The cascades have a fixed size and bias.
	ir = probeScene()
	base = renderProbe(t, ir)
	ir.Lights[0].ShadowBias, ir.Lights[0].ShadowSize, ir.Lights[0].ShadowSoftness = 0.05, 512, 0.5
	result = renderProbe(t, ir)
	if !bytes.Equal(result.Image.Pix, base.Image.Pix) {
		t.Error("the shadow settings of the first directional light now change the frame; update countShadowRequests")
	}
	if message := messageFor(result, "scene.preview.light_fields_ignored"); !strings.Contains(message, "shadowBias(1), shadowSize(1), shadowSoftness(1)") {
		t.Errorf("the shadow settings are not named: %q", message)
	}
}

// TestLocalShadowSettingsShade checks the same settings on the lights that have
// shadow maps of their own.
func TestLocalShadowSettingsShade(t *testing.T) {
	for _, kind := range []string{"point", "spot", "directional"} {
		ir := probeScene()
		ir.Lights[0].CastShadow = kind == "directional" // it takes the cascades
		ir.Lights = append(ir.Lights, scene.LightIR{ID: "lamp", Kind: kind, Color: "#ffffff", Intensity: 9, X: -4, Y: 0.5, DirectionX: 1, DirectionY: -0.1})
		last := renderProbe(t, ir)
		lamp := &ir.Lights[1]
		softness := 0.9
		if kind == "spot" {
			// 0.9 moves the shadow edge of this lamp by less than one step of a color
			// channel, so a softness beyond the documented 1 makes it visible.
			softness = 40
		}
		steps := []func(){func() { lamp.CastShadow = true }, func() { lamp.ShadowBias = 0.3 }, func() { lamp.ShadowBias = 0; lamp.ShadowSize = 1024 }, func() { lamp.ShadowSoftness = softness }}
		for i, step := range steps {
			step()
			result := renderProbe(t, ir)
			if bytes.Equal(result.Image.Pix, last.Image.Pix) {
				t.Errorf("%s: shadow setting %d changes no pixel", kind, i)
			}
			if message := messageFor(result, "scene.preview.light_fields_ignored"); message != "" {
				t.Errorf("%s: shadow setting %d is reported: %s", kind, i, message)
			}
			last = result
		}
	}
}

// TestPageSettingsAreReportedFromPropsAndJSON checks that a live value and its
// serialized form give the same note.
func TestPageSettingsAreReportedFromPropsAndJSON(t *testing.T) {
	yes := true
	props := scene.Props{
		Graph:      scene.NewGraph(scene.Mesh{ID: "box", Geometry: scene.BoxGeometry{Width: 1, Height: 1, Depth: 1}}),
		AutoRotate: &yes, MSAASamples: 4, ScrollCameraEnd: 3, XR: &scene.XR{},
	}
	want := messageOf(propsDiagnostics(props))
	for _, name := range []string{"autoRotate", "msaaSamples", "scrollCameraEnd", "xr"} {
		if !strings.Contains(want, name) {
			t.Errorf("%s is not named: %q", name, want)
		}
	}
	data, err := json.Marshal(props)
	if err != nil {
		t.Fatal(err)
	}
	if got := messageOf(envelopeDiagnostics(data)); got != want {
		t.Errorf("JSON note = %q\nprops note = %q", got, want)
	}
	result, err := RenderJSON(data, Options{Width: 32, Height: 24})
	if err != nil {
		t.Fatal(err)
	}
	if got := messageFor(result, "scene.preview.props_fields_ignored"); got != want {
		t.Errorf("RenderJSON reports %q, want %q", got, want)
	}
	if notes := propsDiagnostics(scene.Props{Camera: scene.PerspectiveCamera{FOV: 40}}); len(notes) != 0 {
		t.Errorf("plain props are reported: %+v", notes)
	}
}

func messageOf(notes []engine.RenderDiagnostic) string {
	if len(notes) != 1 {
		return ""
	}
	return notes[0].Message
}

// TestIgnoredPostEffectSettingsAreReported checks the parameter lists against
// the frames that the passes draw.
func TestIgnoredPostEffectSettingsAreReported(t *testing.T) {
	ir := probeScene()
	ir.PostEffects = []scene.PostEffectIR{scene.SSAOIR{Radius: 6, Intensity: 1, Slices: 4, Falloff: 0.5}}
	if message := messageFor(renderProbe(t, ir), "scene.preview.post_effect_fields_ignored"); message != "" {
		t.Errorf("an SSAO setting is reported: %s", message)
	}
	ir.PostEffects = []scene.PostEffectIR{scene.TAAIR{HistoryWeight: 0.9}}
	base := renderProbe(t, ir)
	if message := messageFor(base, "scene.preview.post_effect_fields_ignored"); message != "" {
		t.Errorf("a plain TAA effect is reported: %s", message)
	}
	ir.PostEffects = []scene.PostEffectIR{scene.TAAIR{HistoryWeight: 0.9, Upscale: true}}
	result := renderProbe(t, ir)
	if !bytes.Equal(result.Image.Pix, base.Image.Pix) {
		t.Error("TAA upscaling now changes the frame; add it to postEffectParameters")
	}
	message := messageFor(result, "scene.preview.post_effect_fields_ignored")
	if !strings.Contains(message, "taa.upscale") {
		t.Errorf("the ignored TAA setting is not named: %q", message)
	}
}

// TestPlaceholderImagesReachTheResult covers a texture path that names no file
// when the caller gives no asset root.
func TestPlaceholderImagesReachTheResult(t *testing.T) {
	ir := probeScene()
	ir.Objects[0].Texture = "/missing/wood.png"
	ir.Environment.EnvMap = "/missing/studio.hdr"
	var targets []string
	for _, d := range renderProbe(t, ir).Bundle.Diagnostics {
		if d.Code == "scene.native.texture_placeholder" {
			targets = append(targets, d.Target)
		}
	}
	slices.Sort(targets)
	if !slices.Equal(targets, []string{"/missing/studio.hdr", "/missing/wood.png"}) {
		t.Errorf("placeholder targets = %v", targets)
	}
}
