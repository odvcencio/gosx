package scene

import (
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"math"
	"reflect"
	"strconv"
	"strings"
)

// PostEffectIR is the typed compatibility record for one post-processing
// effect, lowered from the typed PostFX surface into the legacy props bag
// the JS post-processor reads.
//
// Concrete types additionally implement json.Marshaler so SceneIR can
// serialize a []PostEffectIR field via the standard reflection-based
// encoder without going through an intermediate map[string]any.
// legacyProps is preserved for tests and introspection callers.
//
// Decoding needs a dispatcher, because encoding/json cannot build a value for
// an interface field. Every concrete type writes a "kind" discriminator, and
// DecodePostEffectIR dispatches on it. SceneIR.UnmarshalJSON calls that
// dispatcher, so a scene that carries a post effect survives a JSON round trip.
type PostEffectIR interface {
	legacyProps() map[string]any
}

// Post effect wire kinds. Each concrete PostEffectIR writes one of these
// strings as its "kind" field, and DecodePostEffectIR dispatches on it. The JS
// runtime reads the same strings (SCENE_POST_* in 10-runtime-scene-core.js), so
// treat them as a wire contract and do not rename one without the runtime.
const (
	PostEffectKindTonemap        = "toneMapping"
	PostEffectKindBloom          = "bloom"
	PostEffectKindVignette       = "vignette"
	PostEffectKindColorGrade     = "colorGrade"
	PostEffectKindSSAO           = "ssao"
	PostEffectKindContactShadows = "contactShadows"
	PostEffectKindDOF            = "dof"
	PostEffectKindFXAA           = "fxaa"
	PostEffectKindTAA            = "taa"
	PostEffectKindSMAA           = "smaa"
	PostEffectKindCustomPost     = "customPost"
	PostEffectKindGodRays        = "godRays"
	PostEffectKindGrain          = "grain"
	PostEffectKindDecals         = "decals"
	PostEffectKindMotionBlur     = "motionBlur"
	PostEffectKindGTAO           = "gtao"
	PostEffectKindSSR            = "ssr"
	PostEffectKindSharpen        = "sharpen"
	PostEffectKindWBOIT          = "wboit"
)

// ErrUnknownPostEffectKind reports a postEffects entry whose "kind" field no
// PostEffectIR type claims. Decoding fails rather than skipping the entry,
// because a dropped effect renders a visibly different scene and reports
// nothing. A missing "kind" fails the same way.
var ErrUnknownPostEffectKind = errors.New("scene: unknown post effect kind")

// postEffectIRDecoders maps one wire kind to a decoder for its IR type. Keep
// one entry per concrete PostEffectIR type; TestPostEffectIRRoundTripCoversEveryType
// fails when a type has no entry.
var postEffectIRDecoders = map[string]func([]byte) (PostEffectIR, error){
	PostEffectKindTonemap:        decodePostEffectIRAs[TonemapIR],
	PostEffectKindBloom:          decodePostEffectIRAs[BloomIR],
	PostEffectKindVignette:       decodePostEffectIRAs[VignetteIR],
	PostEffectKindColorGrade:     decodePostEffectIRAs[ColorGradeIR],
	PostEffectKindSSAO:           decodePostEffectIRAs[SSAOIR],
	PostEffectKindContactShadows: decodePostEffectIRAs[ContactShadowsIR],
	PostEffectKindDOF:            decodePostEffectIRAs[DOFIR],
	PostEffectKindFXAA:           decodePostEffectIRAs[FXAAIR],
	PostEffectKindTAA:            decodePostEffectIRAs[TAAIR],
	PostEffectKindSMAA:           decodePostEffectIRAs[SMAAIR],
	PostEffectKindCustomPost:     decodePostEffectIRAs[CustomPostIR],
	PostEffectKindGodRays:        decodePostEffectIRAs[GodRaysIR],
	PostEffectKindGrain:          decodePostEffectIRAs[GrainIR],
	PostEffectKindDecals:         decodePostEffectIRAs[DecalsIR],
	PostEffectKindMotionBlur:     decodePostEffectIRAs[MotionBlurIR],
	PostEffectKindGTAO:           decodePostEffectIRAs[GTAOIR],
	PostEffectKindSSR:            decodePostEffectIRAs[SSRIR],
	PostEffectKindSharpen:        decodePostEffectIRAs[SharpenIR],
	PostEffectKindWBOIT:          decodePostEffectIRAs[WBOITIR],
}

// decodePostEffectIRAs decodes one entry into the concrete IR type T. The
// pointer target picks up T's UnmarshalJSON method when it declares one.
func decodePostEffectIRAs[T PostEffectIR](data []byte) (PostEffectIR, error) {
	var out T
	if err := json.Unmarshal(data, &out); err != nil {
		return nil, err
	}
	return out, nil
}

// DecodePostEffectIR decodes one postEffects entry into its concrete IR type.
// It returns an error that wraps ErrUnknownPostEffectKind when the entry
// carries a kind this build does not know.
func DecodePostEffectIR(data []byte) (PostEffectIR, error) {
	var probe struct {
		Kind string `json:"kind"`
	}
	if err := json.Unmarshal(data, &probe); err != nil {
		return nil, fmt.Errorf("scene: decode post effect kind: %w", err)
	}
	decode, ok := postEffectIRDecoders[probe.Kind]
	if !ok {
		return nil, fmt.Errorf("%w %q", ErrUnknownPostEffectKind, probe.Kind)
	}
	effect, err := decode(data)
	if err != nil {
		return nil, fmt.Errorf("scene: decode post effect %q: %w", probe.Kind, err)
	}
	return effect, nil
}

// DecodePostEffectIRs decodes a JSON array of postEffects entries. Order is
// semantic for a post chain, so the result keeps the encoded order.
func DecodePostEffectIRs(data []byte) ([]PostEffectIR, error) {
	var raw []json.RawMessage
	if err := json.Unmarshal(data, &raw); err != nil {
		return nil, fmt.Errorf("scene: decode post effects: %w", err)
	}
	return decodePostEffectIRList(raw)
}

