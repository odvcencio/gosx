package voicerender

import (
	"encoding/binary"
	"math"
	"os"
	"path/filepath"

	"m31labs.dev/gosx/game/audio/speech/loudness"
)

// cache stores raw provider audio under its content hash, so a rerun with
// the same text, voice settings and provider makes no call. It holds
// provider output before trim and normalization, so changing a loudness
// target never re-bills.
type cache struct{ dir string }

func (c cache) path(key string) string { return filepath.Join(c.dir, key+".wav") }

func (c cache) has(key string) bool {
	if c.dir == "" {
		return false
	}
	_, err := os.Stat(c.path(key))
	return err == nil
}

func (c cache) get(key string) (loudness.Audio, bool) {
	if c.dir == "" {
		return loudness.Audio{}, false
	}
	data, err := os.ReadFile(c.path(key))
	if err != nil {
		return loudness.Audio{}, false
	}
	a, err := loudness.ParseWAV(data)
	if err != nil {
		return loudness.Audio{}, false // a corrupt entry is a miss
	}
	return a, true
}

// canonicalAudio rounds samples to float32 precision: the representation
// the cache stores losslessly, so a cold render processes exactly what a
// warm render parses back.
func canonicalAudio(a loudness.Audio) loudness.Audio {
	out := loudness.Audio{Rate: a.Rate, Samples: make([]float64, len(a.Samples))}
	for i, v := range a.Samples {
		out.Samples[i] = float64(float32(v))
	}
	return out
}

// wavFloat32 encodes mono samples as a 32-bit float WAV, which ParseWAV
// reads back bit-exactly (unlike the 16-bit release encoding).
func wavFloat32(a loudness.Audio) []byte {
	data := make([]byte, 44+len(a.Samples)*4)
	copy(data, "RIFF")
	binary.LittleEndian.PutUint32(data[4:], uint32(len(data)-8))
	copy(data[8:], "WAVEfmt ")
	binary.LittleEndian.PutUint32(data[16:], 16)
	binary.LittleEndian.PutUint16(data[20:], 3)
	binary.LittleEndian.PutUint16(data[22:], 1)
	binary.LittleEndian.PutUint32(data[24:], uint32(a.Rate))
	binary.LittleEndian.PutUint32(data[28:], uint32(a.Rate*4))
	binary.LittleEndian.PutUint16(data[32:], 4)
	binary.LittleEndian.PutUint16(data[34:], 32)
	copy(data[36:], "data")
	binary.LittleEndian.PutUint32(data[40:], uint32(len(a.Samples)*4))
	for i, v := range a.Samples {
		binary.LittleEndian.PutUint32(data[44+i*4:], math.Float32bits(float32(v)))
	}
	return data
}

func (c cache) put(key string, a loudness.Audio) error {
	if c.dir == "" {
		return nil
	}
	if err := os.MkdirAll(c.dir, 0o755); err != nil {
		return err
	}
	tmp, err := os.CreateTemp(c.dir, "put-*")
	if err != nil {
		return err
	}
	_, werr := tmp.Write(wavFloat32(a))
	cerr := tmp.Close()
	if werr != nil || cerr != nil {
		os.Remove(tmp.Name())
		if werr != nil {
			return werr
		}
		return cerr
	}
	return os.Rename(tmp.Name(), c.path(key))
}
