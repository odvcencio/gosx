package scene

import (
	"math"
	"strings"

	"m31labs.dev/gosx/det"
)

// FloatOptions configures a gentle, looping vertical float animation.
type FloatOptions struct {
	Position  Vector3
	Amplitude float64 // vertical excursion from Position; defaults to 0.15
	Period    float64 // cycle duration in seconds; defaults to 3
	Phase     float64 // initial cycle phase in radians
}

// SpinOptions configures a continuously looping rotation animation.
type SpinOptions struct {
	Rotation Euler // authored starting rotation
	Speed    Euler // angular velocity in radians per second; defaults to one Y turn per Period
	// Period is the length of the loop in seconds. It defaults to one turn of
	// the fastest Speed axis, or 4 when Speed is zero.
	Period float64
}

// OrbitOptions configures circular motion around Center in the XZ plane.
type OrbitOptions struct {
	Center Vector3
	Radius float64
	Period float64
	Phase  float64
}

// PulseOptions configures the emissive oscillator attached by PulseEmissive.
type PulseOptions struct {
	Base      float64
	Amplitude float64
	Frequency float64
	Phase     float64
}

// HeroTextOptions controls the typography and placement of HeroText.
type HeroTextOptions struct {
	ID       string
	Target   string
	Position Vector3
	Rotation Euler
	Width    float64
	Height   float64
	Font     string
	Color    string
	Align    string
}

// SparklesOptions controls a deterministic spherical particle field.
type SparklesOptions struct {
	ID     string
	Count  int
	Radius float64
	Color  string
	Size   float64
	Seed   int
}

// ContactShadowOptions controls the soft transparent ground plane.
type ContactShadowOptions struct {
	ID       string
	Position Vector3
	Width    float64
	Depth    float64
	// Opacity is the darkness at the centre, 0 to 1. Unset (0) means 0.24;
	// scene.Zero hides the shadow.
	Opacity float64
}

// MirrorFloorOptions controls the polished metallic floor plane.
type MirrorFloorOptions struct {
	ID       string
	Position Vector3
	Width    float64
	Depth    float64
	Color    string
	// Roughness is 0.02 to 1. Unset (0) means 0.06; scene.Zero asks for the
	// smoothest, 0.02.
	Roughness float64
}

// LightRigPreset selects a compact lighting setup for a hero object.
type LightRigPreset string

const (
	LightRigStudio LightRigPreset = "studio"
	LightRigSunset LightRigPreset = "sunset"
	LightRigNeon   LightRigPreset = "neon"
)

// FloatBehavior creates a group and a sinusoidal vertical-translation clip.
// FloatBehavior is named distinctly because scene.Float already allocates a
// *float64 and Go does not support function overloading.
func FloatBehavior(id string, child any, opts FloatOptions) (Group, AnimationClip) {
	amplitude := creativeFiniteAbsOr(opts.Amplitude, .15)
	period := creativePositiveOr(opts.Period, 3)
	phase := creativeFiniteOr(opts.Phase, 0)
	group := Group{ID: id, Position: opts.Position, Children: behaviorChildren(child), animated: true}
	const samples = 8
	channel := AnimationChannel{TargetNode: 0, Property: "translation", Interpolation: "LINEAR"}
	for i := 0; i <= samples; i++ {
		t := period * float64(i) / samples
		y := float64(amplitude * det.Sin(phase+float64(2*math.Pi*float64(i))/samples))
		channel.Times = append(channel.Times, t)
		channel.Values = append(channel.Values, 0, y, 0)
	}
	return group, behaviorClip(id, period, channel)
}

// Spin creates a group and a looping rotation clip, sampling intermediate
// orientations so a complete turn does not collapse to identical endpoints.
func Spin(id string, child any, opts SpinOptions) (Group, AnimationClip) {
	speed := opts.Speed
	fastest := math.Max(math.Abs(speed.X), math.Max(math.Abs(speed.Y), math.Abs(speed.Z)))
	period := creativePositiveOr(opts.Period, creativePositiveOr(2*math.Pi/fastest, 4))
	if speed == (Euler{}) {
		speed.Y = 2 * math.Pi / period
	}
	group := Group{ID: id, Rotation: opts.Rotation, Children: behaviorChildren(child), animated: true}
	// Keys at most an eighth of a turn apart keep the interpolation on the
	// intended way round.
	turns := math.Max(fastest, math.Abs(speed.Y)) * period / (2 * math.Pi)
	samples := int(math.Min(512, math.Max(8, math.Ceil(8*turns-1e-9))))
	channel := AnimationChannel{TargetNode: 0, Property: "rotation", Interpolation: "LINEAR"}
	for i := 0; i <= samples; i++ {
		t := period * float64(i) / float64(samples)
		// The clip turns the group on top of its authored rotation.
		q := eulerQuaternion(Euler{X: float64(speed.X * t), Y: float64(speed.Y * t), Z: float64(speed.Z * t)})
		channel.Times = append(channel.Times, t)
		channel.Values = append(channel.Values, q[0], q[1], q[2], q[3])
	}
	return group, behaviorClip(id, period, channel)
}

