// Package motionbake is the offline pose database baker for Motion Matching:
// it samples skeleton animation clips at a fixed rate, extracts future root
// trajectories and root-local bone positions/velocities, normalizes features,
// and emits a deterministic binary MotionDatabase (.gsmm) for animgraph.
package motionbake

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"math"
	"os"
	"path/filepath"
	"strings"

	"m31labs.dev/gosx/det"
	"m31labs.dev/gosx/motion/animgraph"
)

// ClipSpec describes one source clip to bake into the pose database.
type ClipSpec struct {
	Clip       animgraph.SkeletonClip
	Loop       bool
	RootMotion []animgraph.RootMotionKey
}

// BakeConfig configures offline motion-matching database baking.
type BakeConfig struct {
	Skeleton           *animgraph.Skeleton
	Clips              []ClipSpec
	SampleRate         float64   // Hz; default 30
	FeatureBones       []string  // default ["hips", "leftFoot", "rightFoot"] filtered by skeleton
	TrajectoryHorizons []float64 // seconds; default [0.2, 0.4, 0.6]
	RootBone           string    // fallback root translation/yaw source when RootMotion is empty
}

// BakeResult summarizes an offline BakeFile run.
type BakeResult struct {
	OutPath    string
	Bytes      int64
	ClipCount  int
	FrameCount int
	Skipped    bool
	Digest     uint64
}

