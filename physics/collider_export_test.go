package physics

import (
	"encoding/binary"
	"math"
	"reflect"
	"testing"
)

func readFloat32LE(b []byte, offset int) float32 {
	return math.Float32frombits(binary.LittleEndian.Uint32(b[offset : offset+4]))
}

func TestExportGPUCollidersShapesAndEncoding(t *testing.T) {
	w := NewWorld(DefaultWorldConfig())

	// Static floor plane at y = -1.5.
	w.AddCollider(ColliderConfig{
		Shape:    ShapePlane,
		Normal:   Vec3{Y: 1},
		Distance: -1.5,
	})

	// Dynamic sphere body.
	sphereBody := w.AddBody(BodyConfig{
		ID:       "ball",
		Mass:     2,
		Position: Vec3{X: 1, Y: 2, Z: 3},
		Friction: 0.75,
	})
	sphereBody.AddCollider(ColliderConfig{
		Shape:  ShapeSphere,
		Radius: 0.5,
	})

	// Kinematic box body.
	boxBody := w.AddBody(BodyConfig{
		ID:          "crate",
		IsKinematic: true,
		Position:    Vec3{X: -2, Y: 0.5, Z: 4},
		Friction:    0.3,
	})
	boxBody.AddCollider(ColliderConfig{
		Shape:  ShapeBox,
		Width:  2,
		Height: 4,
		Depth:  6,
	})

	// Static capsule body.
	capBody := w.AddBody(BodyConfig{
		ID:       "pillar",
		Position: Vec3{X: 5, Y: 2, Z: -1},
	})
	capBody.AddCollider(ColliderConfig{
		Shape:  ShapeCapsule,
		Radius: 0.4,
		Height: 2.0,
	})

	// Trigger should be skipped by default.
	w.AddCollider(ColliderConfig{
		Shape:     ShapeSphere,
		Radius:    1.0,
		IsTrigger: true,
	})

	// Character controller capsule.
	ch := w.AddCharacter(CharacterConfig{
		ID:          "avatar",
		Position:    Vec3{X: 0, Y: 1.0, Z: 0},
		Radius:      0.35,
		TotalHeight: 1.8,
	})

	records := w.ExportGPUColliders(nil, GPUColliderExportOptions{
		Stiffness:       2500,
		DefaultFriction: 0.6,
		ContactRadius:   0.02,
	})
	if len(records) != 5 {
		t.Fatalf("len(records) = %d, want 5 (plane, avatar, ball, crate, pillar)", len(records))
	}

	// Expected deterministic order:
	// 0: unnamed static plane (sortID "")
	// 1: "avatar" (character capsule)
	// 2: "ball"   (sphere)
	// 3: "crate"  (box)
	// 4: "pillar" (capsule)
	plane := records[0]
	if plane.A != [4]float32{0, 1, 0, float32(GPUColliderPlane)} {
		t.Errorf("plane.A = %v, want [0 1 0 0]", plane.A)
	}
	if plane.B != [4]float32{0, -1.5, 0, 0} {
		t.Errorf("plane.B = %v, want [0 -1.5 0 0]", plane.B)
	}
	if plane.C != [4]float32{2500, 0.6, 0.02, 0} {
		t.Errorf("plane.C = %v, want [2500 0.6 0.02 0]", plane.C)
	}

	avatar := records[1]
	// TotalHeight=1.8, Radius=0.35 -> cylinder height = 1.1 -> halfAxis = 0.55 around y=1.0 -> p0.y=0.45, p1.y=1.55
	if avatar.A[3] != float32(GPUColliderCapsule) {
		t.Errorf("avatar kind = %v, want capsule (%v)", avatar.A[3], GPUColliderCapsule)
	}
	if math.Abs(float64(avatar.A[1]-0.45)) > 1e-5 || math.Abs(float64(avatar.B[1]-1.55)) > 1e-5 || math.Abs(float64(avatar.B[3]-0.35)) > 1e-5 {
		t.Errorf("avatar capsule = A:%v B:%v, want p0.y=0.45 p1.y=1.55 r=0.35", avatar.A, avatar.B)
	}
	if avatar.C[3] != float32(ch.body.index) {
		t.Errorf("avatar bodyID = %v, want %v", avatar.C[3], float32(ch.body.index))
	}

	ball := records[2]
	if ball.A != [4]float32{1, 2, 3, float32(GPUColliderSphere)} {
		t.Errorf("ball.A = %v, want [1 2 3 1]", ball.A)
	}
	if ball.B != [4]float32{0, 0, 0, 0.5} {
		t.Errorf("ball.B = %v, want [0 0 0 0.5]", ball.B)
	}
	if ball.C[1] != 0.75 || ball.C[3] != float32(sphereBody.index) {
		t.Errorf("ball.C = %v, want friction=0.75 bodyID=%d", ball.C, sphereBody.index)
	}

	crate := records[3]
	if crate.A != [4]float32{-2, 0.5, 4, float32(GPUColliderBox)} {
		t.Errorf("crate.A = %v, want [-2 0.5 4 3]", crate.A)
	}
	if crate.B != [4]float32{1, 2, 3, 0} {
		t.Errorf("crate.B = %v, want halfExtents [1 2 3 0]", crate.B)
	}
	if crate.C[1] != 0.3 {
		t.Errorf("crate friction = %v, want 0.3", crate.C[1])
	}

	pillar := records[4]
	if pillar.A != [4]float32{5, 1, -1, float32(GPUColliderCapsule)} {
		t.Errorf("pillar.A = %v, want [5 1 -1 2]", pillar.A)
	}
	if pillar.B != [4]float32{5, 3, -1, 0.4} {
		t.Errorf("pillar.B = %v, want [5 3 -1 0.4]", pillar.B)
	}

	// Verify exact 48-byte little-endian binary marshaling.
	raw := MarshalGPUCollidersBytes(records)
	if len(raw) != len(records)*48 {
		t.Fatalf("len(raw) = %d, want %d", len(raw), len(records)*48)
	}
	// Spot-check record 2 (ball) at byte offset 2*48 = 96.
	off := 2 * GPUColliderRecordBytes
	if got := readFloat32LE(raw, off+0); got != 1 {
		t.Errorf("raw ball.A.x = %v, want 1", got)
	}
	if got := readFloat32LE(raw, off+12); got != float32(GPUColliderSphere) {
		t.Errorf("raw ball.A.w = %v, want %v", got, float32(GPUColliderSphere))
	}
	if got := readFloat32LE(raw, off+28); got != 0.5 {
		t.Errorf("raw ball.B.w (radius) = %v, want 0.5", got)
	}
	if got := readFloat32LE(raw, off+32); got != 2500 {
		t.Errorf("raw ball.C.x (stiffness) = %v, want 2500", got)
	}
	if got := readFloat32LE(raw, off+36); got != 0.75 {
		t.Errorf("raw ball.C.y (friction) = %v, want 0.75", got)
	}
	if got := readFloat32LE(raw, off+40); got != 0.02 {
		t.Errorf("raw ball.C.z (contactRadius) = %v, want 0.02", got)
	}
}

