package eulerian

import (
	"math"

	"m31labs.dev/gosx/sim/fluid"
)

const (
	cellWidth       = .03
	cellsX          = 96
	cellsY          = 136
	cellsZ          = 1
	cylinderX       = cellsX / 2
	cylinderY       = 46
	cylinderRadius  = 11.3
	TickRate        = 30
	groupsInFrame   = cellsX * cellsY / 4
	denseFrameBytes = groupsInFrame * 3
	dyeMaskBytes    = (groupsInFrame + 7) / 8
)

// Settings controls the inlet speed, direction and vorticity confinement.
type Settings struct {
	Lift      float32
	Crosswind float32
	Curl      float32
}

func DefaultSettings() Settings { return Settings{Lift: 1, Curl: 5.2} }

// Flow owns the planar cylinder wake. Each worker or server stream owns its own Flow.
type Flow struct {
	grid    *fluid.Grid
	tick    uint64
	density []float32
}

func NewFlow() *Flow {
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
	return &Flow{
		grid:    grid,
		density: make([]float32, cellsX*cellsY*cellsZ),
	}
}

func cylinderCell(x, y int) bool {
	dx := float64(x) + .5 - cylinderX
	dy := float64(y) + .5 - cylinderY
	return dx*dx+dy*dy < cylinderRadius*cylinderRadius
}

func (s *Flow) Step(settings Settings) (fluid.ProjectionStats, error) {
	s.tick++
	phase := float64(s.tick)
	// The alternating source imbalance seeds the two sides of the wake.
	// All downstream streaks evolve with the solved velocity field.
	center := cylinderX + 1.7*math.Sin(phase*.081)
	dose := .76 + .18*math.Sin(phase*.097)
	lift := float64(settings.Lift) * (2.95 + .34*math.Sin(phase*.065))
	side := math.Sin(phase*.081 + .8)
	for y := 6; y <= 10; y++ {
		for x := cylinderX - 15; x < cylinderX+15; x++ {
			dx := (float64(x) + .5 - center) / 12.7
			weight := max(0, 1-dx*dx)
			if weight == 0 {
				continue
			}
			s.grid.SetDensity([3]int{x, y, 0}, float32(dose*weight*weight))
			s.grid.SetFaceVelocity(1, [3]int{x, y + 1, 0}, float32(lift*weight))
			s.grid.SetFaceVelocity(0, [3]int{x, y, 0}, float32(.34*weight*side+weight*float64(settings.Crosswind)))
		}
	}
	return s.grid.Step(1.0/TickRate, fluid.StepOptions{
		Buoyancy: .6, DyeDecay: .64, DyeMacCormack: true, VorticityConfinement: settings.Curl,
		Projection: fluid.ProjectionOptions{
			CoarseBlockSize: 10, Iterations: 160, Tolerance: 2e-4,
			// Coefficients fitted by Eos on independent synthetic flows.
			FineRelaxation: 1.65, CoarseWeight: .5,
		},
	})
}

func (s *Flow) PackedDensity() []byte {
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
		return dense
	}
	return packed
}

func quantizeDye(density float32) byte {
	// The first two levels map to the same background color as zero.
	code := byte(63*math.Sqrt(float64(max(0, min(density, 1)))) + .5)
	if code <= 2 {
		return 0
	}
	return code
}

// Puff injects a soft spot of dye and entrains nearby fluid toward the
// stroke velocity. Coordinates are normalized from the lower left. The
// grid rejects closed faces and solid cells. Step projects the result.
func (s *Flow) Puff(x, y, vx, vy float32) {
	if !(x >= 0 && x <= 1 && y >= 0 && y <= 1 && vx >= -3 && vx <= 3 && vy >= -3 && vy <= 3) {
		return
	}
	x *= cellsX
	y *= cellsY
	const radius = 6
	s.grid.CopyDensity(s.density)
	for j := max(0, int(y)-radius); j < min(cellsY, int(y)+radius+1); j++ {
		for i := max(0, int(x)-radius); i < min(cellsX, int(x)+radius+1); i++ {
			dx, dy := float32(i)+.5-x, float32(j)+.5-y
			w := 1 - (dx*dx+dy*dy)/(radius*radius)
			if w <= 0 {
				continue
			}
			w *= w
			p := [3]int{i, j, 0}
			s.grid.SetDensity(p, max(s.density[j*cellsX+i], .9*w))
			for axis, v := range [2]float32{vx, vy} {
				old := s.grid.FaceVelocity(axis, p)
				s.grid.SetFaceVelocity(axis, p, old+w*(v-old))
			}
		}
	}
}
