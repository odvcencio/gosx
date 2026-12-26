package bundle

import (
	"bytes"
	"encoding/base64"
	"fmt"
	"image"
	"image/color"
	_ "image/gif"
	_ "image/jpeg"
	_ "image/png"
	"math"
	"net/url"
	"os"
	"strings"

	"m31labs.dev/gosx/assetpipe/hdrimage"
	"m31labs.dev/gosx/render/gpu"
)

// textureResources holds a GPU texture + its default view. Samplers are
// shared at the Renderer level, not per-texture.
type textureResources struct {
	tex           gpu.Texture
	view          gpu.TextureView
	viewDimension gpu.TextureViewDimension
	// format is the color space the texture was uploaded in: sRGB for color
	// maps, linear Unorm for data maps (normal/roughness/metalness). The two
	// roles must never share an entry, because hardware sRGB decoding would
	// reinterpret linear channel data.
	format gpu.TextureFormat
	// srcRGBA retains the uploaded pixels for textures registered through
	// RegisterRGBATexture, so the same source can be re-uploaded in the other
	// role's format. Nil for every other texture.
	srcRGBA             []byte
	srcWidth, srcHeight int
	mipLevelCount       int
	// image is true for a decoded picture, and false for a KTX2 file.
	image bool
	// arrayView is the view of cubeArrayView.
	arrayView gpu.TextureView
}

// checkerBytes generates a size×size sRGB checkerboard as RGBA8 bytes. Used
// as the default R2 material texture when a bundle material references a
// Texture URL but real image loading hasn't landed yet (R3). The pattern is
// visible enough that missing materials are obvious.
func checkerBytes(size int, a, b [3]byte) []byte {
	out := make([]byte, size*size*4)
	half := size / 2
	for y := 0; y < size; y++ {
		for x := 0; x < size; x++ {
			var c [3]byte
			if (x < half) == (y < half) {
				c = a
			} else {
				c = b
			}
			idx := (y*size + x) * 4
			out[idx+0] = c[0]
			out[idx+1] = c[1]
			out[idx+2] = c[2]
			out[idx+3] = 255
		}
	}
	return out
}

// whitePixelBytes is a 1×1 RGBA white, used as the fallback bound on the
// material slot when a material has no explicit texture. Keeps the bind
// group layout static — group slots are always filled.
func whitePixelBytes() []byte {
	return []byte{255, 255, 255, 255}
}

// createTextureFromRGBA allocates a 2D sRGB texture sized for RGBA8 input
// and uploads the pixel bytes. Size must match len(rgba)/4.
func (r *Renderer) createTextureFromRGBA(rgba []byte, width, height int, label string) (*textureResources, error) {
	return r.createTextureFromRGBAFormat(rgba, width, height, label, gpu.FormatRGBA8UnormSRGB)
}

// createTextureFromRGBAFormat is createTextureFromRGBA with an explicit
// upload format. A zero format means sRGB.
func (r *Renderer) createTextureFromRGBAFormat(rgba []byte, width, height int, label string, format gpu.TextureFormat) (*textureResources, error) {
	if format == gpu.FormatUndefined {
		format = gpu.FormatRGBA8UnormSRGB
	}
	if width*height*4 != len(rgba) {
		return nil, fmt.Errorf("bundle.createTextureFromRGBA: data len %d != %dx%dx4",
			len(rgba), width, height)
	}
	mips := generateRGBAMipChainSpace(rgba, width, height, format == gpu.FormatRGBA8UnormSRGB)
	tex, err := r.device.CreateTexture(gpu.TextureDesc{
		Width:         width,
		Height:        height,
		Format:        format,
		Usage:         gpu.TextureUsageTextureBinding | gpu.TextureUsageCopyDst,
		MipLevelCount: len(mips),
		Label:         label,
	})
	if err != nil {
		return nil, fmt.Errorf("bundle.createTextureFromRGBA: %w", err)
	}
	for level, mip := range mips {
		r.device.Queue().WriteTextureLevel(tex, level, mip.Pixels, mip.Width*4, mip.Width, mip.Height)
	}
	return &textureResources{tex: tex, view: tex.CreateView(), viewDimension: gpu.TextureViewDimension2D, format: format, mipLevelCount: len(mips), image: true}, nil
}

