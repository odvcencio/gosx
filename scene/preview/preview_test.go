package preview_test

import (
	"bytes"
	"encoding/json"
	"image"
	"image/color"
	"math"
	"slices"
	"testing"

	"m31labs.dev/gosx/scene"
	"m31labs.dev/gosx/scene/preview"
)

func TestRenderTypedSceneProducesVisiblePixels(t *testing.T) {
	props := scene.Props{
		Background:    "#05080c",
		Controls:      scene.ControlOrbit,
		ControlTarget: scene.Vec3(0, 0, 0),
		Camera:        scene.PerspectiveCamera{Position: scene.Vec3(0, 2.5, 5), FOV: 48, Near: 0.1, Far: 50},
		Environment:   scene.Environment{AmbientColor: "#ffffff", AmbientIntensity: 0.45},
		Graph: scene.NewGraph(scene.Mesh{
			ID: "authoring-cube", Geometry: scene.BoxGeometry{Width: 2, Height: 2, Depth: 2},
			Material: scene.StandardMaterial{Color: "#69e3c7", Roughness: 0.4},
		}),
	}
	result, err := preview.Render(props, preview.Options{Width: 128, Height: 96, DisableShadows: true, DisablePostFX: true})
	if err != nil {
		t.Fatal(err)
	}
	if len(result.Bundle.InstancedMeshes) != 1 || len(result.Bundle.Materials) != 1 {
		t.Fatalf("unexpected native bundle: %+v", result.Bundle)
	}
	background := color.RGBA{R: 5, G: 8, B: 12, A: 255}
	if countDifferent(result.Image, background) < 50 {
		t.Fatal("typed preview did not rasterize enough non-background pixels")
	}
	var encoded bytes.Buffer
	if err := preview.WritePNG(&encoded, result); err != nil {
		t.Fatal(err)
	}
	if !bytes.HasPrefix(encoded.Bytes(), []byte("\x89PNG\r\n\x1a\n")) {
		t.Fatal("preview output is not PNG")
	}
}

func TestRenderJSONAcceptsRuntimePropsEnvelope(t *testing.T) {
	data := []byte(`{
		"background":"#010203",
		"camera":{"x":0,"y":0,"z":5,"fov":50,"near":0.1,"far":20},
		"scene":{"objects":[{"id":"sphere","kind":"sphere","radius":1,"segments":8,"color":"#ff8060"}]}
	}`)
	result, err := preview.RenderJSON(data, preview.Options{Width: 96, Height: 64, DisableShadows: true, DisablePostFX: true})
	if err != nil {
		t.Fatal(err)
	}
	if result.Bundle.Background != "#010203" || len(result.Bundle.InstancedMeshes) != 1 {
		t.Fatalf("runtime props were not preserved: %+v", result.Bundle)
	}
}

func TestRenderWaterProducesAnimatedNativeVisualEvidence(t *testing.T) {
	props := scene.Props{
		Background: "#02070b", Controls: scene.ControlOrbit, ControlTarget: scene.Vec3(0, -0.5, 0),
		Camera:      scene.PerspectiveCamera{Position: scene.Vec3(1.2695827068526726, 1.1904730469627978, 3.395653196065958), FOV: 45, Near: 0.01, Far: 100},
		Environment: scene.Environment{AmbientColor: "#d8edf2", AmbientIntensity: 0.2},
		Graph: scene.NewGraph(scene.WaterSystem{
			ID: "water-main", Resolution: 256, SurfaceResolution: 201,
			PoolWidth: 1, PoolHeight: 1, PoolLength: 1, SeedDrops: 20, DropStrength: 0.01,
			ShallowColor: "#7ad1eb", DeepColor: "#082e57", AboveWaterColor: scene.Vec3(0.25, 1, 1.25),
			Caustics: true, Reflection: true, Refraction: true,
		}),
	}
	first, err := preview.Render(props, preview.Options{Width: 160, Height: 100, Time: 0, DisableShadows: true, DisablePostFX: true})
	if err != nil {
		t.Fatal(err)
	}
	second, err := preview.Render(props, preview.Options{Width: 160, Height: 100, Time: 0.75, DisableShadows: true, DisablePostFX: true})
	if err != nil {
		t.Fatal(err)
	}
	if len(first.Bundle.InstancedMeshes) != 6 || first.Bundle.InstancedMeshes[5].InstanceCount != 4096 {
		t.Fatalf("native water bundle did not contain pool + bounded heightfield: %+v", first.Bundle.InstancedMeshes)
	}
	for _, diagnostic := range first.Bundle.Diagnostics {
		if diagnostic.Code == "scene.preview.unsupported_water" {
			t.Fatalf("water must no longer be unsupported in native preview: %+v", diagnostic)
		}
	}
	if changed := countImageDifferences(first.Image, second.Image); changed < 40 {
		t.Fatalf("native water animation changed only %d pixels", changed)
	}
}

