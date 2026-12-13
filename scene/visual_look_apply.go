package scene

import (
	"maps"
	"slices"
)

// --- ApplyToProps -----------------------------------------------------------

func vlApplyUniforms(dst, src map[string]any) map[string]any {
	if len(src) == 0 {
		return dst
	}
	if dst == nil {
		dst = make(map[string]any, len(src))
	}
	for _, k := range slices.Sorted(maps.Keys(src)) {
		dst[k] = vlCloneAny(src[k])
	}
	return dst
}

func vlApplyMaterialUniforms(m Material, uniforms map[string]any) Material {
	switch v := m.(type) {
	case *CustomMaterial:
		if v == nil {
			return m
		}
		v.Uniforms = vlApplyUniforms(v.Uniforms, uniforms)
		return v
	case CustomMaterial:
		v.Uniforms = vlApplyUniforms(v.Uniforms, uniforms)
		return v
	default:
		return m
	}
}

func vlApplyLightLook(l LightLook, setColor func(string), setIntensity func(float64)) {
	_ = l
	_ = setColor
	_ = setIntensity
}

// vlApplyToNode applies look patches to an already-cloned node, returning the
// (possibly replaced value-typed) node.
func vlApplyToNode(n Node, look VisualLook) Node {
	switch v := n.(type) {
	case *Group:
		if v == nil {
			return n
		}
		v.Children = vlApplyToNodes(v.Children, look)
		return v
	case Group:
		v.Children = vlApplyToNodes(v.Children, look)
		return v
	case *DirectionalLight:
		if v != nil {
			if l, ok := look.Lights[v.ID]; ok {
				if l.Color != "" {
					v.Color = l.Color
				}
				if l.Intensity != nil {
					v.Intensity = *l.Intensity
				}
				if l.Direction != nil {
					v.Direction = *l.Direction
				}
			}
		}
		return n
	case DirectionalLight:
		if l, ok := look.Lights[v.ID]; ok {
			if l.Color != "" {
				v.Color = l.Color
			}
			if l.Intensity != nil {
				v.Intensity = *l.Intensity
			}
			if l.Direction != nil {
				v.Direction = *l.Direction
			}
		}
		return v
	case *PointLight:
		if v != nil {
			if l, ok := look.Lights[v.ID]; ok {
				if l.Color != "" {
					v.Color = l.Color
				}
				if l.Intensity != nil {
					v.Intensity = *l.Intensity
				}
				if l.Position != nil {
					v.Position = *l.Position
				}
				if l.Range != nil {
					v.Range = *l.Range
				}
			}
		}
		return n
	case PointLight:
		if l, ok := look.Lights[v.ID]; ok {
			if l.Color != "" {
				v.Color = l.Color
			}
			if l.Intensity != nil {
				v.Intensity = *l.Intensity
			}
			if l.Position != nil {
				v.Position = *l.Position
			}
			if l.Range != nil {
				v.Range = *l.Range
			}
		}
		return v
	case *SpotLight:
		if v != nil {
			if l, ok := look.Lights[v.ID]; ok {
				if l.Color != "" {
					v.Color = l.Color
				}
				if l.Intensity != nil {
					v.Intensity = *l.Intensity
				}
				if l.Position != nil {
					v.Position = *l.Position
				}
				if l.Direction != nil {
					v.Direction = *l.Direction
				}
				if l.Range != nil {
					v.Range = *l.Range
				}
			}
		}
		return n
	case SpotLight:
		if l, ok := look.Lights[v.ID]; ok {
			if l.Color != "" {
				v.Color = l.Color
			}
			if l.Intensity != nil {
				v.Intensity = *l.Intensity
			}
			if l.Position != nil {
				v.Position = *l.Position
			}
			if l.Direction != nil {
				v.Direction = *l.Direction
			}
			if l.Range != nil {
				v.Range = *l.Range
			}
		}
		return v
	case *AmbientLight:
		if v != nil {
			if l, ok := look.Lights[v.ID]; ok {
				if l.Color != "" {
					v.Color = l.Color
				}
				if l.Intensity != nil {
					v.Intensity = *l.Intensity
				}
			}
		}
		return n
	case AmbientLight:
		if l, ok := look.Lights[v.ID]; ok {
			if l.Color != "" {
				v.Color = l.Color
			}
			if l.Intensity != nil {
				v.Intensity = *l.Intensity
			}
		}
		return v
	case *HemisphereLight:
		if v != nil {
			if l, ok := look.Lights[v.ID]; ok {
				if l.Color != "" {
					v.SkyColor = l.Color
				}
				if l.GroundColor != "" {
					v.GroundColor = l.GroundColor
				}
				if l.Intensity != nil {
					v.Intensity = *l.Intensity
				}
			}
		}
		return n
	case HemisphereLight:
		if l, ok := look.Lights[v.ID]; ok {
			if l.Color != "" {
				v.SkyColor = l.Color
			}
			if l.GroundColor != "" {
				v.GroundColor = l.GroundColor
			}
			if l.Intensity != nil {
				v.Intensity = *l.Intensity
			}
		}
		return v
	case *Mesh:
		if v != nil {
			if u, ok := look.ObjectUniforms[v.ID]; ok {
				v.Material = vlApplyMaterialUniforms(v.Material, u)
			}
			if u, ok := look.MaterialUniforms[v.ID]; ok {
				v.Material = vlApplyMaterialUniforms(v.Material, u)
			}
		}
		return n
	case Mesh:
		if u, ok := look.ObjectUniforms[v.ID]; ok {
			v.Material = vlApplyMaterialUniforms(v.Material, u)
		}
		if u, ok := look.MaterialUniforms[v.ID]; ok {
			v.Material = vlApplyMaterialUniforms(v.Material, u)
		}
		return v
	case *InstancedMesh:
		if v != nil {
			if u, ok := look.ObjectUniforms[v.ID]; ok {
				v.Material = vlApplyMaterialUniforms(v.Material, u)
			}
			if u, ok := look.MaterialUniforms[v.ID]; ok {
				v.Material = vlApplyMaterialUniforms(v.Material, u)
			}
		}
		return n
	case InstancedMesh:
		if u, ok := look.ObjectUniforms[v.ID]; ok {
			v.Material = vlApplyMaterialUniforms(v.Material, u)
		}
		if u, ok := look.MaterialUniforms[v.ID]; ok {
			v.Material = vlApplyMaterialUniforms(v.Material, u)
		}
		return v
	case *Points:
		if v != nil {
			if u, ok := look.ObjectUniforms[v.ID]; ok && v.Material != nil {
				v.Material.Uniforms = vlApplyUniforms(v.Material.Uniforms, u)
			}
			if u, ok := look.MaterialUniforms[v.ID]; ok && v.Material != nil {
				v.Material.Uniforms = vlApplyUniforms(v.Material.Uniforms, u)
			}
		}
		return n
	case Points:
		if u, ok := look.ObjectUniforms[v.ID]; ok && v.Material != nil {
			v.Material.Uniforms = vlApplyUniforms(v.Material.Uniforms, u)
		}
		if u, ok := look.MaterialUniforms[v.ID]; ok && v.Material != nil {
			v.Material.Uniforms = vlApplyUniforms(v.Material.Uniforms, u)
		}
		return v
	default:
		return n
	}
}

