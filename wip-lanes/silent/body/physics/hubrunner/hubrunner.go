//go:build !js || !wasm

// Package hubrunner drives a physics world from a gosx hub through the
// server-authoritative sim runner.
//
// The package exists to keep the physics engine free of transport code. The
// physics package imports only the Go standard library, so it can ship on its
// own or run in a client build that has no hub and no sim. This package holds
// the one edge that joins the two.
//
// Why an adapter and not an interface inside physics: sim.Simulation demands
// the method Tick(map[string]sim.Input). Go compares interface method sets by
// exact type, and map[string]physics.Input is a different type from
// map[string]sim.Input even though the element structs match. No interface that
// physics declares can therefore make *physics.World satisfy sim.Simulation. A
// value that owns both types must exist, and Simulation below is that value.
package hubrunner

import (
	"bytes"
	"cmp"
	"encoding/json"
	"time"

	"m31labs.dev/gosx/hub"
	"m31labs.dev/gosx/physics"
	"m31labs.dev/gosx/scene"
	"m31labs.dev/gosx/sim"
)

// Options configures hubrunner.Simulation snapshot serialization and network
// input authorization.
type Options struct {
	// JSONSnapshots opts into legacy JSON snapshots instead of the default GSXP
	// binary format.
	JSONSnapshots bool
	// InputAuthorizer decides whether the named sender may command the resolved
	// body. It is consulted after the command's body is resolved from the
	// payload and before the command applies, so a client cannot redirect its
	// own command to another player's body. When InputAuthorizer is nil and
	// AllowUnrestrictedInputs is false, the adapter fails closed: network
	// commands are dropped (the world still steps).
	InputAuthorizer physics.InputAuthorizer
	// AllowUnrestrictedInputs explicitly opts into the historical behavior in
	// which any sender may command any body. Only set it for genuinely shared
	// control (for example a single cooperative body); it overrides
	// InputAuthorizer.
	AllowUnrestrictedInputs bool
	// SceneEvent is a hub event that moves the meshes of mounted scenes with
	// the bodies of the same ID. Its payload is a scene.MountCommandBatch: bind
	// it on the page with SceneCommands and the mount's ID. NewRunnerWithOptions
	// sends it on each tick that moved a body. Default: empty, no event.
	SceneEvent string
}

// Simulation adapts a physics world to the sim.Simulation interface.
//
// Every method forwards to the world. The only work the adapter does is convert
// the input map, because that conversion is the reason the adapter exists.
type Simulation struct {
	World         *physics.World
	JSONSnapshots bool
	// InputAuthorizer and AllowUnrestrictedInputs carry the Options policy for
	// a Simulation built by struct literal. The zero value fails closed.
	InputAuthorizer         physics.InputAuthorizer
	AllowUnrestrictedInputs bool

	// ticked runs after each step; NewRunnerWithOptions sets it.
	ticked func()
}

// New returns a Simulation for world using GSXP binary snapshots by default. A
// nil world gets a default world, which matches what the runner did before
// physics and sim were separated.
func New(world *physics.World) *Simulation {
	return NewWithOptions(world, Options{})
}

// NewWithOptions returns a Simulation for world with explicit snapshot options.
func NewWithOptions(world *physics.World, opts Options) *Simulation {
	if world == nil {
		world = physics.NewWorld(physics.WorldConfig{})
	}
	return &Simulation{
		World:                   world,
		JSONSnapshots:           opts.JSONSnapshots,
		InputAuthorizer:         opts.InputAuthorizer,
		AllowUnrestrictedInputs: opts.AllowUnrestrictedInputs,
	}
}

// Tick applies the collected inputs and advances the world one fixed step.
// Unless AllowUnrestrictedInputs was explicitly set, each command is applied
// only when InputAuthorizer grants the sender (the input map key, which the
// sim runner fills from the hub client identity) the resolved body; with no
// authorizer every network command is dropped.
func (s *Simulation) Tick(inputs map[string]sim.Input) {
	if s == nil || s.World == nil {
		return
	}
	converted := convertInputs(inputs)
	if s.ticked != nil {
		defer s.ticked()
	}
	if s.AllowUnrestrictedInputs {
		s.World.Tick(converted)
		return
	}
	s.World.TickAuthorized(converted, s.InputAuthorizer)
}

