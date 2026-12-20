package audio

import (
	"math"

	"m31labs.dev/gosx/game"
)

const (
	// MaxDirectOcclusionRays is the maximum number of listener-to-source rays
	// traced per occlusion solve (1 center + 8 aperture rays).
	MaxDirectOcclusionRays = 9

	// MaxReflectionRays is the fixed number of early-reflection probe directions
	// traced from the sound source.
	MaxReflectionRays = 10

	// DefaultMaxOcclusionRaysPerTick is the default ray/probe budget applied
	// by OcclusionScheduler when MaxRaysPerTick is unspecified.
	DefaultMaxOcclusionRaysPerTick = 64
)

// RaycastHit describes a geometry intersection along an acoustic probe ray.
// Adapters over scene.Raycast or physics.World.Raycast only need to populate
// Distance, Normal (and optionally Point, Transmittance, Absorption).
type RaycastHit struct {
	Distance      float64
	Point         game.Vec3
	Normal        game.Vec3
	Transmittance float64 // [0, 1] direct energy passed through the surface (0 = solid wall).
	Absorption    float64 // [0, 1] surface absorption for reflections (<= 0 uses DefaultWallAbsorption).
}

// RaycastFunc queries world geometry along a ray from origin in unit direction
// dir up to maxDist world units. It returns (hit, true) if geometry blocks the
// ray before maxDist, or (zero, false) when the segment is clear.
type RaycastFunc func(origin, dir game.Vec3, maxDist float64) (RaycastHit, bool)

// OcclusionConfig tunes multi-ray direct occlusion and early reflections.
// Zero fields use sensible physical defaults.
type OcclusionConfig struct {
	SourceRadius          float64 // Aperture radius around source for peripheral rays (default 0.35 m).
	ProbeRayCount         int     // Direct rays in [1, MaxDirectOcclusionRays] (default 5).
	MaxReflectionDistance float64 // Max early-reflection probe distance in meters (default 24.0).
	DefaultWallAbsorption float64 // Default surface absorption in [0, 1) when hit.Absorption <= 0 (default 0.30).
	MinDirectGain         float64 // Residual direct-path gain floor when fully occluded (default 0.12).
	SpeedOfSound          float64 // Propagation speed in m/s (default 343.0).
	HitEpsilon            float64 // Self-intersection clearance in meters (default 1e-3).
}

func (c OcclusionConfig) withDefaults() OcclusionConfig {
	if c.SourceRadius <= 0 {
		c.SourceRadius = 0.35
	}
	if c.ProbeRayCount <= 0 {
		c.ProbeRayCount = 5
	} else if c.ProbeRayCount > MaxDirectOcclusionRays {
		c.ProbeRayCount = MaxDirectOcclusionRays
	}
	if c.MaxReflectionDistance <= 0 {
		c.MaxReflectionDistance = 24.0
	}
	if c.DefaultWallAbsorption <= 0 || c.DefaultWallAbsorption >= 1 {
		c.DefaultWallAbsorption = 0.30
	}
	if c.MinDirectGain < 0 || c.MinDirectGain > 1 {
		c.MinDirectGain = 0.12
	} else if c.MinDirectGain == 0 {
		c.MinDirectGain = 0.12
	}
	if c.SpeedOfSound <= 0 {
		c.SpeedOfSound = 343.0
	}
	if c.HitEpsilon <= 0 {
		c.HitEpsilon = 1e-3
	}
	return c
}

// EarlyReflection describes one unobstructed first-order reflection tap.
type EarlyReflection struct {
	Point        game.Vec3
	Normal       game.Vec3
	PathLength   float64
	DelaySeconds float64
	Gain         float64
}

// OcclusionResult holds the solved direct-path occlusion and early reflections.
// Reflections is fixed-capacity so solving per frame performs zero allocations.
type OcclusionResult struct {
	DirectDistance       float64
	Transmittance        float64
	Occlusion            float64
	CutoffHz             float64
	DirectGain           float64
	EarlyReflectionGain  float64
	EarlyReflectionDelay float64
	ReflectionCount      int
	Reflections          [MaxReflectionRays]EarlyReflection
}

// OcclusionSolver couples multi-ray direct transmittance with first-order early
// reflection attenuation over an abstract RaycastFunc.
type OcclusionSolver struct {
	Config OcclusionConfig
}

// NewOcclusionSolver constructs a solver with normalized defaults.
func NewOcclusionSolver(cfg OcclusionConfig) *OcclusionSolver {
	return &OcclusionSolver{Config: cfg.withDefaults()}
}

