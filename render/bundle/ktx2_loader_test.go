package bundle

import (
	"bytes"
	"encoding/binary"
	"math"
	"strings"
	"testing"

	"m31labs.dev/gosx/assetpipe/hdrimage"
	"m31labs.dev/gosx/assetpipe/ibl"
	"m31labs.dev/gosx/assetpipe/ktx2"
	"m31labs.dev/gosx/engine"
	"m31labs.dev/gosx/render/gpu"
	"m31labs.dev/gosx/render/gpu/headless"
)

func TestLoadKTX2TextureUploadsCompressedFormat(t *testing.T) {
	d := newFakeDevice()
	r, err := New(Config{Device: d, Surface: fakeSurface{}})
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	defer r.Destroy()

	payload := make([]byte, 32)
	data := buildBundleKTX2(ktx2.VkFormatBC7SRGBBlock, 8, 4, 1, 1, 1, [][]byte{payload})
	writesBefore := len(d.queue.textureWrites)
	res, err := r.LoadKTX2Texture(data)
	if err != nil {
		t.Fatalf("LoadKTX2Texture: %v", err)
	}

	tex := d.textures[len(d.textures)-1]
	if tex.desc.Format != gpu.FormatBC7RGBAUnormSRGB {
		t.Fatalf("texture format = %v, want %v", tex.desc.Format, gpu.FormatBC7RGBAUnormSRGB)
	}
	if tex.desc.DepthOrArrayLayers != 1 || tex.desc.Dimension != gpu.TextureDimension2D {
		t.Fatalf("texture layout: depthOrLayers=%d dimension=%v", tex.desc.DepthOrArrayLayers, tex.desc.Dimension)
	}
	if _, ok := res.view.(*fakeTextureView); !ok {
		t.Fatalf("view type = %T, want *fakeTextureView", res.view)
	}

	writes := d.queue.textureWrites[writesBefore:]
	if len(writes) != 1 {
		t.Fatalf("writes = %d, want 1", len(writes))
	}
	if got := writes[0]; got.mipLevel != 0 || got.layer != 0 || got.bytes != 32 ||
		got.bytesPerRow != 32 || got.rowsPerImage != 1 || got.width != 8 || got.height != 4 {
		t.Fatalf("write = %+v, want BC7 8x4 one-row block upload", got)
	}
}

func TestLoadKTX2TextureCreatesCubeArrayViewAndUploadsLayers(t *testing.T) {
	d := newFakeDevice()
	r, err := New(Config{Device: d, Surface: fakeSurface{}})
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	defer r.Destroy()

	payload := make([]byte, 12*4)
	data := buildBundleKTX2(ktx2.VkFormatR8G8B8A8Unorm, 1, 1, 1, 2, 6, [][]byte{payload})
	writesBefore := len(d.queue.textureWrites)
	res, err := r.LoadKTX2Texture(data)
	if err != nil {
		t.Fatalf("LoadKTX2Texture: %v", err)
	}

	tex := d.textures[len(d.textures)-1]
	if tex.desc.DepthOrArrayLayers != 12 {
		t.Fatalf("DepthOrArrayLayers = %d, want 12", tex.desc.DepthOrArrayLayers)
	}
	view := res.view.(*fakeTextureView)
	if view.desc.Dimension != gpu.TextureViewDimensionCubeArray || view.desc.ArrayLayerCount != 12 {
		t.Fatalf("view desc = %+v, want cube-array over 12 layers", view.desc)
	}
	writes := d.queue.textureWrites[writesBefore:]
	if len(writes) != 12 {
		t.Fatalf("writes = %d, want 12", len(writes))
	}
	for i, write := range writes {
		if write.layer != i || write.bytes != 4 || write.bytesPerRow != 4 || write.rowsPerImage != 1 {
			t.Fatalf("write %d = %+v", i, write)
		}
	}
}

func TestRegisterKTX2TextureFeedsEnvironmentCubemap(t *testing.T) {
	d := newFakeDevice()
	r, err := New(Config{Device: d, Surface: fakeSurface{}})
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	defer r.Destroy()

	payload := make([]byte, 6*4)
	data := buildBundleKTX2(ktx2.VkFormatR8G8B8A8Unorm, 1, 1, 1, 1, 6, [][]byte{payload})
	if err := r.RegisterKTX2Texture("studio.ktx2", data); err != nil {
		t.Fatalf("RegisterKTX2Texture: %v", err)
	}
	if err := r.ensureEnvironmentBindGroups(engine.RenderEnvironment{EnvMap: "studio.ktx2"}); err != nil {
		t.Fatalf("ensureEnvironmentBindGroups: %v", err)
	}

	bg := r.litBindGrp.(*fakeBindGroup)
	view := bg.desc.Entries[3].TextureView.(*fakeTextureView)
	if view.desc.Dimension != gpu.TextureViewDimensionCubeArray || view.desc.ArrayLayerCount != 6 {
		t.Fatalf("environment view desc = %+v, want the registered cube as an array of one", view.desc)
	}
}

