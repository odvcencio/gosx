package verlet_test

import (
	"fmt"

	"m31labs.dev/gosx/physics/verlet"
)

// A rope pinned at one end settles under gravity and keeps its length.
func Example() {
	const dt = 1.0 / 60 // the game's fixed step
	cfg := verlet.DefaultConfig()
	cfg.Iterations = 8
	sim := verlet.New(cfg, 0)
	rope := sim.AddRope(0, 0, 100, 0, 10, verlet.RopeOptions{})

	for i := 0; i < 600; i++ {
		sim.Step(dt, verlet.Env{})
	}
	stretch := rope.Measure()/rope.Length() - 1
	fmt.Printf("rest %.0f, stretch under 2%%: %v, tip below the pin: %v\n",
		rope.Length(), stretch < 0.02, sim.Y[rope.Last] > 90)
	// Output: rest 100, stretch under 2%: true, tip below the pin: true
}
