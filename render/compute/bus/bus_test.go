package bus

import (
	"fmt"
	"strings"
	"testing"

	"m31labs.dev/gosx/render/compute"
	"m31labs.dev/gosx/render/gpu"
)

func TestResolveWorkgroupsCeilingDivisionAtUint32Max(t *testing.T) {
	const maxUint32 = ^uint32(0)
	tests := []struct {
		name          string
		domain        [3]uint32
		workgroupSize [3]uint32
		want          [3]uint32
	}{
		{
			name:          "x axis",
			domain:        [3]uint32{maxUint32, 1, 1},
			workgroupSize: [3]uint32{2, 1, 1},
			want:          [3]uint32{2147483648, 1, 1},
		},
		{
			name:          "y axis",
			domain:        [3]uint32{1, maxUint32, 1},
			workgroupSize: [3]uint32{1, 2, 1},
			want:          [3]uint32{1, 2147483648, 1},
		},
		{
			name:          "z axis",
			domain:        [3]uint32{1, 1, maxUint32},
			workgroupSize: [3]uint32{1, 1, 2},
			want:          [3]uint32{1, 1, 2147483648},
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			got, err := (DispatchDesc{
				DomainSize:    tt.domain,
				WorkgroupSize: tt.workgroupSize,
			}).ResolveWorkgroups()
			if err != nil {
				t.Fatalf("ResolveWorkgroups: %v", err)
			}
			if got != tt.want {
				t.Fatalf("ResolveWorkgroups() = %v, want %v", got, tt.want)
			}
		})
	}
}

func TestTypedHandlesAndByteSizes(t *testing.T) {
	b := NewGraphBus()
	partBuf, err := b.RegisterBuffer(BufferHandle{
		Name:        "particles",
		Role:        compute.RoleStorage,
		ElementType: ElemVec4F,
		Count:       1024,
		Usage:       gpu.BufferUsageStorage | gpu.BufferUsageCopyDst,
	})
	if err != nil {
		t.Fatalf("RegisterBuffer: %v", err)
	}
	if partBuf.ByteSize() != 1024*16 {
		t.Fatalf("ByteSize = %d, want %d", partBuf.ByteSize(), 1024*16)
	}

	indBuf, err := b.RegisterBuffer(BufferHandle{
		Name:   "indirect_dispatch",
		Role:   compute.RoleIndirectArgs,
		Layout: IndirectDispatchArgsLayout(),
		Count:  1,
		Usage:  gpu.BufferUsageStorage | gpu.BufferUsageIndirect,
	})
	if err != nil {
		t.Fatalf("RegisterBuffer indirect: %v", err)
	}
	if indBuf.ByteSize() != 16 {
		t.Fatalf("indirect aligned ByteSize = %d, want 16", indBuf.ByteSize())
	}

	tex, err := b.RegisterTexture3D(Texture3DHandle{
		Name:   "smoke_a",
		Width:  32,
		Height: 32,
		Depth:  32,
		Format: gpu.FormatRGBA16Float,
		Usage:  Texture3DUsageSampled | Texture3DUsageStorage,
	})
	if err != nil {
		t.Fatalf("RegisterTexture3D: %v", err)
	}
	if tex.VoxelCount() != 32*32*32 {
		t.Fatalf("VoxelCount = %d, want %d", tex.VoxelCount(), 32*32*32)
	}

	res := tex.ToGPUResource(nil, nil, compute.ReadWrite)
	if res.Name != "smoke_a" || res.Count != 32*32*32 || res.Access != compute.ReadWrite {
		t.Fatalf("unexpected ToGPUResource projection: %+v", res)
	}
}

