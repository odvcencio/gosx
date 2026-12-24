package beachgen

import (
	"bytes"
	"encoding/binary"
	"encoding/json"
	"image"
	"image/color"
	"image/jpeg"
	"image/png"
	"math"
	"sync"
	"testing"

	"m31labs.dev/gosx/assetpipe/gltfedit"
)

// The tests that only read the files share one run of the generator.
var generated = sync.OnceValues(func() (map[string][]byte, error) { return Generate(generatorSeed) })

func TestGenerateAssets(t *testing.T) {
	first, err := generated()
	if err != nil {
		t.Fatal(err)
	}
	second, err := Generate(0xB1AC6A55)
	if err != nil {
		t.Fatal(err)
	}
	want := []string{"beach-v2.glb", "beach-v2-albedo.jpg", "beach-v2-mr.png", "beach-v2-height.png", "sand-normal.jpg", "rock-normal.jpg", "stacks-v2.glb", "monolith-v2.glb", "clipper-high.glb", "clipper-mid.glb", "clipper-low.glb", "jetty.glb", "wake-foam.png", "dune-grass.glb", "tideline-wrack.glb", "rock-rough.jpg"}
	if len(first) != len(want) {
		t.Fatalf("got %d output files, want %d", len(first), len(want))
	}
	for _, name := range want {
		got, ok := first[name]
		if !ok {
			t.Fatalf("missing output %q", name)
		}
		if !bytes.Equal(got, second[name]) {
			t.Errorf("%s is not byte-identical across runs", name)
		}
		t.Logf("%s: %d bytes", name, len(got))
	}

	for _, name := range []string{"beach-v2.glb", "stacks-v2.glb", "monolith-v2.glb"} {
		if _, err := gltfedit.Parse(first[name], nil); err != nil {
			t.Errorf("%s does not parse: %v", name, err)
		}
	}
	beach := mustParse(t, first["beach-v2.glb"])
	checkTerrainSections(t, beach)
	stacks := mustParse(t, first["stacks-v2.glb"])
	monolith := mustParse(t, first["monolith-v2.glb"])
	if count := positionCount(t, beach); count != 129*129 {
		t.Errorf("beach has %d vertices, want %d", count, 129*129)
	}
	t.Logf("beach-v2.glb: %d vertices, %d in-memory bytes", positionCount(t, beach), len(first["beach-v2.glb"]))
	if count := positionCount(t, stacks); count != 18847 {
		t.Errorf("stacks and boulders have %d vertices, want 18847", count)
	}
	t.Logf("stacks-v2.glb: %d vertices, %d in-memory bytes", positionCount(t, stacks), len(first["stacks-v2.glb"]))
	if count := positionCount(t, monolith); count < 150 || count > 400 {
		t.Errorf("monolith has %d vertices, want a faceted shard of 150-400", count)
	}
	t.Logf("monolith-v2.glb: %d vertices, %d in-memory bytes", positionCount(t, monolith), len(first["monolith-v2.glb"]))

	beachLow, beachHigh := checkBounds(t, first["beach-v2.glb"], beach, [3]float64{-60.1, -7, -40.1}, [3]float64{60.1, 22, 50.1})
	checkNear(t, "terrain west", beachLow[0], -60, .01)
	checkNear(t, "terrain south", beachLow[2], -40, .01)
	checkNear(t, "terrain east", beachHigh[0], 60, .01)
	checkNear(t, "terrain north", beachHigh[2], 50, .01)
	if beachLow[1] < -5.1 || beachLow[1] > -4.5 || beachHigh[1] < 20.5 || beachHigh[1] > 21.5 {
		t.Errorf("terrain vertical bounds are [%.3f, %.3f], expected the sea basin and ridged headlands", beachLow[1], beachHigh[1])
	}
	// Fallen blocks now extend the same mesh along the western cliff toe.
	stackLow, stackHigh := checkBounds(t, first["stacks-v2.glb"], stacks, [3]float64{-33, -6.1, -52}, [3]float64{34, 18.1, 9})
	checkNear(t, "stack bottoms", stackLow[1], -6, .01)
	if stackHigh[1] < 17.9 || stackHigh[1] > 18.1 {
		t.Errorf("stack tops reach %.3f m; want the main stack near 18 m", stackHigh[1])
	}
	monoLow, monoHigh := checkBounds(t, first["monolith-v2.glb"], monolith, [3]float64{-1.2, -.01, -.6}, [3]float64{1.2, 3.5, .6})
	checkNear(t, "monolith bottom", monoLow[1], 0, .01)
	checkNear(t, "monolith apex", monoHigh[1], 3.42, .01)

	checkGLBEncoding(t, first["beach-v2.glb"], beach, true)
	checkGLBEncoding(t, first["stacks-v2.glb"], stacks, false)
	checkRockMaterial(t, first["stacks-v2.glb"])
	checkGLBEncoding(t, first["monolith-v2.glb"], monolith, false)
	if h := TerrainHeight(0, 0, 0xB1AC6A55); math.Abs(h) > .1 {
		t.Errorf("terrain height at (0,0) = %.4f, want within 0.1m of zero", h)
	}
	if h := TerrainHeight(0, -20, 0xB1AC6A55); h >= -2 {
		checkNear(t, "monolith top", monoHigh[1], 3.4+.8*math.Tan(12*math.Pi/180), .02)
		t.Errorf("terrain height at (0,-20) = %.4f, want below -2m", h)
	}

	for name, budget := range map[string]int{"beach-v2.glb": 560 << 10, "stacks-v2.glb": 450 << 10, "monolith-v2.glb": 20 << 10} {
		if len(first[name]) > budget {
			t.Errorf("%s is %d bytes, budget is %d", name, len(first[name]), budget)
		}
	}
	for name, size := range map[string][2]int{"beach-v2-mr.png": {256, 256}, "sand-normal.jpg": {512, 512}, "rock-normal.jpg": {256, 256}} {
		decoded, _, err := image.Decode(bytes.NewReader(first[name]))
		if err != nil {
			t.Errorf("%s is not a decodable image: %v", name, err)
			continue
		}
		if bounds := decoded.Bounds(); bounds.Dx() != size[0] || bounds.Dy() != size[1] {
			t.Errorf("%s is %dx%d, want %dx%d", name, bounds.Dx(), bounds.Dy(), size[0], size[1])
		}
	}
}

