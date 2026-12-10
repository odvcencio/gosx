package eulerian

import (
	"crypto/sha256"
	_ "embed"
	"fmt"
	"net/http"
	"sync"

	"github.com/evanw/esbuild/pkg/api"
)

//go:embed point-stream.ts
var pointStreamSource string

type streamAsset struct {
	body []byte
	hash string
}

var pointStreamAsset = sync.OnceValues(func() (streamAsset, error) {
	result := api.Transform(pointStreamSource, api.TransformOptions{
		Sourcefile:        "eulerian/point-stream.ts",
		Loader:            api.LoaderTS,
		Format:            api.FormatIIFE,
		Target:            api.ES2020,
		MinifyWhitespace:  true,
		MinifyIdentifiers: true,
		MinifySyntax:      true,
	})
	if len(result.Errors) > 0 {
		return streamAsset{}, fmt.Errorf("compile Eulerian point stream: %s", result.Errors[0].Text)
	}
	digest := sha256.Sum256(result.Code)
	return streamAsset{body: result.Code, hash: fmt.Sprintf("%x", digest[:8])}, nil
})

// PointStream serves the Eulerian page's TypeScript adapter after compilation.
func PointStream(w http.ResponseWriter, r *http.Request) {
	asset, err := pointStreamAsset()
	if err != nil {
		http.Error(w, "Eulerian point stream unavailable", http.StatusInternalServerError)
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
