package scene

import (
	"encoding/json"
	"strings"
	"testing"
)

func TestQualityLadderEmptyEmitsNothing(t *testing.T) {
	p := Props{} // no QualityLadder
	ir := p.SceneIR()
	if len(ir.QualityLadder) != 0 {
		t.Errorf("empty QualityLadder should produce empty ir.QualityLadder, got %d", len(ir.QualityLadder))
	}
	if ir.QualityStartRung != 0 {
		t.Errorf("empty QualityLadder should leave QualityStartRung at 0, got %d", ir.QualityStartRung)
	}
	payload, err := json.Marshal(ir)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(payload), "qualityLadder") {
		t.Errorf("empty QualityLadder must not appear in the wire JSON: %s", payload)
	}
	bundle := ir.legacyProps()
	if bundle != nil {
		if _, exists := bundle["qualityLadder"]; exists {
			t.Errorf("empty QualityLadder must not emit qualityLadder key in legacy bundle")
		}
	}
}

func TestQualityLadderRoundTrip(t *testing.T) {
	p := Props{
		QualityLadder: []QualityRung{
			{Name: "raw", ExpensivePassCadence: 1},
			{
				Name:                 "glow",
				PostEffects:          []string{"bloom", "toneMapping"},
				LayerGroups:          []string{"particles", "far-decor"},
				ComputeBudgetScale:   0.5,
				PointBudgetScale:     0.625,
				ExpensivePassCadence: 2,
			},
		},
		QualityStartRung: 1,
	}
	ir := p.SceneIR()
	if len(ir.QualityLadder) != 2 {
		t.Fatalf("ir.QualityLadder len = %d, want 2", len(ir.QualityLadder))
	}
	if ir.QualityStartRung != 1 {
		t.Errorf("ir.QualityStartRung = %d, want 1", ir.QualityStartRung)
	}

	raw := ir.QualityLadder[0]
	if raw.Name != "raw" {
		t.Errorf("rung[0].Name = %q, want %q", raw.Name, "raw")
	}
	if len(raw.PostEffects) != 0 {
		t.Errorf("rung[0].PostEffects = %v, want empty (raw floor)", raw.PostEffects)
	}
	// ComputeBudgetScale zero-value idiom: unset means full budget (1.0),
	// matching Bloom.Scale/SSAO.Bias elsewhere in this package.
	if raw.ComputeBudgetScale != 1 {
		t.Errorf("rung[0].ComputeBudgetScale = %v, want 1 (unset -> full budget default)", raw.ComputeBudgetScale)
	}
	if raw.PointBudgetScale != 1 {
		t.Errorf("rung[0].PointBudgetScale = %v, want 1 (unset -> full budget default)", raw.PointBudgetScale)
	}

	glow := ir.QualityLadder[1]
	if glow.Name != "glow" {
		t.Errorf("rung[1].Name = %q, want %q", glow.Name, "glow")
	}
	if len(glow.PostEffects) != 2 || glow.PostEffects[0] != "bloom" || glow.PostEffects[1] != "toneMapping" {
		t.Errorf("rung[1].PostEffects = %v, want [bloom toneMapping]", glow.PostEffects)
	}
	if len(glow.LayerGroups) != 2 || glow.LayerGroups[0] != "particles" || glow.LayerGroups[1] != "far-decor" {
		t.Errorf("rung[1].LayerGroups = %v, want [particles far-decor]", glow.LayerGroups)
	}
	if glow.ComputeBudgetScale != 0.5 {
		t.Errorf("rung[1].ComputeBudgetScale = %v, want 0.5", glow.ComputeBudgetScale)
	}
	if glow.PointBudgetScale != 0.625 {
		t.Errorf("rung[1].PointBudgetScale = %v, want 0.625", glow.PointBudgetScale)
	}
	if glow.ExpensivePassCadence != 2 {
		t.Errorf("rung[1].ExpensivePassCadence = %v, want 2", glow.ExpensivePassCadence)
	}

	// JSON wire shape.
	payload, err := json.Marshal(ir)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(payload), `"qualityLadder":[`) {
		t.Fatalf("expected qualityLadder in wire JSON: %s", payload)
	}
	if !strings.Contains(string(payload), `"qualityStartRung":1`) {
		t.Fatalf("expected qualityStartRung:1 in wire JSON: %s", payload)
	}
	if !strings.Contains(string(payload), `"pointBudgetScale":0.625`) {
		t.Fatalf("expected pointBudgetScale in wire JSON: %s", payload)
	}

	// legacyProps map-tree path must stay in sync with the JSON path.
	bundle := ir.legacyProps()
	rawList, ok := bundle["qualityLadder"].([]map[string]any)
	if !ok {
		t.Fatalf("bundle.qualityLadder type = %T, want []map[string]any", bundle["qualityLadder"])
	}
	if len(rawList) != 2 {
		t.Fatalf("legacy qualityLadder len = %d, want 2", len(rawList))
	}
	if rawList[1]["name"] != "glow" {
		t.Errorf(`legacy qualityLadder[1].name = %v, want "glow"`, rawList[1]["name"])
	}
	if rawList[1]["pointBudgetScale"] != 0.625 {
		t.Errorf("legacy qualityLadder[1].pointBudgetScale = %v, want 0.625", rawList[1]["pointBudgetScale"])
	}
	if bundle["qualityStartRung"] != 1 {
		t.Errorf("legacy qualityStartRung = %v, want 1", bundle["qualityStartRung"])
	}
}