func TestPingPongAndDeterministicScheduling(t *testing.T) {
	b := NewGraphBus()
	for _, name := range []string{"grid_a", "grid_b"} {
		if _, err := b.RegisterTexture3D(Texture3DHandle{
			Name:   name,
			Width:  16,
			Height: 16,
			Depth:  16,
			Format: gpu.FormatRGBA16Float,
			Usage:  Texture3DUsageSampled | Texture3DUsageStorage,
		}); err != nil {
			t.Fatalf("RegisterTexture3D(%s): %v", name, err)
		}
	}
	if _, err := b.RegisterPingPong("velocity", "grid_a", "grid_b"); err != nil {
		t.Fatalf("RegisterPingPong: %v", err)
	}
	if _, err := b.RegisterBuffer(BufferHandle{
		Name:        "sim_uniforms",
		ElementType: ElemVec4F,
		Count:       4,
		Usage:       gpu.BufferUsageUniform | gpu.BufferUsageCopyDst,
	}); err != nil {
		t.Fatalf("RegisterBuffer uniforms: %v", err)
	}
	if _, err := b.RegisterBuffer(BufferHandle{
		Name:        "dispatch_args",
		ElementType: ElemU32,
		Count:       4,
		Usage:       gpu.BufferUsageStorage | gpu.BufferUsageIndirect,
	}); err != nil {
		t.Fatalf("RegisterBuffer dispatch_args: %v", err)
	}

	// Register stages out of order to verify deterministic Phase/Order/Dependency sort.
	if err := b.AddStage(StageDesc{
		Name:      "project_pressure",
		Phase:     compute.PhaseBeforeMain,
		Order:     20,
		Kernel:    "fluid_project",
		DependsOn: []string{"advect_velocity"},
		Bindings: []BindingDesc{
			{Slot: 0, Name: "u", Resource: "sim_uniforms", Kind: BindUniform},
			{Slot: 1, Name: "velIn", PingPongPair: "velocity", PingPongSide: "read", Kind: BindSampledTexture3D},
			{Slot: 2, Name: "velOut", PingPongPair: "velocity", PingPongSide: "write", Kind: BindStorageTexture3D},
		},
		Dispatch: DispatchDesc{
			Kind:     DispatchIndirect,
			Indirect: &IndirectDispatchDesc{BufferHandle: "dispatch_args", ByteOffset: 0},
		},
		SwapAfter: []string{"velocity"},
	}); err != nil {
		t.Fatalf("AddStage project_pressure: %v", err)
	}

	if err := b.AddStage(StageDesc{
		Name:   "advect_velocity",
		Phase:  compute.PhaseAfterCull,
		Order:  10,
		Kernel: "fluid_advect",
		Bindings: []BindingDesc{
			{Slot: 0, Name: "u", Resource: "sim_uniforms", Kind: BindUniform},
			{Slot: 1, Name: "velIn", PingPongPair: "velocity", PingPongSide: "read", Kind: BindSampledTexture3D},
			{Slot: 2, Name: "velOut", PingPongPair: "velocity", PingPongSide: "write", Kind: BindStorageTexture3D},
		},
		Dispatch: DispatchDesc{
			DomainSize:    [3]uint32{16, 16, 16},
			WorkgroupSize: [3]uint32{4, 4, 4},
		},
		SwapAfter: []string{"velocity"},
	}); err != nil {
		t.Fatalf("AddStage advect_velocity: %v", err)
	}

	plan, err := b.Compile()
	if err != nil {
		t.Fatalf("Compile: %v", err)
	}
	if len(plan.Stages) != 2 {
		t.Fatalf("Stages = %d, want 2", len(plan.Stages))
	}
	if plan.Stages[0].Desc.Name != "advect_velocity" || plan.Stages[1].Desc.Name != "project_pressure" {
		t.Fatalf("unexpected schedule order: %s -> %s", plan.Stages[0].Desc.Name, plan.Stages[1].Desc.Name)
	}
	if plan.Stages[0].Workgroups != [3]uint32{4, 4, 4} {
		t.Fatalf("advect workgroups = %v, want [4 4 4]", plan.Stages[0].Workgroups)
	}
	if !plan.HasIndirectDispatches {
		t.Fatalf("expected HasIndirectDispatches=true")
	}

	// Stage 0 reads grid_a, writes grid_b, then swaps; stage 1 reads grid_b, writes grid_a, then swaps back.
	if plan.Stages[0].Bindings[1].Resource != "grid_a" || plan.Stages[0].Bindings[2].Resource != "grid_b" {
		t.Fatalf("stage 0 ping-pong bindings = (%s, %s), want (grid_a, grid_b)",
			plan.Stages[0].Bindings[1].Resource, plan.Stages[0].Bindings[2].Resource)
	}
	if plan.Stages[1].Bindings[1].Resource != "grid_b" || plan.Stages[1].Bindings[2].Resource != "grid_a" {
		t.Fatalf("stage 1 ping-pong bindings = (%s, %s), want (grid_b, grid_a)",
			plan.Stages[1].Bindings[1].Resource, plan.Stages[1].Bindings[2].Resource)
	}
	if len(plan.Stages[1].Barriers) == 0 {
		t.Fatalf("expected RAW/WAR barrier hints on stage 1")
	}
	if plan.FinalPingPongParity["velocity"] != 2 {
		t.Fatalf("FinalPingPongParity = %d, want 2", plan.FinalPingPongParity["velocity"])
	}
}