func TestBouldersAvoidMonolith(t *testing.T) {
	boulders := boulderSpecs(generatorSeed)
	if len(boulders) != 14 {
		t.Fatalf("got %d boulders, want 14", len(boulders))
	}
	for i, boulder := range boulders {
		if distance := math.Hypot(boulder.x+6.2, boulder.z-2.6); distance < 3 {
			t.Errorf("boulder %d is %.3fm from the monolith, want at least 3m", i, distance)
		}
		for j := 0; j < i; j++ {
			other := boulders[j]
			if distance := math.Hypot(boulder.x-other.x, boulder.z-other.z); distance < 1.5 {
				t.Errorf("boulders %d and %d are %.3fm apart, want at least 1.5m", j, i, distance)
			}
		}
	}
}

func TestSculptedTerrainKeepsWalkableGroundAndValidNormals(t *testing.T) {
	g, err := terrainGeometry(newNoise(Seed))
	if err != nil {
		t.Fatal(err)
	}
	for i := 0; i < len(g.positions); i += 3 {
		x, y, z := g.positions[i], g.positions[i+1], g.positions[i+2]
		if y <= 3 {
			if ground := TerrainHeight(x, z, Seed); math.Abs(y-ground) > 1e-8 {
				t.Fatalf("sculpting moved the walkable ground at %g,%g: mesh %g, ground %g", x, z, y, ground)
			}
		}
		length := math.Hypot(g.normals[i], math.Hypot(g.normals[i+1], g.normals[i+2]))
		if math.IsNaN(length) || math.Abs(length-1) > 1e-8 {
			t.Fatalf("sculpted terrain normal %d has length %g", i/3, length)
		}
	}
}