// decodePostEffectIRList decodes already-split entries. SceneIR.UnmarshalJSON
// holds the entries as raw messages, so it calls this directly.
func decodePostEffectIRList(raw []json.RawMessage) ([]PostEffectIR, error) {
	if len(raw) == 0 {
		return nil, nil
	}
	out := make([]PostEffectIR, 0, len(raw))
	for index, entry := range raw {
		effect, err := DecodePostEffectIR(entry)
		if err != nil {
			return nil, fmt.Errorf("post effect %d: %w", index, err)
		}
		out = append(out, effect)
	}
	return out, nil
}

// TonemapIR lowers Tonemap into the bundle.postEffects[i] shape:
//
//	{kind: "toneMapping", exposure: 1.0}
type TonemapIR struct {
	Mode     string  // "aces" | "reinhard" | "filmic" | "agx" | "gt"
	Exposure float64 // multiplier applied before the curve
	Contrast float64 // "gt" only: the slope of the straight middle; zero means 1
	// Environment marks the pass made from Environment.ToneMapping and Exposure,
	// which the browser keeps in step with them.
	Environment bool
}

func (ir TonemapIR) legacyProps() map[string]any {
	out := map[string]any{"kind": "toneMapping"}
	if ir.Exposure != 0 {
		out["exposure"] = ir.Exposure
	} else {
		out["exposure"] = 1.0
	}
	if ir.Mode != "" {
		out["mode"] = ir.Mode
	}
	if ir.Contrast != 0 {
		out["contrast"] = ir.Contrast
	}
	if ir.Environment {
		out["environment"] = true
	}
	return out
}

// MarshalJSON encodes the IR shape directly without allocating a
// map[string]any. Output is byte-identical (up to key order) to what
// legacyProps + json.Marshal would produce.
func (ir TonemapIR) MarshalJSON() ([]byte, error) {
	exposure := ir.Exposure
	if exposure == 0 {
		exposure = 1.0
	}
	var b strings.Builder
	b.Grow(64)
	b.WriteString(`{"kind":"toneMapping","exposure":`)
	b.WriteString(strconv.FormatFloat(exposure, 'f', -1, 64))
	if ir.Mode != "" {
		b.WriteString(`,"mode":`)
		b.WriteString(jsonString(ir.Mode))
	}
	if ir.Contrast != 0 {
		b.WriteString(`,"contrast":`)
		b.WriteString(strconv.FormatFloat(ir.Contrast, 'f', -1, 64))
	}
	if ir.Environment {
		b.WriteString(`,"environment":true`)
	}
	b.WriteByte('}')
	return []byte(b.String()), nil
}

// BloomIR lowers Bloom into the bundle.postEffects[i] shape:
//
//	{kind: "bloom", threshold: 0.8, intensity: 0.5, radius: 5.0}
//
// Note: the Go-side field is named Strength, but the JS shader uniform is
// u_intensity. We translate at the IR boundary so the public Go API can use
// the more intuitive name without renaming the shader.
type BloomIR struct {
	Source    string // emitted only when "specular"
	Mode      string // emitted only when "mip"
	Threshold float64
	Strength  float64
	Radius    float64
	Scale     float64 // emitted only when in (0, 1]
}

func bloomSource(source BloomSource) string {
	if source == BloomSourceSpecular {
		return string(source)
	}
	return ""
}

func bloomMode(mode string) string {
	if mode == "mip" {
		return mode
	}
	return ""
}

func (ir BloomIR) legacyProps() map[string]any {
	threshold := ir.Threshold
	if threshold == 0 {
		threshold = 0.8
	}
	strength := ir.Strength
	if strength == 0 {
		strength = 0.5
	}
	radius := ir.Radius
	if radius == 0 {
		radius = 5.0
	}
	out := map[string]any{
		"kind":      "bloom",
		"threshold": threshold,
		"intensity": strength,
		"radius":    radius,
	}
	if ir.Scale > 0 && ir.Scale <= 1 {
		out["scale"] = ir.Scale
	}
	if ir.Mode == "mip" {
		out["mode"] = ir.Mode
	}
	if ir.Source == "specular" {
		out["source"] = ir.Source
	}
	return out
}

// MarshalJSON produces the same bytes as legacyProps + json.Marshal
// without allocating the intermediate map.
func (ir BloomIR) MarshalJSON() ([]byte, error) {
	threshold := ir.Threshold
	if threshold == 0 {
		threshold = 0.8
	}
	strength := ir.Strength
	if strength == 0 {
		strength = 0.5
	}
	radius := ir.Radius
	if radius == 0 {
		radius = 5.0
	}
	var b strings.Builder
	b.Grow(96)
	b.WriteString(`{"kind":"bloom","threshold":`)
	b.WriteString(strconv.FormatFloat(threshold, 'f', -1, 64))
	b.WriteString(`,"intensity":`)
	b.WriteString(strconv.FormatFloat(strength, 'f', -1, 64))
	b.WriteString(`,"radius":`)
	b.WriteString(strconv.FormatFloat(radius, 'f', -1, 64))
	if ir.Scale > 0 && ir.Scale <= 1 {
		b.WriteString(`,"scale":`)
		b.WriteString(strconv.FormatFloat(ir.Scale, 'f', -1, 64))
	}
	if ir.Mode == "mip" {
		b.WriteString(`,"mode":"mip"`)
	}
	if ir.Source == "specular" {
		b.WriteString(`,"source":"specular"`)
	}
	b.WriteByte('}')
	return []byte(b.String()), nil
}