func vlApplyToNodes(nodes []Node, look VisualLook) []Node {
	if nodes == nil {
		return nil
	}
	out := make([]Node, len(nodes))
	for i, n := range nodes {
		out[i] = vlApplyToNode(n, look)
	}
	return out
}

func vlPostParam(params map[string]float64, names ...string) (float32, bool) {
	for _, name := range names {
		if v, ok := params[name]; ok {
			return float32(v), true
		}
	}
	return 0, false
}

func vlApplyPostParams(e PostEffect, params map[string]float64) PostEffect {
	if len(params) == 0 {
		return e
	}
	switch v := e.(type) {
	case *Bloom:
		if v != nil {
			if x, ok := vlPostParam(params, "threshold"); ok {
				v.Threshold = x
			}
			if x, ok := vlPostParam(params, "strength"); ok {
				v.Strength = x
			}
			if x, ok := vlPostParam(params, "radius"); ok {
				v.Radius = x
			}
		}
		return e
	case Bloom:
		if x, ok := vlPostParam(params, "threshold"); ok {
			v.Threshold = x
		}
		if x, ok := vlPostParam(params, "strength"); ok {
			v.Strength = x
		}
		if x, ok := vlPostParam(params, "radius"); ok {
			v.Radius = x
		}
		return v
	case *Tonemap:
		if v != nil {
			if x, ok := vlPostParam(params, "exposure"); ok {
				v.Exposure = x
			}
			if x, ok := vlPostParam(params, "contrast"); ok {
				v.Contrast = x
			}
		}
		return e
	case Tonemap:
		if x, ok := vlPostParam(params, "exposure"); ok {
			v.Exposure = x
		}
		if x, ok := vlPostParam(params, "contrast"); ok {
			v.Contrast = x
		}
		return v
	case *DOF:
		if v != nil {
			if x, ok := vlPostParam(params, "focusDistance", "focus_distance", "FocusDistance"); ok {
				v.FocusDistance = float32(x)
			}
			if x, ok := vlPostParam(params, "aperture"); ok {
				v.Aperture = float32(x)
			}
			if x, ok := vlPostParam(params, "maxBlur", "max_blur", "MaxBlur"); ok {
				v.MaxBlur = float32(x)
			}
		}
		return e
	case DOF:
		if x, ok := vlPostParam(params, "focusDistance", "focus_distance", "FocusDistance"); ok {
			v.FocusDistance = float32(x)
		}
		if x, ok := vlPostParam(params, "aperture"); ok {
			v.Aperture = float32(x)
		}
		if x, ok := vlPostParam(params, "maxBlur", "max_blur", "MaxBlur"); ok {
			v.MaxBlur = float32(x)
		}
		return v
	case *Vignette:
		if v != nil {
			if x, ok := vlPostParam(params, "intensity"); ok {
				v.Intensity = x
			}
		}
		return e
	case Vignette:
		if x, ok := vlPostParam(params, "intensity"); ok {
			v.Intensity = x
		}
		return v
	case *ColorGrade:
		if v != nil {
			if x, ok := vlPostParam(params, "exposure"); ok {
				v.Exposure = x
			}
			if x, ok := vlPostParam(params, "contrast"); ok {
				v.Contrast = x
			}
			if x, ok := vlPostParam(params, "saturation"); ok {
				v.Saturation = x
			}
		}
		return e
	case ColorGrade:
		if x, ok := vlPostParam(params, "exposure"); ok {
			v.Exposure = x
		}
		if x, ok := vlPostParam(params, "contrast"); ok {
			v.Contrast = x
		}
		if x, ok := vlPostParam(params, "saturation"); ok {
			v.Saturation = x
		}
		return v
	case *SSAO:
		if v != nil {
			if x, ok := vlPostParam(params, "radius"); ok {
				v.Radius = x
			}
			if x, ok := vlPostParam(params, "intensity"); ok {
				v.Intensity = x
			}
			if x, ok := vlPostParam(params, "bias"); ok {
				v.Bias = x
			}
		}
		return e
	case SSAO:
		if x, ok := vlPostParam(params, "radius"); ok {
			v.Radius = x
		}
		if x, ok := vlPostParam(params, "intensity"); ok {
			v.Intensity = x
		}
		if x, ok := vlPostParam(params, "bias"); ok {
			v.Bias = x
		}
		return v
	case *Sharpen:
		if v != nil {
			if x, ok := vlPostParam(params, "strength"); ok {
				v.Strength = x
			}
			if x, ok := vlPostParam(params, "clamp"); ok {
				v.Clamp = x
			}
		}
		return e
	case Sharpen:
		if x, ok := vlPostParam(params, "strength"); ok {
			v.Strength = x
		}
		if x, ok := vlPostParam(params, "clamp"); ok {
			v.Clamp = x
		}
		return v
	case *ContactShadows:
		if v != nil {
			if x, ok := vlPostParam(params, "distance"); ok {
				v.Distance = x
			}
			if x, ok := vlPostParam(params, "thickness"); ok {
				v.Thickness = x
			}
			if x, ok := vlPostParam(params, "bias"); ok {
				v.Bias = x
			}
			if x, ok := vlPostParam(params, "intensity"); ok {
				v.Intensity = x
			}
		}
		return e
	case ContactShadows:
		if x, ok := vlPostParam(params, "distance"); ok {
			v.Distance = x
		}
		if x, ok := vlPostParam(params, "thickness"); ok {
			v.Thickness = x
		}
		if x, ok := vlPostParam(params, "bias"); ok {
			v.Bias = x
		}
		if x, ok := vlPostParam(params, "intensity"); ok {
			v.Intensity = x
		}
		return v
	default:
		_ = vlApplyLightLook
		return e
	}
}

