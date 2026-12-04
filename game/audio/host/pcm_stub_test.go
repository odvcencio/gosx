//go:build !js || !wasm

package audiohost

import "testing"

func TestStubPCMBuffer(t *testing.T) {
	host := NewStubHost()
	samples := []float32{-.5, 0, .5}
	b, err := host.CreatePCMBuffer(samples, 44100)
	if err != nil {
		t.Fatal(err)
	}
	pcm := b.(*PCMBuffer)
	samples[0] = 1
	if pcm.Samples[0] != -.5 || pcm.SampleRate != 44100 {
		t.Fatal("PCM buffer did not retain a private copy and rate")
	}
	if _, err := host.CreatePCMBuffer(nil, 48000); err == nil {
		t.Fatal("empty PCM accepted")
	}
	if _, err := host.CreatePCMBuffer(samples, 0); err == nil {
		t.Fatal("invalid sample rate accepted")
	}
}
