package imagepipe

import (
	"fmt"
	"image"
	"runtime"
	"sync"
)

// Variant is one resized, encoded rung of a source image: Data is the
// finished, ready-to-write file content for Width at Format.
type Variant struct {
	Width  int
	Format Format
	Data   []byte
}

// Process is the package's one build-time entry point: it probes and fully
// decodes path once, resizes the decoded image to each width in widths
// (already capped by Ladder -- Process does not cap them itself), encodes
// every resize at every format in formats, and returns the source's
// intrinsic Dimensions plus every encoded Variant.
//
// Process performs no disk writes; the caller content-hashes and writes
// each Variant.Data itself.
func Process(path string, widths []int, formats []Format, opts EncodeOptions) (Dimensions, []Variant, error) {
	img, _, err := Decode(path)
	if err != nil {
		return Dimensions{}, nil, err
	}

	bounds := img.Bounds()
	dims := Dimensions{Width: bounds.Dx(), Height: bounds.Dy()}
	if dims.Width <= 0 || dims.Height <= 0 {
		return Dimensions{}, nil, fmt.Errorf("imagepipe: %s has no pixels (%dx%d)", path, dims.Width, dims.Height)
	}

	type encodeTask struct {
		index  int
		width  int
		format Format
		img    image.Image
	}
	tasks := make([]encodeTask, 0, len(widths)*len(formats))
	for _, width := range widths {
		resized, err := Resize(img, width)
		if err != nil {
			return Dimensions{}, nil, fmt.Errorf("imagepipe: resize %s to %dpx: %w", path, width, err)
		}
		for _, format := range formats {
			tasks = append(tasks, encodeTask{index: len(tasks), width: width, format: format, img: resized})
		}
	}
	variants := make([]Variant, len(tasks))
	if len(tasks) == 0 {
		return dims, variants, nil
	}
	workerCount := runtime.GOMAXPROCS(0)
	if workerCount < 1 {
		workerCount = 1
	}
	if workerCount > len(tasks) {
		workerCount = len(tasks)
	}
	type encodeResult struct {
		data []byte
		err  error
	}
	results := make([]encodeResult, len(tasks))
	jobs := make(chan int)
	var wg sync.WaitGroup
	for w := 0; w < workerCount; w++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for i := range jobs {
				task := tasks[i]
				results[i].data, results[i].err = Encode(task.img, task.format, opts)
			}
		}()
	}
	for i := range tasks {
		jobs <- i
	}
	close(jobs)
	wg.Wait()
	for i, task := range tasks {
		if results[i].err != nil {
			return Dimensions{}, nil, fmt.Errorf("imagepipe: encode %s at %dpx %s: %w", path, task.width, task.format, results[i].err)
		}
		variants[task.index] = Variant{Width: task.width, Format: task.format, Data: results[i].data}
	}
	return dims, variants, nil
}
