package scene

import (
	"encoding/base64"
	"encoding/binary"
	"fmt"
	"math"
	"strings"
)

// Ribbon limits. A ribbon is a camera-facing strip through a short list of
// points, such as the trail behind a moving object.
const (
	// RibbonMinCapacity is the fewest points a strip needs.
	RibbonMinCapacity = 2
	// RibbonMaxCapacity bounds the GPU buffer a ribbon may ask for.
	RibbonMaxCapacity = 256
	// RibbonDefaultCapacity applies when a Ribbon declares no capacity.
	RibbonDefaultCapacity = 8
)

// RibbonWidthMode says what Ribbon width values measure.
type RibbonWidthMode string

const (
	// RibbonWidthWorld measures width in world units. The strip shrinks with
	// distance like any other geometry.
	RibbonWidthWorld RibbonWidthMode = "world"
	// RibbonWidthScreen measures width in CSS pixels at any distance. Use it
	// when a trail must stay readable behind a small, far object.
	RibbonWidthScreen RibbonWidthMode = "screen"
)

// Ribbon is a tapered, fading trail drawn as a camera-facing strip. Points
// are world-space and ordered head first (newest first). Width runs linearly
// from HeadWidth at the first point to TailWidth at the last. Alpha runs
// linearly from HeadAlpha to TailAlpha the same way.
//
// The points change every frame through one CommandSetRibbonPoints command
// (RibbonTrail.Command or SetRibbonPointsCommand). The ribbon keeps one GPU
// buffer sized for Capacity points and rewrites it in place. Ribbon draws in
// the WebGL and WebGPU backends. The canvas fallback does not draw it.
//
// A Ribbon ignores the transform of its parent: its points already are in world
// space.
type Ribbon struct {
	// ID names the ribbon for updates. An empty ID gets "scene-ribbon-1",
	// "scene-ribbon-2" and so on in scene order.
	ID string
	// Capacity is the most points the ribbon can show, 2..256. Zero means 8.
	Capacity int
	// Points are the initial points, head first. Extra points beyond Capacity
	// are dropped from the tail.
	Points []Vector3
	// HeadWidth and TailWidth are the strip width at the first and last point.
	HeadWidth float64
	TailWidth float64
	// WidthMode is RibbonWidthWorld (the default) or RibbonWidthScreen.
	WidthMode RibbonWidthMode
	// HeadAlpha and TailAlpha are 0..1. A zero HeadAlpha means 1, so the zero
	// value is a visible head. A zero TailAlpha fades the tail to nothing.
	HeadAlpha float64
	TailAlpha float64
	// Color is a CSS color. Empty means white.
	Color string
	// Blend is "alpha" (the default) or "additive".
	Blend string
	// Overlay and OverlayOrder keep the ribbon visible through nearer
	// geometry. See OverlayMode. Overlay ribbons draw after ordinary ribbons.
	Overlay      OverlayMode
	OverlayOrder int
	// OverlayBias overrides the depth bias when Overlay is OverlayBias. Nil uses
	// the engine default ({Slope: -2, Units: -2000}). Omitted when nil or when
	// Overlay is not OverlayBias.
	OverlayBias *OverlayDepthBias
}

func (Ribbon) sceneNode() {}

// RibbonIR is the wire record for one Ribbon. Points is the base64 of
// little-endian float32 x,y,z triples, head first; Count of them are valid.
type RibbonIR struct {
	ID        string  `json:"id"`
	Capacity  int     `json:"capacity"`
	Count     int     `json:"count,omitempty"`
	Points    string  `json:"points,omitempty"`
	HeadWidth float64 `json:"headWidth,omitempty"`
	TailWidth float64 `json:"tailWidth,omitempty"`
	WidthMode string  `json:"widthMode,omitempty"`
	HeadAlpha float64 `json:"headAlpha"`
	TailAlpha float64 `json:"tailAlpha"`
	Color     string  `json:"color,omitempty"`
	Blend     string  `json:"blend,omitempty"`

	Overlay      string            `json:"overlay,omitempty"`
	OverlayOrder int               `json:"overlayOrder,omitempty"`
	OverlayBias  *OverlayDepthBias `json:"overlayBias,omitempty"`
}

// EncodeRibbonPoints packs points as little-endian float32 x,y,z triples and
// returns the base64 text. That is 12 bytes per point before base64.
func EncodeRibbonPoints(points []Vector3) string {
	buf := make([]byte, 12*len(points))
	for i, p := range points {
		binary.LittleEndian.PutUint32(buf[i*12:], math.Float32bits(float32(p.X)))
		binary.LittleEndian.PutUint32(buf[i*12+4:], math.Float32bits(float32(p.Y)))
		binary.LittleEndian.PutUint32(buf[i*12+8:], math.Float32bits(float32(p.Z)))
	}
	return base64.StdEncoding.EncodeToString(buf)
}

