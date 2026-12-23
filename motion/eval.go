package motion

import (
	"math"

	"m31labs.dev/gosx/det"
)

// Eval samples the timeline at time t (seconds) and appends packed writes to out.
// Pure function of t — no mutable cross-call state. Zero heap allocation on the hot
// path (stack [4]float64 scratch; max value width is 4).
//
// When policy.ReducedMotion is true, each track immediately emits its rest/final
// state instead of animating (1.6d).
func Eval(tl *Timeline, t float64, policy Policy, out *WriteBuf) {
	evalTimeline(tl, t, 0, policy, out, nil)
}

// evalTimeline recurses into a timeline with a base offset applied to t.
func evalTimeline(tl *Timeline, t, baseOffset float64, policy Policy, out *WriteBuf, springs map[*Track]*PreparedSpring) {
	for i := range tl.Children {
		child := &tl.Children[i]

		// Resolve start time — 1.6a: PosAbs only.
		start := baseOffset
		if child.At.Kind == PosAbs {
			start = baseOffset + child.At.Val
		}

		if child.Track != nil {
			var sampler *PreparedSpring
			if springs != nil && !policy.ReducedMotion && child.Track.Gen != nil && child.Track.Gen.Kind == GenSpring {
				sampler = springs[child.Track]
			}
			if sampler == nil {
				evalTrack(child.Track, t, start, policy, out)
			} else {
				// Generators use global time, including within offset timelines.
				out.Push(child.Track.TargetID, child.Track.PropID, ScalarV(sampler.Value(t)))
			}
		}

		if child.Sub != nil {
			// TODO(1.6): nested timeline positioning (PosRel, PosLabel, PosPrevRel)
			evalTimeline(child.Sub, t, start, policy, out, springs)
		}
	}
}

// evalGenerator samples a procedural generator track at time t (localT already applied
// via start, but generators use global t directly as their time argument).
// Uses a stack [4]float64 scratch — zero alloc.
//
// When policy.ReducedMotion is true, the rest state is emitted immediately:
//   - GenSpin → identity quaternion {0,0,0,1}
//   - GenDrift → Base (no oscillation)
//   - GenSpring → Base.F[1] (the settled "to" value)
//   - GenOscillator → OscBase (rest, no oscillation)
func evalGenerator(track *Track, t float64, policy Policy, out *WriteBuf) {
	gen := track.Gen
	var scratch [4]float64

	// Reduced-motion: emit the rest/settled state for each generator kind.
	if policy.ReducedMotion {
		switch gen.Kind {
		case GenSpin:
			// Identity quaternion — rotation stopped at rest.
			scratch[0] = 0
			scratch[1] = 0
			scratch[2] = 0
			scratch[3] = 1
			out.Push(track.TargetID, track.PropID, Value{Arity: ArityQuat, F: scratch})
		case GenDrift:
			// Base value — no oscillation.
			if gen.Base.Arity.Width() < 3 {
				return
			}
			for a := 0; a < 3; a++ {
				scratch[a] = gen.Base.F[a]
			}
			out.Push(track.TargetID, track.PropID, Value{Arity: ArityVec3, F: scratch})
		case GenSpring:
			// Settled "to" target: Base.F[1].
			if gen.Base.Arity.Width() < 2 {
				return
			}
			scratch[0] = gen.Base.F[1]
			out.Push(track.TargetID, track.PropID, Value{Arity: ArityScalar, F: scratch})
		case GenOscillator:
			// Rest value — no oscillation: emit OscBase at OscArity.
			w := gen.OscArity.Width()
			for a := 0; a < w; a++ {
				scratch[a] = gen.OscBase[a]
			}
			out.Push(track.TargetID, track.PropID, Value{Arity: gen.OscArity, F: scratch})
		default:
			// GenNone or unknown — emit nothing.
		}
		return
	}

	switch gen.Kind {
	case GenSpin:
		q := QuatFromEuler(float64(gen.Spin[0]*t), float64(gen.Spin[1]*t), float64(gen.Spin[2]*t))
		scratch[0] = q.X
		scratch[1] = q.Y
		scratch[2] = q.Z
		scratch[3] = q.W
		out.Push(track.TargetID, track.PropID, Value{Arity: ArityQuat, F: scratch})

	case GenDrift:
		if gen.Base.Arity.Width() < 3 {
			return
		}
		for a := 0; a < 3; a++ {
			scratch[a] = gen.Base.F[a] + float64(gen.Drift[a]*det.Sin(float64(t*gen.DriftSpeed[a])+gen.DriftPhase[a]))
		}
		out.Push(track.TargetID, track.PropID, Value{Arity: ArityVec3, F: scratch})

	case GenSpring:
		if gen.Base.Arity.Width() < 2 {
			return
		}
		v := gen.Spring.Value(gen.Base.F[0], gen.Base.F[1], t)
		scratch[0] = v
		out.Push(track.TargetID, track.PropID, Value{Arity: ArityScalar, F: scratch})

	case GenOscillator:
		// Per-component sinusoidal pulse at the output arity (zero-alloc).
		w := gen.OscArity.Width()
		for a := 0; a < w; a++ {
			scratch[a] = gen.OscBase[a] + float64(gen.OscAmp[a]*det.Sin(float64(t*gen.OscFreq[a]*2*math.Pi)+gen.OscPhase[a]))
		}
		out.Push(track.TargetID, track.PropID, Value{Arity: gen.OscArity, F: scratch})

	default:
		// GenNone or unknown — emit nothing.
	}
}