var reflectionProbeDirs = [MaxReflectionRays]game.Vec3{
	{X: 1, Y: 0, Z: 0},
	{X: -1, Y: 0, Z: 0},
	{X: 0, Y: 1, Z: 0},
	{X: 0, Y: -1, Z: 0},
	{X: 0, Y: 0, Z: 1},
	{X: 0, Y: 0, Z: -1},
	{X: 0.7071067811865475, Y: 0, Z: 0.7071067811865475},
	{X: -0.7071067811865475, Y: 0, Z: 0.7071067811865475},
	{X: 0.7071067811865475, Y: 0, Z: -0.7071067811865475},
	{X: -0.7071067811865475, Y: 0, Z: -0.7071067811865475},
}

func vecSub(a, b game.Vec3) game.Vec3 {
	return game.Vec3{X: a.X - b.X, Y: a.Y - b.Y, Z: a.Z - b.Z}
}

func vecAddScale(a, d game.Vec3, s float64) game.Vec3 {
	return game.Vec3{X: a.X + d.X*s, Y: a.Y + d.Y*s, Z: a.Z + d.Z*s}
}

func vecScale(v game.Vec3, s float64) game.Vec3 {
	return game.Vec3{X: v.X * s, Y: v.Y * s, Z: v.Z * s}
}

func vecDot(a, b game.Vec3) float64 {
	return a.X*b.X + a.Y*b.Y + a.Z*b.Z
}

func vecCross(a, b game.Vec3) game.Vec3 {
	return game.Vec3{
		X: a.Y*b.Z - a.Z*b.Y,
		Y: a.Z*b.X - a.X*b.Z,
		Z: a.X*b.Y - a.Y*b.X,
	}
}

func vecLen(v game.Vec3) float64 {
	return math.Sqrt(v.X*v.X + v.Y*v.Y + v.Z*v.Z)
}

func vecNormalize(v game.Vec3) (game.Vec3, float64) {
	l := vecLen(v)
	if l <= 1e-12 {
		return game.Vec3{}, 0
	}
	inv := 1.0 / l
	return game.Vec3{X: v.X * inv, Y: v.Y * inv, Z: v.Z * inv}, l
}

// Solve computes direct multi-ray occlusion and early reflections between
// listener and source.
func (s *OcclusionSolver) Solve(listener, source game.Vec3, raycast RaycastFunc) OcclusionResult {
	var res OcclusionResult
	s.SolveInto(listener, source, raycast, &res)
	return res
}

// SolveInto populates out with direct multi-ray occlusion and early reflections
// without allocating.
func (s *OcclusionSolver) SolveInto(listener, source game.Vec3, raycast RaycastFunc, out *OcclusionResult) {
	s.solveIntoBudgeted(listener, source, raycast, out, -1, true, false)
}

