package compute

import (
	"errors"
	"fmt"
	"reflect"
	"strings"
	"testing"
	"time"

	"m31labs.dev/gosx/render/gpu"
)

type mockBuffer struct {
	size      int
	usage     gpu.BufferUsage
	label     string
	destroyed bool
}

func (b *mockBuffer) Size() int                          { return b.size }
func (b *mockBuffer) Usage() gpu.BufferUsage             { return b.usage }
func (b *mockBuffer) Destroy()                           { b.destroyed = true }
func (b *mockBuffer) ReadAsync(size int) ([]byte, error) { return make([]byte, size), nil }

type mockQueue struct {
	writes []mockWrite
}

type mockWrite struct {
	buf    gpu.Buffer
	offset int
	data   []byte
}

func (q *mockQueue) WriteBuffer(b gpu.Buffer, offset int, data []byte) {
	q.writes = append(q.writes, mockWrite{buf: b, offset: offset, data: append([]byte(nil), data...)})
}
func (q *mockQueue) WriteTexture(gpu.Texture, []byte, int, int, int)                          {}
func (q *mockQueue) WriteTextureLevel(gpu.Texture, int, []byte, int, int, int)                {}
func (q *mockQueue) WriteTextureLevelLayer(gpu.Texture, int, int, []byte, int, int, int, int) {}
func (q *mockQueue) Submit(...gpu.CommandBuffer)                                              {}

type mockDevice struct {
	queue       *mockQueue
	buffers     []*mockBuffer
	failCreates int
}

func newMockDevice() *mockDevice { return &mockDevice{queue: &mockQueue{}} }

func (d *mockDevice) Queue() gpu.Queue                          { return d.queue }
func (d *mockDevice) PreferredSurfaceFormat() gpu.TextureFormat { return gpu.FormatBGRA8Unorm }
func (d *mockDevice) CreateBuffer(desc gpu.BufferDesc) (gpu.Buffer, error) {
	if d.failCreates > 0 {
		d.failCreates--
		return nil, fmt.Errorf("mock create buffer failure")
	}
	b := &mockBuffer{size: desc.Size, usage: desc.Usage, label: desc.Label}
	d.buffers = append(d.buffers, b)
	return b, nil
}
func (d *mockDevice) CreateTexture(gpu.TextureDesc) (gpu.Texture, error)          { return nil, nil }
func (d *mockDevice) CreateSampler(gpu.SamplerDesc) (gpu.Sampler, error)          { return nil, nil }
func (d *mockDevice) CreateShaderModule(gpu.ShaderDesc) (gpu.ShaderModule, error) { return nil, nil }
func (d *mockDevice) CreateRenderPipeline(gpu.RenderPipelineDesc) (gpu.RenderPipeline, error) {
	return nil, nil
}
func (d *mockDevice) CreateComputePipeline(gpu.ComputePipelineDesc) (gpu.ComputePipeline, error) {
	return nil, nil
}
func (d *mockDevice) CreateBindGroup(gpu.BindGroupDesc) (gpu.BindGroup, error) { return nil, nil }
func (d *mockDevice) CreateCommandEncoder() gpu.CommandEncoder                 { return nil }
func (d *mockDevice) AcquireSurfaceView(gpu.Surface) (gpu.TextureView, error)  { return nil, nil }
func (d *mockDevice) OnLost(func(string, string))                              {}
func (d *mockDevice) Destroy()                                                 {}

type traceRecorder struct {
	events        []string
	lastColliders gpu.Buffer
	colliderCount uint32
	writesBefore  int
	queue         *mockQueue
}

func (r *traceRecorder) RecordInertial(_ PassContext, buffers NeDOBindingSet, p DeformableStepParams) error {
	if len(r.events) == 0 && r.queue != nil {
		r.writesBefore = len(r.queue.writes)
	}
	r.lastColliders = buffers.Colliders
	r.colliderCount = p.ColliderCount
	r.events = append(r.events, fmt.Sprintf("inertial:s%d", p.Substep))
	return nil
}

func (r *traceRecorder) RecordGradients(_ PassContext, _ NeDOBindingSet, p DeformableStepParams) error {
	r.events = append(r.events, fmt.Sprintf("gradients:s%d:k%d", p.Substep, p.Iteration))
	return nil
}

