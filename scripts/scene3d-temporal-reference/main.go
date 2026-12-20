// Command scene3d-temporal-reference records matched, fixed-step WebGPU frames
// from the Scene3D benchmark museum. See docs/scene3d-image-quality.md.
package main

import (
	"context"
	_ "embed"
	"encoding/base64"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"log"
	"net/url"
	"os"
	"path/filepath"
	"time"

	"github.com/chromedp/cdproto/emulation"
	"github.com/chromedp/cdproto/network"
	"github.com/chromedp/cdproto/page"
	"github.com/chromedp/chromedp"
	"m31labs.dev/gosx/internal/toolscript"
	"m31labs.dev/gosx/perf"
)

//go:embed capture.ts
var captureJS string

const fps = 60
const stressDuration = 18
const panDuration = 3

type region struct {
	Name   string `json:"name"`
	X      int    `json:"x"`
	Y      int    `json:"y"`
	Width  int    `json:"w"`
	Height int    `json:"h"`
	Stride int    `json:"stride"`
	Depth  bool   `json:"depth,omitempty"`
}

type captureFrame struct {
	At      int      `json:"at"`
	Still   bool     `json:"still,omitempty"`
	Regions []region `json:"regions"`
}

type batchReceipt struct {
	Bytes  int             `json:"bytes"`
	Frames json.RawMessage `json:"frames"`
	Proof  json.RawMessage `json:"proof"`
}

func frameRequests(duration int) []captureFrame {
	frames := make([]captureFrame, fps*duration)
	for i := range frames {
		frames[i] = captureFrame{At: i, Regions: []region{}}
	}
	for _, shot := range []struct {
		start, frames int
		area          region
	}{
		{6*fps + 30, 30, region{Name: "approach", X: 445, Y: 265, Width: 1030, Height: 610, Stride: 1}},
		{12 * fps, 2 * fps, region{Name: "wires", X: 500, Y: 210, Width: 710, Height: 600, Stride: 1}},
		{14 * fps, 2 * fps, region{Name: "skinned", X: 435, Y: 270, Width: 1000, Height: 645, Stride: 1, Depth: true}},
		{16 * fps, 2 * fps, region{Name: "foliage", X: 580, Y: 370, Width: 920, Height: 690, Stride: 1, Depth: true}},
	} {
		for i := shot.start; i < shot.start+shot.frames; i++ {
			frames[i].Regions = append(frames[i].Regions, shot.area)
		}
		frames[shot.start+shot.frames/2].Still = true
	}
	for _, second := range []int{12, 14, 16} {
		cut := second * fps
		area := region{Name: fmt.Sprintf("cut-%d", second), Width: 480, Height: 270, Stride: 4}
		for i := cut - 1; i < cut+16; i++ {
			frames[i].Regions = append(frames[i].Regions, area)
		}
		frames[cut].Still = true
	}
	if duration > stressDuration {
		pan := region{Name: "wire-pan", X: 70, Y: 165, Width: 1000, Height: 640, Stride: 1, Depth: true}
		for i := stressDuration*fps - 1; i < len(frames); i++ {
			frames[i].Regions = append(frames[i].Regions, pan)
		}
		for second := stressDuration + 1; second < duration && second <= stressDuration+2; second++ {
			frames[second*fps].Still = true
		}
	}
	return frames
}

func targetURL(target, mode string, scale int, pan bool) (string, error) {
	u, err := url.Parse(target)
	if err != nil {
		return "", err
	}
	q := u.Query()
	for k, v := range map[string]string{"workload": "daylight-interior", "resolution": "1080p", "backend": "webgpu", "lights": "stress", "taa-reference": "stress"} {
		q.Set(k, v)
	}
	q.Del("taa-upscale")
	q.Del("taa-pan")
	if pan {
		q.Set("taa-pan", "on")
	}
	switch mode {
	case "native":
	case "upscale":
		q.Set("taa-upscale", "720p")
	case "reference":
		if scale != 2 && scale != 4 {
			return "", errors.New("reference scale must be 2 or 4")
		}
		q.Set("taa-reference", fmt.Sprintf("%dx", scale*scale))
	default:
		return "", fmt.Errorf("invalid mode %q", mode)
	}
	u.RawQuery = q.Encode()
	return u.String(), nil
}

func inject(code string) chromedp.Action {
	return chromedp.ActionFunc(func(ctx context.Context) error {
		_, err := page.AddScriptToEvaluateOnNewDocument(code).Do(ctx)
		return err
	})
}

func saveBatch(browser *perf.Driver, path string, size int) (err error) {
	f, err := os.Create(path + ".part")
	if err != nil {
		return err
	}
	defer func() {
		if err != nil {
			_ = f.Close()
			_ = os.Remove(f.Name())
		}
	}()
	for offset := 0; offset < size; {
		end := min(size, offset+512*1024)
		var encoded string
		if err := browser.Evaluate(fmt.Sprintf("window.__museumReferenceData(%d,%d)", offset, end), &encoded); err != nil {
			return err
		}
		data, err := base64.StdEncoding.DecodeString(encoded)
		if err != nil {
			return err
		}
		if len(data) != end-offset {
			return io.ErrUnexpectedEOF
		}
		if _, err := f.Write(data); err != nil {
			return err
		}
		offset = end
	}
	if err := f.Close(); err != nil {
		return err
	}
	return os.Rename(f.Name(), path)
}