func TestQualityRungBlankNameGetsIndexFallback(t *testing.T) {
	p := Props{QualityLadder: []QualityRung{{}, {Name: "  "}}}
	ir := p.SceneIR()
	if ir.QualityLadder[0].Name != "rung-0" {
		t.Errorf("rung[0].Name = %q, want %q", ir.QualityLadder[0].Name, "rung-0")
	}
	if ir.QualityLadder[1].Name != "rung-1" {
		t.Errorf("rung[1].Name = %q, want %q", ir.QualityLadder[1].Name, "rung-1")
	}
}

func TestQualityRungClampsOutOfRangeValues(t *testing.T) {
	p := Props{QualityLadder: []QualityRung{
		{Name: "over", ComputeBudgetScale: 4, PointBudgetScale: 4, ExpensivePassCadence: -3},
		{Name: "under", ComputeBudgetScale: -2, PointBudgetScale: -2, ExpensivePassCadence: 0},
	}}
	ir := p.SceneIR()
	if ir.QualityLadder[0].ComputeBudgetScale != 1 {
		t.Errorf("over-range ComputeBudgetScale = %v, want clamped to 1", ir.QualityLadder[0].ComputeBudgetScale)
	}
	if ir.QualityLadder[0].PointBudgetScale != 1 {
		t.Errorf("over-range PointBudgetScale = %v, want clamped to 1", ir.QualityLadder[0].PointBudgetScale)
	}
	if ir.QualityLadder[0].ExpensivePassCadence != 1 {
		t.Errorf("negative ExpensivePassCadence = %v, want clamped to 1", ir.QualityLadder[0].ExpensivePassCadence)
	}
	if ir.QualityLadder[1].ComputeBudgetScale != Zero {
		t.Errorf("under-range ComputeBudgetScale = %v, want clamped to 0", ir.QualityLadder[1].ComputeBudgetScale)
	}
	if ir.QualityLadder[1].PointBudgetScale != Zero {
		t.Errorf("under-range PointBudgetScale = %v, want clamped to 0", ir.QualityLadder[1].PointBudgetScale)
	}
	if ir.QualityLadder[1].ExpensivePassCadence != 1 {
		t.Errorf("zero ExpensivePassCadence = %v, want clamped to 1 (every frame)", ir.QualityLadder[1].ExpensivePassCadence)
	}
}

