package game

import (
	"bytes"
	"encoding/json"
	"errors"
	"reflect"
	"strconv"
	"testing"
	"time"

	"m31labs.dev/gosx/engine"
	"m31labs.dev/gosx/physics"
	"m31labs.dev/gosx/scene"
	"m31labs.dev/gosx/sim"
)

func TestInputReleaseWaitsForLastBinding(t *testing.T) {
	keyDown := InputEvent{Kind: EventKeyDown, Code: "KeyU", Value: 1}
	keyUp := InputEvent{Kind: EventKeyUp, Code: "KeyU"}
	padDown := InputEvent{Kind: EventGamepad, Code: "button0", Value: 1}
	padUp := InputEvent{Kind: EventGamepad, Code: "button0"}

	in := NewInput(Key("attack", "KeyU"), Button("attack", "button0"))
	in.Apply(keyDown)
	in.Apply(padDown)
	in.EndFrame()
	in.Apply(padUp)
	if !in.Down("attack") || in.Released("attack") {
		t.Fatalf("pad release while key held: %+v", in.Action("attack"))
	}
	in.Apply(keyUp)
	if in.Down("attack") || !in.Released("attack") {
		t.Fatalf("last release should end action: %+v", in.Action("attack"))
	}

	in2 := NewInput(Key("attack", "KeyU"), Button("attack", "button0"))
	in2.Apply(padDown)
	in2.Apply(keyDown)
	in2.EndFrame()
	in2.Apply(keyUp)
	if !in2.Down("attack") || in2.Released("attack") {
		t.Fatalf("key release while pad held: %+v", in2.Action("attack"))
	}
	in2.Apply(padUp)
	if in2.Down("attack") || !in2.Released("attack") {
		t.Fatalf("last release should end action: %+v", in2.Action("attack"))
	}
}

func TestStoreRemovalClearsRetainedPointers(t *testing.T) {
	d := &denseStore[*int]{}
	probe := new(int)
	d.set(1, probe)
	d.set(2, new(int))
	if !d.removeEntity(1) {
		t.Fatal("dense remove failed")
	}
	if d.values[0] != nil {
		t.Fatal("dense dead slot retains removed pointer")
	}
	// Above the compaction threshold the vacated tail must be cleared too.
	d2 := &denseStore[*int]{}
	for i := EntityID(1); i <= 64; i++ {
		d2.set(i, new(int))
	}
	for i := EntityID(1); i <= 32; i++ {
		d2.removeEntity(i)
	}
	if len(d2.values) != 32 {
		t.Fatalf("dense compacted len = %d, want 32", len(d2.values))
	}
	backing := d2.values[:cap(d2.values)]
	for i, v := range backing[32:] {
		if v != nil {
			t.Fatalf("dense backing tail %d retains %v", i, v)
		}
	}

	b := &boxedStore{typ: reflect.TypeOf(probe)}
	b.setAny(1, probe)
	if !b.removeEntity(1) {
		t.Fatal("boxed remove failed")
	}
	if b.values[0] != nil {
		t.Fatal("boxed dead slot retains removed pointer")
	}
	b2 := &boxedStore{typ: reflect.TypeOf(probe)}
	for i := EntityID(1); i <= 64; i++ {
		b2.setAny(i, new(int))
	}
	for i := EntityID(1); i <= 32; i++ {
		b2.removeEntity(i)
	}
	if len(b2.values) != 32 {
		t.Fatalf("boxed compacted len = %d, want 32", len(b2.values))
	}
	backingAny := b2.values[:cap(b2.values)]
	for i, v := range backingAny[32:] {
		if v != nil {
			t.Fatalf("boxed backing tail %d retains %v", i, v)
		}
	}
}

func TestClockFixedStepAndClamp(t *testing.T) {
	clock := NewClock(LoopConfig{
		FixedStep:   10 * time.Millisecond,
		MaxDelta:    25 * time.Millisecond,
		MaxSubsteps: 2,
	})
	frame := clock.Advance(35 * time.Millisecond)
	if frame.Delta != 25*time.Millisecond {
		t.Fatalf("delta should clamp to max delta, got %s", frame.Delta)
	}
	if frame.FixedSteps != 2 {
		t.Fatalf("expected 2 fixed steps, got %d", frame.FixedSteps)
	}
	if frame.Alpha != 0.5 {
		t.Fatalf("expected alpha 0.5, got %f", frame.Alpha)
	}
}

func TestWorldComponentsQueryAndResources(t *testing.T) {
	world := NewWorld()
	entity := world.Spawn(WithName("probe"))
	if entity == InvalidEntity {
		t.Fatal("expected entity")
	}
	if got, ok := world.Entity("probe"); !ok || got != entity {
		t.Fatalf("name lookup = %v %v", got, ok)
	}
	if !SetComponent(world, entity, Transform{Position: Vec3{X: 1}}) {
		t.Fatal("expected component set")
	}
	if !UpdateComponent[Transform](world, entity, func(transform *Transform) {
		transform.Position.Y = 2
	}) {
		t.Fatal("expected component update")
	}
	transform, ok := GetComponent[Transform](world, entity)
	if !ok || transform.Position.X != 1 || transform.Position.Y != 2 {
		t.Fatalf("unexpected transform %#v ok=%v", transform, ok)
	}
	rows := Query[Transform](world)
	if len(rows) != 1 || rows[0].Entity != entity {
		t.Fatalf("unexpected query rows %#v", rows)
	}
	type constants struct{ Gravity float64 }
	SetResource(world, constants{Gravity: 9.81})
	resource, ok := GetResource[constants](world)
	if !ok || resource.Gravity != 9.81 {
		t.Fatalf("unexpected resource %#v ok=%v", resource, ok)
	}
	world.Despawn(entity)
	if _, ok := GetComponent[Transform](world, entity); ok {
		t.Fatal("despawn should remove components")
	}
}

