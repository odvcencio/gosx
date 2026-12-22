package scene

import (
	"errors"
	"fmt"
	"html"
	"math"
	"strings"
	"unicode/utf8"
)

const (
	// HTMLSurfaceRenderAuto selects SVG foreignObject rasterization via a
	// Canvas2D staging bridge, or GPU-native text quads when TextQuad is set.
	HTMLSurfaceRenderAuto = "auto"
	// HTMLSurfaceRenderSVGForeignObject rasterizes HTML through an SVG
	// <foreignObject> -> Image -> Canvas2D -> WebGPU copyExternalImageToTexture
	// pipeline so raw SVG/DOM nodes are never passed to WebGPU directly.
	HTMLSurfaceRenderSVGForeignObject = "svg-foreignobject"
	// HTMLSurfaceRenderGPUTextQuad renders crisp UI/text panels through a
	// Canvas2D-backed TextAtlas and GPU quad geometry.
	HTMLSurfaceRenderGPUTextQuad = "gpu-text-quad"
	// HTMLSurfaceUploadCanvas2D identifies the WebGPU-safe Canvas2D staging
	// source passed to GPUQueue.copyExternalImageToTexture.
	HTMLSurfaceUploadCanvas2D = "canvas-2d"
)

// HTMLTextQuad describes a GPU-native text/UI quad backed by a TextAtlas so
// crisp in-world UI panels can render without SVG <foreignObject> overhead.
// The fields mean what they mean on TextAtlas: Font is a CSS font family,
// Padding the share of the cell kept clear on each side (0..0.45), and
// CellWidth and CellHeight the texture size in pixels, used when the surface
// has no TextureWidth and TextureHeight.
type HTMLTextQuad struct {
	AtlasID      string
	Text         string
	Font         string
	Weight       string
	Color        string
	Background   string
	OutlineColor string
	OutlineWidth float64
	Padding      float64
	CellWidth    int
	CellHeight   int
}

// Validate checks that the text quad has valid UTF-8 text and finite style values.
func (q HTMLTextQuad) Validate() error {
	if !utf8.ValidString(q.Text) || utf8.RuneCountInString(q.Text) > 4096 {
		return errors.New("scene: HTMLTextQuad requires valid UTF-8 text of at most 4096 runes")
	}
	for _, value := range []float64{q.OutlineWidth, q.Padding} {
		if math.IsNaN(value) || math.IsInf(value, 0) {
			return errors.New("scene: HTMLTextQuad numeric values must be finite")
		}
	}
	if q.CellWidth < 0 || q.CellWidth > textAtlasMaxSide || q.CellHeight < 0 || q.CellHeight > textAtlasMaxSide {
		return errors.New("scene: HTMLTextQuad cell dimensions are outside bounds")
	}
	return nil
}

// TextAtlas returns the GPU TextAtlas backing this UI/text quad.
func (q HTMLTextQuad) TextAtlas(fallbackID string) TextAtlas {
	id := sanitizeTextAtlasID(q.AtlasID)
	if id == "" {
		id = sanitizeTextAtlasID(fallbackID)
	}
	if id == "" {
		id = "html-text-quad"
	}
	return TextAtlas{
		ID:           id,
		Labels:       []string{q.Text},
		CellWidth:    q.CellWidth,
		CellHeight:   q.CellHeight,
		Columns:      1,
		Font:         q.Font,
		Weight:       q.Weight,
		Color:        q.Color,
		Background:   q.Background,
		OutlineColor: q.OutlineColor,
		OutlineWidth: q.OutlineWidth,
		Padding:      q.Padding,
	}
}