// OrbitAround creates a group centered at opts.Center and a circular XZ-plane
// translation clip. The clip has enough samples to avoid polygonal corners.
func OrbitAround(id string, child any, opts OrbitOptions) (Group, AnimationClip) {
	period := creativePositiveOr(opts.Period, 6)
	radius := creativeFiniteAbsOr(opts.Radius, 1)
	phase := creativeFiniteOr(opts.Phase, 0)
	group := Group{ID: id, Position: opts.Center, Children: behaviorChildren(child), animated: true}
	const samples = 16
	channel := AnimationChannel{TargetNode: 0, Property: "translation", Interpolation: "LINEAR"}
	for i := 0; i <= samples; i++ {
		a := phase + float64(2*math.Pi*float64(i))/samples
		channel.Times = append(channel.Times, period*float64(i)/samples)
		channel.Values = append(channel.Values, float64(radius*det.Cos(a)), 0, float64(radius*det.Sin(a)))
	}
	return group, behaviorClip(id, period, channel)
}

// PulseEmissive adds a scalar emissive oscillator to a mesh, preserving any
// existing material animations and material settings.
func PulseEmissive(mesh Mesh, opts PulseOptions) Mesh {
	base := creativeFiniteOr(opts.Base, 0)
	if opts.Base == 0 {
		if material, ok := mesh.Material.(StandardMaterial); ok && material.Emissive != 0 {
			base = material.Emissive
		}
	}
	amplitude := creativeFiniteAbsOr(opts.Amplitude, .8)
	frequency := creativePositiveOr(opts.Frequency, 1.25)
	mesh.MaterialAnims = append(mesh.MaterialAnims, MaterialUniformAnim{
		Uniform: "emissive",
		Arity:   1,
		Loop:    true,
		Oscillator: &MaterialOscillatorAnim{
			Base: []float64{base}, Amplitude: []float64{amplitude},
			Freq: []float64{frequency}, Phase: []float64{creativeFiniteOr(opts.Phase, 0)},
		},
	})
	if mesh.Material == nil {
		mesh.Material = StandardMaterial{Emissive: base}
	}
	return mesh
}

// HeroText creates a validated-by-lowering Text3D title with useful defaults.
func HeroText(text string, opts HeroTextOptions) Text3D {
	id := opts.ID
	if id == "" {
		id = "hero-text"
	}
	width, height := opts.Width, opts.Height
	if width == 0 {
		width = 8
	}
	if height == 0 {
		height = 1.5
	}
	font := opts.Font
	if font == "" {
		font = "700 72px sans-serif"
	}
	color := opts.Color
	if color == "" {
		color = "#ffffff"
	}
	align := opts.Align
	if align == "" {
		align = "center"
	}
	return Text3D{ID: id, Target: opts.Target, Text: text, Position: opts.Position, Rotation: opts.Rotation, Width: width, Height: height, Font: font, Color: color, Align: align}
}

// Sparkles returns deterministic points distributed over a sphere using a
// Fibonacci lattice, avoiding a random seed dependency in scene serialization.
func Sparkles(opts SparklesOptions) Points {
	count := opts.Count
	if count <= 0 {
		count = 48
	}
	if count > 4096 {
		count = 4096
	}
	radius := creativeFiniteAbsOr(opts.Radius, 1.5)
	size := creativePositiveOr(opts.Size, .05)
	color := opts.Color
	if color == "" {
		color = "#ffffff"
	}
	id := opts.ID
	if id == "" {
		id = "sparkles"
	}
	positions := make([]Vector3, count)
	goldenAngle := float64(math.Pi * (3 - math.Sqrt(5)))
	phase := float64(float64(opts.Seed) * goldenAngle)
	for i := range positions {
		y := 1 - float64(2*(float64(i)+.5))/float64(count)
		ring := math.Sqrt(math.Max(0, 1-float64(y*y)))
		a := phase + float64(goldenAngle*float64(i))
		positions[i] = Vec3(float64(float64(radius*ring)*det.Cos(a)), float64(radius*y), float64(float64(radius*ring)*det.Sin(a)))
	}
	return Points{ID: id, Count: count, Positions: positions, Color: color, Style: PointStyleGlow, Size: size, Opacity: 1, BlendMode: BlendAdditive, DepthWrite: false, Attenuation: true}
}