// UnmarshalJSON decodes the shape MarshalJSON writes. BloomIR needs an
// explicit decoder because one wire key does not match its Go field: the shader
// uniform is u_intensity, so the IR writes "intensity" for Strength. Plain
// reflection would leave Strength at zero and the bloom would lose its
// intensity on every round trip.
//
// Absent keys stay at the Go zero value. The zero value means "use the runtime
// default", which is the same contract MarshalJSON applies in reverse, so a
// second marshal reproduces the first one byte for byte.
func (ir *BloomIR) UnmarshalJSON(data []byte) error {
	var wire struct {
		Source    string  `json:"source"`
		Mode      string  `json:"mode"`
		Threshold float64 `json:"threshold"`
		Intensity float64 `json:"intensity"`
		Radius    float64 `json:"radius"`
		Scale     float64 `json:"scale"`
	}
	if err := json.Unmarshal(data, &wire); err != nil {
		return err
	}
	ir.Source = bloomSource(BloomSource(wire.Source))
	ir.Mode = ""
	if wire.Mode == "mip" {
		ir.Mode = wire.Mode
	}
	ir.Threshold = wire.Threshold
	ir.Strength = wire.Intensity
	ir.Radius = wire.Radius
	ir.Scale = wire.Scale
	return nil
}

// VignetteIR lowers Vignette.
type VignetteIR struct {
	Intensity float64
}

func (ir VignetteIR) legacyProps() map[string]any {
	intensity := ir.Intensity
	if intensity == 0 {
		intensity = 1.0
	}
	return map[string]any{
		"kind":      "vignette",
		"intensity": intensity,
	}
}

// MarshalJSON encodes the IR shape directly.
func (ir VignetteIR) MarshalJSON() ([]byte, error) {
	intensity := ir.Intensity
	if intensity == 0 {
		intensity = 1.0
	}
	var b strings.Builder
	b.Grow(48)
	b.WriteString(`{"kind":"vignette","intensity":`)
	b.WriteString(strconv.FormatFloat(intensity, 'f', -1, 64))
	b.WriteByte('}')
	return []byte(b.String()), nil
}

// ColorGradeIR lowers ColorGrade.
type ColorGradeIR struct {
	Exposure   float64
	Contrast   float64
	Saturation float64
}

func (ir ColorGradeIR) legacyProps() map[string]any {
	exposure := ir.Exposure
	if exposure == 0 {
		exposure = 1.0
	}
	contrast := ir.Contrast
	if contrast == 0 {
		contrast = 1.0
	}
	saturation := ir.Saturation
	if saturation == 0 {
		saturation = 1.0
	}
	return map[string]any{
		"kind":       "colorGrade",
		"exposure":   exposure,
		"contrast":   contrast,
		"saturation": saturation,
	}
}

// MarshalJSON encodes the IR shape directly.
func (ir ColorGradeIR) MarshalJSON() ([]byte, error) {
	exposure := ir.Exposure
	if exposure == 0 {
		exposure = 1.0
	}
	contrast := ir.Contrast
	if contrast == 0 {
		contrast = 1.0
	}
	saturation := ir.Saturation
	if saturation == 0 {
		saturation = 1.0
	}
	var b strings.Builder
	b.Grow(96)
	b.WriteString(`{"kind":"colorGrade","exposure":`)
	b.WriteString(strconv.FormatFloat(exposure, 'f', -1, 64))
	b.WriteString(`,"contrast":`)
	b.WriteString(strconv.FormatFloat(contrast, 'f', -1, 64))
	b.WriteString(`,"saturation":`)
	b.WriteString(strconv.FormatFloat(saturation, 'f', -1, 64))
	b.WriteByte('}')
	return []byte(b.String()), nil
}

// SSAOIR lowers SSAO.
type SSAOIR struct {
	Radius           float64 `json:"radius"`
	Intensity        float64 `json:"intensity"`
	Bias             float64 `json:"bias,omitempty"`
	Slices           int     `json:"slices,omitempty"`
	Steps            int     `json:"steps,omitempty"`
	Falloff          float64 `json:"falloff,omitempty"`
	IndirectStrength float64 `json:"indirectStrength,omitempty"`
	BilateralBlur    float64 `json:"bilateralBlur,omitempty"`
}

func (ir SSAOIR) legacyProps() map[string]any {
	radius := ir.Radius
	if radius == 0 {
		radius = 4.0
	}
	intensity := ir.Intensity
	if intensity == 0 {
		intensity = 0.55
	}
	out := map[string]any{
		"kind":      "ssao",
		"radius":    radius,
		"intensity": intensity,
	}
	if ir.Bias != 0 {
		out["bias"] = ir.Bias
	}
	if ir.Slices > 0 {
		out["slices"] = ir.Slices
	}
	if ir.Steps > 0 {
		out["steps"] = ir.Steps
	}
	if ir.Falloff > 0 {
		out["falloff"] = ir.Falloff
	}
	if ir.IndirectStrength > 0 {
		out["indirectStrength"] = ir.IndirectStrength
	}
	if ir.BilateralBlur > 0 {
		out["bilateralBlur"] = ir.BilateralBlur
	}
	return out
}

