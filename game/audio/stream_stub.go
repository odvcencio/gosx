//go:build !js || !wasm

package audio

type stubStreamBackend struct {
	volume   float64
	rate     float64
	loop     bool
	position float64
	duration float64
	playing  bool
	routed   bool
}

func openPlatformStream(opts StreamOptions) (streamBackend, error) {
	return &stubStreamBackend{
		volume: opts.Volume,
		rate:   1,
		loop:   opts.Loop,
		routed: true,
	}, nil
}

func (b *stubStreamBackend) beginPlay() (func() error, error) {
	b.playing = true
	return nil, nil
}

func (b *stubStreamBackend) Pause() {
	b.playing = false
}

func (b *stubStreamBackend) Stop() {
	b.playing = false
	b.position = 0
}

func (b *stubStreamBackend) Close() {
	b.playing = false
	b.routed = false
}

func (b *stubStreamBackend) SetLoop(loop bool) {
	b.loop = loop
}

func (b *stubStreamBackend) SetVolume(volume float64) {
	b.volume = volume
}

func (b *stubStreamBackend) SetPlaybackRate(rate float64) {
	b.rate = rate
}

func (b *stubStreamBackend) Seek(seconds float64) {
	b.position = seconds
}

func (b *stubStreamBackend) Position() float64 {
	return b.position
}

func (b *stubStreamBackend) Duration() float64 {
	return b.duration
}

func (b *stubStreamBackend) Playing() bool {
	return b.playing
}

func (b *stubStreamBackend) Routed() bool {
	return b.routed
}
