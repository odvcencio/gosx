// Ported from pixelcore (https://github.com/xikhar/pixelcore), commit
// 0f429331b51c02bf42aece0c371ec30704129adc.
// MIT License, Copyright (c) 2026 Shikhar.

package synth

import (
	"errors"
	"math"
	"sync"
)

type cacheKey struct {
	Sound
	rate int
}

// Cache retains immutable PCM per (recipe, pitch, sample rate). Its zero value
// is ready to use. Render a fresh buffer instead if samples need modification.
type Cache struct {
	mu  sync.Mutex
	pcm map[cacheKey][]float32
}

// Render returns cached samples, rendering on the caller when first needed.
func (c *Cache) Render(recipe Recipe, pitch float64, sampleRate int) ([]float32, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	k := cacheKey{Sound{recipe, pitch}, sampleRate}
	if pcm, ok := c.pcm[k]; ok {
		return pcm, nil
	}
	pcm, err := Render(recipe, pitch, sampleRate)
	if err != nil {
		return nil, err
	}
	if c.pcm == nil {
		c.pcm = make(map[cacheKey][]float32)
	}
	c.pcm[k] = pcm
	return pcm, nil
}

// Render produces mono PCM in [-1, 1]. Valid sample rates are 8000..192000 Hz
// and pitches .1..4. Oscillators use exponential sweeps and percussive
// envelopes; noise uses pixelcore's mulberry32 seed 0x5eed and biquads.
func Render(recipe Recipe, pitch float64, sampleRate int) ([]float32, error) {
	if sampleRate < 8000 || sampleRate > 192000 || math.IsNaN(pitch) || math.IsInf(pitch, 0) || pitch < .1 || pitch > 4 {
		return nil, errors.New("synth: invalid pitch or sample rate")
	}
	duration := Duration(recipe)
	if duration == 0 {
		return nil, errors.New("synth: unknown recipe")
	}
	pcm := make([]float32, int(math.Round(duration*float64(sampleRate))))
	for _, r := range shots {
		if string(recipe) != r.name {
			continue
		}
		var white []float32
		for _, l := range r.layers {
			if l.q > 0 && white == nil {
				white = noiseBuffer(sampleRate)
			}
			renderLayer(pcm, white, l, pitch, sampleRate)
		}
		// A finite PCM buffer has no live node tail; finish its last 2 ms at zero.
		fade := min(len(pcm), sampleRate/500)
		for i := 0; i < fade; i++ {
			pcm[len(pcm)-1-i] *= float32(i) / float32(fade)
		}
		break
	}
	for _, b := range beds {
		if b.name != string(recipe) {
			continue
		}
		white := noiseBuffer(sampleRate)
		overlap := sampleRate / 4
		work := make([]float32, len(pcm)+overlap)
		var f biquad
		for i := range work {
			t := float64(i) / float64(sampleRate)
			freq := b.freq + math.Sin(2*math.Pi*b.lfoHz*t)*b.lfoDepth
			f.configure(b.filter, freq, b.q, sampleRate)
			v := f.tick(float64(white[i%len(white)]))
			if b.tone > 0 {
				v += .5 * oscillator("triangle", math.Mod(t*b.tone*pitch, 1), 0)
			}
			work[i] = float32(v * b.level)
		}
		for i := 0; i < overlap; i++ {
			a := float64(i) / float64(overlap-1) * math.Pi / 2
			j := len(pcm) + i
			work[j] = float32(float64(work[j])*math.Cos(a) + float64(work[i])*math.Sin(a))
		}
		copy(pcm, work[overlap:])
		// Smooth the tiny residual sample mismatch, including high-passed rain.
		for i := 0; i < 32; i++ {
			a := float32(i) / 31
			j := len(pcm) - 32 + i
			pcm[j] = pcm[j]*(1-a) + pcm[0]*a
		}
		break
	}
	// Preserve relative layer levels, scaling only if the sum would clip.
	peak := float32(1)
	for _, v := range pcm {
		peak = max(peak, float32(math.Abs(float64(v))))
	}
	if peak > 1 {
		for i := range pcm {
			pcm[i] /= peak
		}
	}
	return pcm, nil
}

