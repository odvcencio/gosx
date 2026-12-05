# 2D tile physics

`physics/tile2d` is GoSX's 2D collision and movement package, for side-view platformers, top-down games and anything built on a tile grid. It gives you:

- **A tile grid** with a real tile size. Tiles are solid, one-way, ladder, 45 degree slope, or a kind you define.
- **Actors**: integer boxes that move one unit at a time against tiles and solids, so they cannot tunnel at any speed.
- **Solids**: lifts and moving platforms that carry the actors on them and push the actors they run into.
- **Rides**: a solid that follows a path with stops, waits and easing.
- **Zones**: overlap areas that report enter, stay and exit.
- **A spatial hash** for hitbox against hurtbox queries.
- **Point, box and ray queries**, including `SolidAt(x, y float64)` for particle systems.

It is deterministic. Positions are integers, and the only float state is a sub-unit remainder. The same inputs give the same bits on amd64, arm64 and WebAssembly. Nothing assumes a frame rate: you pass your own fixed step length.

## A worked example

This is `physics/tile2d/example_test.go`. It compiles, runs under `go test`, and the output below is checked.

```go
grid, err := tile2d.ParseGrid([]string{
	"..........",
	"..........",
	"..........",
	"..../####.",
	"##########",
}, map[rune]tile2d.Cell{'/': {Kind: tile2d.KindSlopeR, Mat: 1}}, 16) // tile size 16
if err != nil {
	panic(err)
}
world := tile2d.NewWorld(tile2d.NewMap(grid, tile2d.Options{}))
hero := world.AddActor(16, 0, 12, 24) // x, y, width, height

const dt = 1.0 / 30
vy := 0.0
for i := 0; i < 30; i++ {
	world.BeginStep(dt)
	vy += 600 * dt // gravity, units per second squared
	if hero.MoveY(vy*dt, 0, 0) {
		vy = 0
	}
	hero.MoveX(90*dt, 0, 0) // run right at 90 units per second
	hero.UpdateContacts()
}
fmt.Println("on ground:", hero.OnGround, "feet:", hero.Bottom(), "x:", hero.X)
// on ground: true feet: 48 x: 106
```

The hero falls, lands, runs up the slope and stands on the ledge. The loop is a controller in miniature; see "Building a controller" below.

## The grid and the map

A `Grid` is data: a kind and a material per cell. `ParseGrid` reads text rows. Rows may differ in length (short rows pad with empty). The default legend is `.` and space empty, `#` solid, `-` one-way, `H` ladder. You pass extra characters in a legend of `Cell{Kind, Mat}` values. A character in neither legend becomes a `Mark`: an empty tile with a position, for spawn points. Marks come back in reading order.

`NewMap(grid, Options{})` is the collision view. It copies the kinds, so you can change tiles with `Map.Set` (and watch `Map.OnChange`) while the grid keeps what you authored; `Map.Reset` restores it.

The tile size is a parameter from 1 to `MaxTile`. Nothing needs a power of two. Parser limits (`MaxCells`) make it safe to parse map files you did not write.

Outside the grid, the left, right and top are solid walls and the bottom is open, so an actor can fall out of the room. `Options{Outside: OutsideOpen}` makes everything outside empty.

### Slopes

`KindSlopeR` rises toward +x (low on the left) and `KindSlopeL` rises toward -x. Both are 45 degrees at any tile size, solid to the unit. A grounded actor blocked by a rise of `StepUp` units walks up it (1 by default), and with `StickDown` it follows the surface down.

### Your own tile kinds

Kinds from `KindUser` up have no collision. Give one properties with `Map.SetKindFlags(kind, FlagBlocks)` (a full solid), `FlagOneWayTop` or `FlagClimb`. Crumbling floors, breakable blocks, water and spikes are your rules: change tiles with `Map.Set`, and read `Actor.GroundKind` and the point queries to react.

## Moving things

Call `World.BeginStep(dt)` once per fixed step, then move solids, then actors, then `UpdateContacts` on each actor.

