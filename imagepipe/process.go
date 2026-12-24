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

// WorkerBudget is a semaphore shared by image processing pipelines. Each
// ProcessEach call reserves one slot for its caller, then uses only
// remaining slots for parallel encoders. Sharing a budget across concurrent
// ProcessEach calls prevents nested pipelines from multiplying concurrency.
type WorkerBudget struct {
	tokens chan struct{}
	limit  int
}

// NewWorkerBudget creates a worker budget with limit concurrent slots. A
// limit below one is treated as one.
func NewWorkerBudget(limit int) *WorkerBudget {
	if limit < 1 {
		limit = 1
	}
	return &WorkerBudget{tokens: make(chan struct{}, limit), limit: limit}
}

// Limit reports the maximum number of concurrent slots in the budget.
func (b *WorkerBudget) Limit() int {
	if b == nil {
		return 0
	}
	return b.limit
}

// acquire reserves one slot and returns its release function.
func (b *WorkerBudget) acquire() func() {
	b.tokens <- struct{}{}
	return func() { <-b.tokens }
}

// Acquire reserves one worker slot and returns a release function. It can be
// used by an outer source worker so its probe/decode/encode work shares this
// budget with ProcessEach's inner encoder workers.
func (b *WorkerBudget) Acquire() func() {
	return b.acquire()
}

func (b *WorkerBudget) tryAcquire() (func(), bool) {
	select {
	case b.tokens <- struct{}{}:
		return func() { <-b.tokens }, true
	default:
		return nil, false
	}
}

// Process collects the variants from ProcessEach in width and format order.
// Call ProcessEach directly to write a ladder without retaining all its bytes.
func Process(path string, widths []int, formats []Format, opts EncodeOptions) (Dimensions, []Variant, error) {
	return ProcessWithLimits(path, widths, formats, opts, DefaultImageLimits())
}

// ProcessWithLimits is Process with caller-configurable source image limits.
func ProcessWithLimits(path string, widths []int, formats []Format, opts EncodeOptions, limits Limits) (Dimensions, []Variant, error) {
	variants := make([]Variant, 0, len(widths)*len(formats))
	dims, err := ProcessEachWithOptions(path, widths, formats, opts, limits, nil, func(v Variant) error {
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
	return ProcessEachWithOptions(path, widths, formats, opts, DefaultImageLimits(), nil, emit)
}

// ProcessEachWithLimits is ProcessEach with caller-configurable source image limits.
func ProcessEachWithLimits(path string, widths []int, formats []Format, opts EncodeOptions, limits Limits, emit func(Variant) error) (Dimensions, error) {
	return ProcessEachWithOptions(path, widths, formats, opts, limits, nil, emit)
}

// ProcessEachWithBudget uses budget to coordinate encoder concurrency with
// other pipelines. A nil budget defaults to GOMAXPROCS worker slots.
func ProcessEachWithBudget(path string, widths []int, formats []Format, opts EncodeOptions, budget *WorkerBudget, emit func(Variant) error) (Dimensions, error) {
	return ProcessEachWithOptions(path, widths, formats, opts, DefaultImageLimits(), budget, emit)
}

// ProcessEachWithBudgetSlot uses a budget slot already held by the caller
// for the source worker. The slot remains reserved for the entire call; only
// additional free slots are used for parallel encoders. A nil budget falls
// back to ProcessEachWithBudget, which reserves its own caller slot.
func ProcessEachWithBudgetSlot(path string, widths []int, formats []Format, opts EncodeOptions, budget *WorkerBudget, emit func(Variant) error) (Dimensions, error) {
	if budget == nil {
		return ProcessEachWithBudget(path, widths, formats, opts, nil, emit)
	}
	return processEachWithOptions(path, widths, formats, opts, DefaultImageLimits(), budget, false, emit)
}

// ProcessEachWithOptions is ProcessEach with explicit image limits and an
// optional shared worker budget. A ProcessEach call reserves one budget slot
// for its caller; parallel encoder workers reserve additional slots only
// when available. Thus concurrent calls sharing a budget cannot exceed its
// limit even when each has many widths and formats.
func ProcessEachWithOptions(path string, widths []int, formats []Format, opts EncodeOptions, limits Limits, budget *WorkerBudget, emit func(Variant) error) (Dimensions, error) {
	return processEachWithOptions(path, widths, formats, opts, limits, budget, true, emit)
}

func processEachWithOptions(path string, widths []int, formats []Format, opts EncodeOptions, limits Limits, budget *WorkerBudget, acquireCaller bool, emit func(Variant) error) (Dimensions, error) {
	if emit == nil {
		return Dimensions{}, fmt.Errorf("imagepipe: nil variant callback")
	}
	if budget == nil {
		budget = NewWorkerBudget(runtime.GOMAXPROCS(0))
	}
	if acquireCaller {
		releaseCaller := budget.acquire()
		defer releaseCaller()
	}
	img, _, err := DecodeWithLimits(path, limits)
	if err != nil {
		return Dimensions{}, err
	}

	bounds := img.Bounds()
	dims := Dimensions{Width: bounds.Dx(), Height: bounds.Dy()}
	if dims.Width <= 0 || dims.Height <= 0 {
		return Dimensions{}, fmt.Errorf("imagepipe: %s has no pixels (%dx%d)", path, dims.Width, dims.Height)
	}
	if len(widths) == 0 || len(formats) == 0 {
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
	// The caller encodes the first format itself, so workers only get the
	// others. A slot reserved beyond that would sit idle and keep another
	// image waiting.
	maxWorkers := min(budget.Limit(), 1+(len(formats)-1)*min(window, len(widths)))
	var workerReleases []func()
	for range max(0, maxWorkers-1) {
		release, ok := budget.tryAcquire()
		if !ok {
			break
		}
		workerReleases = append(workerReleases, release)
	}
	jobs := make(chan job, len(workerReleases))
	var pool sync.WaitGroup
	for range len(workerReleases) {
		pool.Add(1)
		go func() {
			defer pool.Done()
			for j := range jobs {
				j.result.data, j.result.err = Encode(j.src, j.format, opts)
				j.done.Done()
			}
		}()
	}
	defer func() {
		close(jobs)
		pool.Wait()
		for _, release := range workerReleases {
			release()
		}
	}()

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
			encodeJob := job{src: resized, format: f, result: &r.results[j], done: &r.done}
			// The caller owns one slot and participates as an encoder.
			// If no additional worker slot is available, it handles every
			// format itself rather than blocking on a nonexistent worker.
			if j == 0 || len(workerReleases) == 0 {
				encodeJob.result.data, encodeJob.result.err = Encode(encodeJob.src, encodeJob.format, opts)
				encodeJob.done.Done()
			} else {
				jobs <- encodeJob
			}
		}
	}
	for i := max(0, len(widths)-window); i < len(widths); i++ {
		if err := flush(i); err != nil {
			return Dimensions{}, err
		}
	}
	return dims, nil
}