func (r *traceRecorder) RecordStep(_ PassContext, _ NeDOBindingSet, numVerts uint32) error {
	r.events = append(r.events, fmt.Sprintf("nedo:v%d", numVerts))
	return nil
}

func (r *traceRecorder) RecordCollisionAndDAT(_ PassContext, buffers NeDOBindingSet, p DeformableStepParams) error {
	r.lastColliders = buffers.Colliders
	r.events = append(r.events, fmt.Sprintf("collision:s%d:k%d:c%d", p.Substep, p.Iteration, p.ColliderCount))
	return nil
}

func (r *traceRecorder) RecordNormals(_ PassContext, _ NeDOBindingSet, p DeformableStepParams) error {
	r.events = append(r.events, fmt.Sprintf("normals:v%d", p.NumVerts))
	return nil
}

func TestDeformablePassPhaseOrderDynamicKAndBusPublish(t *testing.T) {
	dev := newMockDevice()
	trace := &traceRecorder{queue: dev.queue}
	posBuf := &mockBuffer{size: 1024 * VertexVec3Stride, label: "cloth.pos"}
	normBuf := &mockBuffer{size: 1024 * VertexVec3Stride, label: "cloth.norm"}

	pass, err := NewDeformablePass(DeformablePassConfig{
		MeshKey:    "object:cloak",
		NumVerts:   1024,
		Buffers:    NeDOBindingSet{Positions: posBuf, Normals: normBuf},
		Optimizer:  trace,
		Kernels:    trace,
		Substeps:   2,
		Iterations: 2,
		TierIterations: map[string]int{
			"low":   1,
			"high":  4,
			"ultra": 6,
		},
		PublishColliders: true,
	})
	if err != nil {
		t.Fatalf("NewDeformablePass: %v", err)
	}
	defer pass.Destroy()

	// Compile-time interface check + exact phase verification.
	var iface ExternalComputePass = pass
	if iface.Phase() != PhaseAfterCull {
		t.Fatalf("Phase() = %v, want PhaseAfterCull (%v)", iface.Phase(), PhaseAfterCull)
	}
	if iface.ID() != "gosx.deformable.object:cloak" {
		t.Fatalf("ID() = %q, want gosx.deformable.object:cloak", iface.ID())
	}

	// Stage 2 colliders (2 * 48 bytes) before frame 1.
	colliderBytes := make([]byte, 2*GPUColliderStride)
	colliderBytes[0] = 0x42
	pass.SetColliders(colliderBytes, 2)

	published := map[string]GPUResource{}
	ctx := PassContext{
		Device:  dev,
		Frame:   1,
		Publish: func(res GPUResource) { published[res.Name] = res },
		Resolve: func(name string) (GPUResource, bool) {
			res, ok := published[name]
			return res, ok
		},
	}

	if err := pass.Record(ctx); err != nil {
		t.Fatalf("Record frame 1: %v", err)
	}

	// Verify collider buffer upload happened BEFORE the first compute kernel ran.
	if trace.writesBefore != 1 {
		t.Fatalf("queue writes before first kernel = %d, want 1", trace.writesBefore)
	}
	if trace.lastColliders == nil || trace.colliderCount != 2 {
		t.Fatalf("colliders not bound: buf=%v count=%d", trace.lastColliders, trace.colliderCount)
	}

	// Verify exact substep x iteration call order.
	wantFrame1 := []string{
		"inertial:s0",
		"gradients:s0:k0", "nedo:v1024", "collision:s0:k0:c2",
		"gradients:s0:k1", "nedo:v1024", "collision:s0:k1:c2",
		"inertial:s1",
		"gradients:s1:k0", "nedo:v1024", "collision:s1:k0:c2",
		"gradients:s1:k1", "nedo:v1024", "collision:s1:k1:c2",
		"normals:v1024",
	}
	if !reflect.DeepEqual(trace.events, wantFrame1) {
		t.Fatalf("frame 1 call order mismatch:\n got: %v\nwant: %v", trace.events, wantFrame1)
	}

	// Verify published RoleVertex positions + normals and shared collider buffer.
	posRes, ok := published["object:cloak.positions"]
	if !ok || posRes.Role != RoleVertex || posRes.Buffer != posBuf || posRes.Count != 1024 || posRes.Element.Stride != VertexVec3Stride {
		t.Fatalf("unexpected published positions resource: %+v", posRes)
	}
	normRes, ok := published["object:cloak.normals"]
	if !ok || normRes.Role != RoleVertex || normRes.Buffer != normBuf || normRes.Count != 1024 || normRes.Element.Stride != VertexVec3Stride {
		t.Fatalf("unexpected published normals resource: %+v", normRes)
	}
	colRes, ok := published[ColliderBufferKey]
	if !ok || colRes.Role != RoleStorage || colRes.Count != 2 || colRes.Element.Stride != GPUColliderStride {
		t.Fatalf("unexpected published colliders resource: %+v", colRes)
	}

	// Frame 2: dynamically lower K via SetIterations(1) and Substeps(1).
	trace.events = nil
	pass.SetIterations(1)
	pass.SetSubsteps(1)
	if pass.Iterations() != 1 || pass.Substeps() != 1 {
		t.Fatalf("Iterations=%d Substeps=%d, want 1, 1", pass.Iterations(), pass.Substeps())
	}
	if err := pass.Record(ctx); err != nil {
		t.Fatalf("Record frame 2: %v", err)
	}
	wantFrame2 := []string{
		"inertial:s0",
		"gradients:s0:k0", "nedo:v1024", "collision:s0:k0:c2",
		"normals:v1024",
	}
	if !reflect.DeepEqual(trace.events, wantFrame2) {
		t.Fatalf("frame 2 call order mismatch:\n got: %v\nwant: %v", trace.events, wantFrame2)
	}

	// QualityLadder tier lookup.
	if k, matched := pass.ApplyQualityTier("ultra"); !matched || k != 6 || pass.Iterations() != 6 {
		t.Fatalf("ApplyQualityTier(ultra) = (%d, %v), want (6, true)", k, matched)
	}
	if k, matched := pass.ApplyQualityTier("unknown"); matched || k != 6 {
		t.Fatalf("ApplyQualityTier(unknown) = (%d, %v), want (6, false)", k, matched)
	}

	// Disabling the pass skips all dispatches.
	trace.events = nil
	pass.SetEnabled(false)
	if err := pass.Record(ctx); err != nil {
		t.Fatalf("Record disabled: %v", err)
	}
	if len(trace.events) != 0 {
		t.Fatalf("disabled pass dispatched events: %v", trace.events)
	}
}

