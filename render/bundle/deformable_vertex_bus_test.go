package bundle

import (
	"slices"
	"strings"
	"testing"

	"m31labs.dev/gosx/engine"
	"m31labs.dev/gosx/render/compute"
	"m31labs.dev/gosx/render/gpu"
)

type testVertexBusPass struct {
	meshKey     string
	posLabel    string
	normLabel   string
	posRole     compute.ResourceRole
	normRole    compute.ResourceRole
	publishNorm bool
	recorded    int
}

func (p *testVertexBusPass) ID() string               { return "test.deformable.vertex" }
func (p *testVertexBusPass) Phase() compute.PassPhase { return compute.PhaseAfterCull }
func (p *testVertexBusPass) Record(ctx compute.PassContext) error {
	p.recorded++
	posBuf, err := ctx.Device.CreateBuffer(gpu.BufferDesc{
		Size:  3 * compute.VertexVec3Stride,
		Usage: gpu.BufferUsageStorage | gpu.BufferUsageVertex | gpu.BufferUsageCopyDst,
		Label: p.posLabel,
	})
	if err != nil {
		return err
	}
	var normBuf gpu.Buffer
	if p.publishNorm {
		normBuf, err = ctx.Device.CreateBuffer(gpu.BufferDesc{
			Size:  3 * compute.VertexVec3Stride,
			Usage: gpu.BufferUsageStorage | gpu.BufferUsageVertex | gpu.BufferUsageCopyDst,
			Label: p.normLabel,
		})
		if err != nil {
			return err
		}
	}
	cp := ctx.Encoder.BeginComputePass()
	cp.DispatchWorkgroups(1, 1, 1)
	cp.End()

	ctx.Publish(compute.GPUResource{
		Name:    compute.DeformablePositionsKey(p.meshKey),
		Buffer:  posBuf,
		Role:    p.posRole,
		Element: compute.VertexPositionLayout(),
		Count:   3,
		Access:  compute.Read,
	})
	if p.publishNorm {
		ctx.Publish(compute.GPUResource{
			Name:    compute.DeformableNormalsKey(p.meshKey),
			Buffer:  normBuf,
			Role:    p.normRole,
			Element: compute.VertexNormalLayout(),
			Count:   3,
			Access:  compute.Read,
		})
	}
	return nil
}

func TestDeformableVertexBusDrivesObjectShadowAndMainPass(t *testing.T) {
	pass := &testVertexBusPass{
		meshKey:     ObjectMeshBusKey("cape"),
		posLabel:    "nedo.cape.positions",
		normLabel:   "nedo.cape.normals",
		posRole:     compute.RoleVertex,
		normRole:    compute.RoleVertex,
		publishNorm: true,
	}

	d := newFakeDevice()
	r, err := New(Config{
		Device:                d,
		Surface:               fakeSurface{},
		ExternalComputePasses: []compute.ExternalComputePass{pass},
	})
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	defer r.Destroy()

	b := engine.RenderBundle{
		Camera: engine.RenderCamera{Z: 5, FOV: 1, Near: 0.1, Far: 100},
		WorldPositions: []float64{
			0, 0, 0,
			1, 0, 0,
			0, 1, 0,
		},
		WorldNormals: []float64{
			0, 0, 1,
			0, 0, 1,
			0, 0, 1,
		},
		WorldUVs: []float64{
			0, 0,
			1, 0,
			0, 1,
		},
		Objects: []engine.RenderObject{
			{
				ID:            "cape",
				MaterialIndex: -1,
				VertexOffset:  0,
				VertexCount:   3,
				CastShadow:    true,
			},
		},
	}

	if err := r.Frame(b, 400, 300, 0.016); err != nil {
		t.Fatalf("Frame: %v", err)
	}
	if pass.recorded != 1 {
		t.Fatalf("external pass ran %d times, want 1", pass.recorded)
	}

	enc := d.encoders[len(d.encoders)-1]
	shadowPasses := 0
	var mainPass *fakeRenderPass
	for _, rp := range enc.passes {
		switch rp.desc.Label {
		case "bundle.shadow.cascade":
			shadowPasses++
			if !slices.Contains(rp.vbufLabels, "nedo.cape.positions") {
				t.Errorf("shadow cascade %d did not bind published deformable positions; got %v", shadowPasses-1, rp.vbufLabels)
			}
			for _, label := range rp.vbufLabels {
				if strings.HasPrefix(label, "bundle.object.positions:") {
					t.Errorf("shadow cascade %d bound static object position buffer %q instead of deformable bus buffer", shadowPasses-1, label)
				}
			}
		case "bundle.main":
			mainPass = rp
		}
	}
	if shadowPasses != cascadeCount {
		t.Fatalf("shadow cascade passes = %d, want %d", shadowPasses, cascadeCount)
	}
	if mainPass == nil {
		t.Fatal("missing bundle.main render pass")
	}
	if !slices.Contains(mainPass.vbufLabels, "nedo.cape.positions") {
		t.Errorf("main pass did not bind published deformable positions; got %v", mainPass.vbufLabels)
	}
	if !slices.Contains(mainPass.vbufLabels, "nedo.cape.normals") {
		t.Errorf("main pass did not bind published deformable normals; got %v", mainPass.vbufLabels)
	}
	for _, label := range mainPass.vbufLabels {
		if strings.HasPrefix(label, "bundle.object.positions:") || strings.HasPrefix(label, "bundle.object.normals:") {
			t.Errorf("main pass bound static object vertex buffer %q instead of deformable bus buffer", label)
		}
	}
}

