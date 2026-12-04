//go:build !js || !wasm

package audiohost

// PCMBuffer is the StubHost's in-memory mono buffer.
type PCMBuffer struct {
	Samples    []float32
	SampleRate int
}

// CreatePCMBuffer copies mono samples into an in-memory buffer.
func (h *StubHost) CreatePCMBuffer(samples []float32, sampleRate int) (Buffer, error) {
	if err := validatePCM(samples, sampleRate); err != nil {
		return nil, err
	}
	return &PCMBuffer{Samples: append([]float32(nil), samples...), SampleRate: sampleRate}, nil
}