func (s *OcclusionSolver) solveIntoBudgeted(
	listener, source game.Vec3,
	raycast RaycastFunc,
	out *OcclusionResult,
	rayBudget int,
	allowReflections bool,
	keepExistingReflections bool,
) int {
	if out == nil {
		return 0
	}
	var prevReflGain float64
	var prevReflDelay float64
	var prevReflCount int
	var prevRefls [MaxReflectionRays]EarlyReflection
	if keepExistingReflections {
		prevReflGain = out.EarlyReflectionGain
		prevReflDelay = out.EarlyReflectionDelay
		prevReflCount = out.ReflectionCount
		prevRefls = out.Reflections
	}
	*out = OcclusionResult{}
	cfg := s.Config.withDefaults()

	delta := vecSub(source, listener)
	fwd, dist := vecNormalize(delta)
	out.DirectDistance = dist

	if raycast == nil || dist <= cfg.HitEpsilon {
		out.Transmittance = 1
		out.Occlusion = 0
		out.CutoffHz = OcclusionCutoffHz(0)
		out.DirectGain = 1
		if keepExistingReflections {
			out.EarlyReflectionGain = prevReflGain
			out.EarlyReflectionDelay = prevReflDelay
			out.ReflectionCount = prevReflCount
			out.Reflections = prevRefls
		}
		return 0
	}

	raysUsed := 0
	raysRemaining := rayBudget
	hasBudget := rayBudget >= 0

	// Build orthonormal aperture basis perpendicular to listener -> source.
	ref := game.Vec3{Y: 1}
	if math.Abs(fwd.Y) > 0.95 {
		ref = game.Vec3{X: 1}
	}
	right, _ := vecNormalize(vecCross(fwd, ref))
	up, _ := vecNormalize(vecCross(right, fwd))

	// Center ray carries weight 2.0; peripheral aperture rays carry weight 1.0.
	const centerWeight = 2.0
	var weightedTrans float64
	var totalWeight float64
	if !hasBudget || raysRemaining >= 1 {
		weightedTrans = centerWeight * evalDirectRay(listener, source, cfg, raycast)
		totalWeight = centerWeight
		raysUsed++
		if hasBudget {
			raysRemaining--
		}
	}

	periphCount := cfg.ProbeRayCount - 1
	for i := 0; i < periphCount; i++ {
		if hasBudget && raysRemaining < 1 {
			break
		}
		angle := 2.0 * math.Pi * float64(i) / float64(periphCount)
		offset := vecAddScale(vecAddScale(source, right, math.Cos(angle)*cfg.SourceRadius), up, math.Sin(angle)*cfg.SourceRadius)
		weightedTrans += evalDirectRay(listener, offset, cfg, raycast)
		totalWeight += 1.0
		raysUsed++
		if hasBudget {
			raysRemaining--
		}
	}

	if totalWeight > 0 {
		out.Transmittance = clamp01(weightedTrans / totalWeight)
	} else {
		out.Transmittance = 1
	}
	out.Occlusion = clamp01(1.0 - out.Transmittance)
	out.CutoffHz = OcclusionCutoffHz(out.Occlusion)
	out.DirectGain = cfg.MinDirectGain + (1.0-cfg.MinDirectGain)*out.Transmittance

	if !allowReflections {
		if keepExistingReflections {
			out.EarlyReflectionGain = prevReflGain
			out.EarlyReflectionDelay = prevReflDelay
			out.ReflectionCount = prevReflCount
			out.Reflections = prevRefls
		}
		return raysUsed
	}

	// First-order early reflections traced from source -> wall -> listener.
	var sumG2 float64
	var weightedDelay float64
	var sumG float64

	for k := 0; k < MaxReflectionRays; k++ {
		// Reserve up to 2 rays per probe (probe + optional visibility check) so
		// we never exceed the budget or treat an unchecked visibility ray as clear.
		if hasBudget && raysRemaining < 2 {
			break
		}
		dir := reflectionProbeDirs[k]
		hit, ok := raycast(source, dir, cfg.MaxReflectionDistance)
		raysUsed++
		if hasBudget {
			raysRemaining--
		}
		if !ok || hit.Distance <= cfg.HitEpsilon || hit.Distance >= cfg.MaxReflectionDistance {
			continue
		}

		hitPt := hit.Point
		if hitPt == (game.Vec3{}) {
			hitPt = vecAddScale(source, dir, hit.Distance)
		}
		normal, nLen := vecNormalize(hit.Normal)
		if nLen <= 1e-6 {
			normal = game.Vec3{X: -dir.X, Y: -dir.Y, Z: -dir.Z}
		} else if vecDot(normal, dir) > 0 {
			normal = game.Vec3{X: -normal.X, Y: -normal.Y, Z: -normal.Z}
		}

		originBounce := vecAddScale(hitPt, normal, cfg.HitEpsilon)
		toListener, dPL := vecNormalize(vecSub(listener, originBounce))
		if dPL <= cfg.HitEpsilon || vecDot(normal, toListener) <= 0 {
			continue
		}

		visMax := dPL - cfg.HitEpsilon
		visScale := 1.0
		if visMax > cfg.HitEpsilon {
			visHit, blocked := raycast(originBounce, toListener, visMax)
			raysUsed++
			if hasBudget {
				raysRemaining--
			}
			if blocked && visHit.Distance > cfg.HitEpsilon && visHit.Distance < visMax {
				visScale = clamp01(visHit.Transmittance)
				if visScale <= 0 {
					continue
				}
			}
		}

		// Specular reflection vector R = dir - 2*dot(dir, n)*n.
		dn := vecDot(dir, normal)
		reflDir := game.Vec3{
			X: dir.X - 2.0*dn*normal.X,
			Y: dir.Y - 2.0*dn*normal.Y,
			Z: dir.Z - 2.0*dn*normal.Z,
		}
		align := 0.5 + 0.5*vecDot(reflDir, toListener)
		if align < 0.15 {
			align = 0.15
		}

		absorption := hit.Absorption
		if absorption <= 0 {
			absorption = cfg.DefaultWallAbsorption
		}
		reflectance := clamp01(1.0 - absorption)

		pathLen := hit.Distance + dPL
		excessDist := pathLen - dist
		if excessDist < 0 {
			excessDist = 0
		}
		delaySec := excessDist / cfg.SpeedOfSound
		spread := 1.0 / (1.0 + 0.1*pathLen)
		tapGain := clamp01(reflectance * align * spread * visScale)
		if tapGain <= 1e-4 {
			continue
		}

		idx := out.ReflectionCount
		out.Reflections[idx] = EarlyReflection{
			Point:        hitPt,
			Normal:       normal,
			PathLength:   pathLen,
			DelaySeconds: delaySec,
			Gain:         tapGain,
		}
		out.ReflectionCount++
		sumG2 += tapGain * tapGain
		weightedDelay += tapGain * delaySec
		sumG += tapGain
	}

	if sumG > 0 {
		out.EarlyReflectionGain = clamp01(math.Sqrt(sumG2))
		out.EarlyReflectionDelay = weightedDelay / sumG
	}
	return raysUsed
}