func countDifferent(image interface{ RGBAAt(int, int) color.RGBA }, background color.RGBA) int {
	count := 0
	for y := 0; y < 96; y++ {
		for x := 0; x < 128; x++ {
			if image.RGBAAt(x, y) != background {
				count++
			}
		}
	}
	return count
}

func countImageDifferences(a, b interface {
	Bounds() image.Rectangle
	RGBAAt(int, int) color.RGBA
}) int {
	count := 0
	bounds := a.Bounds().Intersect(b.Bounds())
	for y := bounds.Min.Y; y < bounds.Max.Y; y++ {
		for x := bounds.Min.X; x < bounds.Max.X; x++ {
			if a.RGBAAt(x, y) != b.RGBAAt(x, y) {
				count++
			}
		}
	}
	return count
}

func TestAuthoredCameraRotationMatchesOrbitView(t *testing.T) {
	props := scene.Props{
		Controls: scene.ControlOrbit,
		Camera: scene.PerspectiveCamera{
			Position: scene.Vec3(0, 1, 1), FOV: 45,
		},
	}
	orbit := preview.Bundle(props, preview.Options{}).Camera
	props.Camera.Rotation = scene.Euler{X: -math.Pi / 4}
	authored := preview.Bundle(props, preview.Options{}).Camera
	if authored != orbit || authored.RotationX != math.Pi/4 {
		t.Fatalf("authored camera = %+v, orbit camera = %+v", authored, orbit)
	}
}

// compressedChunk8 packs values as one 8-bit scalar-quantized chunk, the
// same wire shape compressSceneIR emits, for tests that hand-build a
// compressed SceneIR without the producer.
func compressedChunk8(values []float64) []scene.CompressedArray {
	minVal, maxVal := values[0], values[0]
	for _, v := range values[1:] {
		minVal = min(minVal, v)
		maxVal = max(maxVal, v)
	}
	packed := make([]byte, len(values))
	for i, v := range values {
		idx := 0
		if maxVal > minVal {
			idx = int(math.Round((v - minVal) / (maxVal - minVal) * 255))
		}
		packed[i] = byte(idx)
	}
	return []scene.CompressedArray{{
		Packed: packed, Norm: float32(minVal), MaxVal: float32(maxVal),
		Dim: len(values), BitWidth: 8, Count: len(values),
	}}
}