func TestQualityStartRungClampsOutOfRangeAtLowering(t *testing.T) {
	p := Props{
		QualityLadder:    []QualityRung{{Name: "a"}, {Name: "b"}},
		QualityStartRung: 99,
	}
	ir := p.SceneIR()
	if ir.QualityStartRung != 1 {
		t.Errorf("out-of-range QualityStartRung lowered to %d, want clamped to 1 (last index)", ir.QualityStartRung)
	}

	negative := Props{
		QualityLadder:    []QualityRung{{Name: "a"}, {Name: "b"}},
		QualityStartRung: -5,
	}
	ir2 := negative.SceneIR()
	if ir2.QualityStartRung != 0 {
		t.Errorf("negative QualityStartRung lowered to %d, want clamped to 0", ir2.QualityStartRung)
	}
}

func TestQualityLadderWarningsCombinedWithAdaptiveQuality(t *testing.T) {
	on := true
	p := Props{
		QualityLadder:   []QualityRung{{Name: "a"}},
		AdaptiveQuality: &on,
	}
	warnings := p.QualityLadderWarnings()
	if len(warnings) == 0 {
		t.Fatal("expected a warning when QualityLadder and AdaptiveQuality=true are both authored")
	}
	found := false
	for _, w := range warnings {
		if strings.Contains(w, "AdaptiveQuality") {
			found = true
		}
	}
	if !found {
		t.Errorf("warnings = %v, want one mentioning AdaptiveQuality", warnings)
	}
}

func TestQualityLadderWarningsCleanWhenAdaptiveQualityAbsent(t *testing.T) {
	p := Props{QualityLadder: []QualityRung{{Name: "a", ComputeBudgetScale: 0.5, PointBudgetScale: 0.75, ExpensivePassCadence: 1}}}
	if warnings := p.QualityLadderWarnings(); len(warnings) != 0 {
		t.Errorf("expected no warnings, got %v", warnings)
	}
}

func TestQualityLadderWarningsFlagOutOfRangeValues(t *testing.T) {
	p := Props{
		QualityLadder: []QualityRung{
			{Name: "a", ComputeBudgetScale: 2, PointBudgetScale: 2, ExpensivePassCadence: 0},
		},
		QualityStartRung: 5,
	}
	warnings := p.QualityLadderWarnings()
	if len(warnings) < 4 {
		t.Fatalf("expected warnings for ComputeBudgetScale, PointBudgetScale, ExpensivePassCadence, and QualityStartRung, got %v", warnings)
	}
}

func TestQualityLadderWarningsEmptyForNoLadder(t *testing.T) {
	on := true
	p := Props{AdaptiveQuality: &on} // no ladder at all
	if warnings := p.QualityLadderWarnings(); len(warnings) != 0 {
		t.Errorf("no QualityLadder authored should never warn, got %v", warnings)
	}
}

// --- Layer tagging (Mesh.QualityGroup / ObjectIR.QualityGroup) ---

func TestMeshQualityGroupLowersToObjectIR(t *testing.T) {
	g := Graph{Nodes: []Node{
		Mesh{ID: "far-star", Geometry: SphereGeometry{Radius: 1}, QualityGroup: "particles"},
		Mesh{ID: "hero", Geometry: BoxGeometry{Width: 1, Height: 1, Depth: 1}}, // untagged
	}}
	ir := g.SceneIR()
	if len(ir.Objects) != 2 {
		t.Fatalf("ir.Objects len = %d, want 2", len(ir.Objects))
	}
	if ir.Objects[0].QualityGroup != "particles" {
		t.Errorf("objects[0].QualityGroup = %q, want %q", ir.Objects[0].QualityGroup, "particles")
	}
	if ir.Objects[1].QualityGroup != "" {
		t.Errorf("untagged mesh QualityGroup = %q, want empty", ir.Objects[1].QualityGroup)
	}

	payload, err := json.Marshal(ir.Objects[0])
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(payload), `"qualityGroup":"particles"`) {
		t.Fatalf("expected qualityGroup in wire JSON: %s", payload)
	}
	payload2, err := json.Marshal(ir.Objects[1])
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(payload2), "qualityGroup") {
		t.Fatalf("untagged mesh must not emit qualityGroup key: %s", payload2)
	}

	legacy := ir.Objects[0].legacyProps()
	if legacy["qualityGroup"] != "particles" {
		t.Errorf("legacy objects[0].qualityGroup = %v, want %q", legacy["qualityGroup"], "particles")
	}
}

