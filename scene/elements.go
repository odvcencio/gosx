package scene

import (
	"errors"
	"fmt"
	"strings"
)

// Scene3DProps is the compiler-facing catalog root for composable Scene3D
// elements. A gsx lowering pass can build this value and then call LowerScene3D.
type Scene3DProps struct {
	Camera      IRCamera
	Environment IREnvironment
	Materials   []IRMaterial
	Nodes       []IRNode
	Lights      []IRLight
	PostFX      []IRPostEffect
}

type MeshElementProps struct {
	DoubleSided        *bool
	ID                 string
	MaterialIndex      int
	Transform          IRTransform
	Kind               string
	Src                string
	Size               float64
	Width              float64
	Height             float64
	Depth              float64
	Radius             float64
	RadiusTop          float64
	RadiusBottom       float64
	Tube               float64
	Segments           int
	RadialSegments     int
	TubularSegments    int
	CastShadow         bool
	ReceiveShadow      bool
	Overlay            OverlayMode
	OverlayOrder       int
	OverlayBias        *OverlayDepthBias
	PlanarReflection   *bool
	StaticShadow       bool
	Pickable           *bool
	Visible            *bool
	Static             *bool
	Animation          string
	AnimationSeq       string
	AnimationSpeed     *float64
	AnimationWeight    *float64
	AnimationFadeInMS  *int
	AnimationFadeOutMS *int
	Loop               *bool
}

type PointsElementProps struct {
	ID           string
	Transform    IRTransform
	Count        int
	Positions    []float64
	Sizes        []float64
	Colors       []string
	Color        string
	Style        string
	Size         float64
	MinPixelSize float64
	MaxPixelSize float64
	Opacity      float64
	BlendMode    string
	DepthWrite   *bool
	Attenuation  bool
}

type InstancedMeshElementProps struct {
	DoubleSided     *bool
	ID              string
	MaterialIndex   int
	Count           int
	Kind            string
	Size            float64
	Width           float64
	Height          float64
	Depth           float64
	Radius          float64
	RadiusTop       float64
	RadiusBottom    float64
	Tube            float64
	Segments        int
	RadialSegments  int
	TubularSegments int
	Transforms      []float64
	Colors          []string
	Attributes      map[string][]float64
	CastShadow      bool
	ReceiveShadow   bool
	Overlay         OverlayMode
	OverlayOrder    int
	OverlayBias     *OverlayDepthBias
}

type ComputeParticlesElementProps struct {
	ID       string
	Count    int
	Emitter  IRParticleEmitter
	Forces   []IRParticleForce
	Material IRParticleMaterial
	Bounds   float64
}

type SpriteElementProps struct {
	ID        string
	Transform IRTransform
	Sprite    IRSpriteNode
}

type SplatElementProps struct {
	ID        string
	Transform IRTransform
	Splat     IRSplatNode
}

type LabelElementProps struct {
	ID        string
	Transform IRTransform
	Label     IRLabelNode
}

type HTMLElementProps struct {
	ID        string
	Transform IRTransform
	HTML      IRHTMLNode
}

// LowerScene3D materializes a compiler-built Scene3D catalog into canonical IR.
func LowerScene3D(props Scene3DProps) IR {
	return IR{
		Version:     IRVersion,
		Camera:      props.Camera,
		Environment: props.Environment,
		Materials:   append([]IRMaterial(nil), props.Materials...),
		Lights:      append([]IRLight(nil), props.Lights...),
		Nodes:       append([]IRNode(nil), props.Nodes...),
		PostFX:      append([]IRPostEffect(nil), props.PostFX...),
	}
}

func LowerMesh(props MeshElementProps) IRNode {
	return IRNode{
		Kind:          "mesh",
		ID:            strings.TrimSpace(props.ID),
		MaterialIndex: props.MaterialIndex,
		Transform:     props.Transform,
		Mesh: &IRMeshNode{
			Kind:               strings.TrimSpace(props.Kind),
			Src:                strings.TrimSpace(props.Src),
			Size:               props.Size,
			Width:              props.Width,
			Height:             props.Height,
			Depth:              props.Depth,
			Radius:             props.Radius,
			RadiusTop:          props.RadiusTop,
			RadiusBottom:       props.RadiusBottom,
			Tube:               props.Tube,
			Segments:           props.Segments,
			RadialSegments:     props.RadialSegments,
			TubularSegments:    props.TubularSegments,
			CastShadow:         props.CastShadow,
			ReceiveShadow:      props.ReceiveShadow,
			Overlay:            normalizeOverlay(props.Overlay),
			OverlayOrder:       overlayOrderFor(normalizeOverlay(props.Overlay), props.OverlayOrder),
			OverlayBias:        normalizeOverlayBias(normalizeOverlay(props.Overlay), props.OverlayBias),
			PlanarReflection:   props.PlanarReflection,
			StaticShadow:       props.StaticShadow,
			Pickable:           props.Pickable,
			Visible:            props.Visible,
			Static:             props.Static,
			Animation:          strings.TrimSpace(props.Animation),
			AnimationSeq:       strings.TrimSpace(props.AnimationSeq),
			AnimationSpeed:     nonNegativeFloatPtr(props.AnimationSpeed),
			AnimationWeight:    nonNegativeFloatPtr(props.AnimationWeight),
			AnimationFadeInMS:  nonNegativeIntPtr(props.AnimationFadeInMS),
			AnimationFadeOutMS: nonNegativeIntPtr(props.AnimationFadeOutMS),
			Loop:               props.Loop,
			DoubleSided:        props.DoubleSided,
		},
	}
}

