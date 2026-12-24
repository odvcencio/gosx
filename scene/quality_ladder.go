package scene

import (
	"math"
	"slices"
	"strings"
)

// QualityRungIR is the typed compatibility record for one QualityRung,
// lowered from Props.QualityLadder into the legacy scene.qualityLadder[i]
// prop bag shape the client governor reads. See QualityRung for field
// semantics; this type additionally guarantees the lowering-time
// normalization (clamped ranges, non-empty Name) documented on
// resolveQualityRung.
type QualityRungIR struct {
	Detail               *bool    `json:"detail,omitempty"`
	Name                 string   `json:"name,omitempty"`
	PostEffects          []string `json:"postEffects,omitempty"`
	LayerGroups          []string `json:"layerGroups,omitempty"`
	ComputeBudgetScale   float64  `json:"computeBudgetScale,omitempty"`
	PointBudgetScale     float64  `json:"pointBudgetScale,omitempty"`
	ExpensivePassCadence int      `json:"expensivePassCadence,omitempty"`
	AuxiliaryScale       float64  `json:"auxiliaryScale,omitempty"`
	MSAASampleCap        int      `json:"msaaSampleCap,omitempty"`
	SelectiveSpecular    *bool    `json:"selectiveSpecular,omitempty"`
}

// QualityRung is one authored step of a Props.QualityLadder.
//
// Design law (verbatim from the product owner): "Lower fidelity should never
// feel fuzzy or badly blurry. Everything should read cleanly always."
// Degradation reduces WORK (effects, layers, particle budgets, cadence),
// never CLARITY. This struct has NO resolution/DPR/postFX-pixel-budget field
// — that is enforced by construction, not by a runtime check, because there
// is nothing to check: a ladder author physically cannot author a
// resolution-ish knob here. Low rungs converge toward the crisp RAW
// composite (post-FX off, native DPR) — never toward a blurred full-effects
// scene scaled down.
type QualityRung struct {
	// Detail overrides the browser default: off at rung zero, on above it.
	Detail *bool
	// Name is a stable, author-chosen label surfaced verbatim on
	// data-gosx-scene3d-quality-rung-name and in quality-rung-transition
	// events. An empty Name falls back to "rung-<index>" at lowering time.
	Name string

	// PostEffects lists the post-processing effect kinds (e.g. "bloom",
	// "toneMapping", "fxaa") or CustomPost.Name values admitted at this
	// rung. Empty means "raw" — post-FX off, the crisp native-DPR composite
	// the PRIME DIRECTIVE calls the floor every rung converges toward.
	//
	// Composes with the G1 live-patchable postFXMaxPixels mechanism: an
	// admitted effect always runs at full postFX resolution. An effect not
	// listed here is simply ABSENT at this rung — never rendered at reduced
	// resolution.
	PostEffects []string

	// LayerGroups lists the author-tagged Mesh.QualityGroup and
	// Points.QualityGroup values visible at this rung (including points
	// layers gated indirectly via Props.PointQualityGroups, e.g. GLB-baked
	// layers extracted by name). A mesh or points layer with no QualityGroup
	// (and no PointQualityGroups mapping, for name-extracted points) is
	// unconditionally visible at every rung; LayerGroups only gates
	// meshes/points that opted in. Toggling is instant (no transition) — the
	// app choreographs any visual blending itself.
	LayerGroups []string

	// ComputeBudgetScale scales particle/compute counts at this rung where
	// the runtime supports it. Range [0, 1]; 1 = full authored budget,
	// values are clamped at lowering time. Zero means unset (full budget);
	// use scene.Zero or a negative value to ask for none.
	//
	// The client runtime scales authored ComputeParticles counts before bundle
	// creation, passes bundle.computeBudgetScale to scale VolumetricFog froxel
	// dispatch dimensions, and forwards it to Elio scene compute graphs, in
	// addition to publishing data-gosx-scene3d-quality-rung-compute-budget-scale.
	// A graph reads it as a parameter named computeBudgetScale; its dispatch
	// sizes are not scaled, and a budget of none stops the graphs.
	ComputeBudgetScale float64

	// PointBudgetScale scales Points draw counts at this rung. Range [0, 1];
	// 1 = full authored point budget, values are clamped at lowering time.
	// The runtime preserves every admitted point layer and draws a stable
	// stratified sample for each layer, so demotion reduces work without
	// dropping layer categories or reducing resolution. Zero means unset (full
	// budget); use scene.Zero or a negative value to draw no points.
	PointBudgetScale float64

	// ExpensivePassCadence: 1 = run every frame, N = run every Nth frame.
	// This is a WORK reduction (allowed by the design law), not a
	// resolution reduction. Values below 1 are clamped to 1 at lowering.
	//
	// The mount publishes the active rung's cadence on the render bundle. Both
	// renderers then redraw a light's shadow map every Nth frame and keep it,
	// with its matrices, in between. The tiles of a shadow atlas do not follow
	// the cadence. WebGPU also keeps the normal/roughness (AO/SSR) prepass on
	// frames where frameSeq % cadence != 0. The browser runs those passes at
	// least every 8th frame, and draws the last frame of a scene that stops
	// moving in full.
	ExpensivePassCadence int

	// AuxiliaryScale scales the size of auxiliary passes (ocean reflections)
	// at this rung, in (0, 1]; below 1 the planar reflection pass is skipped.
	// Zero means unset (full size). Used by the WebGL2 renderer.
	AuxiliaryScale float64

	// MSAASampleCap limits the samples per pixel of the antialiased post
	// target at this rung; 1 turns that antialiasing off. Zero means no cap.
	// Used by the WebGL2 renderer when the scene has post effects.
	MSAASampleCap int

	// SelectiveSpecular set to false makes specular-only bloom use the whole
	// image at this rung, which skips a second render target. Nil keeps the
	// scene's choice. Used by the WebGL2 renderer.
	SelectiveSpecular *bool
}