// --- Layer tagging (Points.QualityGroup / PointsIR.QualityGroup) ---

func TestPointsQualityGroupLowersToPointsIR(t *testing.T) {
	g := Graph{Nodes: []Node{
		Points{ID: "far-dust", Count: 3, Positions: []Vector3{{}, {}, {}}, QualityGroup: "particles"},
		Points{ID: "hero-dust", Count: 1, Positions: []Vector3{{}}}, // untagged
	}}
	ir := g.SceneIR()
	if len(ir.Points) != 2 {
		t.Fatalf("ir.Points len = %d, want 2", len(ir.Points))
	}
	if ir.Points[0].QualityGroup != "particles" {
		t.Errorf("points[0].QualityGroup = %q, want %q", ir.Points[0].QualityGroup, "particles")
	}
	if ir.Points[1].QualityGroup != "" {
		t.Errorf("untagged points QualityGroup = %q, want empty", ir.Points[1].QualityGroup)
	}

	payload, err := json.Marshal(ir.Points[0])
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(payload), `"qualityGroup":"particles"`) {
		t.Fatalf("expected qualityGroup in wire JSON: %s", payload)
	}
	payload2, err := json.Marshal(ir.Points[1])
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(payload2), "qualityGroup") {
		t.Fatalf("untagged points must not emit qualityGroup key: %s", payload2)
	}

	legacy := ir.Points[0].legacyProps()
	if legacy["qualityGroup"] != "particles" {
		t.Errorf("legacy points[0].qualityGroup = %v, want %q", legacy["qualityGroup"], "particles")
	}
	legacy2 := ir.Points[1].legacyProps()
	if _, exists := legacy2["qualityGroup"]; exists {
		t.Errorf("untagged points must not emit qualityGroup key in legacy bundle, got %v", legacy2["qualityGroup"])
	}
}

func TestPointsQualityGroupTrimmedAtLowering(t *testing.T) {
	g := Graph{Nodes: []Node{
		Points{ID: "trimmed", Count: 1, Positions: []Vector3{{}}, QualityGroup: "  particles  "},
	}}
	ir := g.SceneIR()
	if ir.Points[0].QualityGroup != "particles" {
		t.Errorf("Points[0].QualityGroup = %q, want trimmed %q", ir.Points[0].QualityGroup, "particles")
	}
}

// --- Scene-level name mapping for GLB-extracted point layers
// (Props.PointQualityGroups / SceneIR.PointQualityGroups) ---

func TestPointQualityGroupsEmptyEmitsNothing(t *testing.T) {
	p := Props{}
	ir := p.SceneIR()
	if len(ir.PointQualityGroups) != 0 {
		t.Errorf("empty PointQualityGroups should produce empty ir.PointQualityGroups, got %v", ir.PointQualityGroups)
	}
	payload, err := json.Marshal(ir)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(payload), "pointQualityGroups") {
		t.Errorf("empty PointQualityGroups must not appear in the wire JSON: %s", payload)
	}
	bundle := ir.legacyProps()
	if bundle != nil {
		if _, exists := bundle["pointQualityGroups"]; exists {
			t.Errorf("empty PointQualityGroups must not emit pointQualityGroups key in legacy bundle")
		}
	}
}

