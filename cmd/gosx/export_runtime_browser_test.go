package main

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"m31labs.dev/gosx/runtimetest"

	"github.com/chromedp/chromedp"

	"m31labs.dev/gosx"
	"m31labs.dev/gosx/browsertest"
	"m31labs.dev/gosx/buildmanifest"
	runtimehost "m31labs.dev/gosx/client/runtime/host"
	"m31labs.dev/gosx/island"
	"m31labs.dev/gosx/server"
)

func TestStaticExportMountsLegacyLayoutVideoAndStandaloneCompanion(t *testing.T) {
	dist, exported := t.TempDir(), t.TempDir()
	stageScript := func(name string) HashedAsset {
		t.Helper()
		body, err := os.ReadFile(runtimetest.File(t, name+".js"))
		if err != nil {
			t.Fatal(err)
		}
		hash := buildmanifest.ContentHash(body)
		file := name + "." + hash + ".js"
		mustWriteFile(t, filepath.Join(dist, "assets", "runtime", file), string(body))
		return HashedAsset{File: file, Hash: hash, Size: int64(len(body)), Integrity: buildmanifest.ContentIntegrity(body)}
	}
	video := stageScript("bootstrap-feature-video")
	manifest := &BuildManifest{Runtime: buildmanifest.RuntimeAssets{
		Bootstrap:               stageScript("bootstrap"),
		BootstrapRuntime:        stageScript("bootstrap-runtime"),
		BootstrapFeatureEngines: stageScript("bootstrap-feature-engines"),
		Features:                map[string]HashedAsset{"video": video},
	}}
	// The server now serves the host, navigation and companion scripts from
	// the build manifest, so the built root must list them.
	manifest.Runtime.Scripts = map[string]HashedAsset{}
	scripts := append(runtimehost.ManagedRuntimeAssets(), runtimehost.RuntimeAsset{Name: "navigation", Source: []byte(runtimehost.NavigationRuntime)})
	for _, asset := range scripts {
		hash := buildmanifest.ContentHash(asset.Source)
		file := asset.Name + "." + hash + ".js"
		mustWriteFile(t, filepath.Join(dist, "assets", "runtime", file), string(asset.Source))
		manifest.Runtime.Scripts[asset.Name] = HashedAsset{File: file, Hash: hash, Size: int64(len(asset.Source)), Integrity: buildmanifest.ContentIntegrity(asset.Source)}
	}
	data, err := json.Marshal(manifest)
	if err != nil {
		t.Fatal(err)
	}
	mustWriteFile(t, filepath.Join(dist, "build.json"), string(data))

	countdown, ok := runtimehost.LookupRuntimeAsset("/gosx/assets/runtime/navigation-countdown.js")
	if !ok {
		t.Fatal("countdown asset not found")
	}
	app := server.New()
	app.SetRuntimeRoot(dist)
	t.Cleanup(island.ResetManifestRoot)
	app.SetLayout(func(_ string, body gosx.Node) gosx.Node {
		return gosx.El("html", gosx.El("head",
			gosx.RawHTML(`<script defer data-gosx-navigation="true" src="`+runtimehost.NavigationRuntimePath+`"></script>`),
			gosx.RawHTML(`<script defer data-gosx-navigation-companion="countdown" src="`+countdown.Path+`"></script>`),
		), gosx.El("body", body))
	})
	app.Page("GET /", func(ctx *server.Context) gosx.Node {
		return gosx.Fragment(
			ctx.Runtime().Video(server.VideoProps{Src: "/clip.mp4"}),
			gosx.El("span", gosx.Attrs(gosx.Attr("id", "countdown"),
				gosx.Attr("data-gosx-countdown", "2000-01-01T00:00:00Z"),
				gosx.Attr("data-gosx-countdown-format", "mm:ss")), gosx.Text("waiting")),
		)
	})
	handler := app.Build()
	fetch := func(ref string) (string, error) {
		t.Helper()
		w := httptest.NewRecorder()
		handler.ServeHTTP(w, httptest.NewRequest(http.MethodGet, ref, nil))
		if w.Code != http.StatusOK {
			t.Fatalf("render %s: %d", ref, w.Code)
		}
		return w.Body.String(), nil
	}
	page, _ := fetch("/")
	refs := map[string]struct{}{}
	addExportRuntimeAssetRefs(refs, page)
	assetRefs := sortedExportRuntimeAssetRefs(refs)
	if err := stageEmbeddedRuntimeAssets(exported, assetRefs, fetch); err != nil {
		t.Fatal(err)
	}
	if err := stageStaticBuildAssets(dist, manifest, exported, exportManifest{AssetRefs: assetRefs}); err != nil {
		t.Fatal(err)
	}
	page, err = rewriteStaticExportHTMLWith("/", page, staticRewriteOptions{TelemetryOff: true})
	if err != nil {
		t.Fatal(err)
	}
	mustWriteFile(t, filepath.Join(exported, "index.html"), page)
	videoPath := "/gosx/assets/runtime/" + video.File
	t.Run("staged", func(t *testing.T) {
		for _, ref := range []string{videoPath, countdown.Path, runtimehost.NavigationRuntimePath} {
			if _, err := os.Stat(filepath.Join(exported, filepath.FromSlash(strings.TrimPrefix(ref, "/")))); err != nil {
				t.Error(err)
			}
		}
		if !strings.Contains(page, video.Integrity) {
			t.Error("the static export dropped the video integrity")
		}
	})
	t.Run("chromium", func(t *testing.T) {
		checkStaticRuntimeInChrome(t, exported, videoPath, video.Integrity, countdown.Path)
	})
}

