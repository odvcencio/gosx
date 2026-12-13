package scene

import (
	"reflect"
	"testing"
)

// TestProvenNumericSliceEqualIntegerFastPaths proves the integer slice
// fast paths in provenNumericSliceEqual decide (second result true) and
// answer correctly for the index/count buffer element types a lowered
// scene carries in bulk, notably MeshVertices.Indices ([]uint32).
func TestProvenNumericSliceEqualIntegerFastPaths(t *testing.T) {
	t.Run("uint32", func(t *testing.T) {
		assertNumericSlice(t, []uint32{0, 1, 2, 300}, []uint32{0, 1, 2, 300}, true)
		assertNumericSlice(t, []uint32{0, 1, 2, 300}, []uint32{0, 1, 2, 301}, false)
		assertNumericSlice(t, []uint32{0, 1, 2}, []uint32{0, 1}, false)
		assertJSONEqual(t, []uint32{0, 1, 2}, []uint32{0, 1, 2}, true)
		assertJSONEqual(t, []uint32{0, 1, 2}, []uint32{0, 1, 3}, false)
	})
	t.Run("uint16", func(t *testing.T) {
		assertNumericSlice(t, []uint16{0, 1, 65535}, []uint16{0, 1, 65535}, true)
		assertNumericSlice(t, []uint16{0, 1, 65535}, []uint16{0, 1, 65534}, false)
		assertNumericSlice(t, []uint16{7}, []uint16{7, 8}, false)
		assertJSONEqual(t, []uint16{0, 1, 2}, []uint16{0, 1, 2}, true)
		assertJSONEqual(t, []uint16{0, 1, 2}, []uint16{0, 9, 2}, false)
	})
	t.Run("int", func(t *testing.T) {
		assertNumericSlice(t, []int{-3, 0, 42}, []int{-3, 0, 42}, true)
		assertNumericSlice(t, []int{-3, 0, 42}, []int{-3, 0, -42}, false)
		assertNumericSlice(t, []int{1, 2}, []int{1}, false)
		assertJSONEqual(t, []int{-1, 0, 1}, []int{-1, 0, 1}, true)
		assertJSONEqual(t, []int{-1, 0, 1}, []int{-1, 0, 2}, false)
	})
	t.Run("int32", func(t *testing.T) {
		assertNumericSlice(t, []int32{-3, 0, 1 << 20}, []int32{-3, 0, 1 << 20}, true)
		assertNumericSlice(t, []int32{-3, 0, 1 << 20}, []int32{-3, 0, 1<<20 + 1}, false)
		assertNumericSlice(t, []int32{5}, []int32{5, 6}, false)
		assertJSONEqual(t, []int32{-1, 0, 1}, []int32{-1, 0, 1}, true)
		assertJSONEqual(t, []int32{-1, 0, 1}, []int32{1, 0, -1}, false)
	})
	t.Run("int64", func(t *testing.T) {
		big := int64(1) << 40
		assertNumericSlice(t, []int64{-big, 0, big}, []int64{-big, 0, big}, true)
		assertNumericSlice(t, []int64{-big, 0, big}, []int64{-big, 0, big + 1}, false)
		assertNumericSlice(t, []int64{9, 9}, []int64{9}, false)
		assertJSONEqual(t, []int64{-1, 0, 1}, []int64{-1, 0, 1}, true)
		assertJSONEqual(t, []int64{-1, 0, 1}, []int64{-1, 0, 2}, false)
	})
}

func assertNumericSlice(t *testing.T, a, b any, want bool) {
	t.Helper()
	got, decided := provenNumericSliceEqual(reflect.ValueOf(a), reflect.ValueOf(b))
	if !decided {
		t.Fatalf("provenNumericSliceEqual(%T, %T) did not decide; want fast path", a, b)
	}
	if got != want {
		t.Fatalf("provenNumericSliceEqual(%v, %v) = %v; want %v", a, b, got, want)
	}
}

func assertJSONEqual(t *testing.T, a, b any, want bool) {
	t.Helper()
	if got := provenJSONEqual(reflect.ValueOf(a), reflect.ValueOf(b)); got != want {
		t.Fatalf("provenJSONEqual(%v, %v) = %v; want %v", a, b, got, want)
	}
}

