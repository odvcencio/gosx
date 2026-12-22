package scene

import (
	"math"

	"m31labs.dev/gosx/det"
)

// Builder is a chainable authoring helper for the common Scene3D props. It
// keeps pointer-backed flags out of application code while preserving the
// existing Props API at the boundary.
type Builder struct {
	props Props
}

// New creates a scene builder with a useful camera framing and interactive
// orbit controls. Stage presets can further calibrate its environment.
func New() *Builder {
	return &Builder{props: Props{
		Camera: PerspectiveCamera{
			Position: Vec3(4, 3, 6), FOV: 38, Near: 0.1, Far: 1000,
			Orbit: &Orbit{Target: Vec3(0, 0.35, 0), MinDistance: 2.4, MaxDistance: 18, PitchLimit: 1.25},
		},
		Controls: ControlOrbit, ControlTarget: Vec3(0, 0.35, 0),
		Responsive: Bool(true), ControlZoom: Bool(true), ControlRotateSpeed: 0.72,
	}}
}

// Stage applies a calibrated presentation preset.
func (b *Builder) Stage(preset StagePreset) *Builder {
	if b != nil {
		ApplyStagePreset(&b.props, preset)
	}
	return b
}

// Showroom applies the flagship product-showroom stage.
func (b *Builder) Showroom() *Builder { return b.Stage(StageShowroom) }

// HeroShot frames a spherical hero object from a golden-ratio three-quarter view.
// The camera uses the 38-degree presentation lens and orbit limits scale with the
// subject so zooming remains useful without crossing through the object.
func (b *Builder) HeroShot(target Vector3, radius float64) *Builder {
	if b == nil {
		return b
	}
	const fov = 38.0
	const goldenRatio = (1 + 2.23606797749979) / 2
	radius = creativeFiniteClampOr(radius, 1.25, .1, 100)
	distance := radius * goldenRatio / det.Sin(fov*math.Pi/360)
	pitch := det.Atan(1 / goldenRatio)
	horizontal := distance * det.Cos(pitch) / math.Sqrt2
	position := Vec3(target.X+horizontal, target.Y+float64(distance*det.Sin(pitch)), target.Z+horizontal)
	minDistance, maxDistance := float64(distance*.72), float64(distance*1.5)
	b.props.Camera.Position = position
	b.props.Camera.FOV = fov
	if b.props.Camera.Near == 0 {
		b.props.Camera.Near = .1
	}
	if b.props.Camera.Far == 0 {
		b.props.Camera.Far = 1000
	}
	b.props.Camera.Orbit = &Orbit{Target: target, MinDistance: minDistance, MaxDistance: maxDistance, PitchLimit: .8}
	b.props.Controls = ControlOrbit
	b.props.ControlTarget = target
	b.props.ControlMinDistance = minDistance
	b.props.ControlMaxDistance = maxDistance
	b.props.ControlPitchLimit = .8
	b.props.ControlZoom = Bool(true)
	return b
}

// WithStudioSoftboxes installs the calibrated rect softbox and tube rim when no
// application-authored LTC area lights are present.
func (b *Builder) WithStudioSoftboxes() *Builder {
	if b != nil && len(b.props.Environment.AreaLights) == 0 {
		b.props.Environment.AreaLights = studioSoftboxLights()
	}
	return b
}

// WithCinematicPost appends the selected post-processing recipe to the current
// stack, preserving effects installed by a stage or earlier builder calls.
func (b *Builder) WithCinematicPost(preset PostFXPreset) *Builder {
	if b != nil {
		b.props.PostFX.Effects = append(b.props.PostFX.Effects, PostFXEffects(preset)...)
	}
	return b
}

// EnableTurntable selects orbit controls and turns the camera by itself. speed
// sets ControlRotateSpeed (0.1 to 4, default 0.72), which scales both the turn,
// one in 30 seconds at speed 1, and dragging.
func (b *Builder) EnableTurntable(speed float64) *Builder {
	if b != nil {
		b.props.AutoRotate = Bool(true)
		b.props.ControlRotateSpeed = creativePresentationSpeed(speed)
		b.Controls(ControlOrbit)
	}
	return b
}