func capture(browser *perf.Driver, out, mode, vendor string, scale, duration int, preview, movie bool) error {
	const ready = "#bench3d-gallery[data-state=ready]"
	const size = 44
	if err := chromedp.Run(browser.Context(), chromedp.WaitReady(ready, chromedp.ByQuery)); err != nil {
		return err
	}
	var setup json.RawMessage
	if err := browser.Evaluate(fmt.Sprintf("window.__museumReferenceSetup(%d,%t,%q,%t,%d)", scale, mode == "upscale", vendor, movie, duration), &setup); err != nil {
		return err
	}
	log.Printf("%s capture ready at %dx spatial sampling", mode, scale*scale)
	frames := frameRequests(duration)
	if preview {
		var stills []captureFrame
		for _, f := range frames {
			if f.Still {
				f.Regions = []region{}
				stills = append(stills, f)
			}
		}
		frames = stills
	}
	var groups [][]captureFrame
	for start := 0; start < len(frames); start += size {
		groups = append(groups, frames[start:min(len(frames), start+size)])
	}
	continuous := scale == 1 && !preview
	if continuous {
		input, err := json.Marshal(groups)
		if err != nil {
			return err
		}
		if err := browser.Evaluate(fmt.Sprintf("window.__museumReferenceSequence(%s,%d)", input, fps), nil); err != nil {
			return err
		}
		log.Printf("%s completed all %d steps before transfer", mode, len(frames))
	}
	var parts []map[string]any
	for i, group := range groups {
		read := fmt.Sprintf("window.__museumReferencePack(%d)", i)
		if !continuous {
			input, err := json.Marshal(group)
			if err != nil {
				return err
			}
			read = fmt.Sprintf("window.__museumReferenceBatch(%s,%d)", input, fps)
		}
		var result batchReceipt
		if err := browser.Evaluate(read, &result); err != nil {
			return fmt.Errorf("frame %d: %w", group[0].At, err)
		}
		file := fmt.Sprintf("%04d.bin.gz", group[0].At)
		if err := saveBatch(browser, filepath.Join(out, file), result.Bytes); err != nil {
			return err
		}
		parts = append(parts, map[string]any{"file": file, "requests": group, "receipt": result})
		if i%5 == 0 || i+1 == len(groups) {
			log.Printf("%s saved through frame %d", mode, group[len(group)-1].At)
		}
	}
	if movie {
		var bytes int
		if err := browser.Evaluate(fmt.Sprintf("window.__museumReferenceMovie(%d)", (duration-12)*fps), &bytes); err != nil {
			return err
		}
		if err := saveBatch(browser, filepath.Join(out, "stress.h264"), bytes); err != nil {
			return err
		}
	}
	return saveJSON(filepath.Join(out, "capture.json"), map[string]any{"mode": mode, "fps": fps, "scale": scale, "duration": duration, "preview": preview, "setup": setup, "parts": parts})
}

func saveJSON(path string, data any) error {
	f, err := os.Create(path)
	if err != nil {
		return err
	}
	return errors.Join(json.NewEncoder(f).Encode(data), f.Close())
}

func run() error {
	target := flag.String("url", "http://127.0.0.1:8080/demos/scene3d-bench", "served Scene3D Bench URL")
	mode := flag.String("mode", "native", "native, upscale, or reference")
	out := flag.String("out", "", "capture directory or timing JSON file")
	scale := flag.Int("scale", 4, "reference width multiplier (2 or 4)")
	vendor := flag.String("vendor", "", "optional expected WebGPU adapter vendor")
	preview := flag.Bool("preview", false, "capture only the inspection stills")
	movie := flag.Bool("movie", false, "save the stress sequence as a 60 Hz H.264 stream")
	pan := flag.Bool("pan", false, "extend the museum take with a three-second wire pan")
	timing := flag.Bool("timing", false, "write a real-time frame-timing JSON file to -out")
	resolve := flag.Bool("resolve", false, "sample TAA resolve timestamps during a separate -timing run")
	flag.Parse()
	if *out == "" {
		return errors.New("set -out to a new output directory")
	}
	if *preview && *movie {
		return errors.New("the stress movie needs the full sequence")
	}
	if (*timing && (*mode == "reference" || *movie || *preview)) || (*resolve && !*timing) {
		return errors.New("timing requires a candidate mode and a separate run from image capture")
	}
	u, err := targetURL(*target, *mode, *scale, *pan)
	if err != nil {
		return err
	}
	if *mode != "reference" {
		*scale = 1
	}
	duration := stressDuration
	if *pan {
		duration += panDuration
	}
	if !*timing {
		if err := os.Mkdir(*out, 0755); err != nil {
			return err
		}
	}
	browser, err := perf.New(perf.WithTimeout(8 * time.Minute))
	if err != nil {
		return err
	}
	defer browser.Close()
	motion, instrument := "reduce", []chromedp.Action{inject(toolscript.Compile(captureJS, "capture.ts"))}
	if *timing {
		motion, instrument = "no-preference", nil
		if err := perf.InjectDriver(browser); err != nil {
			return err
		}
	}
	if *resolve {
		instrument = append(instrument, inject(toolscript.Compile(resolveJS, "resolve.ts")))
	}
	setup := []chromedp.Action{network.Enable(), network.ClearBrowserCache(),
		emulation.SetDeviceMetricsOverride(1920, 1080, 1, false),
		emulation.SetEmulatedMedia().WithFeatures([]*emulation.MediaFeature{{Name: "prefers-reduced-motion", Value: motion}})}
	if err := chromedp.Run(browser.Context(), append(setup, instrument...)...); err != nil {
		return err
	}
	if err := browser.Navigate(u); err != nil {
		return err
	}
	if *timing {
		return recordTiming(browser, u, *out, *mode, *vendor, duration, *resolve)
	}
	return capture(browser, *out, *mode, *vendor, *scale, duration, *preview, *movie)
}

func main() {
	if err := run(); err != nil {
		log.Fatal(err)
	}
}
