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

// Process collects the variants from ProcessEach in width and format order.
// Call ProcessEach directly to write a ladder without retaining all its bytes.
func Process(path string, widths []int, formats []Format, opts EncodeOptions) (Dimensions, []Variant, error) {
	variants := make([]Variant, 0, len(widths)*len(formats))
	dims, err := ProcessEach(path, widths, formats, opts, func(v Variant) error {
		variants = append(variants, v)
		return nil
	})
	if err != nil {
		return Dimensions{}, nil, err
	}
	return dims, variants, nil
}

// ProcessEach decodes path once and emits variants in the order of widths,
// then formats. Use Ladder to cap the widths before calling it. The callback
// runs serially and may retain the bytes. Its first error stops delivery.
// A later error does not undo callbacks that already ran.
func ProcessEach(path string, widths []int, formats []Format, opts EncodeOptions, emit func(Variant) error) (Dimensions, error) {
	if emit == nil {
		return Dimensions{}, fmt.Errorf("imagepipe: nil variant callback")
	}
	img, _, err := Decode(path)
	if err != nil {
		return Dimensions{}, err
	}

	bounds := img.Bounds()
	dims := Dimensions{Width: bounds.Dx(), Height: bounds.Dy()}
	if dims.Width <= 0 || dims.Height <= 0 {
		return Dimensions{}, fmt.Errorf("imagepipe: %s has no pixels (%dx%d)", path, dims.Width, dims.Height)
	}
	if len(widths) == 0 {
		return dims, nil
	}

	// While the codecs work on one width, resize the next. Limit the
	// queue to those two widths even for a long ladder or a slow writer.
	type result struct {
		data []byte
		err  error
	}
	type job struct {
		src    image.Image
		format Format
		result *result
		done   *sync.WaitGroup
	}
	const window = 2
	workers := min(runtime.GOMAXPROCS(0), len(formats)*min(window, len(widths)))
	jobs := make(chan job, workers)
	var pool sync.WaitGroup
	for range workers {
		pool.Add(1)
		go func() {
			defer pool.Done()
			for j := range jobs {
				j.result.data, j.result.err = Encode(j.src, j.format, opts)
				j.done.Done()
			}
		}()
	}
	defer func() { close(jobs); pool.Wait() }()
	type rung struct {
		results []result
		done    sync.WaitGroup
	}
	var pending [window]rung
	flush := func(i int) error {
		r := &pending[i%window]
		r.done.Wait()
		for j, format := range formats {
			res := r.results[j]
			r.results[j] = result{}
			if res.err != nil {
				return fmt.Errorf("imagepipe: encode %s at %dpx %s: %w", path, widths[i], format, res.err)
			}
			if err := emit(Variant{Width: widths[i], Format: format, Data: res.data}); err != nil {
				return err
			}
		}
		return nil
	}
	for i, width := range widths {
		if i >= window {
			if err := flush(i - window); err != nil {
				return Dimensions{}, err
			}
		}
		resized, err := Resize(img, width)
		if err != nil {
			return Dimensions{}, fmt.Errorf("imagepipe: resize %s to %dpx: %w", path, width, err)
		}
		r := &pending[i%window]
		if r.results == nil {
			r.results = make([]result, len(formats))
		}
		r.done.Add(len(formats))
		for j, f := range formats {
			jobs <- job{src: resized, format: f, result: &r.results[j], done: &r.done}
		}
	}
	for i := max(0, len(widths)-window); i < len(widths); i++ {
		if err := flush(i); err != nil {
			return Dimensions{}, err
		}
	}
	return dims, nil
}
