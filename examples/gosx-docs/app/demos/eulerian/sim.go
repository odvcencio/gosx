package eulerian

import (
	"log"
	"math"
	"sync"
	"sync/atomic"
	"time"

	"m31labs.dev/gosx/hub"
	"m31labs.dev/gosx/scene"
	"m31labs.dev/gosx/sim/fluid"
)

const (
	dyeEvent   = "eulerian:dye"
	cellWidth  = .12
	cellsX     = 22
	cellsY     = 20
	cellsZ     = 16
	maxPoints  = 768
	tickHz     = 30
	frameEvery = 3
)

var (
	baffleLow  = [3]int{8, 8, 5}
	baffleHigh = [3]int{16, 10, 12}
)

type dyeFrame struct {
	Count     int       `json:"count"`
	Positions []float32 `json:"positions"`
	Sizes     []float32 `json:"sizes"`
}

type recording struct {
	grid   *fluid.Grid
	tick   uint64
	latest atomic.Pointer[dyeFrame]
	once   sync.Once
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
	// Include a visible starting plume in the SSR snapshot.
	for y := 1; y < 7; y++ {
		for z := 6; z <= 10; z++ {
			for x := 7; x <= 12; x++ {
				dx, dz := float64(x)-9.5, float64(z)-8
				density := math.Exp(-.34*(dx*dx+dz*dz)) * (1 - float64(y)/8)
				grid.SetDensity([3]int{x, y, z}, float32(density))
			}
		}
	}
	s := &recording{grid: grid}
	s.publishFrame(nil)
	return s
}

func (s *recording) step() (fluid.ProjectionStats, error) {
	s.tick++
	pulse := float32(.85 + .32*math.Sin(float64(s.tick)*.045))
	for z := 7; z <= 9; z++ {
		for x := 8; x <= 11; x++ {
			s.grid.SetDensity([3]int{x, 1, z}, pulse)
			s.grid.SetFaceVelocity(1, [3]int{x, 2, z}, pulse*2.1)
		}
	}
	phase := float64(s.tick) * .03
	s.grid.SetFaceVelocity(0, [3]int{10, 2, 8}, float32(.35*math.Sin(phase)))
	return s.grid.Step(1.0/tickHz, fluid.StepOptions{
		Buoyancy: 1.4, DyeDecay: .46,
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
			var reportError bool
			for range ticker.C {
				if stream.ClientCount() == 0 {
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
				if s.tick%frameEvery == 0 {
					s.publishFrame(stream)
				}
			}
		}()
	})
}

func (s *recording) publishFrame(stream *hub.Hub) {
	field := s.grid.DensityField()
	const visible = .045
	occupied := 0
	for _, density := range field.Data {
		if density >= visible {
			occupied++
		}
	}
	frame := &dyeFrame{
		Positions: make([]float32, 0, 3*min(occupied, maxPoints)),
		Sizes:     make([]float32, 0, min(occupied, maxPoints)),
	}
	budget := min(occupied, maxPoints)
	var carry int
	for i, density := range field.Data {
		if density < visible {
			continue
		}
		carry += budget
		if carry < occupied {
			continue
		}
		carry -= occupied
		position := pointPosition(i)
		for axis, coordinate := range [3]float64{position.X, position.Y, position.Z} {
			// Stable subcell jitter softens the visible lattice without
			// introducing any visual motion independent of the fluid.
			noise := uint32(i+17) * uint32(2654435761-axis*911)
			jitter := (float64(noise>>24)/255 - .5) * cellWidth * .7
			frame.Positions = append(frame.Positions, roundFrame(coordinate+jitter))
		}
		frame.Sizes = append(frame.Sizes, roundFrame(3+22*math.Sqrt(float64(min(density, 1)))))
	}
	frame.Count = len(frame.Sizes)
	s.latest.Store(frame)
	if stream != nil {
		stream.Broadcast(dyeEvent, frame)
	}
}

func pointPosition(i int) scene.Vector3 {
	return scene.Vec3(
		(float64(i%cellsX)+.5-cellsX*.5)*cellWidth,
		(float64(i/cellsX%cellsY)+.5)*cellWidth,
		(float64(i/(cellsX*cellsY))+.5-cellsZ*.5)*cellWidth,
	)
}

func roundFrame(v float64) float32 { return float32(math.Round(v*1000) * .001) }
