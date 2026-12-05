# Ropes, cloth and chains

`physics/verlet` simulates 2D ropes, cloth, pendulums and capes with position-based dynamics. A point keeps its previous position, and a velocity is the gap between the two. Sticks pull pairs of points back to a rest length. It suits cosmetic motion that follows a body: vines, banners, tails, a grappling line.

The sim is one-way by design: anchors move points, and points never push the bodies they hang from.

## Rope

```go
cfg := verlet.DefaultConfig() // gravity 600, drag 0.9/s, 4 passes
cfg.Iterations = 8            // more passes make the rope stiffer
sim := verlet.New(cfg, 0)
rope := sim.AddRope(0, 0, 100, 0, 10, verlet.RopeOptions{Slack: 0.2})

const dt = 1.0 / 60 // use your game's fixed step
for i := 0; i < 600; i++ {
    sim.Step(dt, verlet.Env{})
}
x, y := sim.X[rope.Last], sim.Y[rope.Last]
```

The first point is pinned. Glue an end to a moving body with `rope.AttachEnd(&anchor, 0, 0)`, then update `anchor.X` and `anchor.Y` each tick.

## Step size and units

Every call that moves time takes `dt` from you, in seconds. Nothing assumes 60 Hz. Gravity is in length per second squared, and `Config.Drag` is the fraction of velocity lost per second (pixelcore's 0.985 per 1/60 s step is a drag of 0.9). Lengths are in your world units. `Impulse` and `Disturb` take the same `dt` as the step they feed.

## Solids and wind

`Env` carries two optional parts. A `Solid` is any value with `SolidAt(x, y float64) bool`; points stop at solids, slide along them, and lose `Config.Friction` of their sideways speed. A `Wind` has `WindAt(x, y) (vx, vy)`. Use `verlet.ConstantWind` or a seeded `WindField`:

```go
wind := verlet.NewWindField(verlet.WindConfig{BaseX: 20, Gust: 40, Seed: 3})
wind.Update(dt)
wind.Puff(x, y, 30, 120, 0, 0.4) // a local gust: radius, velocity, seconds
sim.Step(dt, verlet.Env{Wind: wind, Solid: tiles})
```

## Cloth, pendulum, chain

- `sim.AddCloth(cols, rows, ClothOptions{...})` builds a grid. `Pin` picks the top row, the two corners or nothing; `Shear` adds diagonals.
- `Pendulum` is a polar swing for a body that must move through its own collision code. Call `Attach`, then `Step(dt, gravity, pump, damping)` and move the body to `X()`, `Y()`. `ConstrainDistance` is the pull bond for a free body with velocity.
- `Chain` is a one-way chain for capes and tails. `chain.Step(dt, anchorX, anchorY, env)` adds inertia, gravity, wind, a rest-pose spring and a stretch limit. `chain.Follow(x, y, maxBend)` is follow-the-leader with no inertia. `chain.Points(buf, 0, 0, alpha)` fills a reusable buffer for drawing, and does not allocate when the buffer has room.

## Determinism and cost

The package is deterministic: same inputs give the same bits on amd64, arm64 and WebAssembly, if your `Solid` and `Wind` are deterministic too. Constraints run in the order you added sticks. Steps do not allocate. The benchmark `BenchmarkStep` reports 0 allocations per step.

A step cannot protect against forces large enough to overflow `float64`. Setup calls replace non-finite coordinates with zero.
