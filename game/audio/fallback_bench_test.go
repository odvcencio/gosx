//go:build !js || !wasm

package audio

import (
	"testing"

	"m31labs.dev/gosx/game"
	audiohost "m31labs.dev/gosx/game/audio/host"
)

var benchmarkSFX *SFX

func BenchmarkNewSFX(b *testing.B) {
	host := audiohost.NewStubHost()
	mixer := NewMixer(host)
	player := NewPlayer(host, mixer.Graph(), nil)
	b.ReportAllocs()
	for b.Loop() {
		benchmarkSFX = NewSFX(mixer, player, SFXConfig{})
	}
}

// Benchmark every one-shot at 48 kHz to identify the measured cost extremes.
func BenchmarkSFXPlayFirstMiss(b *testing.B) {
	for _, id := range []string{
		"jump", "land", "land_hard", "whoosh", "hit", "hurt", "pickup",
		"ignite", "ui_move", "ui_select", "ui_back", "dash", "step", "blip",
		"error", "death", "splash", "growl", "explosion", "generic",
	} {
		b.Run(id, func(b *testing.B) {
			b.StopTimer()
			host := audiohost.NewStubHost()
			mixer := NewMixer(host)
			player := NewPlayer(host, mixer.Graph(), nil)
			req := SFXRequest{Playback: game.AudioPlayback{Clip: game.AssetID(id)}}
			b.ReportAllocs()
			for i := 0; i < b.N; i++ {
				b.StopTimer()
				// Every pool is fresh; measure only its first Play call.
				sfx := NewSFX(mixer, player, SFXConfig{})
				b.StartTimer()
				v, err := sfx.Play(req)
				b.StopTimer()
				if err != nil {
					b.Fatal(err)
				}
				v.Stop()
			}
		})
	}
}