// RegisterRGBATexture uploads caller-supplied RGBA8 pixels and stores them in
// the material texture cache under key. Browser hosts can use this to hand the
// native renderer already-decoded image, video, canvas, or HTML texture bytes.
func (r *Renderer) RegisterRGBATexture(key string, rgba []byte, width, height int) error {
	key = strings.TrimSpace(key)
	if key == "" {
		return fmt.Errorf("bundle.RegisterRGBATexture: key is required")
	}
	res, err := r.createTextureFromRGBA(rgba, width, height, "bundle.texture:"+key)
	if err != nil {
		return err
	}
	res.srcRGBA = append([]byte(nil), rgba...)
	res.srcWidth, res.srcHeight = width, height
	r.evictTextureCacheEntries(key)
	r.textureCache[key] = res
	r.invalidateMaterialCacheForTexture(key)
	return nil
}

// evictTextureCacheEntries destroys and drops every cached variant (color
// and linear) stored under key.
func (r *Renderer) evictTextureCacheEntries(key string) {
	r.clearPlaceholder(key)
	r.dropSpriteImage(key)
	r.dropLayerMaps(key)
	r.imageProbes.forget(key)
	r.oceanImage, r.oceanImageTex = "", nil
	for _, k := range []string{key, materialTextureCacheKey(key, true)} {
		if old := r.textureCache[k]; old != nil && old.tex != nil {
			old.tex.Destroy()
		}
		delete(r.textureCache, k)
	}
	delete(r.textureCache, "\x00envcube:"+key)
	if old := r.textureCache["\x00env:"+key]; old != nil && old.tex != nil {
		old.tex.Destroy()
	}
	delete(r.textureCache, "\x00env:"+key)
}

// materialTextureCacheKey separates the linear (data-map) variant of a source
// from its sRGB (color-map) entry so one URL can serve both roles.
func materialTextureCacheKey(url string, linear bool) string {
	if linear {
		return url + "\x00linear"
	}
	return url
}

// textureFormatForRole maps a texture role to its upload format.
func textureFormatForRole(linear bool) gpu.TextureFormat {
	if linear {
		return gpu.FormatRGBA8Unorm
	}
	return gpu.FormatRGBA8UnormSRGB
}

// invalidateMaterialCacheForTexture drops every cached material bind group
// that sampled the texture registered under key, plus the retained
// frame-state material pointers that would otherwise keep binding the
// destroyed texture view on the next frame. The environment bind group is
// invalidated unconditionally, as before.
func (r *Renderer) invalidateMaterialCacheForTexture(key string) {
	r.dropMaterials(func(fp *materialFingerprint) bool {
		return fp.textureURL == key || fp.normalURL == key || fp.roughnessURL == key ||
			fp.metalnessURL == key || fp.emissiveURL == key || fp.occlusionURL == key ||
			fp.heightURL == key || fp.specularIntensityURL == key || fp.specularColorURL == key ||
			layerMapNamed(fp.layerMaps, key)
	})
	r.envBindGroupKey, r.skyKey = "", ""
}

// dropMaterials releases the cached materials that match, with their bind groups.
func (r *Renderer) dropMaterials(matches func(*materialFingerprint) bool) {
	//gosx:allow map-range entries are deleted in this loop
	for fp, res := range r.materialCache {
		if !matches(&fp) {
			continue
		}
		if res != nil {
			if res.bindGroup != nil {
				res.bindGroup.Destroy()
			}
			if res.skinnedBindGroup != nil {
				res.skinnedBindGroup.Destroy()
			}
			if res.shadowMask != nil {
				res.shadowMask.Destroy()
				r.staticShadowDrawn = false
			}
			for _, bg := range res.surfaceBindGroups {
				if bg != nil {
					bg.Destroy()
				}
			}
			if res.buf != nil {
				res.buf.Destroy()
			}
		}
		delete(r.materialCache, fp)
	}
	for i := range r.meshStates {
		if matches(&r.meshStates[i].fp) {
			r.meshStates[i].mat = nil
			r.meshStates[i].haveFP = false
		}
	}
}

// LoadImageTexture decodes PNG/JPEG/GIF bytes through Go's image package and
// uploads the result as RGBA8. WebP/AVIF and SVG remain host-decoded inputs
// through RegisterRGBATexture or KTX2 variants.
func (r *Renderer) LoadImageTexture(data []byte, label string) (*textureResources, error) {
	return r.loadImageTexture(data, label, gpu.FormatRGBA8UnormSRGB)
}

func (r *Renderer) loadImageTexture(data []byte, label string, format gpu.TextureFormat) (*textureResources, error) {
	rgba, width, height, err := decodeImageRGBA(data)
	if err != nil {
		return nil, err
	}
	if strings.TrimSpace(label) == "" {
		label = "bundle.texture.image"
	}
	return r.createTextureFromRGBAFormat(rgba, width, height, label, format)
}

