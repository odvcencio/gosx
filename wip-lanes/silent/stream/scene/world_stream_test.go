package scene

import (
	"encoding/json"
	"math"
	"strings"
	"testing"
)

func TestWorldStreamFloatingOriginSubMillimeterPrecision16Km(t *testing.T) {
	cfg := DefaultFloatingOriginConfig()
	state := NewFloatingOriginState(cfg)

	// Place camera and an object near the edge of a 16 km x 16 km world (15,987.654321 m).
	camPos := [3]float64{15987.654321, 12.345678, -15432.109876}
	shifted, _ := state.Update(camPos)
	if !shifted {
		t.Fatal("expected initial update to rebase origin")
	}

	// Origin should be snapped to nearest 512 m cell multiple.
	if math.Abs(state.CameraLocal[0]) > cfg.CellSize*0.5+1e-9 {
		t.Fatalf("expected cameraLocal.X within half cell, got %v", state.CameraLocal[0])
	}

	// Object 3.25 m ahead of camera with 0.2 mm precision.
	objWorld := [3]float64{camPos[0] + 3.2502, camPos[1] - 1.1254, camPos[2] + 4.5008}
	objLocal := state.RebasePoint(objWorld)
	modelMat := state.ComputeLocalModelMatrix(objWorld, Rotate(0, 0, 0), Vec3(1, 1, 1))
	viewMat := state.ComputeLocalViewMatrix(CameraPose64{Position: camPos, Rotation: Rotate(0, 0, 0)})

	// Naive f32 at ~16 km loses > 1 mm; rebased local f32 must retain < 0.1 mm error.
	expectedRel := [3]float64{
		objWorld[0] - camPos[0],
		objWorld[1] - camPos[1],
		objWorld[2] - camPos[2],
	}

	// Compute view * model translation (since rotation is identity, model[12..14] + view[12..14] == obj - cam).
	relX := float64(modelMat[12]) + float64(viewMat[12])
	relY := float64(modelMat[13]) + float64(viewMat[13])
	relZ := float64(modelMat[14]) + float64(viewMat[14])

	errX := math.Abs(relX - expectedRel[0])
	errY := math.Abs(relY - expectedRel[1])
	errZ := math.Abs(relZ - expectedRel[2])
	if errX > 1e-4 || errY > 1e-4 || errZ > 1e-4 {
		t.Fatalf("expected sub-0.1mm local view-model precision at 16km, got errors (%g, %g, %g)", errX, errY, errZ)
	}

	// Verify RebasePoint matches modelMat translation exactly.
	if objLocal[0] != modelMat[12] || objLocal[1] != modelMat[13] || objLocal[2] != modelMat[14] {
		t.Fatalf("RebasePoint %v != modelMat translation [%v %v %v]", objLocal, modelMat[12], modelMat[13], modelMat[14])
	}

	// Verify camera-relative model matrix has < 1e-6 m error at 16 km.
	camRelMat := state.ComputeCameraRelativeModelMatrix(objWorld, Rotate(0, 0, 0), Vec3(1, 1, 1))
	if math.Abs(float64(camRelMat[12])-expectedRel[0]) > 1e-6 {
		t.Fatalf("camera-relative model matrix error too high: %g", math.Abs(float64(camRelMat[12])-expectedRel[0]))
	}
}

func TestWorldStreamOriginShiftHysteresisPreventsThrashing(t *testing.T) {
	cfg := FloatingOriginConfig{
		CellSize:       512,
		ShiftThreshold: 512,
		Hysteresis:     64, // trigger at |delta| > 576
		SnapToCell:     true,
	}
	state := NewFloatingOriginState(cfg)
	state.Update([3]float64{0, 0, 0})
	initialShifts := state.ShiftCount

	// Move right up to boundary (576 m): must NOT shift.
	for _, x := range []float64{100, 512, 575, 576} {
		shifted, _ := state.Update([3]float64{x, 0, 0})
		if shifted {
			t.Fatalf("unexpected shift at x=%v within hysteresis threshold", x)
		}
	}

	// Cross threshold (577 m): must shift once to nearest cell multiple (512 m).
	shifted, delta := state.Update([3]float64{577, 0, 0})
	if !shifted {
		t.Fatal("expected shift at x=577 > 576")
	}
	if state.Origin[0] != 512 || delta[0] != 512 {
		t.Fatalf("expected new origin 512 (delta 512), got origin=%v delta=%v", state.Origin, delta)
	}
	if state.ShiftCount != initialShifts+1 {
		t.Fatalf("expected ShiftCount=%d, got %d", initialShifts+1, state.ShiftCount)
	}

	// Oscillate repeatedly across the old threshold 576 (575 <-> 580): ZERO extra shifts!
	for i := 0; i < 20; i++ {
		x := 575.0
		if i%2 == 1 {
			x = 580.0
		}
		if s, _ := state.Update([3]float64{x, 0, 0}); s {
			t.Fatalf("boundary thrashing detected at iteration %d (x=%v)", i, x)
		}
	}
	if state.ShiftCount != initialShifts+1 {
		t.Fatalf("expected zero additional shifts during oscillation, got %d", state.ShiftCount)
	}
}

