package hydrate

import (
	"bytes"
	"encoding/json"
	"strings"
	"testing"

	"m31labs.dev/gosx/controller"
	"m31labs.dev/gosx/engine"
)

func TestManifestCreation(t *testing.T) {
	m := NewManifest()
	if m.Version != "0.1.0" {
		t.Errorf("expected version 0.1.0, got %s", m.Version)
	}
	if len(m.Islands) != 0 {
		t.Errorf("expected 0 islands, got %d", len(m.Islands))
	}
}

func TestManifestAddIsland(t *testing.T) {
	m := NewManifest()
	m.Bundles["main"] = BundleRef{Path: "/app.wasm"}

	type props struct {
		Count int `json:"count"`
	}

	id, err := m.AddIsland("Counter", "main", props{Count: 42})
	if err != nil {
		t.Fatalf("AddIsland failed: %v", err)
	}
	if id != "gosx-island-0" {
		t.Errorf("expected gosx-island-0, got %s", id)
	}
	if len(m.Islands) != 1 {
		t.Fatalf("expected 1 island, got %d", len(m.Islands))
	}

	entry := m.Islands[0]
	if entry.Component != "Counter" {
		t.Errorf("expected Counter, got %s", entry.Component)
	}
	if entry.BundleID != "main" {
		t.Errorf("expected main, got %s", entry.BundleID)
	}

	var p props
	if err := json.Unmarshal(entry.Props, &p); err != nil {
		t.Fatalf("unmarshal props: %v", err)
	}
	if p.Count != 42 {
		t.Errorf("expected count 42, got %d", p.Count)
	}
}

func TestManifestAddComputeIsland(t *testing.T) {
	m := NewManifest()
	id, err := m.AddComputeIsland(
		"FightController",
		"main",
		map[string]string{"match": "abc"},
		[]string{"keyboard", "gamepad"},
		[]string{"wasm"},
	)
	if err != nil {
		t.Fatalf("AddComputeIsland failed: %v", err)
	}
	if id != "gosx-compute-0" {
		t.Fatalf("expected gosx-compute-0, got %s", id)
	}
	if len(m.ComputeIslands) != 1 {
		t.Fatalf("expected 1 compute island, got %d", len(m.ComputeIslands))
	}
	entry := m.ComputeIslands[0]
	if entry.Component != "FightController" {
		t.Fatalf("unexpected component: %s", entry.Component)
	}
	if entry.Capabilities[1] != "gamepad" {
		t.Fatalf("unexpected capabilities: %#v", entry.Capabilities)
	}
	if entry.RequiredCapabilities[0] != "wasm" {
		t.Fatalf("unexpected required capabilities: %#v", entry.RequiredCapabilities)
	}
	var props map[string]string
	if err := json.Unmarshal(entry.Props, &props); err != nil {
		t.Fatalf("unmarshal props: %v", err)
	}
	if props["match"] != "abc" {
		t.Fatalf("unexpected props: %#v", props)
	}
}

func TestManifestMarshalIsCompact(t *testing.T) {
	m := NewManifest()
	m.Bundles["main"] = BundleRef{Path: "/app.wasm", Hash: "abc123"}
	m.AddIsland("Counter", "main", map[string]int{"initial": 0})

	data, err := m.Marshal()
	if err != nil {
		t.Fatalf("Marshal failed: %v", err)
	}

	if strings.Contains(string(data), "\n") {
		t.Fatalf("expected compact single-line JSON, got %q", data)
	}
	if strings.Contains(string(data), "  ") {
		t.Fatalf("expected no indentation whitespace, got %q", data)
	}

	var compact bytes.Buffer
	if err := json.Compact(&compact, data); err != nil {
		t.Fatalf("json.Compact rejected Marshal output: %v", err)
	}
	if compact.String() != string(data) {
		t.Fatalf("Marshal output is not already compact:\ngot:  %s\nwant: %s", data, compact.String())
	}
}

