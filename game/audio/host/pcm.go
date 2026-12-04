package audiohost

import "errors"

// PCMHost can create a mono buffer without an asynchronous file decoder.
// Creation belongs on a loading/control goroutine, never in an audio callback.
type PCMHost interface {
	SampleRate() float64
	CreatePCMBuffer(samples []float32, sampleRate int) (Buffer, error)
}

func validatePCM(samples []float32, sampleRate int) error {
	if len(samples) == 0 || sampleRate < 8000 || sampleRate > 192000 {
		return errors.New("audio: invalid PCM buffer")
	}
	return nil
}
