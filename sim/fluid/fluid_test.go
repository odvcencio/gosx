package fluid

import (
	"bytes"
	"math"
	"testing"
)

func TestPressureProjectionWithSolidWalls(t *testing.T) {
	for _, size := range [][3]int{{24, 16, 1}, {12, 8, 6}} {
		grid, err := New(size, .1)
		if err != nil {
			t.Fatal(err)
		}
		for y := range size[1] {
			for z := range size[2] {
				grid.SetSolid([3]int{size[0] / 2, y, z}, true)
			}
		}
		for axis, f := range grid.velocity {
			for i := range f.now {
				grid.SetFaceVelocity(axis, coords(i, f.size), float32(math.Sin(float64(i)*.53)))
			}
		}
		stats, err := grid.Project(ProjectionOptions{Iterations: 256, Tolerance: 3e-5})
		if err != nil || !stats.Converged || stats.Before < 1 || stats.After > 3e-5 {
			t.Fatalf("%v: stats=%+v, err=%v", size, stats, err)
		}
		t.Logf("%v cells: RMS divergence %.6g → %.6g in %d iterations", size, stats.Before, stats.After, stats.Iterations)
		for y := range size[1] {
			for z := range size[2] {
				for x := size[0] / 2; x <= size[0]/2+1; x++ {
					if v := grid.FaceVelocity(0, [3]int{x, y, z}); v != 0 {
						t.Fatalf("solid wall leaked %g", v)
					}
				}
			}
		}
	}
}

func TestPressureGuessIsResidualChecked(t *testing.T) {
	makeGrid := func() *Grid {
		g, _ := New([3]int{2, 1, 1}, .5)
		g.SetFaceVelocity(0, [3]int{1, 0, 0}, 2)
		return g
	}
	g := makeGrid()
	good, err := g.Project(ProjectionOptions{Predict: func(problem PressureProblem, p []float32) bool {
		b, degree, ok := problem.Cell([3]int{0, 0, 0})
		p[0] = b / float32(degree)
		return ok
	}})
	if err != nil || !good.UsedPredictor || !good.Converged || good.Iterations != 0 {
		t.Fatalf("valid exact guess: %+v %v", good, err)
	}
	g = makeGrid()
	bad, err := g.Project(ProjectionOptions{Predict: func(_ PressureProblem, p []float32) bool {
		p[0] = float32(math.NaN())
		return true
	}})
	if err != nil || bad.UsedPredictor || !bad.Converged || bad.Iterations != 1 {
		t.Fatalf("invalid guess: %+v %v", bad, err)
	}
}

func TestSnapshotReplaysFluidWithObstacle(t *testing.T) {
	g, _ := New([3]int{17, 13, 1}, .1)
	for y := 0; y < 9; y++ {
		g.SetSolid([3]int{8, y, 0}, true)
	}
	g.SetDensity([3]int{6, 3, 0}, 1)
	g.SetFaceVelocity(1, [3]int{6, 4, 0}, 2)
	opts := StepOptions{Buoyancy: 3, DyeDecay: .25}
	if _, err := g.Step(1.0/60, opts); err != nil {
		t.Fatal(err)
	}
	f := g.DensityField()
	if f == nil || len(f.Data) != 17*13 || f.Data[8+3*17] != 0 || f.Data[6+3*17] == 1 {
		t.Fatal("expected advected and decayed density on the open side of the wall")
	}
	saved, err := g.MarshalBinary()
	if err != nil {
		t.Fatal(err)
	}
	var copyGrid Grid
	if err := copyGrid.UnmarshalBinary(saved); err != nil {
		t.Fatal(err)
	}
	if err := copyGrid.UnmarshalBinary(saved[:len(saved)-1]); err == nil {
		t.Fatal("truncated state accepted")
	}
	for i := 0; i < 8; i++ {
		left, e1 := g.Step(1.0/60, opts)
		right, e2 := copyGrid.Step(1.0/60, opts)
		if left != right || e1 != nil || e2 != nil {
			t.Fatalf("step %d differs: %+v %v / %+v %v", i, left, e1, right, e2)
		}
	}
	left, _ := g.MarshalBinary()
	right, _ := copyGrid.MarshalBinary()
	if !bytes.Equal(left, right) {
		t.Fatal("replayed state does not match")
	}
}

