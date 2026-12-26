//go:build browser

package perf

import (
	"context"
	"encoding/json"
	"testing"
	"time"

	"github.com/chromedp/cdproto/cdp"
	"github.com/chromedp/cdproto/systeminfo"
	"github.com/chromedp/chromedp"
)

// A browser without a GPU draws pages on the CPU and only WebGL on SwiftShader.
// The WebGL pin has to do the same. If SwiftShader draws the page as well, the
// first frame takes over a second and LCP measures the emulation, not the page.
func TestWebGLBackendDrawsThePageOnTheCPU(t *testing.T) {
	d, err := New(WithHeadless(true), WithTimeout(30*time.Second), WithBackend(BackendWebGL))
	d = requireStartedDriver(t, d, err)
	var renderer string
	if err := d.Evaluate(`(() => {
		const gl = document.createElement("canvas").getContext("webgl2");
		const info = gl && gl.getExtension("WEBGL_debug_renderer_info");
		return info ? gl.getParameter(info.UNMASKED_RENDERER_WEBGL) : "";
	})()`, &renderer); err != nil {
		t.Fatal(err)
	}
	if renderer == "" {
		t.Fatal("the WebGL pin offers no WebGL2 context")
	}
	status := map[string]string{}
	if err := chromedp.Run(d.Context(), chromedp.ActionFunc(func(ctx context.Context) error {
		gpu, _, _, _, err := systeminfo.GetInfo().Do(cdp.WithExecutor(ctx, chromedp.FromContext(ctx).Browser))
		if err != nil {
			return err
		}
		return json.Unmarshal(gpu.FeatureStatus, &status)
	})); err != nil {
		t.Fatal(err)
	}
	if got := status["gpu_compositing"]; got != "disabled_software" {
		t.Errorf("gpu_compositing = %q with %s, want disabled_software", got, renderer)
	}
}