// Bake samples all configured clips deterministically and returns an
// initialized MotionDatabase with normalized features ready for MarshalBinary.
func Bake(cfg BakeConfig) (*animgraph.MotionDatabase, error) {
	if cfg.Skeleton == nil {
		return nil, errors.New("motionbake: Skeleton is required")
	}
	if len(cfg.Clips) == 0 {
		return nil, errors.New("motionbake: at least one clip is required")
	}
	rate := cfg.SampleRate
	if rate <= 0 {
		rate = 30
	}
	dt := 1.0 / rate

	horizons := cfg.TrajectoryHorizons
	if len(horizons) == 0 {
		horizons = []float64{0.2, 0.4, 0.6}
	}

	skel := cfg.Skeleton
	nBones := skel.Len()
	boneNames := make([]string, nBones)
	for i := 0; i < nBones; i++ {
		boneNames[i] = skel.BoneName(i)
	}

	featBones := make([]string, 0, len(cfg.FeatureBones))
	if len(cfg.FeatureBones) > 0 {
		for _, name := range cfg.FeatureBones {
			if skel.BoneIndex(name) < 0 {
				return nil, fmt.Errorf("motionbake: unknown feature bone %q", name)
			}
			featBones = append(featBones, name)
		}
	} else {
		for _, defName := range []string{"hips", "leftFoot", "rightFoot"} {
			if skel.BoneIndex(defName) >= 0 {
				featBones = append(featBones, defName)
			}
		}
		if len(featBones) == 0 {
			featBones = append(featBones, boneNames[0])
		}
	}
	featBoneIdx := make([]int, len(featBones))
	for i, name := range featBones {
		featBoneIdx[i] = skel.BoneIndex(name)
	}

	rootIdx := -1
	if cfg.RootBone != "" {
		rootIdx = skel.BoneIndex(cfg.RootBone)
	} else {
		rootIdx = skel.BoneIndex("hips")
	}
	if rootIdx < 0 {
		for i := 0; i < nBones; i++ {
			if skel.Parent(i) < 0 {
				rootIdx = i
				break
			}
		}
	}

	db := &animgraph.MotionDatabase{
		SampleRate:         rate,
		BoneNames:          boneNames,
		FeatureBones:       featBones,
		TrajectoryHorizons: append([]float64(nil), horizons...),
		Clips:              make([]animgraph.MotionClipMeta, 0, len(cfg.Clips)),
	}

	for ci, cs := range cfg.Clips {
		dur := cs.Clip.Duration
		if dur <= 0 {
			dur = dt
		}
		frameCount := int(math.Floor(dur*rate)) + 1
		if float64(frameCount-1)*dt < dur-1e-9 {
			// The last tick falls before the endpoint; add a sample
			// clamped to dur so the endpoint is represented.
			frameCount++
		}
		if frameCount < 2 {
			frameCount = 2
		}

		type rawSample struct {
			t       float64
			rootPos [3]float64
			rootYaw float64
			localT  [][3]float64
			localR  [][4]float64
			boneW   [][3]float64
		}

		samples := make([]rawSample, frameCount)
		// Map channels by bone index once for deterministic evaluation.
		for fi := 0; fi < frameCount; fi++ {
			tm := float64(fi) * dt
			if tm > dur {
				tm = dur
			}
			localT := make([][3]float64, nBones)
			localR := make([][4]float64, nBones)
			localS := make([][3]float64, nBones)
			for b := 0; b < nBones; b++ {
				localT[b], localR[b], localS[b] = skel.RestLocal(b)
			}
			for _, ch := range cs.Clip.Channels {
				bi := skel.BoneIndex(ch.Bone)
				if bi < 0 {
					continue
				}
				val, ok := evalChannel(ch, tm)
				if !ok {
					continue
				}
				switch ch.Property {
				case animgraph.TrackTranslation:
					localT[bi] = [3]float64{val[0], val[1], val[2]}
				case animgraph.TrackRotation:
					localR[bi] = val
				case animgraph.TrackScale:
					localS[bi] = [3]float64{val[0], val[1], val[2]}
				}
			}

			// Compute FK world positions in declaration/parent order.
			worldM := evalFKWorld(skel, localT, localR, localS)
			var rPos [3]float64
			var rYaw float64
			if len(cs.RootMotion) > 0 {
				rPos, rYaw = evalRootMotion(cs.RootMotion, tm)
			} else if rootIdx >= 0 {
				rPos = [3]float64{worldM[rootIdx][12], 0, worldM[rootIdx][14]}
				rYaw = yawFromQuat(localR[rootIdx])
			}

			// If root translation came from RootBone channel, strip horizontal root
			// translation from rootIdx localT so runtime root integration owns it.
			if len(cs.RootMotion) == 0 && rootIdx >= 0 {
				localT[rootIdx][0] = 0
				localT[rootIdx][2] = 0
				worldM = evalFKWorld(skel, localT, localR, localS)
			}

			boneW := make([][3]float64, len(featBoneIdx))
			for bi, idx := range featBoneIdx {
				m := worldM[idx]
				boneW[bi] = [3]float64{m[12], m[13], m[14]}
			}
			samples[fi] = rawSample{
				t:       tm,
				rootPos: rPos,
				rootYaw: rYaw,
				localT:  localT,
				localR:  localR,
				boneW:   boneW,
			}
		}

		// Helper to sample root pose at any future time t + h (handling looping).
		sampleRootAt := func(queryT float64) ([3]float64, float64) {
			if !cs.Loop {
				clamped := math.Max(0, math.Min(dur, queryT))
				return interpRootSamples(samples[0].rootPos, samples[len(samples)-1].rootPos, func(i int) (float64, [3]float64, float64) {
					return samples[i].t, samples[i].rootPos, samples[i].rootYaw
				}, len(samples), clamped)
			}
			cycles := math.Floor(queryT / dur)
			rem := queryT - cycles*dur
			endPos := samples[len(samples)-1].rootPos
			startPos := samples[0].rootPos
			cycleDelta := [3]float64{endPos[0] - startPos[0], endPos[1] - startPos[1], endPos[2] - startPos[2]}
			cycleYaw := samples[len(samples)-1].rootYaw - samples[0].rootYaw
			p, y := interpRootSamples(startPos, endPos, func(i int) (float64, [3]float64, float64) {
				return samples[i].t, samples[i].rootPos, samples[i].rootYaw
			}, len(samples), rem)
			// Compose the accumulated cycle transform with the
			// remainder pose relative to the cycle start. The
			// remainder runs in this cycle's frame, which the yaw
			// accumulated so far has rotated.
			rotate := func(v [3]float64, angle float64) [3]float64 {
				s, co := det.Sincos(angle)
				return [3]float64{v[0]*co + v[2]*s, v[1], v[2]*co - v[0]*s}
			}
			rel := [3]float64{p[0] - startPos[0], p[1] - startPos[1], p[2] - startPos[2]}
			out := rotate(rel, cycles*cycleYaw)
			out[0] += startPos[0]
			out[1] += startPos[1]
			out[2] += startPos[2]
			for c := 0; c < int(cycles); c++ {
				rotated := rotate(cycleDelta, float64(c)*cycleYaw)
				out[0] += rotated[0]
				out[1] += rotated[1]
				out[2] += rotated[2]
			}
			return out, y + cycles*cycleYaw
		}

		startFrame := len(db.Frames)
		for fi := 0; fi < frameCount; fi++ {
			cur := &samples[fi]
			// Next sample for finite-difference root delta and velocities.
			nextIdx := fi + 1
			var nextRootPos [3]float64
			var nextRootYaw float64
			if nextIdx < frameCount {
				nextRootPos = samples[nextIdx].rootPos
				nextRootYaw = samples[nextIdx].rootYaw
			} else if cs.Loop {
				nextRootPos, nextRootYaw = sampleRootAt(cur.t + dt)
			} else {
				nextRootPos = cur.rootPos
				nextRootYaw = cur.rootYaw
			}

			deltaWorld := [3]float64{
				nextRootPos[0] - cur.rootPos[0],
				nextRootPos[1] - cur.rootPos[1],
				nextRootPos[2] - cur.rootPos[2],
			}
			deltaLocal := rotateXZInv(deltaWorld, cur.rootYaw)
			deltaYaw := wrapAngle(nextRootYaw - cur.rootYaw)

			trajPos := make([][2]float64, len(horizons))
			trajDir := make([][2]float64, len(horizons))
			for hi, h := range horizons {
				fp, fy := sampleRootAt(cur.t + h)
				relW := [3]float64{fp[0] - cur.rootPos[0], fp[1] - cur.rootPos[1], fp[2] - cur.rootPos[2]}
				relL := rotateXZInv(relW, cur.rootYaw)
				trajPos[hi] = [2]float64{relL[0], relL[2]}
				relYaw := wrapAngle(fy - cur.rootYaw)
				s, c := det.Sincos(relYaw)
				trajDir[hi] = [2]float64{s, c}
			}

			bonePos := make([][3]float64, len(featBoneIdx))
			boneVel := make([][3]float64, len(featBoneIdx))
			for bi := range featBoneIdx {
				// Feature bone positions relative to current root origin if RootMotion present,
				// otherwise already root-local.
				bonePos[bi] = cur.boneW[bi]
				var prevB, nextB [3]float64
				var span float64
				if fi > 0 && fi+1 < frameCount {
					prevB = samples[fi-1].boneW[bi]
					nextB = samples[fi+1].boneW[bi]
					span = samples[fi+1].t - samples[fi-1].t
				} else if fi+1 < frameCount {
					prevB = cur.boneW[bi]
					nextB = samples[fi+1].boneW[bi]
					span = samples[fi+1].t - samples[fi].t
				} else if fi > 0 {
					prevB = samples[fi-1].boneW[bi]
					nextB = cur.boneW[bi]
					span = samples[fi].t - samples[fi-1].t
				}
				if span > 0 {
					boneVel[bi] = [3]float64{
						(nextB[0] - prevB[0]) / span,
						(nextB[1] - prevB[1]) / span,
						(nextB[2] - prevB[2]) / span,
					}
				}
			}

			db.Frames = append(db.Frames, animgraph.MotionDBFrame{
				ClipIndex:    ci,
				Time:         cur.t,
				RootDeltaPos: deltaLocal,
				RootDeltaYaw: deltaYaw,
				TrajPos:      trajPos,
				TrajDir:      trajDir,
				BonePos:      bonePos,
				BoneVel:      boneVel,
				LocalT:       cur.localT,
				LocalR:       cur.localR,
			})
		}

		db.Clips = append(db.Clips, animgraph.MotionClipMeta{
			Name:       cs.Clip.Name,
			Duration:   dur,
			StartFrame: startFrame,
			FrameCount: frameCount,
			Loop:       cs.Loop,
		})
	}

	if err := db.ComputeFeatureStats(); err != nil {
		return nil, err
	}
	return db, nil
}