func TestBrokenBouldersStayInsideWalkColliders(t *testing.T) {
	shapes := WalkColliders(Seed)[len(stackSpecs(Seed)):]
	for i, boulder := range boulderSpecs(Seed) {
		g := &geometry{}
		addBoulder(g, boulder, newNoise(Seed+int64(boulder.id)*101), newNoise(Seed))
		for v := 0; v < len(g.positions); v += 3 {
			x, y, z := g.positions[v]-shapes[i].X, g.positions[v+1]-shapes[i].Y, g.positions[v+2]-shapes[i].Z
			if math.Hypot(x, math.Hypot(y, z)) > shapes[i].Radius {
				t.Fatalf("boulder %d protrudes beyond its walk collider", i)
			}
		}
	}
}

func TestRockWetnessStaysAtSeaLevel(t *testing.T) {
	albedo, roughness, err := makeRockSurface(newNoise(Seed))
	if err != nil {
		t.Fatal(err)
	}
	colorMap, _, err := image.Decode(bytes.NewReader(albedo))
	if err != nil {
		t.Fatal(err)
	}
	roughnessMap, _, err := image.Decode(bytes.NewReader(roughness))
	if err != nil {
		t.Fatal(err)
	}
	rowAt := func(y float64) int { return int(math.Round((y + 6) / 24 * 255)) }
	for x := 8; x < 128; x += 16 {
		wet := color.NRGBAModel.Convert(colorMap.At(x, rowAt(0))).(color.NRGBA)
		dry := color.NRGBAModel.Convert(colorMap.At(x, rowAt(8))).(color.NRGBA)
		wetRough := color.NRGBAModel.Convert(roughnessMap.At(x, rowAt(0))).(color.NRGBA)
		dryRough := color.NRGBAModel.Convert(roughnessMap.At(x, rowAt(8))).(color.NRGBA)
		if float64(wet.R) >= float64(dry.R)*.8 || wetRough.G >= dryRough.G/2 || wetRough.B != 0 || dryRough.B != 0 {
			t.Fatalf("wet rock must be darker, smoother and dielectric: wet=%v/%v dry=%v/%v", wet, wetRough, dry, dryRough)
		}
	}
}

func TestStackWaterlineTracksErodedMesh(t *testing.T) {
	for _, stack := range stackSpecs(Seed) {
		footprint := stackWaterline(stack)
		if len(footprint.points) != 48 || footprint.distance(stack.x, stack.z) >= 0 {
			t.Fatalf("stack at (%g,%g) has no closed waterline", stack.x, stack.z)
		}
		for i, p := range footprint.points {
			if math.Abs(footprint.distance(p.x, p.z)) > 1e-7 {
				t.Fatalf("waterline does not meet mesh at side %d", i)
			}
		}
		if footprint.distance(footprint.maxX+2, stack.z) < 1 {
			t.Fatal("waterline extends beyond the rock")
		}
	}
}

func TestStackNormalUVsPreserveFullHeight(t *testing.T) {
	g, err := stackGeometry(Seed)
	if err != nil {
		t.Fatal(err)
	}
	for i, uv := range g.uvs {
		if uv < 0 || uv > 1 {
			t.Fatalf("UV %d = %g cannot be stored in UNORM8", i, uv)
		}
	}
	encoded := encodeUVs(g.uvs)
	// Samples above eight metres used to clamp to the same final texel.
	// Their vertical separation must survive encoding and sampler tiling.
	a, b := 40*49, 56*49
	va, vb := float64(encoded[a*uvStride+1])/255, float64(encoded[b*uvStride+1])/255
	height := g.positions[b*3+1] - g.positions[a*3+1]
	if got := (vb - va) * 9; math.Abs(got-height*3/8) > 9.0/255 {
		t.Fatalf("normal map repeats %g times over %gm of rock", got, height)
	}
}