func TestManifestMarshal(t *testing.T) {
	m := NewManifest()
	m.Bundles["main"] = BundleRef{Path: "/app.wasm", Hash: "abc123"}
	m.AddIsland("Counter", "main", map[string]int{"initial": 0})

	data, err := m.Marshal()
	if err != nil {
		t.Fatalf("Marshal failed: %v", err)
	}

	m2, err := Unmarshal(data)
	if err != nil {
		t.Fatalf("Unmarshal failed: %v", err)
	}
	if m2.Version != "0.1.0" {
		t.Errorf("expected version 0.1.0, got %s", m2.Version)
	}
	if len(m2.Islands) != 1 {
		t.Errorf("expected 1 island, got %d", len(m2.Islands))
	}
	if m2.Bundles["main"].Hash != "abc123" {
		t.Errorf("expected hash abc123, got %s", m2.Bundles["main"].Hash)
	}
}

func TestMultipleIslands(t *testing.T) {
	m := NewManifest()
	m.Bundles["main"] = BundleRef{Path: "/app.wasm"}

	m.AddIsland("Counter", "main", nil)
	m.AddIsland("FilterBar", "main", nil)
	m.AddIsland("Chart", "main", nil)

	if len(m.Islands) != 3 {
		t.Fatalf("expected 3 islands, got %d", len(m.Islands))
	}
	if m.Islands[0].ID != "gosx-island-0" {
		t.Errorf("expected gosx-island-0, got %s", m.Islands[0].ID)
	}
	if m.Islands[1].ID != "gosx-island-1" {
		t.Errorf("expected gosx-island-1, got %s", m.Islands[1].ID)
	}
	if m.Islands[2].ID != "gosx-island-2" {
		t.Errorf("expected gosx-island-2, got %s", m.Islands[2].ID)
	}
}

func TestManifestRuntimeRef(t *testing.T) {
	m := NewManifest()
	m.Runtime = RuntimeRef{
		Path:        "/gosx/runtime.wasm",
		Hash:        "abc123",
		Size:        2500000,
		Variant:     "full",
		FeatureMask: 31,
	}
	data, err := m.Marshal()
	if err != nil {
		t.Fatalf("marshal: %v", err)
	}
	decoded, err := Unmarshal(data)
	if err != nil {
		t.Fatalf("unmarshal: %v", err)
	}
	if decoded.Runtime.Path != "/gosx/runtime.wasm" {
		t.Fatalf("runtime path: expected /gosx/runtime.wasm, got %s", decoded.Runtime.Path)
	}
	if decoded.Runtime.Hash != "abc123" {
		t.Fatalf("runtime hash: expected abc123, got %s", decoded.Runtime.Hash)
	}
	if decoded.Runtime.Size != 2500000 {
		t.Fatalf("runtime size: expected 2500000, got %d", decoded.Runtime.Size)
	}
	if decoded.Runtime.Variant != "full" || decoded.Runtime.FeatureMask != 31 {
		t.Fatalf("runtime capability metadata: variant=%q mask=%d", decoded.Runtime.Variant, decoded.Runtime.FeatureMask)
	}
}

func TestIslandProgramRef(t *testing.T) {
	m := NewManifest()
	m.Bundles["main"] = BundleRef{Path: "/gosx/runtime.wasm"}
	id, err := m.AddIsland("Counter", "main", map[string]int{"initial": 0})
	if err != nil {
		t.Fatalf("add island: %v", err)
	}
	// Set program ref on the island
	for i := range m.Islands {
		if m.Islands[i].ID == id {
			m.Islands[i].ProgramRef = "/gosx/islands/Counter.json"
			m.Islands[i].ProgramFormat = "json"
			m.Islands[i].ProgramHash = "def456"
		}
	}
	data, err := m.Marshal()
	if err != nil {
		t.Fatalf("marshal: %v", err)
	}
	decoded, err := Unmarshal(data)
	if err != nil {
		t.Fatalf("unmarshal: %v", err)
	}
	if len(decoded.Islands) != 1 {
		t.Fatalf("expected 1 island, got %d", len(decoded.Islands))
	}
	island := decoded.Islands[0]
	if island.ProgramRef != "/gosx/islands/Counter.json" {
		t.Fatalf("program ref: expected /gosx/islands/Counter.json, got %s", island.ProgramRef)
	}
	if island.ProgramFormat != "json" {
		t.Fatalf("format: expected json, got %s", island.ProgramFormat)
	}
	if island.ProgramHash != "def456" {
		t.Fatalf("hash: expected def456, got %s", island.ProgramHash)
	}
}