// BakeBinary bakes cfg and encodes the deterministic binary payload (.gsmm).
func BakeBinary(cfg BakeConfig) (*animgraph.MotionDatabase, []byte, error) {
	db, err := Bake(cfg)
	if err != nil {
		return nil, nil, err
	}
	bin, err := db.MarshalBinary()
	if err != nil {
		return nil, nil, err
	}
	return db, bin, nil
}

// BakeFile writes the baked binary pose database to dstPath using a SHA-256
// sidecar stamp so unchanged builds are skipped deterministically.
func BakeFile(dstPath string, cfg BakeConfig) (BakeResult, error) {
	db, bin, err := BakeBinary(cfg)
	if err != nil {
		return BakeResult{}, err
	}
	sumBytes := sha256.Sum256(bin)
	sum := hex.EncodeToString(sumBytes[:])
	stampPath := dstPath + ".sha256"

	if got, err := os.ReadFile(stampPath); err == nil && strings.TrimSpace(string(got)) == sum {
		if info, err := os.Stat(dstPath); err == nil {
			return BakeResult{
				OutPath:    dstPath,
				Bytes:      info.Size(),
				ClipCount:  len(db.Clips),
				FrameCount: len(db.Frames),
				Skipped:    true,
				Digest:     db.Digest(),
			}, nil
		}
	}
	if err := os.MkdirAll(filepath.Dir(dstPath), 0o755); err != nil {
		return BakeResult{}, err
	}
	if err := os.WriteFile(dstPath, bin, 0o644); err != nil {
		return BakeResult{}, err
	}
	if err := os.WriteFile(stampPath, []byte(sum+"\n"), 0o644); err != nil {
		return BakeResult{}, err
	}
	return BakeResult{
		OutPath:    dstPath,
		Bytes:      int64(len(bin)),
		ClipCount:  len(db.Clips),
		FrameCount: len(db.Frames),
		Skipped:    false,
		Digest:     db.Digest(),
	}, nil
}

