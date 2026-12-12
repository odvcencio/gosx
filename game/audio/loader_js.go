//go:build js && wasm

package audio

import (
	"fmt"
	"syscall/js"

	"m31labs.dev/gosx/client/jsutil"
)

// HTTPLoader loads clip bytes through the browser's fetch API. Unlike the
// native loader it links no net/http, so a game's wasm binary stays small.
// Call Load from a goroutine, never inside a syscall/js callback.
// maxEncodedClipBytes bounds one encoded clip download, as on native
// builds. Tests shrink it; production clips are far smaller.
var maxEncodedClipBytes = 64 << 20

type HTTPLoader struct{}

// Load implements ClipLoader.
func (HTTPLoader) Load(uri string) (data []byte, err error) {
	defer func() {
		if r := recover(); r != nil {
			err = fmt.Errorf("audio: GET %s: %v", uri, r)
		}
	}()
	fetch := js.Global().Get("fetch")
	if fetch.Type() != js.TypeFunction {
		return nil, fmt.Errorf("audio: GET %s: fetch is unavailable", uri)
	}
	resp, err := jsutil.AwaitPromise(fetch.Invoke(uri))
	if err != nil {
		return nil, fmt.Errorf("audio: GET %s: %w", uri, err)
	}
	if !resp.Get("ok").Bool() {
		return nil, fmt.Errorf("audio: GET %s: status %d", uri, resp.Get("status").Int())
	}
	// Stream the body chunk by chunk so an oversized (or endless) response
	// is refused as it arrives instead of being buffered whole first.
	if body := resp.Get("body"); body.Type() == js.TypeObject && body.Get("getReader").Type() == js.TypeFunction {
		reader := body.Call("getReader")
		for {
			res, err := jsutil.AwaitPromise(reader.Call("read"))
			if err != nil {
				return nil, fmt.Errorf("audio: GET %s: %w", uri, err)
			}
			if res.Get("done").Bool() {
				break
			}
			chunk := res.Get("value")
			n := chunk.Get("byteLength").Int()
			if len(data)+n > maxEncodedClipBytes {
				if cancel := reader.Get("cancel"); cancel.Type() == js.TypeFunction {
					_, _ = jsutil.AwaitPromise(reader.Call("cancel"))
				}
				return nil, fmt.Errorf("audio: GET %s: response exceeds %d bytes", uri, maxEncodedClipBytes)
			}
			part := make([]byte, n)
			js.CopyBytesToGo(part, chunk)
			data = append(data, part...)
		}
		return data, nil
	}
	buf, err := jsutil.AwaitPromise(resp.Call("arrayBuffer"))
	if err != nil {
		return nil, fmt.Errorf("audio: GET %s: %w", uri, err)
	}
	if buf.Get("byteLength").Int() > maxEncodedClipBytes {
		return nil, fmt.Errorf("audio: GET %s: response exceeds %d bytes", uri, maxEncodedClipBytes)
	}
	data = make([]byte, buf.Get("byteLength").Int())
	js.CopyBytesToGo(data, js.Global().Get("Uint8Array").New(buf))
	return data, nil
}
