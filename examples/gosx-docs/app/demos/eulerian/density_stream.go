//go:build !js || !wasm

package eulerian

import (
	"crypto/sha256"
	_ "embed"
	"fmt"
	"net/http"
	"sync"

	"github.com/evanw/esbuild/pkg/api"
)

//go:embed density-stream.ts
var densityStreamSource string

type streamAsset struct {
	body []byte
	hash string
}

var densityStreamAsset = sync.OnceValues(func() (streamAsset, error) {
	result := api.Transform(densityStreamSource, api.TransformOptions{
		Sourcefile:        "eulerian/density-stream.ts",
		Loader:            api.LoaderTS,
		Format:            api.FormatIIFE,
		Target:            api.ES2020,
		MinifyWhitespace:  true,
		MinifyIdentifiers: true,
		MinifySyntax:      true,
	})
	if len(result.Errors) > 0 {
		return streamAsset{}, fmt.Errorf("compile Eulerian density stream: %s", result.Errors[0].Text)
	}
	digest := sha256.Sum256(result.Code)
	return streamAsset{body: result.Code, hash: fmt.Sprintf("%x", digest[:8])}, nil
})

// DensityStream serves the Eulerian page's TypeScript adapter after compilation.
func DensityStream(w http.ResponseWriter, r *http.Request) {
	asset, err := densityStreamAsset()
	if err != nil {
		http.Error(w, "Eulerian density stream unavailable", http.StatusInternalServerError)
		return
	}
	if r.URL.Query().Get("v") != asset.hash {
		http.NotFound(w, r)
		return
	}
	w.Header().Set("Content-Type", "application/javascript; charset=utf-8")
	w.Header().Set("Cache-Control", "public, max-age=31536000, immutable")
	_, _ = w.Write(asset.body)
}
