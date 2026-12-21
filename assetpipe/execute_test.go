package assetpipe

import (
	"bytes"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"image/color"
	"math"
	"os"
	"path/filepath"
	"sort"
	"testing"

	"m31labs.dev/gosx/assetpipe/gltfedit"
	"m31labs.dev/gosx/assetpipe/ibl"
	assettexture "m31labs.dev/gosx/assetpipe/texture"
	"m31labs.dev/gosx/render/bundle/ktx2"
)

// writeTestHDR builds a small Radiance file with a constant colour, which
// makes every IBL product predictable.
func writeTestHDR(t *testing.T, width, height int, r, g, b float64) []byte {
	t.Helper()
	var buf bytes.Buffer
	buf.WriteString("#?RADIANCE\nFORMAT=32-bit_rle_rgbe\n\n")
	fmt.Fprintf(&buf, "-Y %d +X %d\n", height, width)
	peak := math.Max(r, math.Max(g, b))
	mantissa, exponent := math.Frexp(peak)
	scale := mantissa * 256 / peak
	quad := [4]byte{byte(r * scale), byte(g * scale), byte(b * scale), byte(exponent + 128)}
	for y := 0; y < height; y++ {
		for x := 0; x < width; x++ {
			buf.Write(quad[:])
		}
	}
	return buf.Bytes()
}

