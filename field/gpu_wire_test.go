package field

import (
	"encoding/binary"
	"math"
	"testing"

	"m31labs.dev/gosx/render/compute"
	"m31labs.dev/gosx/render/compute/bus"
	"m31labs.dev/gosx/render/gpu"
)

func TestPackAndUnpackTexture3DVoxelGrids(t *testing.T) {
	bounds := AABB{Min: [3]float32{-4, 0, -4}, Max: [3]float32{4, 8, 4}}
	vel := FromFunc([3]int{4, 4, 4}, 3, bounds, func(x, y, z float32) []float32 {
		return []float32{x * 0.25, y * 0.125, -z * 0.5}
	})

	data, desc, err := PackTexture3DData(vel, Texture3DPackOptions{
		Label:       "wind_advection",
		Kind:        VoxelGridAdvection,
		Format:      Tex3DRGBA16Float,
		AlignRow256: true,
		PingPong:    true,
	})
	if err != nil {
		t.Fatalf("PackTexture3DData: %v", err)
	}
	if desc.BytesPerRow != 256 {
		t.Fatalf("BytesPerRow = %d, want 256 (WebGPU alignment)", desc.BytesPerRow)
	}
	if desc.TotalUploadBytes != 256*4*4 {
		t.Fatalf("TotalUploadBytes = %d, want %d", desc.TotalUploadBytes, 256*4*4)
	}
	if len(data) != desc.TotalUploadBytes {
		t.Fatalf("len(data) = %d, want %d", len(data), desc.TotalUploadBytes)
	}

	decoded, err := UnpackTexture3DData(data, desc)
	if err != nil {
		t.Fatalf("UnpackTexture3DData: %v", err)
	}
	for i := range vel.Data {
		diff := math.Abs(float64(vel.Data[i] - decoded.Data[i]))
		if diff > 1e-2 {
			t.Fatalf("voxel float16 round-trip mismatch at %d: got %g, want %g", i, decoded.Data[i], vel.Data[i])
		}
	}

	// Verify UniformBytes worldToUVW encoding.
	u := desc.UniformBytes()
	if len(u) != 64 {
		t.Fatalf("UniformBytes len = %d, want 64", len(u))
	}
	invX := math.Float32frombits(binary.LittleEndian.Uint32(u[32:]))
	if math.Abs(float64(invX-0.125)) > 1e-6 {
		t.Fatalf("invExtent.x = %g, want 0.125", invX)
	}
	resZ := binary.LittleEndian.Uint32(u[56:])
	if resZ != 4 {
		t.Fatalf("res.z = %d, want 4", resZ)
	}
}

func TestSmokeFireAndFluidGridDefaults(t *testing.T) {
	bounds := AABB{Min: [3]float32{0, 0, 0}, Max: [3]float32{2, 2, 2}}
	smoke := New([3]int{8, 8, 8}, 1, bounds)
	for i := range smoke.Data {
		smoke.Data[i] = float32(i%7) / 6.0
	}
	_, smokeDesc, err := PackTexture3DData(smoke, Texture3DPackOptions{Kind: VoxelGridSmoke})
	if err != nil {
		t.Fatalf("smoke PackTexture3DData: %v", err)
	}
	if smokeDesc.Format != Tex3DR16Float {
		t.Fatalf("smoke default format = %q, want r16float", smokeDesc.Format)
	}

	fire := New([3]int{8, 8, 8}, 4, bounds)
	_, fireDesc, err := PackTexture3DData(fire, Texture3DPackOptions{Kind: VoxelGridFire, Format: Tex3DRGBA32Float})
	if err != nil {
		t.Fatalf("fire PackTexture3DData: %v", err)
	}
	if fireDesc.BytesPerTexel != 16 || fireDesc.Format.GPUTextureFormat() != gpu.FormatRGBA32Float {
		t.Fatalf("unexpected fire desc: %+v", fireDesc)
	}

	fluid := New([3]int{4, 4, 4}, 3, bounds)
	_, fluidDesc, err := PackTexture3DData(fluid, Texture3DPackOptions{Kind: VoxelGridFluid, PingPong: true})
	if err != nil {
		t.Fatalf("fluid PackTexture3DData: %v", err)
	}
	h := fluidDesc.BusTexture3DHandle()
	if h.Width != 4 || h.Depth != 4 || h.Format != gpu.FormatRGBA16Float {
		t.Fatalf("unexpected bus Texture3DHandle: %+v", h)
	}
}

func TestZeroCPUReadbackSteeringBridge(t *testing.T) {
	bounds := AABB{Min: [3]float32{-10, 0, -10}, Max: [3]float32{10, 5, 10}}
	wind := New([3]int{16, 8, 16}, 3, bounds)
	_, windDesc, err := PackTexture3DData(wind, Texture3DPackOptions{
		Label: "canopy_wind",
		Kind:  VoxelGridSteering,
	})
	if err != nil {
		t.Fatalf("PackTexture3DData: %v", err)
	}

	foliage, err := NewSteeringBridge(SteeringTargetFoliage, windDesc, 4096)
	if err != nil {
		t.Fatalf("NewSteeringBridge(foliage): %v", err)
	}
	if foliage.CPUReadback {
		t.Fatalf("expected CPUReadback=false")
	}
	if foliage.Usage.Has(gpu.BufferUsageMapRead) {
		t.Fatalf("foliage steering buffer must never include MapRead")
	}
	if !foliage.Usage.Has(gpu.BufferUsageVertex) || !foliage.Usage.Has(gpu.BufferUsageStorage) {
		t.Fatalf("foliage steering buffer must support Storage | Vertex, got %v", foliage.Usage)
	}
	if foliage.TotalBytes != 4096*SteeringRecordStride {
		t.Fatalf("TotalBytes = %d, want %d", foliage.TotalBytes, 4096*SteeringRecordStride)
	}

	crowd, err := NewSteeringBridge(SteeringTargetCrowd, windDesc, 512)
	if err != nil {
		t.Fatalf("NewSteeringBridge(crowd): %v", err)
	}
	if crowd.CPUReadback || crowd.Usage.Has(gpu.BufferUsageMapRead) {
		t.Fatalf("crowd steering buffer must have zero CPU readback")
	}

	// Verify the steering descriptors register cleanly onto compute/bus.
	b := bus.NewGraphBus()
	if _, err := b.RegisterTexture3D(crowd.FieldHandle); err != nil {
		t.Fatalf("RegisterTexture3D: %v", err)
	}
	if _, err := b.RegisterBuffer(crowd.BusHandle); err != nil {
		t.Fatalf("RegisterBuffer: %v", err)
	}
	if err := b.AddStage(bus.StageDesc{
		Name:   "crowd_steer",
		Phase:  compute.PhaseAfterCull,
		Kernel: "steer_from_field",
		Bindings: []bus.BindingDesc{
			{Slot: 0, Name: "fieldTex", Resource: crowd.FieldHandle.Name, Kind: bus.BindSampledTexture3D},
			{Slot: 1, Name: "agents", Resource: crowd.BusHandle.Name, Kind: bus.BindStorageRW},
		},
		Dispatch: bus.DispatchDesc{DomainSize: [3]uint32{512, 1, 1}, WorkgroupSize: [3]uint32{64, 1, 1}},
	}); err != nil {
		t.Fatalf("AddStage: %v", err)
	}
	plan, err := b.Compile()
	if err != nil {
		t.Fatalf("Compile: %v", err)
	}
	if plan.Stages[0].Workgroups != [3]uint32{8, 1, 1} {
		t.Fatalf("workgroups = %v, want [8 1 1]", plan.Stages[0].Workgroups)
	}
}