- `Actor.MoveX(distance, nudgeUp, nudgeDown)` and `Actor.MoveY(distance, cornerNudge, prefer)` take a float distance (speed times your step). The sub-unit remainder carries to the next call. They return true when the move was blocked. The nudge arguments give ledge pop-up, dash correction and jump corner correction. A single call moves at most `MaxMove` units.
- `Solid.Move(dx, dy)` carries riders and pushes overlapping actors. Keep one move shorter than the solid, or call it in pieces. `Actor.Squish` is called when a push cannot finish.
- `UpdateContacts` fills `OnGround`, `OnOneWay`, `WallL`, `WallR`, `OnCeiling`, `OnLadder`, `OnSlope`, `GroundKind`, `GroundMat` and `Riding`. `LiftVX` and `LiftVY` keep a lift's velocity for `LiftMomentum` seconds after the actor leaves it.
- One-way tops hold an actor whose feet are exactly on them and that is moving down. Set `DropTimer` (seconds) to fall through, `Rising` while jumping up through, `Climbing` on a ladder.

### Rides

```go
ride, err := tile2d.NewRide(world, tile2d.RideConfig{
	Path:  []tile2d.Point{{X: 160, Y: 96}, {X: 320, Y: 96}},
	W: 48, H: 8, Speed: 40, Wait: 1.2,
})
// each step: world.BeginStep(dt); ride.Update(dt); then the actors
```

A ride is a one-way deck by default (`FullSolid: true` for a box that pushes). It supports stops, `Wait`, ping-pong, loop and once modes, board-start (`StartOnBoard`), easing, and `OnEvent` for depart, arrive, board and leave. `Reset` plus n updates seeks to any time.

## Zones

```go
var zones tile2d.Zones
zones.Add(tile2d.Zone{ID: 1, Box: tile2d.Box{X: 64, Y: 0, W: 32, H: 128}})
zones.Add(tile2d.Zone{ID: 2, Box: tile2d.Box{X: 200, Y: 80, W: 8, H: 8}, Pad: 3, Once: true})

var touch tile2d.Toucher // one per body
onZone := func(ev tile2d.ZoneEvent, z *tile2d.Zone) { /* ZoneEnter, ZoneStay, ZoneExit */ }
zones.Update(&touch, hero.Box(), onZone)
```

A `Once` zone fires `ZoneEnter` one time (a pickup) until `Zones.Reset`. A pickup, checkpoint or door is your meaning for a zone: use `ID` and `Data`.

## Hitbox against hurtbox

```go
hash := tile2d.NewBoxHash(32)
// each step:
hash.Clear()
for id, e := range enemies { hash.Insert(id, e.Hurtbox()) }
hits = hash.Query(player.Hitbox(), hits[:0]) // ids, ascending, no duplicates
```

Results are sorted by id, so damage order never depends on insertion order. After a few steps nothing allocates.

## Queries for particles and AI

```go
var ground interface{ SolidAt(x, y float64) bool } = world // or world.Map
bounce := ground.SolidAt(p.X, p.Y)
```

`Map.SolidAt` and `World.SolidAt` (which also checks collidable solids) take world coordinates as floats. Others: `Map.RectSolid`, `Map.Raycast` (exact against slopes), `Map.LineOfSight`, `Map.GroundBelow`, `Map.CeilingAbove`, `Map.ClimbAt`.

## Building a controller

The platformer controller (run, jump, coyote time, buffered jump, wall jump, ladders) is not part of this package. It sits on top of `Actor`. The controller owns velocity and the feel numbers. Each fixed step it:

1. calls `World.BeginStep(dt)` and moves solids and rides;
2. reads last step's contacts (`OnGround`, `WallL`, `WallR`, `OnLadder`, `Riding`, `LiftVX`);
3. integrates its velocity with `dt` and sets switches (`Rising`, `Climbing`, `DropTimer`);
4. calls `MoveX` and `MoveY`, and zeroes that velocity axis when a call reports blocked;
5. calls `UpdateContacts`.

Coyote time and jump buffering are timers in the controller; `actions.Buffer` in `game/actions` remembers presses.

## What is not here

Level exits, water, hazard, crumble and breakable tile kinds, heightfield grounds, water boxes, the platformer feel table, pickup and checkpoint behaviour, and the bob, rock and dip effects of rides belong to a game or to a later controller. The original this was adapted from is pixelcore (see `THIRD_PARTY_NOTICES.md`).

## Limits to know

- A solid that moves farther than its own size in one `Move` can jump over an actor in its path.
- An actor placed inside a tile stays stuck. Call `Depenetrate` after teleporting.
- `Raycast` tests at most `2*(W+H)+16` tile steps.