func TestExecuteBuildsIBLProducts(t *testing.T) {
	dir := t.TempDir()
	mustWriteBytes(t, filepath.Join(dir, "public", "env", "studio.hdr"), writeTestHDR(t, 32, 16, 2, 1, 0.5))

	report, err := Plan([]string{dir}, Options{})
	if err != nil {
		t.Fatal(err)
	}
	before := findAsset(t, report, "public/env/studio.hdr")
	for _, action := range before.Actions {
		if action.Status != StatusCandidate {
			t.Fatalf("plan action %q has status %q, want candidate", action.Name, action.Status)
		}
	}
	for _, variant := range before.Variants {
		if variant.Exists() {
			t.Fatalf("plan variant %q claims to exist", variant.URI)
		}
	}

	executed, execReport, err := Execute(report, ExecuteOptions{
		Root: dir,
		IBL: IBLOptions{
			CubeSize:       16,
			Samples:        16,
			IrradianceSize: 8,
			BRDFLUTSize:    16,
			BRDFSamples:    64,
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	if execReport.Totals.Executed != 2 || execReport.Totals.Failed != 0 {
		t.Fatalf("unexpected totals: %+v", execReport.Totals)
	}

	after := findAsset(t, executed, "public/env/studio.hdr")
	for _, action := range after.Actions {
		if action.Status != StatusExecuted {
			t.Fatalf("action %q has status %q after execution", action.Name, action.Status)
		}
	}
	if len(after.Variants) != 4 {
		t.Fatalf("expected four built variants, got %d", len(after.Variants))
	}
	for _, variant := range after.Variants {
		if !variant.Exists() {
			t.Fatalf("variant %q is not marked built", variant.URI)
		}
		info, err := os.Stat(filepath.Join(dir, filepath.FromSlash(variant.URI)))
		if err != nil {
			t.Fatalf("variant %q: %v", variant.URI, err)
		}
		if info.Size() != variant.Bytes {
			t.Fatalf("variant %q reports %d bytes, file holds %d", variant.URI, variant.Bytes, info.Size())
		}
	}

	// The prefiltered cubemap must keep the constant environment at every
	// roughness, including level 0 which copies the source.
	specular, err := os.ReadFile(filepath.Join(dir, "public", "env", "studio.ibl.ktx2"))
	if err != nil {
		t.Fatal(err)
	}
	chain, err := ibl.DecodeCubeKTX2(specular)
	if err != nil {
		t.Fatal(err)
	}
	if len(chain) != 5 {
		t.Fatalf("specular chain holds %d levels, want 5", len(chain))
	}
	for level, mip := range chain {
		colour := mip.Get(0, 0, 0)
		if math.Abs(colour.X-2) > 0.01 || math.Abs(colour.Y-1) > 0.01 || math.Abs(colour.Z-0.5) > 0.01 {
			t.Fatalf("level %d reads %+v, want (2, 1, 0.5)", level, colour)
		}
	}

	// The split-sum table must land as an RG16F container.
	lut, err := os.ReadFile(filepath.Join(dir, "public", "env", "studio.brdf-lut.ktx2"))
	if err != nil {
		t.Fatal(err)
	}
	lutImage, err := ktx2.Parse(lut)
	if err != nil {
		t.Fatal(err)
	}
	if lutImage.Format != ktx2.VkFormatR16G16Sfloat || lutImage.Width != 16 {
		t.Fatalf("unexpected lookup table: %+v", lutImage)
	}

	// The sidecar must name the exact BRDF convention the table follows.
	sidecarBytes, err := os.ReadFile(filepath.Join(dir, "public", "env", "studio.ibl.json"))
	if err != nil {
		t.Fatal(err)
	}
	var sidecar iblSidecar
	if err := json.Unmarshal(sidecarBytes, &sidecar); err != nil {
		t.Fatal(err)
	}
	if sidecar.BRDFModel != ibl.BRDFModel {
		t.Fatalf("sidecar model %q, want %q", sidecar.BRDFModel, ibl.BRDFModel)
	}
	if len(sidecar.RoughnessPerLevel) != 5 || sidecar.RoughnessPerLevel[4] != 1 {
		t.Fatalf("unexpected roughness table: %+v", sidecar.RoughnessPerLevel)
	}
	// A constant environment carries only the band 0 term. Its coefficient is
	// radiance * Y00 * 4*pi, and every higher band cancels.
	wantBand0 := 2 * 0.282095 * 4 * math.Pi
	if math.Abs(sidecar.SphericalHarmonics[0][0]-wantBand0) > 1e-3 {
		t.Fatalf("band 0 red coefficient %.5f, want %.5f", sidecar.SphericalHarmonics[0][0], wantBand0)
	}
	for band := 1; band < 9; band++ {
		if math.Abs(sidecar.SphericalHarmonics[band][0]) > 1e-3 {
			t.Fatalf("band %d should cancel, got %.5f", band, sidecar.SphericalHarmonics[band][0])
		}
	}
	irradiance, err := os.ReadFile(filepath.Join(dir, "public", "env", "studio.irradiance.ktx2"))
	if err != nil {
		t.Fatal(err)
	}
	diffuse, err := ibl.DecodeCubeKTX2(irradiance)
	if err != nil {
		t.Fatal(err)
	}
	colour := diffuse[0].Get(2, 3, 3)
	if math.Abs(colour.X-2) > 0.01 || math.Abs(colour.Y-1) > 0.01 || math.Abs(colour.Z-0.5) > 0.01 {
		t.Fatalf("irradiance reads %+v, want (2, 1, 0.5)", colour)
	}
}

func TestPlanWritesNoFiles(t *testing.T) {
	dir := t.TempDir()
	mustWriteBytes(t, filepath.Join(dir, "env", "studio.hdr"), writeTestHDR(t, 16, 8, 1, 1, 1))
	mustWriteBytes(t, filepath.Join(dir, "models", "grid.glb"), buildGridGLB(t, 8))

	before := listFiles(t, dir)
	if _, err := Plan([]string{dir}, Options{}); err != nil {
		t.Fatal(err)
	}
	after := listFiles(t, dir)
	if len(before) != len(after) {
		t.Fatalf("planning changed the tree: %v -> %v", before, after)
	}
}

func TestExecuteBuildsLODStack(t *testing.T) {
	dir := t.TempDir()
	mustWriteBytes(t, filepath.Join(dir, "models", "grid.glb"), buildGridGLB(t, 16))

	report, err := Plan([]string{dir}, Options{})
	if err != nil {
		t.Fatal(err)
	}
	executed, execReport, err := Execute(report, ExecuteOptions{
		Root: dir,
		Only: []string{"build-lod-stack"},
		LOD:  LODOptions{Ratios: []float64{0.5, 0.25}, MeasureError: true},
	})
	if err != nil {
		t.Fatal(err)
	}
	if execReport.Totals.Executed != 1 {
		t.Fatalf("unexpected totals: %+v (results %+v)", execReport.Totals, execReport.Results)
	}

	asset := findAsset(t, executed, "models/grid.glb")
	lodStatus := ""
	meshoptStatus := ""
	for _, action := range asset.Actions {
		switch action.Name {
		case "build-lod-stack":
			lodStatus = action.Status
		case "meshopt-compress":
			meshoptStatus = action.Status
		}
	}
	if lodStatus != StatusExecuted {
		t.Fatalf("build-lod-stack status %q", lodStatus)
	}
	if meshoptStatus != StatusCandidate {
		t.Fatalf("meshopt-compress must stay a candidate, got %q", meshoptStatus)
	}
	// Variants of actions that did not run must stay plans.
	for _, variant := range asset.Variants {
		if variant.SourceAction == "build-lod-stack" && !variant.Exists() {
			t.Fatalf("LOD variant %q is not marked built", variant.URI)
		}
		if variant.SourceAction != "build-lod-stack" && variant.Exists() {
			t.Fatalf("variant %q claims to exist without an executor", variant.URI)
		}
	}

	sourceTriangles := 16 * 16 * 2
	previous := sourceTriangles
	for level, name := range []string{"models/grid.lod0.glb", "models/grid.lod1.glb"} {
		data, err := os.ReadFile(filepath.Join(dir, filepath.FromSlash(name)))
		if err != nil {
			t.Fatal(err)
		}
		document, err := gltfedit.Parse(data, nil)
		if err != nil {
			t.Fatalf("%s: %v", name, err)
		}
		indices, err := document.ReadIndices(*document.Meshes[0].Primitives[0].Indices)
		if err != nil {
			t.Fatal(err)
		}
		triangles := len(indices) / 3
		if triangles >= previous {
			t.Fatalf("level %d kept %d triangles, level above kept %d", level, triangles, previous)
		}
		previous = triangles
		positions, components, err := document.ReadAccessor(document.Meshes[0].Primitives[0].Attributes["POSITION"])
		if err != nil {
			t.Fatal(err)
		}
		if components != 3 {
			t.Fatalf("POSITION has %d components", components)
		}
		for i := 1; i < len(positions); i += 3 {
			if math.Abs(positions[i]) > 1e-5 {
				t.Fatalf("%s moved a vertex off the plane: %v", name, positions[i])
			}
		}
	}

	var sidecar lodSidecar
	sidecarBytes, err := os.ReadFile(filepath.Join(dir, "models", "grid.lod.json"))
	if err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(sidecarBytes, &sidecar); err != nil {
		t.Fatal(err)
	}
	if len(sidecar.Levels) != 2 || sidecar.SourceTriangles != sourceTriangles {
		t.Fatalf("unexpected sidecar: %+v", sidecar)
	}
	if sidecar.Levels[0].MaxErrorFrac > 1e-6 {
		t.Fatalf("a flat grid must simplify without error, got %g", sidecar.Levels[0].MaxErrorFrac)
	}
}

func TestExecuteSkipsCompressedPrimitive(t *testing.T) {
	dir := t.TempDir()
	glb := buildTestGLB(t, map[string]any{
		"asset":              map[string]any{"version": "2.0"},
		"extensionsUsed":     []string{"KHR_draco_mesh_compression"},
		"extensionsRequired": []string{"KHR_draco_mesh_compression"},
		"meshes": []map[string]any{{
			"primitives": []map[string]any{{
				"attributes": map[string]any{"POSITION": 0},
				"extensions": map[string]any{"KHR_draco_mesh_compression": map[string]any{"bufferView": 0}},
			}},
		}},
		"accessors":   []map[string]any{{"componentType": 5126, "count": 3, "type": "VEC3", "bufferView": 0}},
		"bufferViews": []map[string]any{{"buffer": 0, "byteOffset": 0, "byteLength": 36}},
		"buffers": []map[string]any{{
			"byteLength": 36,
			"uri":        "data:application/octet-stream;base64," + base64.StdEncoding.EncodeToString(make([]byte, 36)),
		}},
	})
	mustWriteBytes(t, filepath.Join(dir, "models", "draco.glb"), glb)

	report, err := Plan([]string{dir}, Options{})
	if err != nil {
		t.Fatal(err)
	}
	executed, execReport, err := Execute(report, ExecuteOptions{Root: dir, Only: []string{"build-lod-stack"}})
	if err != nil {
		t.Fatal(err)
	}
	if execReport.Totals.Executed != 0 || execReport.Totals.Skipped != 1 {
		t.Fatalf("unexpected totals: %+v", execReport.Totals)
	}
	asset := findAsset(t, executed, "models/draco.glb")
	for _, action := range asset.Actions {
		if action.Name == "build-lod-stack" && action.Status != StatusCandidate {
			t.Fatalf("a skipped action must keep its plan status, got %q", action.Status)
		}
	}
	for _, variant := range asset.Variants {
		if variant.Exists() {
			t.Fatalf("skipped action left a claimed variant %q", variant.URI)
		}
	}
	if _, err := os.Stat(filepath.Join(dir, "models", "draco.lod0.glb")); !os.IsNotExist(err) {
		t.Fatal("a skipped action must not write a file")
	}
}

func TestExecuteRespectsReadBound(t *testing.T) {
	dir := t.TempDir()
	mustWriteBytes(t, filepath.Join(dir, "env", "big.hdr"), writeTestHDR(t, 64, 32, 1, 1, 1))
	report, err := Plan([]string{dir}, Options{})
	if err != nil {
		t.Fatal(err)
	}
	_, execReport, err := Execute(report, ExecuteOptions{Root: dir, MaxExecuteBytes: 16})
	if err != nil {
		t.Fatal(err)
	}
	if execReport.Totals.Failed == 0 {
		t.Fatalf("expected the read bound to stop the stage: %+v", execReport.Results)
	}
}

func TestSupportedActions(t *testing.T) {
	got := SupportedActions()
	// The list must stay sorted, and it must name every action a stage
	// registered. The test checks membership rather than an exact list, so one
	// new stage does not break the assertion of another.
	if !sort.StringsAreSorted(got) {
		t.Fatalf("supported actions must be sorted: %v", got)
	}
	present := map[string]bool{}
	for _, name := range got {
		if present[name] {
			t.Fatalf("supported actions repeat %q: %v", name, got)
		}
		present[name] = true
	}
	for _, name := range []string{"build-lod-stack", "generate-split-sum-lut", "optimize-mesh", "prefilter-ibl-ggx"} {
		if !present[name] {
			t.Fatalf("supported actions are missing %q: %v", name, got)
		}
	}
}

// buildGridGLB writes a flat n by n grid as a GLB with positions, normals and
// texture coordinates.
func buildGridGLB(t *testing.T, n int) []byte {
	t.Helper()
	var positions, normals, uvs []float32
	for z := 0; z <= n; z++ {
		for x := 0; x <= n; x++ {
			positions = append(positions, float32(x)/float32(n), 0, float32(z)/float32(n))
			normals = append(normals, 0, 1, 0)
			uvs = append(uvs, float32(x)/float32(n), float32(z)/float32(n))
		}
	}
	var indices []uint32
	stride := uint32(n + 1)
	for z := 0; z < n; z++ {
		for x := 0; x < n; x++ {
			a := uint32(z)*stride + uint32(x)
			indices = append(indices, a, a+stride, a+1, a+1, a+stride, a+stride+1)
		}
	}

	var bin bytes.Buffer
	writeFloats := func(values []float32) (int, int) {
		offset := bin.Len()
		for _, value := range values {
			binary.Write(&bin, binary.LittleEndian, value)
		}
		return offset, bin.Len() - offset
	}
	positionOffset, positionLength := writeFloats(positions)
	normalOffset, normalLength := writeFloats(normals)
	uvOffset, uvLength := writeFloats(uvs)
	indexOffset := bin.Len()
	for _, value := range indices {
		binary.Write(&bin, binary.LittleEndian, value)
	}
	indexLength := bin.Len() - indexOffset
	for bin.Len()%4 != 0 {
		bin.WriteByte(0)
	}

	vertexCount := len(positions) / 3
	doc := map[string]any{
		"asset": map[string]any{"version": "2.0"},
		"meshes": []map[string]any{{
			"primitives": []map[string]any{{
				"attributes": map[string]any{"POSITION": 0, "NORMAL": 1, "TEXCOORD_0": 2},
				"indices":    3,
				"mode":       4,
			}},
		}},
		"nodes":  []map[string]any{{"mesh": 0}},
		"scenes": []map[string]any{{"nodes": []int{0}}},
		"accessors": []map[string]any{
			{"bufferView": 0, "componentType": 5126, "count": vertexCount, "type": "VEC3",
				"min": []float64{0, 0, 0}, "max": []float64{1, 0, 1}},
			{"bufferView": 1, "componentType": 5126, "count": vertexCount, "type": "VEC3"},
			{"bufferView": 2, "componentType": 5126, "count": vertexCount, "type": "VEC2"},
			{"bufferView": 3, "componentType": 5125, "count": len(indices), "type": "SCALAR"},
		},
		"bufferViews": []map[string]any{
			{"buffer": 0, "byteOffset": positionOffset, "byteLength": positionLength, "target": 34962},
			{"buffer": 0, "byteOffset": normalOffset, "byteLength": normalLength, "target": 34962},
			{"buffer": 0, "byteOffset": uvOffset, "byteLength": uvLength, "target": 34962},
			{"buffer": 0, "byteOffset": indexOffset, "byteLength": indexLength, "target": 34963},
		},
		"buffers": []map[string]any{{"byteLength": bin.Len()}},
	}
	jsonData, err := json.Marshal(doc)
	if err != nil {
		t.Fatal(err)
	}
	for len(jsonData)%4 != 0 {
		jsonData = append(jsonData, ' ')
	}
	payload := bin.Bytes()
	total := 12 + 8 + len(jsonData) + 8 + len(payload)
	var out bytes.Buffer
	out.WriteString("glTF")
	write32(&out, 2)
	write32(&out, uint32(total))
	write32(&out, uint32(len(jsonData)))
	write32(&out, 0x4E4F534A)
	out.Write(jsonData)
	write32(&out, uint32(len(payload)))
	write32(&out, 0x004E4942)
	out.Write(payload)
	return out.Bytes()
}

func listFiles(t *testing.T, dir string) []string {
	t.Helper()
	var out []string
	err := filepath.Walk(dir, func(path string, info os.FileInfo, err error) error {
		if err != nil {
			return err
		}
		if !info.IsDir() {
			out = append(out, path)
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	sort.Strings(out)
	return out
}

func TestWriteOutputRefusesEscapes(t *testing.T) {
	parent := t.TempDir()
	out := filepath.Join(parent, "out")
	outside := filepath.Join(parent, "outside")
	if err := os.MkdirAll(out, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(outside, 0o755); err != nil {
		t.Fatal(err)
	}
	sentinel := filepath.Join(outside, "sentinel.txt")
	mustWriteBytes(t, sentinel, []byte("keep me"))
	ctx := &executeContext{root: parent, outputDir: out, maxBytes: 1 << 20}
	if _, err := ctx.writeOutput("../outside/sentinel.txt", []byte("escaped")); err == nil {
		t.Fatal("parent-relative output was accepted")
	}
	if err := os.Symlink(outside, filepath.Join(out, "link")); err == nil {
		if _, err := ctx.writeOutput("link/sentinel.txt", []byte("escaped")); err == nil {
			t.Fatal("symlink-escaping output was accepted")
		}
	}
	data, err := os.ReadFile(sentinel)
	if err != nil {
		t.Fatal(err)
	}
	if string(data) != "keep me" {
		t.Fatalf("sentinel changed to %q", data)
	}
}

func TestExecuteSingleFileRoot(t *testing.T) {
	png := writeTestPNG(t, 8, 8, func(x, y int) color.NRGBA {
		return color.NRGBA{R: 255, A: 255}
	})
	root := t.TempDir()
	mustWriteBytes(t, filepath.Join(root, "logo.png"), png)
	report, err := Plan([]string{filepath.Join(root, "logo.png")}, Options{})
	if err != nil {
		t.Fatal(err)
	}
	if len(report.Assets) != 1 || report.Assets[0].Path != "logo.png" {
		t.Fatalf("assets = %+v, want one logo.png", report.Assets)
	}
	_, execReport, err := Execute(report, ExecuteOptions{Only: []string{"texture-transcode-ktx2"}, NoCache: true})
	if err != nil {
		t.Fatal(err)
	}
	if execReport.Totals.Executed != 1 {
		t.Fatalf("executed = %d, results %+v", execReport.Totals.Executed, execReport.Results)
	}
}

func TestExecuteTwoRootsWithSameName(t *testing.T) {
	parent := t.TempDir()
	rootA := filepath.Join(parent, "a")
	rootB := filepath.Join(parent, "b")
	red := writeTestPNG(t, 8, 8, func(x, y int) color.NRGBA { return color.NRGBA{R: 255, A: 255} })
	blue := writeTestPNG(t, 8, 8, func(x, y int) color.NRGBA { return color.NRGBA{B: 255, A: 255} })
	mustWriteBytes(t, filepath.Join(rootA, "logo.png"), red)
	mustWriteBytes(t, filepath.Join(rootB, "logo.png"), blue)
	out := filepath.Join(parent, "out")
	report, err := Plan([]string{rootA, rootB}, Options{})
	if err != nil {
		t.Fatal(err)
	}
	if len(report.Assets) != 2 {
		t.Fatalf("assets = %+v", report.Assets)
	}
	paths := map[string]bool{}
	for _, a := range report.Assets {
		paths[a.Path] = true
	}
	if !paths["a/logo.png"] || !paths["b/logo.png"] {
		t.Fatalf("asset paths %v, want a/logo.png and b/logo.png", paths)
	}
	executed, execReport, err := Execute(report, ExecuteOptions{
		OutputDir: out, Only: []string{"texture-transcode-ktx2"}, NoCache: true,
		Texture: TextureOptions{DisableBlockCompression: true},
	})
	if err != nil {
		t.Fatal(err)
	}
	if execReport.Totals.Executed != 2 {
		t.Fatalf("executed = %d, results %+v", execReport.Totals.Executed, execReport.Results)
	}
	readFirst := func(assetPath string) []float32 {
		asset := findAsset(t, executed, assetPath)
		for _, v := range asset.Variants {
			if v.SourceAction != "texture-transcode-ktx2" {
				continue
			}
			data, err := os.ReadFile(filepath.Join(out, filepath.FromSlash(v.URI)))
			if err != nil {
				t.Fatal(err)
			}
			images, _, _, err := assettexture.DecodeKTX2(data)
			if err != nil {
				t.Fatal(err)
			}
			return images[0].Pix
		}
		t.Fatalf("no texture variant for %s", assetPath)
		return nil
	}
	redPix := readFirst("a/logo.png")
	bluePix := readFirst("b/logo.png")
	if !(redPix[0] > 0.9 && redPix[2] < 0.1) {
		t.Fatalf("a/logo.png first texel = %v, want red", redPix[:4])
	}
	if !(bluePix[2] > 0.9 && bluePix[0] < 0.1) {
		t.Fatalf("b/logo.png first texel = %v, want blue", bluePix[:4])
	}
}

func TestGltfExternalDigestRespectsReadBound(t *testing.T) {
	dir := t.TempDir()
	mustWriteBytes(t, filepath.Join(dir, "geometry.bin"), make([]byte, 4096))
	src := []byte(`{"asset":{"version":"2.0"},"buffers":[{"uri":"geometry.bin","byteLength":4096}]}`)
	ctx := &executeContext{root: dir, maxBytes: 1024}
	_, err := gltfExternalDigest(ctx, Asset{Path: "model.gltf", Kind: "gltf"}, src)
	if !errors.Is(err, errSourceTooLarge) {
		t.Fatalf("digest err = %v, want errSourceTooLarge", err)
	}
}

func TestActionCacheKeyIncludesGLBExternalBuffers(t *testing.T) {
	dir := t.TempDir()
	positions := appendFloat32s(nil, []float32{0, 0, 0, 1, 0, 0, 0, 1, 0})
	payload := append(append([]byte(nil), positions...), 0, 1, 2, 0)
	for len(payload)%4 != 0 {
		payload = append(payload, 0)
	}
	doc := map[string]any{
		"asset":  map[string]any{"version": "2.0"},
		"meshes": []map[string]any{{"primitives": []map[string]any{{"attributes": map[string]any{"POSITION": 0}, "indices": 1, "mode": 4}}}},
		"nodes":  []map[string]any{{"mesh": 0}},
		"scenes": []map[string]any{{"nodes": []int{0}}},
		"accessors": []map[string]any{
			{"bufferView": 0, "componentType": 5126, "count": 3, "type": "VEC3"},
			{"bufferView": 1, "componentType": 5121, "count": 3, "type": "SCALAR"},
		},
		"bufferViews": []map[string]any{
			{"buffer": 0, "byteOffset": 0, "byteLength": 36, "target": 34962},
			{"buffer": 0, "byteOffset": 36, "byteLength": 3, "target": 34963},
		},
		"buffers": []map[string]any{{"uri": "geometry.bin", "byteLength": len(payload)}},
	}
	glb := glbFrom(t, doc, nil)
	mustWriteBytes(t, filepath.Join(dir, "model.glb"), glb)
	mustWriteBytes(t, filepath.Join(dir, "geometry.bin"), payload)
	asset := Asset{Path: "model.glb", Kind: "glb"}
	key := func() string {
		ctx := &executeContext{root: dir, maxBytes: 1 << 20, sourceCache: map[string][]byte{}}
		k, err := computeActionCacheKey(ctx, asset, "optimize-mesh")
		if err != nil {
			t.Fatal(err)
		}
		return k
	}
	first := key()
	changed := appendFloat32s(nil, []float32{0, 0, 0, 9, 0, 0, 0, 9, 0})
	changed = append(changed, 0, 1, 2, 0)
	for len(changed)%4 != 0 {
		changed = append(changed, 0)
	}
	mustWriteBytes(t, filepath.Join(dir, "geometry.bin"), changed)
	second := key()
	if first == second {
		t.Fatal("cache key unchanged after external buffer edit")
	}
}

func TestExecuteReleasesPerAssetSourceCache(t *testing.T) {
	root := t.TempDir()
	png := writeTestPNG(t, 8, 8, func(x, y int) color.NRGBA {
		return color.NRGBA{R: uint8(x * 32), G: uint8(y * 32), A: 255}
	})
	mustWriteBytes(t, filepath.Join(root, "logo.png"), png)
	report, err := Plan([]string{root}, Options{})
	if err != nil {
		t.Fatal(err)
	}
	asset := findAsset(t, report, "logo.png")
	opts := ExecuteOptions{
		Root:      root,
		OutputDir: t.TempDir(),
		NoCache:   true,
		Only:      []string{"texture-transcode-ktx2"},
		Texture:   TextureOptions{DisableBlockCompression: true},
	}
	ctx := &executeContext{
		root: root, outputDir: opts.OutputDir, maxBytes: 1 << 20,
		opts: opts, sourceCache: map[string][]byte{},
	}
	result := executeOneAsset(asset, opts, map[string]bool{"texture-transcode-ktx2": true}, ctx)
	if result.err != nil {
		t.Fatal(result.err)
	}
	if ctx.sourceCache != nil {
		t.Fatal("per-asset source cache retained after DAG execution")
	}
	if ctx.sourceBytes != int64(len(png)) {
		t.Fatalf("source bytes = %d, want %d", ctx.sourceBytes, len(png))
	}
}

func TestExecuteCachesGenerateMips(t *testing.T) {
	dir := t.TempDir()
	cacheDir := t.TempDir()
	outDir := t.TempDir()

	pngBytes := writeTestPNG(t, 16, 16, func(x, y int) color.NRGBA {
		return color.NRGBA{R: uint8(x * 16), G: uint8(y * 16), B: 90, A: 255}
	})
	texPath := filepath.Join(dir, "tex", "albedo.png")
	mustWriteBytes(t, texPath, pngBytes)

	report, err := Plan([]string{dir}, Options{})
	if err != nil {
		t.Fatal(err)
	}

	run := func(opts ExecuteOptions) ActionResult {
		t.Helper()
		opts.Root = dir
		opts.OutputDir = outDir
		opts.Only = []string{"generate-mips"}
		_, execReport, err := Execute(report, opts)
		if err != nil {
			t.Fatal(err)
		}
		if len(execReport.Results) != 1 || execReport.Results[0].Action != "generate-mips" {
			t.Fatalf("unexpected results: %+v", execReport.Results)
		}
		return execReport.Results[0]
	}

	first := run(ExecuteOptions{CacheDir: cacheDir})
	if first.Status != StatusSkipped || first.Reason == "" || first.Metrics["cache"] != "miss" {
		t.Fatalf("first generate-mips result = %+v, want skipped cache miss", first)
	}

	entries, err := filepath.Glob(filepath.Join(cacheDir, "actions", "*.json"))
	if err != nil || len(entries) != 1 {
		t.Fatalf("cached action entries = %v (err=%v), want 1", entries, err)
	}
	raw, err := os.ReadFile(entries[0])
	if err != nil {
		t.Fatal(err)
	}
	var entry cachedActionEntry
	if err := json.Unmarshal(raw, &entry); err != nil {
		t.Fatal(err)
	}
	if entry.Action != "generate-mips" || entry.SkipReason != first.Reason {
		t.Fatalf("cached entry = %+v, want action=generate-mips skipReason=%q", entry, first.Reason)
	}

	second := run(ExecuteOptions{CacheDir: cacheDir})
	if second.Status != StatusSkipped || second.Reason != first.Reason || second.Metrics["cache"] != "hit" {
		t.Fatalf("second generate-mips result = %+v, want skipped cache hit with reason %q", second, first.Reason)
	}

	changedFilter := run(ExecuteOptions{CacheDir: cacheDir, Texture: TextureOptions{Filter: "box"}})
	if changedFilter.Status != StatusSkipped || changedFilter.Metrics["cache"] != "miss" {
		t.Fatalf("changed filter result = %+v, want cache miss", changedFilter)
	}

	changedMipStream := run(ExecuteOptions{CacheDir: cacheDir, Texture: TextureOptions{Filter: "box", MipStream: true, MipStreamSplit: 3}})
	if changedMipStream.Status != StatusSkipped || changedMipStream.Metrics["cache"] != "miss" {
		t.Fatalf("changed mipStream result = %+v, want cache miss", changedMipStream)
	}

	pngChanged := writeTestPNG(t, 16, 16, func(x, y int) color.NRGBA {
		return color.NRGBA{R: uint8(x * 8), G: uint8(y * 8), B: 200, A: 255}
	})
	mustWriteBytes(t, texPath, pngChanged)
	changedInput := run(ExecuteOptions{CacheDir: cacheDir, Texture: TextureOptions{Filter: "box", MipStream: true, MipStreamSplit: 3}})
	if changedInput.Status != StatusSkipped || changedInput.Metrics["cache"] != "miss" {
		t.Fatalf("changed input result = %+v, want cache miss", changedInput)
	}

	noCache := run(ExecuteOptions{CacheDir: cacheDir, NoCache: true})
	if noCache.Status != StatusSkipped || noCache.Metrics["cache"] != "" {
		t.Fatalf("no-cache result = %+v, want empty cache metric", noCache)
	}
}