// Markup synthesizes accessible mirror HTML for DOM/screen-reader parity.
func (q HTMLTextQuad) Markup() string {
	text := strings.TrimSpace(q.Text)
	if text == "" {
		return ""
	}
	color := strings.TrimSpace(q.Color)
	if color == "" {
		color = "#ffffff"
	}
	bg := strings.TrimSpace(q.Background)
	padding := "8px"
	if q.Padding > 0 {
		padding = fmt.Sprintf("%g%%", math.Min(q.Padding, 0.45)*100)
	}
	style := "margin:0;padding:" + padding + ";color:" + color
	if bg != "" {
		style += ";background:" + bg
	}
	for _, font := range [][2]string{{"font-family", q.Font}, {"font-weight", q.Weight}} {
		if value := strings.TrimSpace(font[1]); value != "" {
			style += ";" + font[0] + ":" + value
		}
	}
	if q.OutlineWidth > 0 && strings.TrimSpace(q.OutlineColor) != "" {
		style += fmt.Sprintf(";paint-order:stroke fill;-webkit-text-stroke:%gpx %s", 2*q.OutlineWidth, strings.TrimSpace(q.OutlineColor))
	}
	return `<div role="region" aria-label="` + html.EscapeString(text) + `" style="` + html.EscapeString(style) + `">` + html.EscapeString(text) + `</div>`
}

func sanitizeTextAtlasID(raw string) string {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return ""
	}
	var b strings.Builder
	b.Grow(len(raw))
	for _, r := range raw {
		if r == '-' || r == '_' || (r >= '0' && r <= '9') || (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') {
			b.WriteRune(r)
		} else {
			b.WriteByte('-')
		}
	}
	return strings.Trim(b.String(), "-")
}

// HTMLSurfaceQuad describes the world-space geometry and UV mapping of an
// HTMLSurface mounted in 3D space.
type HTMLSurfaceQuad struct {
	ID            string        `json:"id"`
	Target        string        `json:"target,omitempty"`
	Corners       [4]Vector3    `json:"corners"`
	UVs           [4][2]float64 `json:"uvs"`
	Normal        Vector3       `json:"normal"`
	Right         Vector3       `json:"right"`
	Down          Vector3       `json:"down"`
	WorldWidth    float64       `json:"worldWidth"`
	WorldHeight   float64       `json:"worldHeight"`
	TextureWidth  int           `json:"textureWidth"`
	TextureHeight int           `json:"textureHeight"`
	DoubleSided   bool          `json:"doubleSided,omitempty"`
	Interactive   bool          `json:"interactive,omitempty"`
	WheelScroll   bool          `json:"wheelScroll,omitempty"`
	PointerEvents string        `json:"pointerEvents,omitempty"`
	RenderMode    string        `json:"renderMode,omitempty"`
}

// HTMLSurfaceRaycastHit records a ray intersection with an HTMLSurface quad,
// including normalized UV coordinates and mapped DOM pixel coordinates.
type HTMLSurfaceRaycastHit struct {
	ID          string  `json:"id"`
	Target      string  `json:"target,omitempty"`
	Distance    float64 `json:"distance"`
	Point       Vector3 `json:"point"`
	Normal      Vector3 `json:"normal"`
	U           float64 `json:"u"`
	V           float64 `json:"v"`
	DOMX        float64 `json:"domX"`
	DOMY        float64 `json:"domY"`
	PixelWidth  int     `json:"pixelWidth"`
	PixelHeight int     `json:"pixelHeight"`
	FrontFace   bool    `json:"frontFace"`
}

// HTMLSurfacePointerEvent is the routed DOM interaction payload emitted when
// a raycast hits an interactive HTMLSurface quad.
type HTMLSurfacePointerEvent struct {
	SurfaceID   string  `json:"surfaceId"`
	Target      string  `json:"target,omitempty"`
	Type        string  `json:"type"`
	U           float64 `json:"u"`
	V           float64 `json:"v"`
	DOMX        float64 `json:"domX"`
	DOMY        float64 `json:"domY"`
	DeltaX      float64 `json:"deltaX,omitempty"`
	DeltaY      float64 `json:"deltaY,omitempty"`
	Distance    float64 `json:"distance"`
	FrontFace   bool    `json:"frontFace"`
	Interactive bool    `json:"interactive"`
	WheelRouted bool    `json:"wheelRouted,omitempty"`
}