func TestLoadKTX2TextureCreates3DTextureViewAndUploadsSlices(t *testing.T) {
	d := newFakeDevice()
	r, err := New(Config{Device: d, Surface: fakeSurface{}})
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	defer r.Destroy()

	payload := make([]byte, 2*2*3*4)
	data := buildBundleKTX2(ktx2.VkFormatR8G8B8A8Unorm, 2, 2, 3, 1, 1, [][]byte{payload})
	writesBefore := len(d.queue.textureWrites)
	res, err := r.LoadKTX2Texture(data)
	if err != nil {
		t.Fatalf("LoadKTX2Texture: %v", err)
	}

	tex := d.textures[len(d.textures)-1]
	if tex.desc.Dimension != gpu.TextureDimension3D || tex.desc.DepthOrArrayLayers != 3 {
		t.Fatalf("texture desc = %+v, want 3D depth 3", tex.desc)
	}
	view := res.view.(*fakeTextureView)
	if view.desc.Dimension != gpu.TextureViewDimension3D || view.desc.ArrayLayerCount != 0 {
		t.Fatalf("view desc = %+v, want 3D view without array layer count", view.desc)
	}
	writes := d.queue.textureWrites[writesBefore:]
	if len(writes) != 3 {
		t.Fatalf("writes = %d, want 3", len(writes))
	}
	for i, write := range writes {
		if write.layer != i || write.bytes != 16 || write.bytesPerRow != 8 || write.rowsPerImage != 2 {
			t.Fatalf("write %d = %+v", i, write)
		}
	}
}

func buildBundleKTX2(vkFormat int, width, height, depth, layers, faces uint32, levelData [][]byte) []byte {
	var buf bytes.Buffer
	buf.Write([]byte{0xAB, 'K', 'T', 'X', ' ', '2', '0', 0xBB, 0x0D, 0x0A, 0x1A, 0x0A})

	header := make([]byte, 68)
	put32 := func(off int, v uint32) { binary.LittleEndian.PutUint32(header[off:], v) }
	put64 := func(off int, v uint64) { binary.LittleEndian.PutUint64(header[off:], v) }
	put32(0, uint32(vkFormat))
	put32(4, 1)
	put32(8, width)
	put32(12, height)
	put32(16, depth)
	put32(20, layers)
	put32(24, faces)
	put32(28, uint32(len(levelData)))
	put32(32, 0)
	put32(36, 0)
	put32(40, 0)
	put32(44, 0)
	put32(48, 0)
	put64(52, 0)
	put64(60, 0)
	buf.Write(header)

	indexStart := buf.Len()
	dataStart := indexStart + len(levelData)*24
	index := make([]byte, len(levelData)*24)
	running := uint64(dataStart)
	for i, level := range levelData {
		binary.LittleEndian.PutUint64(index[i*24+0:], running)
		binary.LittleEndian.PutUint64(index[i*24+8:], uint64(len(level)))
		binary.LittleEndian.PutUint64(index[i*24+16:], uint64(len(level)))
		running += uint64(len(level))
	}
	buf.Write(index)
	for _, level := range levelData {
		buf.Write(level)
	}
	return buf.Bytes()
}

func TestLoadKTX2TextureRejectsShortPayloadBeforeCreateTexture(t *testing.T) {
	d := newFakeDevice()
	r, err := New(Config{Device: d, Surface: fakeSurface{}})
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	defer r.Destroy()

	// Declares 100x100 RGBA but carries one texel.
	data := buildBundleKTX2(ktx2.VkFormatR8G8B8A8Unorm, 100, 100, 1, 1, 1, [][]byte{{255, 0, 0, 255}})
	texturesBefore := len(d.textures)
	if _, err := r.LoadKTX2Texture(data); err == nil {
		t.Fatal("short-payload KTX2 must be rejected")
	}
	if got := len(d.textures) - texturesBefore; got != 0 {
		t.Fatalf("CreateTexture calls = %d, want 0 before payload validation", got)
	}
}