func vlPostEffectKind(e PostEffect) (string, bool) {
	switch e.(type) {
	case Bloom, *Bloom:
		return PostEffectKindBloom, true
	case Tonemap, *Tonemap:
		return PostEffectKindTonemap, true
	case DOF, *DOF:
		return PostEffectKindDOF, true
	case Vignette, *Vignette:
		return PostEffectKindVignette, true
	case ColorGrade, *ColorGrade:
		return PostEffectKindColorGrade, true
	case SSAO, *SSAO:
		return PostEffectKindSSAO, true
	case Sharpen, *Sharpen:
		return PostEffectKindSharpen, true
	case ContactShadows, *ContactShadows:
		return PostEffectKindContactShadows, true
	default:
		return "", false
	}
}

func vlApplyPostUniforms(e PostEffect, uniforms map[string]any) PostEffect {
	switch v := e.(type) {
	case *CustomPost:
		if v != nil {
			v.Uniforms = vlApplyUniforms(v.Uniforms, uniforms)
		}
		return e
	case CustomPost:
		v.Uniforms = vlApplyUniforms(v.Uniforms, uniforms)
		return v
	default:
		return e
	}
}

func vlCustomPostName(e PostEffect) (string, bool) {
	switch v := e.(type) {
	case *CustomPost:
		if v == nil {
			return "", false
		}
		return v.Name, true
	case CustomPost:
		return v.Name, true
	default:
		return "", false
	}
}

