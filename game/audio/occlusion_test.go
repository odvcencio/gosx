package audio

import (
	"math"
	"testing"

	"m31labs.dev/gosx/game"
)

type boxAABB struct {
	minX, minY, minZ float64
	maxX, maxY, maxZ float64
	transmittance    float64
	absorption       float64
}

func (b boxAABB) intersect(origin, dir game.Vec3, maxDist float64) (RaycastHit, bool) {
	tMin := 0.0
	tMax := maxDist
	var hitNormal game.Vec3

	checkAxis := func(o, d, bMin, bMax float64, nx, ny, nz float64) bool {
		if math.Abs(d) < 1e-12 {
			return o >= bMin && o <= bMax
		}
		invD := 1.0 / d
		t1 := (bMin - o) * invD
		t2 := (bMax - o) * invD
		nSign := -1.0
		if t1 > t2 {
			t1, t2 = t2, t1
			nSign = 1.0
		}
		if t1 > tMin {
			tMin = t1
			hitNormal = game.Vec3{X: nx * nSign, Y: ny * nSign, Z: nz * nSign}
		}
		if t2 < tMax {
			tMax = t2
		}
		return tMin <= tMax
	}

	if !checkAxis(origin.X, dir.X, b.minX, b.maxX, 1, 0, 0) {
		return RaycastHit{}, false
	}
	if !checkAxis(origin.Y, dir.Y, b.minY, b.maxY, 0, 1, 0) {
		return RaycastHit{}, false
	}
	if !checkAxis(origin.Z, dir.Z, b.minZ, b.maxZ, 0, 0, 1) {
		return RaycastHit{}, false
	}
	if tMin <= 0 || tMin >= maxDist {
		return RaycastHit{}, false
	}
	return RaycastHit{
		Distance:      tMin,
		Point:         vecAddScale(origin, dir, tMin),
		Normal:        hitNormal,
		Transmittance: b.transmittance,
		Absorption:    b.absorption,
	}, true
}

func raycastBoxes(boxes []boxAABB) RaycastFunc {
	return func(origin, dir game.Vec3, maxDist float64) (RaycastHit, bool) {
		var best RaycastHit
		found := false
		bestDist := maxDist
		for _, b := range boxes {
			if hit, ok := b.intersect(origin, dir, bestDist); ok {
				best = hit
				bestDist = hit.Distance
				found = true
			}
		}
		return best, found
	}
}

func TestOcclusionSolverOpenPartialAndSolid(t *testing.T) {
	solver := NewOcclusionSolver(OcclusionConfig{
		SourceRadius:  0.5,
		ProbeRayCount: 5,
		MinDirectGain: 0.1,
	})
	listener := game.Vec3{X: 0, Y: 0, Z: 0}
	source := game.Vec3{X: 0, Y: 0, Z: -10}

	// 1. Nil raycaster -> unoccluded.
	open := solver.Solve(listener, source, nil)
	if open.Transmittance != 1 || open.Occlusion != 0 || open.CutoffHz != 20000 || open.DirectGain != 1 {
		t.Fatalf("unexpected open result: %+v", open)
	}

	// 2. Solid wall covering entire source aperture -> full occlusion.
	solidWall := []boxAABB{{minX: -5, minY: -5, minZ: -6, maxX: 5, maxY: 5, maxZ: -5}}
	solid := solver.Solve(listener, source, raycastBoxes(solidWall))
	if solid.Transmittance != 0 || solid.Occlusion != 1 || solid.CutoffHz != 300 || math.Abs(solid.DirectGain-0.1) > 1e-9 {
		t.Fatalf("unexpected solid wall occlusion: %+v", solid)
	}

	// 3. Semi-transparent wall (Transmittance = 0.4).
	glassWall := []boxAABB{{minX: -5, minY: -5, minZ: -6, maxX: 5, maxY: 5, maxZ: -5, transmittance: 0.4}}
	glass := solver.Solve(listener, source, raycastBoxes(glassWall))
	if math.Abs(glass.Transmittance-0.4) > 1e-6 || math.Abs(glass.Occlusion-0.6) > 1e-6 {
		t.Fatalf("unexpected porous wall transmittance: %+v", glass)
	}
	if glass.CutoffHz <= 300 || glass.CutoffHz >= 20000 {
		t.Fatalf("unexpected glass cutoff Hz: %v", glass.CutoffHz)
	}

	// 4. Doorway edge: pillar blocks X <= 0.1 so center and left aperture rays hit,
	// while right aperture ray clears the edge.
	doorEdge := []boxAABB{{minX: -5, minY: -5, minZ: -6, maxX: 0.1, maxY: 5, maxZ: -5}}
	partial := solver.Solve(listener, source, raycastBoxes(doorEdge))
	if partial.Occlusion <= 0 || partial.Occlusion >= 1 {
		t.Fatalf("expected partial occlusion at doorway edge, got %+v", partial)
	}
	if partial.CutoffHz <= 300 || partial.CutoffHz >= 20000 {
		t.Fatalf("expected intermediate cutoff Hz at doorway edge, got %v", partial.CutoffHz)
	}
}

