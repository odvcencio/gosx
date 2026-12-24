// Command supportguide builds the public renderer reference.
package main

import (
	"bytes"
	_ "embed"
	"flag"
	"fmt"
	"os"

	"m31labs.dev/gosx/scene/capability"
)

// backendSection is the part of the page that no table in scene/capability holds.
const backendSection = `## Backend capability, fallback and hardware evidence

WebGPU is the preferred browser backend when available; the renderer can fall back to WebGL2. Metal is not a browser-selectable backend: a browser may use Metal underneath WebGPU, but that does not establish a separate Metal renderer or parity. “Not claimed” means this reference has no capability or parity assertion, not that a feature is impossible. Hardware evidence means validated devices and configurations, not API support alone; see the [v1 support contract](scene3d-v1-support.md).

| Capability / feature | WebGPU | WebGL2 | Metal |
| --- | --- | --- | --- |
| Backend role | Preferred browser backend | Browser fallback | Not directly selectable in browser; may underlie WebGPU |
| HDR / EDR | Output-path and display dependent; no general hardware claim here | Output-path and display dependent; no general hardware claim here | Not a separately certified browser backend here |
| DAG | No parity claim in this reference | No parity claim in this reference | No separate renderer parity claim |
| DDGI | See ` + "`global-illumination`" + ` in the feature matrix below | See ` + "`global-illumination`" + ` in the feature matrix below | No separate renderer parity claim |
| VSM | See ` + "`virtual-shadow-maps`" + ` in the feature matrix below | See ` + "`virtual-shadow-maps`" + ` in the feature matrix below | No separate renderer parity claim |
| Splats | See [Gaussian splats](scene3d-splats.md); no backend parity claim here | See [Gaussian splats](scene3d-splats.md); no backend parity claim here | No separate renderer parity claim |
| Water wakes | Spectral ocean and water-system pools; see [water wakes](scene3d-water-wakes.md) | Not supported: the simulation is a WebGPU compute pass | No parity claim |
| Lit2D | Separate 2D renderer; see [Lit 2D reference](lit2d-oracle.md) | Separate 2D renderer; see [Lit 2D reference](lit2d-oracle.md) | No Scene3D parity claim |
| Hardware evidence | Consult the v1 support contract; no blanket certification implied | Consult the v1 support contract; no blanket certification implied | No standalone browser hardware certification implied |

`

// workerSection follows the tables. It is a file because it holds code quotes.
//
//go:embed worker.md
var workerSection string

func main() {
	out := flag.String("out", "", "Markdown destination")
	flag.Parse()
	if *out == "" {
		flag.Usage()
		os.Exit(2)
	}
	page, err := renderPage()
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
	if err := os.WriteFile(*out, page, 0644); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}

// renderPage returns the whole of docs/scene3d-renderers.md.
func renderPage() ([]byte, error) {
	var b bytes.Buffer
	b.WriteString("# Scene3D renderer reference\n\n")
	b.WriteString("Choose a browser renderer by the features your scene uses. The [v1 support contract](scene3d-v1-support.md) explains which combinations have hardware evidence.\n\n")
	b.WriteString("<!-- Generated from scene/capability with go generate ./scene/capability. -->\n\n")
	b.WriteString(backendSection)
	if err := capability.WriteSupportTable(&b); err != nil {
		return nil, err
	}
	b.WriteString("\n" + workerSection)
	return b.Bytes(), nil
}
