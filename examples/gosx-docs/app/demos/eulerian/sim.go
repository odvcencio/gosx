package eulerian

import (
	"encoding/binary"
	"log"
	"math"
	"math/rand/v2"
	"sync"
	"sync/atomic"
	"time"

	"m31labs.dev/gosx/hub"
	"m31labs.dev/gosx/scene"
	"m31labs.dev/gosx/sim/fluid"
)

const (
	dyeEvent        = "eulerian:dye"
	cellWidth       = .12
	cellsX          = 22
	cellsY          = 20
	cellsZ          = 16
	maxPoints       = 768
	tickHz          = 30
	publishInterval = 100 * time.Millisecond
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

type packedDyeFrame struct {
	// Each record is three little-endian int16 millimetre offsets and a
	// uint8 size in quarter-pixel units. JSON encodes this slice as base64.
	Points16 []byte `json:"points16"`
}

type recording struct {
	grid   *fluid.Grid
	tick   uint64
	latest atomic.Pointer[dyeFrame]
	once   sync.Once

	density []float32
	order   []int
	fixedMM [][3]int16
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
	s := newRecording(grid)
	s.publishFrame(nil)
	return s
}

func newRecording(grid *fluid.Grid) *recording {
	s := &recording{
		grid:    grid,
		density: make([]float32, cellsX*cellsY*cellsZ),
		fixedMM: make([][3]int16, cellsX*cellsY*cellsZ),
	}
	for i := range s.fixedMM {
		p := pointPosition(i)
		for axis, coordinate := range [3]float64{p.X, p.Y, p.Z} {
			noise := uint32(i+17) * uint32(2654435761-axis*911)
			jitter := (float64(noise>>24)/255 - .5) * cellWidth * .7
			s.fixedMM[i][axis] = int16(math.Round((coordinate + jitter) * 1000))
		}
	}
	s.order = make([]int, len(s.fixedMM))
	for i := range s.order {
		s.order[i] = i
	}
	rand.New(rand.NewPCG(821, 389)).Shuffle(len(s.order), func(i, j int) {
		s.order[i], s.order[j] = s.order[j], s.order[i]
	})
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
					s.publishFrame(stream)
				}
			}
		}()
	})
}

func (s *recording) publishFrame(stream *hub.Hub) {
	s.grid.CopyDensity(s.density)
	const visible = .045
	// A fixed ranking avoids spatial bias when over budget and keeps
	// unchanged cells stable when nearby cells cross the density cutoff.
	frame := &dyeFrame{
		Positions: make([]float32, 0, 3*maxPoints),
		Sizes:     make([]float32, 0, maxPoints),
	}
	var points16 []byte
	if stream != nil {
		points16 = make([]byte, 0, 7*maxPoints)
	}
	for _, idx := range s.order {
		if s.density[idx] < visible {
			continue
		}
		if len(frame.Sizes) >= maxPoints {
			break
		}
		for _, mm := range s.fixedMM[idx] {
			frame.Positions = append(frame.Positions, float32(mm)/1000)
			if points16 != nil {
				points16 = binary.LittleEndian.AppendUint16(points16, uint16(mm))
			}
		}
		size := math.Round(4 * (2 + 15*math.Sqrt(float64(min(s.density[idx], 1)))))
		frame.Sizes = append(frame.Sizes, float32(size)/4)
		if points16 != nil {
			points16 = append(points16, uint8(size))
		}
	}
	frame.Count = len(frame.Sizes)
	s.latest.Store(frame)
	if points16 != nil {
		stream.Broadcast(dyeEvent, packedDyeFrame{Points16: points16})
	}
}

func pointPosition(i int) scene.Vector3 {
	return scene.Vec3(
		(float64(i%cellsX)+.5-cellsX*.5)*cellWidth,
		(float64(i/cellsX%cellsY)+.5)*cellWidth,
		(float64(i/(cellsX*cellsY))+.5-cellsZ*.5)*cellWidth,
	)
}