func TestWorldQueryIntoReusesBackingArrayAndOrders(t *testing.T) {
	world := NewWorld()
	first := world.Spawn()
	second := world.Spawn()
	third := world.Spawn()
	SetComponent(world, third, Transform{Position: Vec3{X: 3}})
	SetComponent(world, first, Transform{Position: Vec3{X: 1}})
	SetComponent(world, second, Transform{Position: Vec3{X: 2}})

	base := make([]ComponentRef[Transform], 1, 8)
	basePtr := &base[0]
	rows := QueryInto(world, base[:0])
	if len(rows) != 3 {
		t.Fatalf("expected three rows, got %#v", rows)
	}
	if &rows[0] != basePtr {
		t.Fatal("expected QueryInto to reuse destination backing array")
	}
	if rows[0].Entity != first || rows[1].Entity != second || rows[2].Entity != third {
		t.Fatalf("expected spawn-order rows, got %#v", rows)
	}
	world.Despawn(second)
	rows = QueryInto(world, rows)
	if len(rows) != 2 || rows[0].Entity != first || rows[1].Entity != third {
		t.Fatalf("expected despawned entity to be skipped, got %#v", rows)
	}
}

func TestWorldEntitiesIntoReusesBackingArrayAndOrders(t *testing.T) {
	world := NewWorld()
	first := world.Spawn()
	second := world.Spawn()
	third := world.Spawn()
	world.Despawn(second)

	base := make([]EntityID, 1, 4)
	basePtr := &base[0]
	entities := EntitiesInto(world, base[:0])
	if len(entities) != 2 {
		t.Fatalf("expected two entities, got %#v", entities)
	}
	if &entities[0] != basePtr {
		t.Fatal("expected EntitiesInto to reuse destination backing array")
	}
	if entities[0] != first || entities[1] != third {
		t.Fatalf("expected sorted live entities, got %#v", entities)
	}
}

func TestScratchReusesFrameStorage(t *testing.T) {
	scratch := NewScratch[Vec3](4)
	values := scratch.Append(Vec3{X: 1}, Vec3{X: 2})
	if len(values) != 2 || values[1].X != 2 {
		t.Fatalf("unexpected scratch values %#v", values)
	}
	firstPtr := &values[0]
	scratch.Reset()
	next := scratch.Append(Vec3{X: 3})
	if len(next) != 1 || next[0].X != 3 {
		t.Fatalf("unexpected reset scratch values %#v", next)
	}
	if &next[0] != firstPtr {
		t.Fatal("expected scratch storage to be reused")
	}
	cleared := scratch.Slice(2)
	if len(cleared) != 2 || cleared[0] != (Vec3{}) || cleared[1] != (Vec3{}) {
		t.Fatalf("expected zeroed scratch slice, got %#v", cleared)
	}
}

func TestWorldDuplicateNamesPreferNewestEntity(t *testing.T) {
	world := NewWorld()
	first := world.Spawn(WithName("probe"))
	second := world.Spawn(WithName("probe"))
	if got, ok := world.Entity("probe"); !ok || got != second {
		t.Fatalf("expected newest named entity, got %v ok=%v", got, ok)
	}
	world.Despawn(first)
	if got, ok := world.Entity("probe"); !ok || got != second {
		t.Fatalf("despawning old duplicate should keep newest, got %v ok=%v", got, ok)
	}
}

func TestInputActionEdges(t *testing.T) {
	input := NewInput(Key("jump", "Space"))
	input.Apply(InputEvent{Kind: EventKeyDown, Code: "Space"})
	if !input.Down("jump") || !input.Pressed("jump") {
		t.Fatalf("expected jump down+pressed, got %#v", input.Action("jump"))
	}
	input.EndFrame()
	if !input.Down("jump") || input.Pressed("jump") {
		t.Fatalf("expected held without pressed, got %#v", input.Action("jump"))
	}
	input.Apply(InputEvent{Kind: EventKeyUp, Code: "Space"})
	if input.Down("jump") || !input.Released("jump") {
		t.Fatalf("expected jump released, got %#v", input.Action("jump"))
	}
}

func TestInputPointerButtonBinding(t *testing.T) {
	input := NewInput(PointerButton("attack.primary", "Mouse0"))
	input.Apply(InputEvent{Kind: EventPointerDown, Code: "Mouse0", X: 10, Y: 12})
	if !input.Down("attack.primary") || !input.Pressed("attack.primary") {
		t.Fatalf("expected primary attack down+pressed, got %#v", input.Action("attack.primary"))
	}
	input.EndFrame()
	input.Apply(InputEvent{Kind: EventPointerUp, Code: "Mouse0"})
	if input.Down("attack.primary") || !input.Released("attack.primary") {
		t.Fatalf("expected primary attack released, got %#v", input.Action("attack.primary"))
	}
}

func TestFirstPersonProfileCapabilitiesAndBindings(t *testing.T) {
	profile := FirstPersonProfile()
	if profile.Name != ProfileFirstPerson {
		t.Fatalf("unexpected profile name %q", profile.Name)
	}
	if !hasCapability(profile.Capabilities, engine.CapPointerLock) {
		t.Fatalf("expected pointer lock capability, got %#v", profile.Capabilities)
	}
	if hasCapability(profile.RequiredCapabilities, engine.CapPointerLock) {
		t.Fatalf("pointer lock should be optional for drag-look fallback, got %#v", profile.RequiredCapabilities)
	}
	if len(profile.Bindings) == 0 {
		t.Fatal("expected first-person bindings")
	}
}

