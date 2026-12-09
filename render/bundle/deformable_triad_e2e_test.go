package bundle

import (
	"encoding/binary"
	"fmt"
	"math"
	"slices"
	"strings"
	"testing"

	"m31labs.dev/gosx/engine"
	"m31labs.dev/gosx/physics"
	"m31labs.dev/gosx/render/compute"
	"m31labs.dev/gosx/render/gpu"
	"m31labs.dev/gosx/scene"
)

type triadFrameStats struct {
	inertialCalls      int
	gradientCalls      int
	optimizerCalls     int
	collisionDATCalls  int
	normalCalls        int
	renderPassesSeen   int
	colliderBuf        gpu.Buffer
	colliderCount      uint32
	lastStepIterations uint32
}

// triadKernelAndOptimizer implements both compute.DeformablePhysicsKernels
// (Elio WGSL kernels) and compute.NeDOOptimizer (Eos neural descent runtime),
// dispatching real compute passes onto ctx.Encoder and recording exact phase
// ordering and per-frame dispatch counts for end-to-end triad verification.
type triadKernelAndOptimizer struct {
	name   string
	frames []*triadFrameStats
	cur    *triadFrameStats
}

func (k *triadKernelAndOptimizer) beginFrame() *triadFrameStats {
	st := &triadFrameStats{}
	k.frames = append(k.frames, st)
	k.cur = st
	return st
}

func (k *triadKernelAndOptimizer) dispatch(ctx compute.PassContext, numVerts uint32) {
	if enc, ok := ctx.Encoder.(*fakeEncoder); ok {
		if len(enc.passes) > k.cur.renderPassesSeen {
			k.cur.renderPassesSeen = len(enc.passes)
		}
	}
	cp := ctx.Encoder.BeginComputePass()
	groups := int((numVerts + 63) / 64)
	if groups < 1 {
		groups = 1
	}
	cp.DispatchWorkgroups(groups, 1, 1)
	cp.End()
}

func (k *triadKernelAndOptimizer) RecordInertial(ctx compute.PassContext, buffers compute.NeDOBindingSet, p compute.DeformableStepParams) error {
	k.cur.inertialCalls++
	k.cur.colliderBuf = buffers.Colliders
	k.cur.colliderCount = p.ColliderCount
	k.cur.lastStepIterations = p.IterationCount
	k.dispatch(ctx, p.NumVerts)
	return nil
}

func (k *triadKernelAndOptimizer) RecordGradients(ctx compute.PassContext, buffers compute.NeDOBindingSet, p compute.DeformableStepParams) error {
	k.cur.gradientCalls++
	k.cur.colliderBuf = buffers.Colliders
	k.cur.colliderCount = p.ColliderCount
	k.dispatch(ctx, p.NumVerts)
	return nil
}

func (k *triadKernelAndOptimizer) RecordStep(ctx compute.PassContext, buffers compute.NeDOBindingSet, numVerts uint32) error {
	k.cur.optimizerCalls++
	k.cur.colliderBuf = buffers.Colliders
	k.dispatch(ctx, numVerts)
	return nil
}

func (k *triadKernelAndOptimizer) RecordCollisionAndDAT(ctx compute.PassContext, buffers compute.NeDOBindingSet, p compute.DeformableStepParams) error {
	k.cur.collisionDATCalls++
	k.cur.colliderBuf = buffers.Colliders
	k.cur.colliderCount = p.ColliderCount
	k.dispatch(ctx, p.NumVerts)
	return nil
}

func (k *triadKernelAndOptimizer) RecordNormals(ctx compute.PassContext, buffers compute.NeDOBindingSet, p compute.DeformableStepParams) error {
	k.cur.normalCalls++
	k.dispatch(ctx, p.NumVerts)
	return nil
}