func TestPointQualityGroupsRoundTrip(t *testing.T) {
	p := Props{
		PointQualityGroups: map[string]string{
			"nebula-layer-03": "particles",
			"  spare  ":       "  far-decor  ",
			"blank-group":     "   ",
			"  ":              "particles",
		},
	}
	ir := p.SceneIR()
	if len(ir.PointQualityGroups) != 2 {
		t.Fatalf("ir.PointQualityGroups len = %d, want 2 (blank name/group and untrimmed keys handled), got %v", len(ir.PointQualityGroups), ir.PointQualityGroups)
	}
	if ir.PointQualityGroups["nebula-layer-03"] != "particles" {
		t.Errorf(`ir.PointQualityGroups["nebula-layer-03"] = %q, want "particles"`, ir.PointQualityGroups["nebula-layer-03"])
	}
	if ir.PointQualityGroups["spare"] != "far-decor" {
		t.Errorf(`ir.PointQualityGroups["spare"] = %q, want "far-decor" (trimmed)`, ir.PointQualityGroups["spare"])
	}

	// JSON wire shape (manifest JSON round trip via SceneIR.MarshalJSON).
	payload, err := json.Marshal(ir)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(payload), `"pointQualityGroups":{`) {
		t.Fatalf("expected pointQualityGroups in wire JSON: %s", payload)
	}
	if !strings.Contains(string(payload), `"nebula-layer-03":"particles"`) {
		t.Fatalf("expected nebula-layer-03 mapping in wire JSON: %s", payload)
	}

	// Round trip back through UnmarshalJSON.
	var decoded SceneIR
	if err := json.Unmarshal(payload, &decoded); err != nil {
		t.Fatal(err)
	}
	if decoded.PointQualityGroups["nebula-layer-03"] != "particles" {
		t.Errorf("decoded PointQualityGroups[nebula-layer-03] = %q, want %q", decoded.PointQualityGroups["nebula-layer-03"], "particles")
	}
	if decoded.PointQualityGroups["spare"] != "far-decor" {
		t.Errorf("decoded PointQualityGroups[spare] = %q, want %q", decoded.PointQualityGroups["spare"], "far-decor")
	}

	// legacyProps map-tree path must stay in sync with the JSON path.
	bundle := ir.legacyProps()
	groups, ok := bundle["pointQualityGroups"].(map[string]string)
	if !ok {
		t.Fatalf("bundle.pointQualityGroups type = %T, want map[string]string", bundle["pointQualityGroups"])
	}
	if groups["nebula-layer-03"] != "particles" {
		t.Errorf(`legacy pointQualityGroups["nebula-layer-03"] = %v, want "particles"`, groups["nebula-layer-03"])
	}

	// Full Props LegacyProps() path nests it under "scene".
	full := p.LegacyProps()
	sceneMap, ok := full["scene"].(map[string]any)
	if !ok {
		t.Fatalf("LegacyProps()[scene] type = %T, want map[string]any", full["scene"])
	}
	if _, exists := sceneMap["pointQualityGroups"]; !exists {
		t.Errorf("LegacyProps()[scene] missing pointQualityGroups key: %v", sceneMap)
	}
}

func TestAutoQualityGovernorDefaultsResolveToAutoBudget(t *testing.T) {
	g := AutoQualityGovernor{}.Resolve()
	if g.TargetFrameMS != 33.3 || g.SevereFrameMS != 50 || g.CooldownMS != 1500 || g.SevereCooldownMS != 750 {
		t.Errorf("resolved defaults = %+v, want target 33.3 severe 50 cooldown 1500 severeCooldown 750", g)
	}
	if g.BadFrames != 20 || g.SevereFrames != 3 || g.PromoteFrames != 120 || g.PromoteThreshold != 0.7 {
		t.Errorf("resolved counts = bad %d severe %d promote %d threshold %v, want 20/3/120/0.7", g.BadFrames, g.SevereFrames, g.PromoteFrames, g.PromoteThreshold)
	}
	// An authored cooldown is honored as written, never raised to the old
	// 5000 ms floor.
	g = AutoQualityGovernor{CooldownMS: 2000}.Resolve()
	if g.CooldownMS != 2000 || g.SevereCooldownMS != 750 {
		t.Errorf("authored cooldown resolved = %v/%v, want 2000/750", g.CooldownMS, g.SevereCooldownMS)
	}
}

