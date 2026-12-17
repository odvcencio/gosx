package scene

import (
	"strconv"

	"m31labs.dev/gosx/motion"
)

// arityWidth returns the flat-slice chunk width for an AnimationChannel property.
// translation and scale use vec3 (width 3); rotation uses quat (width 4).
// Unknown properties return 0 (caller should skip).
func arityWidth(property string) (motion.ValueArity, int) {
	switch property {
	case "translation", "scale":
		return motion.ArityVec3, 3
	case "rotation":
		return motion.ArityQuat, 4
	default:
		return 0, 0
	}
}

// interpFromString maps glTF/AnimationChannel interpolation strings to
// motion.Interp. Unknown values retain the existing linear fallback.
func interpFromString(s string) motion.Interp {
	if s == "STEP" {
		return motion.InterpStep
	}
	return motion.InterpLinear
}

func interpFromStringCubic(s string, preserveCubic bool) motion.Interp {
	if s == "CUBICSPLINE" && preserveCubic {
		return motion.InterpCubicSpline
	}
	return interpFromString(s)
}

// AnimationClipMotionTimeline converts an AnimationClip to an evaluable
// motion.Timeline, keeping legacy CUBICSPLINE linear degradation. Call
// AnimationClipMotionTimelinePreserveCubic to retain glTF Hermite tangents.
func AnimationClipMotionTimeline(clip AnimationClip) *motion.Timeline {
	return animationClipMotionTimeline(clip, false)
}

// AnimationClipMotionTimelinePreserveCubic converts an AnimationClip to a
// motion.Timeline while preserving glTF CUBICSPLINE in/out Hermite tangents
// (falling back to linear on malformed tangent counts).
func AnimationClipMotionTimelinePreserveCubic(clip AnimationClip) *motion.Timeline {
	return animationClipMotionTimeline(clip, true)
}

func animationClipMotionTimeline(clip AnimationClip, preserveCubic bool) *motion.Timeline {
	children := make([]motion.Positioned, 0, len(clip.Channels))

	for _, ch := range clip.Channels {
		arity, w := arityWidth(ch.Property)
		if w == 0 {
			// Unknown property — skip.
			continue
		}
		nKeys := len(ch.Times)
		if nKeys == 0 {
			continue
		}
		cubic := ch.Interpolation == "CUBICSPLINE"
		stride := w
		if cubic {
			// glTF cubic keys store incoming tangent, value, outgoing tangent.
			stride = w * 3
			if preserveCubic && len(ch.Values) != nKeys*stride {
				// Incorrectly-sized cubic layout: try the regular key layout.
				cubic = false
				stride = w
			}
		}
		// Guard: flat Values must contain nKeys keys at the channel stride.
		if len(ch.Values) < nKeys*stride {
			// Malformed — skip rather than panic.
			continue
		}

		interp := interpFromStringCubic(ch.Interpolation, preserveCubic)
		if ch.Interpolation == "CUBICSPLINE" && !cubic {
			interp = motion.InterpLinear
		}
		ref := strconv.Itoa(ch.TargetNode)

		keys := make([]motion.Key, nKeys)
		for i := 0; i < nKeys; i++ {
			offset := i * stride
			valueOffset := offset
			if cubic {
				valueOffset += w // the value is the middle vector of the triplet
			}
			var f [4]float64
			for j := 0; j < w; j++ {
				f[j] = ch.Values[valueOffset+j]
			}
			key := motion.Key{
				T:     ch.Times[i],
				Value: motion.Value{Arity: arity, F: f},
			}
			if cubic && preserveCubic {
				var in, out [4]float64
				for j := 0; j < w; j++ {
					in[j] = ch.Values[offset+j]
					out[j] = ch.Values[offset+2*w+j]
				}
				key.InTangent = &motion.Value{Arity: arity, F: in}
				key.OutTangent = &motion.Value{Arity: arity, F: out}
			}
			keys[i] = key
		}

		track := motion.Track{
			Target: motion.Target{
				Kind: motion.TargetSceneNode,
				Ref:  ref,
			},
			Prop:   ch.Property,
			Keys:   keys,
			Interp: interp,
		}

		children = append(children, motion.Positioned{
			At:    motion.Position{Kind: motion.PosAbs, Val: 0},
			Track: &track,
		})
	}

	tl := &motion.Timeline{
		ID:       clip.Name,
		Children: children,
	}

	// Assign TargetID/PropID so the timeline is wire-ready.
	targets := motion.NewInterner()
	props := motion.NewInterner()
	motion.PrepareTracks(tl, targets, props)

	return tl
}