// HTMLSurfaceUploadPlan describes how an HTMLSurface safely uploads pixels to
// WebGPU via GPUQueue.copyExternalImageToTexture.
type HTMLSurfaceUploadPlan struct {
	RenderMode            string `json:"renderMode"`
	UploadSource          string `json:"uploadSource"`
	UsesForeignObject     bool   `json:"usesForeignObject"`
	RequiresCanvasBridge  bool   `json:"requiresCanvasBridge"`
	PremultipliedAlpha    bool   `json:"premultipliedAlpha"`
	TextureWidth          int    `json:"textureWidth"`
	TextureHeight         int    `json:"textureHeight"`
	MaxTexturePixels      int    `json:"maxTexturePixels"`
	OverBudget            bool   `json:"overBudget"`
	SafeCopyExternalImage bool   `json:"safeCopyExternalImage"`
	Reason                string `json:"reason,omitempty"`
}

func lowerHTMLSurface(surface HTMLSurface) HTML {
	textureWidth, textureHeight := htmlSurfaceTextureSize(surface)
	surfaceWidth, surfaceHeight := htmlSurfaceWorldSize(surface, textureWidth, textureHeight)
	markup := surface.Markup
	if strings.TrimSpace(markup) == "" && surface.TextQuad != nil {
		markup = surface.TextQuad.Markup()
	}
	pointerEvents := strings.TrimSpace(surface.PointerEvents)
	if pointerEvents == "" && surface.Interactive {
		pointerEvents = "auto"
	}
	panel := htmlPanel{
		interactive: surface.Interactive,
		wheelScroll: surface.WheelScroll,
		singleSided: !surface.DoubleSided,
	}
	if ResolveHTMLSurfaceRenderMode(surface) == HTMLSurfaceRenderGPUTextQuad && surface.TextQuad != nil {
		atlas := surface.TextQuad.TextAtlas(surface.ID)
		atlas.CellWidth, atlas.CellHeight = textureWidth, textureHeight
		if atlas.Validate() == nil {
			wire := atlas.normalized().wire()
			wire.Texture = atlas.Texture()
			panel.renderMode, panel.textQuad = HTMLSurfaceRenderGPUTextQuad, &wire
		}
	}
	return HTML{
		panel:            panel,
		ID:               surface.ID,
		Target:           surface.Target,
		Mode:             HTMLTexture,
		Markup:           markup,
		ClassName:        surface.ClassName,
		Fallback:         htmlSurfaceFallbackValue(surface),
		FallbackReason:   htmlSurfaceFallbackReason(surface),
		TextureKey:       strings.TrimSpace(surface.TextureKey),
		TextureWidth:     textureWidth,
		TextureHeight:    textureHeight,
		MaxTexturePixels: surface.MaxTexturePixels,
		SurfaceWidth:     surfaceWidth,
		SurfaceHeight:    surfaceHeight,
		Position:         surface.Position,
		Rotation:         surface.Rotation,
		Spin:             surface.Spin,
		Priority:         surface.Priority,
		Width:            surfaceWidth,
		Height:           surfaceHeight,
		Scale:            surface.Scale,
		Opacity:          surface.Opacity,
		AnchorX:          surface.AnchorX,
		AnchorY:          surface.AnchorY,
		Occlude:          surface.Occlude,
		PointerEvents:    pointerEvents,
		Transition:       surface.Transition,
		Live:             surface.Live,
	}
}

// htmlSurfaceAnchor reads an anchor as the browser does: unset is the centre.
func htmlSurfaceAnchor(value float64) float64 {
	if value == 0 {
		return 0.5
	}
	return math.Min(math.Max(value, 0), 1)
}

// ResolveHTMLSurfaceRenderMode returns the canonical upload/rendering mode for
// surface ("svg-foreignobject" or "gpu-text-quad").
func ResolveHTMLSurfaceRenderMode(surface HTMLSurface) string {
	switch strings.ToLower(strings.TrimSpace(surface.RenderMode)) {
	case HTMLSurfaceRenderGPUTextQuad:
		return HTMLSurfaceRenderGPUTextQuad
	case HTMLSurfaceRenderSVGForeignObject:
		return HTMLSurfaceRenderSVGForeignObject
	default:
		if surface.TextQuad != nil && strings.TrimSpace(surface.Markup) == "" {
			return HTMLSurfaceRenderGPUTextQuad
		}
		return HTMLSurfaceRenderSVGForeignObject
	}
}

