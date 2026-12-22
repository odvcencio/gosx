# Water wakes

Moving bodies can leave wakes, with foam, on a spectral ocean and on water-system pools. Wakes need WebGPU. On WebGL2 the ocean is drawn without wakes. Water-system pools draw on WebGL2 too, without wakes. Canvas draws neither oceans nor pools.

```go
props.Environment.WaterWakes = &scene.WaterWakesConfig{
    Enabled:  true,
    Emitters: []scene.WaterWakeEmitter{{NodeID: "boat", Width: 2}},
}
```

`NodeID` names a mesh or a model in the scene, skinned and `Static` models included. The wake follows that node's movement, so a still node leaves still water. An emitter without a `NodeID` uses its authored `X`, `Z`, `DirectionX`, `DirectionZ` and `Speed`. `Strength`, `Width` and `Foam` default to 1.

`Enabled` alone uses `scene.DefaultWaterWakeConfig`: a 256 by 256 grid over a square 64 metres wide. The square moves with the emitters. When they are far apart, it covers the group nearest the camera. Call `Validate` to check settings before you send them.

## Pools

A pool is small, so shrink the window and the emitters:

```go
config := &scene.WaterWakesConfig{
    Enabled:         true,
    WaterWakeConfig: scene.WaterWakeConfig{WorldSize: 3, WaveSpeed: 0.8},
    Emitters:        []scene.WaterWakeEmitter{{NodeID: "duck", Width: 0.15, Strength: 0.3}},
}
```

The wake changes the pool's height, normals, caustics and foam. It does not feed back into the pool's own ripple simulation.

## Caustics

`Caustics` sets how a wake focuses light on a pool floor. Flat water always leaves the floor as it is.

| Field | Effect | Default |
| --- | --- | --- |
| `Depth` | How far light travels below the surface, in metres | The pool's `PoolHeight` |
| `IORRed`, `IORGreen`, `IORBlue` | How much each colour bends; further apart gives wider colour fringes | 1.331, 1.333, 1.337 |
| `Absorption` | How fast each colour of the pattern fades with depth, per metre | 0.16, 0.075, 0.035 |
| `Intensity` | Contrast of the pattern | 1 |
| `MaxIntensity` | Cap on the bright lines; at least `Intensity` | 20 |

## Wave speed in a small window

The browser can run waves at up to 480 times `WorldSize / Resolution` metres per second, which is 5.6 m/s for a 3 m window on the default grid. It lowers a faster `WaveSpeed` to that value and says so in the console. Below 30 frames a second, wakes run slower than real time.

## Limits

- The ocean needs `Ocean.Spectrum`. The Gerstner-wave ocean has no wake input.
- `Ocean.Wake`, the vessel wake, works as before and adds to these wakes.
- The browser console names, once, an emitter whose `NodeID` matches nothing five seconds after the scene starts, and the emitters cut off by `MaxEmitters`.
- Wake heights do not affect `OceanProbe` or buoyancy.
- With no moving emitter, the simulation stops once old wakes have died away: after 20 seconds, or after 5 divided by the smaller of `Damping` and `FoamDecay` when that is longer.