// MarshalJSON encodes the IR shape directly.
func (ir SSAOIR) MarshalJSON() ([]byte, error) {
	radius := ir.Radius
	if radius == 0 {
		radius = 4.0
	}
	intensity := ir.Intensity
	if intensity == 0 {
		intensity = 0.55
	}
	var b strings.Builder
	b.Grow(128)
	b.WriteString(`{"kind":"ssao","radius":`)
	b.WriteString(strconv.FormatFloat(radius, 'f', -1, 64))
	b.WriteString(`,"intensity":`)
	b.WriteString(strconv.FormatFloat(intensity, 'f', -1, 64))
	if ir.Bias != 0 {
		b.WriteString(`,"bias":`)
		b.WriteString(strconv.FormatFloat(ir.Bias, 'f', -1, 64))
	}
	if ir.Slices > 0 {
		b.WriteString(`,"slices":`)
		b.WriteString(strconv.Itoa(ir.Slices))
	}
	if ir.Steps > 0 {
		b.WriteString(`,"steps":`)
		b.WriteString(strconv.Itoa(ir.Steps))
	}
	if ir.Falloff > 0 {
		b.WriteString(`,"falloff":`)
		b.WriteString(strconv.FormatFloat(ir.Falloff, 'f', -1, 64))
	}
	if ir.IndirectStrength > 0 {
		b.WriteString(`,"indirectStrength":`)
		b.WriteString(strconv.FormatFloat(ir.IndirectStrength, 'f', -1, 64))
	}
	if ir.BilateralBlur > 0 {
		b.WriteString(`,"bilateralBlur":`)
		b.WriteString(strconv.FormatFloat(ir.BilateralBlur, 'f', -1, 64))
	}
	b.WriteByte('}')
	return []byte(b.String()), nil
}

// ContactShadowsIR lowers the opt-in contact shadow pass.
type ContactShadowsIR struct {
	Distance  float64  `json:"distance"`
	Thickness float64  `json:"thickness"`
	Bias      float64  `json:"bias"`
	Intensity float64  `json:"intensity"`
	Direction *Vector3 `json:"direction,omitempty"`
}

func (ir ContactShadowsIR) legacyProps() map[string]any {
	out := map[string]any{"kind": PostEffectKindContactShadows, "distance": ir.Distance, "thickness": ir.Thickness, "bias": ir.Bias, "intensity": ir.Intensity}
	if ir.Direction != nil {
		out["direction"] = ir.Direction
	}
	return out
}
func (ir ContactShadowsIR) MarshalJSON() ([]byte, error) { return json.Marshal(ir.legacyProps()) }

// DOFIR lowers DOF.
type DOFIR struct {
	FocusDistance float64
	Aperture      float64
	MaxBlur       float64
}

func (ir DOFIR) legacyProps() map[string]any {
	focusDistance := ir.FocusDistance
	if focusDistance == 0 {
		focusDistance = 8.0
	}
	aperture := ir.Aperture
	if aperture == 0 {
		aperture = 0.04
	}
	maxBlur := ir.MaxBlur
	if maxBlur == 0 {
		maxBlur = 8.0
	}
	return map[string]any{
		"kind":          "dof",
		"focusDistance": focusDistance,
		"aperture":      aperture,
		"maxBlur":       maxBlur,
	}
}

// MarshalJSON encodes the IR shape directly.
func (ir DOFIR) MarshalJSON() ([]byte, error) {
	focusDistance := ir.FocusDistance
	if focusDistance == 0 {
		focusDistance = 8.0
	}
	aperture := ir.Aperture
	if aperture == 0 {
		aperture = 0.04
	}
	maxBlur := ir.MaxBlur
	if maxBlur == 0 {
		maxBlur = 8.0
	}
	var b strings.Builder
	b.Grow(104)
	b.WriteString(`{"kind":"dof","focusDistance":`)
	b.WriteString(strconv.FormatFloat(focusDistance, 'f', -1, 64))
	b.WriteString(`,"aperture":`)
	b.WriteString(strconv.FormatFloat(aperture, 'f', -1, 64))
	b.WriteString(`,"maxBlur":`)
	b.WriteString(strconv.FormatFloat(maxBlur, 'f', -1, 64))
	b.WriteByte('}')
	return []byte(b.String()), nil
}

// TAAIR lowers the opt-in temporal resolve.
type TAAIR struct {
	HistoryWeight  float64 `json:"historyWeight"`
	ClampGamma     float64 `json:"clampGamma"`
	DepthThreshold float64 `json:"depthThreshold"`
	Upscale        bool    `json:"upscale,omitempty"`
	TrackInstances bool    `json:"trackInstances,omitempty"`
}

func (ir TAAIR) legacyProps() map[string]any {
	props := map[string]any{"kind": PostEffectKindTAA, "historyWeight": ir.HistoryWeight, "clampGamma": ir.ClampGamma, "depthThreshold": ir.DepthThreshold}
	if ir.Upscale {
		props["upscale"] = true
	}
	if ir.TrackInstances {
		props["trackInstances"] = true
	}
	return props
}
func (ir TAAIR) MarshalJSON() ([]byte, error) { return json.Marshal(ir.legacyProps()) }

// SMAAIR lowers SMAA into the bundle.postEffects[i] shape:
//
//	{kind: "smaa", threshold, maxSearchSteps, cornerRounding}
//
// Lowering fills the defaults and clamps each field to its documented range,
// so the runtime reads the values as they are.
type SMAAIR struct {
	Threshold      float64 `json:"threshold"`
	MaxSearchSteps int     `json:"maxSearchSteps"`
	CornerRounding float64 `json:"cornerRounding"`
}

func (ir SMAAIR) legacyProps() map[string]any {
	return map[string]any{"kind": PostEffectKindSMAA, "threshold": ir.Threshold, "maxSearchSteps": ir.MaxSearchSteps, "cornerRounding": ir.CornerRounding}
}
func (ir SMAAIR) MarshalJSON() ([]byte, error) { return json.Marshal(ir.legacyProps()) }

func (s SMAA) lower() SMAAIR {
	ir := SMAAIR{Threshold: 0.05, MaxSearchSteps: 32, CornerRounding: 0.25}
	if s.Threshold > 0 {
		ir.Threshold = float64(max(0.02, min(0.5, s.Threshold)))
	}
	if s.MaxSearchSteps > 0 {
		ir.MaxSearchSteps = max(4, min(32, s.MaxSearchSteps))
	}
	if s.CornerRounding > 0 {
		ir.CornerRounding = float64(min(1, s.CornerRounding))
	}
	return ir
}

