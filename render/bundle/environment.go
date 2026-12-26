package bundle

import (
	"bytes"
	"cmp"
	"encoding/binary"
	"fmt"
	"math/bits"
	"strings"

	"m31labs.dev/gosx/assetpipe/hdrimage"
	"m31labs.dev/gosx/engine"
	"m31labs.dev/gosx/render/gpu"
)

const fallbackEnvironmentKey = "\x00env:fallback"

// environmentTextures is what the lit bind groups read the environment from. The
// scene has a cube, or an equirectangular image, or baked image light, or none of
// them. Unused slots hold a fallback, because a bind group must be full.
type environmentTextures struct {
	key                        string
	cube, panorama, irradiance *textureResources
	// levels is the number of mip levels of the image, or zero without one. It
	// is negative for baked light, where cube holds the radiance and panorama
	// the BRDF table.
	levels int
	// probes is nil without a usable environment probe.
	probes *imageProbes
}

// emptyWorld is never written.
var emptyWorld engine.RenderWorld

// worldOf returns an empty world for nil, so that a reader needs no check of its own.
func worldOf(world *engine.RenderWorld) *engine.RenderWorld {
	if world == nil {
		return &emptyWorld
	}
	return world
}

func (r *Renderer) ensureEnvironmentBindGroups(env engine.RenderEnvironment) error {
	textures, err := r.environment(env)
	if err != nil {
		return err
	}
	return r.bindEnvironment(textures)
}

func (r *Renderer) bindEnvironment(env environmentTextures) error {
	if err := r.ensureLitPipelines(); err != nil {
		return err
	}
	if env.key == r.envBindGroupKey {
		return nil
	}

	lit, err := r.createLitSceneBindGroup(r.litBGLayout, r.sceneUniformBuf, env, "bundle.lit.bindgroup")
	if err != nil {
		return fmt.Errorf("bundle.environment lit bindgroup: %w", err)
	}
	skinned, err := r.createLitSceneBindGroup(r.skinnedLitBGLayout, r.sceneUniformBuf, env, "bundle.lit.skinned.bindgroup")
	if err != nil {
		lit.Destroy()
		return fmt.Errorf("bundle.environment skinned lit bindgroup: %w", err)
	}
	if r.litBindGrp != nil {
		r.litBindGrp.Destroy()
	}
	if r.skinnedLitBindGrp != nil {
		r.skinnedLitBindGrp.Destroy()
	}
	r.litBindGrp = lit
	r.skinnedLitBindGrp = skinned
	r.envBindGroupKey = env.key
	return nil
}

func (r *Renderer) fallbackEnvironment() (environmentTextures, error) {
	cube, err := r.ensureFallbackCubeTexture()
	if err != nil {
		return environmentTextures{}, err
	}
	image, err := r.ensureFallbackTexture()
	return environmentTextures{key: fallbackEnvironmentKey, cube: cube, irradiance: cube, panorama: image}, err
}

// environment finds or loads the light of the whole scene and of its probes.
func (r *Renderer) environment(env engine.RenderEnvironment) (environmentTextures, error) {
	textures, err := r.sceneEnvironment(env)
	if err != nil {
		return textures, err
	}
	return r.addProbes(textures, worldOf(env.World)), nil
}

// sceneEnvironment prefers baked light to an environment map, as the browser does.
func (r *Renderer) sceneEnvironment(env engine.RenderEnvironment) (environmentTextures, error) {
	baked := &worldOf(env.World).IBL
	if first := cmp.Or(baked.Radiance, baked.Irradiance, baked.BRDFLUT); first != "" {
		if textures, ok := r.bakedEnvironment(*baked); ok {
			return textures, nil
		}
		r.notePlaceholder(first, "the native renderer could not read the baked image light, so it uses the environment map or the ambient colors; it needs a radiance cube, an irradiance cube and a BRDF table, as KTX2 files")
	}
	return r.environmentTexture(env.EnvMap)
}

func (r *Renderer) bakedEnvironment(baked engine.RenderIBL) (environmentTextures, bool) {
	env := environmentTextures{
		key:  strings.Join([]string{"\x00ibl", baked.Radiance, baked.Irradiance, baked.BRDFLUT}, "\x00"),
		cube: r.bakedTexture(baked.Radiance), irradiance: r.bakedTexture(baked.Irradiance), panorama: r.bakedTexture(baked.BRDFLUT),
	}
	if !textureIsSingleCube(env.cube) || !textureIsSingleCube(env.irradiance) || !textureIs2D(env.panorama) {
		return env, false
	}
	env.levels = -max(1, env.cube.mipLevelCount)
	return env, true
}

