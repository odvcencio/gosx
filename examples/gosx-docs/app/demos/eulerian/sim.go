package eulerian

import (
	"log"
	"math"
	"sync"
	"time"

	"m31labs.dev/gosx/hub"
	"m31labs.dev/gosx/sim/fluid"
)

const (
	dyeEvent        = "eulerian:dye"
	cellWidth       = .12
	cellsX          = 22
	cellsY          = 20
	cellsZ          = 16
	tickHz          = 30
	publishInterval = 100 * time.Millisecond
)

var (
	baffleLow  = [3]int{8, 8, 5}
	baffleHigh = [3]int{16, 10, 12}
)

type dyeFrame struct {
	// Four square-root densities fit in three bytes. Cell order is X, Y, Z
	// from fastest to slowest, matching the solver and the texture adapter.
	Density6 []byte `json:"density6"`
}

type recording struct {
	grid *fluid.Grid
	tick uint64
	once sync.Once

	density []float32
}

type publishSchedule struct {
	next time.Time
}

func (s *publishSchedule) due(now time.Time) bool {
	if s.next.IsZero() {
		s.next = now
	}
	if now.Before(s.next) {
		return false
	}
	// Preserve the deadline phase and skip any missed intervals.
	s.next = now.Add(publishInterval - now.Sub(s.next)%publishInterval)
	return true
}

func (s *publishSchedule) reset() {
	s.next = time.Time{}
}

func startRecording() *recording {
	grid, err := fluid.New([3]int{cellsX, cellsY, cellsZ}, cellWidth)
	if err != nil {
		panic(err)
	}
	for z := baffleLow[2]; z < baffleHigh[2]; z++ {
		for y := baffleLow[1]; y < baffleHigh[1]; y++ {
			for x := baffleLow[0]; x < baffleHigh[0]; x++ {
				grid.SetSolid([3]int{x, y, z}, true)
			}
		}
	}
	// Start with dye already in the inlet stream.
	for y := 1; y < 7; y++ {
		for z := 6; z <= 10; z++ {
			for x := 7; x <= 12; x++ {
				dx, dz := float64(x)-9.5, float64(z)-8
				density := math.Exp(-.34*(dx*dx+dz*dz)) * (1 - float64(y)/8)
				grid.SetDensity([3]int{x, y, z}, float32(density))
			}
		}
	}
	return &recording{
		grid:    grid,
		density: make([]float32, cellsX*cellsY*cellsZ),
	}
}

func (s *recording) step() (fluid.ProjectionStats, error) {
	s.tick++
	// Release distinct dye boluses into a continuous current so the mixing
	// around the baffle is visible throughout the demonstration.
	phase := float64(s.tick)
	dose := max(0, math.Sin(phase*.095))
	concentration := float32(.30 + .70*dose)
	lift := float32(2.4 + .23*math.Sin(phase*.051))
	for z := 7; z <= 9; z++ {
		for x := 8; x <= 11; x++ {
			s.grid.SetDensity([3]int{x, 1, z}, concentration)
			s.grid.SetFaceVelocity(1, [3]int{x, 2, z}, lift)
		}
	}
	s.grid.SetFaceVelocity(0, [3]int{10, 2, 8}, float32(.55*math.Sin(phase*.061)))
	return s.grid.Step(1.0/tickHz, fluid.StepOptions{
		Buoyancy: 1.25, DyeDecay: .64,
		Projection: fluid.ProjectionOptions{
			CoarseBlockSize: 4, Iterations: 128, Tolerance: 2e-4,
			// Coefficients fitted by Eos on independent synthetic flows.
			FineRelaxation: 1.65, CoarseWeight: .5,
		},
	})
}

func (s *recording) start(stream *hub.Hub) {
	s.once.Do(func() {
		go func() {
			ticker := time.NewTicker(time.Second / tickHz)
			defer ticker.Stop()
			var schedule publishSchedule
			var reportError bool
			for range ticker.C {
				if stream.ClientCount() == 0 {
					schedule.reset()
					continue
				}
				stats, err := s.step()
				if err != nil || !stats.Converged {
					if !reportError {
						log.Printf("eulerian demo pressure solve failed: divergence=%g err=%v", stats.After, err)
					}
					reportError = true
					continue
				}
				reportError = false
				if schedule.due(time.Now()) {
					stream.Broadcast(dyeEvent, s.dyeFrame())
				}
			}
		}()
	})
}

func (s *recording) dyeFrame() dyeFrame {
	s.grid.CopyDensity(s.density)
	packed := make([]byte, 0, len(s.density)*3/4)
	for base := 0; base < len(s.density); base += 4 {
		a := quantizeDye(s.density[base])
		b := quantizeDye(s.density[base+1])
		c := quantizeDye(s.density[base+2])
		d := quantizeDye(s.density[base+3])
		packed = append(packed, a|(b<<6), (b>>2)|(c<<4), (c>>4)|(d<<2))
	}
	return dyeFrame{Density6: packed}
}

func quantizeDye(density float32) byte {
	return byte(63*math.Sqrt(float64(max(0, min(density, 1)))) + .5)
}
