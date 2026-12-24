//go:build scene_webview || scene_chrome

package main

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"image/png"
	"io"
	"log"
	"net"
	"net/http"
	"os"
	"strings"
	"time"

	"m31labs.dev/gosx"
	runtimehost "m31labs.dev/gosx/client/runtime/host"
	"m31labs.dev/gosx/island"
	"m31labs.dev/gosx/server"
)

type frameReady struct {
	Backend string  `json:"backend"`
	Failed  int     `json:"failed"`
	MountMS float64 `json:"mountMS"`
	Width   int     `json:"width"`
	Height  int     `json:"height"`
	PNG     string  `json:"png"`
}

// scenePage serves the fixture through GoSX's browser runtime on localhost.
// ready receives the first complete frame.
type scenePage struct {
	url     string
	ready   chan frameReady
	service *http.Server
}

func (p *scenePage) close() { _ = p.service.Close() }

func servePage(profile, root, capture, fixture string, shadows bool) (*scenePage, error) {
	props, err := sceneFixture(fixture, shadows)
	if err != nil {
		return nil, err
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
			Title: "GoSX Scene3D · Browser",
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
			log.Printf("browser page: %q", message)
		}
		w.WriteHeader(http.StatusNoContent)
	}))
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return nil, err
	}
	service := &http.Server{Handler: web.Build(), ReadHeaderTimeout: 5 * time.Second}
	go func() { _ = service.Serve(listener) }()
	log.Printf("profile=%s scene=%s objects=%d viewport=%dx%d", profile, digest, len(payload.Objects), viewportWidth, viewportHeight)
	return &scenePage{url: "http://" + listener.Addr().String(), ready: ready, service: service}, nil
}

// accept checks the browser's first frame and saves its canvas.
func (sample frameReady) accept(start time.Time, capture string) error {
	log.Printf("first_scene_complete_report_ms=%.3f mount_ms=%.3f backend=%s failed=%d viewport=%dx%d",
		float64(time.Since(start).Microseconds())/1000, sample.MountMS, sample.Backend, sample.Failed, sample.Width, sample.Height)
	if sample.Backend != "webgpu" || sample.Failed != 0 || sample.Width != viewportWidth || sample.Height != viewportHeight {
		return fmt.Errorf("unexpected browser scene result: backend=%q failed=%d viewport=%dx%d", sample.Backend, sample.Failed, sample.Width, sample.Height)
	}
	if capture == "" {
		return nil
	}
	return writeCanvasCapture(capture, sample.PNG)
}

func writeCanvasCapture(path, dataURL string) error {
	encoded, ok := strings.CutPrefix(dataURL, "data:image/png;base64,")
	if !ok {
		return errors.New("the browser did not supply a canvas PNG")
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
setTimeout(async () => {
  const adapter = await navigator.gpu?.requestAdapter().catch(error => error);
  const backend = document.querySelector("[data-gosx-scene3d-backend]")?.getAttribute("data-gosx-scene3d-backend");
  reportComparisonError("after 20 s: WebGPU adapter " + (adapter?.info ? adapter.info.vendor + " " + adapter.info.architecture : adapter) +
    ", Scene3D backend " + backend + ", page " + document.readyState);
}, 20000);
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
