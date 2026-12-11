//go:build scene_webview

package main

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"image/png"
	"io"
	"log"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"time"

	"m31labs.dev/gosx"
	runtimehost "m31labs.dev/gosx/client/runtime/host"
	"m31labs.dev/gosx/desktop"
	"m31labs.dev/gosx/island"
	"m31labs.dev/gosx/server"
)

func main() {
	start := time.Now()
	root := flag.String("root", ".", "GoSX checkout or runtime root")
	hold := flag.Duration("hold", 0, "close automatically after the first complete frame and this duration")
	capture := flag.String("capture", "", "write the first complete 640×360 canvas frame to this PNG path")
	fixture := flag.String("fixture", "basic", "scene fixture: basic or textured")
	shadows := flag.Bool("shadows", true, "enable cast shadows in the textured fixture")
	flag.Parse()
	if err := runWebView(*root, *hold, *capture, *fixture, *shadows, start); err != nil {
		log.Fatal(err)
	}
}

type frameReady struct {
	Backend string  `json:"backend"`
	Failed  int     `json:"failed"`
	MountMS float64 `json:"mountMS"`
	Width   int     `json:"width"`
	Height  int     `json:"height"`
	PNG     string  `json:"png"`
}

func runWebView(root string, hold time.Duration, capture, fixture string, shadows bool, start time.Time) error {
	props, err := sceneFixture(fixture, shadows)
	if err != nil {
		return err
	}
	payload := props.SceneIR()
	digest := fixtureDigest(props)
	ready := make(chan frameReady, 1)
	web := server.New()
	web.SetRuntimeRoot(root)
	host := runtimehost.HostCompatibilityAsset
	web.Mount(host.Path, http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		w.Header().Set("Content-Type", "application/javascript; charset=utf-8")
		http.ServeContent(w, req, host.Name+".js", time.Time{}, bytes.NewReader(host.Source))
	}))
	script := "<script>" + readinessScript + "</script>"
	if capture != "" {
		script = "<script data-capture>" + readinessScript + "</script>"
	}
	web.Route("/", func(*http.Request) gosx.Node {
		r := island.NewRenderer("desktop-scene-comparison")
		config := props.EngineConfig()
		config.MountID = "comparison-scene"
		body := r.RenderEngine(config, gosx.Node{})
		return server.HTMLDocument(&server.DocumentContext{
			Title: "GoSX Scene3D · WebView2",
			Head:  gosx.Fragment(gosx.RawHTML(`<style>html,body{margin:0;background:`+background+`;overflow:hidden}</style>`+script), r.PageHead()),
			Body:  body,
		})
	})
	web.Mount("/probe/ready", http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		if req.Method != http.MethodPost {
			w.WriteHeader(http.StatusMethodNotAllowed)
			return
		}
		var sample frameReady
		if err := json.NewDecoder(http.MaxBytesReader(w, req.Body, 2<<20)).Decode(&sample); err != nil {
			http.Error(w, "invalid frame sample", http.StatusBadRequest)
			return
		}
		select {
		case ready <- sample:
		default:
		}
		w.WriteHeader(http.StatusNoContent)
	}))
	web.Mount("/probe/error", http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		if req.Method != http.MethodPost {
			w.WriteHeader(http.StatusMethodNotAllowed)
			return
		}
		if message, err := io.ReadAll(http.MaxBytesReader(w, req.Body, 4096)); err == nil {
			log.Printf("WebView2 page: %q", message)
		}
		w.WriteHeader(http.StatusNoContent)
	}))
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return err
	}
	service := &http.Server{Handler: web.Build(), ReadHeaderTimeout: 5 * time.Second}
	go func() { _ = service.Serve(listener) }()
	defer service.Close()

	cache, err := os.UserCacheDir()
	if err != nil {
		return err
	}
	app, err := desktop.New(desktop.Options{
		Title: "GoSX Scene3D · WebView2", Width: 960, Height: 600,
		AppID: "dev.gosx.example.scene-comparison", BackgroundColor: background,
		URL:         "http://" + listener.Addr().String(),
		UserDataDir: filepath.Join(cache, "gosx-scene-comparison"),
		GPU:         desktop.GPUOptions{Preference: desktop.GPUPreferenceHighPerformance},
	})
	if err != nil {
		return err
	}

	log.Printf("profile=webview2 scene=%s objects=%d viewport=%dx%d", digest, len(payload.Objects), viewportWidth, viewportHeight)
	result := make(chan error, 1)
	done := make(chan struct{})
	defer close(done)
	go func() {
		timeout := time.NewTimer(20 * time.Second)
		defer timeout.Stop()
		select {
		case sample := <-ready:
			var err error
			if sample.Backend != "webgpu" || sample.Failed != 0 || sample.Width != viewportWidth || sample.Height != viewportHeight {
				err = fmt.Errorf("unexpected WebView2 scene result: backend=%q failed=%d viewport=%dx%d", sample.Backend, sample.Failed, sample.Width, sample.Height)
			}
			if err == nil && capture != "" {
				err = writeCanvasCapture(capture, sample.PNG)
			}
			log.Printf("first_scene_complete_report_ms=%.3f mount_ms=%.3f backend=%s failed=%d viewport=%dx%d",
				float64(time.Since(start).Microseconds())/1000, sample.MountMS, sample.Backend, sample.Failed, sample.Width, sample.Height)
			result <- err
			if err != nil {
				_ = app.Close()
			} else if hold > 0 {
				timer := time.NewTimer(hold)
				defer timer.Stop()
				select {
				case <-timer.C:
					_ = app.Close()
				case <-done:
				}
			}
		case <-timeout.C:
			result <- errors.New("WebView2 did not report a complete Scene3D frame")
			_ = app.Close()
		case <-done:
		}
	}()
	if err := app.Run(); err != nil {
		return err
	}
	select {
	case err := <-result:
		return err
	default:
		return errors.New("WebView2 closed before completing a Scene3D frame")
	}
}