// resolveQualityRung normalizes one authored QualityRung for IR emission:
// clamps ComputeBudgetScale and PointBudgetScale to [0,1],
// ExpensivePassCadence to >=1, and falls back to "rung-<index>" when Name
// is blank. Called once per rung by sceneIR() below.
func resolveQualityRung(r QualityRung, index int) QualityRungIR {
	name := strings.TrimSpace(r.Name)
	if name == "" {
		name = "rung-" + intString(index)
	}
	// ComputeBudgetScale follows the same "zero means unset, gets the sane
	// default" idiom used throughout postfx_ir.go (Bloom.Scale, SSAO.Bias,
	// etc.): a rung author who says nothing gets the full authored budget,
	// not an accidentally-starved 0.
	scale := r.ComputeBudgetScale
	if scale == 0 {
		scale = 1
	} else if scale < 0 {
		scale = Zero // a plain 0 would be left out and read as unset
	} else if scale > 1 {
		scale = 1
	}
	pointScale := r.PointBudgetScale
	if pointScale == 0 {
		pointScale = 1
	} else if pointScale < 0 {
		pointScale = Zero
	} else if pointScale > 1 {
		pointScale = 1
	}
	cadence := r.ExpensivePassCadence
	if cadence < 1 {
		cadence = 1
	}
	var postEffects []string
	for _, e := range r.PostEffects {
		e = strings.TrimSpace(e)
		if e != "" {
			postEffects = append(postEffects, e)
		}
	}
	var layerGroups []string
	for _, g := range r.LayerGroups {
		g = strings.TrimSpace(g)
		if g != "" {
			layerGroups = append(layerGroups, g)
		}
	}
	return QualityRungIR{
		Detail:               r.Detail,
		Name:                 name,
		PostEffects:          postEffects,
		LayerGroups:          layerGroups,
		ComputeBudgetScale:   scale,
		PointBudgetScale:     pointScale,
		ExpensivePassCadence: cadence,
		AuxiliaryScale:       math.Max(0, math.Min(1, r.AuxiliaryScale)),
		MSAASampleCap:        max(0, r.MSAASampleCap),
		SelectiveSpecular:    r.SelectiveSpecular,
	}
}

