//go:build !js || !wasm

package audio

import (
	"fmt"
	"io"
	"net/http"
)

// HTTPLoader loads clip bytes with net/http.Get. It exists on native builds only;
// GOOS=js GOARCH=wasm builds get a fetch-based HTTPLoader (loader_js.go) that
// links no net/http.
// maxEncodedClipBytes bounds one encoded clip download. A response that
// crosses it is refused instead of buffering without limit. Tests shrink
// it; production clips are far smaller.
var maxEncodedClipBytes = 64 << 20

type HTTPLoader struct {
	// Client selects the HTTP client. A nil Client uses http.DefaultClient.
	Client *http.Client
}

// Load implements ClipLoader.
func (l HTTPLoader) Load(uri string) ([]byte, error) {
	client := l.Client
	if client == nil {
		client = http.DefaultClient
	}
	resp, err := client.Get(uri)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("audio: GET %s: status %d", uri, resp.StatusCode)
	}
	data, err := io.ReadAll(io.LimitReader(resp.Body, int64(maxEncodedClipBytes)+1))
	if err != nil {
		return nil, err
	}
	if len(data) > maxEncodedClipBytes {
		return nil, fmt.Errorf("audio: GET %s: response exceeds %d bytes", uri, maxEncodedClipBytes)
	}
	return data, nil
}
