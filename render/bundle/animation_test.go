package bundle

import (
	"encoding/binary"
	"math"
	"slices"
	"strings"
	"testing"

	"m31labs.dev/gosx/engine"
	"m31labs.dev/gosx/motion"
)

func TestFrameAppliesTopLevelAnimationToInstancedMeshTransforms(t *testing.T) {
	d := newFakeDevice()
	r, err := New(Config{Device: d, Surface: fakeSurface{}})
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	defer r.Destroy()

	original := identityTransform()
	b := engine.RenderBundle{
		Camera: engine.RenderCamera{Z: 5, FOV: 1, Near: 0.1, Far: 100},
		InstancedMeshes: []engine.RenderInstancedMesh{{
			ID:            "hero",
			Kind:          "cube",
			VertexCount:   36,
			InstanceCount: 1,
			Transforms:    original,
		}},
		Animations: []engine.RenderAnimation{{
			Name:     "slide",
			Duration: 1,
			Channels: []engine.RenderAnimationChannel{{
				TargetID:      "hero",
				Property:      "translation",
				Times:         []float64{0, 1},
				Values:        []float64{0, 0, 0, 2, 0, 0},
				Interpolation: "LINEAR",
			}},
		}},
	}
	if err := r.Frame(b, 400, 300, 0.5); err != nil {
		t.Fatalf("Frame: %v", err)
	}

	data := latestWriteBytesPrefix(d.queue, "bundle.cull.input:")
	if len(data) < 64 {
		t.Fatalf("missing cull input transform write, got %d bytes", len(data))
	}
	matrix := float32sFromBytes(data[:64])
	if math.Abs(float64(matrix[12]-1)) > 0.0001 || matrix[13] != 0 || matrix[14] != 0 {
		t.Fatalf("animated transform translation = (%v,%v,%v), want (1,0,0)", matrix[12], matrix[13], matrix[14])
	}
	if original[12] != 0 {
		t.Fatalf("Frame mutated caller transform slice: %#v", original)
	}
}

// oldEulerRotationMatrix composes RotX(x)·RotY(y)·RotZ(z) exactly as the
// pre-slerp native path did. Used to assert the new quaternion path is
// equivalent to the old per-axis Euler compose at keyframe endpoints.
func oldEulerRotationMatrix(x, y, z float32) mat4 {
	m := mat4Identity()
	m = mat4Mul(m, mat4RotateX(x))
	m = mat4Mul(m, mat4RotateY(y))
	m = mat4Mul(m, mat4RotateZ(z))
	return m
}

func maxMat4Diff(a, b mat4) float64 {
	var d float64
	for i := 0; i < 16; i++ {
		diff := math.Abs(float64(a[i]) - float64(b[i]))
		if diff > d {
			d = diff
		}
	}
	return d
}

// TestMat4FromQuatMatchesOldEulerCompose pins the quaternion→matrix convention
// to the existing RotX·RotY·RotZ compose. This equivalence is what guarantees
// the slerp path lands on identical endpoints at keyframes.
func TestMat4FromQuatMatchesOldEulerCompose(t *testing.T) {
	cases := [][3]float64{
		{0.3, -0.7, 1.1},
		{1.2, 0.4, -0.9},
		{math.Pi / 2, math.Pi / 2, 0},
		{-0.5, 0.0, 2.0},
		{0.1, 0.2, 0.3},
	}
	for _, c := range cases {
		old := oldEulerRotationMatrix(float32(c[0]), float32(c[1]), float32(c[2]))
		nw := mat4FromQuat(motion.QuatFromEuler(c[0], c[1], c[2]))
		if d := maxMat4Diff(old, nw); d > 1e-5 {
			t.Fatalf("mat4FromQuat(%v) diverges from RotX·RotY·RotZ by %g\n old=%v\n new=%v", c, d, old, nw)
		}
	}
}