// legacyProps mirrors QualityRungIR's json tags for the map-tree
// Props.LegacyProps() path (SceneIR.legacyProps()) — kept in sync with the
// struct tags by hand, same convention as the rest of this file's IR types
// (see e.g. ObjectIR.legacyProps()).
func (r QualityRungIR) legacyProps() map[string]any {
	out := map[string]any{}
	setBool(out, "detail", r.Detail)
	setString(out, "name", r.Name)
	if len(r.PostEffects) > 0 {
		out["postEffects"] = append([]string(nil), r.PostEffects...)
	}
	if len(r.LayerGroups) > 0 {
		out["layerGroups"] = append([]string(nil), r.LayerGroups...)
	}
	setNumeric(out, "computeBudgetScale", r.ComputeBudgetScale)
	setNumeric(out, "pointBudgetScale", r.PointBudgetScale)
	setInt(out, "expensivePassCadence", r.ExpensivePassCadence)
	setNumeric(out, "auxiliaryScale", r.AuxiliaryScale)
	setInt(out, "msaaSampleCap", r.MSAASampleCap)
	setBool(out, "selectiveSpecular", r.SelectiveSpecular)
	return out
}

// sceneIR lowers a []QualityRung into the wire IR shape. Returns nil for an
// empty/nil ladder so SceneIR.QualityLadder stays omitted (no ladder
// authored — legacy dprCap-tier client behavior applies).
func qualityLadderSceneIR(rungs []QualityRung) []QualityRungIR {
	if len(rungs) == 0 {
		return nil
	}
	out := make([]QualityRungIR, 0, len(rungs))
	for i, r := range rungs {
		out = append(out, resolveQualityRung(r, i))
	}
	return out
}

// resolveQualityStartRung clamps QualityStartRung into a valid index for a
// non-empty ladder. Returns 0 for an empty ladder (the field is meaningless
// there) regardless of the input value.
func resolveQualityStartRung(rungs []QualityRung, start int) int {
	if len(rungs) == 0 {
		return 0
	}
	if start < 0 {
		return 0
	}
	if start >= len(rungs) {
		return len(rungs) - 1
	}
	return start
}

// QualityLadderWarnings validates a QualityLadder authoring for the
// anti-patterns the PRIME DIRECTIVE rules out that a Go struct alone cannot
// enforce (there is no resolution/DPR field to check — see QualityRung's
// doc comment; that half of the design law is enforced by construction).
// Warnings are advisory: the runtime still degrades gracefully even if a
// warning fires, but authors should fix the underlying ambiguity.
//
// Call with the Props values directly: p.QualityLadderWarnings().
func (p Props) QualityLadderWarnings() []string {
	return qualityLadderWarnings(p.QualityLadder, p.QualityStartRung, p.AdaptiveQuality)
}

func qualityLadderWarnings(rungs []QualityRung, startRung int, adaptiveQuality *bool) []string {
	if len(rungs) == 0 {
		return nil
	}
	var warnings []string
	// A ladder supersedes the legacy dprCap-tier adaptiveQuality governor
	// entirely (see the G2 client governor) — authoring both is not a hard
	// conflict (the client always prefers the ladder), but it silently
	// strands the adaptiveQuality config, which is very likely not what the
	// author intended.
	if adaptiveQuality != nil && *adaptiveQuality {
		warnings = append(warnings, "QualityLadder is authored alongside AdaptiveQuality=true (dprCap tiers); "+
			"the ladder supersedes the dprCap-tier governor and AdaptiveQuality's tier/profile behavior will not run — "+
			"remove one of the two to avoid ambiguity")
	}
	if startRung < 0 || startRung >= len(rungs) {
		warnings = append(warnings, "QualityStartRung "+intString(startRung)+" is out of range for a "+
			intString(len(rungs))+"-rung QualityLadder; it will be clamped to a valid index")
	}
	for i, r := range rungs {
		if r.ComputeBudgetScale < 0 || r.ComputeBudgetScale > 1 {
			warnings = append(warnings, "QualityLadder["+intString(i)+"].ComputeBudgetScale must be in [0,1]; it will be clamped")
		}
		if r.PointBudgetScale < 0 || r.PointBudgetScale > 1 {
			warnings = append(warnings, "QualityLadder["+intString(i)+"].PointBudgetScale must be in [0,1]; it will be clamped")
		}
		if r.ExpensivePassCadence < 1 {
			warnings = append(warnings, "QualityLadder["+intString(i)+"].ExpensivePassCadence must be >= 1; it will be clamped to 1")
		}
	}
	return warnings
}

