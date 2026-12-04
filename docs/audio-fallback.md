# Placeholder sound effects

GoSX plays no sounds of its own. Sound effects and music are designed in
Cicada, the music language and workstation, and reach the game as assets. This
page covers the one hook GoSX offers for the gap before an asset is ready.

`audio.SFXConfig.Fallback` takes a `FallbackSource`. `SFX` asks it for a
placeholder when a clip has no asset, its load failed, or decoding is not done
yet. If you leave it nil, `SFX` behaves as before: an unknown clip is an error
and a known clip loads synchronously.

```go
type FallbackSource interface {
	// Fallback returns mono float32 samples in [-1, 1] at sampleRate Hz for
	// the clip id, or ok=false when it has nothing for that id.
	Fallback(id string, sampleRate int) (samples []float32, ok bool)
}
```

## Example: a fake source

This source returns a quiet constant buffer of 10 ms for two ids. A real game
returns audio it got from Cicada.

```go
type fake map[string]bool

func (f fake) Fallback(id string, rate int) ([]float32, bool) {
	if !f[id] {
		return nil, false
	}
	pcm := make([]float32, rate/100)
	for i := range pcm {
		pcm[i] = 0.1
	}
	return pcm, true
}

sfx := audio.NewSFX(mixer, player, audio.SFXConfig{
	Fallback: fake{"jump": true, "coin_get": true},
})
err := sfx.PrepareFallback("jump") // optional: pay the cost during loading
```

## Behavior

- `NewSFX` never calls the source.
- The first `Play` that needs a placeholder calls the source once on the
  calling game goroutine. The pool uploads the PCM and caches the buffer by id
  and host sample rate. Later plays reuse it. An `ok=false` answer is cached
  too, and the usual error or synchronous load applies.
- A known clip with a loader also starts one background load. When it decodes,
  the next play uses the real asset. Voices already playing finish with the
  placeholder. A failed load keeps the placeholder.
- A placeholder uses the same priorities, voice limits, volume, rate, buses and
  spatial controls as an asset.
- `SFX.PrepareFallback(ids...)` asks for ids ahead of time. It does nothing when
  `Fallback` is nil. Call it and `Play` outside audio callbacks.
- Hosts that implement `audiohost.PCMHost` (the browser host does) take the
  samples directly. Other hosts get a 16-bit WAV through `DecodeAudioData`.