func TestBundleIRDecodesCompressedStreams(t *testing.T) {
	makeProps := func(compression *scene.Compression) scene.Props {
		return scene.Props{
			Compression: compression,
			Camera:      scene.PerspectiveCamera{Position: scene.Vec3(0, 2, 7), FOV: 50, Near: 0.1, Far: 100},
			Graph: scene.NewGraph(
				scene.InstancedMesh{
					ID: "cubes", Count: 2,
					Geometry:  scene.BoxGeometry{Width: 1, Height: 1, Depth: 1},
					Material:  scene.FlatMaterial{Color: "#ff8060"},
					Positions: []scene.Vector3{scene.Vec3(-2, 0, 0), scene.Vec3(3, 1, 0)},
					Rotations: []scene.Euler{{}, {}},
					Scales:    []scene.Vector3{scene.Vec3(1, 1, 1), scene.Vec3(1, 1, 1)},
				},
				scene.Points{
					ID: "cloud", Count: 2,
					Positions: []scene.Vector3{scene.Vec3(1, 2, 3), scene.Vec3(-1, 0.5, 2)},
					Sizes:     []float64{1, 2},
					Color:     "#ffffff", Size: 0.1,
				},
			),
		}
	}
	times := []float64{0, 1}
	values := []float64{0, 0, 0, 2, 0, 0}
	rawIR := makeProps(nil).SceneIR()
	rawIR.Animations = append(rawIR.Animations, scene.AnimationClipIR{
		Name: "slide", Duration: 1,
		Channels: []scene.AnimationChannelIR{{
			TargetNode: 0, Property: "translation", Times: times, Values: values,
		}},
	})
	compressedIR := makeProps(&scene.Compression{BitWidth: 12}).SceneIR()
	if len(compressedIR.InstancedMeshes) != 1 || len(compressedIR.InstancedMeshes[0].CompressedTransforms) == 0 || len(compressedIR.InstancedMeshes[0].Transforms) != 0 {
		t.Fatalf("test setup: compressed IR did not clear raw transforms: %+v", compressedIR.InstancedMeshes)
	}
	if len(compressedIR.Points) != 1 || len(compressedIR.Points[0].CompressedPositions) == 0 || len(compressedIR.Points[0].Positions) != 0 {
		t.Fatalf("test setup: compressed IR did not clear raw positions: %+v", compressedIR.Points)
	}
	compressedIR.Animations = append(compressedIR.Animations, scene.AnimationClipIR{
		Name: "slide", Duration: 1,
		Channels: []scene.AnimationChannelIR{{
			TargetNode:       0,
			Property:         "translation",
			CompressedTimes:  compressedChunk8(times),
			CompressedValues: compressedChunk8(values),
		}},
	})

	opts := preview.Options{Width: 64, Height: 48}
	raw := preview.BundleIR(rawIR, opts)
	got := preview.BundleIR(compressedIR, opts)

	if len(got.InstancedMeshes) != len(raw.InstancedMeshes) || len(raw.InstancedMeshes) != 1 {
		t.Fatalf("instanced meshes: raw %d compressed %d", len(raw.InstancedMeshes), len(got.InstancedMeshes))
	}
	if got.InstancedMeshes[0].InstanceCount != raw.InstancedMeshes[0].InstanceCount || got.InstancedMeshes[0].InstanceCount != 2 {
		t.Fatalf("instance count: raw %d compressed %d, want 2", raw.InstancedMeshes[0].InstanceCount, got.InstancedMeshes[0].InstanceCount)
	}
	wantTranslations := [][3]float64{{-2, 0, 0}, {3, 1, 0}}
	for i, want := range wantTranslations {
		base := i * 16
		for axis := 0; axis < 3; axis++ {
			if delta := math.Abs(got.InstancedMeshes[0].Transforms[base+12+axis] - want[axis]); delta > 0.01 {
				t.Errorf("instance %d axis %d translation = %v, want %v (delta %v)", i, axis, got.InstancedMeshes[0].Transforms[base+12+axis], want[axis], delta)
			}
		}
	}
	if len(got.Points) != 1 || len(raw.Points) != 1 {
		t.Fatalf("points: raw %d compressed %d", len(raw.Points), len(got.Points))
	}
	wantPositions := []float64{1, 2, 3, -1, 0.5, 2}
	if len(got.Points[0].Positions) != len(wantPositions) {
		t.Fatalf("point positions = %v, want %v", got.Points[0].Positions, wantPositions)
	}
	for i, want := range wantPositions {
		if delta := math.Abs(got.Points[0].Positions[i] - want); delta > 0.01 {
			t.Errorf("point coordinate %d = %v, want %v (delta %v)", i, got.Points[0].Positions[i], want, delta)
		}
	}
	for i, want := range []float64{1, 2} {
		if i >= len(got.Points[0].Sizes) || math.Abs(got.Points[0].Sizes[i]-want) > 0.01 {
			t.Errorf("point size %d = %v, want %v", i, got.Points[0].Sizes, want)
		}
	}
	if len(got.Animations) != 1 || len(got.Animations[0].Channels) != 1 {
		t.Fatalf("animations = %+v", got.Animations)
	}
	channel := got.Animations[0].Channels[0]
	if len(channel.Times) != len(times) || len(channel.Values) != len(values) {
		t.Fatalf("animation channel times=%v values=%v, want times=%v values=%v", channel.Times, channel.Values, times, values)
	}
	for i, want := range times {
		if math.Abs(channel.Times[i]-want) > 1e-6 {
			t.Errorf("animation time %d = %v, want %v", i, channel.Times[i], want)
		}
	}
	for i, want := range values {
		if math.Abs(channel.Values[i]-want) > 1e-6 {
			t.Errorf("animation value %d = %v, want %v", i, channel.Values[i], want)
		}
	}
}

