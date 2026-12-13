package scene

import (
	"encoding/json"
	"math"
	"testing"
	"time"
)

func TestCameraCommandNormalizesTypedStateAndKeepsSparsePatches(t *testing.T) {
	for _, camera := range []any{PerspectiveCamera{Position: Vec3(0, 3, 0), FOV: 40}, IRCamera{Kind: "perspective", Y: 3, FOV: 40}, OrthographicCamera{Position: Vec3(0, 3, 0), Left: -2, Right: 2}} {
		data, err := json.Marshal(SetCameraCommand(camera))
		if err != nil {
			t.Fatal(err)
		}
		var command struct{ Data map[string]any }
		if err = json.Unmarshal(data, &command); err != nil {
			t.Fatal(err)
		}
		for _, field := range []string{"x", "z", "rotationX", "rotationY", "rotationZ", "portraitFOV"} {
			if command.Data[field] != float64(0) {
				t.Fatalf("%s zero reset absent: %s", field, data)
			}
		}
		if _, ok := command.Data["Position"]; ok {
			t.Fatal("capitalized typed camera leaked")
		}
	}
	sparse := map[string]any{"fov": 50.0}
	command := SetCameraCommand(sparse)
	if len(command.Data.(map[string]any)) != 1 {
		t.Fatal("timeline patch replaced complete state")
	}
}

func TestCameraTransitionInterruptionEndpointsAndOrthographic(t *testing.T) {
	from := IRCamera{Kind: "perspective", X: 2, Y: 3, Z: 8, RotationX: -.5, FOV: 36}
	to := IRCamera{Kind: "perspective", Y: 12, Z: 2, RotationX: -1.4, FOV: 44, TransitionMS: 400}
	move := CameraTransition{From: from, To: to, Duration: 400 * time.Millisecond, FOVArc: 8}
	readback := from
	readback.Zoom = 1
	if !SameCameraPose(from, readback, .0001) {
		t.Fatal("inactive orthographic defaults restarted a perspective move")
	}
	start, running := move.Sample(0)
	if !running || start != from {
		t.Fatal("start jumped", start)
	}
	mid, running := move.Sample(200 * time.Millisecond)
	if !running || mid.Y <= from.Y || mid.Y >= to.Y {
		t.Fatal("missing intermediate pose")
	}
	reverse := CameraTransition{From: mid, To: from, Duration: 400 * time.Millisecond}
	resumed, _ := reverse.Sample(0)
	if resumed != mid {
		t.Fatal("interrupted camera snapped")
	}
	final, running := move.Sample(move.Duration)
	to.TransitionMS = 0
	if running || final != to {
		t.Fatal("endpoint not exact", final)
	}
	move.Duration = 0
	if got, r := move.Sample(0); r || got != to {
		t.Fatal("reduced motion did not settle")
	}
	move = CameraTransition{From: IRCamera{Kind: "orthographic", Left: -1, Right: 1, Zoom: 1}, To: IRCamera{Kind: "orthographic", Left: -4, Right: 4, Zoom: 2}, Duration: time.Second}
	mid, _ = move.Sample(time.Second / 2)
	if mid.Left >= -1 || mid.Left <= -4 || mid.Zoom <= 1 || mid.Zoom >= 2 {
		t.Fatal("orthographic lens did not interpolate")
	}
}