func makePersistentDeformableBuffers(t *testing.T, d *fakeDevice, prefix string, numVerts int) compute.NeDOBindingSet {
	t.Helper()
	vec3Bytes := numVerts * compute.VertexVec3Stride
	makeBuf := func(suffix string, size int, usage gpu.BufferUsage) gpu.Buffer {
		b, err := d.CreateBuffer(gpu.BufferDesc{
			Size:  size,
			Usage: usage,
			Label: prefix + "." + suffix,
		})
		if err != nil {
			t.Fatalf("CreateBuffer(%s.%s): %v", prefix, suffix, err)
		}
		return b
	}
	vtxStorage := gpu.BufferUsageStorage | gpu.BufferUsageVertex | gpu.BufferUsageCopyDst
	storageOnly := gpu.BufferUsageStorage | gpu.BufferUsageCopyDst
	return compute.NeDOBindingSet{
		Positions:         makeBuf("positions", vec3Bytes, vtxStorage),
		Normals:           makeBuf("normals", vec3Bytes, vtxStorage),
		PrevPositions:     makeBuf("prev", vec3Bytes, storageOnly),
		InertialPositions: makeBuf("inertial", vec3Bytes, storageOnly),
		Gradients:         makeBuf("gradients", vec3Bytes, storageOnly),
		OptimizerState:    makeBuf("optstate", vec3Bytes*4, storageOnly),
		RestState:         makeBuf("rest", vec3Bytes*2, storageOnly),
		Params:            makeBuf("params", 64, gpu.BufferUsageUniform|gpu.BufferUsageCopyDst),
	}
}

func decodeGPUColliderRecords(t *testing.T, raw []byte) []physics.GPUColliderRecord {
	t.Helper()
	if len(raw) == 0 || len(raw)%physics.GPUColliderRecordBytes != 0 {
		t.Fatalf("collider byte length %d is not a non-zero multiple of %d", len(raw), physics.GPUColliderRecordBytes)
	}
	n := len(raw) / physics.GPUColliderRecordBytes
	out := make([]physics.GPUColliderRecord, n)
	readVec4 := func(off int) [4]float32 {
		return [4]float32{
			math.Float32frombits(binary.LittleEndian.Uint32(raw[off+0 : off+4])),
			math.Float32frombits(binary.LittleEndian.Uint32(raw[off+4 : off+8])),
			math.Float32frombits(binary.LittleEndian.Uint32(raw[off+8 : off+12])),
			math.Float32frombits(binary.LittleEndian.Uint32(raw[off+12 : off+16])),
		}
	}
	for i := 0; i < n; i++ {
		base := i * physics.GPUColliderRecordBytes
		out[i] = physics.GPUColliderRecord{
			A: readVec4(base + 0),
			B: readVec4(base + 16),
			C: readVec4(base + 32),
		}
	}
	return out
}