// DecodeRibbonPoints reverses EncodeRibbonPoints.
func DecodeRibbonPoints(data string) ([]Vector3, error) {
	buf, err := base64.StdEncoding.DecodeString(data)
	if err != nil {
		return nil, fmt.Errorf("scene ribbon points: %w", err)
	}
	if len(buf)%12 != 0 {
		return nil, fmt.Errorf("scene ribbon points: %d bytes is not a whole number of x,y,z float32 triples", len(buf))
	}
	out := make([]Vector3, len(buf)/12)
	for i := range out {
		out[i] = Vector3{
			X: float64(math.Float32frombits(binary.LittleEndian.Uint32(buf[i*12:]))),
			Y: float64(math.Float32frombits(binary.LittleEndian.Uint32(buf[i*12+4:]))),
			Z: float64(math.Float32frombits(binary.LittleEndian.Uint32(buf[i*12+8:]))),
		}
	}
	return out, nil
}

// SetRibbonPointsCommand replaces the points of the ribbon with the given ID.
// Points are head first. The client rewrites the ribbon's existing buffer; it
// creates no object. Points beyond the ribbon's capacity are ignored by the
// client.
func SetRibbonPointsCommand(id string, points []Vector3) Command {
	return Command{
		Kind:     CommandSetRibbonPoints,
		ObjectID: id,
		Data: map[string]any{
			"count":  len(points),
			"points": EncodeRibbonPoints(points),
		},
	}
}

// DecodeRibbonPointsCommand reads back a CommandSetRibbonPoints command, from
// either a freshly built Command or one decoded from JSON.
func DecodeRibbonPointsCommand(command Command) (string, []Vector3, error) {
	if command.Kind != CommandSetRibbonPoints {
		return "", nil, fmt.Errorf("scene ribbon points: command kind %d is not CommandSetRibbonPoints", command.Kind)
	}
	data, ok := command.Data.(map[string]any)
	if !ok {
		return "", nil, fmt.Errorf("scene ribbon points: command data is %T, want an object", command.Data)
	}
	text, ok := data["points"].(string)
	if !ok {
		return "", nil, fmt.Errorf("scene ribbon points: command has no points string")
	}
	points, err := DecodeRibbonPoints(text)
	if err != nil {
		return "", nil, err
	}
	if count, ok := ribbonCount(data["count"]); ok && count != len(points) {
		return "", nil, fmt.Errorf("scene ribbon points: count %d does not match %d decoded points", count, len(points))
	}
	return command.ObjectID, points, nil
}

func ribbonCount(value any) (int, bool) {
	switch v := value.(type) {
	case int:
		return v, true
	case float64:
		return int(v), true
	}
	return 0, false
}

// RibbonTrail keeps the last Capacity positions of a moving point in a ring
// buffer and builds the per-frame command. NewRibbonTrail allocates the ring
// once; Push and Points do not allocate.
type RibbonTrail struct {
	id    string
	ring  []Vector3
	next  int // slot the next Push writes
	count int
}

// NewRibbonTrail returns a trail for the ribbon with the given ID. Capacity is
// clamped to 2..256.
func NewRibbonTrail(id string, capacity int) *RibbonTrail {
	return &RibbonTrail{id: id, ring: make([]Vector3, clampRibbonCapacity(capacity))}
}

// Capacity reports how many points the trail keeps.
func (t *RibbonTrail) Capacity() int { return len(t.ring) }

// Len reports how many points the trail holds now.
func (t *RibbonTrail) Len() int { return t.count }

// Push records the newest position, dropping the oldest when the ring is full.
func (t *RibbonTrail) Push(p Vector3) {
	t.ring[t.next] = p
	t.next = (t.next + 1) % len(t.ring)
	if t.count < len(t.ring) {
		t.count++
	}
}

// Reset empties the trail, for a restart that must not draw a line back to the
// old position.
func (t *RibbonTrail) Reset() { t.next, t.count = 0, 0 }

// Points appends the held points to dst, newest first, and returns the result.
func (t *RibbonTrail) Points(dst []Vector3) []Vector3 {
	for i := 0; i < t.count; i++ {
		dst = append(dst, t.ring[(t.next-1-i+2*len(t.ring))%len(t.ring)])
	}
	return dst
}

// Command returns the CommandSetRibbonPoints command for the trail's points.
func (t *RibbonTrail) Command() Command {
	return SetRibbonPointsCommand(t.id, t.Points(make([]Vector3, 0, t.count)))
}