func TestBundleIRPreservesAnimationTargetID(t *testing.T) {
	ir := scene.SceneIR{
		Lights: []scene.LightIR{
			{ID: "key", Kind: "point", Intensity: 1, X: 2, Y: 3, Z: 4},
			{ID: "fill", Kind: "point", Intensity: 0.5, X: -2, Y: 1, Z: 3},
		},
		Objects: []scene.ObjectIR{{ID: "hero", Kind: "cube", Size: 1, Color: "#ff8060"}},
		Animations: []scene.AnimationClipIR{{
			Name: "slide", Duration: 1,
			Channels: []scene.AnimationChannelIR{{
				TargetNode: 2, TargetID: "hero", Property: "translation",
				Times: []float64{0, 1}, Values: []float64{0, 0, 0, 2, 0, 0}, Interpolation: "LINEAR",
			}},
		}},
	}
	bundle := preview.BundleIR(ir, preview.Options{Width: 96, Height: 64, Camera: cameraAt(0, 2, 6)})
	if len(bundle.Animations) != 1 || len(bundle.Animations[0].Channels) != 1 {
		t.Fatalf("animations = %+v", bundle.Animations)
	}
	if target := bundle.Animations[0].Channels[0].TargetID; target != "hero" {
		t.Fatalf("animation TargetID = %q, want %q", target, "hero")
	}
	render := func(at float64) *preview.Result {
		result, err := preview.RenderIR(ir, preview.Options{
			Width: 96, Height: 64, Time: at, Camera: cameraAt(0, 2, 6),
			DisableShadows: true, DisablePostFX: true,
		})
		if err != nil {
			t.Fatal(err)
		}
		return result
	}
	if changed := countImageDifferences(render(0).Image, render(0.5).Image); changed == 0 {
		t.Fatal("animated mesh did not move between t=0 and t=0.5")
	}
}

func TestRenderJSONMatchesTypedOrbitCamera(t *testing.T) {
	props := scene.Props{
		Background:    "#05080c",
		Controls:      scene.ControlOrbit,
		ControlTarget: scene.Vec3(0, 1, 0),
		Camera:        scene.PerspectiveCamera{Position: scene.Vec3(5, 0, 0), FOV: 50, Near: 0.1, Far: 100},
		Graph: scene.NewGraph(scene.Mesh{
			ID: "cube", Geometry: scene.BoxGeometry{Width: 1, Height: 1, Depth: 1},
			Material: scene.StandardMaterial{Color: "#69e3c7"},
		}),
	}
	data, err := json.Marshal(props)
	if err != nil {
		t.Fatal(err)
	}
	opts := preview.Options{Width: 96, Height: 64, DisableShadows: true, DisablePostFX: true}
	typed, err := preview.Render(props, opts)
	if err != nil {
		t.Fatal(err)
	}
	viaJSON, err := preview.RenderJSON(data, opts)
	if err != nil {
		t.Fatal(err)
	}
	if viaJSON.Bundle.Camera != typed.Bundle.Camera {
		t.Fatalf("JSON camera = %+v, typed camera = %+v", viaJSON.Bundle.Camera, typed.Bundle.Camera)
	}
	if changed := countImageDifferences(typed.Image, viaJSON.Image); changed != 0 {
		t.Fatalf("JSON and typed renders differ in %d pixels", changed)
	}
}

// TestOrthographicCameraReachesTheFrame checks the parallel projection through
// typed props, their JSON form and an Options override.
func TestOrthographicCameraReachesTheFrame(t *testing.T) {
	box := func(id string, x, z float64) scene.Mesh {
		return scene.Mesh{ID: id, Geometry: scene.BoxGeometry{Width: 1, Height: 1, Depth: 1},
			Material: scene.StandardMaterial{Color: "#ffffff"}, Position: scene.Vec3(x, 0, z)}
	}
	props := scene.Props{
		Background:         "#000000",
		OrthographicCamera: &scene.OrthographicCamera{Position: scene.Vec3(0, 0, 10), Left: -4, Right: 4, Top: 3, Bottom: -3, Near: 0.1, Far: 50},
		Environment:        scene.Environment{AmbientColor: "#ffffff", AmbientIntensity: 1},
		Graph:              scene.NewGraph(box("near", -2, 0), box("far", 2, -20)),
	}
	opts := preview.Options{Width: 80, Height: 60, DisablePostFX: true}
	typed, err := preview.Render(props, opts)
	if err != nil {
		t.Fatal(err)
	}
	// One world unit is ten pixels, whatever the depth. FXAA may soften an edge.
	for _, half := range []image.Rectangle{image.Rect(0, 0, 40, 60), image.Rect(40, 0, 80, 60)} {
		covered := 0
		for y := half.Min.Y; y < half.Max.Y; y++ {
			for x := half.Min.X; x < half.Max.X; x++ {
				if typed.Image.RGBAAt(x, y) != (color.RGBA{A: 255}) {
					covered++
				}
			}
		}
		if covered < 95 || covered > 145 {
			t.Errorf("the box in %v covers %d pixels, want about 100", half, covered)
		}
	}
	data, err := json.Marshal(props)
	if err != nil {
		t.Fatal(err)
	}
	viaJSON, err := preview.RenderJSON(data, opts)
	if err != nil {
		t.Fatal(err)
	}
	if viaJSON.Bundle.Camera != typed.Bundle.Camera || countImageDifferences(typed.Image, viaJSON.Image) != 0 {
		t.Errorf("JSON camera = %+v, typed camera = %+v", viaJSON.Bundle.Camera, typed.Bundle.Camera)
	}
	opts.Camera = &scene.PerspectiveCamera{Position: scene.Vec3(0, 0, 5), FOV: 50}
	if frame := preview.Bundle(props, opts); frame.Camera.Mode != "" {
		t.Errorf("Options.Camera does not replace the authored camera: %+v", frame.Camera)
	}
	opts.OrthographicCamera = &scene.OrthographicCamera{Zoom: 2}
	if frame := preview.Bundle(props, opts); frame.Camera.Mode != "orthographic" || frame.Camera.Zoom != 2 || frame.Camera.Far != 128 {
		t.Errorf("Options.OrthographicCamera is not used: %+v", frame.Camera)
	}
}