// bakedTexture finds or loads a KTX2 texture. It returns nil when it cannot, and
// does not try again.
func (r *Renderer) bakedTexture(url string) *textureResources {
	url = strings.TrimSpace(url)
	if url == "" {
		return nil
	}
	if tex, ok := r.textureCache[url]; ok {
		return tex
	}
	key := "\x00baked:" + url
	tex, ok := r.textureCache[key]
	if !ok {
		if data, read := readTextureSource(url); read {
			// tex stays nil after an error.
			tex, _ = r.LoadKTX2Texture(data)
		}
		r.textureCache[key] = tex
	}
	return tex
}

func textureIsSingleCube(tex *textureResources) bool {
	return tex != nil && tex.viewDimension == gpu.TextureViewDimensionCube
}

// environmentTexture finds or loads the environment at url: a registered texture,
// or a PNG, JPEG, GIF, Radiance HDR or KTX2 file or data URL.
func (r *Renderer) environmentTexture(url string) (environmentTextures, error) {
	env, err := r.fallbackEnvironment()
	url = strings.TrimSpace(url)
	if err != nil || url == "" {
		return env, err
	}
	key := "\x00env:" + url
	cached, ok := r.textureCache[url]
	if ok {
		key = url
	} else if cached, ok = r.textureCache[key]; !ok {
		cached = r.loadEnvironment(url)
		if cached == nil {
			if cached, err = r.createProceduralCubeTexture(url); err != nil {
				return env, err
			}
			r.notePlaceholder(url, "the native renderer could not read this environment map, so it lights the scene with colors made from the file name; use a PNG, JPEG, HDR or KTX2 file, or register the image with RegisterRGBATexture or RegisterKTX2Texture")
		}
		r.textureCache[key] = cached
	}
	env.key = key
	switch {
	case cached.viewDimension == gpu.TextureViewDimensionCubeArray:
		env.key, env.cube = r.firstCube(url, cached)
	case textureIsCube(cached):
		env.cube = cached
	case !textureIsPanorama(cached):
		return env, fmt.Errorf("bundle.environment: texture %q has view dimension %v, want cube or cube-array, or a 2D image twice as wide as it is high", url, cached.viewDimension)
	default:
		env.panorama, env.levels = cached, max(1, cached.mipLevelCount)
	}
	return env, nil
}

// firstCube returns a view of the first cube in a cube array, because the lit
// environment slot takes a single cube.
func (r *Renderer) firstCube(url string, array *textureResources) (string, *textureResources) {
	key := "\x00envcube:" + url
	if cube, ok := r.textureCache[key]; ok {
		return key, cube
	}
	view := array.tex.CreateViewDesc(gpu.TextureViewDesc{
		Format:          array.format,
		Dimension:       gpu.TextureViewDimensionCube,
		MipLevelCount:   max(1, array.mipLevelCount),
		ArrayLayerCount: 6,
	})
	cube := &textureResources{tex: array.tex, view: view, viewDimension: gpu.TextureViewDimensionCube, format: array.format, mipLevelCount: array.mipLevelCount}
	r.textureCache[key] = cube
	return key, cube
}

// textureIsPanorama accepts any decoded image, as the browser does. A 2D KTX2
// file must have the shape of a panorama, because a BRDF table is 2D too.
func textureIsPanorama(tex *textureResources) bool {
	return textureIs2D(tex) && (tex.image || tex.tex.Width() == 2*tex.tex.Height())
}

// loadEnvironment returns nil when it cannot read or decode the source.
func (r *Renderer) loadEnvironment(url string) *textureResources {
	data, ok := readTextureSource(url)
	if !ok {
		return nil
	}
	var tex *textureResources
	var err error
	switch {
	case bytes.HasPrefix(data, []byte("\xabKTX 20\xbb")):
		tex, err = r.LoadKTX2Texture(data)
	case bytes.HasPrefix(data, []byte("#?")):
		tex, err = r.loadRadianceHDR(data)
	default:
		tex, err = r.LoadImageTexture(data, "bundle.texture.env")
	}
	if err != nil {
		return nil
	}
	if !textureIsCube(tex) && !textureIsPanorama(tex) {
		tex.tex.Destroy()
		return nil
	}
	return tex
}