func TestDeformableVertexBusDrivesInstancedShadowAndMainPass(t *testing.T) {
	im := engine.RenderInstancedMesh{
		ID:            "banner",
		Kind:          "cube",
		VertexCount:   36,
		InstanceCount: 1,
		CastShadow:    true,
		Transforms:    identityTransform(),
	}
	key := InstancedMeshKey(0, im)
	pass := &testVertexBusPass{
		meshKey:     key,
		posLabel:    "nedo.banner.positions",
		normLabel:   "nedo.banner.normals",
		posRole:     compute.RoleVertex,
		normRole:    compute.RoleVertex,
		publishNorm: true,
	}

	d := newFakeDevice()
	r, err := New(Config{
		Device:                d,
		Surface:               fakeSurface{},
		ExternalComputePasses: []compute.ExternalComputePass{pass},
	})
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	defer r.Destroy()

	b := engine.RenderBundle{
		Camera:          engine.RenderCamera{Z: 5, FOV: 1, Near: 0.1, Far: 100},
		InstancedMeshes: []engine.RenderInstancedMesh{im},
	}
	if err := r.Frame(b, 400, 300, 0.016); err != nil {
		t.Fatalf("Frame: %v", err)
	}

	enc := d.encoders[len(d.encoders)-1]
	shadowPasses := 0
	var mainPass *fakeRenderPass
	for _, rp := range enc.passes {
		switch rp.desc.Label {
		case "bundle.shadow.cascade":
			shadowPasses++
			if !slices.Contains(rp.vbufLabels, "nedo.banner.positions") {
				t.Errorf("shadow cascade %d did not bind published instanced deformable positions; got %v", shadowPasses-1, rp.vbufLabels)
			}
			for _, label := range rp.vbufLabels {
				if strings.HasPrefix(label, "bundle.primitive.positions:") {
					t.Errorf("shadow cascade %d bound static primitive positions %q", shadowPasses-1, label)
				}
			}
		case "bundle.main":
			mainPass = rp
		}
	}
	if shadowPasses != cascadeCount {
		t.Fatalf("shadow cascade passes = %d, want %d", shadowPasses, cascadeCount)
	}
	if mainPass == nil {
		t.Fatal("missing bundle.main render pass")
	}
	if !slices.Contains(mainPass.vbufLabels, "nedo.banner.positions") {
		t.Errorf("main pass did not bind published instanced deformable positions; got %v", mainPass.vbufLabels)
	}
	if !slices.Contains(mainPass.vbufLabels, "nedo.banner.normals") {
		t.Errorf("main pass did not bind published instanced deformable normals; got %v", mainPass.vbufLabels)
	}
	for _, label := range mainPass.vbufLabels {
		if strings.HasPrefix(label, "bundle.primitive.positions:") || strings.HasPrefix(label, "bundle.primitive.normals:") {
			t.Errorf("main pass bound static primitive vertex buffer %q", label)
		}
	}
}

