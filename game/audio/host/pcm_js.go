//go:build js && wasm

package audiohost

import (
	"encoding/binary"
	"math"
	"syscall/js"
)

// CreatePCMBuffer copies mono samples directly into WebAudio storage. It does
// not wait for decodeAudioData, so it also works before the first gesture.
func (h *HostJS) CreatePCMBuffer(samples []float32, sampleRate int) (buffer Buffer, err error) {
	defer recoverAudio("create PCM buffer", &err)
	if h.closed {
		return nil, ErrClosed
	}
	if err := validatePCM(samples, sampleRate); err != nil {
		return nil, err
	}
	buf := h.ctx.Call("createBuffer", 1, len(samples), sampleRate)
	dst := buf.Call("getChannelData", 0)
	bytes := make([]byte, 4*len(samples))
	for i, sample := range samples {
		binary.LittleEndian.PutUint32(bytes[i*4:], math.Float32bits(sample))
	}
	array := js.Global().Get("Uint8Array").New(dst.Get("buffer"), dst.Get("byteOffset"), dst.Get("byteLength"))
	js.CopyBytesToJS(array, bytes)
	return buf, nil
}