func TestCoarsePressureKeepsObstacleSeparatedRegions(t *testing.T) {
	g, _ := New([3]int{7, 1, 1}, 1)
	g.SetSolid([3]int{2, 0, 0}, true)
	g.SetFaceVelocity(0, [3]int{1, 0, 0}, 1)
	g.SetFaceVelocity(0, [3]int{4, 0, 0}, 2)
	_, err := g.Project(ProjectionOptions{Predict: func(p PressureProblem, dst []float32) bool {
		c, err := p.Coarsen(4)
		if err != nil || len(c.RHS) != 3 || len(c.ColIdx) != 2 {
			t.Fatalf("coarse graph combined disconnected regions: %+v %v", c, err)
		}
		if c.RowPtr[1] != 0 || c.ColIdx[0] != 2 || c.ColIdx[1] != 1 || c.Conductance[0] != 1 ||
			c.RHS[0] != 0 || c.RHS[1] != -2 || c.RHS[2] != 2 {
			t.Fatalf("wrong Galerkin pressure system: %+v", c)
		}
		if !c.Prolong(dst, []float32{1, 2, 3}) || dst[2] != 0 || dst[1] != 1 || dst[3] != 2 || dst[6] != 3 {
			t.Fatalf("wrong prolongation: %v", dst)
		}
		c.RHS = nil
		if c.Prolong(dst, nil) {
			t.Fatal("prolongation accepted pressure with the wrong original shape")
		}
		return false
	}})
	if err != nil {
		t.Fatal(err)
	}
}

func TestTwoLevelProjectionReusesAndInvalidatesGauge(t *testing.T) {
	g, err := New([3]int{12, 10, 8}, .15)
	if err != nil {
		t.Fatal(err)
	}
	seed := func() {
		for axis, f := range g.velocity {
			for i := range f.now {
				g.SetFaceVelocity(axis, coords(i, f.size), float32(math.Sin(float64(i)*.123)))
			}
		}
	}
	seed()
	opts := ProjectionOptions{CoarseBlockSize: 3, Iterations: 256, Tolerance: 1e-4}
	first, err := g.Project(opts)
	if err != nil || !first.UsedCoarse || !first.Converged {
		t.Fatalf("first projection: %+v %v", first, err)
	}
	factor := g.pressure.coarse
	seed()
	again, err := g.Project(opts)
	if err != nil || !again.Converged || g.pressure.coarse != factor {
		t.Fatalf("static obstacles did not reuse the coarse factor: %+v %v", again, err)
	}
	for y := range g.size[1] {
		for z := range g.size[2] {
			g.SetSolid([3]int{4, y, z}, true)
		}
	}
	seed()
	split, err := g.Project(opts)
	if err != nil || !split.UsedCoarse || !split.Converged || g.pressure.coarse == factor {
		t.Fatalf("obstacle change did not rebuild the pressure gauge: %+v %v", split, err)
	}
}

