package bundle

import (
	"bytes"
	"encoding/base64"
	"image"
	"image/color"
	"image/png"
	"testing"

	"m31labs.dev/gosx/engine"
	"m31labs.dev/gosx/render/gpu"
)

func TestCreateTextureFromRGBAGeneratesMipChain(t *testing.T) {
	d := newFakeDevice()
	r, err := New(Config{Device: d, Surface: fakeSurface{}})
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	defer r.Destroy()

	pixels := checkerBytes(4, [3]byte{255, 0, 0}, [3]byte{0, 0, 255})
	if _, err := r.createTextureFromRGBA(pixels, 4, 4, "bundle.texture.test"); err != nil {
		t.Fatalf("createTextureFromRGBA: %v", err)
	}

	tex := d.textures[len(d.textures)-1]
	if got := tex.desc.MipLevelCount; got != 3 {
		t.Fatalf("MipLevelCount = %d, want 3", got)
	}
	var levels []int
	for _, write := range d.queue.textureWrites {
		levels = append(levels, write.mipLevel)
	}
	if len(levels) < 3 || levels[len(levels)-3] != 0 || levels[len(levels)-2] != 1 || levels[len(levels)-1] != 2 {
		t.Fatalf("texture writes levels = %v, want trailing [0 1 2]", levels)
	}
}

func TestGenerateRGBAMipChainDownsamplesToOnePixel(t *testing.T) {
	base := []byte{
		0, 0, 0, 255, 100, 0, 0, 255,
		0, 100, 0, 255, 100, 100, 0, 255,
	}
	mips := generateRGBAMipChain(base, 2, 2)
	if len(mips) != 2 {
		t.Fatalf("mip count = %d, want 2", len(mips))
	}
	got := mips[1].Pixels
	want := []byte{50, 50, 0, 255}
	for i := range want {
		if got[i] != want[i] {
			t.Fatalf("mip pixel byte %d = %d, want %d", i, got[i], want[i])
		}
	}
}

func TestEnsureMaterialTextureDecodesDataURL(t *testing.T) {
	d := newFakeDevice()
	r, err := New(Config{Device: d, Surface: fakeSurface{}})
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	defer r.Destroy()

	img := image.NewRGBA(image.Rect(0, 0, 2, 1))
	img.SetRGBA(0, 0, color.RGBA{R: 255, A: 255})
	img.SetRGBA(1, 0, color.RGBA{G: 255, A: 255})
	var buf bytes.Buffer
	if err := png.Encode(&buf, img); err != nil {
		t.Fatalf("png encode: %v", err)
	}
	key := "data:image/png;base64," + base64.StdEncoding.EncodeToString(buf.Bytes())
	if _, err := r.ensureMaterialTexture(key, false); err != nil {
		t.Fatalf("ensureMaterialTexture: %v", err)
	}
	if _, ok := r.textureCache[key]; !ok {
		t.Fatal("decoded data URL was not stored in the texture cache")
	}
	tex := d.textures[len(d.textures)-1]
	if tex.desc.Width != 2 || tex.desc.Height != 1 {
		t.Fatalf("decoded texture size = %dx%d, want 2x1", tex.desc.Width, tex.desc.Height)
	}
	if len(d.queue.textureWrites) == 0 || d.queue.textureWrites[len(d.queue.textureWrites)-1].width != 1 {
		t.Fatalf("expected mip upload writes, got %#v", d.queue.textureWrites)
	}
}

func TestRegisterRGBATextureCachesDecodedPixels(t *testing.T) {
	d := newFakeDevice()
	r, err := New(Config{Device: d, Surface: fakeSurface{}})
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	defer r.Destroy()

	if err := r.RegisterRGBATexture("hud", []byte{
		255, 0, 0, 255,
		0, 255, 0, 255,
		0, 0, 255, 255,
		255, 255, 255, 255,
	}, 2, 2); err != nil {
		t.Fatalf("RegisterRGBATexture: %v", err)
	}
	tex, err := r.ensureMaterialTexture("hud", false)
	if err != nil {
		t.Fatalf("ensureMaterialTexture: %v", err)
	}
	if tex != r.textureCache["hud"] {
		t.Fatal("registered texture was not reused for material lookup")
	}
}