func TestDeformablePassSharedBusColliderResolution(t *testing.T) {
	dev := newMockDevice()
	sharedColBuf := &mockBuffer{size: 3 * GPUColliderStride, label: "shared.colliders"}
	trace := &traceRecorder{queue: dev.queue}
	posBuf := &mockBuffer{size: 64 * VertexVec3Stride, label: "flag.pos"}

	pass, err := NewDeformablePass(DeformablePassConfig{
		MeshKey:    "object:flag",
		NumVerts:   64,
		Buffers:    NeDOBindingSet{Positions: posBuf},
		Optimizer:  trace,
		Kernels:    trace,
		Iterations: 1,
	})
	if err != nil {
		t.Fatalf("NewDeformablePass: %v", err)
	}
	defer pass.Destroy()

	published := map[string]GPUResource{
		ColliderBufferKey: {
			Name:    ColliderBufferKey,
			Buffer:  sharedColBuf,
			Role:    RoleStorage,
			Element: ElementLayout{Stride: GPUColliderStride},
			Count:   3,
			Access:  Read,
		},
	}
	ctx := PassContext{
		Device:  dev,
		Frame:   1,
		Publish: func(res GPUResource) { published[res.Name] = res },
		Resolve: func(name string) (GPUResource, bool) {
			res, ok := published[name]
			return res, ok
		},
	}
	if err := pass.Record(ctx); err != nil {
		t.Fatalf("Record: %v", err)
	}
	if trace.lastColliders != sharedColBuf || trace.colliderCount != 3 {
		t.Fatalf("expected shared bus collider buffer (%v, count 3), got (%v, count %d)",
			sharedColBuf, trace.lastColliders, trace.colliderCount)
	}
}

type opticalTraceRecorder struct {
	traceRecorder
	lastStrainBuf gpu.Buffer
	strainCalls   int
}

func (r *opticalTraceRecorder) RecordStrainWrinkle(_ PassContext, buffers NeDOBindingSet, p DeformableStepParams) error {
	r.strainCalls++
	r.lastStrainBuf = buffers.StrainAO
	r.events = append(r.events, fmt.Sprintf("strain:v%d", p.NumVerts))
	return nil
}

