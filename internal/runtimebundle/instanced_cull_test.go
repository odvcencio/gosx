package runtimebundle

import (
	"path/filepath"
	"reflect"
	"testing"

	eliorun "m31labs.dev/elio/run"
)

// Execute the authored Elio kernel, rather than matching emitted syntax. The
// GPU e2e covers the generated WGSL; these cases isolate the culling semantics.
func TestInstancedCullKernel(t *testing.T) {
	module, err := parseElioKernel(filepath.Join(shippedClientJS(t), "../runtime/scene3d/kernels/instanced-cull.elio"))
	if err != nil {
		t.Fatal(err)
	}
	if got := module.Kernels[0].WorkgroupSize; got != [3]int{64, 1, 1} {
		t.Fatalf("workgroup size = %v, want [64 1 1]", got)
	}
	model := func(scale, x float64) eliorun.Mat {
		return eliorun.Mat{Cols: 4, Rows: 4, E: []float64{
			scale, 0, 0, 0, 0, scale, 0, 0, 0, 0, scale, 0, x, 0, 0, 1,
		}}
	}
	shear := eliorun.Mat{Cols: 4, Rows: 4, E: []float64{
		1.5, .5, 0, 0, -1.5, .5, 0, 0, 0, 0, 1, 0, 12, 0, 0, 1,
	}}
	axes := []eliorun.Mat{model(1, 0)}
	for axis := 0; axis < 3; axis++ {
		for _, sign := range []float64{-1, 1} {
			m := model(1, 0)
			m.E[12+axis] = sign * 20
			axes = append(axes, m)
		}
	}
	for _, tc := range []struct {
		name   string
		models []eliorun.Mat
		live   float64
		want   []int
	}{
		{"compaction", []eliorun.Mat{model(1, 0), model(1, 20), model(1, -20), model(1, 3)}, 4, []int{0, 3}},
		{"six frustum planes", axes, 7, []int{0}},
		{"live count excludes zero capacity", []eliorun.Mat{model(1, 0), model(1, 20), model(0, 0), model(0, 0)}, 2, []int{0}},
		{"buffer length bounds oversized live count", []eliorun.Mat{model(1, 0)}, 100, []int{0}},
		{"zero live count", []eliorun.Mat{model(1, 0)}, 0, nil},
		{"scaled sphere reaches plane", []eliorun.Mat{model(10, 20), model(.25, 12)}, 2, []int{0}},
		{"shear needs Frobenius bound", []eliorun.Mat{shear}, 1, []int{0}},
		{"zero scale keeps base radius", []eliorun.Mat{model(0, 10.5), model(0, 11.5)}, 2, []int{0}},
		{"touching plane survives", []eliorun.Mat{model(0, 11)}, 1, []int{0}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			input, output := make([]any, len(tc.models)), make([]any, len(tc.models))
			for i, m := range tc.models {
				input[i] = map[string]any{"model": m, "pickData": []float64{float64(i), 42, 0, 0}}
			}
			planes := []any{
				[]float64{1, 0, 0, 10}, []float64{-1, 0, 0, 10},
				[]float64{0, 1, 0, 10}, []float64{0, -1, 0, 10},
				[]float64{0, 0, 1, 10}, []float64{0, 0, -1, 10},
			}
			args := []float64{36, 0, 7, 9}
			mem := &eliorun.Memory{Vars: map[string]any{
				"input": input, "output": output, "drawArgs": args,
				"cull": map[string]any{"planes": planes, "vertexCount": float64(36), "radius": float64(1), "instanceCount": tc.live, "_pad1": float64(0)},
			}}
			if err := eliorun.RunWith(module, "main", 128, mem, eliorun.Options{Float32: true}); err != nil {
				t.Fatal(err)
			}
			if !reflect.DeepEqual(args, []float64{36, float64(len(tc.want)), 7, 9}) {
				t.Fatalf("indirect args = %v; want count %d and other words unchanged", args, len(tc.want))
			}
			for slot, index := range tc.want {
				if !reflect.DeepEqual(output[slot], input[index]) {
					t.Errorf("slot %d lost model or pick metadata from instance %d", slot, index)
				}
			}
			for _, record := range output[len(tc.want):] {
				if record != nil {
					t.Error("wrote past the compacted survivors")
				}
			}

			// The browser compacts bare matrices into a separate storage array.
			// Remove the record bindings to catch writes through the wrong layout.
			matrices, visible := make([]any, len(tc.models)), make([]any, len(tc.models))
			for i, m := range tc.models {
				matrices[i] = m
			}
			delete(mem.Vars, "input")
			delete(mem.Vars, "output")
			mem.Vars["matrices"] = matrices
			mem.Vars["visibleMatrices"] = visible
			args[1] = 0
			if err := eliorun.RunWith(module, "cullMatrices", 128, mem, eliorun.Options{Float32: true}); err != nil {
				t.Fatal(err)
			}
			if !reflect.DeepEqual(args, []float64{36, float64(len(tc.want)), 7, 9}) {
				t.Fatalf("matrix indirect args = %v, want %d survivors", args, len(tc.want))
			}
			for slot, index := range tc.want {
				if !reflect.DeepEqual(visible[slot], tc.models[index]) {
					t.Errorf("matrix slot %d = %v, want model %d", slot, visible[slot], index)
				}
			}
			for _, matrix := range visible[len(tc.want):] {
				if matrix != nil {
					t.Error("wrote past the compacted matrices")
				}
			}
		})
	}
}