var vlKnownPostParamKinds = map[string]bool{
	PostEffectKindBloom:          true,
	PostEffectKindTonemap:        true,
	PostEffectKindDOF:            true,
	PostEffectKindVignette:       true,
	PostEffectKindColorGrade:     true,
	PostEffectKindSSAO:           true,
	PostEffectKindSharpen:        true,
	PostEffectKindContactShadows: true,
}

// ApplyToProps returns a copy of base with the look applied. Base is never
// mutated: graph nodes (recursing into Groups), materials, lights and
// post effects are cloned before any patch is written.
func (look VisualLook) ApplyToProps(base Props) Props {
	out := vlCloneProps(base)
	if look.Environment != nil {
		out.Environment = *look.Environment
	}
	out.Graph.Nodes = vlApplyToNodes(out.Graph.Nodes, look)
	for i, e := range out.PostFX.Effects {
		if kind, ok := vlPostEffectKind(e); ok {
			if params, ok := look.PostParams[kind]; ok {
				out.PostFX.Effects[i] = vlApplyPostParams(e, params)
				e = out.PostFX.Effects[i]
			}
		}
		if name, ok := vlCustomPostName(e); ok {
			if uniforms, ok := look.PostUniforms[name]; ok {
				out.PostFX.Effects[i] = vlApplyPostUniforms(e, uniforms)
			}
		}
	}
	return out
}