// FXAAIR lowers FXAA into the bundle.postEffects[i] shape:
//
//	{kind: "fxaa"}
//
// FXAA has no tunable fields, so this IR carries no data beyond its kind.
type FXAAIR struct{}

func (ir FXAAIR) legacyProps() map[string]any {
	return map[string]any{"kind": "fxaa"}
}

// MarshalJSON encodes the IR shape directly.
func (ir FXAAIR) MarshalJSON() ([]byte, error) {
	return []byte(`{"kind":"fxaa"}`), nil
}

// CustomPostIR lowers CustomPost into the bundle.postEffects[i] shape.
// The WGSL/GLSL shaders and binding layout are forwarded from the material's
// CustomMaterial fields so the JS runtime can build pipelines from them
// without contacting the Go server again.
//
// Stage carries CustomPost.Stage ("beforeTonemap" when empty). The browser
// backends and the native renderer do not read it: a custom pass runs at its
// position in the declared post-effect list.
type CustomPostIR struct {
	Name          string                  `json:"name"`
	Stage         string                  `json:"stage,omitempty"`
	FragmentWGSL  string                  `json:"fragmentWGSL,omitempty"`
	VertexWGSL    string                  `json:"vertexWGSL,omitempty"`
	FragmentGLSL  string                  `json:"fragmentGLSL,omitempty"`
	VertexGLSL    string                  `json:"vertexGLSL,omitempty"`
	ShaderBackend string                  `json:"shaderBackend,omitempty"`
	ShaderLayout  map[string]any          `json:"shaderLayout,omitempty"`
	Uniforms      map[string]any          `json:"uniforms,omitempty"`
	DOMRegions    *CustomPostDOMRegionsIR `json:"domRegions,omitempty"`
}

// DOMRegionUniformsIR names the CustomPost uniforms that receive measured
// DOM region data.
type DOMRegionUniformsIR struct {
	Count  string `json:"count,omitempty"`
	Aspect string `json:"aspect,omitempty"`
	Rect   string `json:"rect,omitempty"`
	Meta   string `json:"meta,omitempty"`
}

// CustomPostDOMRegionsIR is the browser CustomPost DOM-region tracker config.
type CustomPostDOMRegionsIR struct {
	Selector string                       `json:"selector"`
	Max      int                          `json:"max,omitempty"`
	Uniforms DOMRegionUniformsIR          `json:"uniforms,omitempty"`
	Bounds   *CustomPostDOMRegionBoundsIR `json:"bounds,omitempty"`
}

// CustomPostDOMRegionBoundsIR describes runtime execution bounds for a
// CustomPost pass.
type CustomPostDOMRegionBoundsIR struct {
	Mode      string  `json:"mode,omitempty"`
	PaddingPx float64 `json:"paddingPx,omitempty"`
}

func (ir CustomPostIR) legacyProps() map[string]any {
	out := map[string]any{"kind": "customPost", "name": ir.Name}
	if ir.Stage != "" {
		out["stage"] = ir.Stage
	}
	if ir.FragmentWGSL != "" {
		out["fragmentWGSL"] = ir.FragmentWGSL
	}
	if ir.VertexWGSL != "" {
		out["vertexWGSL"] = ir.VertexWGSL
	}
	if ir.FragmentGLSL != "" {
		out["fragmentGLSL"] = ir.FragmentGLSL
	}
	if ir.VertexGLSL != "" {
		out["vertexGLSL"] = ir.VertexGLSL
	}
	if ir.ShaderBackend != "" {
		out["shaderBackend"] = ir.ShaderBackend
	}
	if len(ir.ShaderLayout) > 0 {
		out["shaderLayout"] = ir.ShaderLayout
	}
	if len(ir.Uniforms) > 0 {
		out["uniforms"] = ir.Uniforms
	}
	if ir.DOMRegions != nil {
		out["domRegions"] = ir.DOMRegions
	}
	return out
}

// MarshalJSON encodes CustomPostIR directly. Output shape matches legacyProps.
func (ir CustomPostIR) MarshalJSON() ([]byte, error) {
	// Use a named struct alias to avoid infinite recursion while still picking
	// up the json tags from the original struct.
	type alias CustomPostIR
	type wrapper struct {
		Kind string `json:"kind"`
		alias
	}
	return json.Marshal(wrapper{Kind: "customPost", alias: alias(ir)})
}