func LowerPoints(props PointsElementProps) IRNode {
	return IRNode{
		Kind:      "points",
		ID:        strings.TrimSpace(props.ID),
		Transform: props.Transform,
		Points: &IRPointsNode{
			Count:        props.Count,
			Positions:    append([]float64(nil), props.Positions...),
			Sizes:        append([]float64(nil), props.Sizes...),
			Colors:       append([]string(nil), props.Colors...),
			Color:        strings.TrimSpace(props.Color),
			Style:        strings.TrimSpace(props.Style),
			Size:         props.Size,
			MinPixelSize: props.MinPixelSize,
			MaxPixelSize: props.MaxPixelSize,
			Opacity:      props.Opacity,
			BlendMode:    strings.TrimSpace(props.BlendMode),
			DepthWrite:   props.DepthWrite,
			Attenuation:  props.Attenuation,
		},
	}
}

func LowerInstancedMesh(props InstancedMeshElementProps) IRNode {
	return IRNode{
		Kind:          "instanced-mesh",
		ID:            strings.TrimSpace(props.ID),
		MaterialIndex: props.MaterialIndex,
		InstancedMesh: &IRInstancedMesh{
			Count:           props.Count,
			Kind:            strings.TrimSpace(props.Kind),
			Size:            props.Size,
			Width:           props.Width,
			Height:          props.Height,
			Depth:           props.Depth,
			Radius:          props.Radius,
			RadiusTop:       props.RadiusTop,
			RadiusBottom:    props.RadiusBottom,
			Tube:            props.Tube,
			Segments:        props.Segments,
			RadialSegments:  props.RadialSegments,
			TubularSegments: props.TubularSegments,
			Transforms:      append([]float64(nil), props.Transforms...),
			Colors:          append([]string(nil), props.Colors...),
			Attributes:      cloneFloat64Slices(props.Attributes),
			CastShadow:      props.CastShadow,
			ReceiveShadow:   props.ReceiveShadow,
			Overlay:         normalizeOverlay(props.Overlay),
			OverlayOrder:    overlayOrderFor(normalizeOverlay(props.Overlay), props.OverlayOrder),
			OverlayBias:     normalizeOverlayBias(normalizeOverlay(props.Overlay), props.OverlayBias),
			DoubleSided:     props.DoubleSided,
		},
	}
}

func LowerComputeParticles(props ComputeParticlesElementProps) IRNode {
	return IRNode{
		Kind:         "compute-particles",
		ID:           strings.TrimSpace(props.ID),
		Capabilities: []string{"compute"},
		Compute: &IRComputeNode{
			Count:    props.Count,
			Emitter:  props.Emitter,
			Forces:   append([]IRParticleForce(nil), props.Forces...),
			Material: props.Material,
			Bounds:   props.Bounds,
		},
	}
}

func LowerSprite(props SpriteElementProps) IRNode {
	return IRNode{
		Kind:      "sprite",
		ID:        strings.TrimSpace(props.ID),
		Transform: props.Transform,
		Sprite:    &props.Sprite,
	}
}

func LowerSplat(props SplatElementProps) IRNode {
	return IRNode{Kind: "splat", ID: strings.TrimSpace(props.ID), Transform: props.Transform, Splat: &props.Splat}
}

func LowerLabel(props LabelElementProps) IRNode {
	return IRNode{
		Kind:      "label",
		ID:        strings.TrimSpace(props.ID),
		Transform: props.Transform,
		Label:     &props.Label,
	}
}

func LowerHTML(props HTMLElementProps) IRNode {
	return IRNode{
		Kind:      "html",
		ID:        strings.TrimSpace(props.ID),
		Transform: props.Transform,
		HTML:      &props.HTML,
	}
}

// ValidateCapabilities enforces compile-time capability gates for lowered IR.
func ValidateCapabilities(ir IR, capabilities []string) error {
	have := map[string]bool{}
	for _, capability := range capabilities {
		capability = strings.ToLower(strings.TrimSpace(capability))
		if capability == "" {
			continue
		}
		have[capability] = true
		if strings.HasPrefix(capability, "webgpu:") || strings.HasPrefix(capability, "webgpu-feature:") {
			have["webgpu"] = true
		}
	}
	for _, node := range ir.Nodes {
		if node.Kind == "compute-particles" && !(have["webgpu"] || have["webgl2"] || have["compute"]) {
			return errors.New("ComputeParticles requires webgpu or webgl2 capability")
		}
		for _, required := range node.Capabilities {
			capability := strings.ToLower(strings.TrimSpace(required))
			if capability == "" || capability == "compute" && (have["webgpu"] || have["webgl2"]) {
				continue
			}
			if !have[capability] {
				id := strings.TrimSpace(node.ID)
				if id == "" {
					id = strings.TrimSpace(node.Kind)
				}
				return fmt.Errorf("Scene3D node %q requires %s capability", id, capability)
			}
		}
	}
	return nil
}