func evalDirectRay(listener, target game.Vec3, cfg OcclusionConfig, raycast RaycastFunc) float64 {
	rDir, rDist := vecNormalize(vecSub(target, listener))
	if rDist <= cfg.HitEpsilon {
		return 1.0
	}
	maxDist := rDist - cfg.HitEpsilon
	if maxDist <= 0 {
		return 1.0
	}
	hit, ok := raycast(listener, rDir, maxDist)
	if ok && hit.Distance > cfg.HitEpsilon && hit.Distance < maxDist {
		return clamp01(hit.Transmittance)
	}
	return 1.0
}

// SmoothOcclusion smoothly interpolates prev toward target over dtSeconds using
// an exponential half-life filter, preventing abrupt filter jumps across corners.
func SmoothOcclusion(prev, target OcclusionResult, dtSeconds, halfLifeSeconds float64) OcclusionResult {
	if dtSeconds <= 0 || halfLifeSeconds <= 0 {
		return target
	}
	alpha := 1.0 - math.Exp(-math.Ln2*dtSeconds/halfLifeSeconds)
	out := target
	out.Transmittance = clamp01(prev.Transmittance + (target.Transmittance-prev.Transmittance)*alpha)
	out.Occlusion = clamp01(1.0 - out.Transmittance)
	out.CutoffHz = OcclusionCutoffHz(out.Occlusion)
	out.DirectGain = clamp01(prev.DirectGain + (target.DirectGain-prev.DirectGain)*alpha)
	out.EarlyReflectionGain = clamp01(prev.EarlyReflectionGain + (target.EarlyReflectionGain-prev.EarlyReflectionGain)*alpha)
	out.EarlyReflectionDelay = math.Max(0, prev.EarlyReflectionDelay+(target.EarlyReflectionDelay-prev.EarlyReflectionDelay)*alpha)
	return out
}

// ApplyOcclusion applies solved occlusion (low-pass cutoff, direct gain, and
// early reflections) onto an active SFXVoice.
func ApplyOcclusion(v *SFXVoice, res OcclusionResult) error {
	if v == nil {
		return nil
	}
	return v.ApplyOcclusionResult(res)
}

// OcclusionScheduleConfig bounds per-tick acoustic occlusion raycast work
// across large scenes while providing priority and round-robin fairness.
type OcclusionScheduleConfig struct {
	MaxRaysPerTick           int     // Hard cap on raycast calls executed per Step (<= 0 uses DefaultMaxOcclusionRaysPerTick).
	MaxSourcesPerTick        int     // Optional cap on sources refreshed per Step (<= 0 unlimited beyond MaxRaysPerTick).
	DisableReflections       bool    // Trace direct occlusion rays only when true.
	SmoothingHalfLifeSeconds float64 // Exponential smoothing half-life applied every Step (<= 0 snaps immediately).
}

func (c OcclusionScheduleConfig) withDefaults() OcclusionScheduleConfig {
	if c.MaxRaysPerTick <= 0 {
		c.MaxRaysPerTick = DefaultMaxOcclusionRaysPerTick
	}
	if c.MaxSourcesPerTick < 0 {
		c.MaxSourcesPerTick = 0
	}
	if c.SmoothingHalfLifeSeconds < 0 || math.IsNaN(c.SmoothingHalfLifeSeconds) || math.IsInf(c.SmoothingHalfLifeSeconds, 0) {
		c.SmoothingHalfLifeSeconds = 0
	}
	return c
}