// sceneIR converts the typed PostFX into the IR slice consumed by SceneIR.
func (pfx PostFX) sceneIR() []PostEffectIR {
	if len(pfx.Effects) == 0 {
		return nil
	}
	out := make([]PostEffectIR, 0, len(pfx.Effects))
	for _, e := range pfx.Effects {
		switch ev := effectValue(e).(type) {
		case Tonemap:
			out = append(out, TonemapIR{
				Mode:     tonemapModeString(ev.Mode),
				Exposure: float64(ev.Exposure),
				Contrast: float64(ev.Contrast),
			})
		case Bloom:
			out = append(out, BloomIR{
				Source:    bloomSource(ev.Source),
				Mode:      bloomMode(ev.Mode),
				Threshold: float64(ev.Threshold),
				Strength:  float64(ev.Strength),
				Radius:    float64(ev.Radius),
				Scale:     float64(ev.Scale),
			})
		case Vignette:
			out = append(out, VignetteIR{
				Intensity: float64(ev.Intensity),
			})
		case ColorGrade:
			out = append(out, ColorGradeIR{
				Exposure:   float64(ev.Exposure),
				Contrast:   float64(ev.Contrast),
				Saturation: float64(ev.Saturation),
			})
		case SSAO:
			ir := SSAOIR{
				Radius:    float64(ev.Radius),
				Intensity: float64(ev.Intensity),
				Bias:      float64(ev.Bias),
			}
			if ev.Slices > 0 {
				ir.Slices = max(1, min(8, ev.Slices))
			}
			if ev.Steps > 0 {
				ir.Steps = max(2, min(12, ev.Steps))
			}
			if ev.Falloff > 0 {
				ir.Falloff = clampAtmosphereParam(float64(ev.Falloff), 0.05, 32)
			}
			if ev.IndirectStrength > 0 {
				ir.IndirectStrength = clampAtmosphereParam(float64(ev.IndirectStrength), 0, 1)
			}
			if ev.BilateralBlur > 0 {
				ir.BilateralBlur = clampAtmosphereParam(float64(ev.BilateralBlur), 0, 2)
			}
			out = append(out, ir)
		case GTAO:
			out = append(out, ev.lower())
		case SSR:
			out = append(out, ev.lower())
		case Sharpen:
			out = append(out, ev.lower())
		case WBOIT:
			out = append(out, ev.lower())
		case ContactShadows:
			ir := ContactShadowsIR{Distance: float64(ev.Distance), Thickness: float64(ev.Thickness), Bias: float64(ev.Bias), Intensity: float64(ev.Intensity)}
			if ir.Distance <= 0 {
				ir.Distance = 1
			}
			if ir.Thickness <= 0 {
				ir.Thickness = 0.15
			}
			if ir.Bias <= 0 {
				ir.Bias = 0.01
			}
			if ir.Intensity <= 0 {
				ir.Intensity = 0.45
			}
			if ev.Direction != (Vector3{}) {
				direction := ev.Direction
				ir.Direction = &direction
			}
			out = append(out, ir)
		case DOF:
			out = append(out, DOFIR{
				FocusDistance: float64(ev.FocusDistance),
				Aperture:      float64(ev.Aperture),
				MaxBlur:       float64(ev.MaxBlur),
			})
		case GodRays:
			samples := ev.Samples
			if samples != 0 {
				samples = max(8, min(64, samples))
			}
			out = append(out, GodRaysIR{Intensity: clampAtmosphereParam(float64(ev.Intensity), 0, 2), Decay: clampAtmosphereParam(float64(ev.Decay), 0, 1), Density: clampAtmosphereParam(float64(ev.Density), 0, 2), Samples: samples})
		case Grain:
			out = append(out, GrainIR{Intensity: clampAtmosphereParam(float64(ev.Intensity), 0, 0.1)})
		case TAA:
			ir := TAAIR{HistoryWeight: float64(ev.HistoryWeight), ClampGamma: float64(ev.ClampGamma), DepthThreshold: float64(ev.DepthThreshold), Upscale: ev.Upscale, TrackInstances: ev.TrackInstances}
			if ir.HistoryWeight <= 0 {
				ir.HistoryWeight = 0.9
			}
			if ir.ClampGamma <= 0 {
				ir.ClampGamma = 1
			}
			if ir.DepthThreshold <= 0 {
				ir.DepthThreshold = 0.01
			}
			out = append(out, ir)
		case FXAA:
			out = append(out, FXAAIR{})
		case SMAA:
			out = append(out, ev.lower())
		case Decals:
			out = append(out, ev.lower())
		case MotionBlur:
			out = append(out, ev.lower())
		case CustomPost:
			ir := lowerCustomPost(ev)
			if ir != nil {
				out = append(out, *ir)
			}
		}
	}
	return out
}

func errCustomPostMaterial(name string) error {
	return fmt.Errorf("CustomPost %q: it has no Material", name)
}

// validatePostFX rejects effects that would be dropped from the chain.
func validatePostFX(effects []PostEffect) error {
	for i, effect := range effects {
		if cp, ok := effectValue(effect).(CustomPost); ok && cp.Material == nil {
			return fmt.Errorf("scene: PostFX.Effects[%d]: %w", i, errCustomPostMaterial(cp.Name))
		}
	}
	return nil
}

// effectValue follows a pointer to its effect: every effect has value
// receivers, so &Bloom{} is a PostEffect too. A nil pointer is no effect.
func effectValue(e PostEffect) PostEffect {
	if v := reflect.ValueOf(e); v.Kind() == reflect.Pointer {
		if v.IsNil() {
			return nil
		}
		e, _ = v.Elem().Interface().(PostEffect)
	}
	return e
}

// lowerCustomPost lowers a CustomPost scene value to a CustomPostIR. Returns
// nil when the material is absent (nothing to lower) so the caller can skip it.
func lowerCustomPost(cp CustomPost) *CustomPostIR {
	if cp.Material == nil {
		// Compile returns this as an error; the unchecked spread can only say it.
		log.Printf("gosx: scene leaves out %v", errCustomPostMaterial(cp.Name))
		return nil
	}
	stage := string(cp.Stage)
	if stage == "" {
		stage = string(CustomPostBeforeTonemap)
	}
	ir := &CustomPostIR{
		Name:          cp.Name,
		Stage:         stage,
		FragmentWGSL:  cp.Material.FragmentWGSL,
		VertexWGSL:    cp.Material.VertexWGSL,
		FragmentGLSL:  cp.Material.FragmentGLSL,
		VertexGLSL:    cp.Material.VertexGLSL,
		ShaderBackend: cp.Material.ShaderBackend,
		ShaderLayout:  cp.Material.ShaderLayout,
	}
	// Merge material defaults with per-call overrides. Overrides win.
	merged := make(map[string]any, len(cp.Material.Uniforms)+len(cp.Uniforms))
	//gosx:allow map-range copies entries independently; Uniforms then overrides Material.Uniforms by key
	for k, v := range cp.Material.Uniforms {
		merged[k] = v
	}
	//gosx:allow map-range copies entries independently; Uniforms then overrides Material.Uniforms by key
	for k, v := range cp.Uniforms {
		merged[k] = v
	}
	if len(merged) > 0 {
		ir.Uniforms = merged
	}
	if dom := lowerCustomPostDOMRegions(cp.DOMRegions); dom != nil {
		ir.DOMRegions = dom
	}
	return ir
}

