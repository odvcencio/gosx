//go:build e2e

// Opt-in CPU profile for the WebGPU Blackglass Coast beacon view, for
// debugging on a real GPU runner:
//
//	GOSX_BEACON_PROFILE=/absolute/output.cpuprofile go test -tags e2e -run TestBeaconSubmissionProfile ./e2e/
//
// Unset, the test skips and captures nothing.
package e2e

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/chromedp/cdproto/profiler"
	"github.com/chromedp/chromedp"
)

func TestBeaconSubmissionProfile(t *testing.T) {
	out := os.Getenv("GOSX_BEACON_PROFILE")
	if out == "" {
		t.Skip("set GOSX_BEACON_PROFILE=/absolute/output.cpuprofile on a GPU runner")
	}
	if !filepath.IsAbs(out) {
		t.Fatalf("GOSX_BEACON_PROFILE must be an absolute path, got %q", out)
	}
	requireRenderGPU(t)

	const backend = "webgpu"
	root := e2eRepoRoot(t)
	url := renderUpgradeServer(t, root, renderUpgradePage(t, "beacon-root", 1280, 720, beaconProps(t, backend, false)))
	browser := renderUpgradeBrowser(t, backend, 1280, 720, `window.__gosx_scene3d_perf=true`)
	browser.navigate(t, url+"/")

	mounted := false
	for deadline := time.Now().Add(90 * time.Second); time.Now().Before(deadline); time.Sleep(500 * time.Millisecond) {
		var active string
		browser.eval(t, `document.querySelector('[data-gosx-scene3d-mounted]')?.getAttribute('data-gosx-scene3d-backend')||''`, &active)
		if active == backend {
			mounted = true
			break
		}
	}
	if !mounted {
		t.Fatalf("%s never mounted; pageErrors=%v console=%s", backend, browser.PageErrors(), browser.Console())
	}
	time.Sleep(4 * time.Second) // asset loads and pipeline compiles settle

	if err := chromedp.Run(browser.ctx, profiler.Enable(), profiler.SetSamplingInterval(100), profiler.Start()); err != nil {
		t.Fatalf("start profiler: %v", err)
	}
	time.Sleep(5 * time.Second)

	var prof *profiler.Profile
	if err := chromedp.Run(browser.ctx, chromedp.ActionFunc(func(c context.Context) error {
		var err error
		prof, err = profiler.Stop().Do(c)
		return err
	})); err != nil {
		t.Fatalf("stop profiler: %v", err)
	}
	data, err := json.Marshal(prof)
	if err != nil {
		t.Fatalf("marshal profile: %v", err)
	}
	if err := os.WriteFile(out, data, 0o644); err != nil {
		t.Fatalf("write profile: %v", err)
	}
	t.Logf("wrote %s profile to %s", backend, out)

	if errors := browser.PageErrors(); len(errors) != 0 {
		t.Fatalf("page errors: %v", errors)
	}
}