// TestAutoQualityGovernorConvergesFromSevereGPUFrames simulates the
// GOSX-01 field conditions: a top rung costing 47-70 ms GPU per frame
// (12-19 fps) drains down a five-rung ladder whose per-rung costs are
// [12 24 39 58 70] ms. The governor must reach a rung whose p95 is
// <= 33.3 ms promptly, stop producing >50 ms stalls, and then stay put
// (no oscillation) for hundreds of further frames.
func TestAutoQualityGovernorConvergesFromSevereGPUFrames(t *testing.T) {
	costs := []float64{12, 24, 39, 58, 70}
	pattern := []float64{1.0, 1.08, 0.92, 1.05, 0.97, 1.02}
	state := NewAutoQualityGovernorState(AutoQualityGovernor{}, len(costs), len(costs)-1)
	var now float64
	frame := 0
	convergedAtFrame := -1
	var convergedAtMS float64
	lastChangeFrame := -1
	stallsAfterConverge := 0
	stallsInLastWindow := 0
	for ; frame < 900; frame++ {
		ms := costs[state.RungIndex] * pattern[frame%len(pattern)]
		// Snow-sheet condition: the top rung reads the full 47-70 ms band.
		if state.RungIndex == len(costs)-1 && ms < 47 {
			ms = 47 + ms*0.3
		}
		now += ms
		changed, _ := state.Observe(ms, now)
		if changed {
			lastChangeFrame = frame
		}
		if convergedAtFrame < 0 && state.P95FrameMS > 0 && state.P95FrameMS <= 33.3 && ms <= 33.3 {
			convergedAtFrame = frame
			convergedAtMS = now
		}
		if convergedAtFrame >= 0 && ms > 50 {
			stallsAfterConverge++
		}
		if frame >= 700 && ms > 50 {
			stallsInLastWindow++
		}
	}
	if convergedAtFrame < 0 {
		t.Fatalf("governor never reached p95 <= 33.3 ms; final rung %d p95 %v ewma %v", state.RungIndex, state.P95FrameMS, state.EWMAFrameMS)
	}
	if convergedAtFrame > 60 || convergedAtMS > 3000 {
		t.Errorf("convergence too slow: frame %d at %.0f ms, want within 60 frames / 3000 ms", convergedAtFrame, convergedAtMS)
	}
	if stallsAfterConverge > 0 {
		t.Errorf("%d frames over 50 ms after convergence, want 0 (no repeated >50 ms stalls)", stallsAfterConverge)
	}
	if stallsInLastWindow > 0 {
		t.Errorf("%d frames over 50 ms in the final window, want 0", stallsInLastWindow)
	}
	if state.P95FrameMS > 33.3 {
		t.Errorf("final p95 = %.2f ms, want <= 33.3", state.P95FrameMS)
	}
	if lastChangeFrame > 400 {
		t.Errorf("rung still changing at frame %d (oscillation); last change must precede the settle window", lastChangeFrame)
	}
	if state.Transitions > 6 {
		t.Errorf("transitions = %d, want <= 6 for a 5-rung ladder walk-down", state.Transitions)
	}
}

