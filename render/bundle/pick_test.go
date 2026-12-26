package bundle

import (
	"encoding/binary"
	"errors"
	"io"
	"math"
	"testing"
	"testing/synctest"

	"m31labs.dev/gosx/engine"
)

type pickReadBuffer struct {
	fakeBuffer
	data []byte
	err  error
	wait chan struct{}
}

func (b *pickReadBuffer) ReadAsync(int) ([]byte, error) {
	if b.wait != nil {
		<-b.wait
	}
	return b.data, b.err
}

func TestPickReadbackDistinguishesFailureFromBackground(t *testing.T) {
	mapErr := errors.New("map failed")
	for _, tc := range []struct {
		name    string
		data    []byte
		readErr error
		wantErr error
		wantID  uint32
	}{
		{"background", make([]byte, 4), nil, nil, 0},
		{"hit", []byte{7, 0, 0, 0}, nil, nil, 7},
		{"failed", nil, mapErr, mapErr, 0},
		{"truncated", []byte{7}, nil, io.ErrUnexpectedEOF, 0},
	} {
		t.Run(tc.name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				r := &Renderer{}
				buffer := &pickReadBuffer{data: tc.data, err: tc.readErr}
				calls := 0
				r.QueuePickResultWithError(1, 1, func(result PickResult, err error) {
					calls++
					if !errors.Is(err, tc.wantErr) || result.ID != tc.wantID {
						t.Errorf("got ID %d, error %v, want ID %d, error %v", result.ID, err, tc.wantID, tc.wantErr)
					}
				})
				r.pendingPick.staging, r.pendingPick.submitFrame = buffer, true
				r.finishPickReadback()
				synctest.Wait()
				if calls != 1 || r.pendingPick != nil || !buffer.destroyed {
					t.Fatalf("calls=%d pending=%v destroyed=%v", calls, r.pendingPick, buffer.destroyed)
				}
			})
		})
	}
}

func TestPickFailedReadbackAfterReplacement(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		r := &Renderer{}
		buffer := &pickReadBuffer{err: errors.New("map failed"), wait: make(chan struct{})}
		r.QueuePickResultWithError(1, 1, func(PickResult, error) { t.Error("superseded pick fired") })
		r.pendingPick.staging, r.pendingPick.submitFrame = buffer, true
		r.finishPickReadback()
		synctest.Wait()
		r.QueuePick(2, 2, func(uint32) { t.Error("replacement fired early") })
		replacement := r.pendingPick
		close(buffer.wait)
		synctest.Wait()
		if r.pendingPick != replacement || !buffer.destroyed {
			t.Fatalf("replacement lost or old staging buffer leaked: pending=%v destroyed=%v", r.pendingPick, buffer.destroyed)
		}
	})
}

func TestPickStagingFailure(t *testing.T) {
	d := newFakeDevice()
	d.failBufferLabel = "bundle.pick.staging"
	r := &Renderer{device: d}
	var failure error
	r.QueuePickResultWithError(1, 1, func(_ PickResult, err error) { failure = err })
	r.recordPickCopy(&fakeEncoder{}, &engine.RenderBundle{}, 4, 4)
	if failure == nil || r.pendingPick != nil {
		t.Fatalf("staging error=%v pending=%v", failure, r.pendingPick)
	}
	var legacy PickResult
	r.QueuePickResult(1, 1, func(result PickResult) { legacy = result })
	r.recordPickCopy(&fakeEncoder{}, &engine.RenderBundle{}, 4, 4)
	if legacy != backgroundPickResult() {
		t.Fatalf("legacy staging failure = %+v, want background", legacy)
	}
}

func TestQueuePickDestroysUnsubmittedStaging(t *testing.T) {
	old := &fakeBuffer{}
	r := &Renderer{
		pendingPick: &pickRequest{
			staging: old,
		},
	}

	r.QueuePick(4, 8, func(uint32) {})

	if !old.destroyed {
		t.Fatal("old unsubmitted staging buffer was not destroyed")
	}
	if r.pendingPick == nil || r.pendingPick.x != 4 || r.pendingPick.y != 8 {
		t.Fatalf("replacement pick = %#v", r.pendingPick)
	}
}

