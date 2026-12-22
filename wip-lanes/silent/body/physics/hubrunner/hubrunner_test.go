//go:build !js || !wasm

package hubrunner

import (
	"bytes"
	"encoding/json"
	"github.com/gorilla/websocket"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"m31labs.dev/gosx/hub"
	"m31labs.dev/gosx/physics"
	"m31labs.dev/gosx/sim"
)

// TestSimulationSatisfiesSimInterface is the compile-time proof that the
// adapter closes the gap physics can no longer close on its own.
func TestSimulationSatisfiesSimInterface(t *testing.T) {
	var _ sim.Simulation = (*Simulation)(nil)
	var _ sim.CheckedRestorer = (*Simulation)(nil)
}

func TestNewRunnerUsesWorldFixedTimestep(t *testing.T) {
	world := physics.NewWorld(physics.WorldConfig{Gravity: physics.Vec3{}, FixedTimestep: 0.25, SolverIter: 1})
	runner := NewRunner(hub.New("physics-runner-test"), world, sim.Options{})
	if runner.TickRate() != 4 {
		t.Fatalf("TickRate() = %d, want 4", runner.TickRate())
	}
}

func TestNewRunnerHonoursExplicitTickRate(t *testing.T) {
	world := physics.NewWorld(physics.WorldConfig{Gravity: physics.Vec3{}, FixedTimestep: 0.25, SolverIter: 1})
	runner := NewRunner(hub.New("physics-runner-explicit"), world, sim.Options{TickRate: 30})
	if runner.TickRate() != 30 {
		t.Fatalf("TickRate() = %d, want 30", runner.TickRate())
	}
}

func TestNewRunnerAcceptsNilWorld(t *testing.T) {
	runner := NewRunner(hub.New("physics-runner-nil"), nil, sim.Options{})
	if runner.TickRate() != 60 {
		t.Fatalf("TickRate() = %d, want 60", runner.TickRate())
	}
}

// TestSimulationTickConvertsInputs proves the adapter really carries the payload
// through to the world. A conversion that dropped the map would leave the body
// at rest, so the velocity check is the load-bearing assertion.
func TestSimulationTickConvertsInputs(t *testing.T) {
	world := physics.NewWorld(physics.WorldConfig{Gravity: physics.Vec3{}, FixedTimestep: 0.5, SolverIter: 1})
	body := world.AddBody(physics.BodyConfig{ID: "ball", Mass: 2})
	// Conversion is exercised under the explicit unrestricted opt-in; the
	// fail-closed default is covered by TestSimulationTickFailsClosedWithoutPolicy.
	simulation := NewWithOptions(world, Options{AllowUnrestrictedInputs: true})

	simulation.Tick(map[string]sim.Input{
		"player-1": {Data: []byte(`{"type":"impulse","bodyID":"ball","impulse":{"x":4}}`)},
	})

	if !body.Velocity.Near(physics.Vec3{X: 2}, 1e-12) {
		t.Fatalf("velocity after impulse = %+v", body.Velocity)
	}
	if !body.Position.Near(physics.Vec3{X: 1}, 1e-12) {
		t.Fatalf("position after impulse tick = %+v", body.Position)
	}
}

func TestSimulationSnapshotRestoreRoundTrips(t *testing.T) {
	world := physics.NewWorld(physics.WorldConfig{Gravity: physics.Vec3{}, FixedTimestep: 0.5, SolverIter: 1})
	body := world.AddBody(physics.BodyConfig{ID: "ball", Mass: 1, Velocity: physics.Vec3{X: 2}})
	simulation := New(world)

	simulation.Tick(nil)
	snapshot := simulation.Snapshot()
	if !bytes.HasPrefix(snapshot, []byte("GSXP")) {
		t.Fatalf("Snapshot() should default to GSXP binary format, got %q", snapshot)
	}
	state := simulation.State()
	if !bytes.HasPrefix(state, []byte("GSXP")) {
		t.Fatalf("State() should default to GSXP binary format, got %q", state)
	}

	body.Position = physics.Vec3{X: 42}
	body.Velocity = physics.Vec3{}
	simulation.Restore(snapshot)

	if !body.Position.Near(physics.Vec3{X: 1}, 1e-12) {
		t.Fatalf("restored position = %+v", body.Position)
	}
	if !body.Velocity.Near(physics.Vec3{X: 2}, 1e-12) {
		t.Fatalf("restored velocity = %+v", body.Velocity)
	}
}