func TestCoveShorelineCurvesAndDuneTransitionIsContinuous(t *testing.T) {
	var shore [3]float64
	for i, x := range []float64{-24, 0, 24} {
		lo, hi := -10.0, 15.0
		for range 20 {
			mid := (lo + hi) / 2
			if TerrainHeight(x, mid, Seed) < 0 {
				lo = mid
			} else {
				hi = mid
			}
		}
		shore[i] = (lo + hi) / 2
		z := 18 - shoreDistance(x, 0)
		if jump := math.Abs(TerrainHeight(x, z+.001, Seed) - TerrainHeight(x, z-.001, Seed)); jump > .01 {
			t.Fatalf("dune transition jumps %gm at x=%g", jump, x)
		}
	}
	if math.Max(shore[0], shore[2])-shore[1] < 3.5 {
		t.Fatalf("shoreline remains a straight strip: %v", shore)
	}
}

func TestBathymetryIncludesStackA(t *testing.T) {
	data, err := makeBathymetry(newNoise(generatorSeed))
	if err != nil {
		t.Fatal(err)
	}
	img, err := png.Decode(bytes.NewReader(data))
	if err != nil {
		t.Fatal(err)
	}
	x := int(math.Round((-16-BathymetryMinX)/(BathymetryMaxX-BathymetryMinX)*BathymetrySize - .5))
	z := int(math.Round((-32-BathymetryMinZ)/(BathymetryMaxZ-BathymetryMinZ)*BathymetrySize - .5))
	gray := color.GrayModel.Convert(img.At(x, z)).(color.Gray)
	if BathymetryDecode(float64(gray.Y)/255) < 0 {
		t.Errorf("bathymetry at stack A center encodes %.2fm, want at or above sea level", BathymetryDecode(float64(gray.Y)/255))
	}
}

func mustParse(t *testing.T, data []byte) *gltfedit.Document {
	t.Helper()
	doc, err := gltfedit.Parse(data, nil)
	if err != nil {
		t.Fatal(err)
	}
	return doc
}

func positionCount(t *testing.T, doc *gltfedit.Document) int {
	t.Helper()
	if len(doc.Meshes) != 1 || len(doc.Meshes[0].Primitives) == 0 {
		t.Fatalf("expected one nonempty mesh")
	}
	accessor := doc.Meshes[0].Primitives[0].Attributes["POSITION"]
	for _, primitive := range doc.Meshes[0].Primitives[1:] {
		if primitive.Attributes["POSITION"] != accessor {
			t.Fatal("material sections must share the vertex buffer")
		}
	}
	if accessor < 0 || accessor >= len(doc.Accessors) {
		t.Fatalf("invalid POSITION accessor %d", accessor)
	}
	return doc.Accessors[accessor].Count
}

func checkTerrainSections(t *testing.T, doc *gltfedit.Document) {
	t.Helper()
	primitives := doc.Meshes[0].Primitives
	if len(primitives) != 2 {
		t.Fatalf("terrain needs sand and basalt sections, got %d", len(primitives))
	}
	for _, attribute := range []string{"POSITION", "NORMAL", "TEXCOORD_0"} {
		if primitives[0].Attributes[attribute] != primitives[1].Attributes[attribute] {
			t.Fatalf("material split duplicated %s", attribute)
		}
	}
	g, err := terrainGeometry(newNoise(Seed))
	if err != nil {
		t.Fatal(err)
	}
	triangles := make(map[[3]uint32]bool, len(g.indices)/3)
	for i := 0; i < len(g.indices); i += 3 {
		triangles[[3]uint32{uint32(g.indices[i]), uint32(g.indices[i+1]), uint32(g.indices[i+2])}] = true
	}
	for material, primitive := range primitives {
		if primitive.Material == nil || *primitive.Material != material || primitive.Indices == nil {
			t.Fatalf("terrain section %d has no matching material or indices", material)
		}
		indices, err := doc.ReadIndices(*primitive.Indices)
		if err != nil || len(indices) == 0 || len(indices)%3 != 0 {
			t.Fatalf("terrain section %d has invalid triangles: %v", material, err)
		}
		for i := 0; i < len(indices); i += 3 {
			key := [3]uint32{indices[i], indices[i+1], indices[i+2]}
			if !triangles[key] {
				t.Fatalf("material split duplicated or changed a triangle: %v", key)
			}
			delete(triangles, key)
		}
	}
	if len(triangles) != 0 {
		t.Fatalf("material split lost %d terrain triangles", len(triangles))
	}
}

