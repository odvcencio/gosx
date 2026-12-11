package scene

import (
	"fmt"
	"math"
	"sort"
	"strings"
)

// RenderTargetFormat identifies the GPU pixel/depth format of a RenderTargetDesc.
type RenderTargetFormat string

const (
	RenderTargetFormatRGBA8Unorm           RenderTargetFormat = "rgba8unorm"
	RenderTargetFormatBGRA8Unorm           RenderTargetFormat = "bgra8unorm"
	RenderTargetFormatRGBA16Float          RenderTargetFormat = "rgba16float"
	RenderTargetFormatRGBA32Float          RenderTargetFormat = "rgba32float"
	RenderTargetFormatRG16Float            RenderTargetFormat = "rg16float"
	RenderTargetFormatR16Float             RenderTargetFormat = "r16float"
	RenderTargetFormatR32Float             RenderTargetFormat = "r32float"
	RenderTargetFormatR8Unorm              RenderTargetFormat = "r8unorm"
	RenderTargetFormatDepth24Plus          RenderTargetFormat = "depth24plus"
	RenderTargetFormatDepth24PlusStencil8  RenderTargetFormat = "depth24plus-stencil8"
	RenderTargetFormatDepth32Float         RenderTargetFormat = "depth32float"
	RenderTargetFormatDepth32FloatStencil8 RenderTargetFormat = "depth32float-stencil8"
)

// RenderTargetKind classifies the semantic role of a render target.
type RenderTargetKind string

const (
	RenderTargetKindColor    RenderTargetKind = "color"
	RenderTargetKindDepth    RenderTargetKind = "depth"
	RenderTargetKindStorage  RenderTargetKind = "storage"
	RenderTargetKindVolume3D RenderTargetKind = "volume3d"
)

// RenderTargetLifetime governs whether a target may be pooled via AliasedSlot.
type RenderTargetLifetime string

const (
	RenderTargetLifetimeTransient  RenderTargetLifetime = "transient"
	RenderTargetLifetimePersistent RenderTargetLifetime = "persistent"
	RenderTargetLifetimeExternal   RenderTargetLifetime = "external"
)

// RenderTargetDimension selects the texture dimensionality.
type RenderTargetDimension string

const (
	RenderTargetDimension2D      RenderTargetDimension = "2d"
	RenderTargetDimension3D      RenderTargetDimension = "3d"
	RenderTargetDimension2DArray RenderTargetDimension = "2d-array"
)

// RenderTargetUsage names an allowed GPU texture usage flag.
type RenderTargetUsage string

const (
	RenderTargetUsageRenderAttachment RenderTargetUsage = "render-attachment"
	RenderTargetUsageTextureBinding   RenderTargetUsage = "texture-binding"
	RenderTargetUsageStorageBinding   RenderTargetUsage = "storage-binding"
	RenderTargetUsageCopySrc          RenderTargetUsage = "copy-src"
	RenderTargetUsageCopyDst          RenderTargetUsage = "copy-dst"
)

// RenderTargetDesc declares an offscreen or external texture resource in a RenderGraph.
type RenderTargetDesc struct {
	Name               string                `json:"name"`
	Kind               RenderTargetKind      `json:"kind,omitempty"`
	Format             RenderTargetFormat    `json:"format"`
	Dimension          RenderTargetDimension `json:"dimension,omitempty"`
	Lifetime           RenderTargetLifetime  `json:"lifetime,omitempty"`
	Width              int                   `json:"width,omitempty"`
	Height             int                   `json:"height,omitempty"`
	DepthOrArrayLayers int                   `json:"depthOrArrayLayers,omitempty"`
	Scale              float64               `json:"scale,omitempty"`
	SampleCount        int                   `json:"sampleCount,omitempty"`
	MipLevelCount      int                   `json:"mipLevelCount,omitempty"`
	Usage              []RenderTargetUsage   `json:"usage,omitempty"`
	ClearColor         *[4]float64           `json:"clearColor,omitempty"`
	ClearDepth         *float64              `json:"clearDepth,omitempty"`
}

// IsDepthRenderTargetFormat reports whether format is a depth or depth-stencil format.
func IsDepthRenderTargetFormat(format RenderTargetFormat) bool {
	switch format {
	case RenderTargetFormatDepth24Plus,
		RenderTargetFormatDepth24PlusStencil8,
		RenderTargetFormatDepth32Float,
		RenderTargetFormatDepth32FloatStencil8:
		return true
	default:
		return false
	}
}

