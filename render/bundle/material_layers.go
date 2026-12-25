package bundle

import (
	"fmt"
	"math/bits"
	"strings"

	"m31labs.dev/gosx/det"
	"m31labs.dev/gosx/engine"
	"m31labs.dev/gosx/render/gpu"
	"m31labs.dev/gosx/render/internal/litmaps"
)

// stackedMapEdge is the size of each map when a material has several: the layers of
// an array share one size. The browser runtime uses the same.
const stackedMapEdge = 512

// layerMapStack is the array of one set of maps.
type layerMapStack struct {
	tex  gpu.Texture
	view gpu.TextureView
	mask uint32 // the maps it holds, one bit each
}

// layerMaps joins the maps of the clear coat, the sheen, the film, the stretched
// highlight, the glass and the thin surface, or returns "" when none changes the look. A fragment shader
// may read 16 textures and the other maps fill 15, so these share one array. One
// string keeps the fingerprint small.
func layerMaps(mat *engine.RenderMaterial, fp *materialFingerprint) string {
	var urls [litmaps.MappedCount]string
	if fp.clearcoat > 0 {
		urls[litmaps.MappedCoatRoughness], urls[litmaps.MappedCoatNormal] = mat.ClearcoatRoughnessMap, mat.ClearcoatNormalMap
	}
	if fp.sheenLayer[0] > 0 || fp.sheenLayer[1] > 0 || fp.sheenLayer[2] > 0 {
		urls[litmaps.MappedSheenColor], urls[litmaps.MappedSheenRoughness] = mat.SheenColorMap, mat.SheenRoughnessMap
	}
	if fp.iridescence > 0 {
		urls[litmaps.MappedFilmThickness] = mat.IridescenceThicknessMap
	}
	if fp.anisotropy != 0 {
		urls[litmaps.MappedStretch] = mat.AnisotropyMap
	}
	if fp.transmission > 0 {
		urls[litmaps.MappedTransmission], urls[litmaps.MappedThickness] = mat.TransmissionMap, mat.ThicknessMap
	}
	if fp.thin[3] > 0 {
		urls[litmaps.MappedThin], urls[litmaps.MappedThinColor] = mat.DiffuseTransmissionMap, mat.DiffuseTransmissionColorMap
	}
	any := false
	for i := range urls {
		urls[i] = strings.TrimSpace(urls[i])
		any = any || urls[i] != ""
	}
	if !any {
		return ""
	}
	return strings.Join(urls[:], "\x00")
}

// layerMapNamed reports whether joined, from layerMaps, holds url.
func layerMapNamed(joined, url string) bool {
	for joined != "" {
		name, rest, _ := strings.Cut(joined, "\x00")
		if name == url {
			return true
		}
		joined = rest
	}
	return false
}

// ensureLayerMaps returns the array for the maps of a material. A map that cannot be
// read is left out, as in the browser, and reported.
func (r *Renderer) ensureLayerMaps(joined string) (*layerMapStack, error) {
	if stack := r.layerMapStacks[joined]; stack != nil {
		return stack, nil
	}
	var layers []rgbaMipLevel
	stack := &layerMapStack{}
	if joined != "" {
		for i, url := range strings.Split(joined, "\x00") {
			if url == "" {
				continue
			}
			pixels, ok := r.imagePixels(url)
			if !ok {
				r.notePlaceholder(url, "the native renderer could not read this texture, so the material is drawn without it; register the pixels with RegisterRGBATexture")
				continue
			}
			layers = append(layers, pixels)
			stack.mask |= 1 << i
		}
	}
	switch len(layers) {
	case 0:
		layers = append(layers, rgbaMipLevel{Width: 1, Height: 1, Pixels: whitePixelBytes()})
	case 1: // keeps its own size
	default:
		for i := range layers {
			layers[i] = fitPixels(layers[i], stackedMapEdge)
		}
	}
	tex, err := r.device.CreateTexture(gpu.TextureDesc{
		Width: layers[0].Width, Height: layers[0].Height, DepthOrArrayLayers: len(layers), Format: gpu.FormatRGBA8Unorm,
		Usage: gpu.TextureUsageTextureBinding | gpu.TextureUsageCopyDst, MipLevelCount: 1, Label: "bundle.material.layers",
	})
	if err != nil {
		return nil, fmt.Errorf("bundle: create the layer maps of a material: %w", err)
	}
	for i, layer := range layers {
		r.device.Queue().WriteTextureLevelLayer(tex, 0, i, layer.Pixels, layer.Width*4, layer.Height, layer.Width, layer.Height)
	}
	stack.tex = tex
	stack.view = tex.CreateViewDesc(gpu.TextureViewDesc{
		Format: gpu.FormatRGBA8Unorm, Dimension: gpu.TextureViewDimension2DArray, MipLevelCount: 1, ArrayLayerCount: len(layers),
	})
	if r.layerMapStacks == nil {
		r.layerMapStacks = map[string]*layerMapStack{}
	}
	r.layerMapStacks[joined] = stack
	return stack, nil
}