// decodeImageRGBA reads a PNG, JPEG or GIF file into straight-alpha RGBA8 rows.
func decodeImageRGBA(data []byte) (rgba []byte, width, height int, err error) {
	// The header comes first: a small damaged file can declare a size that no
	// machine has the memory for.
	config, _, err := image.DecodeConfig(bytes.NewReader(data))
	if err != nil {
		return nil, 0, 0, fmt.Errorf("bundle.LoadImageTexture: decode: %w", err)
	}
	if config.Width > 0 && config.Height > hdrimage.MaxPixels/config.Width {
		return nil, 0, 0, fmt.Errorf("bundle.LoadImageTexture: %w: %dx%d", hdrimage.ErrTooLarge, config.Width, config.Height)
	}
	img, _, err := image.Decode(bytes.NewReader(data))
	if err != nil {
		return nil, 0, 0, fmt.Errorf("bundle.LoadImageTexture: decode: %w", err)
	}
	bounds := img.Bounds()
	width, height = bounds.Dx(), bounds.Dy()
	if width <= 0 || height <= 0 {
		return nil, 0, 0, fmt.Errorf("bundle.LoadImageTexture: empty image %dx%d", width, height)
	}
	rgba = make([]byte, width*height*4)
	copyDecodedImageRGBA(rgba, img, bounds)
	return rgba, width, height, nil
}

// copyDecodedImageRGBA expands a decoded image into straight-alpha RGBA8 rows.
// *image.NRGBA already stores straight-alpha RGBA8 and *image.RGBA stores
// premultiplied RGBA8, so both take a direct-copy fast path instead of paying
// an interface call plus a colour-model conversion per pixel. Every other
// decoded type (JPEG's YCbCr, paletted PNG, Gray) falls back to the general
// At path.
func copyDecodedImageRGBA(dst []byte, img image.Image, bounds image.Rectangle) {
	width, height := bounds.Dx(), bounds.Dy()
	switch src := img.(type) {
	case *image.NRGBA:
		if copyNRGBAImageRGBA(dst, src, bounds) {
			return
		}
	case *image.RGBA:
		if copyPremultipliedRGBAImageRGBA(dst, src, bounds) {
			return
		}
	}
	for y := 0; y < height; y++ {
		for x := 0; x < width; x++ {
			// Convert through NRGBA: Color.RGBA() returns alpha-
			// premultiplied components, and the renderer blends with
			// straight alpha, so premultiplying here would darken
			// translucent pixels twice.
			nc := color.NRGBAModel.Convert(img.At(bounds.Min.X+x, bounds.Min.Y+y)).(color.NRGBA)
			idx := (y*width + x) * 4
			dst[idx+0] = nc.R
			dst[idx+1] = nc.G
			dst[idx+2] = nc.B
			dst[idx+3] = nc.A
		}
	}
}

// copyNRGBAImageRGBA copies straight-alpha *image.NRGBA pixels. Tightly packed
// rows are one bulk copy; padded strides (SubImage, host-uploaded slices) copy
// row by row. Returns false when the pixel layout does not fit the source
// buffer, in which case the caller falls back to the general path.
func copyNRGBAImageRGBA(dst []byte, src *image.NRGBA, bounds image.Rectangle) bool {
	width, height := bounds.Dx(), bounds.Dy()
	rowBytes := width * 4
	if width <= 0 || height <= 0 || src.Stride < rowBytes {
		return false
	}
	if src.Stride == rowBytes && bounds.Min == src.Rect.Min && len(src.Pix) >= rowBytes*height {
		copy(dst[:rowBytes*height], src.Pix[:rowBytes*height])
		return true
	}
	for y := 0; y < height; y++ {
		// Pix starts at Rect.Min, so a non-zero Rect.Min only shifts which
		// rows/columns the bounds select, never the row origin.
		start := (bounds.Min.Y+y-src.Rect.Min.Y)*src.Stride + (bounds.Min.X-src.Rect.Min.X)*4
		if start < 0 || start+rowBytes > len(src.Pix) {
			return false
		}
		copy(dst[y*rowBytes:y*rowBytes+rowBytes], src.Pix[start:start+rowBytes])
	}
	return true
}