// ---------------------------------------------------------------------------
// AutoQualityGovernor (GOSX-01): the deterministic Go mirror of the client
// runtime's adaptive-quality governors (sceneUpdateQualityLadder in
// mount-quality.ts and the dprCap-tier body in the WebGL mount module).
//
// Diagnosis this encodes: at Quality ultra/Auto on Chrome WebGPU the scene
// ran 12-19 fps (GPU 47-70 ms) because demotion needed 20 sustained misses
// behind a hard 5000 ms cooldown floor per rung, the EWMA (0.84 decay) and
// the p95 (recomputed every 10th sample) lagged badly, and more than ten
// seconds could pass before the governor reached a rung whose cost fits the
// frame budget. The fix, mirrored here and in the TS governors:
//
//   - fast EWMA (0.65 decay) and p95 recomputed on every sample;
//   - a severe-miss fast path: frames over the severe threshold (50 ms, or
//     2x target when that is lower) demote after SevereFrames samples on a
//     short SevereCooldownMS clock, bypassing the sustained cooldown;
//   - an egregious miss (>= 50 ms while the EWMA already exceeds 1.6x
//     target) drops two rungs at once, so a 70 ms rung converges in one
//     decision instead of walking down rung by rung;
//   - the sustained/promote cooldown defaults to 1500 ms (authored
//     Props.AdaptiveCooldownMS wins), never a hard 5000 ms floor;
//   - a rung change discards the timing window (the cost model just
//     changed), which stops stale 70 ms samples from forcing overshoot
//     demotions to the floor;
//   - promotion stays hysteretic: PromoteFrames consecutive headroom
//     frames, further multiplied by 2^backoff after each demotion.
// ---------------------------------------------------------------------------

// AutoQualityGovernorDefaults are the resolved defaults for a zero
// AutoQualityGovernor. TargetFrameMS defaults to 33.3 ms: the Auto shipping
// budget from the GOSX-01 acceptance check (p95 <= 33.3 ms, >= 30 fps).
// Authors targeting a locked 60 fps should set TargetFrameMS to ~16.7.
const (
	AutoQualityDefaultTargetMS         = 33.3
	AutoQualityDefaultSevereMS         = 50.0
	AutoQualityDefaultCooldownMS       = 1500.0
	AutoQualityDefaultSevereCooldownMS = 750.0
	AutoQualityDefaultBadFrames        = 20
	AutoQualityDefaultSevereFrames     = 3
	AutoQualityDefaultPromoteFrames    = 120
	AutoQualityDefaultPromoteThreshold = 0.7
)

// AutoQualityGovernor is the authored configuration for the auto quality
// governor. The zero value is valid and resolves to the defaults above;
// attach it as Props.AutoQualityGovernor or tune Props.AdaptiveCooldownMS /
// Props.AdaptiveSevereCooldownMS directly.
type AutoQualityGovernor struct {
	// TargetFrameMS is the frame budget samples are judged against.
	TargetFrameMS float64
	// SevereFrameMS is the absolute stall threshold; the effective severe
	// threshold is min(SevereFrameMS, 2*TargetFrameMS) so a 60 fps target
	// keeps its historical >2x severe rule.
	SevereFrameMS float64
	// CooldownMS gates sustained demotions and promotions.
	CooldownMS float64
	// SevereCooldownMS gates consecutive severe demotions (the fast path).
	SevereCooldownMS float64
	// BadFrames is the sustained-miss count that demotes on CooldownMS.
	BadFrames int
	// SevereFrames is the severe-miss count that demotes on
	// SevereCooldownMS.
	SevereFrames int
	// PromoteFrames is the consecutive headroom-frame count that promotes
	// one rung (before the demotion backoff multiplier).
	PromoteFrames int
	// PromoteThreshold is the headroom fraction of TargetFrameMS a frame
	// must beat to count toward promotion.
	PromoteThreshold float64
}

