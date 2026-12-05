package tile2d_test

import (
	"fmt"

	"m31labs.dev/gosx/physics/tile2d"
)

// A box falls onto a floor, then walks up a slope onto a ledge. The step length
// is the caller's: here 1/30 s.
func Example() {
	grid, err := tile2d.ParseGrid([]string{
		"..........",
		"..........",
		"..........",
		"..../####.",
		"##########",
	}, map[rune]tile2d.Cell{'/': {Kind: tile2d.KindSlopeR, Mat: 1}}, 16)
	if err != nil {
		panic(err)
	}
	world := tile2d.NewWorld(tile2d.NewMap(grid, tile2d.Options{}))
	hero := world.AddActor(16, 0, 12, 24)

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

	// A particle system only needs the point query.
	var solid interface{ SolidAt(x, y float64) bool } = world
	fmt.Println("floor solid:", solid.SolidAt(40, 4*16+2), "air solid:", solid.SolidAt(40, 10))
	// Output:
	// on ground: true feet: 48 x: 106
	// floor solid: true air solid: false
}
