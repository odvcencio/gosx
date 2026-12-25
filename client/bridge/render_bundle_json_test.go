package bridge

import (
	"encoding/json"
	"math"
	"reflect"
	"strings"
	"testing"

	rootengine "m31labs.dev/gosx/engine"
)

func TestFrameJSONKeepsZeros(t *testing.T) {
	data, err := MarshalEngineRenderBundle(rootengine.RenderBundle{
		Objects:     []rootengine.RenderObject{{ID: "wire"}},
		MeshObjects: []rootengine.RenderObject{{ID: "box"}},
		Surfaces:    []rootengine.RenderSurface{{ID: "screen"}},
	})
	if err != nil {
		t.Fatal(err)
	}
	bounds := `"bounds":{"minX":0,"minY":0,"minZ":0,"maxX":0,"maxY":0,"maxZ":0}`
	for _, want := range []string{
		`"camera":{"z":0}`,
		`"objects":[{"id":"wire","materialIndex":0,"vertexOffset":0,"vertexCount":0,` + bounds + `}]`,
		`"meshObjects":[{"id":"box","materialIndex":0,"vertexOffset":0,"vertexCount":0,` + bounds + `}]`,
		`"surfaces":[{"id":"screen","materialIndex":0,"vertexCount":0,` + bounds + `}]`,
	} {
		if !strings.Contains(data, want) {
			t.Errorf("the frame lacks %s: %s", want, data)
		}
	}
}

// TestFrameJSONKeepsEveryField fills a bundle, so a field that the frame types lose or
// rename shows.
func TestFrameJSONKeepsEveryField(t *testing.T) {
	var bundle rootengine.RenderBundle
	next := 0
	fillValue(reflect.ValueOf(&bundle).Elem(), &next, 0)
	plain, err := json.Marshal(bundle)
	if err != nil {
		t.Fatal(err)
	}
	framed, err := MarshalEngineRenderBundle(bundle)
	if err != nil {
		t.Fatal(err)
	}
	var want, got map[string]any
	if json.Unmarshal(plain, &want) != nil || json.Unmarshal([]byte(framed), &got) != nil {
		t.Fatal("invalid JSON")
	}
	for name := range want {
		if !reflect.DeepEqual(got[name], want[name]) {
			t.Errorf("%s is %v, want %v", name, got[name], want[name])
		}
	}
	if len(want) < 30 || len(got) != len(want) {
		t.Errorf("the frame has %d fields, the bundle %d", len(got), len(want))
	}
}

func TestFrameJSONRefusesWhatIsNotANumber(t *testing.T) {
	for _, bundle := range []rootengine.RenderBundle{
		{WorldMeshPositions: []float64{1, math.NaN()}},
		{MeshObjects: []rootengine.RenderObject{{DepthFar: math.Inf(1)}}},
		{Camera: rootengine.RenderCamera{Z: math.NaN()}},
	} {
		if text, err := MarshalEngineRenderBundle(bundle); err == nil {
			t.Errorf("no error for %s", text)
		}
	}
}

// fillValue gives every field a value of its own.
func fillValue(v reflect.Value, next *int, depth int) {
	*next++
	switch v.Kind() {
	case reflect.Bool:
		v.SetBool(true)
	case reflect.String:
		v.SetString("s" + strings.Repeat("x", *next%7))
	case reflect.Int, reflect.Int8, reflect.Int16, reflect.Int32, reflect.Int64:
		v.SetInt(int64(*next % 100))
	case reflect.Uint, reflect.Uint8, reflect.Uint16, reflect.Uint32, reflect.Uint64:
		v.SetUint(uint64(*next % 100))
	case reflect.Float32, reflect.Float64:
		v.SetFloat(float64(*next))
	case reflect.Struct:
		for i := range v.NumField() {
			if v.Type().Field(i).IsExported() {
				fillValue(v.Field(i), next, depth+1)
			}
		}
	case reflect.Slice:
		if numbers, ok := v.Addr().Interface().(*[]float64); ok {
			*numbers = []float64{0, math.Copysign(0, -1), 1, 0.1, -0, 0, 1, 0.1, -7, 1e-9, 1e21, 0.1, float64(*next) + 0.3, 123456789012345678, 1e14, -1e15, 1.0 / 3}
			return
		}
		v.Set(reflect.MakeSlice(v.Type(), 1, 1))
		fillValue(v.Index(0), next, depth+1)
	case reflect.Pointer:
		if depth < 8 {
			v.Set(reflect.New(v.Type().Elem()))
			fillValue(v.Elem(), next, depth+1)
		}
	}
}