// Resolve returns the governor config with defaults filled and ranges
// clamped: non-finite or non-positive fields take their defaults, cooldowns
// clamp to [100, 10000] ms with the severe cooldown never above the
// sustained cooldown, counts clamp to >= 1, and PromoteThreshold clamps to
// (0, 0.95].
func (g AutoQualityGovernor) Resolve() AutoQualityGovernor {
	out := g
	if !(out.TargetFrameMS > 0) || math.IsInf(out.TargetFrameMS, 0) {
		out.TargetFrameMS = AutoQualityDefaultTargetMS
	}
	if !(out.SevereFrameMS > 0) || math.IsInf(out.SevereFrameMS, 0) {
		out.SevereFrameMS = AutoQualityDefaultSevereMS
	}
	if !(out.CooldownMS > 0) || math.IsInf(out.CooldownMS, 0) {
		out.CooldownMS = AutoQualityDefaultCooldownMS
	} else {
		out.CooldownMS = math.Max(100, math.Min(10000, out.CooldownMS))
	}
	if !(out.SevereCooldownMS > 0) || math.IsInf(out.SevereCooldownMS, 0) {
		out.SevereCooldownMS = math.Min(AutoQualityDefaultSevereCooldownMS, out.CooldownMS)
	} else {
		out.SevereCooldownMS = math.Max(50, math.Min(10000, out.SevereCooldownMS))
	}
	if out.SevereCooldownMS > out.CooldownMS {
		out.SevereCooldownMS = out.CooldownMS
	}
	if out.BadFrames < 1 {
		out.BadFrames = AutoQualityDefaultBadFrames
	}
	if out.SevereFrames < 1 {
		out.SevereFrames = AutoQualityDefaultSevereFrames
	}
	if out.PromoteFrames < 1 {
		out.PromoteFrames = AutoQualityDefaultPromoteFrames
	}
	if !(out.PromoteThreshold > 0) || math.IsInf(out.PromoteThreshold, 0) {
		out.PromoteThreshold = AutoQualityDefaultPromoteThreshold
	} else if out.PromoteThreshold > 0.95 {
		out.PromoteThreshold = 0.95
	}
	return out
}

// severeThresholdMS is the effective severe-miss threshold for a resolved
// config: min(SevereFrameMS, 2*target), floored at 1.5*target so a tiny
// target cannot make ordinary frames severe.
func (g AutoQualityGovernor) severeThresholdMS() float64 {
	sev := math.Min(g.SevereFrameMS, 2*g.TargetFrameMS)
	if sev <= g.TargetFrameMS {
		sev = float64(1.5 * g.TargetFrameMS)
	}
	return sev
}

// AutoQualityGovernorIR is the wire shape of a resolved governor.
type AutoQualityGovernorIR struct {
	TargetFrameMS    float64 `json:"targetFrameMS,omitempty"`
	SevereFrameMS    float64 `json:"severeFrameMS,omitempty"`
	CooldownMS       float64 `json:"cooldownMS,omitempty"`
	SevereCooldownMS float64 `json:"severeCooldownMS,omitempty"`
	BadFrames        int     `json:"badFrames,omitempty"`
	SevereFrames     int     `json:"severeFrames,omitempty"`
	PromoteFrames    int     `json:"promoteFrames,omitempty"`
	PromoteThreshold float64 `json:"promoteThreshold,omitempty"`
}

// autoQualityGovernorSceneIR clamps the authored settings with Resolve. The
// fields whose defaults differ in the browser are sent only when authored, so
// that setting a cooldown alone does not change them.
func autoQualityGovernorSceneIR(authored AutoQualityGovernor) *AutoQualityGovernorIR {
	g := authored.Resolve()
	if !(authored.TargetFrameMS > 0) {
		g.TargetFrameMS = 0
	}
	if !(authored.SevereFrameMS > 0) {
		g.SevereFrameMS = 0
	}
	if !(authored.PromoteFrames > 0) {
		g.PromoteFrames = 0
	}
	if !(authored.PromoteThreshold > 0) {
		g.PromoteThreshold = 0
	}
	return &AutoQualityGovernorIR{
		TargetFrameMS: g.TargetFrameMS, SevereFrameMS: g.SevereFrameMS,
		CooldownMS: g.CooldownMS, SevereCooldownMS: g.SevereCooldownMS,
		BadFrames: g.BadFrames, SevereFrames: g.SevereFrames,
		PromoteFrames: g.PromoteFrames, PromoteThreshold: g.PromoteThreshold,
	}
}