// IsValidRenderTargetFormat reports whether format is supported by RenderTargetDesc.
func IsValidRenderTargetFormat(format RenderTargetFormat) bool {
	switch format {
	case RenderTargetFormatRGBA8Unorm,
		RenderTargetFormatBGRA8Unorm,
		RenderTargetFormatRGBA16Float,
		RenderTargetFormatRGBA32Float,
		RenderTargetFormatRG16Float,
		RenderTargetFormatR16Float,
		RenderTargetFormatR32Float,
		RenderTargetFormatR8Unorm,
		RenderTargetFormatDepth24Plus,
		RenderTargetFormatDepth24PlusStencil8,
		RenderTargetFormatDepth32Float,
		RenderTargetFormatDepth32FloatStencil8:
		return true
	default:
		return false
	}
}

func renderTargetSupportsStorage(format RenderTargetFormat) bool {
	switch format {
	case RenderTargetFormatRGBA8Unorm,
		RenderTargetFormatRGBA16Float,
		RenderTargetFormatRGBA32Float,
		RenderTargetFormatRG16Float,
		RenderTargetFormatR32Float,
		RenderTargetFormatR8Unorm:
		return true
	default:
		return false
	}
}

func renderTargetBytesPerPixel(format RenderTargetFormat) int64 {
	switch format {
	case RenderTargetFormatR8Unorm:
		return 1
	case RenderTargetFormatR16Float:
		return 2
	case RenderTargetFormatRGBA8Unorm,
		RenderTargetFormatBGRA8Unorm,
		RenderTargetFormatRG16Float,
		RenderTargetFormatR32Float,
		RenderTargetFormatDepth24Plus,
		RenderTargetFormatDepth24PlusStencil8,
		RenderTargetFormatDepth32Float:
		return 4
	case RenderTargetFormatRGBA16Float,
		RenderTargetFormatDepth32FloatStencil8:
		return 8
	case RenderTargetFormatRGBA32Float:
		return 16
	default:
		return 4
	}
}

func isValidRenderTargetUsage(u RenderTargetUsage) bool {
	switch u {
	case RenderTargetUsageRenderAttachment,
		RenderTargetUsageTextureBinding,
		RenderTargetUsageStorageBinding,
		RenderTargetUsageCopySrc,
		RenderTargetUsageCopyDst:
		return true
	default:
		return false
	}
}

// MaxRenderTargetMipLevels returns the full mip-chain count for the given extent.
func MaxRenderTargetMipLevels(width, height, depth int) int {
	maxDim := width
	if height > maxDim {
		maxDim = height
	}
	if depth > maxDim {
		maxDim = depth
	}
	if maxDim <= 1 {
		return 1
	}
	levels := 1
	for maxDim > 1 {
		maxDim >>= 1
		levels++
	}
	return levels
}

