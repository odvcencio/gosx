package scene

import (
	"maps"
	"slices"
)

// VisualLook is a declarative, interpolatable description of how a scene
// should look: environment lighting, named lights, built-in post-effect
// parameters, custom post-effect uniforms and per-node uniforms.
//
// Zero fields mean "leave unchanged" for lights (empty colour strings and
// nil pointers), while a non-nil Environment replaces the base environment
// wholesale. Maps are always iterated in sorted key order so that
// TransitionCommands is deterministic.

// LightLook overrides selected channels of the light with the matching ID.
// Colour fields map onto the light's own colours: Color is the primary
// (sky) colour, GroundColor only applies to HemisphereLight.
type LightLook struct {
	Color       string
	GroundColor string
	Intensity   *float64
	Position    *Vector3
	Direction   *Vector3
	Range       *float64
}

// VisualLook describes a complete look layered over a base Props.
type VisualLook struct {
	// Environment, when non-nil, replaces Props.Environment.
	Environment *Environment
	// Lights overrides lights by node ID.
	Lights map[string]LightLook
	// PostParams sets built-in post-effect parameters by effect kind
	// (PostEffectKindBloom, PostEffectKindTonemap, ...), each a map of
	// camelCase parameter names ("threshold", "exposure", ...) to floats.
	PostParams map[string]map[string]float64
	// PostUniforms sets CustomPost uniforms by CustomPost Name.
	PostUniforms map[string]map[string]any
	// MaterialUniforms sets CustomMaterial uniforms by owning node ID
	// (a Mesh, InstancedMesh or Points node).
	MaterialUniforms map[string]map[string]any
	// ObjectUniforms sets per-node uniforms by node ID.
	ObjectUniforms map[string]map[string]any
}

func vlCloneFloat64(p *float64) *float64 {
	if p == nil {
		return nil
	}
	v := *p
	return &v
}

func vlCloneVector3(p *Vector3) *Vector3 {
	if p == nil {
		return nil
	}
	v := *p
	return &v
}

func vlCloneFloatMap(m map[string]float64) map[string]float64 {
	if m == nil {
		return nil
	}
	out := make(map[string]float64, len(m))
	for _, k := range slices.Sorted(maps.Keys(m)) {
		out[k] = m[k]
	}
	return out
}

func vlCloneAnyMap(m map[string]any) map[string]any {
	if m == nil {
		return nil
	}
	out := make(map[string]any, len(m))
	for _, k := range slices.Sorted(maps.Keys(m)) {
		out[k] = vlCloneAny(m[k])
	}
	return out
}

func vlCloneAny(v any) any {
	switch x := v.(type) {
	case nil:
		return nil
	case map[string]any:
		return vlCloneAnyMap(x)
	case map[string]float64:
		return vlCloneFloatMap(x)
	case []any:
		out := make([]any, len(x))
		for i, e := range x {
			out[i] = vlCloneAny(e)
		}
		return out
	case []float64:
		return append([]float64(nil), x...)
	case []float32:
		return append([]float32(nil), x...)
	case []string:
		return append([]string(nil), x...)
	case [3]float64:
		return x
	case [4]float64:
		return x
	case Vector3:
		return x
	case *Vector3:
		return vlCloneVector3(x)
	default:
		return v
	}
}

func vlCloneLightLook(l LightLook) LightLook {
	return LightLook{
		Color:       l.Color,
		GroundColor: l.GroundColor,
		Intensity:   vlCloneFloat64(l.Intensity),
		Position:    vlCloneVector3(l.Position),
		Direction:   vlCloneVector3(l.Direction),
		Range:       vlCloneFloat64(l.Range),
	}
}

func vlCloneEnvironment(e *Environment) *Environment {
	if e == nil {
		return nil
	}
	c := *e
	return &c
}

func vlCloneUniformSets(m map[string]map[string]any) map[string]map[string]any {
	if m == nil {
		return nil
	}
	out := make(map[string]map[string]any, len(m))
	for _, k := range slices.Sorted(maps.Keys(m)) {
		out[k] = vlCloneAnyMap(m[k])
	}
	return out
}

func vlCloneVisualLook(look VisualLook) VisualLook {
	out := VisualLook{
		Environment:      vlCloneEnvironment(look.Environment),
		PostUniforms:     vlCloneUniformSets(look.PostUniforms),
		MaterialUniforms: vlCloneUniformSets(look.MaterialUniforms),
		ObjectUniforms:   vlCloneUniformSets(look.ObjectUniforms),
	}
	if look.Lights != nil {
		out.Lights = make(map[string]LightLook, len(look.Lights))
		for _, k := range slices.Sorted(maps.Keys(look.Lights)) {
			out.Lights[k] = vlCloneLightLook(look.Lights[k])
		}
	}
	if look.PostParams != nil {
		out.PostParams = make(map[string]map[string]float64, len(look.PostParams))
		for _, k := range slices.Sorted(maps.Keys(look.PostParams)) {
			out.PostParams[k] = vlCloneFloatMap(look.PostParams[k])
		}
	}
	return out
}