// PlanHTMLSurfaceUpload builds a WebGPU copyExternalImageToTexture upload plan
// that guarantees SVG <foreignObject> rasters always stage through a Canvas2D
// buffer and never pass raw SVG/DOM nodes directly to WebGPU.
func PlanHTMLSurfaceUpload(surface HTMLSurface) HTMLSurfaceUploadPlan {
	tw, th := htmlSurfaceTextureSize(surface)
	maxPixels := surface.MaxTexturePixels
	if maxPixels <= 0 {
		maxPixels = HTMLTextureMaxPixels1024
	}
	overBudget := int64(tw)*int64(th) > int64(maxPixels)
	mode := ResolveHTMLSurfaceRenderMode(surface)
	usesForeignObject := mode == HTMLSurfaceRenderSVGForeignObject
	reason := ""
	if overBudget {
		reason = "html-texture-memory-cap"
	} else if usesForeignObject {
		reason = "svg-foreignobject-staged-via-canvas2d"
	} else {
		reason = "gpu-text-quad-atlas-canvas2d"
	}
	return HTMLSurfaceUploadPlan{
		RenderMode:            mode,
		UploadSource:          HTMLSurfaceUploadCanvas2D,
		UsesForeignObject:     usesForeignObject,
		RequiresCanvasBridge:  true,
		PremultipliedAlpha:    false,
		TextureWidth:          tw,
		TextureHeight:         th,
		MaxTexturePixels:      maxPixels,
		OverBudget:            overBudget,
		SafeCopyExternalImage: !overBudget && tw > 0 && th > 0,
		Reason:                reason,
	}
}

// BuildHTMLSurfaceTextQuad builds the GPU-native TextAtlas and BufferGeometry
// quad for a surface configured with TextQuad (or plain fallback text).
func BuildHTMLSurfaceTextQuad(surface HTMLSurface) (TextAtlas, BufferGeometry, error) {
	if surface.TextQuad == nil {
		return TextAtlas{}, BufferGeometry{}, errors.New("scene: HTMLSurface.TextQuad is nil")
	}
	if err := surface.TextQuad.Validate(); err != nil {
		return TextAtlas{}, BufferGeometry{}, err
	}
	tw, th := htmlSurfaceTextureSize(surface)
	sw, sh := htmlSurfaceWorldSize(surface, tw, th)
	atlas := surface.TextQuad.TextAtlas(surface.ID)
	if err := atlas.Validate(); err != nil {
		return TextAtlas{}, BufferGeometry{}, err
	}
	return atlas, atlas.Quad(0, sw, sh), nil
}

// BuildHTMLSurfaceQuad constructs the world-space quad corners and UVs for
// surface, matching client/js/bootstrap-src/12-scene-geometry.ts's
// scenePlaneSurfaceCorners / scenePlaneSurfaceUVs convention.
func BuildHTMLSurfaceQuad(surface HTMLSurface) HTMLSurfaceQuad {
	tw, th := htmlSurfaceTextureSize(surface)
	sw, sh := htmlSurfaceWorldSize(surface, tw, th)
	if surface.Scale > 0 {
		sw, sh = sw*surface.Scale, sh*surface.Scale
	}
	halfW := sw * 0.5
	halfD := sh * 0.5
	// The quad moves so that its anchor point lands on Position.
	shift := Vector3{X: (0.5 - htmlSurfaceAnchor(surface.AnchorX)) * sw, Z: -(0.5 - htmlSurfaceAnchor(surface.AnchorY)) * sh}
	local := [4]Vector3{
		{X: shift.X - halfW, Z: shift.Z - halfD},
		{X: shift.X + halfW, Z: shift.Z - halfD},
		{X: shift.X + halfW, Z: shift.Z + halfD},
		{X: shift.X - halfW, Z: shift.Z + halfD},
	}
	q := quaternionFromEuler(surface.Rotation)
	var corners [4]Vector3
	for i := range local {
		corners[i] = addVectors(surface.Position, q.rotate(local[i]))
	}
	right := normalizeVector(subVectors(corners[1], corners[0]))
	down := normalizeVector(subVectors(corners[0], corners[3]))
	// Face normal matches the triangle winding (corners[0], corners[1], corners[2]):
	// with Rotation.X = -math.Pi/2 (upright wall panel), normal points +Z.
	normal := normalizeVector(crossVector(subVectors(corners[1], corners[0]), subVectors(corners[2], corners[0])))
	pointerEvents := strings.TrimSpace(surface.PointerEvents)
	if pointerEvents == "" && surface.Interactive {
		pointerEvents = "auto"
	}
	return HTMLSurfaceQuad{
		ID:            strings.TrimSpace(surface.ID),
		Target:        strings.TrimSpace(surface.Target),
		Corners:       corners,
		UVs:           [4][2]float64{{0, 1}, {1, 1}, {1, 0}, {0, 0}},
		Normal:        normal,
		Right:         right,
		Down:          down,
		WorldWidth:    sw,
		WorldHeight:   sh,
		TextureWidth:  tw,
		TextureHeight: th,
		DoubleSided:   surface.DoubleSided,
		Interactive:   surface.Interactive || strings.EqualFold(pointerEvents, "auto"),
		WheelScroll:   surface.WheelScroll,
		PointerEvents: pointerEvents,
		RenderMode:    ResolveHTMLSurfaceRenderMode(surface),
	}
}

