//go:build !js || !wasm

package audio

import (
	"testing"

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
