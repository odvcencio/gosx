# Simulate smoke in Scene3D

Open the [smoke demo](/demos/eulerian) and follow one bright streak up to the cylinder. The plume splits because the cylinder blocks the flow. The curling edges reveal how the surrounding air moves.

## Paint a wake

1. Choose **Try the controls**. This starts a private copy of the Go solver in a WebAssembly worker. Other visitors stay on the shared stream.
2. Drag across an empty patch above the cylinder. Each stroke adds dye and pushes the air in the direction of travel. A tap gives it a small upward push. With a keyboard, use **Add a puff**.
3. Set **Curl strength** to zero and watch the wake for several seconds. Increase it to eight and compare how long the small rolls persist. This control adjusts vorticity confinement.
4. Move **Inlet crosswind** to either end. The new air enters sideways while smoke already in the scene continues on its path.

**Reset plume** starts a fresh grid with the original settings. **Back to live** stops the worker and returns to the most recent shared frame.

## Start a fluid grid

The solver uses a fixed grid. Density lives at cell centers and each velocity component lives on the corresponding cell face. A depth of one makes the simulation planar.

This minimal Go example gives a patch of smoke an upward velocity, advances one step and checks the pressure solve.

```go
package main

import (
    "fmt"
    "log"

    "m31labs.dev/gosx/sim/fluid"
)

func main() {
    grid, err := fluid.New([3]int{96, 136, 1}, 0.03)
    if err != nil {
        log.Fatal(err)
    }
    for x := 43; x < 53; x++ {
        grid.SetDensity([3]int{x, 8, 0}, 0.8)
        grid.SetFaceVelocity(1, [3]int{x, 9, 0}, 1.5)
    }
    stats, err := grid.Step(1.0/30, fluid.StepOptions{
        Buoyancy: 0.6, DyeMacCormack: true,
        VorticityConfinement: 5.2,
        Projection: fluid.ProjectionOptions{
            CoarseBlockSize: 10, Iterations: 160, Tolerance: 2e-4,
        },
    })
    if err != nil {
        log.Fatal(err)
    }
    fmt.Println(stats.Converged, stats.After)
}
```

To keep the plume alive, replenish the inlet before each step. Mark the cylinder cells with `SetSolid` before the loop. The [demo solver](../examples/gosx-docs/app/demos/eulerian/flow.go) shows the full inlet profile, obstacle mask and brush.

## Turn density into color

The server targets 30 solver steps and at most 15 published snapshots per second. Each snapshot encodes four square-root densities in three bytes. The browser reconstructs the field and packs neighboring samples into an RGBA8 data texture. The [Selena material](../examples/gosx-docs/app/demos/eulerian/dye.sel) interpolates those samples in one texture load.

Purple marks thin smoke, orange marks denser regions and cream marks the densest core. Brightness represents density. To study velocity directly, open the [particle field](/demos/fluid).

## Check a slow start

The default view receives frames over a WebSocket. The renderer keeps the newest snapshot while the GPU starts. If you see **Smoke preview**, Scene3D could not start WebGL2 or WebGPU. Choose **Retry live smoke** to request a new graphics context. Canvas 2D cannot draw the Selena density texture.

If the connection message stays visible, check the WebSocket. If only the private controls fail, check whether the browser loaded the worker and its WebAssembly module.