func TestRuntimeRunsSystemsPhysicsAndScene(t *testing.T) {
	phys := physics.NewWorld(physics.WorldConfig{FixedTimestep: 1.0 / 60.0, Gravity: physics.Vec3{}})
	body := phys.AddBody(physics.BodyConfig{ID: "ball", Mass: 1, Velocity: physics.Vec3{X: 1}})
	rt := New(Config{
		Physics: phys,
		Systems: []System{
			Func("spawn", PhaseUpdate, func(ctx *Context) error {
				if len(ctx.World.Entities()) == 0 {
					id := ctx.World.Spawn(WithName("sample"))
					SetComponent(ctx.World, id, Transform{Position: Vec3{X: 2}})
				}
				return nil
			}),
			Func("force", PhaseFixedUpdate, func(ctx *Context) error {
				body.ApplyForce(physics.Vec3{X: 1})
				return nil
			}),
			Func("event", PhaseLateUpdate, func(ctx *Context) error {
				ctx.Emit(Event{Type: "late"})
				return nil
			}),
		},
		Scene: func(ctx *Context) scene.Props {
			return scene.Props{
				Width:  320,
				Height: 200,
				Graph: scene.NewGraph(scene.Mesh{
					ID:       "sample",
					Geometry: scene.BoxGeometry{Width: 1, Height: 1, Depth: 1},
					Material: scene.FlatMaterial{Color: "#ffffff"},
				}),
			}
		},
	})
	frame, err := rt.Step(time.Second / 60)
	if err != nil {
		t.Fatal(err)
	}
	if frame.FixedSteps != 1 {
		t.Fatalf("expected one fixed step, got %d", frame.FixedSteps)
	}
	if body.Position.X == 0 {
		t.Fatal("expected physics body to advance")
	}
	if _, ok := rt.World().Entity("sample"); !ok {
		t.Fatal("expected system-created entity")
	}
	if len(rt.Events()) != 1 || rt.Events()[0].Type != "late" {
		t.Fatalf("unexpected events %#v", rt.Events())
	}
	if _, ok := rt.Scene(); !ok {
		t.Fatal("expected latest scene")
	}
}

func TestRuntimePhaseOrderAndFirstError(t *testing.T) {
	updateErr := errors.New("update failed")
	var phases []string
	rt := New(Config{
		FixedStep:   10 * time.Millisecond,
		MaxSubsteps: 4,
		Systems: []System{
			Func("update", PhaseUpdate, func(ctx *Context) error {
				phases = append(phases, string(ctx.Phase))
				return updateErr
			}),
			Func("fixed", PhaseFixedUpdate, func(ctx *Context) error {
				phases = append(phases, "fixed-"+strconv.Itoa(ctx.FixedStep))
				return nil
			}),
			Func("late", PhaseLateUpdate, func(ctx *Context) error {
				phases = append(phases, string(ctx.Phase))
				return errors.New("late failed")
			}),
			Func("render", PhaseRender, func(ctx *Context) error {
				phases = append(phases, string(ctx.Phase))
				return nil
			}),
		},
	})

	frame, err := rt.Step(25 * time.Millisecond)
	if !errors.Is(err, updateErr) {
		t.Fatalf("expected first update error, got %v", err)
	}
	if frame.FixedSteps != 2 || frame.Alpha != 0.5 {
		t.Fatalf("expected two fixed steps and alpha 0.5, got %#v", frame)
	}
	want := []string{"update", "fixed-0", "fixed-1", "late-update", "render"}
	if len(phases) != len(want) {
		t.Fatalf("phase count = %d, want %d: %#v", len(phases), len(want), phases)
	}
	for i := range want {
		if phases[i] != want[i] {
			t.Fatalf("phase[%d] = %q, want %q; all=%#v", i, phases[i], want[i], phases)
		}
	}
}

func TestRuntimeManualPhysicsSkipsAutomaticStep(t *testing.T) {
	phys := physics.NewWorld(physics.WorldConfig{FixedTimestep: 1.0 / 60.0, Gravity: physics.Vec3{}})
	body := phys.AddBody(physics.BodyConfig{Mass: 1, Velocity: physics.Vec3{X: 1}})
	rt := New(Config{
		Physics:       phys,
		ManualPhysics: true,
	})

	frame, err := rt.Step(time.Second / 60)
	if err != nil {
		t.Fatal(err)
	}
	if frame.FixedSteps != 1 {
		t.Fatalf("expected one fixed step, got %d", frame.FixedSteps)
	}
	if body.Position.X != 0 {
		t.Fatalf("manual physics should not auto-step body, got position %#v", body.Position)
	}
}

func TestRuntimeNetworkInputsAreFrameLocalCopies(t *testing.T) {
	payload, err := json.Marshal(InputEvent{Kind: EventActionDown, Action: "fire"})
	if err != nil {
		t.Fatal(err)
	}
	inputs := map[string]sim.Input{"p1": {Data: payload}}
	var seen []byte
	var pressed bool
	rt := New(Config{
		Systems: []System{
			Func("input", PhaseUpdate, func(ctx *Context) error {
				seen = append([]byte(nil), ctx.NetworkInputs["p1"].Data...)
				pressed = ctx.Input.Pressed("fire")
				ctx.NetworkInputs["p1"] = sim.Input{Data: []byte("mutated")}
				return nil
			}),
		},
	})

	rt.ApplyNetworkInputs(inputs)
	payload[0] = 'X'
	if _, err := rt.Step(rt.FixedStep()); err != nil {
		t.Fatal(err)
	}
	if string(seen) == string(payload) || !json.Valid(seen) {
		t.Fatalf("expected frame-local network input copy, got %q after caller mutation %q", seen, payload)
	}
	if !pressed {
		t.Fatal("expected action event from network input to be applied before systems run")
	}
	if got := rt.Frame().Index; got != 1 {
		t.Fatalf("expected frame 1, got %d", got)
	}
}