func TestAutoQualityGovernorSevereMultiStepAndFastCooldown(t *testing.T) {
	state := NewAutoQualityGovernorState(AutoQualityGovernor{}, 5, 4)
	var now float64
	observe := func(ms float64) (bool, string) {
		now += ms
		return state.Observe(ms, now)
	}
	// Egregious misses drop two rungs on the third severe frame.
	changed, reason := false, ""
	for i := 0; i < 3; i++ {
		changed, reason = observe(62)
	}
	if !changed || reason != "severe" {
		t.Fatalf("third severe frame: changed=%v reason=%q, want severe demotion", changed, reason)
	}
	if state.RungIndex != 2 {
		t.Fatalf("rung after egregious severe demote = %d, want 2 (two steps from 4)", state.RungIndex)
	}
	firstDemoteAt := now
	// A second severe demote becomes available on the 750 ms severe clock,
	// well inside the 1500 ms sustained cooldown.
	secondAt := -1.0
	for i := 0; i < 40 && secondAt < 0; i++ {
		c, r := observe(62)
		if c && r == "severe" {
			secondAt = now
		}
	}
	if secondAt < 0 {
		t.Fatal("no second severe demote within 40 frames at 62 ms")
	}
	if delta := secondAt - firstDemoteAt; delta >= 1500 {
		t.Errorf("second severe demote after %.0f ms, want < 1500 ms sustained cooldown (severe fast path)", delta)
	}
}

func TestAutoQualityGovernorSustainedDemotionWithoutSevereStalls(t *testing.T) {
	state := NewAutoQualityGovernorState(AutoQualityGovernor{TargetFrameMS: 16.7}, 3, 2)
	var now float64
	// 20 ms frames against a 16.7 ms target: sustained misses (ewma/p95
	// above budget), never severe (20 < 33.4 and < 50). Demotion needs the
	// full BadFrames count, matching the TS governor contract.
	for i := 0; i < 19; i++ {
		now += 20
		if changed, _ := state.Observe(20, now); changed {
			t.Fatalf("demoted after %d sustained frames, want BadFrames=20", i+1)
		}
	}
	now += 20
	changed, reason := state.Observe(20, now)
	if !changed || reason != "sustained" || state.RungIndex != 1 {
		t.Errorf("20th sustained frame: changed=%v reason=%q rung=%d, want sustained demote to rung 1", changed, reason, state.RungIndex)
	}
}

func TestPropsAutoQualityGovernorRoundTrip(t *testing.T) {
	p := Props{
		AdaptiveCooldownMS:       1500,
		AdaptiveSevereCooldownMS: 750,
		AutoQualityGovernor:      &AutoQualityGovernor{TargetFrameMS: 33.3},
	}
	ir := p.SceneIR()
	if ir.AdaptiveCooldownMS != 1500 || ir.AdaptiveSevereCooldownMS != 750 {
		t.Errorf("IR cooldowns = %v/%v, want 1500/750", ir.AdaptiveCooldownMS, ir.AdaptiveSevereCooldownMS)
	}
	if ir.AutoQualityGovernor == nil || ir.AutoQualityGovernor.TargetFrameMS != 33.3 || ir.AutoQualityGovernor.BadFrames != 20 {
		t.Fatalf("IR governor = %+v, want resolved target 33.3 badFrames 20", ir.AutoQualityGovernor)
	}
	payload, err := json.Marshal(ir)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(payload), `"adaptiveCooldownMS":1500`) || !strings.Contains(string(payload), `"autoQualityGovernor"`) {
		t.Errorf("wire JSON missing governor keys: %s", payload)
	}
	bundle := ir.legacyProps()
	if bundle["adaptiveCooldownMS"] != 1500.0 {
		t.Errorf("legacyProps adaptiveCooldownMS = %v, want 1500", bundle["adaptiveCooldownMS"])
	}
	govMap, ok := bundle["autoQualityGovernor"].(map[string]any)
	if !ok || govMap["cooldownMS"] != 1500.0 {
		t.Errorf("legacyProps autoQualityGovernor = %v, want cooldownMS 1500", bundle["autoQualityGovernor"])
	}
	legacy := p.LegacyProps()
	if legacy["adaptiveCooldownMS"] != 1500.0 || legacy["adaptiveSevereCooldownMS"] != 750.0 {
		t.Errorf("LegacyProps cooldowns = %v/%v, want 1500/750", legacy["adaptiveCooldownMS"], legacy["adaptiveSevereCooldownMS"])
	}
	// Unauthored scenes emit nothing (byte-identical wire).
	plain := Props{}.SceneIR()
	if plain.AdaptiveCooldownMS != 0 || plain.AutoQualityGovernor != nil {
		t.Errorf("unauthored Props must not emit governor state: %+v", plain.AutoQualityGovernor)
	}
}