// The browser eases a camera that carries TransitionMS with the same curve and
// fields as CameraTransition.Sample. These numbers are pinned on both sides:
// client/js/runtime-02-scene-camera-transition.test.ts (GO_SAMPLES) checks the
// mounted runtime against them, so a Go loop that steps SetCamera and the page
// produce one move.
func TestCameraTransitionSampleGolden(t *testing.T) {
	from := IRCamera{Kind: "perspective", Y: .2, Z: 6, RotationX: -.1, FOV: 72, Near: .05, Far: 512, Zoom: 1}
	to := IRCamera{Kind: "perspective", X: 30, Y: 12, Z: 40, RotationX: -.4, RotationY: .8, RotationZ: .2, FOV: 50, Near: .5, Far: 400, Zoom: 1, TransitionMS: 1000}
	move := CameraTransition{From: from, To: to, Duration: time.Second}
	for _, want := range []struct {
		ms                                                                 int
		x, y, z, rotationX, rotationY, rotationZ, fov, nearPlane, farPlane float64
	}{
		{250, 7.097620814033, 2.99173085352, 14.043970255905, -.17097620814, .189269888374, .047317472094, 66.795078069709, .156464312211, 485.502215627608},
		{500, 23.266839333486, 9.351623471171, 32.369084577951, -.332668393335, .620449048893, .155112262223, 54.937651155444, .399002590002, 425.137133154986},
		{750, 28.781032102181, 11.520539293525, 38.618503049139, -.387810321022, .767494189392, .191873547348, 50.893909791734, .481715481533, 404.55081348519},
	} {
		got, running := move.Sample(time.Duration(want.ms) * time.Millisecond)
		if !running {
			t.Fatalf("%d ms: move already finished", want.ms)
		}
		for name, pair := range map[string][2]float64{
			"x": {got.X, want.x}, "y": {got.Y, want.y}, "z": {got.Z, want.z},
			"rotationX": {got.RotationX, want.rotationX}, "rotationY": {got.RotationY, want.rotationY}, "rotationZ": {got.RotationZ, want.rotationZ},
			"fov": {got.FOV, want.fov}, "near": {got.Near, want.nearPlane}, "far": {got.Far, want.farPlane},
		} {
			if math.Abs(pair[0]-pair[1]) > 1e-9 {
				t.Errorf("%d ms: %s = %.12f, want %.12f", want.ms, name, pair[0], pair[1])
			}
		}
		if got.TransitionMS != 0 {
			t.Errorf("%d ms: a sampled pose must not start another move, TransitionMS = %v", want.ms, got.TransitionMS)
		}
	}
}

func TestPerspectiveFitAndNativeCameraRay(t *testing.T) {
	points := []Vector3{Vec3(-3, .2, -2), Vec3(4, .4, 2), Vec3(1, 2, 0)}
	for _, aspect := range []float64{.5, 1.6, 3} {
		opts := PerspectiveFit{Aspect: aspect, Pitch: .8, FOV: 40, Left: .08, Right: .95, Top: .17, Bottom: .84, Near: .1, Far: 300, MinDepth: .5}
		c, err := FitPerspectivePoints(points, opts)
		if err != nil {
			t.Fatal(err)
		}
		for _, p := range points {
			x, y, z := p.X-c.Position.X, p.Y-c.Position.Y, p.Z-c.Position.Z
			// World-to-camera is the inverse of the camera-to-world rotation.
			y, z = y*math.Cos(c.Rotation.X)+z*math.Sin(c.Rotation.X), -y*math.Sin(c.Rotation.X)+z*math.Cos(c.Rotation.X)
			tangent := math.Tan(c.FOV * math.Pi / 360)
			sx, sy := .5+x/(-2*z*tangent*aspect), .5-y/(-2*z*tangent)
			if sx < opts.Left-1e-10 || sx > opts.Right+1e-10 || sy < opts.Top-1e-10 || sy > opts.Bottom+1e-10 {
				t.Fatal("point escaped fit", sx, sy)
			}
		}
	}
	ray, err := CameraRay(IRCamera{Kind: "perspective", X: 2, Y: 3, Z: 8, FOV: 40}, 50, 50, 100, 100)
	if err != nil || ray.Origin != Vec3(2, 3, 8) || ray.Direction != Vec3(0, 0, -1) {
		t.Fatal("native world convention", ray, err)
	}
	if _, err = CameraRay(IRCamera{Kind: "perspective", FOV: 40}, -1, 0, 100, 100); err == nil {
		t.Fatal("outside ray accepted")
	}
	if _, err = FitPerspectivePoints(points, PerspectiveFit{}); err == nil {
		t.Fatal("invalid fit accepted")
	}
}