func TestRuntimeDefaultSnapshotRestoresPhysicsState(t *testing.T) {
	phys := physics.NewWorld(physics.WorldConfig{FixedTimestep: 1.0 / 60.0, Gravity: physics.Vec3{}})
	body := phys.AddBody(physics.BodyConfig{ID: "ball", Mass: 1, Velocity: physics.Vec3{X: 3}})
	rt := New(Config{Physics: phys})

	if _, err := rt.Step(time.Second / 60); err != nil {
		t.Fatal(err)
	}
	snapshot := rt.Snapshot()
	if len(snapshot) == 0 {
		t.Fatal("expected default snapshot")
	}
	firstPosition := body.Position.X
	if firstPosition <= 0 {
		t.Fatalf("expected body to advance before snapshot, got %#v", body.Position)
	}
	if _, err := rt.Step(time.Second / 60); err != nil {
		t.Fatal(err)
	}
	if body.Position.X <= firstPosition {
		t.Fatalf("expected body to advance after second step, got %#v", body.Position)
	}

	rt.Restore(snapshot)
	if got := rt.Frame().Index; got != 1 {
		t.Fatalf("expected restored frame 1, got %d", got)
	}
	if body.Position.X != firstPosition {
		t.Fatalf("expected physics body restore to x=%v, got %#v", firstPosition, body.Position)
	}
}

func TestRuntimeEngineConfigAddsGameCapabilities(t *testing.T) {
	rt := New(Config{
		Name:    "LabRuntime",
		Profile: ScientificProfile(),
		Scene: func(ctx *Context) scene.Props {
			requireWebGL := true
			return scene.Props{
				RequireWebGL: &requireWebGL,
				Graph: scene.NewGraph(scene.Mesh{
					ID:       "probe",
					Geometry: scene.SphereGeometry{Radius: 1},
					Material: scene.StandardMaterial{Color: "#77c6ff"},
				}),
			}
		},
	})
	cfg := rt.EngineConfig()
	if cfg.Name != "LabRuntime" {
		t.Fatalf("expected runtime name, got %q", cfg.Name)
	}
	if cfg.Kind != engine.KindSurface {
		t.Fatalf("expected surface engine, got %q", cfg.Kind)
	}
	if cfg.MountAttrs["data-gosx-game"] != true {
		t.Fatalf("expected game mount attr, got %#v", cfg.MountAttrs)
	}
	if !hasCapability(cfg.Capabilities, engine.CapCompute) {
		t.Fatalf("expected scientific compute capability, got %#v", cfg.Capabilities)
	}
	if !hasCapability(cfg.RequiredCapabilities, engine.CapWebGL) {
		t.Fatalf("expected Scene3D webgl requirement, got %#v", cfg.RequiredCapabilities)
	}
}

func TestWeb3DProfileDeclaresFullStackSceneDefaults(t *testing.T) {
	profile := Web3DProfile()
	if profile.Name != ProfileWeb3D {
		t.Fatalf("expected web3d profile, got %q", profile.Name)
	}
	for _, capability := range []engine.Capability{
		engine.CapWebGL,
		engine.CapWebGL2,
		engine.CapPointer,
		engine.CapFetch,
		engine.CapStorage,
	} {
		if !hasCapability(profile.Capabilities, capability) {
			t.Fatalf("expected web3d capability %q in %#v", capability, profile.Capabilities)
		}
	}
	if hasCapability(profile.Capabilities, engine.CapGamepad) {
		t.Fatalf("web3d profile should not imply gamepad input, got %#v", profile.Capabilities)
	}
	if !hasBinding(profile.Bindings, "inspect") || !hasBinding(profile.Bindings, "camera.left") {
		t.Fatalf("expected web3d inspection/camera bindings, got %#v", profile.Bindings)
	}
}

func TestFightingProfileDeclaresVersusGameDefaults(t *testing.T) {
	profile := FightingProfile()
	if profile.Name != ProfileFighting {
		t.Fatalf("expected fighting profile, got %q", profile.Name)
	}
	if profile.FixedStep != time.Second/60 {
		t.Fatalf("expected 60hz fixed step, got %s", profile.FixedStep)
	}
	if profile.MaxSubsteps != 3 {
		t.Fatalf("expected bounded substeps for fighting profile, got %d", profile.MaxSubsteps)
	}
	for _, capability := range []engine.Capability{
		engine.CapWebGL,
		engine.CapWebGL2,
		engine.CapKeyboard,
		engine.CapGamepad,
		engine.CapAudio,
	} {
		if !hasCapability(profile.Capabilities, capability) {
			t.Fatalf("expected fighting capability %q in %#v", capability, profile.Capabilities)
		}
	}
	if !hasBinding(profile.Bindings, "attack.light_punch") || !hasBinding(profile.Bindings, "guard") {
		t.Fatalf("expected fighting attack/guard bindings, got %#v", profile.Bindings)
	}
}

func TestAssetsConstructorsBatchRegistrationAndPreloads(t *testing.T) {
	assets := NewAssets()
	if err := assets.RegisterAll(
		WithVariant(
			WithPreload(WithContentType(GLB("fighter", "/models/fighter.glb"), "model/gltf-binary")),
			VariantCapabilities(
				VariantBytes(
					VariantCompression(
						VariantQuality(
							VariantContentType(Variant("/models/fighter.meshopt.glb"), "model/gltf-binary"),
							"high",
						),
						"meshopt",
					),
					640_000,
				),
				"webgl2",
				"meshopt",
			),
		),
		Texture("albedo", "/textures/fighter.png"),
		WithMetadata(Audio("hit", "/audio/hit.ogg"), "role", "sfx"),
	); err != nil {
		t.Fatal(err)
	}

	preloads := assets.Preloads()
	if len(preloads) != 1 || preloads[0].ID != "fighter" || preloads[0].ContentType != "model/gltf-binary" {
		t.Fatalf("unexpected preloads %#v", preloads)
	}
	if len(preloads[0].Variants) != 1 || preloads[0].Variants[0].Compression != "meshopt" || preloads[0].Variants[0].RequiredCapabilities[0] != "webgl2" {
		t.Fatalf("unexpected preload variants %#v", preloads[0].Variants)
	}
	textures := assets.ByKind(AssetTexture)
	if len(textures) != 1 || textures[0].ID != "albedo" {
		t.Fatalf("unexpected texture assets %#v", textures)
	}
	audio, ok := assets.Resolve("hit")
	if !ok || audio.Metadata["role"] != "sfx" {
		t.Fatalf("unexpected audio asset %#v ok=%v", audio, ok)
	}
}