// readbackInstanceMatrix runs a single-instance, identity-transform bundle with
// the given animation through Frame and returns the resulting 4x4 instance
// matrix as it was written to the cull input buffer (column-major float32).
func readbackInstanceMatrix(t *testing.T, anim engine.RenderAnimation, timeSeconds float64) mat4 {
	t.Helper()
	d := newFakeDevice()
	r, err := New(Config{Device: d, Surface: fakeSurface{}})
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	defer r.Destroy()

	b := engine.RenderBundle{
		Camera: engine.RenderCamera{Z: 5, FOV: 1, Near: 0.1, Far: 100},
		InstancedMeshes: []engine.RenderInstancedMesh{{
			ID:            "hero",
			Kind:          "cube",
			VertexCount:   36,
			InstanceCount: 1,
			Transforms:    identityTransform(),
		}},
		Animations: []engine.RenderAnimation{anim},
	}
	if err := r.Frame(b, 400, 300, timeSeconds); err != nil {
		t.Fatalf("Frame: %v", err)
	}
	data := latestWriteBytesPrefix(d.queue, "bundle.cull.input:")
	if len(data) < 64 {
		t.Fatalf("missing cull input transform write, got %d bytes", len(data))
	}
	fs := float32sFromBytes(data[:64])
	var m mat4
	copy(m[:], fs)
	return m
}

// rotationDualAxisClip authors a target with rotationX and rotationY channels
// sharing the same Times, each going 0 → π/2 linearly.
func rotationDualAxisClip() engine.RenderAnimation {
	return engine.RenderAnimation{
		Name:     "spin",
		Duration: 1,
		Channels: []engine.RenderAnimationChannel{
			{
				TargetID:      "hero",
				Property:      "rotationX",
				Times:         []float64{0, 1},
				Values:        []float64{0, math.Pi / 2},
				Interpolation: "LINEAR",
			},
			{
				TargetID:      "hero",
				Property:      "rotationY",
				Times:         []float64{0, 1},
				Values:        []float64{0, math.Pi / 2},
				Interpolation: "LINEAR",
			},
		},
	}
}

// TestNativeRotationSlerpsSharedTimesOrientation is the divergence test: with
// two rotation axes authored together and sampled at the midpoint, the native
// path must follow the orientation geodesic (slerp) rather than lerping each
// Euler axis independently. RED before the slerp restructure, GREEN after.
func TestNativeRotationSlerpsSharedTimesOrientation(t *testing.T) {
	m := readbackInstanceMatrix(t, rotationDualAxisClip(), 0.5)

	qLo := motion.QuatFromEuler(0, 0, 0)
	qHi := motion.QuatFromEuler(math.Pi/2, math.Pi/2, 0)
	oracle := mat4FromQuat(motion.Slerp(qLo, qHi, 0.5))

	if d := maxMat4Diff(m, oracle); d > 1e-5 {
		t.Fatalf("midpoint rotation block diverges from slerp oracle by %g\n got=%v\n oracle=%v", d, m, oracle)
	}
	// Sanity: the old per-axis Euler path would land here instead.
	oldPath := oldEulerRotationMatrix(float32(math.Pi/4), float32(math.Pi/4), 0)
	if maxMat4Diff(m, oldPath) < 1e-5 {
		t.Fatalf("midpoint matched the OLD per-axis Euler compose; slerp not applied: %v", m)
	}
}

// TestNativeRotationEndpointsMatchOldEulerCompose proves no regression at
// keyframes: at t=0 and t=1 the slerp path reproduces the old RotX·RotY·RotZ
// compose exactly (within float epsilon).
func TestNativeRotationEndpointsMatchOldEulerCompose(t *testing.T) {
	// Duration 0 disables the wrap modulo in sampleNativeAnimationClip, so the
	// last keyframe is reached by clamping at t>=Times[last] rather than
	// wrapping back to frame 0.
	clip := rotationDualAxisClip()
	clip.Duration = 0
	for _, tc := range []struct {
		name string
		time float64
		x, y float32
	}{
		{"t0", 0, 0, 0},
		{"t1", 1, float32(math.Pi / 2), float32(math.Pi / 2)},
	} {
		t.Run(tc.name, func(t *testing.T) {
			m := readbackInstanceMatrix(t, clip, tc.time)
			old := oldEulerRotationMatrix(tc.x, tc.y, 0)
			if d := maxMat4Diff(m, old); d > 1e-5 {
				t.Fatalf("%s rotation block diverges from old compose by %g\n got=%v\n old=%v", tc.name, d, m, old)
			}
		})
	}
}

