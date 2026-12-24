package headless

import (
	"encoding/binary"
	"image/color"
	"math"
	"testing"

	"m31labs.dev/gosx/engine"
	"m31labs.dev/gosx/render/bundle"
	"m31labs.dev/gosx/render/gpu"
)

// TestFramebufferReflectsClearValue verifies that a render pass with a
// color-clear on the surface attachment writes the clear color into the
// headless framebuffer.
func TestFramebufferReflectsClearValue(t *testing.T) {
	d, surface := New(4, 4)

	view, err := d.AcquireSurfaceView(surface)
	if err != nil {
		t.Fatalf("AcquireSurfaceView: %v", err)
	}
	enc := d.CreateCommandEncoder()
	pass := enc.BeginRenderPass(gpu.RenderPassDesc{
		ColorAttachments: []gpu.RenderPassColorAttachment{{
			View:       view,
			LoadOp:     gpu.LoadOpClear,
			StoreOp:    gpu.StoreOpStore,
			ClearValue: gpu.Color{R: 1.0, G: 0.5, B: 0.0, A: 1.0},
		}},
	})
	pass.End()
	d.Queue().Submit(enc.Finish())

	fb := d.Framebuffer()
	got := fb.RGBAAt(2, 2)
	want := color.RGBA{R: 255, G: 127, B: 0, A: 255}
	if got.R != want.R || got.G != want.G || got.B != want.B || got.A != want.A {
		t.Errorf("framebuffer pixel: want %+v, got %+v", want, got)
	}
}

// TestBufferWriteReadRoundTrip verifies that WriteBuffer + ReadAsync on a
// headless buffer round-trip bytes correctly. Confirms the path used by
// pick readback tests on the headless backend.
func TestBufferWriteReadRoundTrip(t *testing.T) {
	d, _ := New(2, 2)
	buf, err := d.CreateBuffer(gpu.BufferDesc{
		Size:  16,
		Usage: gpu.BufferUsageMapRead | gpu.BufferUsageCopyDst,
	})
	if err != nil {
		t.Fatalf("CreateBuffer: %v", err)
	}
	input := []byte{1, 2, 3, 4, 5, 6, 7, 8}
	d.Queue().WriteBuffer(buf, 0, input)

	got, err := buf.ReadAsync(len(input))
	if err != nil {
		t.Fatalf("ReadAsync: %v", err)
	}
	for i, v := range input {
		if got[i] != v {
			t.Errorf("byte %d: want %d, got %d", i, v, got[i])
		}
	}
}

// TestTextureWriteCopyRoundTrip verifies that the headless backend keeps CPU
// texture bytes precise enough for copyTextureToBuffer readbacks.
func TestTextureWriteCopyRoundTrip(t *testing.T) {
	d, _ := New(1, 1)
	tex, err := d.CreateTexture(gpu.TextureDesc{
		Width:  2,
		Height: 2,
		Format: gpu.FormatRGBA8Unorm,
		Usage:  gpu.TextureUsageCopyDst | gpu.TextureUsageCopySrc,
	})
	if err != nil {
		t.Fatalf("CreateTexture: %v", err)
	}
	pixels := []byte{
		1, 2, 3, 4, 5, 6, 7, 8,
		9, 10, 11, 12, 13, 14, 15, 16,
	}
	d.Queue().WriteTexture(tex, pixels, 8, 2, 2)

	buf, err := d.CreateBuffer(gpu.BufferDesc{
		Size:  256,
		Usage: gpu.BufferUsageMapRead | gpu.BufferUsageCopyDst,
	})
	if err != nil {
		t.Fatalf("CreateBuffer: %v", err)
	}
	enc := d.CreateCommandEncoder()
	enc.CopyTextureToBuffer(
		gpu.TextureCopyInfo{Texture: tex, Origin: [3]int{1, 1, 0}},
		gpu.BufferCopyInfo{Buffer: buf, BytesPerRow: 256, RowsPerImage: 1},
		1, 1, 1,
	)
	d.Queue().Submit(enc.Finish())

	got, err := buf.ReadAsync(4)
	if err != nil {
		t.Fatalf("ReadAsync: %v", err)
	}
	want := []byte{13, 14, 15, 16}
	for i := range want {
		if got[i] != want[i] {
			t.Fatalf("copied byte %d: want %d, got %d", i, want[i], got[i])
		}
	}
}

func TestTextureWriteCopyRoundTripFromMipLevel(t *testing.T) {
	d, _ := New(1, 1)
	tex, err := d.CreateTexture(gpu.TextureDesc{
		Width:         4,
		Height:        4,
		Format:        gpu.FormatRGBA8Unorm,
		Usage:         gpu.TextureUsageCopyDst | gpu.TextureUsageCopySrc,
		MipLevelCount: 3,
	})
	if err != nil {
		t.Fatalf("CreateTexture: %v", err)
	}
	level1 := []byte{
		21, 22, 23, 24, 25, 26, 27, 28,
		29, 30, 31, 32, 33, 34, 35, 36,
	}
	d.Queue().WriteTextureLevel(tex, 1, level1, 8, 2, 2)
	if got := tex.(*Texture).lastWriteMipLevel; got != 1 {
		t.Fatalf("lastWriteMipLevel = %d, want 1", got)
	}

	buf, err := d.CreateBuffer(gpu.BufferDesc{
		Size:  256,
		Usage: gpu.BufferUsageMapRead | gpu.BufferUsageCopyDst,
	})
	if err != nil {
		t.Fatalf("CreateBuffer: %v", err)
	}
	enc := d.CreateCommandEncoder()
	enc.CopyTextureToBuffer(
		gpu.TextureCopyInfo{Texture: tex, Origin: [3]int{1, 1, 0}, MipLevel: 1},
		gpu.BufferCopyInfo{Buffer: buf, BytesPerRow: 256, RowsPerImage: 1},
		1, 1, 1,
	)
	d.Queue().Submit(enc.Finish())

	got, err := buf.ReadAsync(4)
	if err != nil {
		t.Fatalf("ReadAsync: %v", err)
	}
	want := []byte{33, 34, 35, 36}
	for i := range want {
		if got[i] != want[i] {
			t.Errorf("byte %d: want %d, got %d", i, want[i], got[i])
		}
	}
}