func TestDeformablePassOpticalStreamsAndStrainWrinkle(t *testing.T) {
	dev := newMockDevice()
	trace := &opticalTraceRecorder{traceRecorder: traceRecorder{queue: dev.queue}}
	posBuf := &mockBuffer{size: 512 * VertexVec3Stride, label: "silk.pos"}
	normBuf := &mockBuffer{size: 512 * VertexVec3Stride, label: "silk.norm"}
	prevBuf := &mockBuffer{size: 512 * VertexVec3Stride, label: "silk.prev"}
	strainBuf := &mockBuffer{size: 512 * VertexVec4Stride, label: "silk.strain"}

	var _ DeformableOpticalKernels = trace

	pass, err := NewDeformablePass(DeformablePassConfig{
		MeshKey:  "object:silk",
		NumVerts: 512,
		Buffers: NeDOBindingSet{
			Positions:     posBuf,
			Normals:       normBuf,
			PrevPositions: prevBuf,
			StrainAO:      strainBuf,
		},
		Optimizer:  trace,
		Kernels:    trace,
		Substeps:   1,
		Iterations: 1,
	})
	if err != nil {
		t.Fatalf("NewDeformablePass: %v", err)
	}
	defer pass.Destroy()

	published := map[string]GPUResource{}
	ctx := PassContext{
		Device:  dev,
		Frame:   1,
		Publish: func(res GPUResource) { published[res.Name] = res },
		Resolve: func(name string) (GPUResource, bool) {
			res, ok := published[name]
			return res, ok
		},
	}
	if err := pass.Record(ctx); err != nil {
		t.Fatalf("Record: %v", err)
	}

	// Verify RecordStrainWrinkle executes strictly after RecordNormals.
	wantOrder := []string{
		"inertial:s0",
		"gradients:s0:k0", "nedo:v512", "collision:s0:k0:c0",
		"normals:v512",
		"strain:v512",
	}
	if !reflect.DeepEqual(trace.events, wantOrder) {
		t.Fatalf("optical call order mismatch:\n got: %v\nwant: %v", trace.events, wantOrder)
	}
	if trace.strainCalls != 1 || trace.lastStrainBuf != strainBuf {
		t.Fatalf("strainCalls=%d lastStrainBuf=%v, want 1 and %v", trace.strainCalls, trace.lastStrainBuf, strainBuf)
	}

	// Verify prevPositions and strain published as RoleVertex with exact layouts.
	prevRes, ok := published[DeformablePrevPositionsKey("object:silk")]
	if !ok {
		t.Fatalf("missing published %q", DeformablePrevPositionsKey("object:silk"))
	}
	if prevRes.Role != RoleVertex || prevRes.Buffer != prevBuf || prevRes.Count != 512 || !reflect.DeepEqual(prevRes.Element, VertexPrevPositionLayout()) {
		t.Fatalf("unexpected prevPositions bus resource: %+v", prevRes)
	}
	strainRes, ok := published[DeformableStrainKey("object:silk")]
	if !ok {
		t.Fatalf("missing published %q", DeformableStrainKey("object:silk"))
	}
	if strainRes.Role != RoleVertex || strainRes.Buffer != strainBuf || strainRes.Count != 512 || !reflect.DeepEqual(strainRes.Element, VertexStrainLayout()) {
		t.Fatalf("unexpected strain bus resource: %+v", strainRes)
	}

	// When StrainAO is nil, RecordStrainWrinkle is skipped and .strain is not published,
	// while .prevPositions still publishes cleanly.
	traceNoStrain := &opticalTraceRecorder{traceRecorder: traceRecorder{queue: dev.queue}}
	passNoStrain, err := NewDeformablePass(DeformablePassConfig{
		MeshKey:    "object:ribbon",
		NumVerts:   64,
		Buffers:    NeDOBindingSet{Positions: posBuf, PrevPositions: prevBuf},
		Kernels:    traceNoStrain,
		Substeps:   1,
		Iterations: 1,
	})
	if err != nil {
		t.Fatalf("NewDeformablePass(no strain): %v", err)
	}
	defer passNoStrain.Destroy()

	pubNoStrain := map[string]GPUResource{}
	if err := passNoStrain.Record(PassContext{
		Device:  dev,
		Frame:   2,
		Publish: func(res GPUResource) { pubNoStrain[res.Name] = res },
	}); err != nil {
		t.Fatalf("Record(no strain): %v", err)
	}
	if traceNoStrain.strainCalls != 0 {
		t.Fatalf("expected 0 strain calls when StrainAO is nil, got %d", traceNoStrain.strainCalls)
	}
	if _, ok := pubNoStrain[DeformableStrainKey("object:ribbon")]; ok {
		t.Fatalf("unexpected .strain resource published when StrainAO is nil")
	}
	if got, ok := pubNoStrain[DeformablePrevPositionsKey("object:ribbon")]; !ok || got.Role != RoleVertex || got.Buffer != prevBuf {
		t.Fatalf("expected .prevPositions resource to publish, got ok=%v res=%+v", ok, got)
	}
}