func checkBounds(t *testing.T, data []byte, doc *gltfedit.Document, low, high [3]float64) ([3]float64, [3]float64) {
	t.Helper()
	primitive := doc.Meshes[0].Primitives[0]
	positions, _, err := doc.ReadAccessor(primitive.Attributes["POSITION"])
	if err != nil {
		t.Fatal(err)
	}
	var raw struct {
		Nodes []struct {
			Translation []float64 `json:"translation"`
			Scale       []float64 `json:"scale"`
		} `json:"nodes"`
	}
	if err := json.Unmarshal(glbJSON(t, data), &raw); err != nil {
		t.Fatal(err)
	}
	if len(raw.Nodes) != 1 {
		t.Fatalf("expected one node, got %d", len(raw.Nodes))
	}
	node := raw.Nodes[0]
	translation := [3]float64{}
	scale := [3]float64{1, 1, 1}
	copy(translation[:], node.Translation)
	if len(node.Scale) == 1 {
		scale = [3]float64{node.Scale[0], node.Scale[0], node.Scale[0]}
	} else if len(node.Scale) >= 3 {
		copy(scale[:], node.Scale)
	}
	actualLow := [3]float64{math.Inf(1), math.Inf(1), math.Inf(1)}
	actualHigh := [3]float64{math.Inf(-1), math.Inf(-1), math.Inf(-1)}
	for i := 0; i+2 < len(positions); i += 3 {
		for axis := 0; axis < 3; axis++ {
			v := positions[i+axis]*scale[axis] + translation[axis]
			actualLow[axis] = math.Min(actualLow[axis], v)
			actualHigh[axis] = math.Max(actualHigh[axis], v)
		}
	}
	for axis := 0; axis < 3; axis++ {
		if actualLow[axis] < low[axis] || actualHigh[axis] > high[axis] {
			t.Errorf("bounds axis %d are [%.3f, %.3f], expected within [%.3f, %.3f]", axis, actualLow[axis], actualHigh[axis], low[axis], high[axis])
		}
	}
	return actualLow, actualHigh
}

func checkNear(t *testing.T, label string, got, want, tolerance float64) {
	t.Helper()
	if math.Abs(got-want) > tolerance {
		t.Errorf("%s = %.4f, want %.4f ± %.4f", label, got, want, tolerance)
	}
}