func TestFitPerspectiveCenterRayPassesThroughTarget(t *testing.T) {
	target := Vec3(0, 0, 0)
	c, err := FitPerspectivePoints([]Vector3{target}, PerspectiveFit{Aspect: 1, Pitch: math.Pi / 4, FOV: 60, Left: .1, Right: .9, Top: .1, Bottom: .9, Near: .1, Far: 100, MinDepth: 1})
	if err != nil {
		t.Fatal(err)
	}
	ray, err := CameraRay(CameraIR(c), 50, 50, 100, 100)
	if err != nil {
		t.Fatal(err)
	}
	// Distance from the target to the center ray line, and along-ray depth.
	toTarget := Vector3{X: target.X - ray.Origin.X, Y: target.Y - ray.Origin.Y, Z: target.Z - ray.Origin.Z}
	along := toTarget.X*ray.Direction.X + toTarget.Y*ray.Direction.Y + toTarget.Z*ray.Direction.Z
	closest := Vector3{X: ray.Origin.X + ray.Direction.X*along, Y: ray.Origin.Y + ray.Direction.Y*along, Z: ray.Origin.Z + ray.Direction.Z*along}
	dx, dy, dz := target.X-closest.X, target.Y-closest.Y, target.Z-closest.Z
	if along <= 0 || math.Sqrt(dx*dx+dy*dy+dz*dz) > 1e-9 {
		t.Fatalf("center ray from %v dir %v misses target at along=%v miss=%v", ray.Origin, ray.Direction, along, math.Sqrt(dx*dx+dy*dy+dz*dz))
	}
}

func TestFitPerspectiveRejectsPointsBeyondFarPlane(t *testing.T) {
	points := []Vector3{Vec3(0, 0, 0), Vec3(0, 0, -20)}
	opts := PerspectiveFit{Aspect: 1, Pitch: 0, FOV: 60, Left: .1, Right: .9, Top: .1, Bottom: .9, Near: 1, Far: 10}
	if _, err := FitPerspectivePoints(points, opts); err == nil {
		t.Fatal("fit enclosing a point beyond Far succeeded")
	}
	opts.Far = 30
	c, err := FitPerspectivePoints(points, opts)
	if err != nil {
		t.Fatalf("fit within Far rejected: %v", err)
	}
	for _, p := range points {
		depth := c.Position.Z - p.Z
		if depth < 1 || depth > 30 {
			t.Fatalf("point %v depth %v outside [1,30] from camera %v", p, depth, c.Position)
		}
	}
}

func TestOrthographicCameraRay(t *testing.T) {
	// Noncenter [2,8]x[1,5] at zoom 2 -> center (5,3), half (1.5,1).
	cam := IRCamera{Kind: "orthographic", X: 10, Y: 20, Z: 30, Left: 2, Right: 8, Bottom: 1, Top: 5, Zoom: 2}
	ray, err := CameraRay(cam, 100, 50, 100, 100)
	if err != nil {
		t.Fatal(err)
	}
	if ray.Origin != Vec3(16.5, 23, 30) || ray.Direction != Vec3(0, 0, -1) {
		t.Fatalf("noncenter ortho ray = %+v", ray)
	}
	// Portrait defaults: zero zoom omits to 1, degenerate bounds give halfHeight 3, aspect 0.5.
	ray, err = CameraRay(IRCamera{Kind: "orthographic"}, 100, 0, 100, 200)
	if err != nil {
		t.Fatal(err)
	}
	if ray.Origin != Vec3(1.5, 3, 0) || ray.Direction != Vec3(0, 0, -1) {
		t.Fatalf("portrait default ray = %+v", ray)
	}
	// RotationZ 90deg rotates the local +X offset to +Y, direction stays -Z.
	cam.RotationZ = math.Pi / 2
	ray, err = CameraRay(cam, 100, 50, 100, 100)
	if err != nil {
		t.Fatal(err)
	}
	if math.Abs(ray.Origin.X-7) > 1e-9 || math.Abs(ray.Origin.Y-26.5) > 1e-9 || math.Abs(ray.Origin.Z-30) > 1e-9 || ray.Direction != Vec3(0, 0, -1) {
		t.Fatalf("rotated ortho ray = %+v", ray)
	}
	if _, err = CameraRay(IRCamera{Kind: "orthographic", Left: math.NaN()}, 0, 0, 100, 100); err == nil {
		t.Fatal("nonfinite orthographic ray accepted")
	}
}