func TestAssetVariantSelection(t *testing.T) {
	base := WithVariant(
		WithVariant(Texture("terrain", "/textures/terrain.png"),
			VariantCapabilities(
				VariantCompression(
					VariantContentType(Variant("/textures/terrain.ktx2"), "image/ktx2"),
					"ktx2",
				),
				"webgpu",
				"ktx2",
			),
		),
		VariantCapabilities(
			VariantCompression(
				VariantContentType(Variant("/textures/terrain-basis.ktx2"), "image/ktx2"),
				"basis",
			),
			"webgl2",
			"basis",
		),
	)
	assets := NewAssets()
	if _, err := assets.Register(base); err != nil {
		t.Fatal(err)
	}

	fallback, ok := assets.ResolveFor("terrain", "webgl")
	if !ok || fallback.URI != "/textures/terrain.png" || len(fallback.Variants) != 0 {
		t.Fatalf("expected base fallback without variants, got %#v ok=%v", fallback, ok)
	}
	webgl2, ok := assets.ResolveFor("terrain", "webgl2", "basis")
	if !ok || webgl2.URI != "/textures/terrain-basis.ktx2" || webgl2.ContentType != "image/ktx2" || webgl2.Metadata["compression"] != "basis" {
		t.Fatalf("expected basis variant, got %#v ok=%v", webgl2, ok)
	}
	webgpu := assets.ManifestFor("webgpu", "ktx2")
	if len(webgpu) != 1 || webgpu[0].URI != "/textures/terrain.ktx2" || webgpu[0].Metadata["compression"] != "ktx2" {
		t.Fatalf("expected ktx2 manifest variant, got %#v", webgpu)
	}
}

func TestAssetMustHelpersReturnErrorsInsteadOfPanics(t *testing.T) {
	assets := NewAssets()
	if got, err := assets.MustRegister(AssetRef{}); err == nil || got.ID != "" || got.Kind != "" || got.URI != "" {
		t.Fatalf("MustRegister invalid asset = %#v, %v; want zero error", got, err)
	}
	if err := assets.MustRegisterAll(Texture("", "/textures/fighter.png")); err == nil {
		t.Fatal("MustRegisterAll accepted asset without an id")
	}
}

func TestRuntimeAudioManifestAndEvents(t *testing.T) {
	assets := NewAssets()
	if _, err := assets.Register(
		WithMetadata(
			WithMetadata(
				WithMetadata(WithPreload(Audio("hit", "/audio/hit.ogg")), "bus", "sfx"),
				"volume", "0.75",
			),
			"loop", "true",
		),
	); err != nil {
		t.Fatal(err)
	}
	var emitted []Event
	rt := New(Config{
		Profile: FightingProfile(),
		Assets:  assets,
		Systems: []System{
			Func("audio", PhaseUpdate, func(ctx *Context) error {
				ctx.PlayAudio("hit", AudioAt(Vec3{X: 2, Y: 1.5, Z: -4}, AudioPlayback{
					Volume:        0.5,
					Pan:           -0.25,
					RefDistance:   2,
					MaxDistance:   64,
					RolloffFactor: 0.75,
				}))
				ctx.StopAudio("hit")
				emitted = append(emitted, ctx.Runtime.events...)
				return nil
			}),
		},
	})
	manifest := rt.AudioManifest(AudioBus{ID: "sfx", Volume: 0.8})
	if len(manifest.Clips) != 1 {
		t.Fatalf("expected one audio clip, got %#v", manifest)
	}
	clip := manifest.Clips[0]
	if clip.ID != "hit" || clip.Bus != "sfx" || !clip.Preload || !clip.Loop || clip.Volume != 0.75 {
		t.Fatalf("unexpected clip %#v", clip)
	}
	if len(manifest.Buses) != 1 || manifest.Buses[0].ID != "sfx" {
		t.Fatalf("unexpected buses %#v", manifest.Buses)
	}
	if _, err := rt.Step(time.Second / 60); err != nil {
		t.Fatal(err)
	}
	if len(emitted) != 2 || emitted[0].Type != EventAudioPlay || emitted[1].Type != EventAudioStop {
		t.Fatalf("unexpected audio events %#v", emitted)
	}
	playback, ok := emitted[0].Data.(AudioPlayback)
	if !ok || playback.Position == nil || playback.Position.X != 2 || playback.RefDistance != 2 || playback.MaxDistance != 64 || playback.RolloffFactor != 0.75 {
		t.Fatalf("expected spatial audio playback payload, got %#v", emitted[0].Data)
	}
}

func TestRuntimeEngineConfigCarriesAudioManifest(t *testing.T) {
	assets := NewAssets()
	if _, err := assets.Register(WithPreload(Audio("hit", "/audio/hit.ogg"))); err != nil {
		t.Fatal(err)
	}
	rt := New(Config{
		Profile: FightingProfile(),
		Assets:  assets,
		Scene: func(ctx *Context) scene.Props {
			return scene.Props{
				Graph: scene.NewGraph(scene.Mesh{
					ID:       "arena",
					Geometry: scene.BoxGeometry{Width: 1, Height: 1, Depth: 1},
					Material: scene.FlatMaterial{Color: "#fff"},
				}),
			}
		},
	})
	cfg := rt.EngineConfig()
	if !hasCapability(cfg.Capabilities, engine.CapAudio) {
		t.Fatalf("expected audio capability, got %#v", cfg.Capabilities)
	}
	var props map[string]any
	if err := json.Unmarshal(cfg.Props, &props); err != nil {
		t.Fatal(err)
	}
	audioManifest, ok := props["audio"].(map[string]any)
	if !ok {
		t.Fatalf("expected audio manifest in props, got %#v", props)
	}
	clips, ok := audioManifest["clips"].([]any)
	if !ok || len(clips) != 1 {
		t.Fatalf("expected one audio clip in props, got %#v", audioManifest)
	}
}

