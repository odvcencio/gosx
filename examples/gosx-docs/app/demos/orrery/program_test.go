package docs

import (
	"encoding/json"
	"math"
	"reflect"
	"testing"

	"m31labs.dev/gosx/scene"
	"m31labs.dev/gosx/scene/geom"
	"m31labs.dev/gosx/scene/preview"
)

// TestLodestarMeridianStaysWithinDeclaredBudgets pins the render and animation
// budgets the page advertises. The overlay copy must never promise more than
// this program declares.
func TestLodestarMeridianStaysWithinDeclaredBudgets(t *testing.T) {
	props := LodestarMeridianProgram()
	if len(props.Graph.Nodes) != orreryNodeBudget {
		t.Fatalf("node count = %d, want %d", len(props.Graph.Nodes), orreryNodeBudget)
	}
	key, ok := props.Graph.Nodes[0].(scene.DirectionalLight)
	if !ok || !key.CastShadow || key.ShadowSize != 1024 {
		t.Error("the Orrery key must cast shadows with a 1024px map")
	}
	if props.MaxFPS != 60 || props.MaxDevicePixelRatio != 1.5 || props.MaxPixels != orreryMaxPixels {
		t.Errorf("render budget = fps %.0f, dpr %.1f, pixels %d", props.MaxFPS, props.MaxDevicePixelRatio, props.MaxPixels)
	}
	if props.PostFX.MaxPixels != orreryMaxPixels || props.Shadows.MaxPixels != scene.ShadowMaxPixels1024 {
		t.Errorf("postfx/shadow caps = %d/%d", props.PostFX.MaxPixels, props.Shadows.MaxPixels)
	}
	if props.Stats == nil || !*props.Stats {
		t.Error("live renderer telemetry must be enabled")
	}
	if props.AdaptiveTargetFrameMS != 16.7 || props.AdaptiveQuality == nil || !*props.AdaptiveQuality {
		t.Error("adaptive 16.7ms quality governor must be enabled")
	}
	for _, node := range props.Graph.Nodes {
		points, ok := node.(scene.Points)
		if !ok {
			continue
		}
		if points.Count > orreryStarCount || len(points.Positions) != points.Count {
			t.Errorf("starfield count = %d with %d positions, budget %d", points.Count, len(points.Positions), orreryStarCount)
		}
	}
}

// TestLodestarMeridianHasAStableWorldInventory pins the full node inventory in
// declaration order. Animation channels address nodes by index, so this order
// is load-bearing choreography state, not presentation detail.
func TestLodestarMeridianHasAStableWorldInventory(t *testing.T) {
	props := LodestarMeridianProgram()
	want := []string{
		"orrery-key",
		"orrery-heart-light",
		"orrery-horizon",
		"orrery-dais-base",
		"orrery-dais-step",
		"orrery-ecliptic-ring",
		"orrery-heart",
		"orrery-heart-halo",
		"orrery-armillary-alpha",
		"orrery-armillary-beta",
		"orrery-armillary-gamma",
		"orrery-planet-cinder",
		"orrery-planet-porcelain",
		"orrery-planet-verdigris",
		"orrery-transit-moon",
		"orrery-starfield",
		"orrery-dial",
		"clip:meridian-procession",
	}
	got := make([]string, 0, len(props.Graph.Nodes))
	for _, node := range props.Graph.Nodes {
		got = append(got, orreryNodeID(node))
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("stable world node IDs = %#v", got)
	}
	if props.Controls != scene.ControlOrbit || props.AutoRotate == nil || *props.AutoRotate || props.FillHeight == nil || !*props.FillHeight {
		t.Fatal("the meridian must stay user-directed orbit inside a bounded fill-height stage")
	}
	if props.ControlMinDistance != 8.5 || props.ControlMaxDistance != 20 {
		t.Fatalf("orbit bounds = %.1f..%.1f, want 8.5..20", props.ControlMinDistance, props.ControlMaxDistance)
	}
}

func orreryNodeID(node scene.Node) string {
	switch node := node.(type) {
	case scene.DirectionalLight:
		return node.ID
	case scene.PointLight:
		return node.ID
	case scene.HemisphereLight:
		return node.ID
	case scene.Mesh:
		return node.ID
	case scene.InstancedMesh:
		return node.ID
	case scene.Points:
		return node.ID
	case scene.AnimationClip:
		return "clip:" + node.Name
	default:
		return ""
	}
}