func interpRootSamples(startPos, endPos [3]float64, at func(int) (float64, [3]float64, float64), count int, t float64) ([3]float64, float64) {
	if count == 0 {
		return [3]float64{}, 0
	}
	t0, p0, y0 := at(0)
	if count == 1 || t <= t0 {
		return p0, y0
	}
	tLast, pLast, yLast := at(count - 1)
	if t >= tLast {
		return pLast, yLast
	}
	lo, hi := 0, count-1
	for hi-lo > 1 {
		mid := (lo + hi) / 2
		tm, _, _ := at(mid)
		if tm <= t {
			lo = mid
		} else {
			hi = mid
		}
	}
	ta, pa, ya := at(lo)
	tb, pb, yb := at(hi)
	u := 0.0
	if tb > ta {
		u = (t - ta) / (tb - ta)
	}
	return [3]float64{
		pa[0] + (pb[0]-pa[0])*u,
		pa[1] + (pb[1]-pa[1])*u,
		pa[2] + (pb[2]-pa[2])*u,
	}, ya + wrapAngle(yb-ya)*u
}

func evalRootMotion(keys []animgraph.RootMotionKey, t float64) ([3]float64, float64) {
	if len(keys) == 0 {
		return [3]float64{}, 0
	}
	if len(keys) == 1 || t <= keys[0].T {
		return [3]float64{keys[0].X, keys[0].Y, keys[0].Z}, keys[0].Yaw
	}
	last := keys[len(keys)-1]
	if t >= last.T {
		return [3]float64{last.X, last.Y, last.Z}, last.Yaw
	}
	lo, hi := 0, len(keys)-1
	for hi-lo > 1 {
		mid := (lo + hi) / 2
		if keys[mid].T <= t {
			lo = mid
		} else {
			hi = mid
		}
	}
	a, b := keys[lo], keys[hi]
	u := 0.0
	if b.T > a.T {
		u = (t - a.T) / (b.T - a.T)
	}
	return [3]float64{
		a.X + (b.X-a.X)*u,
		a.Y + (b.Y-a.Y)*u,
		a.Z + (b.Z-a.Z)*u,
	}, a.Yaw + wrapAngle(b.Yaw-a.Yaw)*u
}