type diagHCurvatureRecorder struct {
	traceRecorder
	lastDiagBuf gpu.Buffer
	lastHistory string
	lastInit    string
	lastScale   string
	diagCalls   int
	diagErr     error
}

func (r *diagHCurvatureRecorder) RecordDiagH(_ PassContext, buffers NeDOBindingSet, p DeformableStepParams) error {
	r.diagCalls++
	r.lastDiagBuf = buffers.DiagH
	r.lastHistory = p.HistoryAtStepStart
	r.lastInit = p.Initialization
	r.lastScale = p.ScaleResponse
	r.events = append(r.events, fmt.Sprintf("diag_h:s%d:k%d", p.Substep, p.Iteration))
	return r.diagErr
}

func TestDeformablePassDiagHOrderAfterGradientsBeforeStep(t *testing.T) {
	dev := newMockDevice()
	trace := &diagHCurvatureRecorder{traceRecorder: traceRecorder{queue: dev.queue}}
	var _ DeformableCurvatureKernels = trace

	posBuf := &mockBuffer{size: 64 * VertexVec3Stride, label: "cape.pos"}
	diagBuf := &mockBuffer{size: 64 * 4, label: "cape.diag_h"}

	pass, err := NewDeformablePass(DeformablePassConfig{
		MeshKey:  "object:cape",
		NumVerts: 64,
		Buffers: NeDOBindingSet{
			Positions: posBuf,
			DiagH:     diagBuf,
		},
		Optimizer:          trace,
		Kernels:            trace,
		Substeps:           2,
		Iterations:         2,
		HistoryAtStepStart: "clear",
		Initialization:     "inertia-velocity-only",
		ScaleResponse:      "original",
	})
	if err != nil {
		t.Fatalf("NewDeformablePass: %v", err)
	}
	defer pass.Destroy()

	if err := pass.Record(PassContext{Device: dev, Frame: 1}); err != nil {
		t.Fatalf("Record: %v", err)
	}

	want := []string{
		"inertial:s0",
		"gradients:s0:k0", "diag_h:s0:k0", "nedo:v64", "collision:s0:k0:c0",
		"gradients:s0:k1", "diag_h:s0:k1", "nedo:v64", "collision:s0:k1:c0",
		"inertial:s1",
		"gradients:s1:k0", "diag_h:s1:k0", "nedo:v64", "collision:s1:k0:c0",
		"gradients:s1:k1", "diag_h:s1:k1", "nedo:v64", "collision:s1:k1:c0",
		"normals:v64",
	}
	if !reflect.DeepEqual(trace.events, want) {
		t.Fatalf("diag_h call order mismatch:\n got: %v\nwant: %v", trace.events, want)
	}
	if trace.diagCalls != 4 || trace.lastDiagBuf != diagBuf {
		t.Fatalf("diagCalls=%d lastDiagBuf=%v, want 4 and %v", trace.diagCalls, trace.lastDiagBuf, diagBuf)
	}
	if trace.lastHistory != "clear" || trace.lastInit != "inertia-velocity-only" || trace.lastScale != "original" {
		t.Fatalf("unexpected history/init/scale params: %q %q %q", trace.lastHistory, trace.lastInit, trace.lastScale)
	}
}