const (
	customPostDOMRegionsDefaultMax = 8
	customPostDOMRegionsHardMax    = 16
)

func lowerCustomPostDOMRegions(dom CustomPostDOMRegions) *CustomPostDOMRegionsIR {
	selector := strings.TrimSpace(dom.Selector)
	if selector == "" {
		return nil
	}
	max := dom.Max
	if max <= 0 {
		max = customPostDOMRegionsDefaultMax
	}
	if max > customPostDOMRegionsHardMax {
		max = customPostDOMRegionsHardMax
	}
	uniforms := DOMRegionUniformsIR{
		Count:  customPostUniformName(dom.Uniforms.Count, "regionCount"),
		Aspect: customPostUniformName(dom.Uniforms.Aspect, "regionAspect"),
		Rect:   customPostUniformPattern(dom.Uniforms.Rect, "region%dRect"),
		Meta:   customPostUniformPattern(dom.Uniforms.Meta, "region%dMeta"),
	}
	return &CustomPostDOMRegionsIR{
		Selector: selector,
		Max:      max,
		Uniforms: uniforms,
		Bounds:   lowerCustomPostDOMRegionBounds(dom.Bounds),
	}
}

func lowerCustomPostDOMRegionBounds(bounds CustomPostDOMRegionBounds) *CustomPostDOMRegionBoundsIR {
	mode := strings.TrimSpace(string(bounds.Mode))
	if mode != string(CustomPostDOMRegionBoundsUnion) {
		return nil
	}
	padding := bounds.PaddingPx
	if math.IsNaN(padding) || math.IsInf(padding, 0) || padding < 0 {
		padding = 0
	}
	if padding > 2048 {
		padding = 2048
	}
	return &CustomPostDOMRegionBoundsIR{
		Mode:      string(CustomPostDOMRegionBoundsUnion),
		PaddingPx: padding,
	}
}

func customPostUniformName(value, fallback string) string {
	name := strings.TrimSpace(value)
	if name == "" {
		return fallback
	}
	for _, r := range name {
		if !(r == '_' || r == '[' || r == ']' || r == '.' || r >= '0' && r <= '9' || r >= 'A' && r <= 'Z' || r >= 'a' && r <= 'z') {
			return fallback
		}
	}
	return name
}

func customPostUniformPattern(value, fallback string) string {
	pattern := strings.TrimSpace(value)
	if pattern == "" {
		return fallback
	}
	if strings.Count(pattern, "%d") != 1 {
		return fallback
	}
	for i := 0; i < len(pattern); i++ {
		c := pattern[i]
		if c == '%' {
			if i+1 >= len(pattern) || pattern[i+1] != 'd' {
				return fallback
			}
			i++
			continue
		}
		if !(c == '_' || c == '[' || c == ']' || c == '.' || c >= '0' && c <= '9' || c >= 'A' && c <= 'Z' || c >= 'a' && c <= 'z') {
			return fallback
		}
	}
	return pattern
}

func tonemapModeString(m TonemapMode) string {
	switch m {
	case TonemapReinhard:
		return "reinhard"
	case TonemapAgX:
		return "agx"
	case TonemapFilmic:
		return "filmic"
	case TonemapGT:
		return "gt"
	case TonemapACES:
		fallthrough
	default:
		return "aces"
	}
}

type GodRaysIR struct {
	Intensity float64 `json:"intensity,omitempty"`
	Decay     float64 `json:"decay,omitempty"`
	Density   float64 `json:"density,omitempty"`
	Samples   int     `json:"samples,omitempty"`
}

func (ir GodRaysIR) MarshalJSON() ([]byte, error) {
	type wire GodRaysIR
	return json.Marshal(struct {
		Kind string `json:"kind"`
		wire
	}{PostEffectKindGodRays, wire(ir)})
}
func (ir GodRaysIR) legacyProps() map[string]any {
	b, _ := ir.MarshalJSON()
	out := map[string]any{}
	_ = json.Unmarshal(b, &out)
	return out
}

type GrainIR struct {
	Intensity float64 `json:"intensity,omitempty"`
}

func (ir GrainIR) MarshalJSON() ([]byte, error) {
	type wire GrainIR
	return json.Marshal(struct {
		Kind string `json:"kind"`
		wire
	}{PostEffectKindGrain, wire(ir)})
}
func (ir GrainIR) legacyProps() map[string]any {
	b, _ := ir.MarshalJSON()
	out := map[string]any{}
	_ = json.Unmarshal(b, &out)
	return out
}

// GTAOIR lowers GTAO into the bundle.postEffects[i] shape.
type GTAOIR struct {
	Radius           float64 `json:"radius,omitempty"`
	Intensity        float64 `json:"intensity,omitempty"`
	Bias             float64 `json:"bias,omitempty"`
	Slices           int     `json:"slices,omitempty"`
	Steps            int     `json:"steps,omitempty"`
	Falloff          float64 `json:"falloff,omitempty"`
	IndirectStrength float64 `json:"indirectStrength,omitempty"`
	BilateralBlur    float64 `json:"bilateralBlur,omitempty"`
}

func (ir GTAOIR) MarshalJSON() ([]byte, error) {
	type wire GTAOIR
	return json.Marshal(struct {
		Kind string `json:"kind"`
		wire
	}{PostEffectKindGTAO, wire(ir)})
}

func (ir GTAOIR) legacyProps() map[string]any {
	b, _ := ir.MarshalJSON()
	out := map[string]any{}
	_ = json.Unmarshal(b, &out)
	return out
}

