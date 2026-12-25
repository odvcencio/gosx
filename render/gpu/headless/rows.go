package headless

import (
	"runtime"
	"sync"
)

// parallelPixels is how many pixels a pass or a batch of triangles covers before its
// rows go to several processors. Below it, starting the goroutines costs more.
const parallelPixels = 4096

// inRows calls work for every row, split over the processors when the work covers
// enough pixels. Worker i gets row i and every step-th row after it. Pixels depend on no
// other pixel of the same target, so the picture is the same with any number of
// processors. A panic of a worker goes on in the caller.
func inRows(rows, pixels int, work func(first, step int)) {
	workers := min(runtime.GOMAXPROCS(0), rows)
	if workers < 2 || pixels < parallelPixels {
		work(0, 1)
		return
	}
	var group sync.WaitGroup
	var failure any
	var once sync.Once
	guarded := func(first int) {
		defer func() {
			if err := recover(); err != nil {
				once.Do(func() { failure = err })
			}
		}()
		work(first, workers)
	}
	for first := 1; first < workers; first++ {
		group.Add(1)
		//gosx:allow goroutine every worker writes its own rows and reads no other, so their order does not matter
		go func() {
			defer group.Done()
			guarded(first)
		}()
	}
	guarded(0)
	group.Wait()
	if failure != nil {
		panic(failure)
	}
}

// halfPass fills a half-float target with one call per pixel.
func halfPass(dst postTarget, pixel func(x, y int) [4]float32) {
	inRows(dst.h, dst.w*dst.h, func(first, step int) {
		for y := first; y < dst.h; y += step {
			for x := range dst.w {
				writeTextureHalf(dst.tex, -1, x, y, pixel(x, y))
			}
		}
	})
}

// triangleBatch collects the triangles of one instance, so that small ones share the
// cost of the goroutines.
type triangleBatch struct {
	triangles [][3]rasterVertex
	pixels    int // of the boxes around them
}

const triangleBatchSize = 512

var triangleBatches = sync.Pool{New: func() any {
	return &triangleBatch{triangles: make([][3]rasterVertex, 0, triangleBatchSize)}
}}

// newTriangleBatch returns an empty batch. The caller puts it back.
func newTriangleBatch() *triangleBatch {
	b := triangleBatches.Get().(*triangleBatch)
	b.triangles, b.pixels = b.triangles[:0], 0
	return b
}

func (b *triangleBatch) add(target rasterTarget, triangle [3]rasterVertex, shading *litProgram) {
	x0, y0, x1, y1 := triangleBox(target, &triangle)
	if x1 < x0 || y1 < y0 {
		return
	}
	b.pixels += (x1 - x0 + 1) * (y1 - y0 + 1)
	b.triangles = append(b.triangles, triangle)
	if len(b.triangles) == triangleBatchSize {
		b.flush(target, shading)
	}
}

// flush draws the triangles in their order. Every worker has its own copy of the
// program, which holds the side of the current triangle.
func (b *triangleBatch) flush(target rasterTarget, shading *litProgram) {
	if len(b.triangles) == 0 {
		return
	}
	inRows(target.height, b.pixels, func(first, step int) {
		own := shading
		if step > 1 && shading != nil {
			program := *shading
			own = &program
		}
		target := target
		target.firstRow, target.rowStep = first, step
		for i := range b.triangles {
			rasterizeTriangle(target, b.triangles[i], own)
		}
	})
	b.triangles, b.pixels = b.triangles[:0], 0
}

// firstRowFrom is the first row at or below minY that belongs to the target.
func (t *rasterTarget) firstRowFrom(minY int) int {
	if t.rowStep < 2 {
		return minY
	}
	return minY + ((t.firstRow-minY)%t.rowStep+t.rowStep)%t.rowStep
}