func noiseBuffer(rate int) []float32 {
	out := make([]float32, rate)
	a := uint32(0x5eed)
	for i := range out {
		a += 0x6d2b79f5
		t := (a ^ (a >> 15)) * (a | 1)
		t ^= t + (t^(t>>7))*(t|61)
		out[i] = float32(float64(t^(t>>14))/4294967296*2 - 1)
	}
	return out
}

func renderLayer(pcm, white []float32, l layer, pitch float64, rate int) {
	f0, f1 := l.f0, l.f1
	if l.pitched {
		f0 *= pitch
		f1 *= pitch
	}
	first := int(math.Round(l.start * float64(rate)))
	end := min(len(pcm), first+int(math.Round((l.duration+.02)*float64(rate))))
	var f biquad
	phase := 0.0
	offset := int(math.Mod(l.offset, .9) * float64(rate))
	for i := first; i < end; i++ {
		t := float64(i-first) / float64(rate)
		u := min(t/l.duration, 1)
		freq := f0 * math.Pow(f1/f0, u)
		freq += l.lfoDepth * math.Sin(2*math.Pi*l.lfoHz*t)
		freq = min(max(1, freq), float64(rate)*.49)
		var v float64
		if l.q > 0 {
			f.configure(l.kind, freq, l.q, rate)
			v = f.tick(float64(white[(i-first+offset)%len(white)]))
		} else {
			v = oscillator(l.kind, phase, freq/float64(rate))
			phase = math.Mod(phase+freq/float64(rate), 1)
		}
		env := l.peak * t / l.attack
		if t >= l.attack {
			env = l.peak * math.Pow(.0008/l.peak, (min(t, l.duration)-l.attack)/(l.duration-l.attack))
		}
		if t > l.duration {
			env *= max(0, 1-(t-l.duration)/.02)
		}
		pcm[i] += float32(v * env)
	}
}

func oscillator(kind string, phase, step float64) float64 {
	switch kind {
	case "sine":
		return math.Sin(2 * math.Pi * phase)
	case "triangle":
		return 2 / math.Pi * math.Asin(math.Sin(2*math.Pi*phase))
	case "square":
		v := -1.0
		if phase < .5 {
			v = 1
		}
		return v + polyBLEP(phase, step) - polyBLEP(math.Mod(phase+.5, 1), step)
	default: // sawtooth; WebAudio's phase starts at a rising zero crossing.
		p := math.Mod(phase+.5, 1)
		return 2*p - 1 - polyBLEP(p, step)
	}
}

func polyBLEP(t, dt float64) float64 {
	if dt <= 0 {
		return 0
	}
	if t < dt {
		x := t / dt
		return 2*x - x*x - 1
	}
	if t > 1-dt {
		x := (t - 1) / dt
		return x*x + 2*x + 1
	}
	return 0
}

// WebAudio low/high pass Q is in dB; band pass Q is linear. host/dsp.go
// exposes graph nodes, not a PCM filter, so the sampler needs these equations.
type biquad struct{ b0, b1, b2, a1, a2, z1, z2 float64 }

func (b *biquad) configure(kind string, hz, q float64, rate int) {
	w := 2 * math.Pi * min(max(10, hz), float64(rate)*.49) / float64(rate)
	s, c := math.Sincos(w)
	quality := math.Pow(10, q/20)
	if kind == "bandpass" {
		quality = q
	}
	alpha := s / (2 * quality)
	a0 := 1 + alpha
	b.a1, b.a2 = -2*c/a0, (1-alpha)/a0
	switch kind {
	case "lowpass":
		b.b0, b.b1, b.b2 = (1-c)/(2*a0), (1-c)/a0, (1-c)/(2*a0)
	case "highpass":
		b.b0, b.b1, b.b2 = (1+c)/(2*a0), -(1+c)/a0, (1+c)/(2*a0)
	case "bandpass":
		b.b0, b.b1, b.b2 = alpha/a0, 0, -alpha/a0
	}
}

func (b *biquad) tick(x float64) float64 {
	y := b.b0*x + b.z1
	b.z1 = b.b1*x - b.a1*y + b.z2
	b.z2 = b.b2*x - b.a2*y
	return y
}