// ContactShadow creates a translucent, shadow-receiving plane with a soft round
// edge, just above the ground. The caller can place it under a hero object with Position.
func ContactShadow(opts ContactShadowOptions) Mesh {
	id := opts.ID
	if id == "" {
		id = "contact-shadow"
	}
	width, depth := creativePositiveOr(opts.Width, 3), creativePositiveOr(opts.Depth, 3)
	opacity := creativeFiniteClampOr(opts.Opacity, .24, 0, 1)
	return Mesh{
		ID: id, Geometry: PlaneGeometry{Width: width, Height: depth},
		Material: StandardMaterial{Color: "#000000", Roughness: 1, Opacity: creativeFloatPtr(opacity), BlendMode: BlendAlpha, Texture: contactShadowTexture},
		Position: opts.Position, ReceiveShadow: true,
	}
}

// contactShadowTexture is a 32x32 PNG, black, 0.99 opaque at the centre pixels and
// clear at the rim of the inscribed circle. It is stored, not encoded, because
// js/wasm builds do not link a PNG encoder.
const contactShadowTexture = "data:image/png;base64," +
	"iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAQAAADZc7J/AAACHUlEQVR42rWVP0gCYRjGnzwvLDk1ChQOERcFEZRwEQcJcbwlWo4W" +
	"wVEEwcVVCBwCJwenBoe2thsaHVoaGlpdXFtcmlqCfkHSH4qMu+5ZXp73eb73+97vvTvpn54tGQrL1DYwiQyYjZ8QloiishRXAsSJ" +
	"ojAmmY3Mu4ppX0nZSisD0kRJmBiZXxYxqGPpAENWeRVVUhmUiPIwNhkLhfGzfYcNp5AWdKiq6mqoCRpEVZgCmRSKne+XeLXvUSVH" +
	"zRo2RydydQpcIgemRiaHYu+7JUJsLUEyr4qOkLtqq6Oe+qBH1IZxyFRQ2CgjX3thcroU61fY8LFa6mqgoUY6ByOiAUyLTANFDqWF" +
	"41P9XRqUZYtHiNpUHWqsqS40AxdEY5g+mWMUZZQHOEIf68fYWIFTOtTp60wTjFfydA08ohnMGZkWihpKG4f5PnURbjlLn5uctEut" +
	"iS6xzXWrO3BL5MFMyHRRNFFmcUTW02kwZ0maU2X1NqcdU8/Tje610BIsiG5gZmQGKByUeRzR9V2EaYnNsNS5rg5Vpmx5jmmpB63A" +
	"A9E9zBWZIYoTlEUcFs63DsQZ1xIddrmyEU3z2PYC46OewCPRAsYjM0LhoizhiK+7sM29Zuhtk6Hpc20zGndH1RXmZ/BEtIS5JnOO" +
	"4hRlGUcCZzAL+D6C7yb6vkbfg+R7lAN4mXy/zgF8UHx/0gL4qAbwWQ/gxxLAry2Qn+ufnhdkUe6t0l0klgAAAABJRU5ErkJggg=="

// MirrorFloor creates a highly metallic floor surface. It is a material-based
// mirror approximation and requires no special renderer extension.
func MirrorFloor(opts MirrorFloorOptions) Mesh {
	id := opts.ID
	if id == "" {
		id = "mirror-floor"
	}
	width, depth := creativePositiveOr(opts.Width, 20), creativePositiveOr(opts.Depth, 20)
	color := opts.Color
	if color == "" {
		color = "#b8c6df"
	}
	roughness := creativeFiniteClampOr(opts.Roughness, .06, .02, 1)
	return Mesh{
		ID: id, Geometry: PlaneGeometry{Width: width, Height: depth},
		Material: StandardMaterial{Color: color, Roughness: roughness, Metalness: .98, Clearcoat: .8, ClearcoatRoughness: .04},
		Position: opts.Position, ReceiveShadow: true,
	}
}

// EnableMirrorFloor enables the planar-reflector chunk and returns the floor
// mesh, which it names as the mirror unless the props already name one.
func EnableMirrorFloor(props *Props, opts MirrorFloorOptions) Mesh {
	floor := MirrorFloor(opts)
	if props != nil {
		if props.Environment.PlanarReflector == nil {
			props.Environment.PlanarReflector = &PlanarReflectorConfig{}
		}
		props.Environment.PlanarReflector.Enabled = true
		if props.Environment.PlanarReflector.MirrorNode == "" {
			props.Environment.PlanarReflector.MirrorNode = floor.ID
		}
	}
	return floor
}