// Snapshot returns a physics checkpoint for rollback or replay (GSXP binary by
// default, or JSON when JSONSnapshots is enabled).
func (s *Simulation) Snapshot() []byte {
	if s == nil || s.World == nil {
		return nil
	}
	if s.JSONSnapshots {
		return s.World.Snapshot()
	}
	data, err := s.World.MarshalBinary()
	if err != nil {
		return nil
	}
	return data
}

// Restore resets the world to a previous snapshot (GSXP binary or JSON).
func (s *Simulation) Restore(snapshot []byte) {
	if s == nil || s.World == nil {
		return
	}
	s.World.Restore(snapshot)
}

// RestoreSnapshot is Restore for sim.CheckedRestorer: it reports a snapshot
// the world cannot decode and then leaves the world unchanged, so the
// runner does not commit a frame or replay baseline for state it never took.
func (s *Simulation) RestoreSnapshot(snapshot []byte) error {
	if s == nil || s.World == nil {
		return nil
	}
	if len(snapshot) >= 4 && string(snapshot[:4]) == "GSXP" {
		return s.World.UnmarshalBinary(snapshot)
	}
	var state physics.WorldState
	if err := json.Unmarshal(snapshot, &state); err != nil {
		return err
	}
	s.World.ApplyState(state)
	return nil
}

// State returns the current authoritative world state for broadcast (GSXP binary
// by default, or JSON when JSONSnapshots is enabled).
func (s *Simulation) State() []byte {
	if s == nil || s.World == nil {
		return nil
	}
	if s.JSONSnapshots {
		return s.World.State()
	}
	data, err := s.World.MarshalBinary()
	if err != nil {
		return nil
	}
	return data
}

// NewRunner wires a physics world into the server-authoritative sim runner
// with the fail-closed default input policy: no network command applies until
// the caller opts in. Use NewRunnerWithOptions to grant per-body ownership
// (Options.InputAuthorizer) or to explicitly allow unrestricted shared
// control (Options.AllowUnrestrictedInputs).
// Leave opts.TickRate zero to take the rate from the world's fixed timestep.
func NewRunner(h *hub.Hub, world *physics.World, opts sim.Options) *sim.Runner {
	return NewRunnerWithOptions(h, world, opts, Options{})
}

// NewRunnerWithOptions is NewRunner with an explicit hubrunner input policy.
func NewRunnerWithOptions(h *hub.Hub, world *physics.World, opts sim.Options, hubOpts Options) *sim.Runner {
	simulation := NewWithOptions(world, hubOpts)
	if opts.TickRate <= 0 {
		opts.TickRate = simulation.World.TickRate()
	}
	opts.EventName = cmp.Or(opts.EventName, simulation.World.Topic())
	if hubOpts.SceneEvent != "" && h != nil {
		simulation.ticked = publishScene(h, simulation.World, hubOpts.SceneEvent)
	}
	return sim.New(h, simulation, opts)
}

// publishScene returns the step hook that broadcasts the body poses when one
// has changed. Each batch holds every body, because the page keeps only the
// newest batch while its scene loads.
func publishScene(h *hub.Hub, world *physics.World, event string) func() {
	var last []byte
	var revision uint64
	return func() {
		commands := scene.PhysicsPoseCommands(world)
		poses, err := json.Marshal(commands)
		if err != nil || len(commands) == 0 || bytes.Equal(poses, last) {
			return
		}
		last = poses
		// Revisions must grow across a server restart too, so they follow the clock.
		revision = max(revision+1, uint64(time.Now().UnixMilli()))
		h.Broadcast(event, scene.MountCommandBatch{Revision: revision, Commands: commands})
	}
}

// convertInputs copies a sim input map into the physics input type. The byte
// slices are shared, because sim.Runner already hands out private copies.
func convertInputs(inputs map[string]sim.Input) map[string]physics.Input {
	if len(inputs) == 0 {
		return nil
	}
	out := make(map[string]physics.Input, len(inputs))
	for playerID, input := range inputs {
		out[playerID] = physics.Input{Data: input.Data}
	}
	return out
}
