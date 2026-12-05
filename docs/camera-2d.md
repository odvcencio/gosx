# 2D camera rig

`camera.Rig2D` in `game/camera` follows a focus point in a 2D scene (a side-view
or top-down game, in world pixels, Y down). It has a dead zone, look-ahead,
camera zones, an arena lock, a bounds clamp, optional whole-pixel output and a
screen shake that is reported apart from the view. It takes the time step from
the caller: pass your fixed step or the frame time. Nothing assumes 60 Hz.

```go
rig := camera.NewRig2D(camera.Rig2DConfig{
	View:      camera.Vec2{X: 320, Y: 180}, // internal render size
	Bounds:    camera.Rect{W: 2000, H: 600}, // the scene
	Clamp:     true,
	DeadZone:  camera.Vec2{X: 24, Y: 16},
	LookAhead: camera.Vec2{X: 40},
	PixelSnap: true,
})
rig.SetZones([]camera.Zone{
	{Kind: camera.ZoneOffset, Trigger: camera.Rect{X: 400, W: 300, H: 600}, Offset: camera.Vec2{Y: -60}},
})

// Each fixed step:
rig.Update(step.Seconds(), camera.Vec2{X: player.X, Y: player.Y})
view := rig.Position()    // top-left of the view; draw the world at -view
shake := rig.ShakeOffset() // add to the final present offset, after the clamp
```

## Features

| Feature | Setting | Behaviour |
|---|---|---|
| Dead zone | `DeadZone` | The focus moves inside the box without scrolling the view. Pushing an edge drags the box. |
| Look-ahead | `LookAhead`, `LookSpeed`, `LookFlipDist`, `LookFlipTime` | The view centre leads the focus in its direction of travel. The direction flips only after `LookFlipDist` px or `LookFlipTime` s of travel the other way. It holds when the focus stops. The smoothing lag (speed times `SmoothTime`) is not compensated, so a steady run sits a little under `LookAhead` ahead. |
| Zones | `SetZones` | `ZoneOffset` adds an offset to the focus. `ZoneVista` centres on a point. `ZoneLock` confines the view to a rectangle on one or both axes. The first zone containing the focus wins. |
| Arena lock | `Lock`, `ClearLock` | Holds the view inside a rectangle, whatever the focus does, until released. Easing time is `LockBlend`, lengthened to distance divided by `LockPanSpeed`. Seal the arena yourself: the focus is not kept in view. |
| Bounds clamp | `Bounds`, `Clamp`, `SetBounds` | The view never leaves the rectangle. A rectangle smaller than the view on an axis centres on that axis. |
| Pixel snap | `PixelSnap` | `Position` is a whole number inside the bounds. The smoothing state keeps its fractions, so slow drift still advances. |
| Shake | `Shake`, `AddTrauma`, `ShakeOffset`, `UpdateShake` | Uses `camera.Shake`. The offset is in pixels, never clamped, and 6 by 4 px at full trauma by default. During a hitstop, call `UpdateShake` instead of `Update`. |

## Continuity

The view chases its goal with `SmoothDamp`. Zone and lock effects blend in and
out with a smoothstep weight, and each blend starts from the goal of the
previous update. Entering or leaving a zone, or setting or clearing a lock,
never move the view by more than a normal
step. A negative `Blend` cuts: the goal moves at once and the view still
follows with its smoothing. `Snap(focus)` places the view with no smoothing;
use it after a teleport or scene change.

## Determinism

The same configuration and call sequence give the same results on one
platform. The follow code uses only basic arithmetic and comparisons. The shake
uses `math.Sin` and `math.Pow`, and Go may fuse multiply-add on arm64, so
identical results across architectures are not claimed. `Update` does not
allocate; `SetZones` does, so call it during setup.
