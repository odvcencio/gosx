# Ragdoll director

`physics.RagdollDirector` decides when a character goes physical, how firmly its
motors hold, how far the physical pose shows over the animation clip, and when
the clip takes over again. It sits on top of `physics.ActiveRagdoll` (see
`NewActiveRagdoll` and `HumanoidRagdollSpec`) and adds a shared ground, a motor
and blend schedule, a root tether, measurements, and exact snapshot and restore.

Units are the world's: metres, seconds, radians. Convert at your own boundary.

## The three phases

| Phase | How an actor gets there | Motor strength | Blend weight |
|---|---|---|---|
| Tracking | `RagdollActorConfig.Tracking: true` | `Tone.Track` | 0 |
| Physical | `Hit`, or an actor added without `Tracking` | `Tone.Strength(age, ...)` | `Blend.Weight(age, ...)`, rising to `Blend.Max` |
| Recovering | `BeginRecovery` | firmer, up to `Tone.RiseMax` | fades to 0 over `Blend.RiseFade` |

`Recovered(id)` turns true when a recovering actor's weight reaches 0. Which
actors recover, and when, is your decision: the director has no game rules.

## Example

```go
d := physics.NewRagdollDirector(physics.RagdollDirectorConfig{})
d.AddActor(physics.RagdollActorConfig{
	ID:        7,
	Spec:      physics.HumanoidRagdollSpec(physics.Vec3{X: 3, Y: 1.1}),
	Anchor:    physics.Vec3{X: 3},
	AnchorCap: 0.25, // root stays within 0.25 m of the anchor
	Tracking:  true, // hold the clip until hit
})

// each tick
d.SetClipPose(7, clipLocalRotations)  // motor targets from the clip
d.Step(1.0 / 30.0)                    // whole 1/60 s steps, 1 to 4 per call
weight, n := d.BlendedRotations(7, clipLocalRotations, out)

// on contact
d.Hit(7, physics.RagdollHit{Impulse: physics.Vec3{X: 220}, Bone: 1, Spin: 0.18})

// when the character should get up
d.BeginRecovery(7)
```

`BlendedRotations` slerps each bone from the clip rotation to the physical one by
the blend weight. Write the result to your skeleton.

## Replay and rollback

`Capture` and `Restore` save and load the whole director, including the world's
contact cache and every joint's motor state, so a restored director steps to the
same bits as the original. `Record(key)` keeps a ring of captures (64 by
default) and `RestoreKey(key)` loads one, for scrubbing a replay by tick number.
If the actor set at restore time differs from the saved one, the world is
rebuilt first. `Digest` returns a fingerprint to compare runs.

## Measuring

- `PoseError(id, clip)` returns the mean and largest angle in radians between the
  physical local rotations and a clip pose.
- `MeasureContact(id)` returns the ground contact count, the deepest ground
  penetration, the lowest bone bound above the ground, and the root's drift from
  its anchor.

Use them in tests to put a number on how well the body agrees with the ground and
with the place your own simulation says it is.
