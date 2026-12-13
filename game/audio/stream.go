package audio

import (
	"errors"
	"math"
	"strings"
	"sync"
)

// StreamOptions configures a streamed audio track backed by HTMLMediaElement
// and routed into a shared WebAudio mixer bus via gosxMixerRouteElement.
type StreamOptions struct {
	URL         string
	Bus         string  // Defaults to MusicBus ("music").
	Volume      float64 // Initial element gain in [0, 1]; <= 0 defaults to 1.
	Loop        bool
	Preload     string // Defaults to "metadata".
	CrossOrigin string // Defaults to "anonymous" for WebAudio CORS safety.
}

type streamBackend interface {
	// beginPlay mutates the backend under the track lock. Its optional
	// continuation waits for the browser promise without accessing the backend.
	beginPlay() (wait func() error, err error)
	Pause()
	Stop()
	Close()
	SetLoop(loop bool)
	SetVolume(volume float64)
	SetPlaybackRate(rate float64)
	Seek(seconds float64)
	Position() float64
	Duration() float64
	Playing() bool
	Routed() bool
}

// StreamTrack is a long-form audio stream played through HTMLMediaElement and
// routed into a WebAudio mixer bus instead of decoding the entire track into
// PCM RAM.
type StreamTrack struct {
	mu      sync.Mutex
	url     string
	bus     string
	closed  bool
	backend streamBackend
}

// OpenStream opens a streaming audio track without loading the entire asset
// into decoded AudioBuffer memory.
func OpenStream(opts StreamOptions) (*StreamTrack, error) {
	url := strings.TrimSpace(opts.URL)
	if url == "" {
		return nil, errors.New("audio: stream URL is required")
	}
	opts.URL = url
	if strings.TrimSpace(opts.Bus) == "" {
		opts.Bus = MusicBus
	}
	if opts.Volume <= 0 || math.IsNaN(opts.Volume) || math.IsInf(opts.Volume, 0) {
		opts.Volume = 1
	} else {
		opts.Volume = clamp01(opts.Volume)
	}
	if strings.TrimSpace(opts.Preload) == "" {
		opts.Preload = "metadata"
	}
	if opts.CrossOrigin == "" {
		opts.CrossOrigin = "anonymous"
	}
	backend, err := openPlatformStream(opts)
	if err != nil {
		return nil, err
	}
	return &StreamTrack{
		url:     opts.URL,
		bus:     opts.Bus,
		backend: backend,
	}, nil
}

// OpenStream opens a streaming music track routed to opts.Bus (defaulting to
// MusicBus) on this mixer.
func (m *Mixer) OpenStream(opts StreamOptions) (*StreamTrack, error) {
	if m == nil {
		return nil, errors.New("audio: nil mixer")
	}
	if strings.TrimSpace(opts.Bus) == "" {
		opts.Bus = MusicBus
	}
	// A stream opened through a mixer must observe that mixer's buses. The
	// platform backend routes through the page's shared mixer, so a mixer
	// whose host owns a private (non-shared) context cannot be honoured:
	// say so instead of silently bypassing the mixer's bus gains.
	if shared, ok := m.host.(interface{ Shared() bool }); ok && !shared.Shared() {
		return nil, ErrUnsupported
	}
	return OpenStream(opts)
}

// URL returns the stream source URL.
func (t *StreamTrack) URL() string {
	if t == nil {
		return ""
	}
	return t.url
}

// Bus returns the mixer bus ID the stream is routed to.
func (t *StreamTrack) Bus() string {
	if t == nil {
		return ""
	}
	return t.bus
}

// Play starts or resumes stream playback.
func (t *StreamTrack) Play() error {
	if t == nil {
		return errors.New("audio: stream is closed")
	}
	t.mu.Lock()
	if t.closed || t.backend == nil {
		t.mu.Unlock()
		return errors.New("audio: stream is closed")
	}
	wait, err := t.backend.beginPlay()
	t.mu.Unlock()
	if err != nil || wait == nil {
		return err
	}
	return wait()
}

// Pause pauses stream playback while retaining the current playback position.
func (t *StreamTrack) Pause() {
	if t == nil {
		return
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.closed || t.backend == nil {
		return
	}
	t.backend.Pause()
}

// Stop pauses stream playback and resets the position to 0.
func (t *StreamTrack) Stop() {
	if t == nil {
		return
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.closed || t.backend == nil {
		return
	}
	t.backend.Stop()
}

// Close releases the underlying streaming media element and WebAudio route.
func (t *StreamTrack) Close() {
	if t == nil {
		return
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.closed {
		return
	}
	t.closed = true
	if t.backend != nil {
		t.backend.Close()
		t.backend = nil
	}
}

// SetLoop sets whether the stream loops when reaching the end.
func (t *StreamTrack) SetLoop(loop bool) {
	if t == nil {
		return
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.closed || t.backend == nil {
		return
	}
	t.backend.SetLoop(loop)
}

// SetVolume sets the element gain multiplier in [0, 1]. Bus volume, mute and
// ducks apply downstream when routed through gosxMixerRouteElement.
func (t *StreamTrack) SetVolume(volume float64) {
	if t == nil {
		return
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.closed || t.backend == nil {
		return
	}
	t.backend.SetVolume(clamp01(volume))
}

// SetPlaybackRate sets the playback speed multiplier (> 0).
func (t *StreamTrack) SetPlaybackRate(rate float64) {
	if t == nil {
		return
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.closed || t.backend == nil {
		return
	}
	if math.IsNaN(rate) || math.IsInf(rate, 0) || rate <= 0 {
		return
	}
	t.backend.SetPlaybackRate(rate)
}

// Seek moves the playback position in seconds (>= 0).
func (t *StreamTrack) Seek(seconds float64) {
	if t == nil {
		return
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.closed || t.backend == nil {
		return
	}
	if math.IsNaN(seconds) || math.IsInf(seconds, 0) || seconds < 0 {
		seconds = 0
	}
	t.backend.Seek(seconds)
}

// Position returns the current playback offset in seconds.
func (t *StreamTrack) Position() float64 {
	if t == nil {
		return 0
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.closed || t.backend == nil {
		return 0
	}
	return t.backend.Position()
}

// Duration returns the reported track duration in seconds, or 0 if unknown.
func (t *StreamTrack) Duration() float64 {
	if t == nil {
		return 0
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.closed || t.backend == nil {
		return 0
	}
	return t.backend.Duration()
}

// Playing reports whether the stream is currently playing.
func (t *StreamTrack) Playing() bool {
	if t == nil {
		return false
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.closed || t.backend == nil {
		return false
	}
	return t.backend.Playing()
}

// Routed reports whether the stream is routed into the WebAudio mixer bus.
func (t *StreamTrack) Routed() bool {
	if t == nil {
		return false
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.closed || t.backend == nil {
		return false
	}
	return t.backend.Routed()
}