func lodestarMeridianMeshIndex(t *testing.T, props scene.Props) map[string]int {
	t.Helper()
	index := make(map[string]int, len(props.Graph.Nodes))
	for i, node := range props.Graph.Nodes {
		if mesh, ok := node.(scene.Mesh); ok && mesh.ID != "" {
			index[mesh.ID] = i
		}
	}
	return index
}

// TestLodestarMeridianChoreographyIsStableAndDeterministic proves the demo's
// core claim: one named clip with stable channel targets, closed planetary
// orbits, a transit whose light cues land on the same key instant, and a
// byte-stable wire payload across builds.
func TestLodestarMeridianChoreographyIsStableAndDeterministic(t *testing.T) {
	props := LodestarMeridianProgram()
	ir := props.SceneIR()
	if len(ir.Animations) != 1 {
		t.Fatalf("animations = %d clips, want exactly the demonstration cycle", len(ir.Animations))
	}
	clip := ir.Animations[0]
	if clip.Name != "meridian-procession" || clip.Duration != orreryCycleSeconds {
		t.Fatalf("clip identity = %q@%.1fs", clip.Name, clip.Duration)
	}
	if len(clip.Channels) != 4 {
		t.Fatalf("channels = %d, want 4 (three planets + transit moon)", len(clip.Channels))
	}

	meshIndex := lodestarMeridianMeshIndex(t, props)
	type orbitExpectation struct {
		nodeID               string
		radius               float64
		keys                 int
		samplesPerRevolution int
		revolutions          int
	}
	expectations := []orbitExpectation{
		{nodeID: "orrery-planet-cinder", radius: orreryCinderRadius, keys: 65, samplesPerRevolution: 16, revolutions: 4},
		{nodeID: "orrery-planet-porcelain", radius: orreryPorcelainRadius, keys: 49, samplesPerRevolution: 16, revolutions: 3},
		{nodeID: "orrery-planet-verdigris", radius: orreryVerdigrisRadius, keys: 41, samplesPerRevolution: 20, revolutions: 2},
	}
	for i, want := range expectations {
		channel := clip.Channels[i]
		if got := channel.TargetNode; got != meshIndex[want.nodeID] {
			t.Errorf("%s targets node %d, want stable index %d", want.nodeID, got, meshIndex[want.nodeID])
		}
		if got := channel.TargetID; got != want.nodeID {
			t.Errorf("%s TargetID = %q, want the stable lowering-resolved ID", want.nodeID, got)
		}
		if channel.Property != "translation" || channel.Interpolation != "LINEAR" {
			t.Errorf("%s channel = %q/%q, want LINEAR translation", want.nodeID, channel.Property, channel.Interpolation)
		}
		if len(channel.Times) != want.keys || len(channel.Values) != 3*want.keys {
			t.Fatalf("%s keys = %d/%d floats, want %d keys", want.nodeID, len(channel.Times), len(channel.Values), want.keys)
		}
		for k := 1; k < len(channel.Times); k++ {
			if channel.Times[k] <= channel.Times[k-1] {
				t.Fatalf("%s key times not strictly increasing at %d", want.nodeID, k)
			}
		}
		if channel.Times[0] != 0 || channel.Times[len(channel.Times)-1] != orreryCycleSeconds {
			t.Fatalf("%s cycle bounds = %.2f..%.2f", want.nodeID, channel.Times[0], channel.Times[len(channel.Times)-1])
		}
		first := channel.Values[0:3]
		last := channel.Values[len(channel.Values)-3:]
		if !reflect.DeepEqual(first, last) {
			t.Errorf("%s loop does not close: first %v last %v", want.nodeID, first, last)
		}
		// Channel values are composed by the shared runtime as offsets from
		// the planet's authored pose, so compose them back before checking
		// the rendered orbit.
		parkX, parkY, parkZ := lodestarMeridianPlanetPark(want.nodeID)
		for k := 0; k < len(channel.Times); k++ {
			x := parkX + channel.Values[3*k]
			y := parkY + channel.Values[3*k+1]
			z := parkZ + channel.Values[3*k+2]
			if math.Abs(y-orreryHeartY) > 1e-9 {
				t.Errorf("%s key %d left the ecliptic plane (y=%.6f)", want.nodeID, k, y)
			}
			if got := math.Sqrt(x*x + z*z); math.Abs(got-want.radius) > 1e-9 {
				t.Errorf("%s key %d drifted off its ring radius (%.6f, want %.6f)", want.nodeID, k, got, want.radius)
			}
		}
		_ = want.samplesPerRevolution
	}

	moon := clip.Channels[3]
	if got := moon.TargetNode; got != meshIndex["orrery-transit-moon"] {
		t.Errorf("transit moon targets node %d, want stable index %d", got, meshIndex["orrery-transit-moon"])
	}
	origin := props.Graph.Nodes[moon.TargetNode].(scene.Mesh).Position
	mid := -1
	for i, ts := range moon.Times {
		if ts == orreryTransitMid {
			mid = i
		}
	}
	if mid < 0 || !reflect.DeepEqual(moon.Values[:3], moon.Values[len(moon.Values)-3:]) {
		t.Fatal("moon must complete a closed orbit with an exact transit key")
	}
	x := origin.X + moon.Values[3*mid]
	y := origin.Y + moon.Values[3*mid+1] - orreryHeartY
	z := origin.Z + moon.Values[3*mid+2]
	eye := props.Camera.Position
	if math.Abs(x) > 1e-9 || z <= 0 || math.Abs(y*eye.Z-z*(eye.Y-orreryHeartY)) > 1e-9 {
		t.Errorf("moon misses the eye-to-heart ray at transit: (%.3f, %.3f, %.3f)", x, y, z)
	}

	// Light answers alignment on the same beat: the heart flare and halo
	// pulse peak exactly at the moon's mid-transit key.
	nodes := props.Graph.Nodes
	heart, ok := nodes[meshIndex["orrery-heart"]].(scene.Mesh)
	if !ok || len(heart.MaterialAnims) != 1 {
		t.Fatalf("heart material anims missing: %#v", heart)
	}
	flare := heart.MaterialAnims[0]
	halo, ok := nodes[meshIndex["orrery-heart-halo"]].(scene.Mesh)
	if !ok || len(halo.MaterialAnims) != 1 {
		t.Fatalf("halo material anims missing: %#v", halo)
	}
	pulse := halo.MaterialAnims[0]
	for _, track := range []struct {
		name string
		anim scene.MaterialUniformAnim
		peak float64
	}{
		{"heart flare", flare, 3.4},
		{"halo pulse", pulse, 1.7},
	} {
		if track.anim.Uniform != "emissive" || track.anim.Arity != 1 {
			t.Errorf("%s drives wrong uniform %q arity %d", track.name, track.anim.Uniform, track.anim.Arity)
		}
		if !reflect.DeepEqual(track.anim.Times[len(track.anim.Times)-1], orreryCycleSeconds) || track.anim.Values[0] != track.anim.Values[len(track.anim.Values)-1] {
			t.Errorf("%s track does not close its cycle", track.name)
		}
		found := false
		for k, ts := range track.anim.Times {
			if ts == orreryTransitMid {
				found = true
				if track.anim.Values[k] != track.peak {
					t.Errorf("%s peaks at %.2f on the transit beat, want %.2f", track.name, track.anim.Values[k], track.peak)
				}
			}
		}
		if !found {
			t.Errorf("%s has no key pinned to the %.1fs transit beat", track.name, orreryTransitMid)
		}
	}
	if flare.Times[3] != orreryTransitMid || pulse.Times[2] != orreryTransitMid {
		t.Error("flare, halo pulse, and mid-transit keys must share the same instant")
	}

	// Determinism: two independently built programs serialize identically.
	again := LodestarMeridianProgram()
	first, err := json.Marshal(again.SceneIR())
	if err != nil {
		t.Fatalf("marshal IR: %v", err)
	}
	second, err := json.Marshal(ir)
	if err != nil {
		t.Fatalf("marshal IR: %v", err)
	}
	if string(first) != string(second) {
		t.Error("LodestarMeridianProgram is not byte-for-byte deterministic")
	}
}