func TestTextureWriteLayerRoundTrip(t *testing.T) {
	d, _ := New(1, 1)
	tex, err := d.CreateTexture(gpu.TextureDesc{
		Width:              2,
		Height:             2,
		DepthOrArrayLayers: 3,
		Format:             gpu.FormatRGBA8Unorm,
		Usage:              gpu.TextureUsageCopyDst | gpu.TextureUsageCopySrc,
	})
	if err != nil {
		t.Fatalf("CreateTexture: %v", err)
	}
	layer2 := []byte{
		41, 42, 43, 44, 45, 46, 47, 48,
		49, 50, 51, 52, 53, 54, 55, 56,
	}
	d.Queue().WriteTextureLevelLayer(tex, 0, 2, layer2, 8, 2, 2, 2)

	buf, err := d.CreateBuffer(gpu.BufferDesc{
		Size:  256,
		Usage: gpu.BufferUsageMapRead | gpu.BufferUsageCopyDst,
	})
	if err != nil {
		t.Fatalf("CreateBuffer: %v", err)
	}
	enc := d.CreateCommandEncoder()
	enc.CopyTextureToBuffer(
		gpu.TextureCopyInfo{Texture: tex, Origin: [3]int{0, 1, 2}},
		gpu.BufferCopyInfo{Buffer: buf, BytesPerRow: 256, RowsPerImage: 1},
		1, 1, 1,
	)
	d.Queue().Submit(enc.Finish())

	got, err := buf.ReadAsync(4)
	if err != nil {
		t.Fatalf("ReadAsync: %v", err)
	}
	want := []byte{49, 50, 51, 52}
	for i := range want {
		if got[i] != want[i] {
			t.Errorf("byte %d: want %d, got %d", i, want[i], got[i])
		}
	}
}

func TestTextureViewDescriptors(t *testing.T) {
	d, _ := New(1, 1)
	tex, err := d.CreateTexture(gpu.TextureDesc{
		Width:              8,
		Height:             8,
		DepthOrArrayLayers: 6,
		Format:             gpu.FormatRGBA8Unorm,
		Usage:              gpu.TextureUsageTextureBinding,
	})
	if err != nil {
		t.Fatalf("CreateTexture: %v", err)
	}

	cube := tex.CreateViewDesc(gpu.TextureViewDesc{
		Dimension:       gpu.TextureViewDimensionCube,
		BaseArrayLayer:  0,
		ArrayLayerCount: 6,
		MipLevelCount:   1,
	}).(*TextureView)
	if cube.desc.Dimension != gpu.TextureViewDimensionCube {
		t.Fatalf("cube view dimension = %v, want %v", cube.desc.Dimension, gpu.TextureViewDimensionCube)
	}
	if cube.layer != -1 {
		t.Fatalf("cube view layer = %d, want full texture", cube.layer)
	}

	layer := tex.CreateLayerView(3).(*TextureView)
	if layer.layer != 3 {
		t.Fatalf("layer view layer = %d, want 3", layer.layer)
	}
	if layer.desc.Dimension != gpu.TextureViewDimension2D || layer.desc.ArrayLayerCount != 1 {
		t.Fatalf("layer view desc = %+v, want 2D single-layer view", layer.desc)
	}
}

// TestOffscreenIntegerClearReadback verifies color clears on offscreen
// R32Uint attachments are observable through texture readback. This is the
// same format the bundle renderer uses for GPU picking IDs.
func TestOffscreenIntegerClearReadback(t *testing.T) {
	d, _ := New(1, 1)
	tex, err := d.CreateTexture(gpu.TextureDesc{
		Width:  2,
		Height: 2,
		Format: gpu.FormatR32Uint,
		Usage:  gpu.TextureUsageRenderAttachment | gpu.TextureUsageCopySrc,
	})
	if err != nil {
		t.Fatalf("CreateTexture: %v", err)
	}
	buf, err := d.CreateBuffer(gpu.BufferDesc{
		Size:  256,
		Usage: gpu.BufferUsageMapRead | gpu.BufferUsageCopyDst,
	})
	if err != nil {
		t.Fatalf("CreateBuffer: %v", err)
	}
	enc := d.CreateCommandEncoder()
	pass := enc.BeginRenderPass(gpu.RenderPassDesc{
		ColorAttachments: []gpu.RenderPassColorAttachment{{
			View:       tex.CreateView(),
			LoadOp:     gpu.LoadOpClear,
			StoreOp:    gpu.StoreOpStore,
			ClearValue: gpu.Color{R: 42},
		}},
	})
	pass.End()
	enc.CopyTextureToBuffer(
		gpu.TextureCopyInfo{Texture: tex, Origin: [3]int{0, 0, 0}},
		gpu.BufferCopyInfo{Buffer: buf, BytesPerRow: 256, RowsPerImage: 1},
		1, 1, 1,
	)
	d.Queue().Submit(enc.Finish())

	got, err := buf.ReadAsync(4)
	if err != nil {
		t.Fatalf("ReadAsync: %v", err)
	}
	if id := binary.LittleEndian.Uint32(got); id != 42 {
		t.Fatalf("readback ID: want 42, got %d", id)
	}
}

// TestBundleFramePresentsBackground verifies the headless backend follows the
// bundle renderer's HDR -> present path instead of leaving the CPU framebuffer
// at the present pass clear color.
//
// The frame asks for tone mapping "none" so the present pass only clamps. That
// keeps the assertion an exact transport check. With the default ACES curve the
// same background reaches the framebuffer at a different value, and
// TestPresentPassAppliesAuthoredToneMap pins that value instead.
func TestBundleFramePresentsBackground(t *testing.T) {
	d, surface := New(4, 4)
	r, err := bundle.New(bundle.Config{Device: d, Surface: surface})
	if err != nil {
		t.Fatalf("bundle.New: %v", err)
	}
	defer r.Destroy()

	err = r.Frame(engine.RenderBundle{
		Background:  "#336699",
		Camera:      engine.RenderCamera{Z: 5, FOV: 1, Near: 0.1, Far: 100},
		Environment: engine.RenderEnvironment{ToneMapping: "none"},
	}, 4, 4, 0)
	if err != nil {
		t.Fatalf("Frame: %v", err)
	}

	got := d.Framebuffer().RGBAAt(2, 2)
	want := color.RGBA{R: 0x33, G: 0x66, B: 0x99, A: 0xff}
	if got != want {
		t.Fatalf("framebuffer pixel: want %+v, got %+v", want, got)
	}
}

