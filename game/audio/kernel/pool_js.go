//go:build js && wasm

package kernel

import (
	"errors"
	"fmt"
	"slices"
	"sync"
	"syscall/js"
	"time"

	audio "m31labs.dev/gosx/game/audio"
	audiohost "m31labs.dev/gosx/game/audio/host"
	"m31labs.dev/gosx/game/audio/worklet"
)

// PoolConfig describes the sample pool of a mixer's audio context.
type PoolConfig struct {
	// Mixer supplies the AudioContext; its host must be the browser host.
	Mixer *audio.Mixer
	// Backend must have SamplePool set; its record layout is not used.
	Backend worklet.Backend
	// ProcessorPrefix and InlineProcessor load the processor as in Config.
	ProcessorPrefix string
	InlineProcessor bool
	// Timeout bounds the pool node's startup and sample acknowledgments.
	// Default 10 seconds.
	Timeout time.Duration
}

// Pool fills the sample pool of one audio context. Every node of the context
// reads it, so a recording is sent once however many scores play it.
type Pool struct {
	host    *audiohost.HostJS
	node    *audiohost.WorkletNodeJS
	timeout time.Duration

	mu      sync.Mutex
	held    map[string]bool
	waiting map[string][]chan error
	ready   chan struct{}
	closed  bool
}

// StartPool starts the pool node and returns when it is ready. Call it from a
// goroutine, after a user gesture has resumed the context.
func StartPool(cfg PoolConfig) (*Pool, error) {
	if cfg.Mixer == nil {
		return nil, errors.New("audio/kernel: PoolConfig.Mixer is required")
	}
	host, ok := cfg.Mixer.Host().(*audiohost.HostJS)
	if !ok {
		return nil, audiohost.ErrUnsupported
	}
	if !cfg.Backend.SamplePool {
		return nil, errors.New("audio/kernel: the backend has no sample pool")
	}
	var processor string
	switch {
	case cfg.InlineProcessor:
		processor = worklet.DataURL()
	case cfg.ProcessorPrefix != "":
		processor = cfg.ProcessorPrefix + worklet.Path()
	default:
		return nil, errors.New("audio/kernel: PoolConfig.ProcessorPrefix or PoolConfig.InlineProcessor is required")
	}
	timeout := cfg.Timeout
	if timeout <= 0 {
		timeout = 10 * time.Second
	}
	if err := host.AddWorkletModule(processor); err != nil {
		return nil, err
	}
	p := &Pool{host: host, timeout: timeout, held: map[string]bool{}, waiting: map[string][]chan error{}, ready: make(chan struct{})}
	node, err := host.NewSamplePool(cfg.Backend)
	if err != nil {
		return nil, err
	}
	p.node = node
	node.OnMessage(p.onMessage)
	node.OnError(func(err error) { p.finish("", err) })
	select {
	case <-p.ready:
		return p, nil
	case <-time.After(timeout):
		_ = node.Close()
		return nil, errors.New("audio/kernel: the sample pool did not start in time")
	}
}

func (p *Pool) onMessage(data js.Value) {
	switch data.Get("t").String() {
	case worklet.MsgReady:
		select {
		case <-p.ready:
		default:
			close(p.ready)
		}
	case worklet.MsgStored:
		p.finish(data.Get("id").String(), nil)
	case worklet.MsgReject:
		if r := data.Get("r"); r.Type() == js.TypeString {
			p.finish(r.String(), errors.New(data.Get("e").String()))
		}
	case worklet.MsgError:
		p.finish("", errors.New(data.Get("e").String()))
	}
}

// finish answers the waiters of key (all of them when key is empty).
func (p *Pool) finish(key string, err error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if err == nil && key != "" {
		p.held[key] = true
	}
	for k, list := range p.waiting {
		if key != "" && k != key {
			continue
		}
		for _, ch := range list {
			ch <- err
		}
		delete(p.waiting, k)
	}
}

// Has reports whether the pool holds the recording.
func (p *Pool) Has(id uint64) bool {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.held[worklet.SampleKey(id)]
}

// Put decodes encoded (an audio file the browser decodes: Ogg Opus, say) and
// hands it to the pool. The decoded buffer must have the length, rate and
// channel count need declares; otherwise Put returns an error and the pool is
// unchanged. It returns when the processor has stored the recording.
func (p *Pool) Put(need worklet.SampleNeed, encoded []byte) error {
	key := worklet.SampleKey(need.ID)
	p.mu.Lock()
	if p.closed {
		p.mu.Unlock()
		return audiohost.ErrClosed
	}
	if p.held[key] {
		p.mu.Unlock()
		return nil
	}
	p.mu.Unlock()
	buffer, err := p.host.DecodeAudioData(encoded)
	if err != nil {
		return fmt.Errorf("audio/kernel: decode sample %s: %w", key, err)
	}
	return p.awaitStored(key, func() error { return p.node.PutSample(need, buffer) })
}

func (p *Pool) awaitStored(key string, send func() error) error {
	done := make(chan error, 1)
	p.mu.Lock()
	if p.closed {
		p.mu.Unlock()
		return audiohost.ErrClosed
	}
	p.waiting[key] = append(p.waiting[key], done)
	p.mu.Unlock()
	defer p.removeWaiter(key, done)

	if err := send(); err != nil {
		return err
	}
	timer := time.NewTimer(p.timeout)
	defer timer.Stop()
	select {
	case err := <-done:
		return err
	case <-timer.C:
		return fmt.Errorf("audio/kernel: the pool did not store sample %s in time", key)
	}
}

func (p *Pool) removeWaiter(key string, done chan error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	waiters := p.waiting[key]
	if i := slices.Index(waiters, done); i >= 0 {
		waiters = slices.Delete(waiters, i, i+1)
		if len(waiters) == 0 {
			delete(p.waiting, key)
		} else {
			p.waiting[key] = waiters
		}
	}
}

// Close closes the pool node. Recordings it holds are released with the
// audio context's worklet scope, not here; nodes that already started keep
// their copies.
func (p *Pool) Close() error {
	p.mu.Lock()
	p.closed = true
	p.mu.Unlock()
	p.finish("", audiohost.ErrClosed)
	return p.node.Close()
}