// TestNativeRotationFallsBackToEulerOnMismatchedTimes proves the safety branch:
// when the rotation axes do NOT share an identical Times array, the path falls
// back to per-axis Euler scalar lerp (no slerp), preserving legacy behavior.
//
// Sampled at t=0.25 — off every rotationY keyframe — so the expected value is
// unambiguously the per-axis Euler lerp and cannot be confused with slerp.
func TestNativeRotationFallsBackToEulerOnMismatchedTimes(t *testing.T) {
	anim := engine.RenderAnimation{
		Name:     "spin",
		Duration: 1,
		Channels: []engine.RenderAnimationChannel{
			{
				TargetID:      "hero",
				Property:      "rotationX",
				Times:         []float64{0, 1},
				Values:        []float64{0, math.Pi / 2},
				Interpolation: "LINEAR",
			},
			{
				// Different Times array → must NOT slerp; fall back to Euler.
				TargetID:      "hero",
				Property:      "rotationY",
				Times:         []float64{0, 0.5, 1},
				Values:        []float64{0, math.Pi / 4, math.Pi / 2},
				Interpolation: "LINEAR",
			},
		},
	}
	// t=0.25: rotX lerps 0→π/2 over [0,1] → π/8.
	// rotY lerps 0→π/4 over [0,0.5] at t=0.25 → halfway = π/8.
	// A slerp over the mismatched axes would give a different orientation, so
	// the assertion discriminates the Euler fallback from slerp.
	m := readbackInstanceMatrix(t, anim, 0.25)
	want := oldEulerRotationMatrix(float32(math.Pi/8), float32(math.Pi/8), 0)
	if d := maxMat4Diff(m, want); d > 1e-5 {
		t.Fatalf("mismatched-Times rotation did not fall back to Euler (diff %g)\n got=%v\n want=%v", d, m, want)
	}
}

// TestNativeRotationSTEPHoldsLowKeyframe verifies that STEP interpolation holds
// the low keyframe's orientation across the full interval before the next key.
// Distinct non-zero keyframe values ensure "holds low" is unambiguous.
func TestNativeRotationSTEPHoldsLowKeyframe(t *testing.T) {
	// Low keyframe: (0.3, -0.7, 1.1); high keyframe: (1.2, 0.4, -0.9).
	// Sampled at t=0.5 (mid-interval) — STEP must hold the low keyframe.
	anim := engine.RenderAnimation{
		Name:     "step-spin",
		Duration: 1,
		Channels: []engine.RenderAnimationChannel{
			{
				TargetID:      "hero",
				Property:      "rotationX",
				Times:         []float64{0, 1},
				Values:        []float64{0.3, 1.2},
				Interpolation: "STEP",
			},
			{
				TargetID:      "hero",
				Property:      "rotationY",
				Times:         []float64{0, 1},
				Values:        []float64{-0.7, 0.4},
				Interpolation: "STEP",
			},
			{
				TargetID:      "hero",
				Property:      "rotationZ",
				Times:         []float64{0, 1},
				Values:        []float64{1.1, -0.9},
				Interpolation: "STEP",
			},
		},
	}
	m := readbackInstanceMatrix(t, anim, 0.5)
	// STEP holds the low keyframe orientation at t=0.5 (exactly between keys).
	want := mat4FromQuat(motion.QuatFromEuler(0.3, -0.7, 1.1))
	if d := maxMat4Diff(m, want); d > 1e-5 {
		t.Fatalf("STEP interpolation did not hold low keyframe (diff %g)\n got=%v\n want=%v", d, m, want)
	}
	// Sanity: high keyframe would give a different orientation.
	hi := mat4FromQuat(motion.QuatFromEuler(1.2, 0.4, -0.9))
	if maxMat4Diff(m, hi) < 1e-5 {
		t.Fatalf("STEP result matched HIGH keyframe instead of low: %v", m)
	}
}