func TestSimulationExplicitJSONOptIn(t *testing.T) {
	world := physics.NewWorld(physics.WorldConfig{Gravity: physics.Vec3{}, FixedTimestep: 0.5, SolverIter: 1})
	body := world.AddBody(physics.BodyConfig{ID: "ball", Mass: 1, Velocity: physics.Vec3{X: 2}})
	simulation := NewWithOptions(world, Options{JSONSnapshots: true})

	simulation.Tick(nil)
	snapshot := simulation.Snapshot()
	var decoded physics.WorldState
	if err := json.Unmarshal(snapshot, &decoded); err != nil {
		t.Fatalf("explicit JSON Snapshot() did not emit valid JSON: %v", err)
	}
	if err := json.Unmarshal(simulation.State(), &decoded); err != nil {
		t.Fatalf("explicit JSON State() did not emit valid JSON: %v", err)
	}

	body.Position = physics.Vec3{X: 99}
	simulation.Restore(snapshot)
	if !body.Position.Near(physics.Vec3{X: 1}, 1e-12) {
		t.Fatalf("restored JSON position = %+v", body.Position)
	}
}

// TestSimulationToleratesNilReceiverAndWorld guards the runner against a
// half-built adapter, because sim.Runner calls every method on every tick.
func TestSimulationToleratesNilReceiverAndWorld(t *testing.T) {
	var nilSim *Simulation
	nilSim.Tick(map[string]sim.Input{"p": {Data: []byte("{}")}})
	if nilSim.Snapshot() != nil || nilSim.State() != nil {
		t.Fatal("nil Simulation should produce nil bytes")
	}
	nilSim.Restore([]byte(`{"bodies":[]}`))

	empty := &Simulation{}
	empty.Tick(nil)
	if empty.Snapshot() != nil || empty.State() != nil {
		t.Fatal("Simulation with nil World should produce nil bytes")
	}
	empty.Restore([]byte(`{"bodies":[]}`))
}

func TestConvertInputsPreservesEveryPlayer(t *testing.T) {
	in := map[string]sim.Input{
		"a": {Data: []byte("1")},
		"b": {Data: []byte("2")},
		"c": {Data: []byte("3")},
	}
	out := convertInputs(in)
	if len(out) != len(in) {
		t.Fatalf("convertInputs kept %d of %d players", len(out), len(in))
	}
	for playerID, input := range in {
		if string(out[playerID].Data) != string(input.Data) {
			t.Fatalf("player %q payload = %q, want %q", playerID, out[playerID].Data, input.Data)
		}
	}
	if convertInputs(nil) != nil {
		t.Fatal("convertInputs(nil) should return nil")
	}
}

func TestRunnerRestoreSnapshotRejectsTruncatedCheckpoint(t *testing.T) {
	world := physics.NewWorld(physics.WorldConfig{Gravity: physics.Vec3{}, FixedTimestep: 0.5, SolverIter: 1})
	body := world.AddBody(physics.BodyConfig{ID: "ball", Mass: 1, Velocity: physics.Vec3{X: 2}})
	simulation := New(world)
	simulation.Tick(nil)
	good := simulation.Snapshot()
	truncated := good[:len(good)-3]
	body.Position = physics.Vec3{X: 7}

	runner := NewRunner(hub.New("physics-restore-reject"), world, sim.Options{})
	frameBefore := runner.Frame()
	replayBefore := runner.Replay()
	if err := runner.RestoreSnapshot(500, truncated); err == nil {
		t.Fatal("truncated GSXP checkpoint accepted")
	}
	if runner.Frame() != frameBefore {
		t.Fatalf("frame = %d, want unchanged %d", runner.Frame(), frameBefore)
	}
	if !body.Position.Near(physics.Vec3{X: 7}, 1e-12) || !body.Velocity.Near(physics.Vec3{X: 2}, 1e-12) {
		t.Fatalf("body changed by refused restore: pos=%+v vel=%+v", body.Position, body.Velocity)
	}
	replayAfter := runner.Replay()
	if string(replayAfter.Initial) != string(replayBefore.Initial) || replayAfter.InitialFrame != replayBefore.InitialFrame {
		t.Fatalf("replay baseline changed by refused restore: %+v vs %+v", replayAfter, replayBefore)
	}

	// A valid checkpoint still restores through the runner.
	if err := runner.RestoreSnapshot(500, good); err != nil {
		t.Fatal(err)
	}
	if runner.Frame() != 500 || !body.Position.Near(physics.Vec3{X: 1}, 1e-12) {
		t.Fatalf("valid restore: frame=%d pos=%+v", runner.Frame(), body.Position)
	}

	// JSON mode refuses malformed JSON without applying anything.
	jsonSim := NewWithOptions(world, Options{JSONSnapshots: true})
	if err := jsonSim.RestoreSnapshot([]byte("{truncated")); err == nil {
		t.Fatal("truncated JSON checkpoint accepted")
	}
}