func (g GTAO) lower() GTAOIR {
	ir := GTAOIR{
		Radius:           4.0,
		Intensity:        0.55,
		Bias:             0.01,
		Slices:           3,
		Steps:            6,
		Falloff:          1.0,
		IndirectStrength: 1.0,
		BilateralBlur:    1.0,
	}
	if g.Radius > 0 {
		ir.Radius = clampAtmosphereParam(float64(g.Radius), 1, 64)
	}
	if g.Intensity > 0 {
		ir.Intensity = clampAtmosphereParam(float64(g.Intensity), 0, 2)
	}
	if g.Bias > 0 {
		ir.Bias = clampAtmosphereParam(float64(g.Bias), 0.0001, 0.5)
	}
	if g.Slices > 0 {
		ir.Slices = max(1, min(8, g.Slices))
	}
	if g.Steps > 0 {
		ir.Steps = max(2, min(12, g.Steps))
	}
	if g.Falloff > 0 {
		ir.Falloff = clampAtmosphereParam(float64(g.Falloff), 0.05, 32)
	}
	if g.IndirectStrength > 0 {
		ir.IndirectStrength = clampAtmosphereParam(float64(g.IndirectStrength), 0, 1)
	}
	if g.BilateralBlur > 0 {
		ir.BilateralBlur = clampAtmosphereParam(float64(g.BilateralBlur), 0, 2)
	}
	return ir
}

// SSRIR lowers SSR into the bundle.postEffects[i] shape.
type SSRIR struct {
	MaxDistance    float64 `json:"maxDistance,omitempty"`
	Thickness      float64 `json:"thickness,omitempty"`
	RoughnessLimit float64 `json:"roughnessLimit,omitempty"`
	Intensity      float64 `json:"intensity,omitempty"`
	MaxSteps       int     `json:"maxSteps,omitempty"`
	BinarySteps    int     `json:"binarySteps,omitempty"`
	EdgeFade       float64 `json:"edgeFade,omitempty"`
}

func (ir SSRIR) MarshalJSON() ([]byte, error) {
	type wire SSRIR
	return json.Marshal(struct {
		Kind string `json:"kind"`
		wire
	}{PostEffectKindSSR, wire(ir)})
}

func (ir SSRIR) legacyProps() map[string]any {
	b, _ := ir.MarshalJSON()
	out := map[string]any{}
	_ = json.Unmarshal(b, &out)
	return out
}

func (s SSR) lower() SSRIR {
	ir := SSRIR{
		MaxDistance:    24.0,
		Thickness:      0.25,
		RoughnessLimit: 0.65,
		Intensity:      1.0,
		MaxSteps:       32,
		BinarySteps:    6,
		EdgeFade:       0.15,
	}
	if s.MaxDistance > 0 {
		ir.MaxDistance = clampAtmosphereParam(float64(s.MaxDistance), 0.5, 256)
	}
	if s.Thickness > 0 {
		ir.Thickness = clampAtmosphereParam(float64(s.Thickness), 0.005, 8)
	}
	if s.RoughnessLimit > 0 {
		ir.RoughnessLimit = clampAtmosphereParam(float64(s.RoughnessLimit), 0.01, 1)
	}
	if s.Intensity > 0 {
		ir.Intensity = clampAtmosphereParam(float64(s.Intensity), 0, 2)
	}
	if s.MaxSteps > 0 {
		ir.MaxSteps = max(4, min(64, s.MaxSteps))
	}
	if s.BinarySteps > 0 {
		ir.BinarySteps = max(1, min(12, s.BinarySteps))
	}
	if s.EdgeFade > 0 {
		ir.EdgeFade = clampAtmosphereParam(float64(s.EdgeFade), 0, 0.5)
	}
	return ir
}

// SharpenIR lowers Sharpen into the bundle.postEffects[i] shape.
type SharpenIR struct {
	Strength float64 `json:"strength,omitempty"`
	Clamp    float64 `json:"clamp,omitempty"`
}

func (ir SharpenIR) MarshalJSON() ([]byte, error) {
	type wire SharpenIR
	return json.Marshal(struct {
		Kind string `json:"kind"`
		wire
	}{PostEffectKindSharpen, wire(ir)})
}

func (ir SharpenIR) legacyProps() map[string]any {
	b, _ := ir.MarshalJSON()
	out := map[string]any{}
	_ = json.Unmarshal(b, &out)
	return out
}

func (s Sharpen) lower() SharpenIR {
	ir := SharpenIR{
		Strength: 0.5,
		Clamp:    0.25,
	}
	if s.Strength > 0 {
		ir.Strength = clampAtmosphereParam(float64(s.Strength), 0, 1)
	}
	if s.Clamp > 0 {
		ir.Clamp = clampAtmosphereParam(float64(s.Clamp), 0, 1)
	}
	return ir
}

// WBOITIR lowers WBOIT into the bundle.postEffects[i] shape.
type WBOITIR struct {
	WeightPower float64 `json:"weightPower,omitempty"`
	DepthScale  float64 `json:"depthScale,omitempty"`
	Opacity     float64 `json:"opacity,omitempty"`
}

func (ir WBOITIR) MarshalJSON() ([]byte, error) {
	type wire WBOITIR
	return json.Marshal(struct {
		Kind string `json:"kind"`
		wire
	}{PostEffectKindWBOIT, wire(ir)})
}

func (ir WBOITIR) legacyProps() map[string]any {
	b, _ := ir.MarshalJSON()
	out := map[string]any{}
	_ = json.Unmarshal(b, &out)
	return out
}

func (w WBOIT) lower() WBOITIR {
	ir := WBOITIR{
		WeightPower: 3.0,
		DepthScale:  1.0,
		Opacity:     1.0,
	}
	if w.WeightPower > 0 {
		ir.WeightPower = clampAtmosphereParam(float64(w.WeightPower), 0.5, 8)
	}
	if w.DepthScale > 0 {
		ir.DepthScale = clampAtmosphereParam(float64(w.DepthScale), 0.01, 100)
	}
	if w.Opacity > 0 {
		ir.Opacity = clampAtmosphereParam(float64(w.Opacity), 0, 1)
	}
	return ir
}