func TestValidationRejectsMismatchedKindsCyclesAndAliases(t *testing.T) {
	b := NewGraphBus()
	_, _ = b.RegisterBuffer(BufferHandle{
		Name:        "plain_buf",
		ElementType: ElemF32,
		Count:       64,
		Usage:       gpu.BufferUsageStorage,
	})
	_, _ = b.RegisterTexture3D(Texture3DHandle{
		Name:   "vol_tex",
		Width:  8,
		Height: 8,
		Depth:  8,
		Usage:  Texture3DUsageSampled,
	})

	// Type mismatch: binding buffer as texture_3d.
	_ = b.AddStage(StageDesc{
		Name:     "bad_kind",
		Kernel:   "k",
		Bindings: []BindingDesc{{Slot: 0, Name: "v", Resource: "plain_buf", Kind: BindSampledTexture3D}},
		Dispatch: DispatchDesc{Workgroups: [3]uint32{1, 1, 1}},
	})
	if _, err := b.Compile(); err == nil || !strings.Contains(err.Error(), "sampled texture_3d") {
		t.Fatalf("expected texture_3d kind mismatch error, got %v", err)
	}

	// Cycle detection.
	b2 := NewGraphBus()
	_ = b2.AddStage(StageDesc{Name: "a", Kernel: "k", DependsOn: []string{"b"}, Dispatch: DispatchDesc{Workgroups: [3]uint32{1, 1, 1}}})
	_ = b2.AddStage(StageDesc{Name: "b", Kernel: "k", DependsOn: []string{"a"}, Dispatch: DispatchDesc{Workgroups: [3]uint32{1, 1, 1}}})
	if _, err := b2.Compile(); err == nil || !strings.Contains(err.Error(), "cycle") {
		t.Fatalf("expected cycle error, got %v", err)
	}

	// Simultaneous read+write alias on non-ping-pong resource.
	b3 := NewGraphBus()
	_, _ = b3.RegisterBuffer(BufferHandle{Name: "state", ElementType: ElemVec4F, Count: 16, Usage: gpu.BufferUsageStorage})
	_ = b3.AddStage(StageDesc{
		Name:   "alias",
		Kernel: "k",
		Bindings: []BindingDesc{
			{Slot: 0, Name: "in", Resource: "state", Kind: BindStorageRead},
			{Slot: 1, Name: "out", Resource: "state", Kind: BindStorageRW},
		},
		Dispatch: DispatchDesc{Workgroups: [3]uint32{1, 1, 1}},
	})
	if _, err := b3.Compile(); err == nil || !strings.Contains(err.Error(), "conflicting simultaneous write") {
		t.Fatalf("expected alias write conflict error, got %v", err)
	}
}

func TestMetalChunkingSplitsLargeComputeGraphs(t *testing.T) {
	b := NewGraphBus()
	if err := b.SetMaxPassesPerCommandBuffer(16); err != nil {
		t.Fatalf("SetMaxPassesPerCommandBuffer: %v", err)
	}
	_, _ = b.RegisterBuffer(BufferHandle{Name: "buf", ElementType: ElemF32, Count: 64, Usage: gpu.BufferUsageStorage})
	for i := 0; i < 40; i++ {
		if err := b.AddStage(StageDesc{
			Name:     fmt.Sprintf("pass_%02d", i),
			Order:    i,
			Kernel:   "step",
			Bindings: []BindingDesc{{Slot: 0, Name: "b", Resource: "buf", Kind: BindStorageRW}},
			Dispatch: DispatchDesc{Workgroups: [3]uint32{1, 1, 1}},
		}); err != nil {
			t.Fatalf("AddStage %d: %v", i, err)
		}
	}
	plan, err := b.Compile()
	if err != nil {
		t.Fatalf("Compile: %v", err)
	}
	if plan.ChunkCount != 3 {
		t.Fatalf("ChunkCount = %d, want 3 (40 passes / 16)", plan.ChunkCount)
	}
	if plan.Stages[39].CommandChunk != 2 {
		t.Fatalf("last stage chunk = %d, want 2", plan.Stages[39].CommandChunk)
	}
}
