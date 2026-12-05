# 2D particles

`physics/particles2d` simulates particles on the CPU in Go. It holds a fixed
pool, emits from a seed you give it, applies gravity, drag and wander, and can
collide with anything that answers `SolidAt(x, y)`. It draws nothing: you read
the live particles and draw them your way. GoSX's `scene` particle bursts run
on the GPU in the browser; use this package when Go code (a server, a test, a
2D game) needs the particle positions.

## Example

```go
package main

import (
	"fmt"
	"math"

	"m31labs.dev/gosx/physics/particles2d"
)

type ground struct{ y float64 }

func (g ground) SolidAt(_, y float64) bool { return y >= g.y }

func main() {
	spark := particles2d.Kind{
		Angle: -math.Pi / 2, Spread: 1, // up, about 57 degrees wide
		SpeedMin: 60, SpeedMax: 140,
		LifeMin: 0.4, LifeMax: 0.9,
		Gravity: 300, Drag: 0.5,
		Collide: particles2d.CollideBounce, Bounce: 0.4, Friction: 0.3,
	}
	pool := particles2d.NewPool(256, 42, spark) // capacity, seed, kinds
	pool.Burst(0, 100, 100, 12)

	const dt = 1.0 / 60 // any step you like; the pool never assumes 60 Hz
	for i := 0; i < 30; i++ {
		pool.Step(dt, ground{y: 120})
	}
	for _, p := range pool.Live() {
		fmt.Printf("%.1f,%.1f life %.0f%%\n", p.X, p.Y, 100*p.Frac())
	}
}
```

## Behaviour

- **Seed.** The caller gives the seed to `NewPool`. The same seed and the same
  calls give bit-identical particles on every target. Each emit draws six
  numbers from `rng`, so the stream depends on the number of emit calls.
- **Full pool.** The pool never grows. A full pool drops the new particle and
  counts it (`Dropped`). This keeps live particles alive to the end of their
  life and keeps storage order a pure function of the calls.
- **Reading particles.** `Live()` returns a slice over the live range. It
  allocates nothing, and it is valid until the next `Emit` or `Step`. Storage
  order is not birth order, because a dead particle is replaced by the last one.
- **Continuous sources.** Own an `Emitter`, move its `X` and `Y`, and call
  `pool.Advance(&e, dt)` each step. It emits `Rate` particles per second and
  carries the fraction between steps.
- **Collision.** `Solid` is optional (pass `nil`). `SolidAt` takes the point in
  your units, so tile size is your tile map's business. Kinds choose
  `CollideDie`, `CollideBounce` or `CollideStick`. Set `Report` on a kind to list
  its contacts in `pool.Hits()` (at most `HitCap` per step).
- **Seamless loops.** `NewLoop(count, life, period, seed)` gives closed-form
  particles for weather or motes: `loop.Each(t, fn)` calls `fn(i, age, r1, r2,
  cycle)` and the output at `t` and `t+period` matches. Use `rng.Wave`,
  `rng.Cycle` and `rng.Pulse` to drive sway or blinking from `age`.

Not ported from pixelcore: colour ramps, blend modes, size and alpha curves,
wind fields, and the draw adapters. Those are look and renderer concerns.