// TestDeformableTriadEndToEnd proves the complete GoSX side of the
// GoSX + Elio + Eos NeDO deformable triad across 3 rendered frames:
//   - Real deterministic physics.World stepped with StepFixed() exporting
//     48-byte analytical GPU collider records (plane, sphere, character
//     capsule, kinematic crush box) uploaded once per frame and shared on the
//     compute bus under compute.ColliderBufferKey.
//   - Two compute.DeformablePass instances ("hero-cape" targeting an object
//     mesh via ObjectMeshBusKey, and "squishy-bar" targeting an instanced mesh
//     via InstancedMeshKey) executing in PhaseAfterCull BEFORE all CSM shadow
//     cascades and the main lit pass.
//   - Live QualityLadder tier scaling ("low" K=2 -> "high" K=10 -> "ultra"
//     K=20) via ApplyQualityTier with zero GPU buffer reallocation after first
//     frame warmup.
//   - Both published RoleVertex position and normal streams bound in all 3 CSM
//     shadow cascade passes (positions) and the main lit pass (positions +
//     normals) on every frame, replacing static mesh vertex buffers.
func TestDeformableTriadEndToEnd(t *testing.T) {
	// 1) Construct deterministic physics.World with floor, moving dynamic
	// sphere, character controller capsule, and kinematic crush box.
	world := physics.NewWorld(physics.DefaultWorldConfig())

	world.AddCollider(physics.ColliderConfig{
		Shape:    physics.ShapePlane,
		Normal:   physics.Vec3{Y: 1},
		Distance: 0,
	})

	sphereBody := world.AddBody(physics.BodyConfig{
		ID:       "hero-sphere",
		Mass:     2.0,
		Position: physics.Vec3{X: 0.2, Y: 2.4, Z: 0.3},
		Velocity: physics.Vec3{X: -0.4, Y: 0.0, Z: -0.2},
		Friction: 0.45,
	})
	sphereBody.AddCollider(physics.ColliderConfig{
		Shape:  physics.ShapeSphere,
		Radius: 0.42,
	})

	world.AddCharacter(physics.CharacterConfig{
		ID:          "hero-avatar",
		Position:    physics.Vec3{X: -0.6, Y: 0.95, Z: -0.1},
		Radius:      0.34,
		TotalHeight: 1.76,
	})

	crushPlate := world.AddBody(physics.BodyConfig{
		ID:          "crush-plate",
		IsKinematic: true,
		Position:    physics.Vec3{X: 0.85, Y: 1.80, Z: 0.0},
		Friction:    0.55,
	})
	crushPlate.AddCollider(physics.ColliderConfig{
		Shape:  physics.ShapeBox,
		Width:  1.4,
		Height: 0.2,
		Depth:  1.2,
	})

	// Author QualityLadder matching the deformable TierIterations map.
	ladder := []scene.QualityRung{
		{Name: "low", ComputeBudgetScale: 0.25, ExpensivePassCadence: 1},
		{Name: "medium", ComputeBudgetScale: 0.50, ExpensivePassCadence: 1},
		{Name: "high", ComputeBudgetScale: 0.75, ExpensivePassCadence: 1},
		{Name: "ultra", ComputeBudgetScale: 1.00, ExpensivePassCadence: 1},
	}
	tierIterations := map[string]int{
		"low":    2,
		"medium": 5,
		"high":   10,
		"ultra":  20,
	}

	d := newFakeDevice()

	// 2) Prepare the object mesh ("hero-cape", 6 vertices = 2 triangles) and
	// instanced mesh ("squishy-bar", cube primitive = 36 vertices).
	im := engine.RenderInstancedMesh{
		ID:            "squishy-bar",
		Kind:          "cube",
		VertexCount:   36,
		InstanceCount: 1,
		CastShadow:    true,
		Transforms:    identityTransform(),
	}
	capeKey := ObjectMeshBusKey("hero-cape")
	barKey := InstancedMeshKey(0, im)

	capeBuffers := makePersistentDeformableBuffers(t, d, "nedo.hero-cape", 6)
	barBuffers := makePersistentDeformableBuffers(t, d, "nedo.squishy-bar", 36)

	capeTracer := &triadKernelAndOptimizer{name: "hero-cape"}
	barTracer := &triadKernelAndOptimizer{name: "squishy-bar"}

	const substeps = 2
	colliderExportCalls := 0

	capePass, err := compute.NewDeformablePass(compute.DeformablePassConfig{
		ID:             "gosx.deformable.hero-cape",
		MeshKey:        capeKey,
		NumVerts:       6,
		Buffers:        capeBuffers,
		Optimizer:      capeTracer,
		Kernels:        capeTracer,
		Substeps:       substeps,
		Iterations:     tierIterations["low"],
		TierIterations: tierIterations,
		Timestep:       float32(world.FixedTimestep()),
		ColliderSource: func() ([]byte, uint32) {
			colliderExportCalls++
			records := world.ExportGPUColliders(nil, physics.GPUColliderExportOptions{
				Stiffness:       2200,
				DefaultFriction: 0.5,
				ContactRadius:   0.015,
			})
			return physics.MarshalGPUCollidersBytes(records), uint32(len(records))
		},
		PublishColliders: true,
	})
	if err != nil {
		t.Fatalf("NewDeformablePass(hero-cape): %v", err)
	}
	defer capePass.Destroy()

	barPass, err := compute.NewDeformablePass(compute.DeformablePassConfig{
		ID:               "gosx.deformable.squishy-bar",
		MeshKey:          barKey,
		NumVerts:         36,
		Buffers:          barBuffers,
		Optimizer:        barTracer,
		Kernels:          barTracer,
		Substeps:         substeps,
		Iterations:       tierIterations["low"],
		TierIterations:   tierIterations,
		Timestep:         float32(world.FixedTimestep()),
		PublishColliders: false, // reuses shared ColliderBufferKey from hero-cape
	})
	if err != nil {
		t.Fatalf("NewDeformablePass(squishy-bar): %v", err)
	}
	defer barPass.Destroy()

	if capePass.Phase() != compute.PhaseAfterCull || barPass.Phase() != compute.PhaseAfterCull {
		t.Fatalf("expected both passes in PhaseAfterCull, got cape=%v bar=%v", capePass.Phase(), barPass.Phase())
	}

	r, err := New(Config{
		Device:                d,
		Surface:               fakeSurface{},
		ExternalComputePasses: []compute.ExternalComputePass{capePass, barPass},
	})
	if err != nil {
		t.Fatalf("bundle.New: %v", err)
	}
	defer r.Destroy()

	b := engine.RenderBundle{
		Camera: engine.RenderCamera{X: 0, Y: 1.8, Z: 5.5, FOV: 1.0, Near: 0.1, Far: 100},
		WorldPositions: []float64{
			-0.6, 2.0, 0.0, 0.6, 2.0, 0.0, -0.6, 0.5, 0.0,
			0.6, 2.0, 0.0, 0.6, 0.5, 0.0, -0.6, 0.5, 0.0,
		},
		WorldNormals: []float64{
			0, 0, 1, 0, 0, 1, 0, 0, 1,
			0, 0, 1, 0, 0, 1, 0, 0, 1,
		},
		WorldUVs: []float64{
			0, 0, 1, 0, 0, 1,
			1, 0, 1, 1, 0, 1,
		},
		Objects: []engine.RenderObject{
			{
				ID:            "hero-cape",
				MaterialIndex: -1,
				VertexOffset:  0,
				VertexCount:   6,
				CastShadow:    true,
			},
		},
		InstancedMeshes: []engine.RenderInstancedMesh{im},
	}

	// 3) Render 3 frames stepping physics.World and climbing QualityLadder:
	//    frame 0: low (K=2), frame 1: high (K=10), frame 2: ultra (K=20).
	schedule := []struct {
		rungIndex int
		wantTier  string
		wantK     int
		timeSec   float64
	}{
		{rungIndex: 0, wantTier: "low", wantK: 2, timeSec: 0.016},
		{rungIndex: 2, wantTier: "high", wantK: 10, timeSec: 0.032},
		{rungIndex: 3, wantTier: "ultra", wantK: 20, timeSec: 0.048},
	}

	var (
		bufCountAfterFrame0 int
		sharedColliderBuf   gpu.Buffer
		prevSphereY         float32
		prevPlateY          float32
		totalColliderWrites int
	)

	for frameIdx, step := range schedule {
		rung := ladder[step.rungIndex]
		if rung.Name != step.wantTier {
			t.Fatalf("ladder[%d].Name = %q, want %q", step.rungIndex, rung.Name, step.wantTier)
		}

		// Advance deterministic physics world + kinematic crush plate before rendering.
		if frameIdx > 0 {
			crushPlate.Position.Y -= 0.12
		}
		for s := 0; s < 3; s++ {
			world.StepFixed()
		}

		gotCapeK, matchedCape := capePass.ApplyQualityTier(rung.Name)
		gotBarK, matchedBar := barPass.ApplyQualityTier(rung.Name)
		if !matchedCape || gotCapeK != step.wantK || !matchedBar || gotBarK != step.wantK {
			t.Fatalf("frame %d ApplyQualityTier(%q) = cape(%d,%v) bar(%d,%v), want (%d,true)",
				frameIdx, rung.Name, gotCapeK, matchedCape, gotBarK, matchedBar, step.wantK)
		}

		capeStats := capeTracer.beginFrame()
		barStats := barTracer.beginFrame()
		writeStart := len(d.queue.writes)

		if err := r.Frame(b, 640, 360, step.timeSec); err != nil {
			t.Fatalf("frame %d (tier=%s): Frame: %v", frameIdx, rung.Name, err)
		}

		// Assertion 1: Both passes executed in PhaseAfterCull BEFORE any shadow
		// cascade or main render pass opened on the command encoder.
		if capeStats.renderPassesSeen != 0 || barStats.renderPassesSeen != 0 {
			t.Fatalf("frame %d: deformable compute passes ran after render pass began (cape=%d bar=%d)",
				frameIdx, capeStats.renderPassesSeen, barStats.renderPassesSeen)
		}

		// Assertion 2: Exact substep x iteration scaling (2 -> 10 -> 20) with
		// zero GPU buffer reallocation after frame 0 initialization.
		wantIterCalls := substeps * step.wantK
		for _, tc := range []struct {
			name string
			st   *triadFrameStats
		}{
			{"hero-cape", capeStats},
			{"squishy-bar", barStats},
		} {
			if tc.st.inertialCalls != substeps {
				t.Errorf("frame %d %s inertialCalls = %d, want %d", frameIdx, tc.name, tc.st.inertialCalls, substeps)
			}
			if tc.st.gradientCalls != wantIterCalls {
				t.Errorf("frame %d %s gradientCalls = %d, want %d", frameIdx, tc.name, tc.st.gradientCalls, wantIterCalls)
			}
			if tc.st.optimizerCalls != wantIterCalls {
				t.Errorf("frame %d %s optimizerCalls = %d, want %d", frameIdx, tc.name, tc.st.optimizerCalls, wantIterCalls)
			}
			if tc.st.collisionDATCalls != wantIterCalls {
				t.Errorf("frame %d %s collisionDATCalls = %d, want %d", frameIdx, tc.name, tc.st.collisionDATCalls, wantIterCalls)
			}
			if tc.st.normalCalls != 1 {
				t.Errorf("frame %d %s normalCalls = %d, want 1", frameIdx, tc.name, tc.st.normalCalls)
			}
			if tc.st.lastStepIterations != uint32(step.wantK) {
				t.Errorf("frame %d %s IterationCount = %d, want %d", frameIdx, tc.name, tc.st.lastStepIterations, step.wantK)
			}
		}

		if frameIdx == 0 {
			bufCountAfterFrame0 = len(d.buffers)
		} else if len(d.buffers) != bufCountAfterFrame0 {
			t.Fatalf("frame %d allocated %d extra GPU buffers after tier switch %q (total=%d, baseline=%d); want 0 reallocations",
				frameIdx, len(d.buffers)-bufCountAfterFrame0, rung.Name, len(d.buffers), bufCountAfterFrame0)
		}

		// Assertion 3: physics.World.ExportGPUColliders uploaded valid 48 B
		// records ONCE per frame and shared them via ColliderBufferKey without
		// a second upload for squishy-bar.
		if colliderExportCalls != frameIdx+1 {
			t.Fatalf("frame %d colliderExportCalls = %d, want %d", frameIdx, colliderExportCalls, frameIdx+1)
		}
		if capeStats.colliderBuf == nil || barStats.colliderBuf == nil {
			t.Fatalf("frame %d missing collider buffer binding: cape=%v bar=%v", frameIdx, capeStats.colliderBuf, barStats.colliderBuf)
		}
		if capeStats.colliderBuf != barStats.colliderBuf {
			t.Fatalf("frame %d squishy-bar did not reuse shared ColliderBufferKey buffer (cape=%p bar=%p)",
				frameIdx, capeStats.colliderBuf, barStats.colliderBuf)
		}
		if capeStats.colliderCount != 4 || barStats.colliderCount != 4 {
			t.Fatalf("frame %d colliderCount = cape:%d bar:%d, want 4", frameIdx, capeStats.colliderCount, barStats.colliderCount)
		}
		if sharedColliderBuf == nil {
			sharedColliderBuf = capeStats.colliderBuf
		} else if capeStats.colliderBuf != sharedColliderBuf {
			t.Fatalf("frame %d reallocated shared collider buffer (%p -> %p)", frameIdx, sharedColliderBuf, capeStats.colliderBuf)
		}

		frameColliderWrites := 0
		var uploadedRaw []byte
		for _, w := range d.queue.writes[writeStart:] {
			if w.buffer == sharedColliderBuf {
				frameColliderWrites++
				uploadedRaw = w.data
			}
		}
		if frameColliderWrites != 1 {
			t.Fatalf("frame %d collider queue writes = %d, want exactly 1 (shared across both passes)", frameIdx, frameColliderWrites)
		}
		totalColliderWrites += frameColliderWrites

		recs := decodeGPUColliderRecords(t, uploadedRaw)
		if len(recs) != 4 {
			t.Fatalf("frame %d decoded %d GPUColliderRecords, want 4", frameIdx, len(recs))
		}
		// Deterministic sort order from physics.ExportGPUColliders:
		// 0: unnamed static plane (kind=0)
		// 1: "crush-plate" kinematic box (kind=3)
		// 2: "hero-avatar" character capsule (kind=2)
		// 3: "hero-sphere" dynamic sphere (kind=1)
		wantKinds := [4]physics.GPUColliderKind{
			physics.GPUColliderPlane,
			physics.GPUColliderBox,
			physics.GPUColliderCapsule,
			physics.GPUColliderSphere,
		}
		for i, wantKind := range wantKinds {
			if gotKind := physics.GPUColliderKind(recs[i].A[3]); gotKind != wantKind {
				t.Errorf("frame %d collider[%d] kind = %v, want %v (record=%+v)", frameIdx, i, gotKind, wantKind, recs[i])
			}
		}
		plateY := recs[1].A[1]
		sphereY := recs[3].A[1]
		if frameIdx > 0 {
			if !(plateY < prevPlateY) {
				t.Errorf("frame %d kinematic crush-plate did not descend (prev=%.4f cur=%.4f)", frameIdx, prevPlateY, plateY)
			}
			if !(sphereY < prevSphereY) {
				t.Errorf("frame %d dynamic hero-sphere did not fall under gravity (prev=%.4f cur=%.4f)", frameIdx, prevSphereY, sphereY)
			}
		}
		prevPlateY = plateY
		prevSphereY = sphereY

		// Verify compute bus carries shared colliders + all 4 RoleVertex streams.
		colRes, ok := r.published[compute.ColliderBufferKey]
		if !ok || colRes.Buffer != sharedColliderBuf || colRes.Role != compute.RoleStorage || colRes.Element.Stride != compute.GPUColliderStride || colRes.Count != 4 {
			t.Fatalf("frame %d unexpected ColliderBufferKey bus entry: ok=%v res=%+v", frameIdx, ok, colRes)
		}
		for _, wantRes := range []struct {
			key   string
			buf   gpu.Buffer
			count int
		}{
			{compute.DeformablePositionsKey(capeKey), capeBuffers.Positions, 6},
			{compute.DeformableNormalsKey(capeKey), capeBuffers.Normals, 6},
			{compute.DeformablePositionsKey(barKey), barBuffers.Positions, 36},
			{compute.DeformableNormalsKey(barKey), barBuffers.Normals, 36},
		} {
			got, ok := r.published[wantRes.key]
			if !ok || got.Role != compute.RoleVertex || got.Buffer != wantRes.buf || got.Count != wantRes.count || got.Element.Stride != compute.VertexVec3Stride {
				t.Fatalf("frame %d bus resource %q mismatch: ok=%v got=%+v", frameIdx, wantRes.key, ok, got)
			}
		}

		// Assertion 4: Both published RoleVertex streams are bound in ALL 3 CSM
		// shadow cascades (positions) AND the main lit pass (positions + normals)
		// on every frame, with zero fallback to static object/primitive vertex buffers.
		enc := d.encoders[len(d.encoders)-1]
		shadowPasses := 0
		var mainPass *fakeRenderPass
		for _, rp := range enc.passes {
			switch rp.desc.Label {
			case "bundle.shadow.cascade":
				shadowPasses++
				for _, wantLabel := range []string{"nedo.hero-cape.positions", "nedo.squishy-bar.positions"} {
					if !slices.Contains(rp.vbufLabels, wantLabel) {
						t.Errorf("frame %d shadow cascade %d missing %q; bound=%v", frameIdx, shadowPasses-1, wantLabel, rp.vbufLabels)
					}
				}
				for _, bound := range rp.vbufLabels {
					if strings.HasPrefix(bound, "bundle.object.positions:") || strings.HasPrefix(bound, "bundle.primitive.positions:") {
						t.Errorf("frame %d shadow cascade %d bound static position buffer %q instead of RoleVertex bus buffer", frameIdx, shadowPasses-1, bound)
					}
				}
			case "bundle.main":
				mainPass = rp
			}
		}
		if shadowPasses != cascadeCount {
			t.Fatalf("frame %d shadow cascade passes = %d, want %d", frameIdx, shadowPasses, cascadeCount)
		}
		if mainPass == nil {
			t.Fatalf("frame %d missing bundle.main render pass", frameIdx)
		}
		for _, wantLabel := range []string{
			"nedo.hero-cape.positions",
			"nedo.hero-cape.normals",
			"nedo.squishy-bar.positions",
			"nedo.squishy-bar.normals",
		} {
			if !slices.Contains(mainPass.vbufLabels, wantLabel) {
				t.Errorf("frame %d main pass missing %q; bound=%v", frameIdx, wantLabel, mainPass.vbufLabels)
			}
		}
		for _, bound := range mainPass.vbufLabels {
			if strings.HasPrefix(bound, "bundle.object.positions:") ||
				strings.HasPrefix(bound, "bundle.object.normals:") ||
				strings.HasPrefix(bound, "bundle.primitive.positions:") ||
				strings.HasPrefix(bound, "bundle.primitive.normals:") {
				t.Errorf("frame %d main pass bound static vertex buffer %q instead of RoleVertex bus buffer", frameIdx, bound)
			}
		}

		// Verify compute passes recorded onto the frame encoder include all
		// substeps + iterations + normals dispatches from both passes.
		minExpectedComputeDispatches := 2 * (substeps + 3*wantIterCalls + 1)
		if len(enc.computePasses) < minExpectedComputeDispatches {
			t.Errorf("frame %d encoder computePasses = %d, want >= %d (%s)",
				frameIdx, len(enc.computePasses), minExpectedComputeDispatches, fmt.Sprintf("tier=%s K=%d", rung.Name, step.wantK))
		}
	}

	if totalColliderWrites != len(schedule) {
		t.Fatalf("totalColliderWrites across %d frames = %d, want %d", len(schedule), totalColliderWrites, len(schedule))
	}
}
