package docs

import (
	"bytes"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"go/build"
	"image"
	"image/png"
	"math"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"slices"
	"testing"

	"m31labs.dev/gosx/assetpipe/gltfedit"
	"m31labs.dev/gosx/examples/gosx-docs/internal/beachgen"
)

func TestOffshoreAssetsMatchSourceAndStayBounded(t *testing.T) {
	assets, err := BlackglassBeachOffshoreAssets()
	if err != nil {
		t.Fatal(err)
	}
	total := 0
	for name, data := range assets {
		committed, err := os.ReadFile("../../../public/models/blackglass/" + name)
		if err != nil || !sameAsset(t, name, committed, data) {
			t.Fatalf("%s must be regenerated from Go source", name)
		}
		total += len(data)
		if filepath.Ext(name) != ".glb" {
			continue
		}
		doc, err := gltfedit.Parse(data, nil)
		if err != nil {
			t.Fatal(err)
		}
		for _, p := range doc.Meshes[0].Primitives {
			positions, _, err := doc.ReadAccessor(p.Attributes["POSITION"])
			if err != nil {
				t.Fatal(err)
			}
			if len(positions)/3 > 22000 {
				t.Fatalf("%s exceeds bounded vertex budget", name)
			}
			normals, _, err := doc.ReadAccessor(p.Attributes["NORMAL"])
			if err != nil {
				t.Fatal(err)
			}
			for i, v := range positions {
				if math.IsNaN(v) || math.IsInf(v, 0) {
					t.Fatal("nonfinite island geometry")
				}
				if name == "offshore-islands.glb" && i%3 == 1 && normals[i] <= 0 {
					t.Fatal("island terrain must face upward")
				}
			}
		}
		t.Logf("%s: %d bytes", name, len(data))
	}
	if len(assets) != 7 || total > 900000 {
		t.Fatalf("offshore assets count/size: %d / %d", len(assets), total)
	}
}

// sameAsset compares an asset with its committed file. Go 1.26 made the
// committed files, and compress/flate writes different bytes since Go 1.27. So
// newer versions compare the pixels of a PNG in place of its bytes, and
// everything else in a model as it is.
func sameAsset(t *testing.T, name string, committed, data []byte) bool {
	t.Helper()
	if bytes.Equal(committed, data) {
		return true
	}
	if !slices.Contains(build.Default.ReleaseTags, "go1.27") {
		return false
	}
	switch filepath.Ext(name) {
	case ".png":
		return bytes.Equal(pngPixels(t, committed), pngPixels(t, data))
	case ".glb":
		return reflect.DeepEqual(modelContent(t, committed), modelContent(t, data))
	}
	return false
}

// modelContent lists what a .glb holds: its JSON without the places and lengths
// of its data, then the data of each buffer view, with the pixels of each PNG.
func modelContent(t *testing.T, glb []byte) []any {
	t.Helper()
	jsonEnd := 20 + int(binary.LittleEndian.Uint32(glb[12:]))
	var root map[string]any
	if err := json.Unmarshal(glb[20:jsonEnd], &root); err != nil {
		t.Fatal(err)
	}
	binaryChunk := glb[jsonEnd+8:]
	content := []any{root}
	for _, buffer := range root["buffers"].([]any) {
		delete(buffer.(map[string]any), "byteLength")
	}
	for _, v := range root["bufferViews"].([]any) {
		view := v.(map[string]any)
		start, _ := view["byteOffset"].(float64)
		data := binaryChunk[int(start):][:int(view["byteLength"].(float64))]
		if bytes.HasPrefix(data, []byte("\x89PNG")) {
			data = pngPixels(t, data)
		}
		content = append(content, data)
		delete(view, "byteOffset")
		delete(view, "byteLength")
	}
	return content
}

func pngPixels(t *testing.T, data []byte) []byte {
	t.Helper()
	img, err := png.Decode(bytes.NewReader(data))
	if err != nil {
		t.Fatal(err)
	}
	pixels := fmt.Appendf(nil, "%T %v ", img, img.Bounds())
	switch img := img.(type) {
	case *image.RGBA:
		return append(pixels, img.Pix...)
	case *image.NRGBA:
		return append(pixels, img.Pix...)
	case *image.Gray:
		return append(pixels, img.Pix...)
	}
	t.Fatalf("no pixel comparison for %T", img)
	return nil
}

func TestOffshoreVoyagesLandWalkDiscoverAndReturn(t *testing.T) {
	root, err := filepath.Abs("../../../../..")
	if err != nil {
		t.Fatal(err)
	}
	data, err := json.Marshal(map[string]any{"vessel": blackglassBeachVessel(), "walk": blackglassBeachWalk(), "ocean": map[string]any{"level": 0}, "finds": json.RawMessage(blackglassIslandFindSites()), "harborExit": json.RawMessage(blackglassHarborExit()), "places": json.RawMessage(blackglassBeachChartPlaces())})
	if err != nil {
		t.Fatal(err)
	}
	cmd := exec.Command("node", filepath.Join(root, "client/js/testdata/blackglass-islands.cts"), root)
	cmd.Stdin = bytes.NewReader(data)
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("island voyage: %v\n%s", err, out)
	}
	t.Logf("%s", out)
	if len(blackglassBeachWalk().Grounds) != 3 {
		t.Fatal("islands need sparse ground patches")
	}
	for _, island := range beachgen.OffshoreIslands() {
		if blackglassIslandFindPosition(island).Y <= 0 {
			t.Fatal("find must be on dry land")
		}
	}
}