// dropLayerMaps forgets the arrays that hold url, whose pixels have changed.
func (r *Renderer) dropLayerMaps(url string) {
	//gosx:allow map-range entries are deleted in this loop
	for joined, stack := range r.layerMapStacks {
		if layerMapNamed(joined, url) {
			stack.tex.Destroy()
			delete(r.layerMapStacks, joined)
		}
	}
}

// imagePixels returns the straight-alpha pixels of a registered or readable image.
func (r *Renderer) imagePixels(url string) (rgbaMipLevel, bool) {
	if cached := r.textureCache[url]; cached != nil && cached.srcRGBA != nil {
		return rgbaMipLevel{Width: cached.srcWidth, Height: cached.srcHeight, Pixels: cached.srcRGBA}, true
	}
	data, ok := readTextureSource(url)
	if !ok {
		return rgbaMipLevel{}, false
	}
	pixels, width, height, err := decodeImageRGBA(data)
	return rgbaMipLevel{Width: width, Height: height, Pixels: pixels}, err == nil && width > 0 && height > 0
}

// fitPixels scales a map to edge by edge pixels, with the filters of the texture
// unit: between two mip levels, and around the edges.
func fitPixels(src rgbaMipLevel, edge int) rgbaMipLevel {
	if src.Width == edge && src.Height == edge {
		return src
	}
	levels := []rgbaMipLevel{src}
	lod := float32(0)
	if larger := max(src.Width, src.Height); larger > edge {
		levels = generateRGBAMipChainSpace(src.Pixels, src.Width, src.Height, false)
		whole := bits.Len(uint(larger/edge)) - 1
		// Between two powers of two the level grows with the logarithm.
		lod = min(float32(whole)+float32(det.Log2(float64(larger)/float64(edge*(1<<whole)))), float32(len(levels)-1))
	}
	low := int(lod)
	high, t := min(low+1, len(levels)-1), lod-float32(low)
	out := rgbaMipLevel{Width: edge, Height: edge, Pixels: make([]byte, edge*edge*4)}
	for y := range edge {
		for x := range edge {
			u, v := (float32(x)+0.5)/float32(edge), (float32(y)+0.5)/float32(edge)
			a, b := readWrapped(levels[low], u, v), readWrapped(levels[high], u, v)
			for c := range 4 {
				out.Pixels[(y*edge+x)*4+c] = byte(a[c] + float32((b[c]-a[c])*t) + 0.5)
			}
		}
	}
	return out
}

// readWrapped reads one pixel between its four neighbors, from 0 to 255.
func readWrapped(m rgbaMipLevel, u, v float32) (out [4]float32) {
	x, y := float32(u*float32(m.Width))+float32(m.Width)-0.5, float32(v*float32(m.Height))+float32(m.Height)-0.5
	x0, y0 := int(x), int(y)
	tx, ty := x-float32(x0), y-float32(y0)
	at := func(x, y, c int) float32 { return float32(m.Pixels[((y%m.Height)*m.Width+x%m.Width)*4+c]) }
	for c := range out {
		top := at(x0, y0, c) + float32((at(x0+1, y0, c)-at(x0, y0, c))*tx)
		bottom := at(x0, y0+1, c) + float32((at(x0+1, y0+1, c)-at(x0, y0+1, c))*tx)
		out[c] = top + float32((bottom-top)*ty)
	}
	return out
}