func TestDeformableVertexBusPartialAndRoleFiltering(t *testing.T) {
	// Publish positions as RoleVertex without normals, and another object with
	// RoleStorage (wrong role) so it must fall back to static buffers.
	passPosOnly := &testVertexBusPass{
		meshKey:     ObjectMeshBusKey("flag"),
		posLabel:    "nedo.flag.positions",
		posRole:     compute.RoleVertex,
		publishNorm: false,
	}
	passWrongRole := &testVertexBusPass{
		meshKey:     ObjectMeshBusKey("rock"),
		posLabel:    "nedo.rock.storage",
		normLabel:   "nedo.rock.norm.storage",
		posRole:     compute.RoleStorage,
		normRole:    compute.RoleStorage,
		publishNorm: true,
	}

	d := newFakeDevice()
	r, err := New(Config{
		Device:                d,
		Surface:               fakeSurface{},
		ExternalComputePasses: []compute.ExternalComputePass{passPosOnly, passWrongRole},
	})
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	defer r.Destroy()

	b := engine.RenderBundle{
		Camera: engine.RenderCamera{Z: 5, FOV: 1, Near: 0.1, Far: 100},
		WorldPositions: []float64{
			0, 0, 0, 1, 0, 0, 0, 1, 0,
			2, 0, 0, 3, 0, 0, 2, 1, 0,
		},
		WorldNormals: []float64{
			0, 0, 1, 0, 0, 1, 0, 0, 1,
			0, 0, 1, 0, 0, 1, 0, 0, 1,
		},
		Objects: []engine.RenderObject{
			{ID: "flag", MaterialIndex: -1, VertexOffset: 0, VertexCount: 3, CastShadow: true},
			{ID: "rock", MaterialIndex: -1, VertexOffset: 3, VertexCount: 3, CastShadow: true},
		},
	}
	if err := r.Frame(b, 400, 300, 0.016); err != nil {
		t.Fatalf("Frame: %v", err)
	}

	enc := d.encoders[len(d.encoders)-1]
	var mainPass *fakeRenderPass
	for _, rp := range enc.passes {
		if rp.desc.Label == "bundle.main" {
			mainPass = rp
		}
	}
	if mainPass == nil {
		t.Fatal("missing bundle.main pass")
	}
	if !slices.Contains(mainPass.vbufLabels, "nedo.flag.positions") {
		t.Errorf("expected flag to bind deformable positions, got %v", mainPass.vbufLabels)
	}
	if !slices.ContainsFunc(mainPass.vbufLabels, func(l string) bool { return strings.HasPrefix(l, "bundle.object.normals:0:flag:") }) {
		t.Errorf("expected flag to fall back to static normals when only positions published, got %v", mainPass.vbufLabels)
	}
	if slices.Contains(mainPass.vbufLabels, "nedo.rock.storage") || slices.Contains(mainPass.vbufLabels, "nedo.rock.norm.storage") {
		t.Errorf("non-RoleVertex buffers must not be bound as vertex streams; got %v", mainPass.vbufLabels)
	}
	if !slices.ContainsFunc(mainPass.vbufLabels, func(l string) bool { return strings.HasPrefix(l, "bundle.object.positions:1:rock:") }) {
		t.Errorf("expected rock to fall back to static positions, got %v", mainPass.vbufLabels)
	}
}

type testOpticalBusPass struct {
	id          string
	meshKey     string
	prevBuf     gpu.Buffer
	strainBuf   gpu.Buffer
	prevRole    compute.ResourceRole
	strainRole  compute.ResourceRole
	vertexCount int
}

func (p *testOpticalBusPass) ID() string               { return p.id }
func (p *testOpticalBusPass) Phase() compute.PassPhase { return compute.PhaseAfterCull }
func (p *testOpticalBusPass) Record(ctx compute.PassContext) error {
	if p.prevBuf != nil {
		ctx.Publish(compute.GPUResource{
			Name:    compute.DeformablePrevPositionsKey(p.meshKey),
			Buffer:  p.prevBuf,
			Role:    p.prevRole,
			Element: compute.VertexPrevPositionLayout(),
			Count:   p.vertexCount,
			Access:  compute.Read,
		})
	}
	if p.strainBuf != nil {
		ctx.Publish(compute.GPUResource{
			Name:    compute.DeformableStrainKey(p.meshKey),
			Buffer:  p.strainBuf,
			Role:    p.strainRole,
			Element: compute.VertexStrainLayout(),
			Count:   p.vertexCount,
			Access:  compute.Read,
		})
	}
	return nil
}

type opticalTestKernels struct {
	strainCalled int
}

func (k *opticalTestKernels) RecordInertial(compute.PassContext, compute.NeDOBindingSet, compute.DeformableStepParams) error {
	return nil
}
func (k *opticalTestKernels) RecordGradients(compute.PassContext, compute.NeDOBindingSet, compute.DeformableStepParams) error {
	return nil
}
func (k *opticalTestKernels) RecordCollisionAndDAT(compute.PassContext, compute.NeDOBindingSet, compute.DeformableStepParams) error {
	return nil
}
func (k *opticalTestKernels) RecordNormals(compute.PassContext, compute.NeDOBindingSet, compute.DeformableStepParams) error {
	return nil
}
func (k *opticalTestKernels) RecordStrainWrinkle(_ compute.PassContext, _ compute.NeDOBindingSet, _ compute.DeformableStepParams) error {
	k.strainCalled++
	return nil
}