func TestManifestAddHub(t *testing.T) {
	m := NewManifest()
	id := m.AddHub("presence", "/gosx/hub/presence", []HubBinding{
		{Event: "snapshot", Signal: "$presence"},
		{Event: "memberJoined", Signal: "$presence"},
	})

	if id != "gosx-hub-0" {
		t.Fatalf("expected gosx-hub-0, got %s", id)
	}
	if len(m.Hubs) != 1 {
		t.Fatalf("expected 1 hub, got %d", len(m.Hubs))
	}
	if m.Hubs[0].Bindings[0].Signal != "$presence" {
		t.Fatalf("unexpected binding %#v", m.Hubs[0].Bindings[0])
	}
}

func TestManifestAddControllerRoundTrip(t *testing.T) {
	m := NewManifest()
	id := m.AddController(controller.Config{
		Name: "palette",
		Root: "#app",
		Inputs: []controller.Input{{
			Name:   "theme",
			Signal: "$theme",
			Output: "events",
		}},
		Outputs: []controller.Output{{
			Name:    "events",
			Signal:  "$controller.events",
			Initial: map[string]any{"ready": true},
		}},
		Keys: []controller.KeyBinding{{
			Code:           "KeyK",
			Modifiers:      []string{"meta"},
			Output:         "events",
			PreventDefault: true,
		}},
		Timers: []controller.Timer{{
			Name:    "pulse",
			Output:  "events",
			EveryMS: 250,
		}},
		Resources: []controller.FetchResource{{
			Name:          "settings",
			URL:           "/api/settings",
			Output:        "events",
			RefreshSignal: "$refreshSettings",
		}},
		Storage: &controller.Storage{
			Namespace: "prefs",
			Load: []controller.StorageSlot{{
				Key:    "theme",
				Output: "events",
			}},
			Save: []controller.StorageSlot{{
				Key:    "theme",
				Signal: "$theme",
			}},
		},
	})
	if id != "gosx-controller-0" {
		t.Fatalf("expected gosx-controller-0, got %s", id)
	}
	data, err := m.Marshal()
	if err != nil {
		t.Fatalf("marshal: %v", err)
	}
	decoded, err := Unmarshal(data)
	if err != nil {
		t.Fatalf("unmarshal: %v", err)
	}
	if len(decoded.Controllers) != 1 {
		t.Fatalf("expected 1 controller, got %d", len(decoded.Controllers))
	}
	got := decoded.Controllers[0]
	if got.ID != id || got.Config.Name != "palette" {
		t.Fatalf("unexpected controller entry: %#v", got)
	}
	if got.Config.Keys[0].Modifiers[0] != "meta" {
		t.Fatalf("modifiers did not round trip: %#v", got.Config.Keys[0])
	}
	if got.Config.Resources[0].RefreshSignal != "$refreshSettings" {
		t.Fatalf("resource did not round trip: %#v", got.Config.Resources[0])
	}
	if got.Config.Storage.Load[0].Output != "events" {
		t.Fatalf("storage did not round trip: %#v", got.Config.Storage)
	}
}