func TestQueuePickRetiresSubmittedStaging(t *testing.T) {
	old := &fakeBuffer{}
	req := &pickRequest{
		staging:     old,
		submitFrame: true,
		submitted:   true,
	}
	r := &Renderer{pendingPick: req}

	r.QueuePick(4, 8, func(uint32) {})

	if old.destroyed {
		t.Fatal("submitted staging buffer was destroyed before readback cleanup")
	}
	if len(r.retiredPicks) != 1 || r.retiredPicks[0] != req {
		t.Fatalf("retired picks = %#v, want old request", r.retiredPicks)
	}
}

func TestQueuePickLeavesInFlightStagingOwnedByReadback(t *testing.T) {
	old := &fakeBuffer{}
	r := &Renderer{
		pendingPick: &pickRequest{
			staging:  old,
			inFlight: true,
		},
	}

	r.QueuePick(4, 8, func(uint32) {})

	if old.destroyed {
		t.Fatal("in-flight staging buffer was destroyed by replacement")
	}
	if len(r.retiredPicks) != 0 {
		t.Fatalf("retired picks = %#v, want none for in-flight request", r.retiredPicks)
	}
}

func TestUpdatePickSpansAssignsStableObjectInstanceIDs(t *testing.T) {
	r := &Renderer{}
	r.updatePickSpans(&engine.RenderBundle{
		InstancedMeshes: []engine.RenderInstancedMesh{
			{ID: "left", InstanceCount: 2},
			{ID: "empty"},
			{ID: "right", InstanceCount: 1},
		},
	})

	bases := r.pickBases
	if len(bases) != 3 || bases[0] != 1 || bases[1] != 0 || bases[2] != 3 {
		t.Fatalf("bases = %#v", bases)
	}
	targets := &pickTargets{spans: r.pickSpans}
	if got := targets.resultForID(1); got.ObjectID != "left" || got.ObjectIndex != 0 || got.InstanceIndex != 0 {
		t.Fatalf("target 1 = %#v", got)
	}
	if got := targets.resultForID(2); got.ObjectID != "left" || got.ObjectIndex != 0 || got.InstanceIndex != 1 {
		t.Fatalf("target 2 = %#v", got)
	}
	if got := targets.resultForID(3); got.ObjectID != "right" || got.ObjectIndex != 2 || got.InstanceIndex != 0 {
		t.Fatalf("target 3 = %#v", got)
	}
}

// TestUpdatePickSpansReusesBackingSlices pins the allocation fix for defect A:
// the renderer must not rebuild a per-instance pick map on every frame.
func TestUpdatePickSpansReusesBackingSlices(t *testing.T) {
	r := &Renderer{}
	b := engine.RenderBundle{
		InstancedMeshes: []engine.RenderInstancedMesh{
			{ID: "grid", InstanceCount: 4096},
		},
	}
	r.updatePickSpans(&b)
	basesPtr := &r.pickBases[0]
	spansPtr := &r.pickSpans[0]

	allocs := testing.AllocsPerRun(20, func() { r.updatePickSpans(&b) })
	if allocs != 0 {
		t.Fatalf("updatePickSpans allocs per frame = %v, want 0", allocs)
	}
	if &r.pickBases[0] != basesPtr || &r.pickSpans[0] != spansPtr {
		t.Fatal("updatePickSpans reallocated its backing slices")
	}
	if len(r.pickSpans) != 1 || r.pickSpans[0].count != 4096 {
		t.Fatalf("spans = %#v, want one span covering 4096 instances", r.pickSpans)
	}
}

func TestPickResultForIDFallsBackToNumericIndex(t *testing.T) {
	got := pickResultForID(nil, 7)
	if got.ID != 7 || got.ObjectIndex != 6 || got.InstanceIndex != -1 || got.TriangleIndex != -1 {
		t.Fatalf("fallback result = %#v", got)
	}
	bg := pickResultForID(nil, 0)
	if bg.ID != 0 || bg.ObjectIndex != -1 || bg.InstanceIndex != -1 {
		t.Fatalf("background result = %#v", bg)
	}
}

