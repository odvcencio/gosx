package ref_test

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"image"
	"image/png"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"m31labs.dev/gosx/render/lit2d"
	"m31labs.dev/gosx/render/lit2d/ref"
)

// The goldens under testdata/ are PNG files of each 8-bit target (gAlbedo,
// gAux, final as NRGBA, so alpha bytes survive; gMat as R = id, G = occlusion;
// gDepth as gray) plus sha256.txt, the digest of each target's raw bytes. The
// digests do not depend on the PNG encoder. If the rasteriser changes on
// purpose, regenerate with
//
//	GOSX_UPDATE_LIT2D_FIXTURES=1 go test ./render/lit2d/ref/ -run TestGolden
//
// and review the images. The GPU passes in the browser runtime (PR R3) must
// match the same bytes.
const updateEnv = "GOSX_UPDATE_LIT2D_FIXTURES"

type targetImage struct {
	name string
	img  image.Image
	raw  []byte
}

func targetImages(t *ref.Targets) []targetImage {
	rect := image.Rect(0, 0, t.BW, t.BH)
	nrgba := func(b []byte) image.Image { return &image.NRGBA{Pix: b, Stride: t.BW * 4, Rect: rect} }
	mat := &image.NRGBA{Pix: make([]byte, t.BW*t.BH*4), Stride: t.BW * 4, Rect: rect}
	for i := 0; i < t.BW*t.BH; i++ {
		mat.Pix[i*4], mat.Pix[i*4+1], mat.Pix[i*4+3] = t.Mat[i*2], t.Mat[i*2+1], 255
	}
	return []targetImage{
		{"albedo", nrgba(t.Albedo), t.Albedo},
		{"aux", nrgba(t.Aux), t.Aux},
		{"mat", mat, t.Mat},
		{"depth", &image.Gray{Pix: t.Depth, Stride: t.BW, Rect: rect}, t.Depth},
		{"final", nrgba(t.Final), t.Final},
	}
}

// pngBytes returns the raw pixel bytes in the order targetImage.raw uses.
func decodePNG(tb testing.TB, path, target string, w, h int) []byte {
	tb.Helper()
	f, err := os.Open(path)
	if err != nil {
		tb.Fatalf("open golden (regenerate with %s=1): %v", updateEnv, err)
	}
	defer f.Close()
	img, err := png.Decode(f)
	if err != nil {
		tb.Fatalf("decode %s: %v", path, err)
	}
	if img.Bounds() != image.Rect(0, 0, w, h) {
		tb.Fatalf("%s: size %v, want %dx%d", path, img.Bounds(), w, h)
	}
	if m, ok := img.(*image.RGBA); ok { // opaque PNGs decode as RGBA
		img = &image.NRGBA{Pix: m.Pix, Stride: m.Stride, Rect: m.Rect}
	}
	switch m := img.(type) {
	case *image.NRGBA:
		if target == "mat" {
			out := make([]byte, w*h*2)
			for i := 0; i < w*h; i++ {
				out[i*2], out[i*2+1] = m.Pix[i*4], m.Pix[i*4+1]
			}
			return out
		}
		return m.Pix
	case *image.Gray:
		return m.Pix
	}
	tb.Fatalf("%s: unexpected image type %T", path, img)
	return nil
}

func TestGoldenScenes(t *testing.T) {
	update := os.Getenv(updateEnv) == "1"
	var sums []string
	for _, s := range allScenes(t) {
		tg := s.render(t, s.cam)
		for _, ti := range targetImages(tg) {
			path := filepath.Join("testdata", s.name+"-"+ti.name+".png")
			sum := sha256.Sum256(ti.raw)
			sums = append(sums, fmt.Sprintf("%s %s %dx%d %s", s.name, ti.name, tg.BW, tg.BH, hex.EncodeToString(sum[:])))
			if update {
				var buf bytes.Buffer
				if err := png.Encode(&buf, ti.img); err != nil {
					t.Fatal(err)
				}
				if err := os.WriteFile(path, buf.Bytes(), 0o644); err != nil {
					t.Fatal(err)
				}
				continue
			}
			want := decodePNG(t, path, ti.name, tg.BW, tg.BH)
			if !bytes.Equal(ti.raw, want) {
				t.Errorf("%s %s: %d bytes differ from %s", s.name, ti.name, countDiff(ti.raw, want), path)
			}
		}
	}
	text := strings.Join(sums, "\n") + "\n"
	path := filepath.Join("testdata", "sha256.txt")
	if update {
		if err := os.WriteFile(path, []byte(text), 0o644); err != nil {
			t.Fatal(err)
		}
		t.Logf("regenerated goldens and %s", path)
		return
	}
	want, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read %s (regenerate with %s=1): %v", path, updateEnv, err)
	}
	if text != string(want) {
		t.Errorf("target digests differ from %s:\ngot:\n%swant:\n%s", path, text, want)
	}
}

func countDiff(a, b []byte) int {
	n := 0
	for i := range a {
		if i >= len(b) || a[i] != b[i] {
			n++
		}
	}
	return n
}

// TestGoldenScenesStable renders each scene twice, each time from a fresh
// oracle, and then again on the same oracle after other cameras, and requires
// identical bytes. The oracle keeps no history.
func TestGoldenScenesStable(t *testing.T) {
	first := map[string][]byte{}
	for _, s := range allScenes(t) {
		tg := s.render(t, s.cam)
		first[s.name] = append(append(append(append([]byte(nil), tg.Albedo...), tg.Aux...), tg.Mat...), tg.Final...)
	}
	for _, s := range allScenes(t) {
		s.render(t, lit2d.Camera{X: 13.5, Y: 2.75, Zoom: 1})
		s.render(t, lit2d.Camera{X: -4.25, Y: 1, Zoom: 1})
		tg := s.render(t, s.cam)
		got := append(append(append(append([]byte(nil), tg.Albedo...), tg.Aux...), tg.Mat...), tg.Final...)
		if !bytes.Equal(got, first[s.name]) {
			t.Errorf("%s: output depends on earlier frames (%d bytes differ)", s.name, countDiff(got, first[s.name]))
		}
	}
}