// copyPremultipliedRGBAImageRGBA converts premultiplied *image.RGBA pixels into
// the straight-alpha RGBA8 the renderer blends with. The un-premultiply
// reproduces color.NRGBAModel.Convert exactly so both decode paths upload
// identical bytes. Returns false when the layout does not fit the source buffer.
func copyPremultipliedRGBAImageRGBA(dst []byte, src *image.RGBA, bounds image.Rectangle) bool {
	width, height := bounds.Dx(), bounds.Dy()
	rowBytes := width * 4
	if width <= 0 || height <= 0 || src.Stride < rowBytes {
		return false
	}
	for y := 0; y < height; y++ {
		start := (bounds.Min.Y+y-src.Rect.Min.Y)*src.Stride + (bounds.Min.X-src.Rect.Min.X)*4
		if start < 0 || start+rowBytes > len(src.Pix) {
			return false
		}
		row := src.Pix[start : start+rowBytes]
		out := dst[y*rowBytes : y*rowBytes+rowBytes]
		for i := 0; i < rowBytes; i += 4 {
			a := row[i+3]
			switch a {
			case 0:
				// Fully transparent: Color.RGBA() yields zero for every
				// channel, so NRGBA conversion does too.
				out[i+0], out[i+1], out[i+2], out[i+3] = 0, 0, 0, 0
			case 0xff:
				// Opaque: premultiplied and straight agree byte for byte.
				out[i+0] = row[i+0]
				out[i+1] = row[i+1]
				out[i+2] = row[i+2]
				out[i+3] = 0xff
			default:
				out[i+0] = unpremultipliedChannel(row[i+0], a)
				out[i+1] = unpremultipliedChannel(row[i+1], a)
				out[i+2] = unpremultipliedChannel(row[i+2], a)
				out[i+3] = a
			}
		}
	}
	return true
}

// unpremultipliedChannel reverses premultiplication the way
// color.NRGBAModel.Convert does: scale by 0xffff/alpha, then narrow to 8 bits.
func unpremultipliedChannel(value, alpha byte) byte {
	v := uint32(value) * 0xffff / uint32(alpha)
	if v > 0xffff {
		v = 0xffff
	}
	return byte(v >> 8)
}

type rgbaMipLevel struct {
	Width, Height int
	Pixels        []byte
}

// generateRGBAMipChain builds the full mip pyramid for a linear RGBA8 base level.
func generateRGBAMipChain(base []byte, width, height int) []rgbaMipLevel {
	return generateRGBAMipChainSpace(base, width, height, false)
}

// generateRGBAMipChainSpace builds the full mip pyramid for an RGBA8 base level.
// srgb selects linear-light downsampling for sRGB uploads (see
// writeDownsampledPixel).
func generateRGBAMipChainSpace(base []byte, width, height int, srgb bool) []rgbaMipLevel {
	if width <= 0 || height <= 0 || len(base) != width*height*4 {
		return nil
	}
	out := []rgbaMipLevel{{Width: width, Height: height, Pixels: append([]byte(nil), base...)}}
	for width > 1 || height > 1 {
		prev := out[len(out)-1]
		nextW := max(1, prev.Width/2)
		nextH := max(1, prev.Height/2)
		next := rgbaMipLevel{Width: nextW, Height: nextH, Pixels: make([]byte, nextW*nextH*4)}
		for y := 0; y < nextH; y++ {
			for x := 0; x < nextW; x++ {
				writeDownsampledPixel(next.Pixels, x, y, nextW, prev.Pixels, prev.Width, prev.Height, srgb)
			}
		}
		out = append(out, next)
		width, height = nextW, nextH
	}
	return out
}