func TestPickTargetsForRequestAddsPrimitiveHitMetadata(t *testing.T) {
	b := engine.RenderBundle{
		Camera: engine.RenderCamera{Z: 6, FOV: math.Pi / 2, Near: 0.1, Far: 100},
		InstancedMeshes: []engine.RenderInstancedMesh{{
			ID:            "hero",
			Kind:          "box",
			InstanceCount: 1,
			Transforms:    identityTransform(),
		}},
	}
	r := &Renderer{}
	r.updatePickSpans(&b)
	targets := r.pickTargetsForRequest(&b, 100, 100, 201, 201)

	got := targets.resultForID(1)
	if got.ObjectID != "hero" || got.ObjectIndex != 0 || got.InstanceIndex != 0 {
		t.Fatalf("identity metadata = %#v", got)
	}
	if got.TriangleIndex < 0 || got.PrimitiveIndex != got.TriangleIndex {
		t.Fatalf("triangle metadata = %#v", got)
	}
	if math.Abs(float64(got.Depth-5)) > 0.001 {
		t.Fatalf("depth = %v, want near 5", got.Depth)
	}
	if math.Abs(float64(got.WorldPosition[0])) > 0.001 ||
		math.Abs(float64(got.WorldPosition[1])) > 0.001 ||
		math.Abs(float64(got.WorldPosition[2]-1)) > 0.001 {
		t.Fatalf("world position = %#v, want center of front face", got.WorldPosition)
	}
	if math.Abs(float64(got.LocalPosition[2]-1)) > 0.001 {
		t.Fatalf("local position = %#v, want z=1", got.LocalPosition)
	}
	if got.UV[0] < 0 || got.UV[0] > 1 || got.UV[1] < 0 || got.UV[1] > 1 {
		t.Fatalf("uv = %#v, want normalized coordinates", got.UV)
	}
}

func TestPickTargetsForRequestAddsSurfaceUVMetadata(t *testing.T) {
	b := engine.RenderBundle{
		Camera: engine.RenderCamera{Z: 6, FOV: math.Pi / 2, Near: 0.1, Far: 100},
		Surfaces: []engine.RenderSurface{{
			ID:          "panel",
			Positions:   testSurfacePositions(),
			UV:          testSurfaceUV(),
			VertexCount: 6,
		}},
	}
	r := &Renderer{}
	r.updatePickSpans(&b)
	targets := r.pickTargetsForRequest(&b, 100, 100, 201, 201)

	got := targets.resultForID(1)
	if got.ObjectID != "panel" || got.ObjectIndex != 0 || got.InstanceIndex != -1 {
		t.Fatalf("surface metadata = %#v", got)
	}
	if got.TriangleIndex < 0 || got.PrimitiveIndex != got.TriangleIndex {
		t.Fatalf("surface triangle metadata = %#v", got)
	}
	if math.Abs(float64(got.Depth-6)) > 0.001 {
		t.Fatalf("surface depth = %v, want near 6", got.Depth)
	}
	if math.Abs(float64(got.UV[0]-0.5)) > 0.01 || math.Abs(float64(got.UV[1]-0.5)) > 0.01 {
		t.Fatalf("surface uv = %#v, want center", got.UV)
	}
}

func TestInstanceRecordBytesPacksMatrixAndPickID(t *testing.T) {
	transforms := append(identityTransform(), translatedTransform(4, 5, 6)...)
	data := instanceRecordBytes(transforms, 2, 11)
	if len(data) != 2*instanceRecordStride {
		t.Fatalf("record bytes len = %d", len(data))
	}
	if got := binary.LittleEndian.Uint32(data[64:68]); got != 11 {
		t.Fatalf("first pick id = %d, want 11", got)
	}
	if got := binary.LittleEndian.Uint32(data[instanceRecordStride+64 : instanceRecordStride+68]); got != 12 {
		t.Fatalf("second pick id = %d, want 12", got)
	}
	x := math.Float32frombits(binary.LittleEndian.Uint32(data[instanceRecordStride+12*4 : instanceRecordStride+13*4]))
	y := math.Float32frombits(binary.LittleEndian.Uint32(data[instanceRecordStride+13*4 : instanceRecordStride+14*4]))
	z := math.Float32frombits(binary.LittleEndian.Uint32(data[instanceRecordStride+14*4 : instanceRecordStride+15*4]))
	if x != 4 || y != 5 || z != 6 {
		t.Fatalf("second translation = (%v,%v,%v)", x, y, z)
	}
}