func TestHubBindingDirectionRoundTrip(t *testing.T) {
	// Verify that directional limits and Scene3D bindings survive JSON round-trip.
	b := HubBinding{
		Event:          "scene:pick",
		Direction:      "out",
		ThrottleMS:     66,
		SceneMountID:   "tabletop-scene",
		SceneCommands:  true,
		SceneInput:     "pick",
		SceneInputKind: "tabletop",
	}
	data, err := json.Marshal(b)
	if err != nil {
		t.Fatalf("marshal: %v", err)
	}
	var got HubBinding
	if err := json.Unmarshal(data, &got); err != nil {
		t.Fatalf("unmarshal: %v", err)
	}
	if got.Direction != "out" {
		t.Fatalf("direction: expected out, got %q", got.Direction)
	}
	if got.ThrottleMS != 66 {
		t.Fatalf("throttleMs: expected 66, got %d", got.ThrottleMS)
	}
	if got.SceneMountID != "tabletop-scene" || !got.SceneCommands || got.SceneInput != "pick" || got.SceneInputKind != "tabletop" {
		t.Fatalf("Scene3D input binding did not round trip: %+v", got)
	}
	// direction:"" should be omitted
	b2 := HubBinding{Event: "tick", Signal: "$tick"}
	data2, err := json.Marshal(b2)
	if err != nil {
		t.Fatalf("marshal b2: %v", err)
	}
	if strings.Contains(string(data2), "direction") {
		t.Fatalf("expected direction to be omitted for empty string, got %s", data2)
	}
}

func TestManifestAddHubWithInput(t *testing.T) {
	m := NewManifest()
	id := m.AddHubWithInput("fight", "/ws/fight/abc", []HubBinding{
		{Event: "tick", Signal: "$fight"},
	}, &HubInputConfig{
		Mode:            "fighting",
		Event:           "input",
		ReadyEvent:      "ready",
		TrainingEvent:   "training",
		Signal:          "$fightInput",
		TrainingSignal:  "$fightTrainingUI",
		TouchRoot:       "#touch-controls",
		Player:          2,
		Local:           true,
		SlotToken:       "slot-two",
		SendEveryMS:     16,
		ReadyWhen:       "scene-committed",
		DisableEdgeSend: true,
		HeldMode:        "absolute",
	})

	if id != "gosx-hub-0" {
		t.Fatalf("expected gosx-hub-0, got %s", id)
	}
	if len(m.Hubs) != 1 || m.Hubs[0].Input == nil {
		t.Fatalf("expected hub input config, got %#v", m.Hubs)
	}
	if m.Hubs[0].Input.Mode != "fighting" || m.Hubs[0].Input.Player != 2 {
		t.Fatalf("unexpected hub input config %#v", m.Hubs[0].Input)
	}
	data, err := json.Marshal(m.Hubs[0].Input)
	if err != nil {
		t.Fatalf("marshal input: %v", err)
	}
	for _, want := range []string{`"readyWhen":"scene-committed"`, `"disableEdgeSend":true`, `"heldMode":"absolute"`} {
		if !strings.Contains(string(data), want) {
			t.Fatalf("expected %s in %s", want, data)
		}
	}
	zero, _ := json.Marshal(HubInputConfig{Mode: "fighting"})
	if strings.Contains(string(zero), "readyWhen") || strings.Contains(string(zero), "disableEdgeSend") || strings.Contains(string(zero), "heldMode") {
		t.Fatalf("zero values must be omitted, got %s", zero)
	}
}

func TestManifestAddHubWithRoundTrip(t *testing.T) {
	m := NewManifest()
	id := m.AddHubWithRoundTrip("tabletop", "/demos/tabletop/ws/?room=abc", []HubBinding{
		{Event: "scene:update", SceneMountID: "tabletop-scene", SceneCommands: true},
	}, HubRoundTripConfig{Signal: "$tabletop.rtt", PingEvent: "room:ping", PongEvent: "room:pong", IntervalMS: 2000})
	if id != "gosx-hub-0" || len(m.Hubs) != 1 || m.Hubs[0].RoundTrip == nil {
		t.Fatalf("hub round trip entry = %#v, id %q", m.Hubs, id)
	}
	encoded, err := json.Marshal(m.Hubs[0])
	if err != nil {
		t.Fatal(err)
	}
	var decoded HubEntry
	if err := json.Unmarshal(encoded, &decoded); err != nil {
		t.Fatal(err)
	}
	if decoded.RoundTrip == nil || decoded.RoundTrip.Signal != "$tabletop.rtt" || decoded.RoundTrip.IntervalMS != 2000 {
		t.Fatalf("round trip config did not survive manifest JSON: %s", encoded)
	}
}