// TestEmptyOrthographicCameraIsUsed: only a nil camera leaves the perspective
// one in place, so the typed form and its JSON draw the same picture.
func TestEmptyOrthographicCameraIsUsed(t *testing.T) {
	props := scene.Props{
		Camera:             scene.PerspectiveCamera{Position: scene.Vec3(0, 0, 5), FOV: 50},
		OrthographicCamera: &scene.OrthographicCamera{},
		Graph:              scene.NewGraph(scene.Mesh{ID: "box", Geometry: scene.BoxGeometry{Width: 1, Height: 1, Depth: 1}}),
	}
	typed := preview.Bundle(props, preview.Options{Width: 80, Height: 60})
	if typed.Camera.Mode != "orthographic" {
		t.Errorf("typed camera = %+v, want an orthographic one", typed.Camera)
	}
	data, err := json.Marshal(props)
	if err != nil {
		t.Fatal(err)
	}
	viaJSON, err := preview.RenderJSON(data, preview.Options{Width: 80, Height: 60})
	if err != nil {
		t.Fatal(err)
	}
	if viaJSON.Bundle.Camera != typed.Camera {
		t.Errorf("JSON camera = %+v, typed camera = %+v", viaJSON.Bundle.Camera, typed.Camera)
	}
}

func TestBundleConvertsNarrowFOVDegreesToRadians(t *testing.T) {
	bundle := preview.Bundle(scene.Props{
		Camera: scene.PerspectiveCamera{Position: scene.Vec3(0, 0, 5), FOV: 2, Near: 0.1, Far: 100},
	}, preview.Options{})
	want := 2 * math.Pi / 180
	if delta := math.Abs(bundle.Camera.FOV - want); delta > 1e-12 {
		t.Fatalf("bundle FOV = %v radians, want %v (delta %v)", bundle.Camera.FOV, want, delta)
	}
}

// The native renderer draws no optics glare. Scenes that ask for it, the
// flagship preset among them, still glow: a bloom stands in for it.
func TestBundleDrawsOpticsGlareAsBloom(t *testing.T) {
	glare := &scene.OpticsConfig{Enabled: true, Glare: true, GlareStrength: 0.5}
	cases := []struct {
		name    string
		optics  *scene.OpticsConfig
		effects []scene.PostEffect
		want    []float64 // the intensity of every bloom in the bundle
	}{
		{"glare", glare, nil, []float64{0.5}},
		{"default strength", &scene.OpticsConfig{Enabled: true, Glare: true}, nil, []float64{0.16}},
		{"authored bloom wins", glare, []scene.PostEffect{scene.Bloom{Strength: 0.25}}, []float64{0.25}},
		{"disabled", &scene.OpticsConfig{Glare: true}, nil, nil},
		{"no glare", &scene.OpticsConfig{Enabled: true}, nil, nil},
	}
	for _, c := range cases {
		bundle := preview.Bundle(scene.Props{Environment: scene.Environment{Optics: c.optics}, PostFX: scene.PostFX{Effects: c.effects}}, preview.Options{})
		var got []float64
		for _, effect := range bundle.PostEffects {
			if effect.Kind == "bloom" {
				got = append(got, effect.Intensity)
			}
		}
		if !slices.Equal(got, c.want) {
			t.Errorf("%s: bloom intensities = %v, want %v", c.name, got, c.want)
		}
	}
}