// writeDownsampledPixel averages the 2x2 source block behind one destination
// texel. Linear (data-map) textures average the integer code points directly
// so no colour-space conversion is applied to channel data. sRGB textures
// average in linear light: encoded sRGB bytes are decoded through
// srgbToLinearLUT, weighted by alpha, accumulated, un-premultiplied and
// re-encoded, because averaging encoded bytes darkens bright/dark transitions.
func writeDownsampledPixel(dst []byte, x, y, dstW int, src []byte, srcW, srcH int, srgb bool) {
	srcX := x * 2
	srcY := y * 2
	var sum [4]int
	var samples int
	var sumR, sumG, sumB, sumA float32
	for oy := 0; oy < 2; oy++ {
		sy := min(srcY+oy, srcH-1)
		for ox := 0; ox < 2; ox++ {
			sx := min(srcX+ox, srcW-1)
			idx := (sy*srcW + sx) * 4
			if idx+3 >= len(src) {
				continue
			}
			if srgb {
				a := float32(src[idx+3]) / 255.0
				sumR += srgbToLinearLUT[src[idx+0]] * a
				sumG += srgbToLinearLUT[src[idx+1]] * a
				sumB += srgbToLinearLUT[src[idx+2]] * a
				sumA += a
			} else {
				sum[0] += int(src[idx+0])
				sum[1] += int(src[idx+1])
				sum[2] += int(src[idx+2])
				sum[3] += int(src[idx+3])
			}
			samples++
		}
	}
	if samples == 0 {
		return
	}
	dstIdx := (y*dstW + x) * 4
	if !srgb {
		dst[dstIdx+0] = uint8(sum[0] / samples)
		dst[dstIdx+1] = uint8(sum[1] / samples)
		dst[dstIdx+2] = uint8(sum[2] / samples)
		dst[dstIdx+3] = uint8(sum[3] / samples)
		return
	}
	// Alpha averages over every valid sample; the accumulated linear colour
	// is un-premultiplied by that coverage so transparent texels do not drag
	// the surviving colour toward black.
	dst[dstIdx+3] = clampByte(sumA / float32(samples) * 255.0)
	if sumA > 1e-6 {
		dst[dstIdx+0] = linearToSRGBByte(sumR / sumA)
		dst[dstIdx+1] = linearToSRGBByte(sumG / sumA)
		dst[dstIdx+2] = linearToSRGBByte(sumB / sumA)
	} else {
		dst[dstIdx+0], dst[dstIdx+1], dst[dstIdx+2] = 0, 0, 0
	}
}

// srgbToLinearLUT decodes sRGB-encoded bytes into linear light using the
// IEC 61966-2-1 curve. Built once at package init so mip generation never
// calls pow per texel.
var srgbToLinearLUT = buildSRGBToLinearLUT()

func buildSRGBToLinearLUT() [256]float32 {
	var lut [256]float32
	for i := range lut {
		c := float64(i) / 255.0
		if c <= 0.04045 {
			lut[i] = float32(c / 12.92)
		} else {
			lut[i] = float32(math.Pow((c+0.055)/1.055, 2.4))
		}
	}
	return lut
}

// linearToSRGBByte encodes linear light back to an sRGB byte with the inverse
// IEC 61966-2-1 curve, rounded to the nearest code point.
func linearToSRGBByte(v float32) byte {
	if !(v > 0) {
		return 0
	}
	if v >= 1 {
		return 255
	}
	return clampByte(float32(encodeSRGB(float64(v)) * 255.0))
}

// clampByte narrows a float in [0, 255] to a byte, rounding to nearest.
func clampByte(v float32) byte {
	if !(v > 0) {
		return 0
	}
	if v >= 255 {
		return 255
	}
	return byte(v + 0.5)
}

// ensureFallbackTexture returns the shared 1×1 white texture used when a
// material lacks a Texture URL. Created lazily on first call.
func (r *Renderer) ensureFallbackTexture() (*textureResources, error) {
	if r.fallbackTexture != nil {
		return r.fallbackTexture, nil
	}
	res, err := r.createTextureFromRGBA(whitePixelBytes(), 1, 1, "bundle.texture.fallback")
	if err != nil {
		return nil, err
	}
	r.fallbackTexture = res
	return res, nil
}

func textureIs2D(tex *textureResources) bool {
	return tex != nil && (tex.viewDimension == gpu.TextureViewDimensionUndefined || tex.viewDimension == gpu.TextureViewDimension2D)
}