func evalChannel(ch animgraph.BoneChannel, t float64) ([4]float64, bool) {
	times := ch.Times
	values := ch.Values
	if len(times) == 0 {
		return [4]float64{}, false
	}
	width := 3
	if ch.Property == animgraph.TrackRotation {
		width = 4
	}
	cubic := ch.Interpolation == "CUBICSPLINE"
	stride, off := width, 0
	if cubic {
		// Each key stores an incoming tangent, the value, and an
		// outgoing tangent, matching the runtime FK evaluator.
		stride, off = width*3, width
	}
	if len(values) < len(times)*stride {
		return [4]float64{}, false
	}
	valueAt := func(key int) [4]float64 {
		var out [4]float64
		copy(out[:width], values[key*stride+off:key*stride+off+width])
		return out
	}
	var out [4]float64
	last := len(times) - 1
	if last < 1 || t <= times[0] {
		out = valueAt(0)
		if width == 4 {
			out = normQuat(out)
		}
		return out, true
	}
	if t >= times[last] {
		out = valueAt(last)
		if width == 4 {
			out = normQuat(out)
		}
		return out, true
	}
	lo, hi := 0, last
	for hi-lo > 1 {
		mid := (lo + hi) / 2
		if times[mid] <= t {
			lo = mid
		} else {
			hi = mid
		}
	}
	if ch.Interpolation == "STEP" {
		out = valueAt(lo)
		if width == 4 {
			out = normQuat(out)
		}
		return out, true
	}
	dt := times[hi] - times[lo]
	u := 0.0
	if dt > 0 {
		u = (t - times[lo]) / dt
	}
	if cubic {
		a := valueAt(lo)
		b := valueAt(hi)
		m0 := lo*stride + 2*width
		m1 := hi * stride
		u2 := u * u
		u3 := u2 * u
		h00 := 2*u3 - 3*u2 + 1
		h10 := u3 - 2*u2 + u
		h01 := -2*u3 + 3*u2
		h11 := u3 - u2
		for k := 0; k < width; k++ {
			out[k] = h00*a[k] + h10*(values[m0+k]*dt) + h01*b[k] + h11*(values[m1+k]*dt)
		}
		if width == 4 {
			out = normQuat(out)
		}
		return out, true
	}
	s0, s1 := lo*width, hi*width
	if width == 4 {
		a := [4]float64{values[s0], values[s0+1], values[s0+2], values[s0+3]}
		b := [4]float64{values[s1], values[s1+1], values[s1+2], values[s1+3]}
		return slerpQuat(a, b, u), true
	}
	for k := 0; k < 3; k++ {
		out[k] = values[s0+k] + (values[s1+k]-values[s0+k])*u
	}
	return out, true
}

func evalFKWorld(skel *animgraph.Skeleton, localT [][3]float64, localR [][4]float64, localS [][3]float64) [][16]float64 {
	n := skel.Len()
	world := make([][16]float64, n)
	done := make([]bool, n)
	var compute func(b int)
	compute = func(b int) {
		if done[b] {
			return
		}
		local := trsToMat(localT[b], localR[b], localS[b])
		p := skel.Parent(b)
		if p >= 0 {
			compute(p)
			world[b] = matMul(world[p], local)
		} else {
			world[b] = local
		}
		done[b] = true
	}
	for b := 0; b < n; b++ {
		compute(b)
	}
	return world
}