// Size sets the canvas dimensions in CSS pixels.
func (b *Builder) Size(width, height int) *Builder {
	if b != nil {
		b.props.Width, b.props.Height = width, height
	}
	return b
}

// Background sets the flat background color used when no sky is drawn.
func (b *Builder) Background(hex string) *Builder {
	if b != nil {
		b.props.Background = hex
	}
	return b
}

// CameraAt sets the camera position.
func (b *Builder) CameraAt(x, y, z float64) *Builder {
	if b != nil {
		b.props.Camera.Position = Vec3(x, y, z)
	}
	return b
}

// LookAt sets the orbit target and the camera's control target.
func (b *Builder) LookAt(x, y, z float64) *Builder {
	if b != nil {
		target := Vec3(x, y, z)
		b.props.ControlTarget = target
		if b.props.Camera.Orbit == nil {
			b.props.Camera.Orbit = &Orbit{Target: target}
		} else {
			b.props.Camera.Orbit.Target = target
		}
	}
	return b
}

// FOV sets the perspective camera field of view in degrees.
func (b *Builder) FOV(degrees float64) *Builder {
	if b != nil {
		b.props.Camera.FOV = degrees
	}
	return b
}

// Controls selects the control mode (for example ControlOrbit).
func (b *Builder) Controls(mode string) *Builder {
	if b != nil {
		b.props.Controls = mode
		if mode == ControlOrbit && b.props.Camera.Orbit == nil {
			b.props.Camera.Orbit = &Orbit{Target: b.props.ControlTarget}
		}
	}
	return b
}

// AutoRotate sets Props.AutoRotate without requiring a pointer-to-bool at the
// call site.
func (b *Builder) AutoRotate(on bool) *Builder {
	if b != nil {
		b.props.AutoRotate = Bool(on)
	}
	return b
}

// Add appends typed nodes to the scene graph.
func (b *Builder) Add(nodes ...Node) *Builder {
	if b != nil {
		b.props.Graph.Nodes = append(b.props.Graph.Nodes, nodes...)
	}
	return b
}

// PostFX replaces the post-processing stack with a named preset.
func (b *Builder) PostFX(preset PostFXPreset) *Builder {
	if b != nil {
		b.props.PostFX.Effects = PostFXEffects(preset)
	}
	return b
}

// PostEffects appends post-processing effects to the current stack.
func (b *Builder) PostEffects(effects ...PostEffect) *Builder {
	if b != nil {
		b.props.PostFX.Effects = append(b.props.PostFX.Effects, effects...)
	}
	return b
}

// PreferWebGPU opts into the WebGPU backend when available.
func (b *Builder) PreferWebGPU() *Builder {
	if b != nil {
		b.props.PreferWebGPU = Bool(true)
	}
	return b
}

// Props returns a copy of the current typed properties.
func (b *Builder) Props() Props {
	if b == nil {
		return Props{}
	}
	return cloneBuilderProps(b.props)
}

// Build returns the current typed properties. The builder-owned node/effect
// slices and pointer-backed options are copied for independent use.
func (b *Builder) Build() Props {
	return b.Props()
}

func cloneBuilderProps(props Props) Props {
	clone := props
	clone.Graph.Nodes = append([]Node(nil), props.Graph.Nodes...)
	clone.PostFX.Effects = append([]PostEffect(nil), props.PostFX.Effects...)
	clone.Camera.Orbit = props.Camera.Orbit.clone()
	if props.Environment.Sky != nil {
		sky := *props.Environment.Sky
		clone.Environment.Sky = &sky
	}
	clone.AutoRotate = cloneBool(props.AutoRotate)
	clone.Responsive = cloneBool(props.Responsive)
	clone.FillHeight = cloneBool(props.FillHeight)
	clone.ControlZoom = cloneBool(props.ControlZoom)
	clone.PreferWebGPU = cloneBool(props.PreferWebGPU)
	return clone
}

func cloneBool(value *bool) *bool {
	if value == nil {
		return nil
	}
	copy := *value
	return &copy
}