func TestOcclusionSolverEarlyReflectionsAroundObstacle(t *testing.T) {
	solver := NewOcclusionSolver(OcclusionConfig{
		MaxReflectionDistance: 20,
		DefaultWallAbsorption: 0.25,
	})
	listener := game.Vec3{X: 0, Y: 0, Z: 0}
	source := game.Vec3{X: 0, Y: 0, Z: -6}

	// Pillar blocks direct path, while a reflective side wall at X = +4 provides
	// an unobstructed bounce path around the pillar.
	world := []boxAABB{
		{minX: -1.5, minY: -3, minZ: -3.5, maxX: 1.5, maxY: 3, maxZ: -2.5},
		{minX: 4.0, minY: -5, minZ: -12, maxX: 4.5, maxY: 5, maxZ: 2, absorption: 0.2},
	}

	res := solver.Solve(listener, source, raycastBoxes(world))
	if res.Occlusion != 1 {
		t.Fatalf("expected direct path occluded by pillar, got %v", res.Occlusion)
	}
	if res.ReflectionCount == 0 {
		t.Fatalf("expected at least one visible early reflection off +X wall")
	}
	if res.EarlyReflectionGain <= 0 || res.EarlyReflectionGain > 1 {
		t.Fatalf("unexpected early reflection gain: %v", res.EarlyReflectionGain)
	}
	// Expected path: source (0,0,-6) -> (4,0,-6) [4m] -> listener (0,0,0) [hypot(4,6)=7.211m]
	// Excess path: (4 + 7.2111 - 6) / 343 ~= 0.01519 s.
	wantDelay := (4.0 + math.Hypot(4.0, 6.0) - 6.0) / 343.0
	foundExact := false
	for i := 0; i < res.ReflectionCount; i++ {
		tap := res.Reflections[i]
		if math.Abs(tap.Point.X-4.0) < 0.05 && math.Abs(tap.DelaySeconds-wantDelay) < 0.002 {
			foundExact = true
		}
	}
	if !foundExact {
		t.Fatalf("expected +X wall reflection with delay ~%v, got %+v", wantDelay, res.Reflections[:res.ReflectionCount])
	}
}

func TestOcclusionSmoothingVoiceAndZeroAlloc(t *testing.T) {
	solver := NewOcclusionSolver(OcclusionConfig{})
	listener := game.Vec3{X: 0, Y: 0, Z: 0}
	source := game.Vec3{X: 0, Y: 0, Z: -10}
	wall := []boxAABB{{minX: -5, minY: -5, minZ: -6, maxX: 5, maxY: 5, maxZ: -5}}
	rc := raycastBoxes(wall)

	open := solver.Solve(listener, source, nil)
	closed := solver.Solve(listener, source, rc)
	mid := SmoothOcclusion(open, closed, 0.1, 0.1)
	if math.Abs(mid.Occlusion-0.5) > 1e-6 {
		t.Fatalf("expected half-life smoothing at dt=halfLife to reach 0.5, got %v", mid.Occlusion)
	}
	if math.Abs(mid.CutoffHz-OcclusionCutoffHz(0.5)) > 1e-6 {
		t.Fatalf("unexpected smoothed cutoff Hz: %v", mid.CutoffHz)
	}

	// Verify ApplyOcclusion updates an SFXVoice filter.
	h := newDSPFakeHost()
	m := NewMixer(h)
	p := NewPlayer(h, m.Graph(), nil)
	p.RegisterBuffer(game.AudioClip{ID: "drip", Bus: SFXBus, Volume: 1}, "buf")
	sfx := NewSFX(m, p, SFXConfig{MaxVoices: 4})
	v, err := sfx.Play(SFXRequest{
		Playback: game.AudioPlayback{Clip: "drip", Position: &source},
	})
	if err != nil {
		t.Fatalf("Play: %v", err)
	}
	if err := ApplyOcclusion(v, mid); err != nil {
		t.Fatalf("ApplyOcclusion: %v", err)
	}
	if len(h.filters) != 1 || math.Abs(h.filters[0].cfg.Frequency-mid.CutoffHz) > 1e-6 {
		t.Fatalf("expected voice occlusion filter at %v Hz, got %+v", mid.CutoffHz, h.filters)
	}

	// Verify SolveInto performs zero heap allocations.
	var res OcclusionResult
	allocs := testing.AllocsPerRun(500, func() {
		solver.SolveInto(listener, source, rc, &res)
	})
	if allocs != 0 {
		t.Fatalf("OcclusionSolver.SolveInto allocs = %v, want 0", allocs)
	}
}