func TestRegisterKTX2CubeArrayFeedsEnvironmentAsSingleCube(t *testing.T) {
	d := newFakeDevice()
	r, err := New(Config{Device: d, Surface: fakeSurface{}})
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	defer r.Destroy()

	payload := make([]byte, 12*4)
	data := buildBundleKTX2(ktx2.VkFormatR8G8B8A8Unorm, 1, 1, 1, 2, 6, [][]byte{payload})
	if err := r.RegisterKTX2Texture("studio2.ktx2", data); err != nil {
		t.Fatalf("RegisterKTX2Texture: %v", err)
	}
	if err := r.ensureEnvironmentBindGroups(engine.RenderEnvironment{EnvMap: "studio2.ktx2"}); err != nil {
		t.Fatalf("ensureEnvironmentBindGroups: %v", err)
	}
	bg := r.litBindGrp.(*fakeBindGroup)
	view := bg.desc.Entries[3].TextureView.(*fakeTextureView)
	if view.desc.Dimension != gpu.TextureViewDimensionCubeArray || view.desc.ArrayLayerCount != 6 {
		t.Fatalf("environment view desc = %+v, want an array of one cube over 6 layers", view.desc)
	}
}

func TestRegisterCookedIBLProductsConstantAndDirectional(t *testing.T) {
	if fmtGPU, ok := KTX2UploadFormat(ktx2.VkFormatR16G16B16A16Sfloat); !ok || fmtGPU != gpu.FormatRGBA16Float {
		t.Fatalf("KTX2UploadFormat(RGBA16F) = (%v, %v), want (RGBA16Float, true)", fmtGPU, ok)
	}
	if fmtGPU, ok := KTX2UploadFormat(ktx2.VkFormatR16G16Sfloat); !ok || fmtGPU != gpu.FormatRGBA16Float {
		t.Fatalf("KTX2UploadFormat(RG16F) = (%v, %v), want (RGBA16Float, true)", fmtGPU, ok)
	}

	d, surface := headless.New(8, 8)
	defer d.Destroy()
	r, err := New(Config{Device: d, Surface: surface})
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	defer r.Destroy()

	constProbe, err := ibl.BakeProbeFunc(8, func(ibl.Vec3) ibl.Vec3 {
		return ibl.Vec3{X: 3.0, Y: 1.5, Z: 0.5}
	}, ibl.ProbeBakeOptions{IrradianceSize: 4, Samples: 16, DisableMipSelect: true})
	if err != nil {
		t.Fatalf("BakeProbeFunc constant: %v", err)
	}
	dirProbe, err := ibl.BakeProbeFunc(8, func(dir ibl.Vec3) ibl.Vec3 {
		if dir.X > 0 {
			return ibl.Vec3{X: 4.0, Y: 1.0, Z: 0.25}
		}
		return ibl.Vec3{X: 0.2, Y: 0.5, Z: 2.5}
	}, ibl.ProbeBakeOptions{IrradianceSize: 4, Samples: 16, DisableMipSelect: true})
	if err != nil {
		t.Fatalf("BakeProbeFunc directional: %v", err)
	}
	brdfBytes, err := ibl.BakeBRDFLUT(16, 16)
	if err != nil {
		t.Fatalf("BakeBRDFLUT: %v", err)
	}
	refLUT := ibl.GenerateBRDFLUT(16, 16)

	for _, item := range []struct {
		key  string
		data []byte
	}{
		{"rad-const.ktx2", constProbe.RadianceKTX2},
		{"irr-const.ktx2", constProbe.IrradianceKTX2},
		{"rad-dir.ktx2", dirProbe.RadianceKTX2},
		{"irr-dir.ktx2", dirProbe.IrradianceKTX2},
		{"brdf.ktx2", brdfBytes},
	} {
		if err := r.RegisterKTX2Texture(item.key, item.data); err != nil {
			t.Fatalf("RegisterKTX2Texture(%q): %v", item.key, err)
		}
	}

	constRadRes := r.textureCache["rad-const.ktx2"]
	if constRadRes.format != gpu.FormatRGBA16Float || constRadRes.viewDimension != gpu.TextureViewDimensionCube {
		t.Fatalf("rad-const resource = %+v, want RGBA16Float Cube", constRadRes)
	}
	if constRadRes.mipLevelCount != constProbe.RadianceMipLevels {
		t.Fatalf("rad-const mipLevelCount = %d, want %d", constRadRes.mipLevelCount, constProbe.RadianceMipLevels)
	}
	constRadTex := constRadRes.tex.(*headless.Texture)
	for face := 0; face < 6; face++ {
		got, ok := constRadTex.SampleTexelFloat32(0, face, 0, 0)
		if !ok {
			t.Fatalf("constRad SampleTexelFloat32 face=%d returned false", face)
		}
		if math.Abs(float64(got[0]-3.0)) > 0.05 || math.Abs(float64(got[1]-1.5)) > 0.05 || math.Abs(float64(got[2]-0.5)) > 0.05 || math.Abs(float64(got[3]-1.0)) > 1e-3 {
			t.Fatalf("constRad face=%d got=%v, want ~[3.0 1.5 0.5 1.0]", face, got)
		}
	}

	dirRadTex := r.textureCache["rad-dir.ktx2"].tex.(*headless.Texture)
	posX, ok0 := dirRadTex.SampleTexelFloat32(0, 0, 2, 2)
	negX, ok1 := dirRadTex.SampleTexelFloat32(0, 1, 2, 2)
	if !ok0 || !ok1 {
		t.Fatalf("dirRad SampleTexelFloat32 failed: ok0=%v ok1=%v", ok0, ok1)
	}
	if !(posX[0] > 2.5 && negX[2] > 1.5 && posX[0] > negX[0]) {
		t.Fatalf("directional radiance mismatch: +X=%v -X=%v", posX, negX)
	}

	dirIrrTex := r.textureCache["irr-dir.ktx2"].tex.(*headless.Texture)
	irrPosX, ok2 := dirIrrTex.SampleTexelFloat32(0, 0, 1, 1)
	irrNegX, ok3 := dirIrrTex.SampleTexelFloat32(0, 1, 1, 1)
	if !ok2 || !ok3 || !(irrPosX[0] > irrNegX[0]) {
		t.Fatalf("directional irradiance mismatch: ok=(%v,%v) +X=%v -X=%v", ok2, ok3, irrPosX, irrNegX)
	}

	brdfRes := r.textureCache["brdf.ktx2"]
	if brdfRes.format != gpu.FormatRGBA16Float || brdfRes.viewDimension != gpu.TextureViewDimensionUndefined {
		// 2D textures without array layers leave TextureViewDimensionUndefined in ktx2TextureViewDesc.
		if brdfRes.viewDimension != gpu.TextureViewDimension2D {
			t.Fatalf("brdf resource = format=%v dim=%v, want RGBA16Float 2D", brdfRes.format, brdfRes.viewDimension)
		}
	}
	brdfTex := brdfRes.tex.(*headless.Texture)
	for _, pt := range [][2]int{{0, 0}, {7, 9}, {15, 15}} {
		got, ok := brdfTex.SampleTexelFloat32(0, 0, pt[0], pt[1])
		if !ok {
			t.Fatalf("brdf SampleTexelFloat32(%v) returned false", pt)
		}
		wantR, wantG := refLUT.At(pt[0], pt[1])
		wantR = hdrimage.HalfToFloat32(hdrimage.Float32ToHalf(wantR))
		wantG = hdrimage.HalfToFloat32(hdrimage.Float32ToHalf(wantG))
		if math.Abs(float64(got[0]-wantR)) > 1e-3 || math.Abs(float64(got[1]-wantG)) > 1e-3 || got[2] != 0 || got[3] != 1 {
			t.Fatalf("brdf texel %v = %v, want [%v %v 0 1]", pt, got, wantR, wantG)
		}
	}

	if err := r.ensureEnvironmentBindGroups(engine.RenderEnvironment{EnvMap: "rad-dir.ktx2"}); err != nil {
		t.Fatalf("ensureEnvironmentBindGroups(rad-dir): %v", err)
	}
	if err := r.ensureEnvironmentBindGroups(engine.RenderEnvironment{EnvMap: "irr-dir.ktx2"}); err != nil {
		t.Fatalf("ensureEnvironmentBindGroups(irr-dir): %v", err)
	}
	if err := r.ensureEnvironmentBindGroups(engine.RenderEnvironment{EnvMap: "brdf.ktx2"}); err == nil || !strings.Contains(err.Error(), "want cube or cube-array") {
		t.Fatalf("ensureEnvironmentBindGroups(brdf.ktx2) err = %v, want usage-role error", err)
	}
}