func writeCanvasCapture(path, dataURL string) error {
	encoded, ok := strings.CutPrefix(dataURL, "data:image/png;base64,")
	if !ok {
		return errors.New("WebView2 did not supply a canvas PNG")
	}
	raw, err := base64.StdEncoding.DecodeString(encoded)
	if err != nil {
		return fmt.Errorf("decode canvas PNG: %w", err)
	}
	config, err := png.DecodeConfig(bytes.NewReader(raw))
	if err != nil {
		return fmt.Errorf("inspect canvas PNG: %w", err)
	}
	if config.Width != viewportWidth || config.Height != viewportHeight {
		return fmt.Errorf("unexpected canvas PNG size %dx%d", config.Width, config.Height)
	}
	return os.WriteFile(path, raw, 0o644)
}

const readinessScript = `
const captureComparisonFrame = document.currentScript.hasAttribute("data-capture");
const reportComparisonError = message => {
  void fetch("/probe/error", { method: "POST", body: String(message).slice(0, 1000) }).catch(() => {});
};
window.addEventListener("error", event => reportComparisonError(event.message || event.target?.src || "resource error"), true);
window.addEventListener("unhandledrejection", event => reportComparisonError(event.reason));
document.addEventListener("gosx:scene3d:first-complete-frame", function (event) {
  const mount = event.target;
  const canvas = mount.querySelector("canvas");
  const detail = event.detail;
  fetch("/probe/ready", {
    method: "POST",
    headers: {"Content-Type": "application/json"},
    body: JSON.stringify({
      backend: mount.getAttribute("data-gosx-scene3d-backend") || "",
      failed: detail.failedResources,
      mountMS: detail.firstCompleteFrameMs,
      width: canvas ? canvas.width : 0,
      height: canvas ? canvas.height : 0,
      png: canvas && captureComparisonFrame ? canvas.toDataURL("image/png") : ""
    })
  });
}, {capture: true, once: true});
`
