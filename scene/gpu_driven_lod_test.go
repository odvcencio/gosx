package scene

import (
	"encoding/binary"
	"math"
	"testing"
	"unsafe"
)

func TestCompactInstance64LayoutAndPacking(t *testing.T) {
	if got := unsafe.Sizeof(CompactInstance64{}); got != 64 {
		t.Fatalf("CompactInstance64 size = %d, want 64", got)
	}

	matrices := [][16]float32{
		{0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15},
		{16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31},
	}
	dst := make([]float32, 32)
	if got := PackCompactInstances64(dst, matrices); got != 2 {
		t.Fatalf("packed instances = %d, want 2", got)
	}
	for matrixIndex, matrix := range matrices {
		for valueIndex, want := range matrix {
			if got := dst[matrixIndex*16+valueIndex]; got != want {
				t.Fatalf("dst[%d] = %v, want %v", matrixIndex*16+valueIndex, got, want)
			}
		}
	}
}

func TestPackCompactInstances64CapacityAndRemainder(t *testing.T) {
	matrices := [][16]float32{{1}, {2}, {3}}
	dst := make([]float32, 16*2+7)
	for i := range dst {
		dst[i] = -1
	}
	if got := PackCompactInstances64(dst, matrices); got != 2 {
		t.Fatalf("packed instances = %d, want 2", got)
	}
	if dst[0] != 1 || dst[16] != 2 {
		t.Fatalf("packed matrix values = %v and %v, want 1 and 2", dst[0], dst[16])
	}
	for i, value := range dst[32:] {
		if value != -1 {
			t.Fatalf("trailing dst[%d] changed to %v", i+32, value)
		}
	}
	if got := PackCompactInstances64(dst[:15], matrices); got != 0 {
		t.Fatalf("partial matrix capacity packed %d instances, want 0", got)
	}
	if got := PackCompactInstances64(nil, matrices); got != 0 {
		t.Fatalf("nil destination packed %d instances, want 0", got)
	}
}

func TestPackCompactInstances64DoesNotAllocate(t *testing.T) {
	matrices := make([][16]float32, 32)
	dst := make([]float32, len(matrices)*16)
	packed := 0
	allocs := testing.AllocsPerRun(100, func() {
		packed = PackCompactInstances64(dst, matrices)
	})
	if allocs != 0 {
		t.Fatalf("PackCompactInstances64 allocated %v times per run, want 0", allocs)
	}
	if packed != len(matrices) {
		t.Fatalf("packed instances = %d, want %d", packed, len(matrices))
	}
}

func TestSelectLODBoundaries(t *testing.T) {
	lods := []GPUDrivenLODLevel{
		{MeshID: "high", MinScreenRadius: 0.5},
		{MeshID: "medium", MinScreenRadius: 0.2},
		{MeshID: "low", MinScreenRadius: 0.05},
	}
	tests := []struct {
		name   string
		radius float32
		want   int
	}{
		{name: "above highest threshold", radius: 0.75, want: 0},
		{name: "exact highest threshold", radius: 0.5, want: 0},
		{name: "between first and second", radius: 0.49, want: 1},
		{name: "exact middle threshold", radius: 0.2, want: 1},
		{name: "below middle threshold", radius: 0.19, want: 2},
		{name: "exact lowest threshold", radius: 0.05, want: 2},
		{name: "fallback below every threshold", radius: 0, want: 2},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			if got := SelectLOD(lods, test.radius); got != test.want {
				t.Fatalf("SelectLOD(%v) = %d, want %d", test.radius, got, test.want)
			}
		})
	}
	if got := SelectLOD(nil, 1); got != -1 {
		t.Fatalf("SelectLOD on empty LOD list = %d, want -1", got)
	}
	if got := SelectLOD(lods, float32(math.NaN())); got != len(lods)-1 {
		t.Fatalf("SelectLOD(NaN) = %d, want fallback %d", got, len(lods)-1)
	}
}