// loadRadianceHDR uploads a Radiance RGBE image in half floats, with mip levels.
func (r *Renderer) loadRadianceHDR(data []byte) (*textureResources, error) {
	img, err := hdrimage.DecodeRadiance(data)
	if err != nil {
		return nil, err
	}
	width, height, pixels := img.Width, img.Height, img.Pix
	levels := bits.Len(uint(max(width, height)))
	tex, err := r.device.CreateTexture(gpu.TextureDesc{
		Width: width, Height: height, Format: gpu.FormatRGBA16Float, MipLevelCount: levels,
		Usage: gpu.TextureUsageTextureBinding | gpu.TextureUsageCopyDst, Label: "bundle.texture.env.hdr",
	})
	if err != nil {
		return nil, err
	}
	for level := range levels {
		if level > 0 {
			pixels, width, height = halveRGB(pixels, width, height)
		}
		texels := make([]byte, width*height*8)
		for i := range width * height {
			for c, v := range pixels[i*3 : i*3+3] {
				binary.LittleEndian.PutUint16(texels[i*8+c*2:], halfFloatBits(v))
			}
			binary.LittleEndian.PutUint16(texels[i*8+6:], halfOne)
		}
		r.device.Queue().WriteTextureLevel(tex, level, texels, width*8, width, height)
	}
	return &textureResources{tex: tex, view: tex.CreateView(), viewDimension: gpu.TextureViewDimension2D, format: gpu.FormatRGBA16Float, mipLevelCount: levels, image: true}, nil
}

// halveRGB averages blocks of two by two pixels into the next mip level.
func halveRGB(src []float32, width, height int) ([]float32, int, int) {
	w, h := max(1, width/2), max(1, height/2)
	dst := make([]float32, w*h*3)
	for y := range h {
		y0, y1 := min(y*2, height-1)*width, min(y*2+1, height-1)*width
		for x := range w {
			x0, x1 := min(x*2, width-1), min(x*2+1, width-1)
			for c := range 3 {
				sum := src[(y0+x0)*3+c] + src[(y0+x1)*3+c] + src[(y1+x0)*3+c] + src[(y1+x1)*3+c]
				dst[(y*w+x)*3+c] = sum / 4
			}
		}
	}
	return dst, w, h
}

func textureIsCube(tex *textureResources) bool {
	if tex == nil {
		return false
	}
	switch tex.viewDimension {
	case gpu.TextureViewDimensionCube, gpu.TextureViewDimensionCubeArray:
		return true
	default:
		return false
	}
}

func (r *Renderer) ensureFallbackCubeTexture() (*textureResources, error) {
	if r.fallbackCubeTexture != nil {
		return r.fallbackCubeTexture, nil
	}
	tex, err := r.createCubeTexture([6][3]byte{
		{220, 232, 255},
		{190, 210, 255},
		{235, 240, 255},
		{120, 126, 138},
		{210, 220, 238},
		{180, 190, 210},
	}, "bundle.texture.env.fallback")
	if err != nil {
		return nil, err
	}
	r.fallbackCubeTexture = tex
	return tex, nil
}

func (r *Renderer) createProceduralCubeTexture(seed string) (*textureResources, error) {
	a, b := colorPairFromString(seed)
	return r.createCubeTexture([6][3]byte{
		a,
		{a[1], a[2], a[0]},
		b,
		{b[1], b[2], b[0]},
		{byte((uint16(a[0]) + uint16(b[0])) / 2), byte((uint16(a[1]) + uint16(b[1])) / 2), byte((uint16(a[2]) + uint16(b[2])) / 2)},
		{byte((uint16(a[2]) + uint16(b[1])) / 2), byte((uint16(a[0]) + uint16(b[2])) / 2), byte((uint16(a[1]) + uint16(b[0])) / 2)},
	}, "bundle.texture.env:"+seed)
}

func (r *Renderer) createCubeTexture(colors [6][3]byte, label string) (*textureResources, error) {
	tex, err := r.device.CreateTexture(gpu.TextureDesc{
		Width:              1,
		Height:             1,
		DepthOrArrayLayers: 6,
		Format:             gpu.FormatRGBA8UnormSRGB,
		Usage:              gpu.TextureUsageTextureBinding | gpu.TextureUsageCopyDst,
		Label:              label,
	})
	if err != nil {
		return nil, fmt.Errorf("bundle.createCubeTexture: %w", err)
	}
	for layer, c := range colors {
		r.device.Queue().WriteTextureLevelLayer(tex, 0, layer, []byte{c[0], c[1], c[2], 255}, 4, 1, 1, 1)
	}
	view := tex.CreateViewDesc(gpu.TextureViewDesc{
		Dimension:       gpu.TextureViewDimensionCube,
		ArrayLayerCount: 6,
	})
	return &textureResources{tex: tex, view: view, viewDimension: gpu.TextureViewDimensionCube, format: gpu.FormatRGBA8UnormSRGB}, nil
}

func environmentParams(env engine.RenderEnvironment, textures environmentTextures) [4]float32 {
	if textures.levels == 0 && strings.TrimSpace(env.EnvMap) == "" {
		return [4]float32{}
	}
	intensity := float32(env.EnvIntensity)
	if intensity == 0 {
		intensity = 1
	}
	return [4]float32{intensity, float32(env.EnvRotation), 1, 0}
}