// TestBundleFrameRasterizesUnlitTriangle verifies the R1 legacy pass path
// produces CPU pixels in the headless backend, not only the background clear.
func TestBundleFrameRasterizesUnlitTriangle(t *testing.T) {
	d, surface := New(32, 32)
	r, err := bundle.New(bundle.Config{Device: d, Surface: surface})
	if err != nil {
		t.Fatalf("bundle.New: %v", err)
	}
	defer r.Destroy()

	err = r.Frame(engine.RenderBundle{
		Background: "#000000",
		Camera:     engine.RenderCamera{Z: 5, FOV: 1, Near: 0.1, Far: 100},
		Passes: []engine.RenderPassBundle{{
			Positions: []float64{
				-2, -2, 0,
				2, -2, 0,
				0, 2, 0,
			},
			Colors: []float64{
				1, 0, 0,
				0, 1, 0,
				0, 0, 1,
			},
			VertexCount: 3,
		}},
	}, 32, 32, 0)
	if err != nil {
		t.Fatalf("Frame: %v", err)
	}

	center := d.Framebuffer().RGBAAt(16, 16)
	if center.A != 255 || int(center.R)+int(center.G)+int(center.B) == 0 {
		t.Fatalf("center pixel should be covered by unlit triangle, got %+v", center)
	}
}

// TestBundleFrameDepthTestsUnlitPasses verifies later geometry does not
// overwrite nearer pixels when the R1 unlit pipeline has depth enabled.
func TestBundleFrameDepthTestsUnlitPasses(t *testing.T) {
	d, surface := New(32, 32)
	r, err := bundle.New(bundle.Config{Device: d, Surface: surface})
	if err != nil {
		t.Fatalf("bundle.New: %v", err)
	}
	defer r.Destroy()

	triangle := func(z float64, color []float64) engine.RenderPassBundle {
		return engine.RenderPassBundle{
			Positions: []float64{
				-2, -2, z,
				2, -2, z,
				0, 2, z,
			},
			Colors: []float64{
				color[0], color[1], color[2],
				color[0], color[1], color[2],
				color[0], color[1], color[2],
			},
			VertexCount: 3,
		}
	}
	err = r.Frame(engine.RenderBundle{
		Background: "#000000",
		Camera:     engine.RenderCamera{Z: 5, FOV: 1, Near: 0.1, Far: 100},
		Passes: []engine.RenderPassBundle{
			triangle(1, []float64{1, 0, 0}), // nearer, drawn first
			triangle(0, []float64{0, 1, 0}), // farther, drawn second
		},
	}, 32, 32, 0)
	if err != nil {
		t.Fatalf("Frame: %v", err)
	}

	center := d.Framebuffer().RGBAAt(16, 16)
	if center.R <= center.G {
		t.Fatalf("near red triangle should win depth test over far green, got %+v", center)
	}
}

// TestBundleFrameClipsNearPlaneTriangle verifies geometry fully outside the
// clip depth range does not leak into the software raster target.
func TestBundleFrameClipsNearPlaneTriangle(t *testing.T) {
	d, surface := New(32, 32)
	r, err := bundle.New(bundle.Config{Device: d, Surface: surface})
	if err != nil {
		t.Fatalf("bundle.New: %v", err)
	}
	defer r.Destroy()

	err = r.Frame(engine.RenderBundle{
		Background: "#000000",
		Camera:     engine.RenderCamera{Z: 5, FOV: 1, Near: 0.1, Far: 100},
		Passes: []engine.RenderPassBundle{{
			Positions: []float64{
				-2, -2, 4.95,
				2, -2, 4.95,
				0, 2, 4.95,
			},
			Colors: []float64{
				1, 0, 0,
				1, 0, 0,
				1, 0, 0,
			},
			VertexCount: 3,
		}},
	}, 32, 32, 0)
	if err != nil {
		t.Fatalf("Frame: %v", err)
	}

	if center := d.Framebuffer().RGBAAt(16, 16); center != (color.RGBA{A: 255}) {
		t.Fatalf("near-clipped triangle should leave background, got %+v", center)
	}
}

// TestBundleFrameRasterizesInstancedMesh verifies the headless backend can
// follow the R1/R2 instanced path through cull compute + DrawIndirect and
// still produce deterministic CPU pixels.
func TestBundleFrameRasterizesInstancedMesh(t *testing.T) {
	d, surface := New(48, 48)
	r, err := bundle.New(bundle.Config{Device: d, Surface: surface})
	if err != nil {
		t.Fatalf("bundle.New: %v", err)
	}
	defer r.Destroy()

	err = r.Frame(engine.RenderBundle{
		Background: "#000000",
		Camera:     engine.RenderCamera{Z: 5, FOV: 1, Near: 0.1, Far: 100},
		InstancedMeshes: []engine.RenderInstancedMesh{{
			Kind:          "cube",
			VertexCount:   36,
			InstanceCount: 1,
			Transforms: []float64{
				1, 0, 0, 0,
				0, 1, 0, 0,
				0, 0, 1, 0,
				0, 0, 0, 1,
			},
		}},
	}, 48, 48, 0)
	if err != nil {
		t.Fatalf("Frame: %v", err)
	}

	center := d.Framebuffer().RGBAAt(24, 24)
	if center.A != 255 || int(center.R)+int(center.G)+int(center.B) == 0 {
		t.Fatalf("center pixel should be covered by instanced cube, got %+v", center)
	}
}

// TestBundleFrameAppliesLitMaterialColor tightens the R2 validation path:
// explicit RenderMaterial colors should flow through the lit bind group even
// though headless uses a deterministic shading approximation.
func TestBundleFrameAppliesLitMaterialColor(t *testing.T) {
	d, surface := New(48, 48)
	r, err := bundle.New(bundle.Config{Device: d, Surface: surface})
	if err != nil {
		t.Fatalf("bundle.New: %v", err)
	}
	defer r.Destroy()

	err = r.Frame(engine.RenderBundle{
		Background: "#000000",
		Camera:     engine.RenderCamera{Z: 5, FOV: 1, Near: 0.1, Far: 100},
		Materials: []engine.RenderMaterial{{
			Color: "#2244ff",
		}},
		InstancedMeshes: []engine.RenderInstancedMesh{{
			Kind:          "cube",
			MaterialIndex: 0,
			VertexCount:   36,
			InstanceCount: 1,
			Transforms: []float64{
				1, 0, 0, 0,
				0, 1, 0, 0,
				0, 0, 1, 0,
				0, 0, 0, 1,
			},
		}},
	}, 48, 48, 0)
	if err != nil {
		t.Fatalf("Frame: %v", err)
	}

	center := d.Framebuffer().RGBAAt(24, 24)
	if center.B <= center.R || center.B <= center.G {
		t.Fatalf("explicit blue material should dominate center pixel, got %+v", center)
	}
}