func TestManifestHubRoundTripNormalizesDefaultsAndBounds(t *testing.T) {
	m := NewManifest()
	m.AddHubWithRoundTrip("tabletop", "/ws", nil, HubRoundTripConfig{Signal: " $rtt ", IntervalMS: 1})
	got := m.Hubs[0].RoundTrip
	if got == nil || got.Signal != "$rtt" || got.PingEvent != "ping" || got.PongEvent != "pong" || got.IntervalMS != 250 {
		t.Fatalf("normalized round trip = %#v", got)
	}

	m = NewManifest()
	m.AddHubWithRoundTrip("tabletop", "/ws", nil, HubRoundTripConfig{Signal: "$rtt", IntervalMS: 90000})
	if got := m.Hubs[0].RoundTrip; got == nil || got.IntervalMS != 60000 {
		t.Fatalf("upper interval bound = %#v", got)
	}

	m = NewManifest()
	m.AddHubWithRoundTrip("tabletop", "/ws", nil, HubRoundTripConfig{})
	if m.Hubs[0].RoundTrip != nil {
		t.Fatalf("empty signal should omit heartbeat config, got %#v", m.Hubs[0].RoundTrip)
	}
}

func TestManifestClientIdentity(t *testing.T) {
	m := NewManifest()
	m.SetClientIdentity(ClientIdentityConfig{
		StorageKey:        "test.client",
		CookieName:        "test_client",
		LegacyCookieNames: []string{"old_client"},
		HeaderName:        "X-Test-Client",
		GlobalName:        "__testIdentity",
		Prefix:            "tc-",
	})

	if m.ClientIdentity == nil {
		t.Fatal("expected client identity config")
	}
	if m.ClientIdentity.CookieName != "test_client" || m.ClientIdentity.Prefix != "tc-" {
		t.Fatalf("unexpected client identity config %#v", m.ClientIdentity)
	}
}

func TestManifestEngineDeferUntil(t *testing.T) {
	for _, value := range []string{"", "visible"} {
		t.Run("deferUntil="+value, func(t *testing.T) {
			m := NewManifest()
			m.Engines = []EngineEntry{{ID: "scene", Component: "GoSXScene3D", Kind: "surface", DeferUntil: value}}
			data, err := m.Marshal()
			if err != nil {
				t.Fatal(err)
			}
			if got := bytes.Contains(data, []byte(`"deferUntil"`)); got != (value != "") {
				t.Fatalf("deferUntil presence = %v for %q: %s", got, value, data)
			}
			decoded, err := Unmarshal(data)
			if err != nil {
				t.Fatal(err)
			}
			if len(decoded.Engines) != 1 || decoded.Engines[0].DeferUntil != value {
				t.Fatalf("deferUntil did not round-trip: %+v", decoded.Engines)
			}
		})
	}
}

func TestManifestAddEngineWithPixelSurface(t *testing.T) {
	m := NewManifest()
	vsync := false

	id, err := m.AddEngineWithRuntime(
		"RetroScreen",
		"surface",
		"/gosx/engines/retro.wasm",
		"retro-root",
		"",
		map[string]any{"palette": "amber"},
		[]string{"pixel-surface", "canvas"},
		&engine.PixelSurfaceConfig{
			Width:      160,
			Height:     144,
			Scaling:    engine.ScaleFill,
			ClearColor: [4]uint8{1, 2, 3, 255},
			VSync:      &vsync,
		},
	)
	if err != nil {
		t.Fatalf("AddEngineWithRuntime failed: %v", err)
	}
	if id != "gosx-engine-retro-root" {
		t.Fatalf("expected gosx-engine-retro-root, got %s", id)
	}

	data, err := m.Marshal()
	if err != nil {
		t.Fatalf("marshal: %v", err)
	}
	decoded, err := Unmarshal(data)
	if err != nil {
		t.Fatalf("unmarshal: %v", err)
	}
	if len(decoded.Engines) != 1 {
		t.Fatalf("expected 1 engine, got %d", len(decoded.Engines))
	}
	entry := decoded.Engines[0]
	if entry.PixelSurface == nil {
		t.Fatal("expected pixel surface config")
	}
	if entry.PixelSurface.Width != 160 || entry.PixelSurface.Height != 144 {
		t.Fatalf("unexpected pixel surface size: %#v", entry.PixelSurface)
	}
	if entry.PixelSurface.Scaling != engine.ScaleFill {
		t.Fatalf("unexpected scaling: %q", entry.PixelSurface.Scaling)
	}
	if entry.PixelSurface.ClearColor != [4]uint8{1, 2, 3, 255} {
		t.Fatalf("unexpected clear color: %v", entry.PixelSurface.ClearColor)
	}
	if entry.PixelSurface.VSyncEnabled() {
		t.Fatal("expected vsync disabled")
	}
}