// Normalized fills deterministic defaults on a RenderTargetDesc and validates every field.
func (rt RenderTargetDesc) Normalized() (RenderTargetDesc, error) {
	out := rt
	out.Name = strings.TrimSpace(out.Name)
	if out.Name == "" {
		return RenderTargetDesc{}, fmt.Errorf("scene: render target name must not be empty")
	}
	if strings.ContainsAny(out.Name, " \t\r\n") {
		return RenderTargetDesc{}, fmt.Errorf("scene: render target %q name must not contain whitespace", out.Name)
	}
	if !IsValidRenderTargetFormat(out.Format) {
		return RenderTargetDesc{}, fmt.Errorf("scene: render target %q has unsupported format %q", out.Name, out.Format)
	}
	if out.Kind == "" {
		if IsDepthRenderTargetFormat(out.Format) {
			out.Kind = RenderTargetKindDepth
		} else if out.Dimension == RenderTargetDimension3D {
			out.Kind = RenderTargetKindVolume3D
		} else {
			out.Kind = RenderTargetKindColor
		}
	}
	switch out.Kind {
	case RenderTargetKindColor, RenderTargetKindDepth, RenderTargetKindStorage, RenderTargetKindVolume3D:
	default:
		return RenderTargetDesc{}, fmt.Errorf("scene: render target %q has unknown kind %q", out.Name, out.Kind)
	}
	if out.Kind == RenderTargetKindDepth && !IsDepthRenderTargetFormat(out.Format) {
		return RenderTargetDesc{}, fmt.Errorf("scene: depth render target %q cannot use color format %q", out.Name, out.Format)
	}
	if out.Kind != RenderTargetKindDepth && IsDepthRenderTargetFormat(out.Format) {
		return RenderTargetDesc{}, fmt.Errorf("scene: %s render target %q cannot use depth format %q", out.Kind, out.Name, out.Format)
	}
	if out.Dimension == "" {
		if out.Kind == RenderTargetKindVolume3D {
			out.Dimension = RenderTargetDimension3D
		} else {
			out.Dimension = RenderTargetDimension2D
		}
	}
	switch out.Dimension {
	case RenderTargetDimension2D, RenderTargetDimension3D, RenderTargetDimension2DArray:
	default:
		return RenderTargetDesc{}, fmt.Errorf("scene: render target %q has unsupported dimension %q", out.Name, out.Dimension)
	}
	if out.Kind == RenderTargetKindVolume3D && out.Dimension != RenderTargetDimension3D {
		return RenderTargetDesc{}, fmt.Errorf("scene: volume3d render target %q must use 3d dimension, got %q", out.Name, out.Dimension)
	}
	if out.Lifetime == "" {
		out.Lifetime = RenderTargetLifetimeTransient
	}
	switch out.Lifetime {
	case RenderTargetLifetimeTransient, RenderTargetLifetimePersistent, RenderTargetLifetimeExternal:
	default:
		return RenderTargetDesc{}, fmt.Errorf("scene: render target %q has invalid lifetime %q", out.Name, out.Lifetime)
	}
	if math.IsNaN(out.Scale) || math.IsInf(out.Scale, 0) || out.Scale < 0 || out.Scale > 4 {
		return RenderTargetDesc{}, fmt.Errorf("scene: render target %q scale %v out of [0, 4]", out.Name, out.Scale)
	}
	if out.Width < 0 || out.Height < 0 || out.DepthOrArrayLayers < 0 {
		return RenderTargetDesc{}, fmt.Errorf("scene: render target %q dimensions must be non-negative", out.Name)
	}
	if out.Scale == 0 && (out.Width == 0 || out.Height == 0) {
		if out.Lifetime == RenderTargetLifetimeExternal && out.Width == 0 && out.Height == 0 {
			out.Scale = 1
		} else {
			return RenderTargetDesc{}, fmt.Errorf("scene: render target %q requires explicit width/height or positive scale", out.Name)
		}
	}
	if out.DepthOrArrayLayers == 0 {
		out.DepthOrArrayLayers = 1
	}
	if out.Dimension == RenderTargetDimension2D && out.DepthOrArrayLayers != 1 {
		return RenderTargetDesc{}, fmt.Errorf("scene: 2d render target %q must have depthOrArrayLayers=1, got %d", out.Name, out.DepthOrArrayLayers)
	}
	if out.SampleCount == 0 {
		out.SampleCount = 1
	}
	if out.SampleCount != 1 && out.SampleCount != 4 {
		return RenderTargetDesc{}, fmt.Errorf("scene: render target %q sampleCount must be 1 or 4, got %d", out.Name, out.SampleCount)
	}
	if out.MipLevelCount == 0 {
		out.MipLevelCount = 1
	}
	if out.MipLevelCount < 1 {
		return RenderTargetDesc{}, fmt.Errorf("scene: render target %q mipLevelCount must be >= 1, got %d", out.Name, out.MipLevelCount)
	}
	if out.SampleCount > 1 {
		if out.Dimension != RenderTargetDimension2D {
			return RenderTargetDesc{}, fmt.Errorf("scene: MSAA render target %q requires 2d dimension", out.Name)
		}
		if out.MipLevelCount > 1 {
			return RenderTargetDesc{}, fmt.Errorf("scene: MSAA render target %q cannot have mipLevelCount > 1", out.Name)
		}
	}
	if out.Width > 0 && out.Height > 0 {
		depthArg := 1
		if out.Dimension == RenderTargetDimension3D {
			depthArg = out.DepthOrArrayLayers
		}
		maxMips := MaxRenderTargetMipLevels(out.Width, out.Height, depthArg)
		if out.MipLevelCount > maxMips {
			return RenderTargetDesc{}, fmt.Errorf("scene: render target %q mipLevelCount %d exceeds max %d for %dx%dx%d",
				out.Name, out.MipLevelCount, maxMips, out.Width, out.Height, depthArg)
		}
	}
	usages, err := normalizeRenderTargetUsage(out)
	if err != nil {
		return RenderTargetDesc{}, err
	}
	out.Usage = usages
	if err := validateClearValues(out); err != nil {
		return RenderTargetDesc{}, err
	}
	return out, nil
}