func TestPhysicsFromScene(t *testing.T) {
	props := scene.Props{
		Physics: scene.PhysicsWorld{FixedTimestep: 1.0 / 30.0},
		Graph: scene.NewGraph(scene.Mesh{
			ID:       "ball",
			Geometry: scene.SphereGeometry{Radius: 1},
			Material: scene.FlatMaterial{Color: "#fff"},
			RigidBody: &scene.RigidBody3D{
				Mass: 1,
				Colliders: []scene.Collider3D{{
					Shape:  "sphere",
					Radius: 1,
				}},
			},
		}),
	}
	world := PhysicsFromScene(props)
	if world == nil {
		t.Fatal("expected physics world")
	}
	if got := world.FixedTimestep(); got != 1.0/30.0 {
		t.Fatalf("expected fixed timestep 1/30, got %f", got)
	}
	if len(world.Bodies()) != 1 {
		t.Fatalf("expected one body, got %d", len(world.Bodies()))
	}
}

func TestRuntimeRefreshesScenePhysicsWhenDeclarationChanges(t *testing.T) {
	stage := 0
	rt := New(Config{
		Scene: func(ctx *Context) scene.Props {
			id := "crate"
			x := 0.0
			if stage == 1 {
				x = 3
			} else if stage > 1 {
				id = "crate-b"
			}
			return scene.Props{
				Physics: scene.PhysicsWorld{FixedTimestep: 1.0 / 60.0},
				Graph: scene.NewGraph(scene.Mesh{
					ID:       id,
					Position: scene.Vec3(x, 0, 0),
					Geometry: scene.BoxGeometry{Width: 1, Height: 1, Depth: 1},
					Material: scene.FlatMaterial{Color: "#fff"},
					RigidBody: &scene.RigidBody3D{
						Mass: 1,
						Colliders: []scene.Collider3D{{
							Shape:  "box",
							Width:  1,
							Height: 1,
							Depth:  1,
						}},
					},
				}),
			}
		},
	})

	if _, ok := rt.BuildScene(); !ok {
		t.Fatal("expected initial scene")
	}
	first := rt.Physics()
	if first == nil || len(first.Bodies()) != 1 || first.Bodies()[0].ID != "crate" {
		t.Fatalf("expected initial scene physics body crate, got %#v", first)
	}

	stage = 1
	if _, ok := rt.BuildScene(); !ok {
		t.Fatal("expected transform-only refreshed scene")
	}
	if rt.Physics() != first {
		t.Fatal("dynamic body transform changes should not rebuild the scene-derived physics world")
	}

	stage = 2
	if _, ok := rt.BuildScene(); !ok {
		t.Fatal("expected refreshed scene")
	}
	second := rt.Physics()
	if second == nil || len(second.Bodies()) != 1 || second.Bodies()[0].ID != "crate-b" {
		t.Fatalf("expected refreshed scene physics body crate-b, got %#v", second)
	}
	if second == first {
		t.Fatal("expected scene physics world to be rebuilt after declaration change")
	}
}

func TestRuntimeImplementsSimulationAndNetworkInput(t *testing.T) {
	var pressed bool
	rt := New(Config{
		Systems: []System{
			Func("input", PhaseUpdate, func(ctx *Context) error {
				pressed = ctx.Input.Pressed("fire")
				if len(ctx.NetworkInputs) != 1 {
					t.Fatalf("expected one network input, got %#v", ctx.NetworkInputs)
				}
				return nil
			}),
		},
	})
	payload, _ := json.Marshal(InputEvent{Kind: EventActionDown, Action: "fire"})
	rt.Tick(map[string]sim.Input{"p1": {Data: payload}})
	if !pressed {
		t.Fatal("expected fire action to be pressed during tick")
	}
	state := rt.State()
	if len(state) == 0 {
		t.Fatal("expected default state payload")
	}
	var decoded RuntimeState
	if err := json.Unmarshal(state, &decoded); err != nil {
		t.Fatal(err)
	}
	if decoded.Frame != 1 {
		t.Fatalf("expected frame 1, got %d", decoded.Frame)
	}
}

func TestRuntimeRestoreUpdatesPublicFrameState(t *testing.T) {
	rt := New(Config{})
	rt.Restore([]byte(`{"frame":7,"timeSeconds":0.25}`))
	frame := rt.Frame()
	if frame.Index != 7 {
		t.Fatalf("expected restored frame index 7, got %d", frame.Index)
	}
	if frame.Time != 250*time.Millisecond {
		t.Fatalf("expected restored time 250ms, got %s", frame.Time)
	}
	state := rt.State()
	var decoded RuntimeState
	if err := json.Unmarshal(state, &decoded); err != nil {
		t.Fatal(err)
	}
	if decoded.Frame != 7 || decoded.TimeSeconds != 0.25 {
		t.Fatalf("unexpected restored state %#v", decoded)
	}
}

func hasCapability(values []engine.Capability, want engine.Capability) bool {
	for _, value := range values {
		if value == want {
			return true
		}
	}
	return false
}

func hasBinding(bindings []Binding, action string) bool {
	for _, binding := range bindings {
		if binding.Action == action {
			return true
		}
	}
	return false
}

func TestApplyNetworkInputsIsDeterministicAcrossPlayers(t *testing.T) {
	for run := 0; run < 50; run++ {
		inputs := map[string]sim.Input{}
		for _, id := range []string{"p3", "p1", "p5", "p2", "p4"} {
			x := float64(id[1] - '0')
			data, _ := json.Marshal(InputEvent{Kind: EventPointerMove, X: x, Y: x})
			inputs[id] = sim.Input{Data: data}
		}
		rt := New(Config{})
		rt.ApplyNetworkInputs(inputs)
		if x, _ := rt.Input().Pointer(); x != 5 {
			t.Fatalf("run %d: last pointer position should come from p5 (sorted order), got %v", run, x)
		}
	}
}

