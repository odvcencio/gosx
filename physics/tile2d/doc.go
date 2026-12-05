//gosx:deterministic

// Package tile2d is a 2D tile-grid collision and kinematic-mover library.
//
// It is the classic integer-box platformer model: a Map of tiles, Actors
// that move through it one unit at a time, Solids (lifts, crushers) that carry
// and push actors, Zones that report enter, stay and exit, a Ride that drives a
// Solid along a path, and a BoxHash for hitbox-versus-hurtbox queries. It is
// adapted from pixelcore's phys/mover.js, phys/tilemap.js, phys/triggers.js,
// phys/ride.js, world/grid.js and the spatial hash in world/entity.js (see
// THIRD_PARTY_NOTICES.md).
//
// # Units and axes
//
// The world unit is whatever one tile cell divides into: the Tile size is a
// parameter of every Grid (any value from 1 up), and no code assumes 8 or a
// power of two. Boxes are integers: X and Y are the top-left corner, +Y is down,
// and a box covers [X, X+W) by [Y, Y+H). Boxes that only touch do not overlap.
// Actors keep a float sub-unit remainder so slow speeds still move.
//
// # Time
//
// Nothing here assumes a frame rate. The caller passes the length of its own
// fixed step to World.BeginStep, and passes a distance (speed times step) to
// the move calls. Timers (drop-through, lift momentum, ride waits) count in the
// same seconds as the step.
//
// # Tile kinds
//
// KindEmpty, KindSolid, KindOneWay, KindLadder, KindSlopeR and KindSlopeL are
// built in. Slopes are 45 degree, unit-exact solids that fill any Tile size.
// Kinds from KindUser up carry no collision until a game gives them flags with
// Map.SetKindFlags, so games build crumbling, breakable, water or hazard tiles
// on top: change a tile with Map.Set and react in Map.OnChange.
//
// # What is left out of the pixelcore original
//
// Level exits, the water, hazard, crumble and breakable tile kinds, heightfield
// grounds, water boxes, the platformer feel table and the pickup and checkpoint
// trigger kinds are game rules or belong to the controller, and are not here.
// So are the bob, rock and dip effects of rides.
//
// # Building a controller on Actor
//
// A controller (run, jump, coyote time, ladders) is a separate layer. It owns the
// velocity and the feel numbers; the Actor owns position and contacts. Each
// fixed step the controller calls World.BeginStep(dt), then Solid moves, then
// reads the Actor's contact fields from the last step (OnGround, WallL, WallR,
// OnLadder, Riding, LiftVX and LiftVY), integrates velocity with dt, calls
// Actor.MoveX and Actor.MoveY with distance = velocity * dt (the nudge
// arguments give ledge pop and corner correction), zeroes the velocity axis
// when a move reports blocked, and ends with Actor.UpdateContacts. Actor.Rising,
// Actor.Climbing, Actor.DropTimer and Actor.IgnoreOneWay are the switches a
// controller flips for jumps, ladders and drop-through.
//
// # Particles and other point queries
//
// Map.SolidAt and World.SolidAt take float64 world coordinates and so fit
//
//	interface{ SolidAt(x, y float64) bool }
//
// for a particle system. Map.RectSolid and Map.Raycast answer box and segment
// questions.
//
// # Determinism
//
// Positions and tiles are integers and the only float state is the sub-unit
// remainder and timers, which use additions, comparisons and math.Floor, so
// results are bit-identical on amd64, arm64 and WebAssembly. No map is ranged,
// no goroutine runs, and query results come back in id order. Raycast and Ride
// use a few float products; each is rounded by an explicit conversion. The
// move, query and Update paths allocate nothing after setup.
package tile2d
