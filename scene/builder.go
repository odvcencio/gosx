package scene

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

// AutoRotate enables or disables automatic scene rotation without requiring a
// pointer-to-bool at the call site.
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