func TestGPUDrivenBatchOptionsAndValidation(t *testing.T) {
	lods := []GPUDrivenLODLevel{
		{MeshID: "tree-high", MaxDistance: 50, MinScreenRadius: 0.4, IndexCount: 300},
		{MeshID: "tree-low", MaxDistance: 100, MinScreenRadius: 0.1, IndexCount: 60},
	}
	batch := NewGPUDrivenBatch("trees",
		WithLODThresholds(lods),
		WithHiZOcclusion(true),
		WithSubgroupCulling(true),
		WithSABTransformRing(true),
		WithDepthRadixSort(true),
	)
	lods[0].MeshID = "caller-mutated"
	if err := batch.Validate(); err != nil {
		t.Fatalf("valid batch failed validation: %v", err)
	}
	if batch.Name != "trees" || batch.MaxInstances <= 0 || batch.LODs[0].MeshID != "tree-high" ||
		!batch.HiZOcclusion || !batch.SubgroupCulling || !batch.SABTransformRing || !batch.SortByDepth {
		t.Fatalf("options did not configure batch as expected: %+v", batch)
	}

	// A batch may leave out its levels, or a level its vertex range.
	for name, valid := range map[string]GPUDrivenBatch{
		"no lods":          {Name: "b", MaxInstances: 1},
		"zero index count": {Name: "b", MaxInstances: 1, LODs: []GPUDrivenLODLevel{{MeshID: "m"}}},
	} {
		if err := valid.Validate(); err != nil {
			t.Errorf("%s: %v", name, err)
		}
	}

	invalid := []struct {
		name  string
		batch GPUDrivenBatch
	}{
		{name: "empty name", batch: GPUDrivenBatch{LODs: []GPUDrivenLODLevel{{MeshID: "m", IndexCount: 3}}, MaxInstances: 1}},
		{name: "zero capacity", batch: GPUDrivenBatch{Name: "b", LODs: []GPUDrivenLODLevel{{MeshID: "m", IndexCount: 3}}}},
		{name: "missing mesh", batch: GPUDrivenBatch{Name: "b", MaxInstances: 1, LODs: []GPUDrivenLODLevel{{IndexCount: 3}}}},
		{name: "negative max distance", batch: GPUDrivenBatch{Name: "b", MaxInstances: 1, LODs: []GPUDrivenLODLevel{{MeshID: "m", MaxDistance: -1, IndexCount: 3}}}},
		{name: "infinite radius", batch: GPUDrivenBatch{Name: "b", MaxInstances: 1, LODs: []GPUDrivenLODLevel{{MeshID: "m", MinScreenRadius: float32(math.Inf(1)), IndexCount: 3}}}},
		{name: "five lods", batch: GPUDrivenBatch{Name: "b", MaxInstances: 1, LODs: []GPUDrivenLODLevel{{MeshID: "a"}, {MeshID: "b"}, {MeshID: "c"}, {MeshID: "d"}, {MeshID: "e"}}}},
		{name: "increasing radius threshold", batch: GPUDrivenBatch{Name: "b", MaxInstances: 1, LODs: []GPUDrivenLODLevel{{MeshID: "high", MinScreenRadius: 0.1, IndexCount: 3}, {MeshID: "low", MinScreenRadius: 0.2, IndexCount: 3}}}},
	}
	for _, test := range invalid {
		t.Run(test.name, func(t *testing.T) {
			if err := test.batch.Validate(); err == nil {
				t.Fatal("Validate() unexpectedly succeeded")
			}
		})
	}
}

func TestDrawIndexedIndirectArgsLayoutAndEncoding(t *testing.T) {
	if got := unsafe.Sizeof(DrawIndexedIndirectArgs{}); got != 20 {
		t.Fatalf("DrawIndexedIndirectArgs size = %d, want 20", got)
	}
	args := DrawIndexedIndirectArgs{
		IndexCount:    0x01020304,
		InstanceCount: 0x11223344,
		FirstIndex:    0x55667788,
		BaseVertex:    0x99aabbcc,
		FirstInstance: 0xddeeff00,
	}
	buf := make([]byte, 23)
	for i := range buf {
		buf[i] = 0xaa
	}
	if err := EncodeDrawIndexedIndirect(buf, args); err != nil {
		t.Fatalf("EncodeDrawIndexedIndirect() error: %v", err)
	}
	want := []uint32{args.IndexCount, args.InstanceCount, args.FirstIndex, args.BaseVertex, args.FirstInstance}
	for i, value := range want {
		if got := binary.LittleEndian.Uint32(buf[i*4 : i*4+4]); got != value {
			t.Errorf("word %d = %#x, want %#x", i, got, value)
		}
	}
	if buf[20] != 0xaa || buf[21] != 0xaa || buf[22] != 0xaa {
		t.Fatalf("encoder changed bytes after the 20-byte argument block: %x", buf[20:])
	}
	if err := EncodeDrawIndexedIndirect(buf[:19], args); err == nil {
		t.Fatal("EncodeDrawIndexedIndirect() accepted a short destination")
	}
}

var benchmarkGPUDrivenPacked int

func BenchmarkGPUDrivenPack100K(b *testing.B) {
	matrices := make([][16]float32, 100_000)
	dst := make([]float32, len(matrices)*16)
	b.SetBytes(int64(len(dst) * 4))
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		benchmarkGPUDrivenPacked = PackCompactInstances64(dst, matrices)
	}
}