// OcclusionScheduleStats reports work performed during a scheduler Step.
type OcclusionScheduleStats struct {
	Tick           uint64
	ActiveSources  int
	SourcesChecked int
	RaysUsed       int
	RayBudget      int
	PendingSources int
}

type scheduledOcclusionSource struct {
	id              uint64
	pos             game.Vec3
	priority        float64
	hasSolved       bool
	lastUpdatedTick uint64
	target          OcclusionResult
	current         OcclusionResult
	pickedTick      uint64
}

// OcclusionScheduler schedules multi-source acoustic occlusion solves under a
// fixed per-tick ray/probe budget using priority weighting with aging and
// round-robin tie breaking so high-priority sources stay responsive and no
// source starves.
type OcclusionScheduler struct {
	solver    *OcclusionSolver
	Config    OcclusionScheduleConfig
	sources   []scheduledOcclusionSource
	indexByID map[uint64]int
	tick      uint64
	stats     OcclusionScheduleStats
}

// NewOcclusionScheduler constructs a budgeted occlusion scheduler around solver.
// If solver is nil, a default OcclusionSolver is created.
func NewOcclusionScheduler(solver *OcclusionSolver, cfg OcclusionScheduleConfig) *OcclusionScheduler {
	if solver == nil {
		solver = NewOcclusionSolver(OcclusionConfig{})
	}
	return &OcclusionScheduler{
		solver:    solver,
		Config:    cfg.withDefaults(),
		indexByID: make(map[uint64]int),
	}
}

func normalizeSourcePriority(priority float64) float64 {
	if priority <= 0 || math.IsNaN(priority) || math.IsInf(priority, 0) {
		return 1.0
	}
	return priority
}

// SetSource registers or updates a tracked acoustic source position and
// scheduling priority weight (<= 0 defaults to 1.0).
func (s *OcclusionScheduler) SetSource(id uint64, pos game.Vec3, priority float64) {
	if s == nil {
		return
	}
	p := normalizeSourcePriority(priority)
	if idx, ok := s.indexByID[id]; ok {
		s.sources[idx].pos = pos
		s.sources[idx].priority = p
		return
	}
	s.indexByID[id] = len(s.sources)
	s.sources = append(s.sources, scheduledOcclusionSource{
		id:       id,
		pos:      pos,
		priority: p,
	})
}

// Remove stops tracking the source with the given ID.
func (s *OcclusionScheduler) Remove(id uint64) bool {
	if s == nil {
		return false
	}
	idx, ok := s.indexByID[id]
	if !ok {
		return false
	}
	last := len(s.sources) - 1
	if idx != last {
		moved := s.sources[last]
		s.sources[idx] = moved
		s.indexByID[moved.id] = idx
	}
	s.sources[last] = scheduledOcclusionSource{}
	s.sources = s.sources[:last]
	delete(s.indexByID, id)
	return true
}

// Clear removes all tracked sources and resets the tick counter.
func (s *OcclusionScheduler) Clear() {
	if s == nil {
		return
	}
	s.sources = s.sources[:0]
	for k := range s.indexByID {
		delete(s.indexByID, k)
	}
	s.tick = 0
	s.stats = OcclusionScheduleStats{}
}

// Count returns the number of currently tracked sources.
func (s *OcclusionScheduler) Count() int {
	if s == nil {
		return 0
	}
	return len(s.sources)
}

// Stats returns metrics from the most recent Step.
func (s *OcclusionScheduler) Stats() OcclusionScheduleStats {
	if s == nil {
		return OcclusionScheduleStats{}
	}
	return s.stats
}

// Result returns the latest smoothed OcclusionResult for id. The boolean is
// false if id is not registered or has not yet been solved.
func (s *OcclusionScheduler) Result(id uint64) (OcclusionResult, bool) {
	if s == nil {
		return OcclusionResult{}, false
	}
	idx, ok := s.indexByID[id]
	if !ok || !s.sources[idx].hasSolved {
		return OcclusionResult{}, false
	}
	return s.sources[idx].current, true
}

func distSq3(a, b game.Vec3) float64 {
	dx := a.X - b.X
	dy := a.Y - b.Y
	dz := a.Z - b.Z
	return dx*dx + dy*dy + dz*dz
}

