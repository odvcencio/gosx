package scene

import (
	"math"
	"testing"
)

func almostEqualMatrix(t *testing.T, got, want [16]float32) {
	t.Helper()
	for i := range got {
		if math.Abs(float64(got[i]-want[i])) > 1e-6 {
			t.Fatalf("matrix = %v, want %v", got, want)
		}
	}
}

// mat3 is a row-major 3x3, composed here independently of PlaceInstanceRoll.
type mat3 [3][3]float64

func mul3(a, b mat3) mat3 {
	var r mat3
	for i := range r {
		for j := range r[i] {
			for k := range r[i] {
				r[i][j] += a[i][k] * b[k][j]
			}
		}
	}
	return r
}

func rotY(a float64) mat3 {
	c, s := math.Cos(a), math.Sin(a)
	return mat3{{c, 0, s}, {0, 1, 0}, {-s, 0, c}}
}

func rotX(a float64) mat3 {
	c, s := math.Cos(a), math.Sin(a)
	return mat3{{1, 0, 0}, {0, c, -s}, {0, s, c}}
}

func rotZ(a float64) mat3 {
	c, s := math.Cos(a), math.Sin(a)
	return mat3{{c, -s, 0}, {s, c, 0}, {0, 0, 1}}
}

// composedRoll returns the column-major Y(yaw)*X(tilt)*Z(roll)*Scale matrix.
func composedRoll(at, scale Vector3, yaw, tilt, roll float64) [16]float32 {
	r := mul3(mul3(mul3(rotY(yaw), rotX(tilt)), rotZ(roll)),
		mat3{{scale.X, 0, 0}, {0, scale.Y, 0}, {0, 0, scale.Z}})
	var m [16]float32
	for col := range 3 {
		for row := range 3 {
			m[col*4+row] = float32(r[row][col])
		}
	}
	m[12], m[13], m[14], m[15] = float32(at.X), float32(at.Y), float32(at.Z), 1
	return m
}

func TestPlaceInstanceRollZeroMatchesPlace(t *testing.T) {
	at := Vector3{X: 1, Y: -2, Z: 3}
	scale := Vector3{X: -2, Y: 0.5, Z: 4} // negative, asymmetric
	var got, want [16]float32
	PlaceInstanceRoll(got[:], at, scale, 0.7, -1.1, 0)
	PlaceInstance(want[:], at, scale, 0.7, -1.1)
	if got != want {
		t.Fatalf("zero roll matrix = %v, want PlaceInstance %v", got, want)
	}
}

func TestPlaceInstanceRollQuarterTurn(t *testing.T) {
	var got [16]float32
	PlaceInstanceRoll(got[:], Vector3{X: 1, Y: 2, Z: 3}, Vector3{X: 1, Y: 1, Z: 1}, 0, 0, math.Pi/2)
	// A quarter roll about Z sends +X to +Y and +Y to -X; +Z is unchanged.
	want := [16]float32{0, 1, 0, 0, -1, 0, 0, 0, 0, 0, 1, 0, 1, 2, 3, 1}
	almostEqualMatrix(t, got, want)
}

func TestPlaceInstanceRollComposedIndependently(t *testing.T) {
	at := Vector3{X: -3, Y: 2, Z: 5}
	scale := Vector3{X: 2, Y: 0.25, Z: -1.5} // nonuniform, one negative
	const yaw, tilt, roll = 0.9, -0.4, 1.7
	var got [16]float32
	PlaceInstanceRoll(got[:], at, scale, yaw, tilt, roll)
	almostEqualMatrix(t, got, composedRoll(at, scale, yaw, tilt, roll))
}

func TestPlaceInstanceRollKeepsLongAxisAndTranslation(t *testing.T) {
	at := Vector3{X: 4, Y: -1, Z: 2}
	scale := Vector3{X: 2, Y: 3, Z: 5}
	var rolled, plain [16]float32
	PlaceInstanceRoll(rolled[:], at, scale, 0.8, 0.5, 1.2)
	PlaceInstance(plain[:], at, scale, 0.8, 0.5)
	// The local Z (long) axis is column 2; Z(roll) leaves it where tilt puts it.
	for _, i := range []int{8, 9, 10} {
		if rolled[i] != plain[i] {
			t.Fatalf("long axis[%d] = %v, want %v (plain %v, rolled %v)", i, rolled[i], plain[i], plain, rolled)
		}
	}
	if rolled[12] != float32(at.X) || rolled[13] != float32(at.Y) || rolled[14] != float32(at.Z) || rolled[15] != 1 {
		t.Fatalf("translation = %v, want (%v, %v, %v, 1)", rolled[12:16], at.X, at.Y, at.Z)
	}
}

func TestInstanceBatchPlaceRollGrowsAndPreservesColor(t *testing.T) {
	b := NewInstanceBatch("arena", "marks", InstanceStreamTransformColor)
	b.Color(1, [4]float64{0.25, 0.5, 0.75, 1})
	b.PlaceRoll(3, Vector3{X: 1, Y: 2, Z: 3}, Vector3{X: 1, Y: 1, Z: 1}, 0.3, 0.2, 0.9)
	if b.Len() != 4 {
		t.Fatalf("len = %d, want 4", b.Len())
	}
	if got := b.data[1*20+16 : 1*20+20]; got[0] != 0.25 || got[1] != 0.5 || got[2] != 0.75 || got[3] != 1 {
		t.Fatalf("instance 1 color = %v, want preserved [0.25 0.5 0.75 1]", got)
	}
	var want [16]float32
	PlaceInstanceRoll(want[:], Vector3{X: 1, Y: 2, Z: 3}, Vector3{X: 1, Y: 1, Z: 1}, 0.3, 0.2, 0.9)
	for i := range want {
		if b.data[3*20+i] != want[i] {
			t.Fatalf("instance 3 matrix = %v, want %v", b.data[3*20:3*20+16], want)
		}
	}

	// Zero roll takes the Place path through the batch too.
	b.PlaceRoll(0, Vector3{}, Vector3{X: -1, Y: 2, Z: 1}, 0.4, 0.1, 0)
	PlaceInstance(want[:], Vector3{}, Vector3{X: -1, Y: 2, Z: 1}, 0.4, 0.1)
	for i := range want {
		if b.data[i] != want[i] {
			t.Fatalf("instance 0 zero-roll matrix = %v, want %v", b.data[:16], want)
		}
	}
}
