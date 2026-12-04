package audio

import (
	"fmt"
	"math"

	"m31labs.dev/gosx/game"
	audiohost "m31labs.dev/gosx/game/audio/host"
	"m31labs.dev/gosx/game/audio/wav"
)

// FallbackSource supplies placeholder sound for clips that cannot play yet.
// GoSX ships no sounds; the game (or a tool such as Cicada) provides them.
//
// Fallback returns mono float32 samples in [-1, 1] at sampleRate Hz for the
// clip id, or ok=false when it has nothing for that id. It runs on the
// calling game goroutine, never in an audio callback, at most once per id and
// sample rate in each SFX pool; the pool keeps the uploaded buffer, not the
// slice, so the source may reuse or release it after returning.
type FallbackSource interface {
	Fallback(id string, sampleRate int) (samples []float32, ok bool)
}

type fallbackKey struct {
	id   string
	rate int
}

type fallbackBuffer struct {
	buffer Buffer // nil when the source had nothing for the id
	err    error
}

// PrepareFallback asks the configured FallbackSource for ids and uploads the
// results on the caller's goroutine. Use it during loading when those sounds
// must play without a first-miss cost. It does nothing when SFXConfig.Fallback
// is nil or ids is empty. Errors are cached; the first is returned. It does
// not fetch assets or start voices. Never call it from an audio callback.
func (s *SFX) PrepareFallback(ids ...string) error {
	if s.cfg.Fallback == nil {
		return nil
	}
	for _, id := range ids {
		if _, err := s.fallbackFor(id); err != nil {
			return err
		}
	}
	return nil
}

// fallbackFor serializes cold misses with warm-up, so each pool asks the
// source and uploads a given (id, sample rate) only once.
func (s *SFX) fallbackFor(id string) (Buffer, error) {
	host := s.mixer.host
	rate := 48000
	if clock, ok := host.(interface{ SampleRate() float64 }); ok {
		r := clock.SampleRate()
		if r >= 8000 && r <= 192000 {
			rate = int(math.Round(r))
		}
	}
	k := fallbackKey{id, rate}
	s.fallbackMu.Lock()
	defer s.fallbackMu.Unlock()
	if cached, ok := s.fallback[k]; ok {
		return cached.buffer, cached.err
	}
	var buffer Buffer
	pcm, ok := s.cfg.Fallback.Fallback(id, rate)
	var err error
	if ok {
		if pcmHost, isPCM := host.(audiohost.PCMHost); isPCM {
			buffer, err = pcmHost.CreatePCMBuffer(pcm, rate)
		} else {
			// Custom Hosts without direct PCM decode a WAV instead.
			data := wav.PCM16(1, rate, len(pcm), func(f, _ int) int16 {
				return int16(max(-1, min(1, pcm[f])) * 32767)
			})
			buffer, err = host.DecodeAudioData(data)
		}
	}
	if s.fallback == nil {
		s.fallback = make(map[fallbackKey]fallbackBuffer)
	}
	s.fallback[k] = fallbackBuffer{buffer, err}
	return buffer, err
}

// sfxBuffer prefers an asset on every request. Without a FallbackSource it
// loads synchronously and reports errors. With one, a clip that has no
// decoded buffer plays the source's placeholder while Library loads the real
// asset in the background; completion registers only the real asset, so the
// next play uses it. Existing one-shots finish normally. When the source has
// nothing for the id, the no-source behavior applies.
func (s *SFX) sfxBuffer(id game.AssetID) (game.AudioClip, Buffer, error) {
	p := s.player
	p.mu.Lock()
	clip, known := p.clips[id]
	buffer := p.buffers[id]
	p.mu.Unlock()
	if buffer != nil {
		return clip, buffer, nil
	}
	if s.cfg.Fallback != nil {
		placeholder, err := s.fallbackFor(string(id))
		if err != nil || placeholder != nil {
			if known && p.loader != nil {
				s.fallbackMu.Lock()
				if s.library == nil {
					s.library = NewLibrary(p)
				}
				library := s.library
				s.fallbackMu.Unlock()
				library.Load(clip, nil, nil)
			}
			if !known {
				clip = game.AudioClip{ID: id}
			}
			return clip, placeholder, err
		}
	}
	if !known {
		return clip, nil, fmt.Errorf("audio: unknown clip %q", id)
	}
	buffer, err := p.ensureBuffer(clip)
	return clip, buffer, err
}
