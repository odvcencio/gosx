package capability

import (
	"fmt"
	"io"
	"sort"
	"strings"
)

//go:generate go run ./internal/supportguide -out ../../docs/scene3d-renderers.md

// WriteSupportTable writes a deterministic Markdown table of executable backend
// capability and material-fidelity rows for the renderer reference.
func WriteSupportTable(w io.Writer) error {
	var out strings.Builder
	out.WriteString("## Renderer features\n\n")
	out.WriteString("The table shows whether each renderer draws a feature. A supported feature can use an approximation. See the material table for shading details. Hardware certification is separate.\n\n")
	out.WriteString("Native is the Go renderer in `render/bundle`, which draws `scene/preview` images. Its column is tested on the CPU device. No GPU result is claimed.\n\n")
	out.WriteString("| Feature | WebGPU | WebGL2 | Canvas 2D | Native |\n| --- | --- | --- | --- | --- |\n")
	features := make([]string, 0, len(Matrix))
	for feature := range Matrix {
		features = append(features, string(feature))
	}
	sort.Strings(features)
	for _, id := range features {
		fmt.Fprintf(&out, "| %s |", markdownCell(id))
		for _, b := range allBackends {
			if Supports(b, Feature(id)) {
				out.WriteString(" supported |")
			} else {
				out.WriteString(" unsupported |")
			}
		}
		fmt.Fprintf(&out, " %s |\n", Native[Feature(id)].Level)
	}
	out.WriteString("\n## Native renderer gaps\n\n")
	out.WriteString("The native renderer reports each gap that a scene meets. Read `Result.Bundle.Diagnostics` from `scene/preview`, or `FrameStats` from `render/bundle`.\n\n")
	out.WriteString("| Feature | Native | What happens |\n| --- | --- | --- |\n")
	for _, id := range features {
		if note := Native[Feature(id)]; note.Level != NativeSupported {
			fmt.Fprintf(&out, "| %s | %s | %s |\n", markdownCell(id), note.Level, markdownCell(note.Why))
		}
	}
	for _, name := range nativeGapNames() {
		fmt.Fprintf(&out, "| %s | %s | %s |\n", markdownCell(name), NativeUnsupported, markdownCell(NativeGaps[name]))
	}
	out.WriteString("\n## Material fidelity\n\n")
	out.WriteString("Exact means the shader evaluates the published model for the listed inputs. Approximate means it substitutes a simpler calculation or omits an input. Canvas 2D draws no shaded materials.\n\n")
	out.WriteString("| Material feature | Renderer | Fidelity | What to expect |\n| --- | --- | --- | --- |\n")
	lobes := append([]Lobe(nil), AllLobes...)
	sort.Slice(lobes, func(i, j int) bool { return lobes[i] < lobes[j] })
	for _, lobe := range lobes {
		for _, b := range []Backend{BackendWebGPU, BackendWebGL} {
			note := FidelityOf(lobe, b)
			fmt.Fprintf(&out, "| %s | %s | %s | %s |\n", markdownCell(string(lobe)), b, note.Level, markdownCell(note.Why))
		}
	}
	n, err := io.WriteString(w, out.String())
	if n != out.Len() && err == nil {
		return io.ErrShortWrite
	}
	return err
}

func markdownCell(s string) string {
	s = strings.ReplaceAll(s, "\\", "\\\\")
	s = strings.ReplaceAll(s, "|", "\\|")
	s = strings.ReplaceAll(s, "\r\n", "<br>")
	s = strings.ReplaceAll(s, "\r", "<br>")
	s = strings.ReplaceAll(s, "\n", "<br>")
	return s
}