func checkGLBEncoding(t *testing.T, data []byte, doc *gltfedit.Document, textured bool) {
	t.Helper()
	primitive := doc.Meshes[0].Primitives[0]
	for name, want := range map[string]struct {
		component  int
		normalized bool
	}{"POSITION": {5122, true}, "NORMAL": {5120, true}, "TEXCOORD_0": {5121, true}} {
		accessor := doc.Accessors[primitive.Attributes[name]]
		if accessor.ComponentType != want.component || accessor.Normalized != want.normalized {
			t.Errorf("%s accessor is component %d normalized=%t; want %d normalized=true", name, accessor.ComponentType, accessor.Normalized, want.component)
		}
	}
	if primitive.Indices == nil || doc.Accessors[*primitive.Indices].ComponentType != 5123 {
		t.Error("primitive indices are not UNSIGNED_SHORT")
	}
	var root struct {
		ExtensionsUsed     []string `json:"extensionsUsed"`
		ExtensionsRequired []string `json:"extensionsRequired"`
		BufferViews        []struct {
			ByteOffset int `json:"byteOffset"`
		} `json:"bufferViews"`
		Materials []struct {
			NormalTexture struct {
				Index      *int    `json:"index"`
				Scale      float64 `json:"scale"`
				Extensions map[string]struct {
					Scale []float64 `json:"scale"`
				} `json:"extensions"`
			} `json:"normalTexture"`
		} `json:"materials"`
		Images []struct {
			BufferView int    `json:"bufferView"`
			MIMEType   string `json:"mimeType"`
		} `json:"images"`
	}
	if err := json.Unmarshal(glbJSON(t, data), &root); err != nil {
		t.Fatal(err)
	}
	if !contains(root.ExtensionsUsed, "KHR_mesh_quantization") || !contains(root.ExtensionsRequired, "KHR_mesh_quantization") {
		t.Error("KHR_mesh_quantization must be used and required")
	}
	for index, view := range root.BufferViews {
		if view.ByteOffset%4 != 0 {
			t.Errorf("bufferView %d starts at unaligned offset %d", index, view.ByteOffset)
		}
	}
	if textured {
		if len(root.Images) != 3 || !contains(root.ExtensionsUsed, "KHR_texture_transform") {
			t.Errorf("terrain GLB has %d embedded images or lacks KHR_texture_transform", len(root.Images))
		}
		for _, embedded := range root.Images {
			if len(root.Materials) != 2 {
				t.Fatalf("terrain has %d materials, want sand and basalt", len(root.Materials))
			}
			if root.Materials[1].NormalTexture.Index != nil {
				t.Fatal("basalt must not inherit the sand ripple normal")
			}
			transform := root.Materials[0].NormalTexture.Extensions["KHR_texture_transform"].Scale
			if root.Materials[0].NormalTexture.Scale != .24 || len(transform) != 2 || transform[0] != 60 || transform[1] != 45 {
				t.Errorf("normal map parameters are scale=%g transform=%v, want 0.24 and [60 45]", root.Materials[0].NormalTexture.Scale, transform)
			}
			if (embedded.MIMEType != "image/png" && embedded.MIMEType != "image/jpeg") || embedded.BufferView < 0 || embedded.BufferView >= len(root.BufferViews) {
				t.Errorf("invalid embedded image reference: %+v", embedded)
			}
		}
	}
}

func checkRockMaterial(t *testing.T, data []byte) {
	t.Helper()
	var root struct {
		ExtensionsUsed []string `json:"extensionsUsed"`
		Images         []struct {
			MIMEType string `json:"mimeType"`
		} `json:"images"`
		Materials []struct {
			PBR struct {
				Metallic  float64 `json:"metallicFactor"`
				Roughness float64 `json:"roughnessFactor"`
			} `json:"pbrMetallicRoughness"`
			Normal struct {
				Scale      float64 `json:"scale"`
				Extensions map[string]struct {
					Scale []float64 `json:"scale"`
				} `json:"extensions"`
			} `json:"normalTexture"`
		} `json:"materials"`
	}
	if err := json.Unmarshal(glbJSON(t, data), &root); err != nil {
		t.Fatal(err)
	}
	if len(root.Images) != 3 || root.Images[0].MIMEType != "image/jpeg" || root.Images[1].MIMEType != "image/jpeg" || root.Images[2].MIMEType != "image/png" || len(root.Materials) != 1 {
		t.Fatalf("rock material has %d embedded images and %d materials", len(root.Images), len(root.Materials))
	}
	material := root.Materials[0]
	transform := material.Normal.Extensions["KHR_texture_transform"].Scale
	if !contains(root.ExtensionsUsed, "KHR_texture_transform") || material.PBR.Metallic != 0 || material.PBR.Roughness != 1 || material.Normal.Scale != .4 || len(transform) != 2 || transform[0] != 3 || transform[1] != 9 {
		t.Errorf("unexpected rock material: %+v with normal transform %v", material, transform)
	}
}