func normalizeRenderTargetUsage(rt RenderTargetDesc) ([]RenderTargetUsage, error) {
	seen := make(map[RenderTargetUsage]bool, len(rt.Usage)+2)
	if len(rt.Usage) == 0 {
		switch rt.Kind {
		case RenderTargetKindStorage, RenderTargetKindVolume3D:
			seen[RenderTargetUsageStorageBinding] = true
			seen[RenderTargetUsageTextureBinding] = true
		default:
			seen[RenderTargetUsageRenderAttachment] = true
			seen[RenderTargetUsageTextureBinding] = true
		}
	} else {
		for _, u := range rt.Usage {
			if !isValidRenderTargetUsage(u) {
				return nil, fmt.Errorf("scene: render target %q has unknown usage %q", rt.Name, u)
			}
			seen[u] = true
		}
	}
	if seen[RenderTargetUsageStorageBinding] {
		if rt.SampleCount > 1 {
			return nil, fmt.Errorf("scene: MSAA render target %q cannot use storage-binding", rt.Name)
		}
		if !renderTargetSupportsStorage(rt.Format) {
			return nil, fmt.Errorf("scene: render target %q format %q does not support storage-binding", rt.Name, rt.Format)
		}
	}
	if seen[RenderTargetUsageRenderAttachment] && rt.Dimension == RenderTargetDimension3D {
		return nil, fmt.Errorf("scene: 3d render target %q cannot use render-attachment", rt.Name)
	}
	allUsages := []RenderTargetUsage{
		RenderTargetUsageCopyDst,
		RenderTargetUsageCopySrc,
		RenderTargetUsageRenderAttachment,
		RenderTargetUsageStorageBinding,
		RenderTargetUsageTextureBinding,
	}
	out := make([]RenderTargetUsage, 0, len(seen))
	for _, u := range allUsages {
		if seen[u] {
			out = append(out, u)
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i] < out[j] })
	return out, nil
}

func validateClearValues(rt RenderTargetDesc) error {
	if rt.ClearColor != nil {
		for i, v := range rt.ClearColor {
			if math.IsNaN(v) || math.IsInf(v, 0) {
				return fmt.Errorf("scene: render target %q clearColor[%d] is not finite", rt.Name, i)
			}
		}
	}
	if rt.ClearDepth != nil {
		d := *rt.ClearDepth
		if math.IsNaN(d) || math.IsInf(d, 0) || d < 0 || d > 1 {
			return fmt.Errorf("scene: render target %q clearDepth %v must be in [0, 1]", rt.Name, d)
		}
	}
	return nil
}

// Validate checks a RenderTargetDesc for deterministic validity without mutating it.
func (rt RenderTargetDesc) Validate() error {
	_, err := rt.Normalized()
	return err
}

// ResolveDimensions computes concrete (width, height, depthOrLayers) against a viewport.
func (rt RenderTargetDesc) ResolveDimensions(viewportW, viewportH int) (w, h, d int) {
	if viewportW < 1 {
		viewportW = 1
	}
	if viewportH < 1 {
		viewportH = 1
	}
	w = rt.Width
	h = rt.Height
	if rt.Scale > 0 {
		scaledW := float64(float64(viewportW) * rt.Scale)
		scaledH := float64(float64(viewportH) * rt.Scale)
		w = int(math.Round(scaledW))
		h = int(math.Round(scaledH))
	}
	if w < 1 {
		w = 1
	}
	if h < 1 {
		h = 1
	}
	d = rt.DepthOrArrayLayers
	if d < 1 {
		d = 1
	}
	return w, h, d
}

// AliasKey returns a canonical compatibility key for transient AliasedSlot pooling.
// Resources with identical AliasKey and non-overlapping pass lifetimes may share GPU memory.
func (rt RenderTargetDesc) AliasKey(viewportW, viewportH int) string {
	norm, err := rt.Normalized()
	if err != nil {
		return ""
	}
	w, h, d := norm.ResolveDimensions(viewportW, viewportH)
	usages := make([]string, len(norm.Usage))
	for i, u := range norm.Usage {
		usages[i] = string(u)
	}
	return fmt.Sprintf("%s|%dx%dx%d|%s|s%d|m%d|%s",
		norm.Dimension, w, h, d, norm.Format, norm.SampleCount, norm.MipLevelCount, strings.Join(usages, ","))
}

// EstimateTargetBytes estimates the GPU texture byte footprint for the target at viewportW x viewportH.
func EstimateTargetBytes(rt RenderTargetDesc, viewportW, viewportH int) int64 {
	norm, err := rt.Normalized()
	if err != nil {
		return 0
	}
	w, h, d := norm.ResolveDimensions(viewportW, viewportH)
	depthArg := 1
	if norm.Dimension == RenderTargetDimension3D {
		depthArg = d
	}
	if norm.MipLevelCount > MaxRenderTargetMipLevels(w, h, depthArg) {
		return 0
	}
	bpp := renderTargetBytesPerPixel(norm.Format)
	var total int64
	mw, mh, md := w, h, d
	for mip := 0; mip < norm.MipLevelCount; mip++ {
		layers := int64(md)
		total += int64(mw) * int64(mh) * layers * bpp * int64(norm.SampleCount)
		if mw > 1 {
			mw >>= 1
		}
		if mh > 1 {
			mh >>= 1
		}
		if norm.Dimension == RenderTargetDimension3D && md > 1 {
			md >>= 1
		}
	}
	return total
}