func TestSymmetricPressurePreconditioner(t *testing.T) {
	for _, options := range []ProjectionOptions{
		{FineRelaxation: -1},
		{FineRelaxation: 2},
		{FineRelaxation: float32(math.NaN())},
		{CoarseWeight: -1},
		{CoarseWeight: float32(math.Inf(1))},
	} {
		g, _ := New([3]int{3, 3, 1}, .15)
		if _, err := g.Project(options); err == nil {
			t.Fatalf("accepted invalid preconditioner options: %+v", options)
		}
	}

	g, _ := New([3]int{14, 11, 7}, .15)
	options := ProjectionOptions{
		Iterations: 256, Tolerance: 1e-4, CoarseBlockSize: 4,
		FineRelaxation: 1.65, CoarseWeight: .5,
	}
	for wall := 4; wall < 7; wall++ {
		if wall > 4 {
			for y := range g.size[1] {
				for z := range g.size[2] {
					g.SetSolid([3]int{wall - 1, y, z}, false)
				}
			}
		}
		for y := range g.size[1] {
			for z := range g.size[2] {
				g.SetSolid([3]int{wall, y, z}, true)
			}
		}
		for axis, faces := range g.velocity {
			for i := range faces.now {
				g.SetFaceVelocity(axis, coords(i, faces.size), float32(math.Sin(float64(i)*.123)))
			}
		}
		stats, err := g.Project(options)
		if err != nil || !stats.Converged || !stats.UsedCoarse || stats.Before < 1 || stats.After > float64(options.Tolerance) {
			t.Fatalf("wall at %d: pressure stats %+v, error %v", wall, stats, err)
		}
		// Each side of the wall must keep its own pressure gauge.
		for y := range g.size[1] {
			for z := range g.size[2] {
				if g.FaceVelocity(0, [3]int{wall, y, z}) != 0 || g.FaceVelocity(0, [3]int{wall + 1, y, z}) != 0 {
					t.Fatalf("velocity crossed the wall at (%d, %d, %d)", wall, y, z)
				}
			}
		}
	}
}

func TestSampleBoundaryAndPlanarClamping(t *testing.T) {
	// Flat x-fastest data for size {2, 1, 2}: z=0 layer {0, 1}, z=1 {20, 21}
	// (the unused y neighbours coincide because size[1] == 1).
	data := []float32{0, 1, 20, 21}
	size := [3]int{2, 1, 2}
	if got := sample(data, size, [3]float32{.25, -3, .5}); got != 10.25 {
		t.Fatalf("interior/planar mix = %g, want 10.25", got)
	}
	if got := sample(data, size, [3]float32{5, 0, -1}); got != 1 {
		t.Fatalf("high-x/low-z clamp = %g, want 1", got)
	}
	if got := sample(data, size, [3]float32{-1, 9, 5}); got != 20 {
		t.Fatalf("low-x/high-z clamp = %g, want 20", got)
	}
	if got := sample([]float32{7}, [3]int{1, 1, 1}, [3]float32{9, -9, 9}); got != 7 {
		t.Fatalf("degenerate 1x1x1 sample = %g, want 7", got)
	}
}

func TestPressureFinalBudgetIterationCount(t *testing.T) {
	g, _ := New([3]int{2, 1, 1}, .5)
	g.SetFaceVelocity(0, [3]int{1, 0, 0}, 2)
	stats, err := g.Project(ProjectionOptions{Iterations: 1})
	if err != nil || !stats.Converged || stats.Iterations != 1 {
		t.Fatalf("single-budget projection: %+v %v", stats, err)
	}
}

func TestExportedFieldSamplesAtCellCenters(t *testing.T) {
	for _, size := range [][3]int{{2, 2, 1}, {3, 2, 2}} {
		const cw = 1.0
		grid, err := New(size, cw)
		if err != nil {
			t.Fatal(err)
		}
		for z := range size[2] {
			for y := range size[1] {
				for x := range size[0] {
					v := float32(1 + x + 10*y + 100*z)
					if !grid.SetDensity([3]int{x, y, z}, v) {
						t.Fatalf("SetDensity z=%d y=%d x=%d rejected", z, y, x)
					}
				}
			}
		}
		f := grid.DensityField()
		for z := range size[2] {
			for y := range size[1] {
				for x := range size[0] {
					want := float32(1 + x + 10*y + 100*z)
					got := f.SampleScalar((float32(x)+0.5)*cw, (float32(y)+0.5)*cw, (float32(z)+0.5)*cw)
					if got != got || math.Abs(float64(got-want)) > 1e-6 {
						t.Fatalf("size %v cell (%d,%d,%d): sampled %v, want %v", size, x, y, z, got, want)
					}
				}
			}
		}
		// Velocity export shares the same bounds.
		vf := grid.VelocityField()
		if vf.Bounds.Min != [3]float32{0, 0, 0} || vf.Bounds.Max[2] != float32(size[2])*cw {
			t.Fatalf("velocity bounds = %+v, want outer faces", vf.Bounds)
		}
	}
}
