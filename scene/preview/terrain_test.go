package preview

import (
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"image"
	"math"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"m31labs.dev/gosx/engine"
	"m31labs.dev/gosx/scene"
)

// worldIn returns the World of a frame, or an empty one.
func worldIn(frame engine.RenderBundle) engine.RenderWorld {
	if frame.Environment.World == nil {
		return engine.RenderWorld{}
	}
	return *frame.Environment.World
}

func TestPlainSceneHasNoWorld(t *testing.T) {
	frame := BundleIR(probeScene(), Options{})
	if frame.Environment.World != nil {
		t.Errorf("a plain scene gets the world %+v", *frame.Environment.World)
	}
}

func hills() *scene.Terrain {
	heights := &scene.Heightmap{Columns: 65, Rows: 65, Data: make([]uint16, 65*65)}
	for i := range heights.Data {
		heights.Data[i] = uint16(32768 + 20000*math.Sin(float64(i%65)*0.3)*math.Cos(float64(i/65)*0.2))
	}
	return &scene.Terrain{Heightmap: heights, Width: 64, HeightScale: 12, Position: scene.Vector3{X: 3, Y: -8, Z: -2},
		Layers: []scene.TerrainLayer{{Color: "#40c040"}, {Color: "#c04040", MinSlope: 30}}}
}

func terrainProps(ground *scene.Terrain) scene.Props {
	return scene.Props{Background: "#000000", Camera: scene.PerspectiveCamera{Position: scene.Vec3(3, 40, 40), Rotation: scene.Euler{X: -0.8}, FOV: 50, Near: 0.1, Far: 200},
		Environment: scene.Environment{AmbientColor: "#ffffff", AmbientIntensity: 0.3, Terrain: ground},
		Graph:       scene.NewGraph(scene.DirectionalLight{ID: "sun", Color: "#ffffff", Intensity: 2, Direction: scene.Vec3(-0.5, -1, -0.3)})}
}

func renderTerrainPicture(t *testing.T, props scene.Props, options Options) *Result {
	t.Helper()
	options.Width, options.Height = 80, 60
	result, err := Render(props, options)
	if err != nil {
		t.Fatal(err)
	}
	return result
}

// TestTerrainStandsWhereItsHeightsAre puts a small bright box just above and just below
// the height that gameplay code gets, and looks down on it.
func TestTerrainStandsWhereItsHeightsAre(t *testing.T) {
	ground := hills()
	for i := range 8 {
		x, z := -20+float64(i)*5.3, 18-float64(i)*4.1
		for _, above := range []bool{true, false} {
			y := ground.HeightAt(x, z) - 0.15
			if above {
				y += 0.3
			}
			props := terrainProps(ground)
			props.Camera = scene.PerspectiveCamera{Position: scene.Vec3(x, 30, z), Rotation: scene.Euler{X: -math.Pi / 2}, FOV: 1, Near: 0.1, Far: 100}
			props.Graph.Nodes = append(props.Graph.Nodes, scene.Mesh{ID: "mark", Position: scene.Vec3(x, y, z),
				Geometry: scene.BoxGeometry{Width: 0.1, Height: 0.001, Depth: 0.1}, Material: scene.FlatMaterial{Color: "#0000ff"}})
			c := renderTerrainPicture(t, props, Options{}).Image.RGBAAt(40, 30)
			if blue := c.B > 150 && c.R < 60; blue != above {
				t.Errorf("at %g, %g a mark %v the ground shows %v", x, z, map[bool]string{true: "over", false: "under"}[above], c)
			}
		}
	}
}

func rawHeights(heights *scene.Heightmap) (raw []byte) {
	for _, v := range heights.Data {
		raw = binary.LittleEndian.AppendUint16(raw, v)
	}
	return raw
}