func TestManifestAddEngineWithRequiredCapabilities(t *testing.T) {
	m := NewManifest()

	id, err := m.AddEngineWithRuntimeRequirements(
		"StrictScene",
		"surface",
		"/gosx/engines/strict.wasm",
		"strict-root",
		"shared",
		map[string]any{"mode": "pbr"},
		[]string{"canvas", "webgl"},
		[]string{"wasm", "webgl"},
		nil,
	)
	if err != nil {
		t.Fatalf("AddEngineWithRuntimeRequirements failed: %v", err)
	}
	if id != "gosx-engine-strict-root" {
		t.Fatalf("expected gosx-engine-strict-root, got %s", id)
	}

	data, err := m.Marshal()
	if err != nil {
		t.Fatalf("marshal: %v", err)
	}
	decoded, err := Unmarshal(data)
	if err != nil {
		t.Fatalf("unmarshal: %v", err)
	}
	if got := decoded.Engines[0].RequiredCapabilities; len(got) != 2 || got[0] != "wasm" || got[1] != "webgl" {
		t.Fatalf("unexpected required capabilities: %#v", got)
	}
}

// TestManifestEngineIDDerivesFromMountID pins the id engineID(...) assigns
// for every mount id shape it must tell apart: none, an authored id, and
// island.Renderer.RenderEngine's own positional placeholder
// ("gosx-engine-mount-<n>") for a mount-needing engine the caller left
// unnamed. Two different routes whose first engine is a different authored
// surface (the bug this pins: m31labs.dev's galaxy and starfield engines
// both landed on "gosx-engine-0") must not collide on a shared positional id.
func TestManifestEngineIDDerivesFromMountID(t *testing.T) {
	t.Run("no mount id falls back to the positional id", func(t *testing.T) {
		m := NewManifest()
		first, err := m.AddEngineWithRuntime("First", "surface", "", "", "", nil, nil, nil)
		if err != nil {
			t.Fatalf("AddEngineWithRuntime: %v", err)
		}
		second, err := m.AddEngineWithRuntime("Second", "surface", "", "", "", nil, nil, nil)
		if err != nil {
			t.Fatalf("AddEngineWithRuntime: %v", err)
		}
		if first != "gosx-engine-0" {
			t.Fatalf("expected gosx-engine-0, got %s", first)
		}
		if second != "gosx-engine-1" {
			t.Fatalf("expected gosx-engine-1, got %s", second)
		}
	})

	t.Run("an authored mount id derives the engine id directly", func(t *testing.T) {
		m := NewManifest()
		id, err := m.AddEngineWithRuntime("GalaxyScene", "surface", "", "galaxy-scene-primary", "", nil, nil, nil)
		if err != nil {
			t.Fatalf("AddEngineWithRuntime: %v", err)
		}
		if id != "gosx-engine-galaxy-scene-primary" {
			t.Fatalf("expected gosx-engine-galaxy-scene-primary, got %s", id)
		}
	})

	t.Run("two routes' first engine no longer collide on a shared positional id", func(t *testing.T) {
		galaxyRoute := NewManifest()
		galaxyID, err := galaxyRoute.AddEngineWithRuntime("GoSXScene3D", "surface", "", "galaxy-scene-primary", "", nil, nil, nil)
		if err != nil {
			t.Fatalf("AddEngineWithRuntime: %v", err)
		}
		starfieldRoute := NewManifest()
		starfieldID, err := starfieldRoute.AddEngineWithRuntime("GoSXScene3D", "surface", "", "starfield-background", "", nil, nil, nil)
		if err != nil {
			t.Fatalf("AddEngineWithRuntime: %v", err)
		}
		if galaxyID == starfieldID {
			t.Fatalf("expected distinct engine ids for distinct mount ids, both got %s", galaxyID)
		}
	})

	t.Run("island.Renderer's own auto-generated placeholder mount id still falls back to the positional id", func(t *testing.T) {
		m := NewManifest()
		id, err := m.AddEngineWithRuntime("Unnamed", "surface", "", "gosx-engine-mount-0", "", nil, nil, nil)
		if err != nil {
			t.Fatalf("AddEngineWithRuntime: %v", err)
		}
		if id != "gosx-engine-0" {
			t.Fatalf("expected the placeholder mount id to fall back to gosx-engine-0, got %s", id)
		}
	})
}