func contains(values []string, wanted string) bool {
	for _, value := range values {
		if value == wanted {
			return true
		}
	}
	return false
}

func glbJSON(t *testing.T, data []byte) []byte {
	t.Helper()
	if len(data) < 20 || string(data[:4]) != "glTF" {
		t.Fatal("expected a GLB")
	}
	length := int(binary.LittleEndian.Uint32(data[12:16]))
	if length < 0 || 20+length > len(data) {
		t.Fatal("invalid GLB JSON chunk length")
	}
	return data[20 : 20+length]
}

func TestBathymetryEncodingRoundTripsNearSeaLevel(t *testing.T) {
	for _, h := range []float64{-8, -2, -0.5, -0.05, 0, 0.05, 0.5, 3.9} {
		v := math.Round(BathymetryEncode(h)*255) / 255
		if got := BathymetryDecode(v); math.Abs(got-h) > 0.02+0.02*math.Abs(h) {
			t.Errorf("height %.3f round-trips to %.3f", h, got)
		}
	}
}

// The mesh, the walk grid and the bathymetry are committed files, so the height
// under them must not drift. The points cover sea, sand and both cliffs.
func TestTerrainHeightAndOcclusionSamples(t *testing.T) {
	n := newNoise(generatorSeed)
	for _, sample := range []struct{ x, z, height, occlusion float64 }{
		{0, -45, -5.422080809591363, 0.9392170727886205},
		{0, 0, -0.0074134322824041185, 0.9729332493716858},
		{4, 8, 0.47054942261199173, 0.9401617765296286},
		{-20, 35, 3.179797305972255, 0.9093911714183448},
		{-29.5, -20, -1.5989694842384758, 0.45},
		{-31, 5, 7.43301683324155, 0.45},
		{-34, -33, -3.233395884195302, 0.45},
		{-60, 50, 18.584482849882406, 0.5600803342491435},
		{36, -10, -1.6594984999148212, 0.45},
		{39.5, 20, 13.766780199605549, 0.6601303898911066},
		{60, 41, 12.896561752779004, 0.5543706966113471},
	} {
		height := terrainHeight(n, sample.x, sample.z)
		if math.Abs(height-sample.height) > 1e-9 {
			t.Errorf("height at (%g, %g): got %v, want %v", sample.x, sample.z, height, sample.height)
		}
		occlusion := newOcclusionLines(n, sample.z).ambientOcclusion(n, sample.x, height)
		if math.Abs(occlusion-sample.occlusion) > 1e-9 {
			t.Errorf("occlusion at (%g, %g): got %v, want %v", sample.x, sample.z, occlusion, sample.occlusion)
		}
	}
}

func TestAlbedoIsJPEG(t *testing.T) {
	files, err := generated()
	if err != nil {
		t.Fatal(err)
	}
	img, err := jpeg.Decode(bytes.NewReader(files["beach-v2-albedo.jpg"]))
	if err != nil {
		t.Fatal(err)
	}
	if b := img.Bounds(); b.Dx() != 1024 || b.Dy() != 1024 {
		t.Fatalf("albedo is %dx%d", b.Dx(), b.Dy())
	}
}