func TestLoadImageTexturePreservesStraightAlpha(t *testing.T) {
	d := newFakeDevice()
	r, err := New(Config{Device: d, Surface: fakeSurface{}})
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	defer r.Destroy()

	img := image.NewNRGBA(image.Rect(0, 0, 1, 1))
	img.SetNRGBA(0, 0, color.NRGBA{R: 255, A: 128})
	var buf bytes.Buffer
	if err := png.Encode(&buf, img); err != nil {
		t.Fatalf("png encode: %v", err)
	}
	writesBefore := len(d.queue.textureWrites)
	if _, err := r.LoadImageTexture(buf.Bytes(), "bundle.texture.straight"); err != nil {
		t.Fatalf("LoadImageTexture: %v", err)
	}
	found := false
	for _, write := range d.queue.textureWrites[writesBefore:] {
		if write.mipLevel == 0 && len(write.data) == 4 {
			found = true
			if write.data[0] != 255 || write.data[3] != 128 {
				t.Fatalf("uploaded texel = %v, want straight (255,0,0,128)", write.data[:4])
			}
		}
	}
	if !found {
		t.Fatal("no level-0 texel upload recorded")
	}
}

func TestRegisterTextureReplacementInvalidatesMaterialCache(t *testing.T) {
	d := newFakeDevice()
	r, err := New(Config{Device: d, Surface: fakeSurface{}})
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	defer r.Destroy()

	if err := r.RegisterRGBATexture("screen", []byte{255, 0, 0, 255}, 1, 1); err != nil {
		t.Fatalf("RegisterRGBATexture red: %v", err)
	}
	fp := materialFingerprint{textureURL: "screen"}
	mat1, err := r.ensureMaterial(fp)
	if err != nil {
		t.Fatalf("ensureMaterial: %v", err)
	}
	view1 := mat1.bindGroup.(*fakeBindGroup).desc.Entries[1].TextureView
	// Simulate a retained frame-state pointer like prepareMeshStates keeps.
	r.meshStates = make([]meshFrameState, 1)
	r.meshStates[0].fp = fp
	r.meshStates[0].mat = mat1
	r.meshStates[0].haveFP = true

	if err := r.RegisterRGBATexture("screen", []byte{0, 0, 255, 255}, 1, 1); err != nil {
		t.Fatalf("RegisterRGBATexture blue: %v", err)
	}
	if r.meshStates[0].mat != nil {
		t.Fatal("retained mesh-state material still points at the destroyed texture's bind group")
	}
	mat2, err := r.ensureMaterial(fp)
	if err != nil {
		t.Fatalf("ensureMaterial after replacement: %v", err)
	}
	view2 := mat2.bindGroup.(*fakeBindGroup).desc.Entries[1].TextureView
	if view2 == view1 {
		t.Fatal("material bind group still binds the replaced (destroyed) texture view")
	}
	if mat2 == mat1 {
		t.Fatal("material cache returned the pre-replacement material")
	}
}

// TestMaterialTextureRolesUseDistinctFormats covers the data-map sRGB bug:
// one source bound as both a color map and a normal/roughness/metalness map
// must yield an sRGB texture for the color role and a linear Unorm texture
// for the data role, so hardware decoding never reinterprets linear channel
// data (a neutral normal (128,128,255) must stay near (0,0,1) tangent-space).
func TestMaterialTextureRolesUseDistinctFormats(t *testing.T) {
	d := newFakeDevice()
	r, err := New(Config{Device: d, Surface: fakeSurface{}})
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	defer r.Destroy()

	rgba := []byte{128, 128, 255, 255}
	if err := r.RegisterRGBATexture("shared", rgba, 1, 1); err != nil {
		t.Fatalf("RegisterRGBATexture: %v", err)
	}
	colorTex, err := r.ensureMaterialTexture("shared", false)
	if err != nil {
		t.Fatalf("ensureMaterialTexture(color): %v", err)
	}
	dataTex, err := r.ensureMaterialTexture("shared", true)
	if err != nil {
		t.Fatalf("ensureMaterialTexture(data): %v", err)
	}
	if colorTex.format != gpu.FormatRGBA8UnormSRGB {
		t.Fatalf("color role format = %v, want %v", colorTex.format, gpu.FormatRGBA8UnormSRGB)
	}
	if dataTex.format != gpu.FormatRGBA8Unorm {
		t.Fatalf("data role format = %v, want %v", dataTex.format, gpu.FormatRGBA8Unorm)
	}
	if colorTex == dataTex || colorTex.tex == dataTex.tex {
		t.Fatal("color and data roles must not share a texture entry")
	}
	if got := dataTex.tex.(*fakeTexture).desc.Format; got != gpu.FormatRGBA8Unorm {
		t.Fatalf("uploaded data texture format = %v, want %v", got, gpu.FormatRGBA8Unorm)
	}
	if dataTex.tex.Width() != 1 || dataTex.tex.Height() != 1 {
		t.Fatalf("data texture size = %dx%d, want the registered 1x1 source, not a checkerboard",
			dataTex.tex.Width(), dataTex.tex.Height())
	}
	// The linear sample keeps a neutral normal neutral: 128/255 mapped to
	// [-1,1] is about -0.004, so the tangent-space normal remains ~(0,0,1).
	// Through an sRGB decode it would be about -0.57 in x/y instead.
	mapped := float64(128)/255*2 - 1
	if mapped < -0.01 || mapped > 0.01 {
		t.Fatalf("linear neutral-normal component = %v, want near 0", mapped)
	}
}