func TestLoadKTX2TextureValidationAndUnsupportedFloatPrecision(t *testing.T) {
	d := newFakeDevice()
	r, err := New(Config{Device: d, Surface: fakeSurface{}})
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	defer r.Destroy()

	for _, vk := range []int{
		ktx2.VkFormatR16Sfloat,
		ktx2.VkFormatR32Sfloat,
		ktx2.VkFormatR32G32Sfloat,
		ktx2.VkFormatR32G32B32A32Sfloat,
	} {
		bpp := ktx2.BytesPerPixel(vk)
		before := len(d.textures)
		data := buildBundleKTX2(vk, 2, 2, 1, 1, 1, [][]byte{make([]byte, 4*bpp)})
		if _, err := r.LoadKTX2Texture(data); err == nil || !strings.Contains(err.Error(), "unsupported floating-point precision") {
			t.Fatalf("vk=%d err=%v, want unsupported floating-point precision", vk, err)
		}
		if len(d.textures) != before {
			t.Fatalf("vk=%d allocated texture despite error", vk)
		}
	}

	cases := []struct {
		name   string
		data   []byte
		substr string
	}{
		{
			name:   "invalid-faces",
			data:   buildBundleKTX2(ktx2.VkFormatR8G8B8A8Unorm, 2, 2, 1, 1, 3, [][]byte{make([]byte, 2*2*3*4)}),
			substr: "invalid face count",
		},
		{
			name:   "non-square-cubemap",
			data:   buildBundleKTX2(ktx2.VkFormatR8G8B8A8Unorm, 4, 2, 1, 1, 6, [][]byte{make([]byte, 4*2*6*4)}),
			substr: "cubemap faces must be square",
		},
		{
			name:   "3d-cubemap",
			data:   buildBundleKTX2(ktx2.VkFormatR8G8B8A8Unorm, 2, 2, 2, 1, 6, [][]byte{make([]byte, 2*2*2*6*4)}),
			substr: "3D cubemaps are not supported",
		},
		{
			name: "excess-mips",
			data: buildBundleKTX2(ktx2.VkFormatR8G8B8A8Unorm, 2, 2, 1, 1, 1, [][]byte{
				make([]byte, 16), make([]byte, 4), make([]byte, 4),
			}),
			substr: "mip levels exceed maximum",
		},
	}
	for _, tc := range cases {
		before := len(d.textures)
		if _, err := r.LoadKTX2Texture(tc.data); err == nil || !strings.Contains(err.Error(), tc.substr) {
			t.Fatalf("%s err=%v, want %q", tc.name, err, tc.substr)
		}
		if len(d.textures) != before {
			t.Fatalf("%s allocated texture despite error", tc.name)
		}
	}
}