// evalTrack samples a single track at global time t given its start offset.
func evalTrack(track *Track, t, start float64, policy Policy, out *WriteBuf) {
	// Generator tracks: dispatch to procedural evaluation (1.6c / 1.6d).
	if track.Gen != nil {
		evalGenerator(track, t, policy, out)
		return
	}

	// Empty tracks emit nothing. A constant track has no interpolation interval
	// and keeps its sole value regardless of the clock or timeline offsets.
	if len(track.Keys) < 2 {
		if len(track.Keys) == 1 {
			out.Push(track.TargetID, track.PropID, track.Keys[0].Value)
		}
		return
	}

	// Reduced-motion: emit the last key's value immediately (end/rest state).
	if policy.ReducedMotion {
		last := track.Keys[len(track.Keys)-1]
		var scratch [4]float64
		w := last.Value.Arity.Width()
		StepInto(scratch[:w], last.Value)
		out.Push(track.TargetID, track.PropID, Value{Arity: last.Value.Arity, F: scratch})
		return
	}

	localT := t - start
	keys := track.Keys
	if period := keys[len(keys)-1].T; track.Loop && period > 0 && localT > 0 {
		localT = math.Mod(localT, period)
	}

	var scratch [4]float64

	switch {
	case localT <= keys[0].T:
		// Clamp to first key.
		w := keys[0].Value.Arity.Width()
		StepInto(scratch[:w], keys[0].Value)
		out.Push(track.TargetID, track.PropID, Value{Arity: keys[0].Value.Arity, F: scratch})

	case localT >= keys[len(keys)-1].T:
		// Clamp to last key.
		last := keys[len(keys)-1]
		w := last.Value.Arity.Width()
		StepInto(scratch[:w], last.Value)
		out.Push(track.TargetID, track.PropID, Value{Arity: last.Value.Arity, F: scratch})

	default:
		// Short tracks stay on the cheap linear path. Long clips use an upper
		// bound so playback and arbitrary seeks take logarithmic lookup work.
		// Equal timestamps retain the last matching key, as the scan does.
		i := 0
		if len(keys) > 8 {
			lo, hi := 1, len(keys)-1
			for lo < hi {
				mid := lo + (hi-lo)/2
				if keys[mid].T <= localT {
					lo = mid + 1
				} else {
					hi = mid
				}
			}
			i = lo - 1
		} else {
			for i < len(keys)-2 && keys[i+1].T <= localT {
				i++
			}
		}
		ka := keys[i]
		kb := keys[i+1]
		alpha := (localT - ka.T) / (kb.T - ka.T)
		arity := ka.Value.Arity
		w := arity.Width()

		switch {
		case track.Interp == InterpStep:
			StepInto(scratch[:w], ka.Value)

		case track.Interp == InterpCubicSpline && ka.OutTangent != nil && kb.InTangent != nil:
			// glTF CUBICSPLINE Hermite: out-tangent b_k of the left key and
			// in-tangent a_{k+1} of the right key. alpha is already the local
			// parameter s ∈ [0,1]; delta is the segment duration.
			delta := kb.T - ka.T
			CubicHermiteInto(scratch[:w], ka.Value, *ka.OutTangent, kb.Value, *kb.InTangent, delta, alpha)

		default:
			// InterpLinear, plus defensive fallbacks: a cubicspline track whose
			// keys lack tangents (nil), and any unrecognised mode, lerp linearly.
			// Per-key ease overrides track-level ease; EaseLinear (zero value) is identity.
			ease := track.Ease
			if ka.Ease != nil {
				ease = *ka.Ease
			}
			easedAlpha := ease.Apply(alpha)
			LerpValueInto(scratch[:w], ka.Value, kb.Value, easedAlpha)
		}
		out.Push(track.TargetID, track.PropID, Value{Arity: arity, F: scratch})
	}
}