// TestActiveMaterialSamplesBaseColorTexture verifies the D-series material
// approximation follows the lit shader's baseColor texture binding and UV
// repeat path instead of using only the material uniform color.
func TestActiveMaterialSamplesBaseColorTexture(t *testing.T) {
	d, _ := New(1, 1)
	tex, err := d.CreateTexture(gpu.TextureDesc{
		Width:  2,
		Height: 1,
		Format: gpu.FormatRGBA8UnormSRGB,
		Usage:  gpu.TextureUsageTextureBinding | gpu.TextureUsageCopyDst,
	})
	if err != nil {
		t.Fatalf("CreateTexture: %v", err)
	}
	d.Queue().WriteTexture(tex, []byte{
		255, 0, 0, 255,
		0, 128, 255, 255,
	}, 8, 2, 1)

	uniforms := &Buffer{data: make([]byte, 64)}
	writeFloat32(uniforms.data, 0, 1)
	writeFloat32(uniforms.data, 4, 1)
	writeFloat32(uniforms.data, 8, 1)

	pass := &RenderPassEncoder{bindGroups: map[int]*BindGroup{1: &BindGroup{
		desc: gpu.BindGroupDesc{Entries: []gpu.BindGroupEntry{
			{Binding: 0, Buffer: uniforms},
			{Binding: 1, TextureView: tex.CreateView()},
		}},
	}}}
	material := pass.activeMaterial()
	got := material.resolve([3]float32{1, 1, 1}, [2]float32{1.75, 0})
	// 128 of 255 in sRGB is 0.2159 in linear light, which is what a GPU samples.
	if math.Abs(float64(got[1])-0.2159) > 1e-3 || got[2] != 1 || got[0] != 0 {
		t.Fatalf("material texture sample should repeat to blue-green texel in linear light, got %v", got)
	}
}

func TestActiveMaterialCarriesOpacity(t *testing.T) {
	uniforms := &Buffer{data: make([]byte, 64)}
	writeFloat32(uniforms.data, 0, 1)
	writeFloat32(uniforms.data, 4, 1)
	writeFloat32(uniforms.data, 8, 1)
	writeFloat32(uniforms.data, 12, 0.5)

	pass := &RenderPassEncoder{bindGroups: map[int]*BindGroup{1: &BindGroup{
		desc: gpu.BindGroupDesc{Entries: []gpu.BindGroupEntry{
			{Binding: 0, Buffer: uniforms},
		}},
	}}}
	got := pass.activeMaterial().resolve([3]float32{1, 1, 1}, [2]float32{})
	if got[3] != 0.5 {
		t.Fatalf("material opacity = %v, want 0.5", got[3])
	}
}

// TestActiveMaterialDielectricF0 exercises the dielectric F0 through the
// actual activeMaterial reader: no bind group and a short material buffer
// keep the default 0.04, while a full buffer's lane is honoured verbatim,
// including an authored zero (IOR 1).
func TestActiveMaterialDielectricF0(t *testing.T) {
	materialPass := func(buf *Buffer) *RenderPassEncoder {
		return &RenderPassEncoder{bindGroups: map[int]*BindGroup{1: &BindGroup{
			desc: gpu.BindGroupDesc{Entries: []gpu.BindGroupEntry{
				{Binding: 0, Buffer: buf},
			}},
		}}}
	}

	t.Run("no bind group keeps default", func(t *testing.T) {
		state := (&RenderPassEncoder{}).activeMaterial()
		if state.dielectricF0 != 0.04 {
			t.Fatalf("no-bind-group F0 = %v, want default 0.04", state.dielectricF0)
		}
	})
	t.Run("short material buffer keeps default", func(t *testing.T) {
		state := materialPass(&Buffer{data: make([]byte, 100)}).activeMaterial()
		if state.dielectricF0 != 0.04 {
			t.Fatalf("short-buffer F0 = %v, want default 0.04", state.dielectricF0)
		}
	})
	t.Run("full buffer zero lane is authored IOR 1", func(t *testing.T) {
		buf := &Buffer{data: make([]byte, 112)}
		writeFloat32(buf.data, 100, 0)
		if f0 := materialPass(buf).activeMaterial().dielectricF0; f0 != 0 {
			t.Fatalf("full-buffer zero lane F0 = %v, want authored 0", f0)
		}
	})
	t.Run("full buffer valued lane is read verbatim", func(t *testing.T) {
		buf := &Buffer{data: make([]byte, 112)}
		writeFloat32(buf.data, 100, 0.11)
		if f0 := materialPass(buf).activeMaterial().dielectricF0; f0 != 0.11 {
			t.Fatalf("full-buffer lane F0 = %v, want 0.11", f0)
		}
	})
}