func TestRegisterKTX2ReplacingCubeArrayEvictsDerivedEnvView(t *testing.T) {
	d := newFakeDevice()
	r, err := New(Config{Device: d, Surface: fakeSurface{}})
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	defer r.Destroy()

	arrPayload := make([]byte, 12*4)
	arrData := buildBundleKTX2(ktx2.VkFormatR8G8B8A8Unorm, 1, 1, 1, 2, 6, [][]byte{arrPayload})
	if err := r.RegisterKTX2Texture("env-arr.ktx2", arrData); err != nil {
		t.Fatalf("RegisterKTX2Texture arr: %v", err)
	}
	if err := r.ensureEnvironmentBindGroups(engine.RenderEnvironment{EnvMap: "env-arr.ktx2"}); err != nil {
		t.Fatalf("ensureEnvironmentBindGroups arr: %v", err)
	}
	if _, ok := r.textureCache["\x00envcube:env-arr.ktx2"]; !ok {
		t.Fatal("expected derived \\x00envcube:env-arr.ktx2 before replacement")
	}

	cubePayload := make([]byte, 6*8)
	cubeData := buildBundleKTX2(ktx2.VkFormatR16G16B16A16Sfloat, 1, 1, 1, 1, 6, [][]byte{cubePayload})
	if err := r.RegisterKTX2Texture("env-arr.ktx2", cubeData); err != nil {
		t.Fatalf("RegisterKTX2Texture cube: %v", err)
	}
	if _, ok := r.textureCache["\x00envcube:env-arr.ktx2"]; ok {
		t.Fatal("derived \\x00envcube entry should be evicted when key is replaced")
	}
	if err := r.ensureEnvironmentBindGroups(engine.RenderEnvironment{EnvMap: "env-arr.ktx2"}); err != nil {
		t.Fatalf("ensureEnvironmentBindGroups cube: %v", err)
	}
	bg := r.litBindGrp.(*fakeBindGroup)
	view := bg.desc.Entries[3].TextureView.(*fakeTextureView)
	if view != r.textureCache["env-arr.ktx2"].arrayView {
		t.Fatal("environment bind group still bound stale cube-array view")
	}
}