// TestNativeRotationSingleAxisZ verifies that a clip with only a rotationZ
// channel (absent X/Y treated as Euler-0) produces a pure RotZ result.
func TestNativeRotationSingleAxisZ(t *testing.T) {
	// rotationZ: 0 → π/2 LINEAR; sampled at t=0.5 → π/4.
	anim := engine.RenderAnimation{
		Name:     "z-spin",
		Duration: 1,
		Channels: []engine.RenderAnimationChannel{
			{
				TargetID:      "hero",
				Property:      "rotationZ",
				Times:         []float64{0, 1},
				Values:        []float64{0, math.Pi / 2},
				Interpolation: "LINEAR",
			},
		},
	}
	m := readbackInstanceMatrix(t, anim, 0.5)
	// Absent X/Y are treated as 0; result must equal QuatFromEuler(0, 0, π/4).
	want := mat4FromQuat(motion.QuatFromEuler(0, 0, math.Pi/4))
	if d := maxMat4Diff(m, want); d > 1e-5 {
		t.Fatalf("single-axis rotationZ diverges from pure RotZ(π/4) by %g\n got=%v\n want=%v", d, m, want)
	}
}

func latestWriteBytesPrefix(q *fakeQueue, labelPrefix string) []byte {
	for i := len(q.writes) - 1; i >= 0; i-- {
		buffer, ok := q.writes[i].buffer.(*fakeBuffer)
		if !ok || !strings.HasPrefix(buffer.label, labelPrefix) {
			continue
		}
		return q.writes[i].data
	}
	return nil
}

func float32sFromBytes(data []byte) []float32 {
	out := make([]float32, len(data)/4)
	for i := range out {
		out[i] = math.Float32frombits(binary.LittleEndian.Uint32(data[i*4 : i*4+4]))
	}
	return out
}

func TestSampleNativeAnimationChannelSTEPAtInteriorKey(t *testing.T) {
	ch := engine.RenderAnimationChannel{
		Property: "translation", Interpolation: "STEP",
		Times:  []float64{0, 1, 2},
		Values: []float64{0, 0, 0, 10, 0, 0, 20, 0, 0},
	}
	cases := []struct {
		at   float64
		want float32
	}{{0.999, 0}, {1.0, 10}, {1.001, 10}}
	for _, tc := range cases {
		got, ok := sampleNativeAnimationChannel(ch, tc.at)
		if !ok {
			t.Fatalf("sample at %v not ok", tc.at)
		}
		if got[0] != tc.want {
			t.Errorf("native STEP at %v = %v, want %v", tc.at, got[0], tc.want)
		}
	}
	lo, hi, _ := surroundingFrame([]float64{0, 1, 2}, 1.0)
	if lo != 1 || hi != 2 {
		t.Errorf("surroundingFrame at 1.0 = (%d,%d), want (1,2)", lo, hi)
	}
}

func TestAnimationMatrixStopsAtTheLastTransform(t *testing.T) {
	transforms := make([]float64, 40) // two matrices and half of a third
	for i := range transforms {
		transforms[i] = float64(i)
	}
	want := applyAnimationMatrixToTransforms(transforms, 2, mat4Scale(2, 2, 2))
	// math.MaxInt times 16 does not fit in an int.
	if got := applyAnimationMatrixToTransforms(transforms, math.MaxInt, mat4Scale(2, 2, 2)); !slices.Equal(got, want) {
		t.Fatalf("transforms = %v, want %v", got, want)
	}
}