func TestPickTargetsForRequestExposesClickRayOnHitsAndBackground(t *testing.T) {
	b := engine.RenderBundle{
		Camera: engine.RenderCamera{Z: 6, FOV: math.Pi / 2, Near: 0.1, Far: 100},
		InstancedMeshes: []engine.RenderInstancedMesh{{
			ID:            "hero",
			Kind:          "box",
			InstanceCount: 1,
			Transforms:    identityTransform(),
		}},
	}
	r := &Renderer{}
	r.updatePickSpans(&b)
	targets := r.pickTargetsForRequest(&b, 100, 100, 201, 201)

	got := targets.resultForID(1)
	if math.Abs(float64(got.RayOrigin[0])) > 0.001 || math.Abs(float64(got.RayOrigin[1])) > 0.001 || math.Abs(float64(got.RayOrigin[2]-6)) > 0.001 {
		t.Fatalf("ray origin = %#v, want camera position (0,0,6)", got.RayOrigin)
	}
	if math.Abs(float64(got.RayDirection[0])) > 0.001 || math.Abs(float64(got.RayDirection[1])) > 0.001 || math.Abs(float64(got.RayDirection[2]+1)) > 0.001 {
		t.Fatalf("ray direction = %#v, want straight -Z for the center pixel", got.RayDirection)
	}
	background := targets.resultForID(0)
	if background.ObjectIndex != -1 {
		t.Fatalf("background result = %#v", background)
	}
	if background.RayOrigin != got.RayOrigin || background.RayDirection != got.RayDirection {
		t.Fatalf("background click must still carry the ray: %#v", background)
	}
	// A missed instance keeps its identity from the span table and still
	// carries the click ray, without any per-instance map ever being built.
	missed := targets.resultForID(1)
	if missed.ObjectID != "hero" {
		t.Fatalf("span identity lost: %#v", missed)
	}
}

// TestPickTargetsForRequestKeepsHitsMapSmall pins the second half of defect A:
// only the instances the click ray crosses enter the map, so a dense scene does
// not pay for one map entry per instance.
func TestPickTargetsForRequestKeepsHitsMapSmall(t *testing.T) {
	const instances = 512
	transforms := make([]float64, instances*16)
	for i := 0; i < instances; i++ {
		base := i * 16
		transforms[base+0] = 1
		transforms[base+5] = 1
		transforms[base+10] = 1
		transforms[base+15] = 1
		// Spread the instances along +X so the centre ray crosses only one.
		transforms[base+12] = float64(i) * 8
	}
	b := engine.RenderBundle{
		Camera: engine.RenderCamera{Z: 6, FOV: math.Pi / 2, Near: 0.1, Far: 100},
		InstancedMeshes: []engine.RenderInstancedMesh{{
			ID:            "row",
			Kind:          "box",
			InstanceCount: instances,
			Transforms:    transforms,
		}},
	}
	r := &Renderer{}
	r.updatePickSpans(&b)
	targets := r.pickTargetsForRequest(&b, 100, 100, 201, 201)

	if len(targets.hits) != 1 {
		t.Fatalf("hits = %d, want only the instance under the cursor", len(targets.hits))
	}
	if got := targets.resultForID(1); got.TriangleIndex < 0 {
		t.Fatalf("instance under the cursor lost its geometry: %#v", got)
	}
	if got := targets.resultForID(instances); got.ObjectID != "row" || got.InstanceIndex != instances-1 {
		t.Fatalf("off-ray instance identity = %#v", got)
	}
}