func TestManifestAddEngineRejectsMalformedGoWASMRuntime(t *testing.T) {
	m := NewManifest()
	if _, err := m.AddEngineWithRuntimeRequirements(
		"GoSurface", "surface", "", "go-root", string(engine.RuntimeGoWASM), nil, nil, nil, nil,
	); err == nil {
		t.Fatal("expected a Go-WASM engine without a program reference to fail")
	}
	if _, err := m.AddEngineWithRuntimeRequirements(
		"GoSurface", "surface", "/engines/surface.wasm", "go-root", "javascript-eval", nil, nil, nil, nil,
	); err == nil {
		t.Fatal("expected an unsupported runtime to fail")
	}
	if len(m.Engines) != 0 {
		t.Fatalf("invalid engines must not reach the manifest: %#v", m.Engines)
	}
}

func TestManifestAddLocalInputRunsWithoutSocket(t *testing.T) {
	m := NewManifest()
	id := m.AddLocalInput("fight-input", &HubInputConfig{
		Mode:       "fighting",
		Local:      true,
		SignalName: "$fightHeld",
		HeldMode:   "legacy-ignored",
	})
	if id != "gosx-hub-0" || len(m.Hubs) != 1 {
		t.Fatalf("id=%q hubs=%d", id, len(m.Hubs))
	}
	hub := m.Hubs[0]
	if hub.Path != "" || hub.Input == nil || hub.Input.Sink != "signal" || hub.Input.SignalName != "$fightHeld" {
		t.Fatalf("unexpected local input hub %#v", hub)
	}
	data, err := json.Marshal(hub.Input)
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{`"sink":"signal"`, `"signalName":"$fightHeld"`} {
		if !strings.Contains(string(data), want) {
			t.Fatalf("expected %s in %s", want, data)
		}
	}
	if m.AddLocalInput("x", nil) != "" || len(m.Hubs) != 1 {
		t.Fatal("nil input must not register a hub")
	}
	if m.AddLocalInput("x", &HubInputConfig{Mode: "fighting"}) != "" || len(m.Hubs) != 1 {
		t.Fatal("a local sink without a signal name must not register a hub")
	}
	prefixed := m.WithBasePath("/app")
	if prefixed.Hubs[0].Path != "" {
		t.Fatalf("base path invented a socket path %q", prefixed.Hubs[0].Path)
	}
}

func TestManifestEngineIDNumericMountDoesNotCollideWithPositional(t *testing.T) {
	m := NewManifest()
	positional, err := m.AddEngineWithRuntimeRequirements("First", "surface", "", "", "", nil, nil, nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	authored, err := m.AddEngineWithRuntimeRequirements("Second", "surface", "", "0", "", nil, nil, nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	if positional != "gosx-engine-0" {
		t.Fatalf("positional id = %s, want gosx-engine-0", positional)
	}
	if authored == positional {
		t.Fatalf("authored numeric mount id collides with positional id %s", authored)
	}

	// The authored ID stays stable when entry order changes.
	other := NewManifest()
	authoredFirst, err := other.AddEngineWithRuntimeRequirements("Second", "surface", "", "0", "", nil, nil, nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	if authoredFirst != authored {
		t.Fatalf("authored id unstable across order: %s vs %s", authoredFirst, authored)
	}
}