// TestBundleFrameLitRespondsToDirectionalLight verifies the D-series
// approximation still follows scene lighting uniforms instead of rendering
// all lit geometry at material color.
func TestBundleFrameLitRespondsToDirectionalLight(t *testing.T) {
	renderCenter := func(dirZ float64) color.RGBA {
		d, surface := New(48, 48)
		r, err := bundle.New(bundle.Config{Device: d, Surface: surface})
		if err != nil {
			t.Fatalf("bundle.New: %v", err)
		}
		defer r.Destroy()
		err = r.Frame(engine.RenderBundle{
			Background: "#000000",
			Camera:     engine.RenderCamera{Z: 5, FOV: 1, Near: 0.1, Far: 100},
			Lights: []engine.RenderLight{{
				Kind:       "directional",
				Color:      "#ffffff",
				Intensity:  1,
				DirectionZ: dirZ,
			}},
			// The ambient dome stays dim on purpose. sceneLighting.shade sums the
			// ambient, sky and ground terms independently, matching litWGSL, so a
			// white dome at full intensity saturates the surface to white before
			// any direct light arrives and this test can no longer tell the two
			// light directions apart. The earlier form multiplied the dome by the
			// ambient intensity, which hid a sky intensity of one.
			Environment: engine.RenderEnvironment{
				AmbientColor:     "#ffffff",
				AmbientIntensity: 0.02,
				SkyColor:         "#ffffff",
				SkyIntensity:     0.05,
				GroundColor:      "#ffffff",
				GroundIntensity:  0.05,
			},
			Materials: []engine.RenderMaterial{{
				Color: "#ffffff",
			}},
			InstancedMeshes: []engine.RenderInstancedMesh{{
				Kind:          "cube",
				MaterialIndex: 0,
				VertexCount:   36,
				InstanceCount: 1,
				Transforms: []float64{
					1, 0, 0, 0,
					0, 1, 0, 0,
					0, 0, 1, 0,
					0, 0, 0, 1,
				},
			}},
		}, 48, 48, 0)
		if err != nil {
			t.Fatalf("Frame: %v", err)
		}
		return d.Framebuffer().RGBAAt(24, 24)
	}

	frontLit := renderCenter(-1)
	backLit := renderCenter(1)
	frontSum := int(frontLit.R) + int(frontLit.G) + int(frontLit.B)
	backSum := int(backLit.R) + int(backLit.G) + int(backLit.B)
	if frontSum <= backSum {
		t.Fatalf("front-facing light should be brighter than back-facing light, front=%+v back=%+v", frontLit, backLit)
	}
}

// TestActiveLightingSamplesShadowMap verifies the D-series lit approximation
// consumes the same scene cascade matrices and shadow texture binding as the
// WebGPU shader, reducing direct light when the sampled depth is occluded.
func TestActiveLightingSamplesShadowMap(t *testing.T) {
	// The buffer holds the whole Scene struct. It used to hold 368 bytes, which
	// is one vec4 short, so activeLighting rejected it and fell back to the
	// defaults. The test still passed, because the default light direction also
	// lights the probe normal. Size it correctly or it proves nothing about the
	// decode.
	scene := &Buffer{data: make([]byte, sceneUniformSize)}
	identity := identityMat4()
	for i := 0; i < 3; i++ {
		copy(scene.data[64+i*64:64+(i+1)*64], float32Bytes(identity[:]))
	}
	writeFloat32(scene.data, 272+8, -1) // lightDir.z, so L points toward +Z.
	writeFloat32(scene.data, 288, 1)
	writeFloat32(scene.data, 292, 1)
	writeFloat32(scene.data, 296, 1)
	writeFloat32(scene.data, 300, 1)
	writeFloat32(scene.data, 352, 10)
	writeFloat32(scene.data, 356, 20)
	writeFloat32(scene.data, 360, 30)
	// One light, and it is the light the cascades are fitted to. The bind group
	// binds no light storage buffer, so activeLighting rebuilds that light from
	// the primary lanes above. Read keyLightFrom for why.
	writeFloat32(scene.data, 384, 1)
	writeFloat32(scene.data, 388, 0)

	shadow := &Texture{
		width:  4,
		height: 4,
		layers: 3,
		format: gpu.FormatDepth32Float,
		depth:  make([]float32, 4*4*3),
	}
	for i := range shadow.depth {
		shadow.depth[i] = 1
	}
	// writeDepth takes a texture-space depth, which runs from zero to one. The
	// two probes below sit at clip depths 0.1 and 0.8, which map to 0.55 and
	// 0.90. Store an occluder between them so one probe reads lit and the other
	// reads shadowed.
	writeDepth(shadow, 0, 2, 2, 0.7)

	pass := &RenderPassEncoder{bindGroups: map[int]*BindGroup{0: &BindGroup{
		desc: gpu.BindGroupDesc{Entries: []gpu.BindGroupEntry{
			{Binding: 0, Buffer: scene},
			{Binding: 1, TextureView: shadow.CreateView()},
		}},
	}}}
	lighting := pass.activeLighting()
	// A plain dielectric, so the shadow factor is the only thing that separates
	// the two probes below.
	program := newLitProgram(lighting, defaultMaterialState())
	probe := func(z float32) [3]float32 {
		return program.shade(fragment{
			base:   [3]float32{1, 1, 1},
			normal: [3]float32{0, 0, 1},
			world:  [3]float32{0, 0, z},
		})
	}
	lit := probe(0.1)
	occluded := probe(0.8)
	shadowFactor := lighting.sampleShadow([3]float32{0, 0, 0.8})
	if shadowFactor <= 0 || shadowFactor >= 1 {
		t.Fatalf("linear comparison shadow sample should blend neighboring depths, got %f", shadowFactor)
	}
	sum := func(c [3]float32) float32 { return c[0] + c[1] + c[2] }
	if sum(occluded) >= sum(lit) {
		t.Fatalf("shadowed sample should reduce direct light, lit=%v occluded=%v", lit, occluded)
	}
}

