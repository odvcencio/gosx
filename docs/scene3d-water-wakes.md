# Water wakes

Moving bodies can leave wakes, with foam, on a spectral ocean and on water-system pools. Wakes need WebGPU. The WebGL2 and Canvas renderers draw the water without them.

```go
props.Environment.WaterWakes = &scene.WaterWakesConfig{
    Enabled:  true,
    Emitters: []scene.WaterWakeEmitter{{NodeID: "boat", Width: 2}},
}
```

`NodeID` names a mesh or a model in the scene. The wake follows that node's movement, so a still node leaves still water. An emitter without a `NodeID` uses its authored `X`, `Z`, `DirectionX`, `DirectionZ` and `Speed`. `Strength`, `Width` and `Foam` default to 1.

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

## Limits

- The ocean needs `Ocean.Spectrum`. The Gerstner-wave ocean has no wake input.
- `Ocean.Wake`, the vessel wake, works as before and adds to these wakes.
- Wake heights do not affect `OceanProbe` or buoyancy.
- With no moving emitter, and after old wakes die away (20 seconds), the simulation does no work.