func clampRibbonCapacity(capacity int) int {
	if capacity <= 0 {
		return RibbonDefaultCapacity
	}
	return min(max(capacity, RibbonMinCapacity), RibbonMaxCapacity)
}

func finiteVector3(v Vector3) bool {
	return !math.IsNaN(v.X) && !math.IsInf(v.X, 0) && !math.IsNaN(v.Y) && !math.IsInf(v.Y, 0) && !math.IsNaN(v.Z) && !math.IsInf(v.Z, 0)
}

// ribbonIR lowers a Ribbon to its wire record. It reports false for a ribbon
// with no ID; the graph lowerer generates one before it gets here.
func ribbonIR(r Ribbon) (RibbonIR, bool) {
	id := strings.TrimSpace(r.ID)
	if id == "" {
		return RibbonIR{}, false
	}
	capacity := r.Capacity
	if capacity <= 0 {
		capacity = max(len(r.Points), RibbonDefaultCapacity)
	}
	capacity = clampRibbonCapacity(capacity)
	points := make([]Vector3, 0, min(len(r.Points), capacity))
	for _, p := range r.Points {
		if len(points) == capacity {
			break
		}
		if finiteVector3(p) {
			points = append(points, p)
		}
	}
	headAlpha := r.HeadAlpha
	if headAlpha <= 0 {
		headAlpha = 1
	}
	record := RibbonIR{
		ID:        id,
		Capacity:  capacity,
		Count:     len(points),
		HeadWidth: finiteOrZero(r.HeadWidth),
		TailWidth: finiteOrZero(r.TailWidth),
		HeadAlpha: min(headAlpha, 1),
		TailAlpha: min(finiteOrZero(r.TailAlpha), 1),
		Color:     strings.TrimSpace(r.Color),
	}
	if len(points) > 0 {
		record.Points = EncodeRibbonPoints(points)
	}
	if r.WidthMode == RibbonWidthScreen {
		record.WidthMode = string(RibbonWidthScreen)
	}
	if strings.EqualFold(strings.TrimSpace(r.Blend), "additive") {
		record.Blend = "additive"
	}
	record.Overlay = normalizeOverlay(r.Overlay)
	record.OverlayOrder = overlayOrderFor(record.Overlay, r.OverlayOrder)
	record.OverlayBias = normalizeOverlayBias(record.Overlay, r.OverlayBias)
	return record, true
}

// finiteOrZero maps NaN, infinities and negative numbers to zero.
func finiteOrZero(v float64) float64 {
	if math.IsNaN(v) || math.IsInf(v, 0) || v < 0 {
		return 0
	}
	return v
}

func (l *graphLowerer) lowerRibbon(r Ribbon) {
	if strings.TrimSpace(r.ID) == "" {
		l.nextRibbonID++
		r.ID = "scene-ribbon-" + intString(l.nextRibbonID)
	}
	if record, ok := ribbonIR(r); ok {
		l.ribbons = append(l.ribbons, record)
	}
}

// legacyProps returns the props-map form the browser runtime reads.
func (item RibbonIR) legacyProps() map[string]any {
	if strings.TrimSpace(item.ID) == "" {
		return nil
	}
	record := map[string]any{
		"id":        item.ID,
		"capacity":  item.Capacity,
		"headAlpha": item.HeadAlpha,
		"tailAlpha": item.TailAlpha,
	}
	if item.Count > 0 {
		record["count"] = item.Count
		record["points"] = item.Points
	}
	setNumeric(record, "headWidth", item.HeadWidth)
	setNumeric(record, "tailWidth", item.TailWidth)
	setString(record, "widthMode", item.WidthMode)
	setString(record, "color", item.Color)
	setString(record, "blend", item.Blend)
	setString(record, "overlay", item.Overlay)
	setInt(record, "overlayOrder", item.OverlayOrder)
	if bias := overlayBiasMap(item.OverlayBias); bias != nil {
		record["overlayBias"] = bias
	}
	return record
}

func legacyRibbons(items []RibbonIR) []map[string]any {
	if len(items) == 0 {
		return nil
	}
	out := make([]map[string]any, 0, len(items))
	for _, item := range items {
		if record := item.legacyProps(); record != nil {
			out = append(out, record)
		}
	}
	return out
}

// ribbonPatch turns a change that touches only a ribbon's points into one
// CommandSetRibbonPoints command. Any other change returns false, and the
// record is replaced instead.
func ribbonPatch(previous, next *RibbonIR) (Command, bool) {
	probe := *previous
	probe.Points, probe.Count = next.Points, next.Count
	if probe != *next {
		return Command{}, false
	}
	points, err := DecodeRibbonPoints(next.Points)
	if err != nil {
		return Command{}, false
	}
	return SetRibbonPointsCommand(next.ID, points), true
}