// TestProvenJSONEqualEmptyMap proves the empty-map fast path returns true
// for two non-nil empty maps without allocating a MapIter, while a nil map
// still differs from a non-nil empty map (null vs {} on the wire).
func TestProvenJSONEqualEmptyMap(t *testing.T) {
	emptyA := map[string]int{}
	emptyB := map[string]int{}
	var nilMap map[string]int

	assertJSONEqual(t, emptyA, emptyB, true)
	assertJSONEqual(t, emptyA, nilMap, false)
	assertJSONEqual(t, nilMap, emptyA, false)
	assertJSONEqual(t, nilMap, nilMap, false == false) // both nil: equal
	// Non-empty maps still walk entries and decide by content.
	assertJSONEqual(t, map[string]int{"a": 1}, map[string]int{"a": 1}, true)
	assertJSONEqual(t, map[string]int{"a": 1}, map[string]int{"a": 2}, false)
	assertJSONEqual(t, map[string]int{"a": 1}, map[string]int{"b": 1}, false)
	assertJSONEqual(t, map[string]int{"a": 1}, emptyA, false)
}

// sceneWithIndices builds a SceneIR whose (single) model carries the given
// MeshVertices.Indices, located by field name so the test does not depend
// on how the indices are nested inside the model record.
func sceneWithIndices(t *testing.T, indices []uint32) SceneIR {
	t.Helper()
	var scene SceneIR
	models := reflect.ValueOf(&scene).Elem().FieldByName("Models")
	if !models.IsValid() || !models.CanSet() {
		t.Fatalf("SceneIR.Models not found or not settable")
	}
	if models.IsNil() {
		models.Set(reflect.MakeSlice(models.Type(), 1, 1))
	} else if models.Len() == 0 {
		models.Set(reflect.MakeSlice(models.Type(), 1, 1))
	}
	if !setIndicesField(models.Index(0), indices, 0) {
		t.Fatalf("no settable []uint32 Indices field found under SceneIR.Models element %s", models.Type().Elem())
	}
	return scene
}

func setIndicesField(v reflect.Value, indices []uint32, depth int) bool {
	if depth > 8 || !v.IsValid() {
		return false
	}
	if v.Kind() == reflect.Pointer {
		if v.IsNil() {
			if !v.CanSet() {
				return false
			}
			v.Set(reflect.New(v.Type().Elem()))
		}
		return setIndicesField(v.Elem(), indices, depth+1)
	}
	switch v.Kind() {
	case reflect.Struct:
		indicesType := reflect.TypeFor[[]uint32]()
		for i := range v.NumField() {
			field := v.Field(i)
			if v.Type().Field(i).Name == "Indices" && field.Type() == indicesType && field.CanSet() {
				field.Set(reflect.ValueOf(indices))
				return true
			}
		}
		for i := range v.NumField() {
			field := v.Field(i)
			if field.CanSet() || field.CanAddr() {
				target := field
				if !target.CanSet() && target.Kind() != reflect.Pointer {
					continue
				}
				if setIndicesField(target, indices, depth+1) {
					return true
				}
			}
		}
	case reflect.Slice, reflect.Array:
		for i := range v.Len() {
			if setIndicesField(v.Index(i), indices, depth+1) {
				return true
			}
		}
	}
	return false
}

func hasCommandKind(commands []Command, kind CommandKind) bool {
	for _, cmd := range commands {
		if cmd.Kind == kind {
			return true
		}
	}
	return false
}

// TestDiffCommandsIndicesEquivalence proves DiffCommands agrees with the
// provenJSONEqual fast path on MeshVertices.Indices: identical indices
// emit no model replacement, different indices emit SetModels.
func TestDiffCommandsIndicesEquivalence(t *testing.T) {
	indices := []uint32{0, 1, 2, 2, 1, 0}
	different := []uint32{0, 1, 2, 2, 1, 3}

	previous := sceneWithIndices(t, indices)
	same := sceneWithIndices(t, append([]uint32(nil), indices...))
	changed := sceneWithIndices(t, different)

	if hasCommandKind(DiffCommands(previous, same), CommandSetModels) {
		t.Fatalf("DiffCommands with identical Indices emitted %v; want no model replacement", CommandSetModels)
	}
	if !hasCommandKind(DiffCommands(previous, changed), CommandSetModels) {
		t.Fatalf("DiffCommands with different Indices did not emit %v", CommandSetModels)
	}
	// Equivalence in the other direction: swapping operands changes nothing.
	if hasCommandKind(DiffCommands(same, previous), CommandSetModels) {
		t.Fatalf("DiffCommands(same, previous) emitted %v; want none", CommandSetModels)
	}
	if !hasCommandKind(DiffCommands(changed, previous), CommandSetModels) {
		t.Fatalf("DiffCommands(changed, previous) did not emit %v", CommandSetModels)
	}
}