func TestExportGPUCollidersDeterministicOrderAndFilters(t *testing.T) {
	buildWorld := func(reverse bool) *World {
		w := NewWorld(DefaultWorldConfig())
		addA := func() {
			b := w.AddBody(BodyConfig{ID: "alpha", Mass: 1, Position: Vec3{X: 1}})
			b.AddCollider(ColliderConfig{Shape: ShapeSphere, Radius: 0.5})
		}
		addB := func() {
			w.AddCharacter(CharacterConfig{ID: "hero", Position: Vec3{X: 2}})
		}
		addC := func() {
			b := w.AddBody(BodyConfig{ID: "zeta", IsKinematic: true, Position: Vec3{X: 3}})
			b.AddCollider(ColliderConfig{Shape: ShapeBox, Width: 1, Height: 1, Depth: 1})
		}
		if reverse {
			addC()
			addB()
			addA()
		} else {
			addA()
			addB()
			addC()
		}
		return w
	}

	r1 := buildWorld(false).ExportGPUColliders(nil, GPUColliderExportOptions{})
	r2 := buildWorld(true).ExportGPUColliders(nil, GPUColliderExportOptions{})
	if len(r1) != 3 || len(r2) != 3 {
		t.Fatalf("len = %d / %d, want 3", len(r1), len(r2))
	}
	// Compare geometry + material fields (A, B, C[0..2]) — order must match regardless of insertion order.
	for i := range r1 {
		if r1[i].A != r2[i].A || r1[i].B != r2[i].B || r1[i].C[0] != r2[i].C[0] || r1[i].C[1] != r2[i].C[1] || r1[i].C[2] != r2[i].C[2] {
			t.Fatalf("record[%d] order mismatch across insertion orders:\n  r1=%+v\n  r2=%+v", i, r1[i], r2[i])
		}
	}

	// Verify independent filtering of dynamic, kinematic, and character controllers.
	w := buildWorld(false)
	onlyChar := w.ExportGPUColliders(nil, GPUColliderExportOptions{
		ExcludeStatic:    true,
		ExcludeDynamic:   true,
		ExcludeKinematic: true,
	})
	if len(onlyChar) != 1 || onlyChar[0].A[3] != float32(GPUColliderCapsule) {
		t.Fatalf("expected only character capsule when static/dynamic/kinematic excluded, got %+v", onlyChar)
	}

	noChar := w.ExportGPUColliders(nil, GPUColliderExportOptions{ExcludeCharacters: true})
	if len(noChar) != 2 {
		t.Fatalf("expected 2 non-character colliders, got %d", len(noChar))
	}

	capped := w.ExportGPUColliders(nil, GPUColliderExportOptions{MaxColliders: 2})
	if len(capped) != 2 || !reflect.DeepEqual(capped, r1[:2]) {
		t.Fatalf("MaxColliders cap mismatch: got %+v", capped)
	}

	if got := MarshalGPUCollidersBytes(nil); got != nil {
		t.Fatalf("MarshalGPUCollidersBytes(nil) = %v, want nil", got)
	}
}