func trsToMat(t [3]float64, r [4]float64, s [3]float64) [16]float64 {
	x, y, z, w := r[0], r[1], r[2], r[3]
	x2, y2, z2 := x+x, y+y, z+z
	xx, xy, xz := x*x2, x*y2, x*z2
	yy, yz, zz := y*y2, y*z2, z*z2
	wx, wy, wz := w*x2, w*y2, w*z2
	return [16]float64{
		(1 - (yy + zz)) * s[0], (xy + wz) * s[0], (xz - wy) * s[0], 0,
		(xy - wz) * s[1], (1 - (xx + zz)) * s[1], (yz + wx) * s[1], 0,
		(xz + wy) * s[2], (yz - wx) * s[2], (1 - (xx + yy)) * s[2], 0,
		t[0], t[1], t[2], 1,
	}
}

func matMul(a, b [16]float64) [16]float64 {
	var out [16]float64
	for c := 0; c < 4; c++ {
		b0, b1, b2, b3 := b[c*4], b[c*4+1], b[c*4+2], b[c*4+3]
		out[c*4] = a[0]*b0 + a[4]*b1 + a[8]*b2 + a[12]*b3
		out[c*4+1] = a[1]*b0 + a[5]*b1 + a[9]*b2 + a[13]*b3
		out[c*4+2] = a[2]*b0 + a[6]*b1 + a[10]*b2 + a[14]*b3
		out[c*4+3] = a[3]*b0 + a[7]*b1 + a[11]*b2 + a[15]*b3
	}
	return out
}

func normQuat(q [4]float64) [4]float64 {
	n := math.Sqrt(q[0]*q[0] + q[1]*q[1] + q[2]*q[2] + q[3]*q[3])
	if n < 1e-12 {
		return [4]float64{0, 0, 0, 1}
	}
	return [4]float64{q[0] / n, q[1] / n, q[2] / n, q[3] / n}
}

func slerpQuat(a, b [4]float64, t float64) [4]float64 {
	dot := a[0]*b[0] + a[1]*b[1] + a[2]*b[2] + a[3]*b[3]
	if dot < 0 {
		dot = -dot
		b = [4]float64{-b[0], -b[1], -b[2], -b[3]}
	}
	if dot > 0.9995 {
		return normQuat([4]float64{
			a[0] + (b[0]-a[0])*t,
			a[1] + (b[1]-a[1])*t,
			a[2] + (b[2]-a[2])*t,
			a[3] + (b[3]-a[3])*t,
		})
	}
	theta := det.Acos(dot)
	sinT := det.Sin(theta)
	w0 := det.Sin((1-t)*theta) / sinT
	w1 := det.Sin(t*theta) / sinT
	return [4]float64{
		a[0]*w0 + b[0]*w1,
		a[1]*w0 + b[1]*w1,
		a[2]*w0 + b[2]*w1,
		a[3]*w0 + b[3]*w1,
	}
}

func yawFromQuat(q [4]float64) float64 {
	siny := 2 * (q[3]*q[1] + q[0]*q[2])
	cosy := 1 - 2*(q[1]*q[1]+q[2]*q[2])
	return det.Atan2(siny, cosy)
}

func rotateXZInv(v [3]float64, yaw float64) [3]float64 {
	s, c := det.Sincos(yaw)
	return [3]float64{
		v[0]*c - v[2]*s,
		v[1],
		v[2]*c + v[0]*s,
	}
}

func wrapAngle(a float64) float64 {
	for a > det.Pi {
		a -= 2 * det.Pi
	}
	for a < -det.Pi {
		a += 2 * det.Pi
	}
	return a
}