func TestApplyNetworkInputsOverridesBodyPlayerID(t *testing.T) {
	arrayData, _ := json.Marshal([]InputEvent{
		{Kind: EventPointerMove, PlayerID: "mallory", X: 1},
		{Kind: EventPointerMove, PlayerID: "", X: 2},
	})
	rt := New(Config{})
	rt.ApplyNetworkInputs(map[string]sim.Input{"alice": {Data: arrayData}})
	events := rt.Input().Events()
	if len(events) != 2 {
		t.Fatalf("array path: got %d events, want 2", len(events))
	}
	for i, ev := range events {
		if ev.PlayerID != "alice" {
			t.Errorf("array event %d PlayerID = %q, want alice", i, ev.PlayerID)
		}
	}

	singleData, _ := json.Marshal(InputEvent{Kind: EventPointerMove, PlayerID: "mallory", X: 3})
	rt2 := New(Config{})
	rt2.ApplyNetworkInputs(map[string]sim.Input{"bob": {Data: singleData}})
	events = rt2.Input().Events()
	if len(events) != 1 {
		t.Fatalf("single path: got %d events, want 1", len(events))
	}
	if events[0].PlayerID != "bob" {
		t.Errorf("single event PlayerID = %q, want bob", events[0].PlayerID)
	}
}

func TestSnapshotKeepsNanosecondTimeAfterManyDays(t *testing.T) {
	rt := New(Config{})
	want := 200*24*time.Hour + 123*time.Nanosecond
	rt.clock.restore(9, want)
	rt.frame.Index, rt.frame.Time = 9, want
	snap := rt.Snapshot()
	rt2 := New(Config{})
	rt2.Restore(snap)
	if rt2.Frame().Time != want {
		t.Fatalf("time %v != %v", rt2.Frame().Time, want)
	}
}

func TestRestoreReadsLegacyTimeSeconds(t *testing.T) {
	rt := New(Config{})
	rt.Restore([]byte(`{"frame":4,"timeSeconds":1.5}`))
	if rt.Frame().Time != 1500*time.Millisecond || rt.Frame().Index != 4 {
		t.Fatalf("frame %+v", rt.Frame())
	}
}

func TestGameProfilesDefaultToVsyncDivisorPacing(t *testing.T) {
	read := func(cfg engine.Config) map[string]any {
		t.Helper()
		var props map[string]any
		if err := json.Unmarshal(cfg.Props, &props); err != nil {
			t.Fatal(err)
		}
		return props
	}
	sceneBuilder := func(*Context) scene.Props {
		return scene.Props{Graph: scene.NewGraph(scene.Mesh{ID: "a", Geometry: scene.BoxGeometry{Width: 1, Height: 1, Depth: 1}})}
	}
	for _, profile := range []Profile{InteractiveProfile(), FightingProfile(), FirstPersonProfile()} {
		props := read(New(Config{Profile: profile, Scene: sceneBuilder}).EngineConfig())
		if props["framePacing"] != FramePacingVsyncDivisor {
			t.Errorf("%s: framePacing = %v, want %q", profile.Name, props["framePacing"], FramePacingVsyncDivisor)
		}
	}
	for _, profile := range []Profile{Web3DProfile(), ScientificProfile()} {
		if props := read(New(Config{Profile: profile, Scene: sceneBuilder}).EngineConfig()); props["framePacing"] != nil {
			t.Errorf("%s: framePacing = %v, want the renderer default", profile.Name, props["framePacing"])
		}
	}
	// An authored pacing wins over the profile default.
	authored := New(Config{Scene: func(*Context) scene.Props {
		props := sceneBuilder(nil)
		props.FramePacing = "fixed"
		return props
	}})
	if props := read(authored.EngineConfig()); props["framePacing"] != "fixed" {
		t.Fatalf("authored framePacing = %v, want fixed", props["framePacing"])
	}
}

func TestRuntimeFixedStepInputEdgesNoDropOrDoubleFire(t *testing.T) {
	var fixedPresses, fixedReleases int
	var updatePresses int
	rt := New(Config{
		FixedStep: time.Second / 60,
		Systems: []System{
			Func("update", PhaseUpdate, func(ctx *Context) error {
				if ctx.Input.Pressed("jump") {
					updatePresses++
				}
				return nil
			}),
			Func("fixed", PhaseFixedUpdate, func(ctx *Context) error {
				if ctx.Input.Pressed("jump") {
					fixedPresses++
				}
				if ctx.Input.Released("jump") {
					fixedReleases++
				}
				return nil
			}),
		},
	})
	// 0-step render frame: press happens during half-frame delta, must not be lost before fixed step runs.
	rt.Input().Apply(InputEvent{Kind: EventActionDown, Action: "jump"})
	f0, err := rt.Step(time.Second / 120)
	if err != nil {
		t.Fatal(err)
	}
	if f0.FixedSteps != 0 || updatePresses != 1 || fixedPresses != 0 {
		t.Fatalf("step0 got fixedSteps=%d updatePresses=%d fixedPresses=%d", f0.FixedSteps, updatePresses, fixedPresses)
	}
	// Next frame completes the fixed step: PhaseFixedUpdate must receive the latched press once, PhaseUpdate must not double-see it.
	f1, err := rt.Step(time.Second / 120)
	if err != nil {
		t.Fatal(err)
	}
	if f1.FixedSteps != 1 || updatePresses != 1 || fixedPresses != 1 {
		t.Fatalf("step1 got fixedSteps=%d updatePresses=%d fixedPresses=%d", f1.FixedSteps, updatePresses, fixedPresses)
	}
	// 2-step catch-up frame: release edge must fire exactly once across both fixed steps.
	rt.Input().Apply(InputEvent{Kind: EventActionUp, Action: "jump"})
	f2, err := rt.Step(2 * (time.Second / 60))
	if err != nil {
		t.Fatal(err)
	}
	if f2.FixedSteps != 2 || fixedReleases != 1 {
		t.Fatalf("step2 got fixedSteps=%d fixedReleases=%d, want 2 and 1", f2.FixedSteps, fixedReleases)
	}
}

