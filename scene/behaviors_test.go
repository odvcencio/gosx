package scene

import (
	"math"
	"testing"
)

func TestW40CreativeFloatBehaviorReturnsLoopingGroupAndClip(t *testing.T) {
	child := Mesh{ID: "float-child", Geometry: BoxGeometry{Width: 1, Height: 1, Depth: 1}}
	group, clip := FloatBehavior("float-parent", child, FloatOptions{Position: Vec3(1, 2, 3), Amplitude: .4, Period: 2.5, Phase: .3})
	if len(group.Children) != 1 || group.ID != "float-parent" || group.Position != Vec3(1, 2, 3) {
		t.Fatalf("float group lost its child or authored pose: %#v", group)
	}
	assertCreativeClip(t, clip, "translation", 2.5)
	if len(clip.Channels[0].Times) < 5 || clip.Channels[0].Values[1] == clip.Channels[0].Values[4] {
		t.Fatalf("float clip does not oscillate: %#v", clip.Channels[0])
	}
	assertCreativeLower(t, group)
}

func TestW40CreativeSpinAndOrbitBehaviorsLower(t *testing.T) {
	child := Mesh{ID: "animated-child", Geometry: SphereGeometry{Segments: 12}}
	spinGroup, spinClip := Spin("spin-parent", child, SpinOptions{Period: 4})
	assertCreativeClip(t, spinClip, "rotation", 4)
	if len(spinClip.Channels[0].Values) < 4*5 {
		t.Fatalf("spin should sample a full rotation: %#v", spinClip.Channels[0])
	}
	assertCreativeLower(t, spinGroup)

	orbitGroup, orbitClip := OrbitAround("orbit-parent", child, OrbitOptions{Center: Vec3(3, 2, -1), Radius: 2, Period: 6})
	assertCreativeClip(t, orbitClip, "translation", 6)
	if orbitClip.Channels[0].Values[0] != 2 || orbitClip.Channels[0].Values[2] != 0 {
		t.Fatalf("orbit did not begin on the expected circular path: %#v", orbitClip.Channels[0])
	}
	assertCreativeLower(t, orbitGroup)
}

func TestW40CreativePulseEmissivePreservesMaterialAndAnimations(t *testing.T) {
	mesh := Mesh{
		ID: "pulse-mesh", Geometry: SphereGeometry{}, Material: StandardMaterial{Color: "#ffffff", Emissive: .25},
		MaterialAnims: []MaterialUniformAnim{{Uniform: "roughness", Arity: 1}},
	}
	pulsed := PulseEmissive(mesh, PulseOptions{Amplitude: 1.2, Frequency: 2})
	if len(pulsed.MaterialAnims) != 2 || pulsed.MaterialAnims[0].Uniform != "roughness" {
		t.Fatalf("pulse discarded existing material animation: %#v", pulsed.MaterialAnims)
	}
	anim := pulsed.MaterialAnims[1]
	if anim.Uniform != "emissive" || anim.Oscillator == nil || anim.Oscillator.Base[0] != .25 || anim.Oscillator.Amplitude[0] != 1.2 || anim.Oscillator.Freq[0] != 2 {
		t.Fatalf("unexpected emissive oscillator: %#v", anim)
	}
	assertCreativeLower(t, pulsed)
}

func TestW40CreativeHeroTextSparklesAndGroundHelpersLower(t *testing.T) {
	hero := HeroText("GoSX", HeroTextOptions{Position: Vec3(0, 2, 0), Color: "#fefefe"})
	if hero.ID != "hero-text" || hero.Align != "center" || hero.Font == "" {
		t.Fatalf("hero text defaults missing: %#v", hero)
	}
	assertCreativeLower(t, hero)

	particles := Sparkles(SparklesOptions{ID: "stars", Count: 64, Radius: 2, Seed: 19})
	if particles.Count != 64 || len(particles.Positions) != 64 || particles.BlendMode != BlendAdditive {
		t.Fatalf("sparkle field not initialized: %#v", particles)
	}
	for i, position := range particles.Positions {
		if math.Abs(math.Sqrt(position.X*position.X+position.Y*position.Y+position.Z*position.Z)-2) > 1e-9 {
			t.Fatalf("sparkle %d is not on the authored sphere: %#v", i, position)
		}
	}
	if repeat := Sparkles(SparklesOptions{ID: "stars", Count: 64, Radius: 2, Seed: 19}); repeat.Positions[0] != particles.Positions[0] {
		t.Fatal("sparkle placement is not deterministic")
	}
	assertCreativeLower(t, particles)

	shadow := ContactShadow(ContactShadowOptions{ID: "shadow", Width: 5, Depth: 4, Opacity: .3})
	floor := MirrorFloor(MirrorFloorOptions{ID: "mirror", Width: 10, Depth: 10})
	if !shadow.ReceiveShadow || !floor.ReceiveShadow {
		t.Fatal("ground helpers should receive shadows")
	}
	assertCreativeLower(t, shadow, floor)
}

func TestW40CreativeLightRigsLowerForEveryPreset(t *testing.T) {
	for _, preset := range []LightRigPreset{LightRigStudio, LightRigSunset, LightRigNeon, "unknown"} {
		t.Run(string(preset), func(t *testing.T) {
			var nodes []Node
			for _, item := range LightRig(preset) {
				node, ok := item.(Node)
				if !ok {
					t.Fatalf("light rig item does not implement Node: %T", item)
				}
				nodes = append(nodes, node)
			}
			if len(nodes) < 3 {
				t.Fatalf("light rig is incomplete: %#v", nodes)
			}
			assertCreativeLower(t, nodes...)
		})
	}
}

func TestCreativePresentationSpeedIsFiniteClampedAndDeterministic(t *testing.T) {
	if got := creativePresentationSpeed(1.25); got != 1.25 || got != creativePresentationSpeed(1.25) {
		t.Fatalf("presentation speed is not stable: %g", got)
	}
	for _, test := range []struct {
		input float64
		want  float64
	}{{math.NaN(), .72}, {math.Inf(1), .72}, {-2, .1}, {20, 4}} {
		if got := creativePresentationSpeed(test.input); got != test.want {
			t.Errorf("creativePresentationSpeed(%g) = %g, want %g", test.input, got, test.want)
		}
	}
}

func assertCreativeClip(t *testing.T, clip AnimationClip, property string, duration float64) {
	t.Helper()
	if clip.Name == "" || clip.Duration != duration || len(clip.Channels) != 1 {
		t.Fatalf("invalid animation clip: %#v", clip)
	}
	channel := clip.Channels[0]
	if channel.TargetNode != 0 || channel.Property != property || channel.Interpolation != "LINEAR" || len(channel.Times) < 2 {
		t.Fatalf("invalid animation channel: %#v", channel)
	}
	for i, at := range channel.Times {
		if math.IsNaN(at) || math.IsInf(at, 0) || (i > 0 && at <= channel.Times[i-1]) {
			t.Fatalf("invalid or non-monotonic animation times: %#v", channel.Times)
		}
	}
	if channel.Times[len(channel.Times)-1] != duration {
		t.Fatalf("clip does not reach its duration: %#v", channel.Times)
	}
	for _, value := range channel.Values {
		if math.IsNaN(value) || math.IsInf(value, 0) {
			t.Fatalf("non-finite animation value: %#v", channel.Values)
		}
	}
}

func assertCreativeLower(t *testing.T, nodes ...Node) {
	t.Helper()
	ir := Props{Graph: NewGraph(nodes...)}.CanonicalIR()
	if err := ir.Validate(); err != nil {
		t.Fatalf("creative helper failed to lower to valid scene IR: %v", err)
	}
}
