// Fallback selection ports pixelcore (https://github.com/xikhar/pixelcore),
// commit 0f429331b51c02bf42aece0c371ec30704129adc.
// MIT License, Copyright (c) 2026 Shikhar.

package audio

import (
	"fmt"
	"math"

	"m31labs.dev/gosx/game"
	audiohost "m31labs.dev/gosx/game/audio/host"
	"m31labs.dev/gosx/game/audio/synth"
	"m31labs.dev/gosx/game/audio/wav"
)

// Test hook for counting actual renders, including during pool construction.
var renderFallback = synth.Render

type fallbackKey struct {
	synth.Sound
	rate int
}

type fallbackBuffer struct {
	buffer Buffer
	err    error
}

// PrepareFallback renders and uploads placeholders for ids on the caller's
// goroutine. Use it during loading when those sounds must play without a first-
// miss render cost. An empty list or DisableFallback does nothing. Duplicate
// resolver results share a buffer; errors are cached and the first is returned.
// It does not fetch assets or start voices. Never call it from an audio callback.
func (s *SFX) PrepareFallback(ids ...string) error {
	if s.cfg.DisableFallback {
		return nil
	}
	for _, id := range ids {
		if _, err := s.fallbackFor(id); err != nil {
			return err
		}
	}
	return nil
}

// fallbackFor serializes cold misses with warm-up, so each pool renders and
// uploads a (recipe, pitch, sample rate) only once. No PCM is retained globally.
func (s *SFX) fallbackFor(id string) (Buffer, error) {
	host := s.mixer.host
	rate := 48000
	if clock, ok := host.(interface{ SampleRate() float64 }); ok {
		r := clock.SampleRate()
		if r >= 8000 && r <= 192000 {
			rate = int(math.Round(r))
		}
	}
	recipe, pitch := synth.Resolve(id)
	k := fallbackKey{synth.Sound{Recipe: recipe, Pitch: pitch}, rate}
	s.fallbackMu.Lock()
	defer s.fallbackMu.Unlock()
	if cached, ok := s.fallback[k]; ok {
		return cached.buffer, cached.err
	}
	pcm, err := renderFallback(recipe, pitch, rate)
	var buffer Buffer
	if err == nil {
		if pcmHost, ok := host.(audiohost.PCMHost); ok {
			buffer, err = pcmHost.CreatePCMBuffer(pcm, rate)
		} else {
			// Compatibility with existing custom Hosts. Browser HostJS uses
			// direct PCM above and never awaits a decoder here.
			data := wav.PCM16(1, rate, len(pcm), func(f, _ int) int16 { return int16(pcm[f] * 32767) })
			buffer, err = host.DecodeAudioData(data)
		}
	}
	if s.fallback == nil {
		s.fallback = make(map[fallbackKey]fallbackBuffer)
	}
	s.fallback[k] = fallbackBuffer{buffer, err}
	return buffer, err
}

// sfxBuffer prefers an asset on every request. A pending load never delays a
// cue: Library deduplicates background fetching/decoding and remembers errors.
// Completion registers only the real asset, never the procedural placeholder.
// Existing one-shots finish normally; subsequent plays use the decoded asset.
func (s *SFX) sfxBuffer(id game.AssetID) (game.AudioClip, Buffer, error) {
	p := s.player
	p.mu.Lock()
	clip, known := p.clips[id]
	buffer := p.buffers[id]
	p.mu.Unlock()
	if buffer != nil {
		return clip, buffer, nil
	}
	if s.cfg.DisableFallback {
		if !known {
			return clip, nil, fmt.Errorf("audio: unknown clip %q", id)
		}
		buffer, err := p.ensureBuffer(clip)
		return clip, buffer, err
	}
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
	buffer, err := s.fallbackFor(string(id))
	return clip, buffer, err
}