func TestWorldStreamCellRelativePackingAndBinaryRoundTrip(t *testing.T) {
	const cellSize = 512.0
	worldPos := [3]float64{16123.456789, -42.125, -15890.875}
	originWorld := [3]float64{15872.0, 0.0, -15872.0}

	packed := PackCellRelative(worldPos, cellSize)
	unpacked := UnpackCellRelative(packed, cellSize)
	for i := 0; i < 3; i++ {
		if math.Abs(unpacked[i]-worldPos[i]) > 1e-4 {
			t.Fatalf("axis %d unpack mismatch: got %v want %v", i, unpacked[i], worldPos[i])
		}
	}

	originPacked := PackCellRelative(originWorld, cellSize)
	rebased := RebaseCellRelative(packed, originPacked.Cell, originPacked.Offset, cellSize)
	for i := 0; i < 3; i++ {
		want := float32(worldPos[i] - originWorld[i])
		if math.Abs(float64(rebased[i]-want)) > 1e-4 {
			t.Fatalf("axis %d rebase mismatch: got %v want %v", i, rebased[i], want)
		}
	}

	buf := make([]byte, CellOffsetRecordBytes)
	if err := PackCellOffsetRecord(buf, packed, 0xA5A50001, 18.5); err != nil {
		t.Fatalf("PackCellOffsetRecord failed: %v", err)
	}
	gotPos, gotFlags, gotRadius, err := UnpackCellOffsetRecord(buf)
	if err != nil {
		t.Fatalf("UnpackCellOffsetRecord failed: %v", err)
	}
	if gotPos != packed || gotFlags != 0xA5A50001 || gotRadius != 18.5 {
		t.Fatalf("binary round-trip mismatch: got (%+v, %#x, %v) want (%+v, %#x, %v)", gotPos, gotFlags, gotRadius, packed, 0xA5A50001, 18.5)
	}
}

func TestWorldStreamShadowCascadeStabilityAt16Km(t *testing.T) {
	state := NewFloatingOriginState(DefaultFloatingOriginConfig())
	camA := CameraPose64{
		Position: [3]float64{15890.1234, 15.0, 15910.5678},
		Rotation: Rotate(-0.2, 0.4, 0),
		FOV:      60,
		Near:     0.1,
		Far:      500,
		Aspect:   16.0 / 9.0,
	}
	state.Update(camA.Position)

	lightDir := [3]float64{0.35, -0.85, 0.38}
	sceneCenter := [3]float64{16000, 0, 16000}

	// Evaluate shadow projection of a static world point across a tiny camera move
	// and across a forced origin rebase: the projected shadow UV must remain stable.
	casterWorld := [3]float64{15902.5, 1.0, 15896.25}
	matA := state.ComputeLocalShadowCascadeMatrix(lightDir, camA, 0.1, 64.0, 1024, sceneCenter, 500, true)
	casterLocalA := state.RebasePoint(casterWorld)
	clipA := mulMat4Vec4(matA, [4]float32{casterLocalA[0], casterLocalA[1], casterLocalA[2], 1})

	// Sub-millimeter camera perturbation (0.5 mm).
	camB := camA
	camB.Position[0] += 0.0005
	camB.Position[2] -= 0.0003
	matB := state.ComputeLocalShadowCascadeMatrix(lightDir, camB, 0.1, 64.0, 1024, sceneCenter, 500, true)
	casterLocalB := state.RebasePoint(casterWorld)
	clipB := mulMat4Vec4(matB, [4]float32{casterLocalB[0], casterLocalB[1], casterLocalB[2], 1})

	if math.Abs(float64(clipA[0]-clipB[0])) > 1e-4 || math.Abs(float64(clipA[1]-clipB[1])) > 1e-4 {
		t.Fatalf("shadow jitter detected under sub-mm camera move at 16km: A=%v B=%v", clipA, clipB)
	}

	// Now force an origin shift by 512 m while keeping camera and caster fixed in world space:
	// the shadow clip coordinate of the static caster must remain invariant (< 1e-4).
	state.SetOrigin([3]float64{state.Origin[0] + 512, state.Origin[1], state.Origin[2] - 512})
	matC := state.ComputeLocalShadowCascadeMatrix(lightDir, camA, 0.1, 64.0, 1024, sceneCenter, 500, true)
	casterLocalC := state.RebasePoint(casterWorld)
	clipC := mulMat4Vec4(matC, [4]float32{casterLocalC[0], casterLocalC[1], casterLocalC[2], 1})

	if math.Abs(float64(clipA[0]-clipC[0])) > 1e-4 || math.Abs(float64(clipA[1]-clipC[1])) > 1e-4 || math.Abs(float64(clipA[2]-clipC[2])) > 1e-4 {
		t.Fatalf("shadow projection shifted across origin rebase: A=%v C=%v", clipA, clipC)
	}
}