// TestLodestarMeridianExpandedGeometryStaysWithinDeclaredBudget lowers the
// scene through the CPU preview path and measures the renderer-facing vertex
// payload, mirroring the Blackglass Coast budget proof.
func TestLodestarMeridianExpandedGeometryStaysWithinDeclaredBudget(t *testing.T) {
	props := LodestarMeridianProgram()
	result, err := preview.Render(props, preview.Options{
		Width: 320, Height: 180, Background: props.Background, DisableShadows: true, DisablePostFX: true,
	})
	if err != nil {
		t.Fatalf("lower renderer-facing meridian geometry: %v", err)
	}
	if len(result.Bundle.Points) != 1 {
		t.Fatalf("bundle points layers = %d, want the seeded starfield", len(result.Bundle.Points))
	}
	if len(result.Bundle.Animations) != 1 || len(result.Bundle.Animations[0].Channels) != 4 {
		t.Fatalf("renderer-facing payload lost the procession clip: %#v", result.Bundle.Animations)
	}
	expandedVertices := 0
	for _, mesh := range result.Bundle.InstancedMeshes {
		vertices := geom.DrawVertexCount(geom.Params{
			Kind: mesh.Kind, Size: mesh.Size, Width: mesh.Width, Height: mesh.Height, Depth: mesh.Depth,
			Radius: mesh.Radius, RadiusTop: mesh.RadiusTop, RadiusBottom: mesh.RadiusBottom, Tube: mesh.Tube,
			Segments: mesh.Segments, RadialSegments: mesh.RadialSegments, TubularSegments: mesh.TubularSegments,
		})
		if vertices <= 0 || mesh.InstanceCount <= 0 {
			t.Fatalf("mesh %q has an invalid renderer-facing count: vertices=%d instances=%d", mesh.ID, vertices, mesh.InstanceCount)
		}
		// Single-instance built-ins upload their expanded geometry once.
		expandedVertices += vertices
	}
	t.Logf("expanded renderer-facing vertices = %d of %d", expandedVertices, orreryExpandedVertexBudget)
	if expandedVertices <= 0 || expandedVertices > orreryExpandedVertexBudget {
		t.Fatalf("expanded renderer-facing vertices = %d, budget = %d", expandedVertices, orreryExpandedVertexBudget)
	}
}