// TestShadowPassWritesDepthOnlyAttachment verifies the R3 shadow pipeline is
// no longer a no-op in headless: a depth-only draw updates the depth target
// without requiring a color attachment.
func TestShadowPassWritesDepthOnlyAttachment(t *testing.T) {
	d, _ := New(16, 16)
	depth, err := d.CreateTexture(gpu.TextureDesc{
		Width:  16,
		Height: 16,
		Format: gpu.FormatDepth32Float,
		Usage:  gpu.TextureUsageRenderAttachment | gpu.TextureUsageCopySrc,
	})
	if err != nil {
		t.Fatalf("CreateTexture: %v", err)
	}
	depthTex := depth.(*Texture)
	pipeline, err := d.CreateRenderPipeline(gpu.RenderPipelineDesc{
		DepthStencil: &gpu.DepthStencilState{
			Format:            gpu.FormatDepth32Float,
			DepthWriteEnabled: true,
			DepthCompare:      gpu.CompareLess,
		},
		Label: "bundle.shadow",
	})
	if err != nil {
		t.Fatalf("CreateRenderPipeline: %v", err)
	}
	uniforms, err := d.CreateBuffer(gpu.BufferDesc{
		Size:  64,
		Usage: gpu.BufferUsageUniform | gpu.BufferUsageCopyDst,
	})
	if err != nil {
		t.Fatalf("CreateBuffer(uniforms): %v", err)
	}
	d.Queue().WriteBuffer(uniforms, 0, float32Bytes([]float32{
		1, 0, 0, 0,
		0, 1, 0, 0,
		0, 0, 1, 0,
		0, 0, 0, 1,
	}))
	bindGroup, err := d.CreateBindGroup(gpu.BindGroupDesc{
		Entries: []gpu.BindGroupEntry{{Binding: 0, Buffer: uniforms, Size: 64}},
	})
	if err != nil {
		t.Fatalf("CreateBindGroup: %v", err)
	}
	positions, err := d.CreateBuffer(gpu.BufferDesc{
		Size:  36,
		Usage: gpu.BufferUsageVertex | gpu.BufferUsageCopyDst,
	})
	if err != nil {
		t.Fatalf("CreateBuffer(positions): %v", err)
	}
	d.Queue().WriteBuffer(positions, 0, float32Bytes([]float32{
		-0.9, -0.9, 0.25,
		0.9, -0.9, 0.25,
		0, 0.9, 0.25,
	}))

	enc := d.CreateCommandEncoder()
	pass := enc.BeginRenderPass(gpu.RenderPassDesc{
		DepthStencilAttachment: &gpu.RenderPassDepthStencilAttachment{
			View:            depth.CreateView(),
			DepthLoadOp:     gpu.LoadOpClear,
			DepthStoreOp:    gpu.StoreOpStore,
			DepthClearValue: 1,
		},
	})
	pass.SetPipeline(pipeline)
	pass.SetBindGroup(0, bindGroup)
	pass.SetVertexBuffer(0, positions)
	pass.Draw(3, 1, 0, 0)
	pass.End()
	d.Queue().Submit(enc.Finish())

	if got := readDepth(depthTex, -1, 8, 8); got >= 1 {
		t.Fatalf("shadow depth should be written below clear depth, got %f", got)
	}
}

// TestBundleFrameRendersComputeParticles verifies the D-series backend now
// follows the compute-particle update and render path far enough for golden
// validation to see particle pixels.
func TestBundleFrameRendersComputeParticles(t *testing.T) {
	d, surface := New(32, 32)
	r, err := bundle.New(bundle.Config{Device: d, Surface: surface})
	if err != nil {
		t.Fatalf("bundle.New: %v", err)
	}
	defer r.Destroy()

	b := engine.RenderBundle{
		Background: "#000020",
		Camera:     engine.RenderCamera{Z: 5, FOV: 1, Near: 0.1, Far: 100},
		ComputeParticles: []engine.RenderComputeParticles{{
			ID:    "spark",
			Count: 1,
			Emitter: engine.RenderParticleEmitter{
				Kind:     "point",
				Radius:   0.001,
				Lifetime: 0.1,
				Scatter:  0.01,
			},
			Forces: []engine.RenderParticleForce{{
				Kind:     "gravity",
				Strength: 0,
			}},
			Material: engine.RenderParticleMaterial{
				Color:      "#00ff88",
				ColorEnd:   "#00ff88",
				Size:       3,
				SizeEnd:    3,
				Opacity:    1,
				OpacityEnd: 1,
			},
		}},
	}
	if err := r.Frame(b, 32, 32, 0); err != nil {
		t.Fatalf("Frame first: %v", err)
	}
	if err := r.Frame(b, 32, 32, 1.0/60.0); err != nil {
		t.Fatalf("Frame second: %v", err)
	}

	center := d.Framebuffer().RGBAAt(16, 16)
	if center.G == 0 || center.B <= 0x20 {
		t.Fatalf("center pixel should include additive teal particle energy over background, got %+v", center)
	}
}

func TestParticleForceGraphWindMovesCPUState(t *testing.T) {
	uniforms := &Buffer{data: make([]byte, headlessParticleUniformSize)}
	particles := &Buffer{data: make([]byte, 32)}

	writeFloat32(uniforms.data, 0, 1)  // dt
	writeFloat32(uniforms.data, 4, 0)  // time
	writeFloat32(uniforms.data, 8, 10) // lifetime
	writeFloat32(uniforms.data, 12, 3) // gravity + drag + wind
	writeFloat32(uniforms.data, 32, 0) // initial speed, unused for alive particle

	forceOff := headlessParticleUniformForceOffset
	writeFloat32(uniforms.data, forceOff+0, headlessParticleForceGravity)
	writeFloat32(uniforms.data, forceOff+4, 0)
	forceOff += headlessParticleForceStride
	writeFloat32(uniforms.data, forceOff+0, headlessParticleForceDrag)
	writeFloat32(uniforms.data, forceOff+4, 0)
	forceOff += headlessParticleForceStride
	writeFloat32(uniforms.data, forceOff+0, headlessParticleForceWind)
	writeFloat32(uniforms.data, forceOff+4, 2)
	writeFloat32(uniforms.data, forceOff+16, 1)

	writeFloat32(particles.data, 12, 1)  // current age: alive, not respawned
	writeFloat32(particles.data, 28, 10) // lifetime

	bg := &BindGroup{desc: gpu.BindGroupDesc{Entries: []gpu.BindGroupEntry{
		{Binding: 0, Buffer: uniforms},
		{Binding: 1, Buffer: particles},
	}}}
	runParticleUpdate(bg, 1)

	if got := readFloat32(particles.data, 16); got != 2 {
		t.Fatalf("velocity x = %v, want 2", got)
	}
	if got := readFloat32(particles.data, 0); got != 2 {
		t.Fatalf("position x = %v, want 2", got)
	}
}

// TestDeviceLostOnHeadlessIsNoOp confirms the device-lost path is a
// no-op on headless — the backend has nothing to lose.
func TestDeviceLostOnHeadlessIsNoOp(t *testing.T) {
	d, _ := New(1, 1)
	called := false
	d.OnLost(func(reason, message string) {
		called = true
	})
	if called {
		t.Error("OnLost callback fired unexpectedly on headless")
	}
}

func TestReadMat4StrideSkipsInstancePickMetadata(t *testing.T) {
	const stride = 80
	buf := &Buffer{data: make([]byte, stride*2)}
	for matrixIndex, translation := range []float32{3, 9} {
		offset := matrixIndex * stride
		for _, diagonal := range []int{0, 5, 10, 15} {
			writeFloat32(buf.data, offset+diagonal*4, 1)
		}
		writeFloat32(buf.data, offset+12*4, translation)
		// Pick metadata deliberately resembles bad float data. Reading the
		// second matrix at 64 bytes would consume this as its first column.
		binary.LittleEndian.PutUint32(buf.data[offset+64:offset+68], 0xffffffff)
	}
	first, ok := readMat4Stride(buf, 0, stride)
	if !ok || first[12] != 3 {
		t.Fatalf("first instance matrix = %#v, ok=%v", first, ok)
	}
	second, ok := readMat4Stride(buf, 1, stride)
	if !ok || second[0] != 1 || second[5] != 1 || second[10] != 1 || second[15] != 1 || second[12] != 9 {
		t.Fatalf("second instance matrix = %#v, ok=%v", second, ok)
	}
}