// --- cloning of Props -------------------------------------------------------

func vlCloneMaterial(m Material) Material {
	switch v := m.(type) {
	case *CustomMaterial:
		if v == nil {
			return v
		}
		c := *v
		c.Uniforms = vlCloneAnyMap(v.Uniforms)
		return &c
	case CustomMaterial:
		c := v
		c.Uniforms = vlCloneAnyMap(v.Uniforms)
		return c
	default:
		return m
	}
}

func vlCloneCustomMaterial(m *CustomMaterial) *CustomMaterial {
	if m == nil {
		return nil
	}
	c := *m
	c.Uniforms = vlCloneAnyMap(m.Uniforms)
	return &c
}

func vlCloneNode(n Node) Node {
	switch v := n.(type) {
	case *DirectionalLight:
		if v == nil {
			return v
		}
		c := *v
		return &c
	case DirectionalLight:
		return v
	case *PointLight:
		if v == nil {
			return v
		}
		c := *v
		return &c
	case PointLight:
		return v
	case *SpotLight:
		if v == nil {
			return v
		}
		c := *v
		return &c
	case SpotLight:
		return v
	case *AmbientLight:
		if v == nil {
			return v
		}
		c := *v
		return &c
	case AmbientLight:
		return v
	case *HemisphereLight:
		if v == nil {
			return v
		}
		c := *v
		return &c
	case HemisphereLight:
		return v
	case *Mesh:
		if v == nil {
			return v
		}
		c := *v
		c.Material = vlCloneMaterial(v.Material)
		return &c
	case Mesh:
		c := v
		c.Material = vlCloneMaterial(v.Material)
		return c
	case *InstancedMesh:
		if v == nil {
			return v
		}
		c := *v
		c.Material = vlCloneMaterial(v.Material)
		return &c
	case InstancedMesh:
		c := v
		c.Material = vlCloneMaterial(v.Material)
		return c
	case *Points:
		if v == nil {
			return v
		}
		c := *v
		c.Material = vlCloneCustomMaterial(v.Material)
		return &c
	case Points:
		c := v
		c.Material = vlCloneCustomMaterial(v.Material)
		return c
	case *Group:
		if v == nil {
			return v
		}
		c := *v
		c.Children = vlCloneNodes(v.Children)
		return &c
	case Group:
		c := v
		c.Children = vlCloneNodes(v.Children)
		return c
	default:
		return n
	}
}

func vlCloneNodes(nodes []Node) []Node {
	if nodes == nil {
		return nil
	}
	out := make([]Node, len(nodes))
	for i, n := range nodes {
		out[i] = vlCloneNode(n)
	}
	return out
}

func vlClonePostEffect(e PostEffect) PostEffect {
	switch v := e.(type) {
	case *CustomPost:
		if v == nil {
			return v
		}
		c := *v
		c.Uniforms = vlCloneAnyMap(v.Uniforms)
		return &c
	case CustomPost:
		c := v
		c.Uniforms = vlCloneAnyMap(v.Uniforms)
		return c
	case *Bloom:
		if v == nil {
			return v
		}
		c := *v
		return &c
	case Bloom:
		return v
	case *Tonemap:
		if v == nil {
			return v
		}
		c := *v
		return &c
	case Tonemap:
		return v
	case *DOF:
		if v == nil {
			return v
		}
		c := *v
		return &c
	case DOF:
		return v
	case *Vignette:
		if v == nil {
			return v
		}
		c := *v
		return &c
	case Vignette:
		return v
	case *ColorGrade:
		if v == nil {
			return v
		}
		c := *v
		return &c
	case ColorGrade:
		return v
	case *SSAO:
		if v == nil {
			return v
		}
		c := *v
		return &c
	case SSAO:
		return v
	case *Sharpen:
		if v == nil {
			return v
		}
		c := *v
		return &c
	case Sharpen:
		return v
	case *ContactShadows:
		if v == nil {
			return v
		}
		c := *v
		return &c
	case ContactShadows:
		return v
	default:
		return e
	}
}

func vlCloneProps(base Props) Props {
	out := base
	out.Graph.Nodes = vlCloneNodes(base.Graph.Nodes)
	if base.PostFX.Effects != nil {
		effects := make([]PostEffect, len(base.PostFX.Effects))
		for i, e := range base.PostFX.Effects {
			effects[i] = vlClonePostEffect(e)
		}
		out.PostFX.Effects = effects
	}
	return out
}