// lodestarMeridianPlanetPark returns a planet's authored parking pose so tests
// can compose clip offsets back into world space exactly as the shared runtime
// bundle path does.
func lodestarMeridianPlanetPark(nodeID string) (float64, float64, float64) {
	switch nodeID {
	case "orrery-planet-cinder":
		return orreryCinderRadius, orreryHeartY, 0
	case "orrery-planet-porcelain":
		return -orreryPorcelainRadius, orreryHeartY, 0
	case "orrery-planet-verdigris":
		return 0, orreryHeartY, orreryVerdigrisRadius
	default:
		panic("lodestar meridian: unknown planet park " + nodeID)
	}
}

// TestLodestarMeridianDeclaresItsImageQualityChain pins the v0.60.0 effects the
// page names: motion blur for the orbits, auto exposure for the flare, and TAA
// as the last effect.
func TestLodestarMeridianDeclaresItsImageQualityChain(t *testing.T) {
	props := LodestarMeridianProgram()
	effects := props.PostFX.Effects
	if len(effects) == 0 {
		t.Fatal("no post effects")
	}
	if _, ok := effects[len(effects)-1].(scene.TAA); !ok {
		t.Errorf("last post effect = %T, want scene.TAA", effects[len(effects)-1])
	}
	blur := false
	for _, effect := range effects {
		if _, ok := effect.(scene.MotionBlur); ok {
			blur = true
		}
	}
	if !blur {
		t.Error("orrery should declare scene.MotionBlur")
	}
	if props.Environment.AutoExposure == nil {
		t.Error("orrery should declare Environment.AutoExposure")
	}
}