func TestTerrainLoadsItsHeights(t *testing.T) {
	folder := t.TempDir()
	raw := rawHeights(hills().Heightmap)
	if err := os.WriteFile(filepath.Join(folder, "hills.r16"), raw, 0o600); err != nil {
		t.Fatal(err)
	}
	want := renderTerrainPicture(t, terrainProps(hills()), Options{})
	bare := renderTerrainPicture(t, terrainProps(nil), Options{})
	if same(want, bare) {
		t.Fatal("the terrain draws nothing")
	}
	ground := hills()
	ground.Src = "/hills.r16"
	if got := renderTerrainPicture(t, terrainProps(ground), Options{}); !same(got, want) {
		t.Error("props with a heightmap and a Src do not show the heightmap")
	}
	for _, tc := range []struct {
		src, reason string
	}{{"/hills.r16", ""}, {"data:application/octet-stream;base64," + base64.StdEncoding.EncodeToString(raw), ""},
		{"/other.r16", "no asset root"}, {"https://example.com/hills.r16", "local files only"}, {"data:,abc", "not base64"}} {
		ground.Src = tc.src
		frame := BundleIR(terrainProps(ground).SceneIR(), Options{AssetRoots: []string{folder}})
		notes := slices.ContainsFunc(frame.Diagnostics, func(d engine.RenderDiagnostic) bool {
			return d.Code == "scene.preview.terrain_unreadable" && strings.Contains(d.Message, tc.reason)
		})
		if tc.reason != "" {
			if !notes || worldIn(frame).Terrain != nil {
				t.Errorf("%s is not reported: %+v", tc.src, frame.Diagnostics)
			}
			continue
		}
		if notes || worldIn(frame).Terrain == nil || !slices.Equal(worldIn(frame).Terrain.Heights, raw) {
			t.Errorf("%.40s does not give the heights", tc.src)
		}
	}
}

func TestTerrainSurvivesJSON(t *testing.T) {
	ground := hills()
	ground.Splat = &scene.SplatMap{Columns: 2, Rows: 1, Data: []byte{0, 0, 0, 255, 255, 0, 0, 255}}
	props := terrainProps(ground)
	data, err := json.Marshal(props.SceneIR())
	if err != nil {
		t.Fatal(err)
	}
	var ir scene.SceneIR
	if err := json.Unmarshal(data, &ir); err != nil {
		t.Fatal(err)
	}
	frame := BundleIR(ir, Options{})
	got := worldIn(frame).Terrain
	if got == nil || len(got.Layers) != 2 || got.Layers[1].MinSlope != 30 || got.Splat == nil || got.MinX != -29 || got.BaseY != -8 {
		t.Fatalf("the terrain arrives as %+v", got)
	}
	ir.Environment.Terrain.Splat.Data = "AAAA"
	frame = BundleIR(ir, Options{})
	if worldIn(frame).Terrain == nil || worldIn(frame).Terrain.Splat != nil ||
		!slices.ContainsFunc(frame.Diagnostics, func(d engine.RenderDiagnostic) bool { return d.Code == "scene.preview.terrain_splat_invalid" }) {
		t.Errorf("a short splat map is not reported: %+v", frame.Diagnostics)
	}
}

// TestTerrainTakesEffectsOfTheScene checks that fog, ambient occlusion and reflections
// see the ground.
func TestTerrainTakesEffectsOfTheScene(t *testing.T) {
	plain := renderTerrainPicture(t, terrainProps(hills()), Options{}).Image
	lower := func(picture *image.RGBA) (sum int) {
		for y := 25; y < 60; y++ {
			for x := range 80 {
				sum += int(picture.RGBAAt(x, y).G)
			}
		}
		return sum
	}
	foggy := terrainProps(hills())
	foggy.Environment.FogColor, foggy.Environment.FogDensity = "#ffffff", 0.05
	if lower(renderTerrainPicture(t, foggy, Options{}).Image) < lower(plain)*11/10 {
		t.Error("fog leaves the ground as it is")
	}
	shaded := terrainProps(hills())
	shaded.PostFX.Effects = []scene.PostEffect{scene.GTAO{Radius: 6, Intensity: 2}}
	if lower(renderTerrainPicture(t, shaded, Options{}).Image) >= lower(plain) {
		t.Error("ambient occlusion leaves the ground as it is")
	}
}

func TestTerrainWithTilesIsReported(t *testing.T) {
	ground := hills()
	tiled := &scene.Terrain{Width: ground.Width, HeightScale: ground.HeightScale, Tiles: []scene.TerrainTile{{Heightmap: ground.Heightmap}}}
	if err := tiled.Validate(); err != nil {
		t.Fatal(err)
	}
	drawn, notes := renderTerrain(tiled.SceneIR(), &textureResolver{})
	if drawn != nil || len(notes) != 1 || notes[0].Code != "scene.preview.terrain_tiles_unsupported" {
		t.Errorf("a terrain with tiles gives %v and the notes %v", drawn, notes)
	}
}