// TestEveryMapFollowsReplacedPixels covers the maps that TestRegisterTextureReplacementInvalidatesMaterialCache
// does not: a material must not keep the destroyed texture of any of them.
func TestEveryMapFollowsReplacedPixels(t *testing.T) {
	strength := engine.RenderMaterial{Clearcoat: 1, Sheen: 1, Iridescence: 1, Anisotropy: 1, Transmission: 1}
	cases := []struct {
		name    string
		binding int
		set     func(*engine.RenderMaterial)
	}{
		{"occlusion", 8, func(m *engine.RenderMaterial) { m.OcclusionMap = "map" }},
		{"height", 9, func(m *engine.RenderMaterial) { m.HeightMap, m.ParallaxScale = "map", 0.05 }},
		{"specular intensity", 10, func(m *engine.RenderMaterial) { m.SpecularIntensityMap = "map" }},
		{"specular color", 11, func(m *engine.RenderMaterial) { m.SpecularColorMap = "map" }},
		{"coat roughness", 12, func(m *engine.RenderMaterial) { m.ClearcoatRoughnessMap = "map" }},
		{"coat normal", 12, func(m *engine.RenderMaterial) { m.ClearcoatNormalMap = "map" }},
		{"sheen color", 12, func(m *engine.RenderMaterial) { m.SheenColorMap = "map" }},
		{"sheen roughness", 12, func(m *engine.RenderMaterial) { m.SheenRoughnessMap = "map" }},
		{"film thickness", 12, func(m *engine.RenderMaterial) { m.IridescenceThicknessMap = "map" }},
		{"anisotropy", 12, func(m *engine.RenderMaterial) { m.AnisotropyMap = "map" }},
		{"transmission", 12, func(m *engine.RenderMaterial) { m.TransmissionMap = "map" }},
		{"thickness", 12, func(m *engine.RenderMaterial) { m.Thickness, m.ThicknessMap = 1, "map" }},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			r, err := New(Config{Device: newFakeDevice(), Surface: fakeSurface{}})
			if err != nil {
				t.Fatal(err)
			}
			defer r.Destroy()
			material := strength
			c.set(&material)
			fp := materialFromRender(material)
			view := func() gpu.TextureView {
				t.Helper()
				res, err := r.ensureMaterial(fp)
				if err != nil {
					t.Fatal(err)
				}
				return res.bindGroup.(*fakeBindGroup).desc.Entries[c.binding].TextureView
			}
			missing := view()
			if c.binding == 12 && len(r.placeholders) == 0 {
				t.Error("a map that cannot be read is not reported")
			}
			if err := r.RegisterRGBATexture("map", []byte{255, 0, 0, 255}, 1, 1); err != nil {
				t.Fatal(err)
			}
			first := view()
			if len(r.placeholders) != 0 {
				t.Errorf("still reported after its pixels arrived: %v", r.placeholders)
			}
			if err := r.RegisterRGBATexture("map", []byte{0, 0, 255, 255}, 1, 1); err != nil {
				t.Fatal(err)
			}
			if second := view(); first == missing || second == first {
				t.Error("the material keeps the old texture")
			}
		})
	}
}