func betterCandidate(a, b *scheduledOcclusionSource, tick uint64, listener game.Vec3) bool {
	// Always solve never-solved sources first so new sounds start accurate.
	if a.hasSolved != b.hasSolved {
		return !a.hasSolved
	}
	if !a.hasSolved {
		if a.priority != b.priority {
			return a.priority > b.priority
		}
		da := distSq3(a.pos, listener)
		db := distSq3(b.pos, listener)
		if da != db {
			return da < db
		}
		return a.id < b.id
	}
	waitA := tick - a.lastUpdatedTick
	waitB := tick - b.lastUpdatedTick
	scoreA := float64(waitA) * a.priority
	scoreB := float64(waitB) * b.priority
	if scoreA != scoreB {
		return scoreA > scoreB
	}
	// Exact round-robin tie break: whichever source waited more ticks goes first.
	if waitA != waitB {
		return waitA > waitB
	}
	da := distSq3(a.pos, listener)
	db := distSq3(b.pos, listener)
	if da != db {
		return da < db
	}
	return a.id < b.id
}

// Step refreshes the highest-ranked tracked sources within MaxRaysPerTick (and
// optional MaxSourcesPerTick), advances exponential smoothing for all solved
// sources, and performs zero heap allocations.
func (s *OcclusionScheduler) Step(listener game.Vec3, dtSeconds float64, raycast RaycastFunc) OcclusionScheduleStats {
	if s == nil {
		return OcclusionScheduleStats{}
	}
	cfg := s.Config.withDefaults()
	s.Config = cfg
	s.tick++
	tick := s.tick

	if s.solver == nil {
		s.solver = NewOcclusionSolver(OcclusionConfig{})
	}
	solverCfg := s.solver.Config.withDefaults()
	directCost := solverCfg.ProbeRayCount
	raysRemaining := cfg.MaxRaysPerTick
	maxSources := len(s.sources)
	if cfg.MaxSourcesPerTick > 0 && cfg.MaxSourcesPerTick < maxSources {
		maxSources = cfg.MaxSourcesPerTick
	}
	// Minimum rays required before starting another source solve. If the total
	// per-tick budget is smaller than ProbeRayCount, still allow a single
	// truncated direct solve so the scheduler never deadlocks.
	minRaysToStart := directCost
	if minRaysToStart > cfg.MaxRaysPerTick {
		minRaysToStart = cfg.MaxRaysPerTick
	}

	sourcesChecked := 0
	raysUsed := 0
	for sourcesChecked < maxSources {
		if raycast != nil && raysRemaining < minRaysToStart {
			break
		}
		bestIdx := -1
		for i := range s.sources {
			cand := &s.sources[i]
			if cand.pickedTick == tick {
				continue
			}
			if bestIdx < 0 || betterCandidate(cand, &s.sources[bestIdx], tick, listener) {
				bestIdx = i
			}
		}
		if bestIdx < 0 {
			break
		}

		src := &s.sources[bestIdx]
		src.pickedTick = tick

		allowRefl := !cfg.DisableReflections
		keepPrevRefl := false
		if raycast != nil && allowRefl && src.hasSolved && raysRemaining < directCost+2 {
			// Tight remaining budget on a previously solved source: refresh
			// direct occlusion cleanly without clearing existing reflections.
			allowRefl = false
			keepPrevRefl = true
		}

		used := s.solver.solveIntoBudgeted(listener, src.pos, raycast, &src.target, raysRemaining, allowRefl, keepPrevRefl)
		raysUsed += used
		raysRemaining -= used
		if raysRemaining < 0 {
			raysRemaining = 0
		}

		if !src.hasSolved {
			src.current = src.target
			src.hasSolved = true
		}
		src.lastUpdatedTick = tick
		sourcesChecked++
	}

	// Smooth all solved sources each tick so transitions stay fluid even between refreshes.
	for i := range s.sources {
		src := &s.sources[i]
		if !src.hasSolved {
			continue
		}
		if cfg.SmoothingHalfLifeSeconds > 0 && dtSeconds > 0 {
			src.current = SmoothOcclusion(src.current, src.target, dtSeconds, cfg.SmoothingHalfLifeSeconds)
		} else {
			src.current = src.target
		}
	}

	s.stats = OcclusionScheduleStats{
		Tick:           tick,
		ActiveSources:  len(s.sources),
		SourcesChecked: sourcesChecked,
		RaysUsed:       raysUsed,
		RayBudget:      cfg.MaxRaysPerTick,
		PendingSources: len(s.sources) - sourcesChecked,
	}
	return s.stats
}