func float32Bytes(values []float32) []byte {
	out := make([]byte, len(values)*4)
	for i, v := range values {
		binary.LittleEndian.PutUint32(out[i*4:i*4+4], math.Float32bits(v))
	}
	return out
}

func TestProjectClipMapsToViewportEdges(t *testing.T) {
	cases := []struct {
		clip [4]float32
		w, h int
		x, y float32
	}{
		{[4]float32{-1, -1, 0, 1}, 4, 4, 0, 4},
		{[4]float32{1, 1, 0, 1}, 4, 4, 4, 0},
		{[4]float32{-1, 1, 0, 1}, 1, 1, 0, 0},
		{[4]float32{1, -1, 0, 1}, 1, 1, 1, 1},
	}
	for _, tc := range cases {
		x, y, _, ok := projectClip(tc.clip, tc.w, tc.h)
		if !ok || x != tc.x || y != tc.y {
			t.Errorf("projectClip(%v, %dx%d) = (%v,%v,ok=%v), want (%v,%v)", tc.clip, tc.w, tc.h, x, y, ok, tc.x, tc.y)
		}
	}
	// A 1x1 full-viewport triangle must not degenerate to a point.
	x0, y0, _, _ := projectClip([4]float32{-1, -1, 0, 1}, 1, 1)
	x1, y1, _, _ := projectClip([4]float32{1, 1, 0, 1}, 1, 1)
	if x0 == x1 || y0 == y1 {
		t.Errorf("1x1 viewport corners collapsed: (%v,%v) vs (%v,%v)", x0, y0, x1, y1)
	}
}

func TestCopyTextureToBufferCopiesEveryLayer(t *testing.T) {
	d, _ := New(4, 4)
	tex, err := d.CreateTexture(gpu.TextureDesc{
		Width: 1, Height: 1, DepthOrArrayLayers: 2,
		Format: gpu.FormatRGBA8Unorm, Usage: gpu.TextureUsageCopySrc | gpu.TextureUsageCopyDst,
	})
	if err != nil {
		t.Fatalf("CreateTexture: %v", err)
	}
	d.Queue().WriteTextureLevelLayer(tex, 0, 0, []byte{255, 0, 0, 255}, 4, 1, 1, 1)
	d.Queue().WriteTextureLevelLayer(tex, 0, 1, []byte{0, 0, 255, 255}, 4, 1, 1, 1)

	buf, err := d.CreateBuffer(gpu.BufferDesc{Size: 1024, Usage: gpu.BufferUsageCopyDst | gpu.BufferUsageMapRead})
	if err != nil {
		t.Fatalf("CreateBuffer: %v", err)
	}
	enc := d.CreateCommandEncoder()
	enc.CopyTextureToBuffer(
		gpu.TextureCopyInfo{Texture: tex, Origin: [3]int{0, 0, 0}},
		gpu.BufferCopyInfo{Buffer: buf, Offset: 8, BytesPerRow: 256, RowsPerImage: 1},
		1, 1, 2,
	)
	data := buf.(*Buffer).data
	if got := data[8:12]; got[0] != 255 || got[2] != 0 {
		t.Fatalf("layer 0 texel at offset 8 = %v, want red", got)
	}
	second := 8 + 256
	if got := data[second : second+4]; got[2] != 255 || got[0] != 0 {
		t.Fatalf("layer 1 texel at offset %d = %v, want blue", second, got)
	}
}

func TestOversizedParticleCoversSmallTargetPromptly(t *testing.T) {
	d, surface := New(32, 32)
	r, err := bundle.New(bundle.Config{Device: d, Surface: surface})
	if err != nil {
		t.Fatalf("bundle.New: %v", err)
	}
	defer r.Destroy()

	b := engine.RenderBundle{
		Background: "#000020",
		Camera:     engine.RenderCamera{Z: 5, FOV: 1, Near: 0.1, Far: 100},
		ComputeParticles: []engine.RenderComputeParticles{{
			ID:    "huge",
			Count: 1,
			Emitter: engine.RenderParticleEmitter{
				Kind: "point", Radius: 0.001, Lifetime: 0.1, Scatter: 0.01,
			},
			Material: engine.RenderParticleMaterial{
				Color: "#00ff88", ColorEnd: "#00ff88",
				Size: 100000, SizeEnd: 100000, Opacity: 1, OpacityEnd: 1,
			},
		}},
	}
	if err := r.Frame(b, 32, 32, 0); err != nil {
		t.Fatalf("Frame first: %v", err)
	}
	if err := r.Frame(b, 32, 32, 1.0/60.0); err != nil {
		t.Fatalf("Frame second: %v", err)
	}
	// The oversized particle covers the whole 32x32 target, corners included.
	for _, pt := range [][2]int{{0, 0}, {31, 0}, {0, 31}, {31, 31}, {16, 16}} {
		c := d.Framebuffer().RGBAAt(pt[0], pt[1])
		if c.G == 0 {
			t.Errorf("pixel %v = %+v, want particle coverage", pt, c)
		}
	}
}