// UVToDOMCoordinates maps normalized UV coordinates in [0, 1] to DOM pixel
// coordinates in [0, textureWidth] x [0, textureHeight].
func UVToDOMCoordinates(u, v float64, textureWidth, textureHeight int) (float64, float64) {
	if math.IsNaN(u) || math.IsInf(u, 0) {
		u = 0
	}
	if math.IsNaN(v) || math.IsInf(v, 0) {
		v = 0
	}
	if u < 0 {
		u = 0
	} else if u > 1 {
		u = 1
	}
	if v < 0 {
		v = 0
	} else if v > 1 {
		v = 1
	}
	if textureWidth < 1 {
		textureWidth = 1
	}
	if textureHeight < 1 {
		textureHeight = 1
	}
	return float64(u * float64(textureWidth)), float64(v * float64(textureHeight))
}

// RaycastHTMLSurface intersects a world-space ray with the mounted 3D quad of
// surface and computes interpolated (u, v) and DOM (x, y) pixel coordinates.
func RaycastHTMLSurface(surface HTMLSurface, ray Ray, options ...RaycastOption) (HTMLSurfaceRaycastHit, bool) {
	opts := RaycastOptions{}
	for _, option := range options {
		if option != nil {
			option(&opts)
		}
	}
	dir := normalizeVector(ray.Direction)
	if dir == (Vector3{}) {
		return HTMLSurfaceRaycastHit{}, false
	}
	quad := BuildHTMLSurfaceQuad(surface)
	if opts.PickableOnly && strings.EqualFold(quad.PointerEvents, "none") && !quad.Interactive {
		return HTMLSurfaceRaycastHit{}, false
	}
	tris := [2][3]int{{0, 1, 2}, {0, 2, 3}}
	bestDist := math.Inf(1)
	var bestHit HTMLSurfaceRaycastHit
	matched := false
	for _, tri := range tris {
		v0 := quad.Corners[tri[0]]
		v1 := quad.Corners[tri[1]]
		v2 := quad.Corners[tri[2]]
		dist, b1, b2, ok := intersectTriangleUV(ray.Origin, dir, v0, v1, v2)
		if !ok {
			continue
		}
		if opts.MaxDistance > 0 && dist > opts.MaxDistance {
			continue
		}
		front := dotVector(dir, quad.Normal) <= 0
		if !front && !quad.DoubleSided {
			continue
		}
		if dist >= bestDist {
			continue
		}
		b0 := 1 - b1 - b2
		u := float64(b0*quad.UVs[tri[0]][0]) + float64(b1*quad.UVs[tri[1]][0]) + float64(b2*quad.UVs[tri[2]][0])
		v := float64(b0*quad.UVs[tri[0]][1]) + float64(b1*quad.UVs[tri[1]][1]) + float64(b2*quad.UVs[tri[2]][1])
		domX, domY := UVToDOMCoordinates(u, v, quad.TextureWidth, quad.TextureHeight)
		hitPoint := addVectors(ray.Origin, scaleVector(dir, dist))
		bestDist = dist
		bestHit = HTMLSurfaceRaycastHit{
			ID:          quad.ID,
			Target:      quad.Target,
			Distance:    dist,
			Point:       hitPoint,
			Normal:      quad.Normal,
			U:           clampUnit(u),
			V:           clampUnit(v),
			DOMX:        domX,
			DOMY:        domY,
			PixelWidth:  quad.TextureWidth,
			PixelHeight: quad.TextureHeight,
			FrontFace:   front,
		}
		matched = true
	}
	return bestHit, matched
}