// TestLodestarMeridianShedsMotionBlurAndTAAFirst keeps both effects on the top
// quality rung only.
func TestLodestarMeridianShedsMotionBlurAndTAAFirst(t *testing.T) {
	ladder := LodestarMeridianProgram().QualityLadder
	if len(ladder) != 3 {
		t.Fatalf("quality ladder has %d rungs, want 3", len(ladder))
	}
	has := func(rung scene.QualityRung, kind string) bool {
		for _, effect := range rung.PostEffects {
			if effect == kind {
				return true
			}
		}
		return false
	}
	if !has(ladder[0], "taa") || !has(ladder[0], "motionBlur") || has(ladder[1], "taa") || has(ladder[1], "motionBlur") || len(ladder[2].PostEffects) != 0 {
		t.Errorf("ladder = %#v", ladder)
	}
}

// Bound each entire linear segment, including the inward sag between keys.
// Rotating a centered ring cannot take it outside its radial interval.
func TestLodestarMeridianClearance(t *testing.T) {
	props := LodestarMeridianProgram()
	nodes := props.Graph.Nodes
	index := lodestarMeridianMeshIndex(t, props)
	mesh := func(id string) scene.Mesh { return nodes[index["orrery-"+id]].(scene.Mesh) }
	step := mesh("dais-step")
	top := step.Position.Y + step.Geometry.(scene.CylinderGeometry).Height/2
	for _, n := range nodes {
		if dial, ok := n.(scene.InstancedMesh); ok {
			if dial.Count != 96 || len(dial.Positions) != dial.Count || len(dial.Scales) != dial.Count || len(dial.Rotations) != dial.Count {
				t.Fatal("dial must have four divisions per second")
			}
			for i, p := range dial.Positions {
				scale := dial.Scales[i]
				if math.Abs(p.Y-scale.Y/2-top) > 1e-9 || math.Hypot(p.X, p.Z)+math.Hypot(scale.X, scale.Z)/2 >= step.Geometry.(scene.CylinderGeometry).RadiusTop {
					t.Fatalf("dial mark %d misses the step", i)
				}
			}
			top = dial.Positions[0].Y + dial.Scales[0].Y/2
		}
	}
	inner := mesh("heart").Geometry.(scene.SphereGeometry).Radius
	clip := props.SceneIR().Animations[0]
	for _, layer := range []struct {
		ring    string
		channel int
	}{
		{"heart-halo", 3}, {"armillary-alpha", 0}, {"armillary-beta", 1},
		{"armillary-gamma", 2}, {"ecliptic-ring", -1},
	} {
		name := layer.ring
		ring := mesh(name)
		g := ring.Geometry.(scene.TorusGeometry)
		rim := (g.Radius - g.Tube) * math.Cos(math.Pi/float64(g.RadialSegments))
		drop := g.Radius
		if ring.Spin == (scene.Euler{}) {
			// A fixed band only descends by the vertical projection of its radius.
			tilt := math.Abs(ring.Rotation.X) + math.Abs(ring.Rotation.Z)
			drop *= math.Sin(math.Min(tilt, math.Pi/2))
		}
		if ring.Position != mesh("heart").Position || ring.Position.Y-drop-g.Tube <= top || rim <= inner {
			t.Fatalf("%s has no clearance from its center, inner neighbor or pedestal", name)
		}
		if layer.channel < 0 {
			break
		}
		inner = g.Radius + g.Tube
		ch := clip.Channels[layer.channel]
		body := nodes[ch.TargetNode].(scene.Mesh)
		radius := body.Geometry.(scene.SphereGeometry).Radius
		var prev [3]float64
		var orbit float64
		for k := range ch.Times {
			v := ch.Values[3*k:]
			p := [3]float64{body.Position.X + v[0], body.Position.Y + v[1] - orreryHeartY, body.Position.Z + v[2]}
			r := math.Sqrt(p[0]*p[0] + p[1]*p[1] + p[2]*p[2])
			if k == 0 {
				orbit = r
			} else {
				// Equal endpoint radii put the closest point at the chord midpoint.
				if math.Abs(r-orbit) > 1e-9 {
					t.Fatalf("%s changes orbital radius at key %d", body.ID, k)
				}
				x, y, z := (prev[0]+p[0])/2, (prev[1]+p[1])/2, (prev[2]+p[2])/2
				if math.Sqrt(x*x+y*y+z*z)-radius <= g.Radius+g.Tube {
					t.Fatalf("%s crosses %s on segment %d", body.ID, name, k)
				}
			}
			inner = max(inner, r+radius)
			prev = p
		}
	}
}