func (g AutoQualityGovernorIR) legacyProps() map[string]any {
	out := map[string]any{}
	setNumeric(out, "targetFrameMS", g.TargetFrameMS)
	setNumeric(out, "severeFrameMS", g.SevereFrameMS)
	setNumeric(out, "cooldownMS", g.CooldownMS)
	setNumeric(out, "severeCooldownMS", g.SevereCooldownMS)
	setInt(out, "badFrames", g.BadFrames)
	setInt(out, "severeFrames", g.SevereFrames)
	setInt(out, "promoteFrames", g.PromoteFrames)
	setNumeric(out, "promoteThreshold", g.PromoteThreshold)
	return out
}

// autoQualityGovernorAuthored reports whether any governor knob was set on
// Props, so the IR/legacy props stay byte-identical for scenes that author
// nothing (the client defaults then apply, which are these same defaults).
func (p Props) autoQualityGovernorAuthored() bool {
	return p.AutoQualityGovernor != nil || p.AdaptiveCooldownMS > 0 || p.AdaptiveSevereCooldownMS > 0
}

// autoQualityGovernorConfig merges the authored governor settings of these
// Props: an authored AutoQualityGovernor wins field by field over the
// Adaptive* props, and AdaptiveTargetFrameMS supplies the target when the
// governor itself does not set one.
func (p Props) autoQualityGovernorConfig() AutoQualityGovernor {
	var g AutoQualityGovernor
	if p.AutoQualityGovernor != nil {
		g = *p.AutoQualityGovernor
	}
	if g.TargetFrameMS <= 0 && p.AdaptiveTargetFrameMS > 0 {
		g.TargetFrameMS = p.AdaptiveTargetFrameMS
	}
	if g.CooldownMS <= 0 && p.AdaptiveCooldownMS > 0 {
		g.CooldownMS = p.AdaptiveCooldownMS
	}
	if g.SevereCooldownMS <= 0 && p.AdaptiveSevereCooldownMS > 0 {
		g.SevereCooldownMS = p.AdaptiveSevereCooldownMS
	}
	return g
}

// AutoQualityGovernorState is the deterministic governor state machine.
// Feed it measured frame times (GPU ms when available, else frame ms) and
// a monotonic millisecond clock via Observe; it steps RungIndex down on
// sustained/severe misses and up after sustained headroom, exactly like
// the TS ladder governor. Rung 0 is the floor; higher indexes are richer.
type AutoQualityGovernorState struct {
	Config AutoQualityGovernor
	// RungCount is the ladder length; demotion never goes below 0 and
	// promotion never above RungCount-1.
	RungCount int
	RungIndex int

	LastFrameMS  float64
	EWMAFrameMS  float64
	P95FrameMS   float64
	ValidSamples int
	BadFrames    int
	GoodFrames   int
	SevereFrames int
	// CooldownUntilMS gates sustained demotions and promotions.
	CooldownUntilMS float64
	// SevereCooldownUntilMS gates the severe fast path; it is shorter than
	// CooldownUntilMS after a severe demotion, so consecutive severe rungs
	// converge in ~750 ms steps instead of 5 s wall-clock traps.
	SevereCooldownUntilMS float64
	// PromotionBackoff doubles the required headroom frames per demotion
	// (capped at 2^3) and decays by one on each promotion.
	PromotionBackoff int
	// Transitions counts rung changes (diagnostics/tests).
	Transitions int

	samples [120]float64
	n       int
	cursor  int
}

// NewAutoQualityGovernorState builds a governor for a ladder of rungCount
// rungs starting at startRung (clamped). A zero config resolves to the
// GOSX-01 defaults (33.3 ms target, 1500/750 ms cooldowns).
func NewAutoQualityGovernorState(cfg AutoQualityGovernor, rungCount, startRung int) *AutoQualityGovernorState {
	if rungCount < 1 {
		rungCount = 1
	}
	if startRung < 0 {
		startRung = 0
	} else if startRung >= rungCount {
		startRung = rungCount - 1
	}
	return &AutoQualityGovernorState{Config: cfg.Resolve(), RungCount: rungCount, RungIndex: startRung}
}