// ensureMaterialTexture vends a textureResources for a material's Texture URL
// in the color space its role needs: linear=true for data maps (normal,
// roughness, metalness), false for color maps (base color, emissive). The
// two roles cache separate entries under the same URL. Procedural URL-keyed
// checkerboards keep the material texture path exercised in pure-Go tests;
// KTX2 payloads enter through LoadKTX2Texture.
func (r *Renderer) ensureMaterialTexture(url string, linear bool) (*textureResources, error) {
	url = strings.TrimSpace(url)
	if url == "" {
		return r.ensureFallbackTexture()
	}
	format := textureFormatForRole(linear)
	cacheKey := materialTextureCacheKey(url, linear)
	if cached, ok := r.textureCache[cacheKey]; ok {
		return cached, nil
	}
	// A texture registered under the plain key in the requested format (a
	// linear KTX2 payload, say) already serves this role.
	if cached, ok := r.textureCache[url]; ok && textureIs2D(cached) && (cached.format == format || (linear && cached.format == gpu.FormatRGBA16Float)) {
		return cached, nil
	} else if ok && textureIs2D(cached) && cached.srcRGBA != nil {
		// Same source, other role: re-upload the retained pixels in the
		// requested format instead of falling through to a checkerboard.
		res, err := r.createTextureFromRGBAFormat(cached.srcRGBA, cached.srcWidth, cached.srcHeight, "bundle.texture:"+url, format)
		if err != nil {
			return nil, err
		}
		r.textureCache[cacheKey] = res
		return res, nil
	}
	if res, ok, err := r.tryLoadTextureSource(url, format); err != nil {
		return nil, err
	} else if ok {
		r.textureCache[cacheKey] = res
		return res, nil
	}
	// Seed a checker pattern from the URL's hash so different URLs render
	// visibly different without needing a real decoder.
	a, b := colorPairFromString(url)
	res, err := r.createTextureFromRGBAFormat(checkerBytes(64, a, b), 64, 64, "bundle.texture:"+url, format)
	if err != nil {
		return nil, err
	}
	r.textureCache[cacheKey] = res
	r.notePlaceholder(url, "the native renderer could not read this texture, so it draws a checkerboard; register the pixels with RegisterRGBATexture or RegisterKTX2Texture")
	return res, nil
}

func (r *Renderer) tryLoadTextureSource(key string, format gpu.TextureFormat) (*textureResources, bool, error) {
	data, ok := readTextureSource(key)
	if !ok {
		return nil, false, nil
	}
	label := "bundle.texture:" + key
	if strings.HasPrefix(strings.ToLower(key), "data:") {
		label = "bundle.texture:data"
	}
	res, err := r.loadImageTexture(data, label, format)
	if err != nil {
		// SVG/WebP/AVIF sources are expected until the host supplies decoded
		// bytes. Keep the visible checker fallback instead of failing the frame
		// for unsupported source formats.
		return nil, false, nil
	}
	return res, true, nil
}

// readTextureSource returns the bytes of a data URL or a local file.
func readTextureSource(key string) ([]byte, bool) {
	if data, ok := decodeDataURLBytes(key); ok {
		return data, true
	}
	if looksRemoteTextureURL(key) {
		return nil, false
	}
	path := strings.TrimPrefix(key, "file://")
	if strings.HasPrefix(key, "file://") {
		if parsed, err := url.Parse(key); err == nil {
			path = parsed.Path
		}
	}
	data, err := os.ReadFile(path)
	return data, err == nil
}

func decodeDataURLBytes(value string) ([]byte, bool) {
	if !strings.HasPrefix(strings.ToLower(strings.TrimSpace(value)), "data:") {
		return nil, false
	}
	comma := strings.IndexByte(value, ',')
	if comma < 0 {
		return nil, false
	}
	meta := strings.ToLower(value[5:comma])
	if strings.Contains(meta, "image/svg") || strings.Contains(meta, "image/webp") || strings.Contains(meta, "image/avif") {
		return nil, false
	}
	payload := value[comma+1:]
	if strings.Contains(meta, ";base64") {
		data, err := base64.StdEncoding.DecodeString(payload)
		if err != nil {
			return nil, false
		}
		return data, true
	}
	decoded, err := url.QueryUnescape(payload)
	if err != nil {
		return nil, false
	}
	return []byte(decoded), true
}

func looksRemoteTextureURL(value string) bool {
	lower := strings.ToLower(strings.TrimSpace(value))
	return strings.HasPrefix(lower, "http://") ||
		strings.HasPrefix(lower, "https://") ||
		strings.HasPrefix(lower, "blob:") ||
		strings.HasPrefix(lower, "gosx-html://")
}

// colorPairFromString produces two deterministic contrasting RGB triplets
// from an arbitrary string — FNV-1a hash split into two color channels. The
// goal is visual distinguishability across URLs, not a cryptographic map.
func colorPairFromString(s string) ([3]byte, [3]byte) {
	const offset = 14695981039346656037
	const prime = 1099511628211
	var h uint64 = offset
	for i := 0; i < len(s); i++ {
		h ^= uint64(s[i])
		h *= prime
	}
	a := [3]byte{byte(h), byte(h >> 8), byte(h >> 16)}
	b := [3]byte{byte(h >> 24), byte(h >> 32), byte(h >> 40)}
	// Ensure both colors are bright enough to read.
	for i := range a {
		if a[i] < 80 {
			a[i] += 80
		}
	}
	for i := range b {
		if b[i] < 80 {
			b[i] += 80
		}
	}
	return a, b
}