// TestHeadlessShadowPCFHonorsLightParams covers the headless PCF omission:
// Renderer.Frame writes Config.ShadowPCF into lightParams.z, and litWGSL
// switches to four rotated taps (plus view-depth cascade selection) when it
// is set. The headless sampler used to ignore the lane and always take the
// single radial tap, so toggling ShadowPCF changed nothing headlessly.
func TestHeadlessShadowPCFHonorsLightParams(t *testing.T) {
	// 15x15 depth map: the centre texel column is lit (depth 1), every other
	// column is fully occluding (depth 0). A receiver at the centre samples
	// lit with the single tap, but the PCF taps straddle the lit column and
	// blend in shadowed texels on both sides.
	shadow := &Texture{
		width:  15,
		height: 15,
		layers: 3,
		format: gpu.FormatDepth32Float,
		depth:  make([]float32, 15*15*3),
	}
	for y := 0; y < 15; y++ {
		writeDepth(shadow, 0, 7, y, 1)
	}

	lighting := func(pcf float32) sceneLighting {
		id := identityMat4()
		return sceneLighting{
			viewProj:       id,
			lightViewProjs: [3][16]float32{id, id, id},
			cameraPos:      [3]float32{0, 0, -5},
			cascadeSplits:  [3]float32{10, 20, 30},
			lightParams:    [4]float32{1, 0, pcf, 0},
			shadow:         shadow,
			shadowLayer:    -1,
		}
	}
	receiver := [3]float32{0, 0, 0.2}

	single := lighting(0).sampleCascadeShadow(receiver)
	if single != 1 {
		t.Fatalf("single-tap shadow = %v, want 1 (centre texel is lit)", single)
	}
	pcf := lighting(1).sampleCascadeShadow(receiver)
	if pcf == single {
		t.Fatalf("PCF shadow = %v, want a distinct partial value (the PCF lane was ignored)", pcf)
	}
	if pcf <= 0.05 || pcf >= 0.95 {
		t.Fatalf("PCF shadow = %v, want partial coverage strictly between the taps", pcf)
	}
}

func encodeTestHalf(f float32) uint16 {
	bits := math.Float32bits(f)
	sign := uint16((bits >> 16) & 0x8000)
	exp := int32((bits>>23)&0xff) - 127
	mant := bits & 0x7fffff
	if exp <= -15 {
		return sign
	}
	if exp >= 16 {
		return sign | 0x7c00
	}
	return sign | uint16(exp+15)<<10 | uint16(mant>>13)
}

func packTestRGBA16F(r, g, b, a float32) []byte {
	out := make([]byte, 8)
	binary.LittleEndian.PutUint16(out[0:], encodeTestHalf(r))
	binary.LittleEndian.PutUint16(out[2:], encodeTestHalf(g))
	binary.LittleEndian.PutUint16(out[4:], encodeTestHalf(b))
	binary.LittleEndian.PutUint16(out[6:], encodeTestHalf(a))
	return out
}

func TestHeadlessRGBA16FloatWriteAndSamplePreservesHDR(t *testing.T) {
	d, _ := New(4, 4)
	defer d.Destroy()
	rawTex, err := d.CreateTexture(gpu.TextureDesc{
		Width:              2,
		Height:             2,
		DepthOrArrayLayers: 6,
		MipLevelCount:      2,
		Format:             gpu.FormatRGBA16Float,
		Usage:              gpu.TextureUsageTextureBinding | gpu.TextureUsageCopyDst,
	})
	if err != nil {
		t.Fatalf("CreateTexture: %v", err)
	}
	tex := rawTex.(*Texture)

	makeFace := func(r, g, b, a float32, count int) []byte {
		px := packTestRGBA16F(r, g, b, a)
		buf := make([]byte, 0, count*8)
		for i := 0; i < count; i++ {
			buf = append(buf, px...)
		}
		return buf
	}
	d.Queue().WriteTextureLevelLayer(tex, 0, 0, makeFace(3.25, 1.5, 0.25, 1.0, 4), 16, 2, 2, 2)
	d.Queue().WriteTextureLevelLayer(tex, 0, 1, makeFace(0.125, 0.5, 2.5, 1.0, 4), 16, 2, 2, 2)
	d.Queue().WriteTextureLevelLayer(tex, 1, 0, makeFace(2.0, 0.75, 0.5, 1.0, 1), 8, 1, 1, 1)

	gotL0F0, ok := tex.SampleTexelFloat32(0, 0, 1, 1)
	if !ok || gotL0F0 != [4]float32{3.25, 1.5, 0.25, 1.0} {
		t.Fatalf("SampleTexelFloat32(0,0,1,1) = (%v, %v), want [3.25 1.5 0.25 1.0]", gotL0F0, ok)
	}
	gotL0F1, ok := tex.SampleTexelFloat32(0, 1, 0, 1)
	if !ok || gotL0F1 != [4]float32{0.125, 0.5, 2.5, 1.0} {
		t.Fatalf("SampleTexelFloat32(0,1,0,1) = (%v, %v), want [0.125 0.5 2.5 1.0]", gotL0F1, ok)
	}
	gotL1F0, ok := tex.SampleTexelFloat32(1, 0, 0, 0)
	if !ok || gotL1F0 != [4]float32{2.0, 0.75, 0.5, 1.0} {
		t.Fatalf("SampleTexelFloat32(1,0,0,0) = (%v, %v), want [2.0 0.75 0.5 1.0]", gotL1F0, ok)
	}
	if _, ok := tex.SampleTexelFloat32(2, 0, 0, 0); ok {
		t.Fatal("expected out-of-bounds mip level to return false")
	}

	b := textureBinding{tex: tex, layer: -1}
	if cubePos := b.sampleCube([3]float32{1, 0, 0}); cubePos != [3]float32{3.25, 1.5, 0.25} {
		t.Fatalf("sampleCube(+X) = %v, want [3.25 1.5 0.25]", cubePos)
	}
	if cubeNeg := b.sampleCube([3]float32{-1, 0, 0}); cubeNeg != [3]float32{0.125, 0.5, 2.5} {
		t.Fatalf("sampleCube(-X) = %v, want [0.125 0.5 2.5]", cubeNeg)
	}

	rgba := readTextureRGBA(tex, 1, 0, 0)
	if rgba != (color.RGBA{R: 32, G: 128, B: 255, A: 255}) {
		t.Fatalf("readTextureRGBA(tex, 1, 0, 0) = %+v, want {32 128 255 255}", rgba)
	}
}

func TestTextureAllocationLimits(t *testing.T) {
	d, _ := New(1, 1)
	for _, desc := range []gpu.TextureDesc{
		{Width: 16385, Height: 1},
		{Width: 1, Height: 16385},
		{Width: 1, Height: 1, DepthOrArrayLayers: 16385},
		{Width: 8192, Height: 8192, MipLevelCount: 2},
		{Width: 4096, Height: 4096, DepthOrArrayLayers: 5},
	} {
		desc.Format = gpu.FormatRGBA8Unorm
		if _, err := d.CreateTexture(desc); err == nil {
			t.Fatalf("accepted oversized texture %+v", desc)
		}
	}
}