// RouteHTMLSurfacePointer raycasts onto surface and maps pointer, hover, click,
// and wheel interactions to DOM coordinates on the mounted quad.
func RouteHTMLSurfacePointer(surface HTMLSurface, ray Ray, eventType string, deltaX, deltaY float64) (HTMLSurfacePointerEvent, bool) {
	eventType = strings.ToLower(strings.TrimSpace(eventType))
	switch eventType {
	case "pointermove", "hover", "pointerdown", "pointerup", "click", "wheel", "leave":
	default:
		return HTMLSurfacePointerEvent{}, false
	}
	quad := BuildHTMLSurfaceQuad(surface)
	if !quad.Interactive || strings.EqualFold(quad.PointerEvents, "none") {
		return HTMLSurfacePointerEvent{}, false
	}
	if eventType == "wheel" && !quad.WheelScroll && !surface.Interactive {
		return HTMLSurfacePointerEvent{}, false
	}
	if eventType == "leave" {
		return HTMLSurfacePointerEvent{
			SurfaceID:   quad.ID,
			Target:      quad.Target,
			Type:        eventType,
			Interactive: true,
		}, true
	}
	hit, ok := RaycastHTMLSurface(surface, ray)
	if !ok {
		return HTMLSurfacePointerEvent{}, false
	}
	if math.IsNaN(deltaX) || math.IsInf(deltaX, 0) {
		deltaX = 0
	}
	if math.IsNaN(deltaY) || math.IsInf(deltaY, 0) {
		deltaY = 0
	}
	return HTMLSurfacePointerEvent{
		SurfaceID:   quad.ID,
		Target:      quad.Target,
		Type:        eventType,
		U:           hit.U,
		V:           hit.V,
		DOMX:        hit.DOMX,
		DOMY:        hit.DOMY,
		DeltaX:      deltaX,
		DeltaY:      deltaY,
		Distance:    hit.Distance,
		FrontFace:   hit.FrontFace,
		Interactive: true,
		WheelRouted: eventType == "wheel",
	}, true
}

func intersectTriangleUV(origin, dir, v0, v1, v2 Vector3) (distance, u, v float64, ok bool) {
	const epsilon = 1e-8
	edge1 := subVectors(v1, v0)
	edge2 := subVectors(v2, v0)
	h := crossVector(dir, edge2)
	a := dotVector(edge1, h)
	if a > -epsilon && a < epsilon {
		return 0, 0, 0, false
	}
	f := 1 / a
	s := subVectors(origin, v0)
	u = float64(f * dotVector(s, h))
	if u < -1e-6 || u > 1+1e-6 {
		return 0, 0, 0, false
	}
	q := crossVector(s, edge1)
	v = float64(f * dotVector(dir, q))
	if v < -1e-6 || u+v > 1+1e-6 {
		return 0, 0, 0, false
	}
	t := float64(f * dotVector(edge2, q))
	if t <= epsilon {
		return 0, 0, 0, false
	}
	return t, clampUnit(u), clampUnit(v), true
}

// String returns a compact deterministic summary for diagnostics.
func (p HTMLSurfaceUploadPlan) String() string {
	return fmt.Sprintf("mode=%s source=%s %dx%d safe=%t", p.RenderMode, p.UploadSource, p.TextureWidth, p.TextureHeight, p.SafeCopyExternalImage)
}
