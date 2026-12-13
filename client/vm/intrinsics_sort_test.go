package vm

import (
	"testing"

	"m31labs.dev/gosx/island/program"
)

// TestSortSliceAscending dispatches a sort.Slice OpCall with an
// ascending integer comparator and asserts the result is sorted. The
// comparator indexes into _items (the live working slice the VM
// publishes during the sort), matching the contract documented in
// sortSliceValue.
func TestSortSliceAscending(t *testing.T) {
	// items prop = [3, 1, 2]
	props := map[string]Value{
		"items": ArrayVal([]Value{IntVal(3), IntVal(1), IntVal(2)}),
	}

	// Comparator body: _items[_i] < _items[_j]
	// Exprs:
	//   0: OpPropGet items     (the original collection, passed to sort.Slice)
	//   1: OpPropGet _items    (the live working slice during the sort)
	//   2: OpPropGet _i
	//   3: OpIndex (_items, _i)
	//   4: OpPropGet _j
	//   5: OpIndex (_items, _j)
	//   6: OpLt (_items[_i], _items[_j])
	//   7: OpCall sort.Slice (items, body=6)
	prog := progFromExprs([]program.Expr{
		{Op: program.OpPropGet, Value: "items"},
		{Op: program.OpPropGet, Value: "_items"},
		{Op: program.OpPropGet, Value: "_i", Type: program.TypeInt},
		{Op: program.OpIndex, Operands: []program.ExprID{1, 2}},
		{Op: program.OpPropGet, Value: "_j", Type: program.TypeInt},
		{Op: program.OpIndex, Operands: []program.ExprID{1, 4}},
		{Op: program.OpLt, Operands: []program.ExprID{3, 5}, Type: program.TypeBool},
		{Op: program.OpCall, Value: "sort.Slice", Operands: []program.ExprID{0, 6}},
	})
	vm := NewVM(prog, props)
	got := vm.Eval(7)
	if len(got.List()) != 3 {
		t.Fatalf("sort.Slice result len = %d, want 3", len(got.List()))
	}
	if int(got.List()[0].num) != 1 || int(got.List()[1].num) != 2 || int(got.List()[2].num) != 3 {
		t.Errorf("sorted = [%f %f %f], want [1 2 3]",
			got.List()[0].num, got.List()[1].num, got.List()[2].num)
	}
}

// TestSortSliceStability verifies sort.SliceStable semantics — equal
// keys preserve original order.
func TestSortSliceStability(t *testing.T) {
	// Items are objects with a "k" field that's the same value, plus a
	// "tag" field that proves order preservation.
	items := ArrayVal([]Value{
		ObjectVal(map[string]Value{"k": IntVal(1), "tag": StringVal("a")}),
		ObjectVal(map[string]Value{"k": IntVal(1), "tag": StringVal("b")}),
		ObjectVal(map[string]Value{"k": IntVal(1), "tag": StringVal("c")}),
	})
	props := map[string]Value{"items": items}

	// Comparator that always returns false (no swaps): assert order preserved.
	prog := progFromExprs([]program.Expr{
		{Op: program.OpPropGet, Value: "items"},
		{Op: program.OpLitBool, Value: "false", Type: program.TypeBool},
		{Op: program.OpCall, Value: "sort.Slice", Operands: []program.ExprID{0, 1}},
	})
	vm := NewVM(prog, props)
	got := vm.Eval(2)
	if len(got.List()) != 3 {
		t.Fatalf("len = %d", len(got.List()))
	}
	if got.List()[0].Map()["tag"].Text() != "a" ||
		got.List()[1].Map()["tag"].Text() != "b" ||
		got.List()[2].Map()["tag"].Text() != "c" {
		t.Errorf("stability broken; got tags %q %q %q",
			got.List()[0].Map()["tag"].Text(),
			got.List()[1].Map()["tag"].Text(),
			got.List()[2].Map()["tag"].Text())
	}
}

// TestSortSliceClosureSortsInPlace pins the lowered-Go convention:
// sort.Slice(xs, func(i,j)...) invokes the closure comparator and mutates
// the caller's slice in place.
func TestSortSliceClosureSortsInPlace(t *testing.T) {
	backing := []Value{IntVal(2), IntVal(1)}
	props := map[string]Value{
		"items": ArrayVal(backing),
		"alias": ArrayVal(backing),
	}
	prog := &program.Program{
		Funcs: []program.FuncDef{
			{Name: "__sort_cmp", Params: []string{"i", "j"}, Body: []program.ExprID{6}, Results: 1},
		},
		Exprs: []program.Expr{
			{Op: program.OpPropGet, Value: "items"},                                      // 0
			{Op: program.OpPropGet, Value: "items"},                                      // 1
			{Op: program.OpLocalGet, Value: "i"},                                         // 2
			{Op: program.OpIndex, Operands: []program.ExprID{1, 2}},                      // 3 items[i]
			{Op: program.OpLocalGet, Value: "j"},                                         // 4
			{Op: program.OpIndex, Operands: []program.ExprID{1, 4}},                      // 5 items[j]
			{Op: program.OpLt, Operands: []program.ExprID{3, 5}, Type: program.TypeBool}, // 6
			{Op: program.OpClosure, Value: "__sort_cmp"},                                 // 7
			{Op: program.OpCall, Value: "sort.Slice", Operands: []program.ExprID{0, 7}},  // 8
		},
	}
	vm := NewVM(prog, props)
	vm.Eval(8) // result discarded, as in a Go statement
	for name, v := range map[string]Value{"items": props["items"], "alias": props["alias"]} {
		list := v.List()
		if len(list) != 2 || int(list[0].integer()) != 1 || int(list[1].integer()) != 2 {
			t.Errorf("%s after sort.Slice = [%v %v], want [1 2]", name, list[0].integer(), list[1].integer())
		}
	}
}
