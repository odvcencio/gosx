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
	"m31labs.dev/gosx/hub"
	"m31labs.dev/gosx/physics"
	"m31labs.dev/gosx/sim"
)

// Options configures hubrunner.Simulation snapshot serialization.
type Options struct {
	// JSONSnapshots opts into legacy JSON snapshots instead of the default GSXP
	// binary format.
	JSONSnapshots bool
}

// Simulation adapts a physics world to the sim.Simulation interface.
//
// Every method forwards to the world. The only work the adapter does is convert
// the input map, because that conversion is the reason the adapter exists.
type Simulation struct {
	World         *physics.World
	JSONSnapshots bool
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
	return &Simulation{World: world, JSONSnapshots: opts.JSONSnapshots}
}

// Tick applies the collected inputs and advances the world one fixed step.
func (s *Simulation) Tick(inputs map[string]sim.Input) {
	if s == nil || s.World == nil {
		return
	}
	s.World.Tick(convertInputs(inputs))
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

// NewRunner wires a physics world into the server-authoritative sim runner.
// Leave opts.TickRate zero to take the rate from the world's fixed timestep.
func NewRunner(h *hub.Hub, world *physics.World, opts sim.Options) *sim.Runner {
	simulation := New(world)
	if opts.TickRate <= 0 {
		opts.TickRate = simulation.World.TickRate()
	}
	return sim.New(h, simulation, opts)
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
