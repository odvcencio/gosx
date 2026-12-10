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
	dyeEvent        = "eulerian:smoke"
	cellWidth       = .03
	cellsX          = 96
	cellsY          = 136
	cellsZ          = 1
	cylinderX       = cellsX / 2
	cylinderY       = 46
	cylinderRadius  = 11.3
	tickHz          = 30
	spinUpTicks     = 75
	publishInterval = 100 * time.Millisecond
	groupsInFrame   = cellsX * cellsY / 4
	denseFrameBytes = groupsInFrame * 3
	dyeMaskBytes    = (groupsInFrame + 7) / 8
)

type dyeFrame struct {
	// Four square-root densities fit in three bytes. Cell order is X, Y, Z
	// from fastest to slowest, matching the solver and the texture adapter.
	// A shorter frame starts with one mask bit per group and omits empty groups.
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
	for y := range cellsY {
		for x := range cellsX {
			if cylinderCell(x, y) {
				grid.SetSolid([3]int{x, y, 0}, true)
			}
		}
	}
	// A smooth source below the cylinder makes the inlet immediately visible.
	for y := 3; y < 29; y++ {
		for x := cylinderX - 13; x < cylinderX+13; x++ {
			dx := (float64(x) + .5 - cylinderX) / 6.5
			weight := math.Exp(-dx*dx) * max(0, 1-float64(y-4)/29)
			grid.SetDensity([3]int{x, y, 0}, float32(weight))
		}
	}
	return &recording{
		grid:    grid,
		density: make([]float32, cellsX*cellsY*cellsZ),
	}
}

func cylinderCell(x, y int) bool {
	dx := float64(x) + .5 - cylinderX
	dy := float64(y) + .5 - cylinderY
	return dx*dx+dy*dy < cylinderRadius*cylinderRadius
}

func (s *recording) step() (fluid.ProjectionStats, error) {
	s.tick++
	phase := float64(s.tick)
	// The alternating source imbalance seeds the two sides of the wake.
	// All downstream streaks evolve with the solved velocity field.
	center := cylinderX + 1.7*math.Sin(phase*.081)
	dose := .76 + .18*math.Sin(phase*.097)
	lift := 2.95 + .34*math.Sin(phase*.065)
	for y := 6; y <= 10; y++ {
		for x := cylinderX - 15; x < cylinderX+15; x++ {
			dx := (float64(x) + .5 - center) / 12.7
			weight := max(0, 1-dx*dx)
			if weight == 0 {
				continue
			}
			s.grid.SetDensity([3]int{x, y, 0}, float32(dose*weight*weight))
			s.grid.SetFaceVelocity(1, [3]int{x, y + 1, 0}, float32(lift*weight))
			s.grid.SetFaceVelocity(0, [3]int{x, y, 0}, float32(.34*weight*math.Sin(phase*.081+.8)))
		}
	}
	return s.grid.Step(1.0/tickHz, fluid.StepOptions{
		Buoyancy: .6, DyeDecay: .64, DyeMacCormack: true, VorticityConfinement: 5.2,
		Projection: fluid.ProjectionOptions{
			CoarseBlockSize: 10, Iterations: 160, Tolerance: 2e-4,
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
			for {
				// Advance the first plume into its wake. Subsequent steps run
				// on the fixed wall-clock cadence and pause when idle.
				if s.tick >= spinUpTicks || stream.ClientCount() == 0 {
					<-ticker.C
				}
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
	packed := make([]byte, dyeMaskBytes, dyeMaskBytes+denseFrameBytes)
	for base := 0; base < len(s.density); base += 4 {
		a := quantizeDye(s.density[base])
		b := quantizeDye(s.density[base+1])
		c := quantizeDye(s.density[base+2])
		d := quantizeDye(s.density[base+3])
		if a|b|c|d != 0 {
			group := base / 4
			packed[group/8] |= 1 << (group % 8)
			packed = append(packed, a|(b<<6), (b>>2)|(c<<4), (c>>4)|(d<<2))
		}
	}
	if len(packed) >= denseFrameBytes {
		dense := make([]byte, denseFrameBytes)
		cursor := dyeMaskBytes
		for group := range groupsInFrame {
			if packed[group/8]&(1<<(group%8)) != 0 {
				copy(dense[group*3:group*3+3], packed[cursor:cursor+3])
				cursor += 3
			}
		}
		return dyeFrame{Density6: dense}
	}
	return dyeFrame{Density6: packed}
}

func quantizeDye(density float32) byte {
	// The first two levels map to the same background color as zero.
	code := byte(63*math.Sqrt(float64(max(0, min(density, 1)))) + .5)
	if code <= 2 {
		return 0
	}
	return code
}