func TestDeformablePassDiagHSkippedWhenDiagHNil(t *testing.T) {
	dev := newMockDevice()
	trace := &diagHCurvatureRecorder{traceRecorder: traceRecorder{queue: dev.queue}}
	var _ DeformableCurvatureKernels = trace

	posBuf := &mockBuffer{size: 64 * VertexVec3Stride, label: "cape.pos"}

	pass, err := NewDeformablePass(DeformablePassConfig{
		MeshKey:  "object:cape",
		NumVerts: 64,
		Buffers: NeDOBindingSet{
			Positions: posBuf,
		},
		Optimizer:  trace,
		Kernels:    trace,
		Substeps:   1,
		Iterations: 2,
	})
	if err != nil {
		t.Fatalf("NewDeformablePass: %v", err)
	}
	defer pass.Destroy()

	if err := pass.Record(PassContext{Device: dev, Frame: 1}); err != nil {
		t.Fatalf("Record: %v", err)
	}
	if trace.diagCalls != 0 {
		t.Fatalf("expected 0 diag_h calls when DiagH is nil, got %d", trace.diagCalls)
	}
	want := []string{
		"inertial:s0",
		"gradients:s0:k0", "nedo:v64", "collision:s0:k0:c0",
		"gradients:s0:k1", "nedo:v64", "collision:s0:k1:c0",
		"normals:v64",
	}
	if !reflect.DeepEqual(trace.events, want) {
		t.Fatalf("call order without diag_h mismatch:\n got: %v\nwant: %v", trace.events, want)
	}
}

func TestDeformablePassDiagHErrorWrapping(t *testing.T) {
	dev := newMockDevice()
	sentinel := errors.New("diag h boom")
	trace := &diagHCurvatureRecorder{traceRecorder: traceRecorder{queue: dev.queue}, diagErr: sentinel}
	var _ DeformableCurvatureKernels = trace

	posBuf := &mockBuffer{size: 64 * VertexVec3Stride, label: "cape.pos"}
	diagBuf := &mockBuffer{size: 64 * 4, label: "cape.diag_h"}

	pass, err := NewDeformablePass(DeformablePassConfig{
		MeshKey:  "object:cape",
		NumVerts: 64,
		Buffers: NeDOBindingSet{
			Positions: posBuf,
			DiagH:     diagBuf,
		},
		Optimizer:  trace,
		Kernels:    trace,
		Substeps:   1,
		Iterations: 2,
	})
	if err != nil {
		t.Fatalf("NewDeformablePass: %v", err)
	}
	defer pass.Destroy()

	err = pass.Record(PassContext{Device: dev, Frame: 1})
	if err == nil {
		t.Fatal("Record with failing RecordDiagH must error")
	}
	if !errors.Is(err, sentinel) {
		t.Fatalf("Record error %v does not wrap sentinel %v", err, sentinel)
	}
	wantMsg := `compute.DeformablePass "gosx.deformable.object:cape": substep 0 iter 0 diag_h: diag h boom`
	if !strings.Contains(err.Error(), wantMsg) {
		t.Fatalf("Record error = %q, want containing %q", err.Error(), wantMsg)
	}
	if trace.diagCalls != 1 {
		t.Fatalf("diagCalls=%d, want 1", trace.diagCalls)
	}
	wantEvents := []string{"inertial:s0", "gradients:s0:k0", "diag_h:s0:k0"}
	if !reflect.DeepEqual(trace.events, wantEvents) {
		t.Fatalf("events after diag_h failure = %v, want %v", trace.events, wantEvents)
	}
}

func newTracePass(t *testing.T, dev *mockDevice) (*DeformablePass, *traceRecorder) {
	t.Helper()
	trace := &traceRecorder{queue: dev.queue}
	posBuf := &mockBuffer{size: 1024 * VertexVec3Stride, label: "cloth.pos"}
	normBuf := &mockBuffer{size: 1024 * VertexVec3Stride, label: "cloth.norm"}
	pass, err := NewDeformablePass(DeformablePassConfig{
		MeshKey: "object:cloak", NumVerts: 1024,
		Buffers:   NeDOBindingSet{Positions: posBuf, Normals: normBuf},
		Optimizer: trace, Kernels: trace,
		PublishColliders: true,
	})
	if err != nil {
		t.Fatalf("NewDeformablePass: %v", err)
	}
	t.Cleanup(pass.Destroy)
	return pass, trace
}