func TestSimulationTickAuthorizesBodyOwner(t *testing.T) {
	world := physics.NewWorld(physics.WorldConfig{Gravity: physics.Vec3{}, FixedTimestep: 0.5, SolverIter: 1})
	aBody := world.AddBody(physics.BodyConfig{ID: "player-a-body", Mass: 1})
	bBody := world.AddBody(physics.BodyConfig{ID: "player-b-body", Mass: 1})
	owners := map[string]string{
		"player-a-body": "player-a",
		"player-b-body": "player-b",
	}
	simulation := NewWithOptions(world, Options{
		InputAuthorizer: func(playerID string, body *physics.RigidBody) bool {
			return owners[body.ID] == playerID
		},
	})

	impulseB := []byte(`{"type":"impulse","bodyID":"player-b-body","impulse":{"x":2}}`)

	// Player A names player B's body in the payload: the sender is carried
	// through resolution and the command is refused, leaving B unchanged.
	simulation.Tick(map[string]sim.Input{"player-a": {Data: impulseB}})
	if bBody.Velocity != (physics.Vec3{}) || bBody.Position != (physics.Vec3{}) {
		t.Fatalf("non-owner command moved player B body: vel=%+v pos=%+v", bBody.Velocity, bBody.Position)
	}

	// The same command from the owner applies.
	simulation.Tick(map[string]sim.Input{"player-b": {Data: impulseB}})
	if !bBody.Velocity.Near(physics.Vec3{X: 2}, 1e-12) {
		t.Fatalf("owner command velocity = %+v, want X=2", bBody.Velocity)
	}

	// Player A commanding its own body applies too.
	simulation.Tick(map[string]sim.Input{
		"player-a": {Data: []byte(`{"type":"impulse","bodyID":"player-a-body","impulse":{"x":2}}`)},
	})
	if !aBody.Velocity.Near(physics.Vec3{X: 2}, 1e-12) {
		t.Fatalf("owner command on own body velocity = %+v, want X=2", aBody.Velocity)
	}
}

func TestSimulationTickFailsClosedWithoutPolicy(t *testing.T) {
	world := physics.NewWorld(physics.WorldConfig{Gravity: physics.Vec3{}, FixedTimestep: 0.5, SolverIter: 1})
	body := world.AddBody(physics.BodyConfig{ID: "ball", Mass: 1, Velocity: physics.Vec3{X: 2}})
	simulation := New(world)

	simulation.Tick(map[string]sim.Input{
		"player-1": {Data: []byte(`{"type":"impulse","bodyID":"ball","impulse":{"x":4}}`)},
	})

	if !body.Velocity.Near(physics.Vec3{X: 2}, 1e-12) {
		t.Fatalf("velocity = %+v, want unchanged X=2 (impulse dropped)", body.Velocity)
	}
	if !body.Position.Near(physics.Vec3{X: 1}, 1e-12) {
		t.Fatalf("position = %+v, want X=1 (world still stepped)", body.Position)
	}
}

// The scene's topic names the tick event, and SceneEvent carries the poses.
func TestNewRunnerBroadcastsOnTheScenesTopicAndMovesItsMeshes(t *testing.T) {
	world := physics.NewWorld(physics.WorldConfig{Gravity: physics.Vec3{Y: -10}, FixedTimestep: 0.01, Topic: "arena:physics"})
	world.AddBody(physics.BodyConfig{ID: "ball", Mass: 1})
	h := hub.New("physics-runner-scene")
	server := httptest.NewServer(h)
	defer server.Close()
	conn, _, err := websocket.DefaultDialer.Dial("ws"+strings.TrimPrefix(server.URL, "http"), nil)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	runner := NewRunnerWithOptions(h, world, sim.Options{}, Options{SceneEvent: "arena:meshes"})
	runner.Start()
	defer runner.Stop()

	got := map[string]string{}
	conn.SetReadDeadline(time.Now().Add(5 * time.Second))
	for got["arena:physics"] == "" || got["arena:meshes"] == "" {
		var message struct {
			Event string          `json:"event"`
			Data  json.RawMessage `json:"data"`
		}
		if err := conn.ReadJSON(&message); err != nil {
			t.Fatalf("events %v: %v", got, err)
		}
		got[message.Event] = string(message.Data)
	}
	if batch := got["arena:meshes"]; !strings.Contains(batch, `"objectId":"ball"`) || !strings.Contains(batch, `"revision":`) {
		t.Fatalf("batch = %s", batch)
	}
}