func TestPickRayForOrthographicCameraIsParallel(t *testing.T) {
	cam := engine.RenderCamera{Mode: "orthographic", Z: 10, Left: -4, Right: 4, Top: 3, Bottom: -3, Zoom: 1, Near: 0.1, Far: 100}
	center := pickRayForCamera(cam, 100, 100, 201, 201)
	if math.Abs(float64(center.dir[0])) > 1e-6 || math.Abs(float64(center.dir[1])) > 1e-6 || math.Abs(float64(center.dir[2]+1)) > 1e-6 {
		t.Fatalf("ortho center dir = %#v, want -Z", center.dir)
	}
	if math.Abs(float64(center.origin[2]-10)) > 1e-6 || math.Abs(float64(center.origin[0])) > 1e-4 {
		t.Fatalf("ortho center origin = %#v", center.origin)
	}
	edge := pickRayForCamera(cam, 201, 100, 201, 201)
	if edge.dir != center.dir {
		t.Fatalf("ortho rays must be parallel: %#v vs %#v", edge.dir, center.dir)
	}
	if float64(edge.origin[0]) < 3.5 {
		t.Fatalf("ortho edge origin must offset along +X by ~half width, got %#v", edge.origin)
	}
}

func TestPickRayRoundTripsOrtho2DProjection(t *testing.T) {
	// World point x=25.5 on a 100x100 board at zoom 1, pan 0 projects to
	// NDC x = 25.5/50 = 0.51, i.e. pixel x = (0.51+1)/2*100 - 0.5 = 75.
	cam := OrthoCamera2D(1, 0, 0, 100, 100)
	m := computeMVP(cam, 100, 100)
	ndcX := m[0]*25.5 + m[12]
	if math.Abs(float64(ndcX-0.51)) > 1e-4 {
		t.Fatalf("projected NDC x = %v, want 0.51", ndcX)
	}
	ray := pickRayForCamera(cam, 75, 49, 100, 100)
	if math.Abs(float64(ray.origin[0]-25.5)) > 0.6 {
		t.Fatalf("pick ray origin x = %v, want near 25.5", ray.origin[0])
	}
	if math.Abs(float64(ray.origin[1]-0.5)) > 0.6 {
		t.Fatalf("pick ray origin y = %v, want near 0.5 (pixel row 49)", ray.origin[1])
	}
	if ray.dir != [3]float32{0, 0, -1} {
		t.Fatalf("ortho2d pick dir = %v, want -Z", ray.dir)
	}
}

func TestComputeMVPOrthographicMatchesPickRay(t *testing.T) {
	cam := engine.RenderCamera{Mode: "orthographic", X: 0, Y: 0, Z: 10, Left: -4, Right: 4, Top: 3, Bottom: -3, Zoom: 2, Near: 0.1, Far: 100}
	m := computeMVP(cam, 200, 200)
	// A world point at view x=1 (half of the zoomed half-width 2) must
	// project to NDC x=0.5 regardless of its depth.
	project := func(x, z float32) float32 {
		cx := m[0]*x + m[8]*z + m[12]
		cw := m[3]*x + m[11]*z + m[15]
		return cx / cw
	}
	nearX := project(1, -2)
	farX := project(1, -50)
	if math.Abs(float64(nearX-0.5)) > 1e-4 || math.Abs(float64(farX-0.5)) > 1e-4 {
		t.Fatalf("orthographic projection at two depths = %v, %v, want both 0.5", nearX, farX)
	}
	// Pixel whose pick ray passes through world x=1 at z=0 board plane:
	// nxNorm = 1/2 = 0.5 -> pixel (0.75*200)-0.5 = 149.5 -> 149 or 150.
	ray := pickRayForCamera(cam, 150, 100, 200, 200)
	if math.Abs(float64(ray.origin[0]-1.01)) > 0.05 {
		t.Fatalf("orthographic pick origin x = %v, want near 1.01", ray.origin[0])
	}
}

