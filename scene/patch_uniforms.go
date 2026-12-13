package scene

import (
	"fmt"
	"maps"
	"math"
	"reflect"
	"slices"
	"strings"
)

// UniformTargetKind identifies a patchable target for PatchUniformsCommand.
type UniformTargetKind string

const (
	UniformTargetObject           UniformTargetKind = "object"
	UniformTargetMaterial         UniformTargetKind = "material"
	UniformTargetModel            UniformTargetKind = "model"
	UniformTargetInstancedMesh    UniformTargetKind = "instancedMesh"
	UniformTargetInstancedGLB     UniformTargetKind = "instancedGLB"
	UniformTargetPoints           UniformTargetKind = "points"
	UniformTargetComputeParticles UniformTargetKind = "computeParticles"
	UniformTargetPost             UniformTargetKind = "post"
)

// UniformPatch patches uniform values on one existing target in place.
type UniformPatch struct {
	Target     UniformTargetKind `json:"target"`
	ID         string            `json:"id"`
	Attachment string            `json:"attachment,omitempty"`
	Uniforms   map[string]any    `json:"uniforms"`
}

func knownUniformTarget(t UniformTargetKind) bool {
	switch t {
	case UniformTargetObject, UniformTargetMaterial, UniformTargetModel, UniformTargetInstancedMesh, UniformTargetInstancedGLB, UniformTargetPoints, UniformTargetComputeParticles, UniformTargetPost:
		return true
	}
	return false
}

func normalizeUniformValue(v any) (any, error) {
	if v == nil {
		return nil, fmt.Errorf("value is nil")
	}
	switch x := v.(type) {
	case *Vector3:
		if x == nil {
			return nil, fmt.Errorf("vector3 pointer is nil")
		}
		return normalizeUniformValue([]float64{x.X, x.Y, x.Z})
	case Vector3:
		return normalizeUniformValue([]float64{x.X, x.Y, x.Z})
	case *Euler:
		if x == nil {
			return nil, fmt.Errorf("euler pointer is nil")
		}
		return normalizeUniformValue([]float64{x.X, x.Y, x.Z})
	case Euler:
		return normalizeUniformValue([]float64{x.X, x.Y, x.Z})
	case bool, string:
		return x, nil
	case float32:
		f := float64(x)
		if math.IsNaN(f) || math.IsInf(f, 0) {
			return nil, fmt.Errorf("number %v is not finite", v)
		}
		return x, nil
	case float64:
		if math.IsNaN(x) || math.IsInf(x, 0) {
			return nil, fmt.Errorf("number %v is not finite", v)
		}
		return x, nil
	case []float64:
		out := make([]float64, len(x))
		for i, e := range x {
			if math.IsNaN(e) || math.IsInf(e, 0) {
				return nil, fmt.Errorf("element %d (%v) is not finite", i, e)
			}
			out[i] = e
		}
		return out, nil
	case []float32:
		out := make([]float32, len(x))
		for i, e := range x {
			if math.IsNaN(float64(e)) || math.IsInf(float64(e), 0) {
				return nil, fmt.Errorf("element %d (%v) is not finite", i, e)
			}
			out[i] = e
		}
		return out, nil
	case []any:
		out := make([]any, len(x))
		for i, e := range x {
			n, err := normalizeUniformValue(e)
			if err != nil {
				return nil, fmt.Errorf("element %d: %w", i, err)
			}
			out[i] = n
		}
		return out, nil
	}
	rv := reflect.ValueOf(v)
	switch rv.Kind() {
	case reflect.Int, reflect.Int8, reflect.Int16, reflect.Int32, reflect.Int64,
		reflect.Uint, reflect.Uint8, reflect.Uint16, reflect.Uint32, reflect.Uint64:
		return v, nil
	case reflect.Slice, reflect.Array:
		out := make([]any, rv.Len())
		for i := 0; i < rv.Len(); i++ {
			n, err := normalizeUniformValue(rv.Index(i).Interface())
			if err != nil {
				return nil, fmt.Errorf("element %d: %w", i, err)
			}
			out[i] = n
		}
		return out, nil
	default:
		return nil, fmt.Errorf("unsupported type %T", v)
	}
}

// PatchUniformsCommand patches uniform values in place without rebuilding
// compiled shader pipelines or geometry buffers.
func PatchUniformsCommand(patches []UniformPatch) (Command, error) {
	if len(patches) == 0 {
		return Command{}, fmt.Errorf("scene: uniform patches: at least one patch is required")
	}
	normalized := make([]UniformPatch, 0, len(patches))
	for i, p := range patches {
		if !knownUniformTarget(p.Target) {
			return Command{}, fmt.Errorf("scene: uniform patch %d: unknown target %q", i, string(p.Target))
		}
		id := strings.TrimSpace(p.ID)
		if id == "" {
			return Command{}, fmt.Errorf("scene: uniform patch %d (%s): id is required", i, p.Target)
		}
		attachment := strings.TrimSpace(p.Attachment)
		if p.Target == UniformTargetModel {
			if attachment == "" {
				return Command{}, fmt.Errorf("scene: uniform patch %d (model %q): attachment is required", i, id)
			}
		} else if attachment != "" {
			return Command{}, fmt.Errorf("scene: uniform patch %d (%s %q): attachment is only allowed for model targets, got %q", i, p.Target, id, attachment)
		}
		if len(p.Uniforms) == 0 {
			return Command{}, fmt.Errorf("scene: uniform patch %d (%s %q): uniforms must be non-empty", i, p.Target, id)
		}
		uniforms := make(map[string]any, len(p.Uniforms))
		for _, key := range slices.Sorted(maps.Keys(p.Uniforms)) {
			val := p.Uniforms[key]
			if strings.TrimSpace(key) == "" {
				return Command{}, fmt.Errorf("scene: uniform patch %d (%s %q): uniform name must be non-empty", i, p.Target, id)
			}
			nv, err := normalizeUniformValue(val)
			if err != nil {
				return Command{}, fmt.Errorf("scene: uniform patch %d (%s %q) uniform %q: %w", i, p.Target, id, key, err)
			}
			uniforms[key] = nv
		}
		normalized = append(normalized, UniformPatch{Target: p.Target, ID: id, Attachment: attachment, Uniforms: uniforms})
	}
	return Command{Kind: CommandPatchUniforms, Data: map[string]any{"patches": normalized}}, nil
}

// PatchObjectUniformsCommand patches uniforms of an object by id.
func PatchObjectUniformsCommand(id string, uniforms map[string]any) (Command, error) {
	return PatchUniformsCommand([]UniformPatch{{Target: UniformTargetObject, ID: id, Uniforms: uniforms}})
}

// PatchMaterialUniformsCommand patches uniforms of a material by id.
func PatchMaterialUniformsCommand(id string, uniforms map[string]any) (Command, error) {
	return PatchUniformsCommand([]UniformPatch{{Target: UniformTargetMaterial, ID: id, Uniforms: uniforms}})
}