func TestDeformableOpticalBuffersResolutionAndRoleFiltering(t *testing.T) {
	d := newFakeDevice()
	mkBuf := func(label string, size int) gpu.Buffer {
		b, err := d.CreateBuffer(gpu.BufferDesc{
			Size:  size,
			Usage: gpu.BufferUsageStorage | gpu.BufferUsageVertex | gpu.BufferUsageCopyDst,
			Label: label,
		})
		if err != nil {
			t.Fatalf("CreateBuffer(%s): %v", label, err)
		}
		return b
	}

	im := engine.RenderInstancedMesh{
		ID:            "banner",
		Kind:          "cube",
		VertexCount:   36,
		InstanceCount: 1,
		CastShadow:    true,
		Transforms:    identityTransform(),
	}
	instKey := InstancedMeshKey(0, im)

	// 1. Real compute.DeformablePass for object "cape" publishing positions, normals, prevPositions, strain.
	capeKernels := &opticalTestKernels{}
	capePos := mkBuf("nedo.cape.positions", 3*compute.VertexVec3Stride)
	capeNorm := mkBuf("nedo.cape.normals", 3*compute.VertexVec3Stride)
	capePrev := mkBuf("nedo.cape.prevPositions", 3*compute.VertexVec3Stride)
	capeStrain := mkBuf("nedo.cape.strain", 3*compute.VertexVec4Stride)
	capePass, err := compute.NewDeformablePass(compute.DeformablePassConfig{
		MeshKey:  ObjectMeshBusKey("cape"),
		NumVerts: 3,
		Buffers: compute.NeDOBindingSet{
			Positions:     capePos,
			Normals:       capeNorm,
			PrevPositions: capePrev,
			StrainAO:      capeStrain,
		},
		Kernels:    capeKernels,
		Substeps:   1,
		Iterations: 1,
	})
	if err != nil {
		t.Fatalf("NewDeformablePass(cape): %v", err)
	}
	defer capePass.Destroy()

	// 2. Instanced mesh optical buffers published under InstancedMeshKey.
	bannerPrev := mkBuf("nedo.banner.prevPositions", 36*compute.VertexVec3Stride)
	bannerStrain := mkBuf("nedo.banner.strain", 36*compute.VertexVec4Stride)
	bannerOptical := &testOpticalBusPass{
		id:          "test.optical.banner",
		meshKey:     instKey,
		prevBuf:     bannerPrev,
		strainBuf:   bannerStrain,
		prevRole:    compute.RoleVertex,
		strainRole:  compute.RoleVertex,
		vertexCount: 36,
	}

	// 3. Partial optical publication (prevPositions only) + wrong-role (RoleStorage) filtering.
	flagPrev := mkBuf("nedo.flag.prevPositions", 3*compute.VertexVec3Stride)
	flagOptical := &testOpticalBusPass{
		id:          "test.optical.flag",
		meshKey:     ObjectMeshBusKey("flag"),
		prevBuf:     flagPrev,
		prevRole:    compute.RoleVertex,
		vertexCount: 3,
	}
	rockWrongRole := &testOpticalBusPass{
		id:          "test.optical.rock.storage",
		meshKey:     ObjectMeshBusKey("rock"),
		prevBuf:     mkBuf("nedo.rock.prev.storage", 3*compute.VertexVec3Stride),
		strainBuf:   mkBuf("nedo.rock.strain.storage", 3*compute.VertexVec4Stride),
		prevRole:    compute.RoleStorage,
		strainRole:  compute.RoleStorage,
		vertexCount: 3,
	}
	// Cache-key override for cape strain only: objectOpticalDrawSource must keep objectID prevPos and override strain.
	capeCacheKey := objectMeshKey(0, engine.RenderObject{ID: "cape", MaterialIndex: -1, VertexOffset: 0, VertexCount: 3})
	capeStrainOverride := mkBuf("nedo.cape.strain.override", 3*compute.VertexVec4Stride)
	capeCacheOverride := &testOpticalBusPass{
		id:          "test.optical.cape.override",
		meshKey:     capeCacheKey,
		strainBuf:   capeStrainOverride,
		strainRole:  compute.RoleVertex,
		vertexCount: 3,
	}

	r, err := New(Config{
		Device:  d,
		Surface: fakeSurface{},
		ExternalComputePasses: []compute.ExternalComputePass{
			capePass,
			bannerOptical,
			flagOptical,
			rockWrongRole,
			capeCacheOverride,
		},
	})
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	defer r.Destroy()

	b := engine.RenderBundle{
		Camera: engine.RenderCamera{Z: 5, FOV: 1, Near: 0.1, Far: 100},
		WorldPositions: []float64{
			0, 0, 0, 1, 0, 0, 0, 1, 0,
		},
		WorldNormals: []float64{
			0, 0, 1, 0, 0, 1, 0, 0, 1,
		},
		Objects: []engine.RenderObject{
			{ID: "cape", MaterialIndex: -1, VertexOffset: 0, VertexCount: 3, CastShadow: true},
		},
		InstancedMeshes: []engine.RenderInstancedMesh{im},
	}
	if err := r.Frame(b, 400, 300, 0.016); err != nil {
		t.Fatalf("Frame: %v", err)
	}
	if capeKernels.strainCalled != 1 {
		t.Fatalf("cape RecordStrainWrinkle called %d times, want 1", capeKernels.strainCalled)
	}

	// Direct DeformableOpticalBuffers lookup on object bus key.
	gotPrev, gotStrain := r.DeformableOpticalBuffers(ObjectMeshBusKey("cape"))
	if gotPrev != capePrev || gotStrain != capeStrain {
		t.Fatalf("DeformableOpticalBuffers(cape) = (%v, %v), want (%v, %v)", gotPrev, gotStrain, capePrev, capeStrain)
	}
	// Verify published layouts match canonical RoleVertex contracts.
	if res := r.published[compute.DeformablePrevPositionsKey(ObjectMeshBusKey("cape"))]; res.Role != compute.RoleVertex || res.Element.Stride != compute.VertexVec3Stride || len(res.Element.Fields) != 1 || res.Element.Fields[0].Location != 10 {
		t.Fatalf("unexpected cape prevPositions bus descriptor: %+v", res)
	}
	if res := r.published[compute.DeformableStrainKey(ObjectMeshBusKey("cape"))]; res.Role != compute.RoleVertex || res.Element.Stride != compute.VertexVec4Stride || len(res.Element.Fields) != 1 || res.Element.Fields[0].Location != 9 {
		t.Fatalf("unexpected cape strain bus descriptor: %+v", res)
	}

	// objectOpticalDrawSource merges ObjectMeshBusKey(objectID) with cacheKey override.
	objPrev, objStrain := r.objectOpticalDrawSource(capeCacheKey, "cape")
	if objPrev != capePrev || objStrain != capeStrainOverride {
		t.Fatalf("objectOpticalDrawSource(cape) = (%v, %v), want (%v, %v)", objPrev, objStrain, capePrev, capeStrainOverride)
	}

	// instancedOpticalDrawSource resolves InstancedMeshKey streams.
	if len(r.meshStates) != 1 {
		t.Fatalf("expected 1 meshState, got %d", len(r.meshStates))
	}
	instPrev, instStrain := r.instancedOpticalDrawSource(&r.meshStates[0], im.ID)
	if instPrev != bannerPrev || instStrain != bannerStrain {
		t.Fatalf("instancedOpticalDrawSource(banner) = (%v, %v), want (%v, %v)", instPrev, instStrain, bannerPrev, bannerStrain)
	}

	// Partial optical stream (flag: prevPositions only, strain nil).
	fPrev, fStrain := r.DeformableOpticalBuffers(ObjectMeshBusKey("flag"))
	if fPrev != flagPrev || fStrain != nil {
		t.Fatalf("DeformableOpticalBuffers(flag) = (%v, %v), want (%v, nil)", fPrev, fStrain, flagPrev)
	}

	// Non-RoleVertex (RoleStorage) buffers must be ignored.
	rPrev, rStrain := r.DeformableOpticalBuffers(ObjectMeshBusKey("rock"))
	if rPrev != nil || rStrain != nil {
		t.Fatalf("RoleStorage optical resources must be filtered out; got (%v, %v)", rPrev, rStrain)
	}

	// Missing or empty keys return nil, nil.
	if mPrev, mStrain := r.DeformableOpticalBuffers(""); mPrev != nil || mStrain != nil {
		t.Fatalf("empty meshKey returned (%v, %v), want (nil, nil)", mPrev, mStrain)
	}
	if mPrev, mStrain := r.DeformableOpticalBuffers("object:missing"); mPrev != nil || mStrain != nil {
		t.Fatalf("missing meshKey returned (%v, %v), want (nil, nil)", mPrev, mStrain)
	}
}