func (s *AutoQualityGovernorState) recordSample(frameMS float64) {
	s.LastFrameMS = frameMS
	s.ValidSamples++
	if s.EWMAFrameMS > 0 {
		s.EWMAFrameMS = float64(s.EWMAFrameMS*0.65) + float64(frameMS*0.35)
	} else {
		s.EWMAFrameMS = frameMS
	}
	if s.n < len(s.samples) {
		s.samples[s.n] = frameMS
		s.n++
	} else {
		s.samples[s.cursor] = frameMS
		s.cursor = (s.cursor + 1) % len(s.samples)
	}
	// p95 is recomputed on every sample: the old every-10th-sample cadence
	// let a stale window keep the governor miss-classifying for ~120 stale
	// samples after a weather/pass transition.
	sorted := make([]float64, s.n)
	copy(sorted, s.samples[:s.n])
	slices.Sort(sorted)
	idx := int(math.Ceil(float64(float64(s.n)*0.95))) - 1
	if idx < 0 {
		idx = 0
	} else if idx >= s.n {
		idx = s.n - 1
	}
	s.P95FrameMS = sorted[idx]
}

func (s *AutoQualityGovernorState) resetWindow() {
	// A rung change changes the cost model; stale samples from the old rung
	// must not force further demotions (overshoot to the floor) or block
	// promotion. Mirror of the TS governors' SetRung window reset.
	s.n = 0
	s.cursor = 0
	s.EWMAFrameMS = s.LastFrameMS
	s.P95FrameMS = s.LastFrameMS
}

func (s *AutoQualityGovernorState) setRung(next int, reason string, nowMS float64) (bool, string) {
	if next < 0 {
		next = 0
	} else if next >= s.RungCount {
		next = s.RungCount - 1
	}
	if next == s.RungIndex {
		return false, ""
	}
	demoting := next < s.RungIndex
	if demoting && s.PromotionBackoff < 3 {
		s.PromotionBackoff++
	}
	if !demoting && s.PromotionBackoff > 0 {
		s.PromotionBackoff--
	}
	s.RungIndex = next
	s.Transitions++
	cooldown := s.Config.CooldownMS
	if reason == "severe" {
		cooldown = s.Config.SevereCooldownMS
	}
	s.CooldownUntilMS = nowMS + cooldown
	s.SevereCooldownUntilMS = nowMS + s.Config.SevereCooldownMS
	s.BadFrames = 0
	s.GoodFrames = 0
	s.SevereFrames = 0
	s.resetWindow()
	return true, reason
}

// Observe feeds one measured frame time. It returns changed=true and the
// reason ("severe", "sustained", or "recovered") when the rung moved.
// Non-positive or non-finite samples are ignored (no timing source).
func (s *AutoQualityGovernorState) Observe(frameMS, nowMS float64) (changed bool, reason string) {
	if !(frameMS > 0) || math.IsInf(frameMS, 0) || math.IsNaN(frameMS) {
		return false, ""
	}
	s.recordSample(frameMS)
	cfg := s.Config
	target := cfg.TargetFrameMS
	severe := frameMS > cfg.severeThresholdMS()
	misses := s.EWMAFrameMS > target*1.15 || s.P95FrameMS > target*1.35
	promoteEligible := frameMS < target*cfg.PromoteThreshold
	switch {
	case misses:
		s.BadFrames++
		s.GoodFrames = 0
	case promoteEligible:
		s.GoodFrames++
		s.BadFrames = 0
	default:
		s.BadFrames = 0
		s.GoodFrames = 0
	}
	if severe {
		s.SevereFrames++
	} else {
		s.SevereFrames = 0
	}

	severeReady := s.SevereFrames >= cfg.SevereFrames && nowMS >= s.SevereCooldownUntilMS
	sustainedReady := s.BadFrames >= cfg.BadFrames && nowMS >= s.CooldownUntilMS
	if severeReady || sustainedReady {
		steps := 1
		if severeReady && frameMS >= AutoQualityDefaultSevereMS && s.EWMAFrameMS > target*1.6 {
			steps = 2
		}
		reason = "sustained"
		if severeReady {
			reason = "severe"
		}
		return s.setRung(s.RungIndex-steps, reason, nowMS)
	}
	promoteNeed := cfg.PromoteFrames
	if s.PromotionBackoff > 0 {
		promoteNeed *= 1 << s.PromotionBackoff
	}
	if nowMS >= s.CooldownUntilMS && s.GoodFrames >= promoteNeed {
		return s.setRung(s.RungIndex+1, "recovered", nowMS)
	}
	return false, ""
}