func TestRecordPickCopyRerecordsAfterUnsubmittedFrame(t *testing.T) {
	d := newFakeDevice()
	r := &Renderer{
		device:      d,
		idBufferTex: &fakeTexture{},
	}
	req := &pickRequest{x: 1, y: 1, cb: func(PickResult, error) {}}
	r.pendingPick = req

	enc1 := &fakeEncoder{}
	r.recordPickCopy(enc1, &engine.RenderBundle{}, 4, 4)
	if enc1.textureCopies != 1 {
		t.Fatalf("first frame copies = %d, want 1", enc1.textureCopies)
	}
	if !req.submitFrame || req.submitted {
		t.Fatalf("after recording submitFrame=%v submitted=%v, want recorded but not submitted", req.submitFrame, req.submitted)
	}
	// Simulate Frame failing after recordPickCopy: finishPickReadback is
	// never called. The next frame must record the copy again instead
	// of reading back from the never-submitted staging buffer.
	enc2 := &fakeEncoder{}
	r.recordPickCopy(enc2, &engine.RenderBundle{}, 4, 4)
	if enc2.textureCopies != 1 {
		t.Fatalf("retry frame copies = %d, want the copy re-recorded", enc2.textureCopies)
	}
	if req.submitted {
		t.Fatal("request marked submitted before finishPickReadback")
	}
}

func TestOrthographicPickRayAndProjectRoundTrip(t *testing.T) {
	cam := engine.RenderCamera{Mode: "orthographic", X: 10, Y: 20, Z: 30, Left: 2, Right: 8, Bottom: 1, Top: 5, Zoom: 2, Near: 0.1, Far: 100}
	// Bounds [3.5,6.5]x[2,4]; pixel (199,49) in 200x100 -> local approx (6.4925,3.01,0).
	ray := pickRayForCamera(cam, 199, 49, 200, 100)
	if math.Abs(float64(ray.origin[0]-16.4925)) > 1e-3 || math.Abs(float64(ray.origin[1]-23.01)) > 1e-3 || ray.origin[2] != 30 || ray.dir != [3]float32{0, 0, -1} {
		t.Fatalf("ortho pick ray = %+v", ray)
	}
	mvp := computeOrthographicMVP(cam, 200, 100)
	project := func(p [3]float32) (float64, float64) {
		cx := float64(mvp[0]*p[0] + mvp[4]*p[1] + mvp[8]*p[2] + mvp[12])
		cy := float64(mvp[1]*p[0] + mvp[5]*p[1] + mvp[9]*p[2] + mvp[13])
		cw := float64(mvp[3]*p[0] + mvp[7]*p[1] + mvp[11]*p[2] + mvp[15])
		return (cx/cw + 1) / 2 * 200, (1 - cy/cw) / 2 * 100
	}
	point := [3]float32{ray.origin[0] + ray.dir[0]*5, ray.origin[1] + ray.dir[1]*5, ray.origin[2] + ray.dir[2]*5}
	px, py := project(point)
	if math.Abs(px-199.5) > 1e-3 || math.Abs(py-49.5) > 1e-3 {
		t.Fatalf("project/pick roundtrip = (%v,%v), want (199.5,49.5)", px, py)
	}
	// Portrait defaults: zero bounds/zoom -> halfHeight 3, aspect 0.5.
	ray = pickRayForCamera(engine.RenderCamera{Mode: "orthographic"}, 99, 0, 100, 200)
	if math.Abs(float64(ray.origin[0]-1.485)) > 1e-3 || math.Abs(float64(ray.origin[1]-2.985)) > 1e-3 {
		t.Fatalf("portrait default pick ray = %+v", ray)
	}
	// Rotated: RotationY 90deg turns forward -Z to +X (view uses RotX*RotY inverse).
	cam.RotationY = math.Pi / 2
	ray = pickRayForCamera(cam, 100, 50, 200, 100)
	if math.Abs(float64(ray.dir[0]-1)) > 1e-5 || math.Abs(float64(ray.dir[1])) > 1e-5 || math.Abs(float64(ray.dir[2])) > 1e-5 {
		t.Fatalf("rotated ortho pick dir = %v", ray.dir)
	}
	// Parallel rays: origin offset stays perpendicular to dir.
	dot := float64((ray.origin[0]-float32(cam.X))*ray.dir[0] + (ray.origin[1]-float32(cam.Y))*ray.dir[1] + (ray.origin[2]-float32(cam.Z))*ray.dir[2])
	if math.Abs(dot) > 1e-3 {
		t.Fatalf("rotated ortho offset not perpendicular, dot=%v origin=%v", dot, ray.origin)
	}
}