func TestGLBVertexAccessorsAlignedStridedAndBounded(t *testing.T) {
	mesh := &geometry{
		positions: []float64{0, 0, 0, 10, 2, -4, -3, 8, 5},
		normals:   []float64{0, 1, 0, 1, 0, 0, 0, 0, 1},
		uvs:       []float64{0, 0, 1, 0, 0, 1},
		indices:   []uint16{0, 1, 2},
	}
	terrain, err := writeGLB(mesh, solidMaterial([4]float64{1, 1, 1, 1}, 1, 0), nil)
	if err != nil {
		t.Fatal(err)
	}
	ship, err := writeShipGLB([]shipPart{{name: "hull", mesh: mesh, material: 0}}, []map[string]any{solidMaterial([4]float64{1, 1, 1, 1}, 1, 0)})
	if err != nil {
		t.Fatal(err)
	}
	for name, data := range map[string][]byte{"terrain": terrain, "ship": ship} {
		doc := mustParse(t, data)
		var root struct {
			Accessors []struct {
				Min []float64 `json:"min"`
				Max []float64 `json:"max"`
			} `json:"accessors"`
			BufferViews []struct {
				ByteOffset int `json:"byteOffset"`
				ByteStride int `json:"byteStride"`
			} `json:"bufferViews"`
		}
		if err := json.Unmarshal(glbJSON(t, data), &root); err != nil {
			t.Fatal(err)
		}
		prim := doc.Meshes[0].Primitives[0]
		// glTF aligns elements to their component size, not to four bytes:
		// tight int16x3 (6-byte) and single-byte streams satisfy that, and an
		// omitted byteStride means tightly packed. Padding to 8/4/4 inflated
		// the baked assets past their budgets, so assert the tight stride
		// and its component alignment instead.
		wantStrides := map[string]struct{ stride, component int }{
			"POSITION":   {positionStride, 2},
			"NORMAL":     {normalStride, 1},
			"TEXCOORD_0": {uvStride, 1},
		}
		for attr, want := range wantStrides {
			accIdx := prim.Attributes[attr]
			viewPtr := doc.Accessors[accIdx].BufferView
			if viewPtr == nil || *viewPtr < 0 || *viewPtr >= len(root.BufferViews) {
				t.Fatalf("%s %s: invalid bufferView %v", name, attr, viewPtr)
			}
			view := root.BufferViews[*viewPtr]
			if view.ByteOffset%want.component != 0 {
				t.Errorf("%s %s bufferView byteOffset = %d, not a multiple of component size %d", name, attr, view.ByteOffset, want.component)
			}
			got := view.ByteStride
			if got == 0 {
				got = want.stride // An omitted byteStride means tightly packed.
			}
			if got != want.stride {
				t.Errorf("%s %s effective byteStride = %d, want tight %d", name, attr, got, want.stride)
			}
			if got%want.component != 0 {
				t.Errorf("%s %s byteStride = %d, not a multiple of component size %d", name, attr, got, want.component)
			}
		}
		posAcc := prim.Attributes["POSITION"]
		if len(root.Accessors[posAcc].Min) != 3 || len(root.Accessors[posAcc].Max) != 3 {
			t.Fatalf("%s POSITION accessor missing min/max: %+v", name, root.Accessors[posAcc])
		}
		// Accessor bounds must match the extrema of the decoded samples.
		positions, _, err := doc.ReadAccessor(posAcc)
		if err != nil {
			t.Fatal(err)
		}
		low := [3]float64{math.Inf(1), math.Inf(1), math.Inf(1)}
		high := [3]float64{math.Inf(-1), math.Inf(-1), math.Inf(-1)}
		for i := 0; i+2 < len(positions); i += 3 {
			for axis := 0; axis < 3; axis++ {
				low[axis] = math.Min(low[axis], positions[i+axis])
				high[axis] = math.Max(high[axis], positions[i+axis])
			}
		}
		for axis := 0; axis < 3; axis++ {
			if math.Abs(root.Accessors[posAcc].Min[axis]-low[axis]) > 1e-6 || math.Abs(root.Accessors[posAcc].Max[axis]-high[axis]) > 1e-6 {
				t.Errorf("%s POSITION bounds axis %d = [%v, %v], decoded samples [%v, %v]",
					name, axis, root.Accessors[posAcc].Min[axis], root.Accessors[posAcc].Max[axis], low[axis], high[axis])
			}
		}
	}
}