func TestInputPointerLockDeltaTrackingAndEndFrameReset(t *testing.T) {
	in := NewInput()
	in.Apply(InputEvent{Kind: EventPointerLock, PointerLocked: true})
	if !in.PointerLocked() {
		t.Fatal("expected PointerLocked() to be true after EventPointerLock")
	}
	in.Apply(InputEvent{Kind: EventPointerMove, X: 100, Y: 100, DX: 12.5, DY: -4.5})
	in.Apply(InputEvent{Kind: EventPointerMove, X: 100, Y: 100, DX: -2.5, DY: 1.5})
	dx, dy := in.PointerDelta()
	if dx != 10 || dy != -3 {
		t.Fatalf("PointerDelta() = (%v, %v), want (10, -3)", dx, dy)
	}

	// EndFrame clears deltas while keeping pointer lock active.
	in.EndFrame()
	dx, dy = in.PointerDelta()
	if dx != 0 || dy != 0 {
		t.Fatalf("after EndFrame, PointerDelta() = (%v, %v), want (0, 0)", dx, dy)
	}
	if !in.PointerLocked() {
		t.Fatal("EndFrame must preserve PointerLocked()")
	}

	// Unlocked fallback computes delta from consecutive coordinates when DX/DY are omitted.
	in.SetPointerLocked(false)
	in.Apply(InputEvent{Kind: EventPointerMove, X: 10, Y: 20})
	in.Apply(InputEvent{Kind: EventPointerMove, X: 25, Y: 14})
	dx, dy = in.PointerDelta()
	if dx != 15 || dy != -6 {
		t.Fatalf("unlocked PointerDelta() = (%v, %v), want (15, -6)", dx, dy)
	}
	in.EndFrame()
	if dx, dy = in.PointerDelta(); dx != 0 || dy != 0 {
		t.Fatalf("after second EndFrame, PointerDelta() = (%v, %v), want (0, 0)", dx, dy)
	}
}

func TestRuntimePhysicsSnapshotDefaultsToBinaryGSXPWithJSONOptIn(t *testing.T) {
	phys := physics.NewWorld(physics.WorldConfig{FixedTimestep: 1.0 / 60.0, Gravity: physics.Vec3{}})
	body := phys.AddBody(physics.BodyConfig{ID: "puck", Mass: 1, Velocity: physics.Vec3{X: 6}})
	rt := New(Config{Physics: phys, FixedStep: time.Second / 60})

	if _, err := rt.Step(time.Second / 60); err != nil {
		t.Fatal(err)
	}
	snap := rt.Snapshot()
	if !bytes.HasPrefix(snap, []byte("GSR1")) || !bytes.Contains(snap, []byte("GSXP")) {
		t.Fatalf("expected default binary GSR1+GSXP snapshot, got %q", snap)
	}
	stateBytes := rt.State()
	if !bytes.HasPrefix(stateBytes, []byte("GSR1")) || !bytes.Contains(stateBytes, []byte("GSXP")) {
		t.Fatalf("expected default binary GSR1+GSXP state, got %q", stateBytes)
	}

	wantX := body.Position.X
	if _, err := rt.Step(time.Second / 60); err != nil {
		t.Fatal(err)
	}
	if err := rt.RestoreSnapshot(snap); err != nil {
		t.Fatalf("RestoreSnapshot(binary): %v", err)
	}
	if body.Position.X != wantX {
		t.Fatalf("restored position = %v, want %v", body.Position.X, wantX)
	}

	// Corrupt binary snapshot must fail without mutating runtime or physics state.
	if err := rt.RestoreSnapshot(snap[:12]); err == nil {
		t.Fatal("expected error for truncated binary snapshot")
	}
	if body.Position.X != wantX {
		t.Fatalf("corrupt snapshot mutated body position to %v", body.Position.X)
	}

	// Explicit JSON opt-in via Config.JSONSnapshots and JSONSnapshotCodec().
	rtJSON := New(Config{Physics: phys, FixedStep: time.Second / 60, JSONSnapshots: true})
	var decoded RuntimeState
	if err := json.Unmarshal(rtJSON.Snapshot(), &decoded); err != nil {
		t.Fatalf("JSONSnapshots=true did not emit valid JSON: %v", err)
	}
	if decoded.Physics == nil || len(decoded.Physics.Bodies) != 1 {
		t.Fatalf("expected Physics field in JSON snapshot, got %+v", decoded.Physics)
	}
	rtCodec := New(Config{Physics: phys, FixedStep: time.Second / 60, Snapshot: JSONSnapshotCodec()})
	if err := json.Unmarshal(rtCodec.State(), &decoded); err != nil {
		t.Fatalf("JSONSnapshotCodec().State() did not emit valid JSON: %v", err)
	}
	// JSONSnapshotCodec() must also restore GSR1+GSXP and raw GSXP binary payloads.
	if _, err := rt.Step(time.Second / 60); err != nil {
		t.Fatal(err)
	}
	if err := rtCodec.RestoreSnapshot(snap); err != nil {
		t.Fatalf("JSONSnapshotCodec().RestoreSnapshot(GSR1+GSXP): %v", err)
	}
	if body.Position.X != wantX {
		t.Fatalf("JSONSnapshotCodec() binary restore pos = %v, want %v", body.Position.X, wantX)
	}
	rawGSXP, err := phys.MarshalBinary()
	if err != nil {
		t.Fatal(err)
	}
	if _, err := rt.Step(time.Second / 60); err != nil {
		t.Fatal(err)
	}
	if err := rtCodec.RestoreSnapshot(rawGSXP); err != nil {
		t.Fatalf("JSONSnapshotCodec().RestoreSnapshot(GSXP): %v", err)
	}
	if body.Position.X != wantX {
		t.Fatalf("JSONSnapshotCodec() GSXP restore pos = %v, want %v", body.Position.X, wantX)
	}
}