// LightRig returns a balanced three-light arrangement for a named art direction.
// Unknown presets intentionally fall back to the neutral studio setup.
func LightRig(preset LightRigPreset) []any {
	key := LightRigPreset(strings.ToLower(strings.TrimSpace(string(preset))))
	switch key {
	case LightRigSunset:
		return []any{
			AmbientLight{ID: "rig-ambient", Color: "#ffcfab", Intensity: .28},
			DirectionalLight{ID: "rig-key", Color: "#ffd1a1", Intensity: 2.2, Direction: Vec3(-3, -5, -2), CastShadow: true, ShadowSize: 1024},
			RectAreaLight{ID: "rig-fill", Color: "#ef6c73", Intensity: 6, Position: Vec3(4, 2, -1), Direction: Vec3(-1, -1, 0), Width: 4, Height: 3},
		}
	case LightRigNeon:
		return []any{
			AmbientLight{ID: "rig-ambient", Color: "#28305c", Intensity: .2},
			PointLight{ID: "rig-key", Color: "#55ddff", Intensity: 6, Position: Vec3(-3, 2, 2), Range: 12, Decay: 2},
			PointLight{ID: "rig-fill", Color: "#ff36d3", Intensity: 6, Position: Vec3(3, 1, -2), Range: 10, Decay: 2},
		}
	default:
		return []any{
			AmbientLight{ID: "rig-ambient", Color: "#ffffff", Intensity: .35},
			DirectionalLight{ID: "rig-key", Color: "#fff2df", Intensity: 2, Direction: Vec3(-3, -5, -2), CastShadow: true, ShadowSize: 1024},
			RectAreaLight{ID: "rig-fill", Color: "#b9d7ff", Intensity: 6, Position: Vec3(4, 2, 1), Direction: Vec3(-1, -1, 0), Width: 3, Height: 4},
		}
	}
}

func behaviorChildren(child any) []Node {
	if child == nil {
		return nil
	}
	node, ok := child.(Node)
	if !ok {
		panic("scene behavior child must implement Node")
	}
	return []Node{node}
}

func behaviorClip(id string, duration float64, channel AnimationChannel) AnimationClip {
	name := id
	if name == "" {
		name = "behavior"
	}
	return AnimationClip{Name: name, Duration: duration, Channels: []AnimationChannel{channel}}
}

func creativePresentationSpeed(speed float64) float64 {
	return creativeFiniteClampOr(speed, .72, .1, 4)
}

// creativePositiveOr returns a finite positive value or fallback.
func creativePositiveOr(value, fallback float64) float64 {
	if value > 0 && !math.IsInf(value, 0) && !math.IsNaN(value) {
		return value
	}
	return fallback
}

func creativeFiniteOr(value, fallback float64) float64 {
	if !math.IsInf(value, 0) && !math.IsNaN(value) {
		return value
	}
	return fallback
}

func creativeFiniteAbsOr(value, fallback float64) float64 {
	if math.IsInf(value, 0) || math.IsNaN(value) {
		return fallback
	}
	if value < 0 {
		return -value
	}
	if value == 0 {
		return fallback
	}
	return value
}

// creativeFiniteClampOr clamps value to min..max; 0 is "not set" and takes
// fallback.
func creativeFiniteClampOr(value, fallback, min, max float64) float64 {
	if value == 0 || math.IsNaN(value) || math.IsInf(value, 0) {
		return fallback
	}
	return math.Max(min, math.Min(max, value))
}

func creativeFloatPtr(value float64) *float64 { return &value }

// eulerQuaternion returns the [x,y,z,w] quaternion for XYZ Euler angles.
func eulerQuaternion(rotation Euler) [4]float64 {
	cx, sx := det.Cos(rotation.X/2), det.Sin(rotation.X/2)
	cy, sy := det.Cos(rotation.Y/2), det.Sin(rotation.Y/2)
	cz, sz := det.Cos(rotation.Z/2), det.Sin(rotation.Z/2)
	return [4]float64{
		float64(sx*cy*cz) - float64(cx*sy*sz),
		float64(cx*sy*cz) + float64(sx*cy*sz),
		float64(cx*cy*sz) - float64(sx*sy*cz),
		float64(cx*cy*cz) + float64(sx*sy*sz),
	}
}