func TestWorldStreamSelectLODTier(t *testing.T) {
	cfg := WorldStreamConfig{
		CellSize:         512,
		LoadRadius:       2048,
		UnloadRadius:     2560,
		HLODDistance:     500,
		ImpostorDistance: 1500,
	}
	if got := SelectWorldCellLOD(100, cfg); got != WorldStreamLODFull {
		t.Fatalf("expected full at 100m, got %s", got)
	}
	if got := SelectWorldCellLOD(600, cfg); got != WorldStreamLODHLOD {
		t.Fatalf("expected hlod at 600m, got %s", got)
	}
	if got := SelectWorldCellLOD(1600, cfg); got != WorldStreamLODImpostor {
		t.Fatalf("expected impostor at 1600m, got %s", got)
	}
	if got := SelectWorldCellLOD(3000, cfg); got != WorldStreamLODCulled {
		t.Fatalf("expected culled at 3000m, got %s", got)
	}
}

func mulMat4Vec4(m [16]float32, v [4]float32) [4]float32 {
	return [4]float32{
		m[0]*v[0] + m[4]*v[1] + m[8]*v[2] + m[12]*v[3],
		m[1]*v[0] + m[5]*v[1] + m[9]*v[2] + m[13]*v[3],
		m[2]*v[0] + m[6]*v[1] + m[10]*v[2] + m[14]*v[3],
		m[3]*v[0] + m[7]*v[1] + m[11]*v[2] + m[15]*v[3],
	}
}

func TestWorldStreamAndFloatingOriginEnabledJSONOmission(t *testing.T) {
	if (*FloatingOriginConfig)(nil).IsEnabled() || (*WorldStreamConfig)(nil).IsEnabled() {
		t.Fatal("nil config must report IsEnabled() == false")
	}
	defFO := DefaultFloatingOriginConfig()
	if !defFO.IsEnabled() {
		t.Fatal("DefaultFloatingOriginConfig must be enabled")
	}
	ws := WorldStreamConfig{Enabled: true, CellSize: 256}
	b, err := json.Marshal(ws)
	if err != nil {
		t.Fatal(err)
	}
	if string(b) != `{"enabled":true,"cellSize":256}` {
		t.Fatalf("unexpected WorldStreamConfig JSON (expected zero FloatingOrigin omitted): %s", b)
	}
}

func TestFloatingOriginStationaryCameraDoesNotReportShift(t *testing.T) {
	state := NewFloatingOriginState(FloatingOriginConfig{
		Enabled: true, CellSize: 100, SnapToCell: true, ShiftThreshold: 10,
	})
	state.SetOrigin([3]float64{})
	shifts := state.ShiftCount
	for i := 0; i < 2; i++ {
		shifted, delta := state.Update([3]float64{20, 0, 0})
		if shifted || delta != ([3]float64{}) {
			t.Fatalf("update %d: shifted=%v delta=%v, want false/[0 0 0]", i, shifted, delta)
		}
	}
	if state.ShiftCount != shifts {
		t.Fatalf("ShiftCount = %d, want unchanged %d", state.ShiftCount, shifts)
	}
	if state.CameraLocal[0] != 20 {
		t.Fatalf("CameraLocal.X = %v, want 20", state.CameraLocal[0])
	}
}

func TestSceneFloatingOriginValuesArrive(t *testing.T) {
	cases := []struct {
		name string
		in   FloatingOriginConfig
		want []string
	}{
		{"unset means the defaults", FloatingOriginConfig{Enabled: true},
			[]string{`"shiftThreshold":1024`, `"hysteresis":128`, `"snapToCell":false`}},
		{"Zero asks for zero", FloatingOriginConfig{Enabled: true, ShiftThreshold: Zero, Hysteresis: Zero},
			[]string{`"shiftThreshold":1e-30`, `"hysteresis":1e-30`}},
		{"set values", FloatingOriginConfig{Enabled: true, CellSize: 64, ShiftThreshold: 8, Hysteresis: 2, SnapToCell: true},
			[]string{`"cellSize":64`, `"shiftThreshold":8`, `"hysteresis":2`, `"snapToCell":true`, `"snapStep":64`}},
	}
	for _, tc := range cases {
		for place, env := range map[string]Environment{
			"environment": {FloatingOrigin: &tc.in},
			"stream":      {WorldStream: &WorldStreamConfig{Enabled: true, FloatingOrigin: tc.in}},
		} {
			raw, err := json.Marshal(Props{Environment: env}.SceneIR())
			if err != nil {
				t.Fatal(err)
			}
			for _, want := range tc.want {
				if !strings.Contains(string(raw), want) {
					t.Errorf("%s, %s: scene lacks %s: %s", tc.name, place, want, raw)
				}
			}
		}
	}
}