func TestDeformableColliderSourceMayCallEnabled(t *testing.T) {
	dev := newMockDevice()
	trace := &traceRecorder{queue: dev.queue}
	posBuf := &mockBuffer{size: 1024 * VertexVec3Stride, label: "cloth.pos"}
	normBuf := &mockBuffer{size: 1024 * VertexVec3Stride, label: "cloth.norm"}
	var pass *DeformablePass
	var err error
	pass, err = NewDeformablePass(DeformablePassConfig{
		MeshKey: "object:cloak", NumVerts: 1024,
		Buffers:   NeDOBindingSet{Positions: posBuf, Normals: normBuf},
		Optimizer: trace, Kernels: trace,
		ColliderSource: func() ([]byte, uint32) {
			if !pass.Enabled() {
				return nil, 0
			}
			return make([]byte, GPUColliderStride), 1
		},
	})
	if err != nil {
		t.Fatalf("NewDeformablePass: %v", err)
	}
	defer pass.Destroy()

	done := make(chan error, 1)
	go func() { done <- pass.Record(PassContext{Device: dev, Frame: 1}) }()
	select {
	case err := <-done:
		if err != nil {
			t.Fatalf("Record: %v", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("Record deadlocked: ColliderSource calling Enabled() never returned")
	}
	if trace.colliderCount != 1 {
		t.Fatalf("collider count = %d, want 1", trace.colliderCount)
	}
}

func TestDeformableDisabledRecordKeepsStagedColliders(t *testing.T) {
	dev := newMockDevice()
	pass, _ := newTracePass(t, dev)
	colliderBytes := make([]byte, GPUColliderStride)
	colliderBytes[0] = 0x7e

	pass.SetEnabled(false)
	pass.SetColliders(colliderBytes, 1)
	if err := pass.Record(PassContext{Device: dev, Frame: 1}); err != nil {
		t.Fatalf("disabled Record: %v", err)
	}
	if len(dev.queue.writes) != 0 {
		t.Fatalf("disabled Record uploaded %d writes, want 0", len(dev.queue.writes))
	}

	pass.SetEnabled(true)
	if err := pass.Record(PassContext{Device: dev, Frame: 2}); err != nil {
		t.Fatalf("enabled Record: %v", err)
	}
	if len(dev.queue.writes) != 1 || !reflect.DeepEqual(dev.queue.writes[0].data, colliderBytes) {
		t.Fatalf("staged colliders upload = %+v, want exact staged bytes", dev.queue.writes)
	}
}

func TestDeformableStagedCollidersRetryAfterAllocFailure(t *testing.T) {
	dev := newMockDevice()
	pass, _ := newTracePass(t, dev)
	colliderBytes := make([]byte, GPUColliderStride)
	pass.SetColliders(colliderBytes, 1)

	dev.failCreates = 1
	if err := pass.Record(PassContext{Device: dev, Frame: 1}); err == nil {
		t.Fatal("Record with failing allocation must error")
	}
	if err := pass.Record(PassContext{Device: dev, Frame: 2}); err != nil {
		t.Fatalf("retry Record: %v", err)
	}
	if len(dev.queue.writes) != 1 || !reflect.DeepEqual(dev.queue.writes[0].data, colliderBytes) {
		t.Fatalf("retry upload = %+v, want exact staged bytes", dev.queue.writes)
	}
}

func TestDeformablePublishesCollidersEveryFrame(t *testing.T) {
	dev := newMockDevice()
	pass, _ := newTracePass(t, dev)
	pass.SetColliders(make([]byte, GPUColliderStride), 1)

	published := map[string]GPUResource{}
	ctx := PassContext{
		Device: dev, Frame: 1,
		Publish: func(res GPUResource) { published[res.Name] = res },
		Resolve: func(name string) (GPUResource, bool) { res, ok := published[name]; return res, ok },
	}
	if err := pass.Record(ctx); err != nil {
		t.Fatalf("frame 1: %v", err)
	}
	first, ok := published[ColliderBufferKey]
	if !ok || first.Buffer == nil || first.Count != 1 {
		t.Fatalf("frame 1 published = %+v ok=%v", first, ok)
	}
	// The renderer clears published resources each frame.
	clear(published)
	ctx.Frame = 2
	if err := pass.Record(ctx); err != nil {
		t.Fatalf("frame 2: %v", err)
	}
	second, ok := published[ColliderBufferKey]
	if !ok || second.Buffer != first.Buffer || second.Count != 1 {
		t.Fatalf("frame 2 published = %+v ok=%v, want same buffer/count as frame 1", second, ok)
	}
	if len(dev.queue.writes) != 1 {
		t.Fatalf("uploads = %d, want exactly 1 across both frames", len(dev.queue.writes))
	}
}