func checkStaticRuntimeInChrome(t *testing.T, exported, videoPath, videoIntegrity, countdownPath string) {
	t.Helper()
	chrome := chromeForBrowserTest(t)
	site := httptest.NewServer(http.FileServer(http.Dir(exported)))
	t.Cleanup(site.Close)

	// browsertest.Start retries a slow Chrome launch and keeps its output. The
	// page budget starts after Chrome is up, so a slow start cannot spend it.
	started, err := browsertest.Start(t.Context(), chrome, "--no-sandbox")
	if err != nil {
		t.Fatal(err)
	}
	defer started.Close()
	ctx, cancelTimeout := context.WithTimeout(started.Context, 20*time.Second)
	defer cancelTimeout()
	var scripts []string
	err = chromedp.Run(ctx, chromedp.Navigate(site.URL),
		chromedp.Poll(`[...(window.__gosx?.engines?.values() || [])].some(engine => engine.handle?.video === document.querySelector('video'))`,
			nil, chromedp.WithPollingTimeout(8*time.Second)),
		chromedp.Poll(`document.getElementById('countdown').textContent === '0:00'`,
			nil, chromedp.WithPollingTimeout(8*time.Second)),
		chromedp.Evaluate(`performance.getEntriesByType('resource').map(entry => new URL(entry.name).pathname)`, &scripts),
	)
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{videoPath, countdownPath} {
		if !slices.Contains(scripts, want) {
			t.Errorf("static browser did not request %s, got %v", want, scripts)
		}
	}
	for _, path := range scripts {
		if path == "/gosx/bootstrap-feature-video.js" || strings.HasSuffix(path, "/navigation-countdown.js") {
			t.Errorf("static browser requested an unversioned alias: %s", path)
		}
	}
	var integrity string
	if err := chromedp.Run(ctx, chromedp.Evaluate(`document.querySelector('script[data-gosx-script="feature-video"]').integrity`, &integrity)); err != nil {
		t.Fatal(err)
	}
	if integrity != videoIntegrity {
		t.Errorf("video script integrity = %q, want %q", integrity, videoIntegrity)
	}
}