// Settings the browser reads by these names must reach the scene as authored.
func TestOutputAndQualitySettingsArrive(t *testing.T) {
	yes, no := true, false
	cases := []struct {
		name    string
		props   Props
		want    []string
		missing []string
	}{
		{name: "governor sends only what is set",
			props:   Props{AutoQualityGovernor: &AutoQualityGovernor{CooldownMS: 8000}},
			want:    []string{`"cooldownMS":8000`, `"adaptiveCooldownMS":8000`},
			missing: []string{"targetFrameMS", "autoQualityTargetFrameMS", "severeFrameMS", "promoteFrames", "promoteThreshold"}},
		{name: "governor fields",
			props: Props{AutoQualityGovernor: &AutoQualityGovernor{TargetFrameMS: 100, SevereFrameMS: 200, SevereCooldownMS: 60, BadFrames: 7, SevereFrames: 2, PromoteFrames: 40, PromoteThreshold: 0.5}},
			want:  []string{`"targetFrameMS":100`, `"severeFrameMS":200`, `"severeCooldownMS":60`, `"badFrames":7`, `"severeFrames":2`, `"promoteFrames":40`, `"promoteThreshold":0.5`}},
		{name: "rung zero budgets and caps",
			props: Props{QualityLadder: []QualityRung{{ComputeBudgetScale: Zero, PointBudgetScale: -1, AuxiliaryScale: 0.5, MSAASampleCap: 2, SelectiveSpecular: &no}}},
			want:  []string{`"computeBudgetScale":1e-30`, `"pointBudgetScale":1e-30`, `"auxiliaryScale":0.5`, `"msaaSampleCap":2`, `"selectiveSpecular":false`}},
		{name: "canvas and upscaling",
			props: Props{CanvasAlpha: &no, Environment: Environment{ToneMapping: "agx",
				TAAU:   &TAAUConfig{Enabled: yes, ReactiveMask: yes, HistoryWeight: Zero, Sharpness: Zero},
				Optics: &OpticsConfig{Enabled: yes, ToneMapping: OpticsPBRNeutral, EDRHeadroom: 2.5}}},
			want: []string{`"canvasAlpha":false`, `"reactiveMask":true`, `"historyWeight":1e-30`, `"sharpness":1e-30`, `"edrHeadroom":2.5`, `"toneMapping":"pbr-neutral"`, `"environment":true`, `"temporal-upscale"`}},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			raw, err := json.Marshal(c.props)
			if err != nil {
				t.Fatal(err)
			}
			for _, want := range c.want {
				if !strings.Contains(string(raw), want) {
					t.Errorf("missing %s in %s", want, raw)
				}
			}
			for _, key := range c.missing {
				if strings.Contains(string(raw), key) {
					t.Errorf("%s is sent without being set: %s", key, raw)
				}
			}
		})
	}
}

func TestFlagshipSendsItsHighlightHeadroom(t *testing.T) {
	props := New().WithFlagshipPipeline(nil, WithFlagshipEDR(3)).Props()
	if props.Environment.Optics == nil || props.Environment.Optics.EDRHeadroom != 3 || props.WebGPUToneMapping != "extended" {
		t.Fatalf("optics %+v, tone mapping %q", props.Environment.Optics, props.WebGPUToneMapping)
	}
}
