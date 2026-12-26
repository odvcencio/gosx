package perf

import (
	"context"
	"fmt"
	"strings"

	"github.com/chromedp/cdproto/page"
	"github.com/chromedp/chromedp"
	"m31labs.dev/gosx/browsertest"
)

const (
	// BackendAuto leaves renderer selection to browser defaults.
	BackendAuto = ""
	// BackendWebGPU pins headless Chromium to deterministic SwiftShader WebGPU.
	BackendWebGPU = "webgpu"
	// BackendWebGL pins headless Chromium to SwiftShader WebGL without WebGPU.
	BackendWebGL = "webgl"

	// DefaultRecoveryRetries is how many fresh-browser retries a recovered
	// page (for example webgpu-device-lost) gets before staying inconclusive.
	DefaultRecoveryRetries = 2
)

// NormalizeBackend validates and normalizes a Scene3D backend pin.
func NormalizeBackend(raw string) (string, error) {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case BackendAuto:
		return BackendAuto, nil
	case BackendWebGPU:
		return BackendWebGPU, nil
	case BackendWebGL:
		return BackendWebGL, nil
	default:
		return "", fmt.Errorf("unknown backend %q (want: webgpu, webgl)", raw)
	}
}

// GPUFlagsForBackend returns a fresh slice of Chromium launch flags for the
// given backend pin.
func GPUFlagsForBackend(backend string) []string {
	switch strings.ToLower(strings.TrimSpace(backend)) {
	case BackendWebGPU:
		return browsertest.SwiftShaderWebGPUFlags()
	case BackendWebGL:
		return []string{
			"--headless=new",
			"--use-gl=angle",
			"--use-angle=swiftshader",
			"--enable-unsafe-swiftshader",
			"--enable-webgl",
			"--ignore-gpu-blocklist",
			// The flags above would also draw the page itself on the emulated
			// GPU. Its first frame then takes over a second, which LCP counts
			// although no visitor sees it: without a GPU, Chrome draws pages
			// on the CPU and uses SwiftShader only for WebGL.
			"--disable-gpu-compositing",
		}
	default:
		return browsertest.HardwareOrSwiftShaderGPUFlags()
	}
}

// BackendSelectionScript returns the init script that pins Scene3D's backend
// choice before navigation, matching visual/ouroboros_pixel.go.
func BackendSelectionScript(backend string) string {
	switch strings.ToLower(strings.TrimSpace(backend)) {
	case BackendWebGL:
		return `window.__gosx_scene3d_force_webgl = true;`
	case BackendWebGPU:
		return `try { delete window.__gosx_scene3d_force_webgl; } catch (_err) { window.__gosx_scene3d_force_webgl = undefined; }`
	default:
		return ""
	}
}

// InjectBackendSelection registers the backend selection init script on ctx
// before navigation.
func InjectBackendSelection(ctx context.Context, backend string) error {
	normalized, err := NormalizeBackend(backend)
	if err != nil {
		return err
	}
	script := BackendSelectionScript(normalized)
	if script == "" {
		return nil
	}
	return chromedp.Run(ctx, chromedp.ActionFunc(func(ctx context.Context) error {
		_, err := page.AddScriptToEvaluateOnNewDocument(script).Do(ctx)
		return err
	}))
}

func filterHeadlessFlags(flags []string) []string {
	out := make([]string, 0, len(flags))
	for _, flag := range flags {
		if flag == "--headless" || strings.HasPrefix(flag, "--headless=") {
			continue
		}
		out = append(out, flag)
	}
	return out
}

func backendMatches(expected, actual string) bool {
	exp := strings.ToLower(strings.TrimSpace(expected))
	act := strings.ToLower(strings.TrimSpace(actual))
	switch exp {
	case BackendWebGPU:
		return act == "webgpu" || act == "webgpu-worker"
	case BackendWebGL:
		return act == "webgl" || act == "webgl2" || act == "webgl2-worker"
	default:
		return true
	}
}

// ProfileBackendForURL returns the normalized backend pin declared by the
// budget profile matched for pageURL.
func ProfileBackendForURL(budget *BudgetFile, pageURL string, forceProfile string) (string, error) {
	if budget == nil {
		return BackendAuto, nil
	}
	_, profile, _, err := budgetProfileForPage(budget, pageURL, forceProfile)
	if err != nil {
		return BackendAuto, err
	}
	return NormalizeBackend(profile.Backend)
}

// ResolveRouteBackends resolves each URL's pinned backend from explicitBackend
// (when set) or from its matched budget profile.
func ResolveRouteBackends(budget *BudgetFile, urls []string, forceProfile string, explicitBackend string) (map[string]string, error) {
	explicit, err := NormalizeBackend(explicitBackend)
	if err != nil {
		return nil, err
	}
	out := make(map[string]string, len(urls))
	for _, rawURL := range urls {
		if explicit != "" {
			out[rawURL] = explicit
			continue
		}
		backend, err := ProfileBackendForURL(budget, rawURL, forceProfile)
		if err != nil {
			return nil, err
		}
		out[rawURL] = backend
	}
	return out, nil
}
