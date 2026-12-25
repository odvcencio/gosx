package perf

import (
	"encoding/json"
	"fmt"
	"net/url"
	"os"
	"strings"
)

// BudgetFile declares reusable performance profiles and optional route
// mappings for reports produced by gosx perf --json.
type BudgetFile struct {
	DefaultProfile string                   `json:"defaultProfile,omitempty"`
	Profiles       map[string]BudgetProfile `json:"profiles"`
	Routes         []BudgetRoute            `json:"routes,omitempty"`
}

// BudgetProfile is a named set of perf assertions.
type BudgetProfile struct {
	Description        string   `json:"description,omitempty"`
	Backend            string   `json:"backend,omitempty"`
	FailOnInconclusive bool     `json:"failOnInconclusive,omitempty"`
	Assertions         []string `json:"assertions"`
}

// BudgetRoute applies a profile and optional extra assertions to one route.
// URL may be a full URL, an absolute path, or "*" as a catch-all.
type BudgetRoute struct {
	URL        string   `json:"url"`
	Profile    string   `json:"profile,omitempty"`
	Assertions []string `json:"assertions,omitempty"`
}

// BudgetCheckResult is the top-level result of evaluating a budget file.
type BudgetCheckResult struct {
	Passed bool               `json:"passed"`
	Pages  []BudgetPageResult `json:"pages"`
}

// BudgetPageResult contains all assertion outcomes for one page.
type BudgetPageResult struct {
	URL        string                  `json:"url"`
	Profile    string                  `json:"profile,omitempty"`
	Assertions []BudgetAssertionResult `json:"assertions"`
	Passed     bool                    `json:"passed"`
	// Renderer is the WebGL renderer string and Backend the Scene3D backend
	// that drew the page, so a gate log shows what the runner rendered with.
	Renderer string `json:"renderer,omitempty"`
	Backend  string `json:"backend,omitempty"`
	// ExpectedBackend is the pinned backend required by the matched profile,
	// if any. BackendMismatch is true when a measured Scene3D backend does not
	// match ExpectedBackend without renderer recovery.
	ExpectedBackend string `json:"expectedBackend,omitempty"`
	BackendMismatch bool   `json:"backendMismatch,omitempty"`
	// Recovery names a renderer recovery that happened while the page was
	// measured (see RendererRecovery). When it is set and an assertion
	// fails, the page is Inconclusive instead of failed.
	Recovery     string `json:"recovery,omitempty"`
	Inconclusive bool   `json:"inconclusive,omitempty"`
	// StallReason is set when the page has no metrics because collection timed
	// out while the renderer was stalled (PageReport.CollectionStall).
	StallReason string `json:"stallReason,omitempty"`
	// Samples holds each timing sample when the page was measured more than
	// once; timing assertions were judged on their median.
	Samples []TimingSample `json:"samples,omitempty"`
}

// BudgetAssertionResult is one evaluated assertion from a budget profile.
type BudgetAssertionResult struct {
	Expression string  `json:"expression"`
	Metric     string  `json:"metric"`
	Op         string  `json:"op"`
	Value      float64 `json:"value"`
	Actual     float64 `json:"actual"`
	Passed     bool    `json:"passed"`
	Found      bool    `json:"found"`
	Optional   bool    `json:"optional,omitempty"`
	Skipped    bool    `json:"skipped,omitempty"`
	// Inconclusive marks a failed measurement taken while the renderer
	// recovered; it does not fail the page (see exemptRecoveredMeasurements).
	Inconclusive bool `json:"inconclusive,omitempty"`
	// Adjusted marks a network_kb assertion judged on the page's bytes minus
	// the fallback renderer chunk (FallbackBytes). It stays strict.
	Adjusted      bool  `json:"adjusted,omitempty"`
	FallbackBytes int64 `json:"fallbackBytes,omitempty"`
}

// LoadBudgetFile reads a JSON perf budget file.
func LoadBudgetFile(path string) (*BudgetFile, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	var budget BudgetFile
	if err := json.Unmarshal(data, &budget); err != nil {
		return nil, fmt.Errorf("parse %s: %w", path, err)
	}
	return &budget, nil
}

// BudgetEvalOptions controls how EvaluateBudgetWithOptions treats inconclusive
// recovered pages without altering any configured metric threshold.
type BudgetEvalOptions struct {
	// FailOnInconclusive fails the overall result (and any affected page) when
	// renderer recovery left a measurement inconclusive.
	FailOnInconclusive bool
}

// EvaluateBudget evaluates a report against a budget file. If forceProfile is
// non-empty, that profile is applied to every page and route mappings are
// ignored.
func EvaluateBudget(report *Report, budget *BudgetFile, forceProfile string) (BudgetCheckResult, error) {
	return EvaluateBudgetWithOptions(report, budget, forceProfile, BudgetEvalOptions{})
}

// EvaluateBudgetWithOptions evaluates a report against a budget file using opts.
func EvaluateBudgetWithOptions(report *Report, budget *BudgetFile, forceProfile string, opts BudgetEvalOptions) (BudgetCheckResult, error) {
	if budget == nil {
		return BudgetCheckResult{}, fmt.Errorf("nil budget")
	}
	if len(budget.Profiles) == 0 {
		return BudgetCheckResult{}, fmt.Errorf("budget has no profiles")
	}
	pages := reportPages(report)
	if len(pages) == 0 {
		return BudgetCheckResult{}, fmt.Errorf("report has no pages")
	}

	result := BudgetCheckResult{Passed: true}
	for i := range pages {
		page := pages[i]
		profileName, profile, expressions, err := budgetProfileForPage(budget, page.URL, forceProfile)
		if err != nil {
			return BudgetCheckResult{}, err
		}
		expectedBackend, err := NormalizeBackend(profile.Backend)
		if err != nil {
			return BudgetCheckResult{}, fmt.Errorf("profile %q: %w", profileName, err)
		}
		pageResult := evalBudgetPage(page, profileName, expressions)
		pageResult.Renderer, pageResult.Backend = pageRenderer(page)
		pageResult.ExpectedBackend = expectedBackend
		pageResult.Recovery = RendererRecovery(page)
		if pageResult.Recovery != "" {
			applyFallbackByteAdjustment(&pageResult, page)
		}
		pageResult.Samples = page.TimingSamples
		if !pageResult.Passed && pageResult.Recovery != "" {
			exemptRecoveredMeasurements(&pageResult)
		}
		if expectedBackend != "" && pageResult.Backend != "" && !backendMatches(expectedBackend, pageResult.Backend) && pageResult.Recovery == "" {
			pageResult.BackendMismatch = true
			pageResult.Passed = false
		}
		if (opts.FailOnInconclusive || profile.FailOnInconclusive) && pageResult.Inconclusive {
			pageResult.Passed = false
		}
		if !pageResult.Passed {
			result.Passed = false
		}
		result.Pages = append(result.Pages, pageResult)
	}
	return result, nil
}

// FormatBudgetResult renders a human-readable budget gate report.
func FormatBudgetResult(result BudgetCheckResult) string {
	var b strings.Builder
	status := "passed"
	if !result.Passed {
		status = "failed"
	}
	b.WriteString("gosx perf budget - " + status + "\n")
	for _, page := range result.Pages {
		pageStatus := "ok"
		if !page.Passed {
			pageStatus = "fail"
		} else if page.Inconclusive {
			pageStatus = "inconclusive"
		}
		profile := page.Profile
		if profile == "" {
			profile = "custom"
		}
		b.WriteString(fmt.Sprintf("\n  %s  profile=%s  %s\n", page.URL, profile, pageStatus))
		if page.Renderer != "" || page.Backend != "" || page.Recovery != "" || page.ExpectedBackend != "" {
			if page.ExpectedBackend != "" {
				b.WriteString(fmt.Sprintf("    renderer %q backend=%s expected=%s recovery=%s\n", page.Renderer, orNone(page.Backend), page.ExpectedBackend, orNone(page.Recovery)))
			} else {
				b.WriteString(fmt.Sprintf("    renderer %q backend=%s recovery=%s\n", page.Renderer, orNone(page.Backend), orNone(page.Recovery)))
			}
		}
		if page.BackendMismatch {
			b.WriteString(fmt.Sprintf("    fail: measured backend %s does not match pinned profile backend %s\n", orNone(page.Backend), page.ExpectedBackend))
		}
		if page.Inconclusive && page.StallReason != "" {
			b.WriteString(fmt.Sprintf("    inconclusive: collection timed out while the renderer was stalled (%s), so this page has no measurements\n", page.StallReason))
		} else if page.Inconclusive {
			b.WriteString(fmt.Sprintf("    inconclusive: the renderer recovered (%s) while this page was measured, so its measurements describe the recovery; assertions marked inc do not fail the gate\n", page.Recovery))
		}
		writeTimingSampleLines(&b, page)
		for _, assertion := range page.Assertions {
			mark := "ok"
			if !assertion.Passed {
				mark = "fail"
				if assertion.Inconclusive {
					mark = "inc"
				}
			}
			if !assertion.Found {
				if assertion.Skipped {
					b.WriteString(fmt.Sprintf("    %-4s %-28s optional metric unavailable (skipped)\n", "skip", assertion.Expression))
					continue
				}
				b.WriteString(fmt.Sprintf("    %-4s %-28s metric not found\n", mark, assertion.Expression))
				continue
			}
			if assertion.Adjusted {
				b.WriteString(fmt.Sprintf("    %-4s %-28s actual %.2f (after subtracting %d fallback chunk bytes; strict)\n", mark, assertion.Expression, assertion.Actual, assertion.FallbackBytes))
				continue
			}
			b.WriteString(fmt.Sprintf("    %-4s %-28s actual %.2f\n", mark, assertion.Expression, assertion.Actual))
		}
	}
	return b.String()
}

// RendererRecovery reports why the Scene3D renderer was replaced after it
// started drawing, or "" when it was not. It covers WebGPU device loss, and the
// render stalls and persistent frame errors that end in a swap to WebGL
// mid-load. A fallback chosen before the first frame (for example
// "webgpu-unavailable") is the page's normal path and returns "". So does a
// stall that a new WebGPU renderer ended: a page that is slow to draw causes
// one itself, and must not excuse its own load time.
func RendererRecovery(page PageReport) string {
	if page.CollectionStall != "" {
		return "collection-stall"
	}
	if page.Scene == nil {
		return ""
	}
	for _, mount := range page.Scene.Mounts {
		switch {
		case mount.Fallback == "webgpu-device-lost",
			mount.Fallback == "webgpu-render-stall",
			strings.HasPrefix(mount.Fallback, "webgpu-persistent-frame-error"):
			return mount.Fallback
		case mount.DeviceLoss != nil,
			mount.Attributes["data-gosx-scene3d-offscreen-fallback"] == "offscreen-worker-error: webgpu-device-lost":
			// Another WebGPU renderer took over, which leaves Fallback empty. A
			// device lost in an offscreen worker shows only in the attribute.
			return "webgpu-device-lost"
		}
	}
	if page.Scene.Counters["render-watchdog-fallbacks"] > 0 {
		return "render-watchdog-fallback"
	}
	return ""
}

// fallbackChunkName is the renderer chunk a recovery swaps to. Scene3D starts
// on WebGPU and falls back to WebGL, so the fallback chunk is the WebGL one. A
// page that never fetched it, for example because another WebGPU renderer took
// over, has nothing to subtract.
const fallbackChunkName = "/gosx/bootstrap-feature-scene3d-webgl.js"

// fallbackChunkBytes sums the transfer size of the fallback renderer chunk.
func fallbackChunkBytes(page PageReport) int64 {
	var total int64
	for _, r := range page.Resources {
		name := r.Name
		if i := strings.IndexAny(name, "?#"); i >= 0 {
			name = name[:i]
		}
		if strings.HasSuffix(name, fallbackChunkName) {
			total += int64(r.TransferSize)
		}
	}
	return total
}

// applyFallbackByteAdjustment re-judges network_kb assertions of a recovered
// page on its bytes minus the fallback chunk. The recovery adds at most that
// chunk and nothing else a renderer choice changes, so the remainder is the
// page's own weight: over the limit it is real growth and fails; under it the
// assertion passes whether or not the chunk was fetched. A stalled collection
// has no bytes and is handled as inconclusive elsewhere.
func applyFallbackByteAdjustment(result *BudgetPageResult, page PageReport) {
	if page.CollectionStall != "" {
		result.StallReason = page.CollectionStall
		return
	}
	fallback := fallbackChunkBytes(page)
	for i := range result.Assertions {
		a := &result.Assertions[i]
		if a.Metric != "network_kb" || !a.Found {
			continue
		}
		a.Adjusted = true
		a.FallbackBytes = fallback
		a.Actual = float64(page.TotalBytesTransferred-fallback) / 1024
		a.Passed = compare(a.Actual, a.Op, a.Value)
	}
	result.Passed = true
	for _, a := range result.Assertions {
		if !a.Passed {
			result.Passed = false
		}
	}
}

func pageRenderer(page PageReport) (renderer, backend string) {
	if page.WebGL != nil {
		renderer = page.WebGL.Renderer
	}
	if page.Scene != nil {
		for _, mount := range page.Scene.Mounts {
			if mount.Backend != "" {
				backend = mount.Backend
				break
			}
		}
	}
	return renderer, backend
}

func orNone(s string) string {
	if s == "" {
		return "none"
	}
	return s
}

func reportPages(report *Report) []PageReport {
	if report == nil {
		return nil
	}
	if len(report.Pages) > 0 {
		return report.Pages
	}
	if report.PageReport.URL != "" {
		return []PageReport{report.PageReport}
	}
	return nil
}

func budgetProfileForPage(budget *BudgetFile, pageURL string, forceProfile string) (string, BudgetProfile, []string, error) {
	if forceProfile != "" {
		profile, ok := budget.Profiles[forceProfile]
		if !ok {
			return "", BudgetProfile{}, nil, fmt.Errorf("unknown budget profile %q", forceProfile)
		}
		return forceProfile, profile, append([]string(nil), profile.Assertions...), nil
	}

	if route, ok := matchBudgetRoute(budget.Routes, pageURL); ok {
		var profile BudgetProfile
		if route.Profile != "" {
			var exists bool
			profile, exists = budget.Profiles[route.Profile]
			if !exists {
				return "", BudgetProfile{}, nil, fmt.Errorf("unknown budget profile %q for route %q", route.Profile, route.URL)
			}
		}
		name, expressions, err := expressionsForRoute(budget, route)
		if err != nil {
			return "", BudgetProfile{}, nil, err
		}
		return name, profile, expressions, nil
	}
	if budget.DefaultProfile == "" {
		return "", BudgetProfile{}, nil, fmt.Errorf("no budget route matched %q and no defaultProfile is set", pageURL)
	}
	profile, ok := budget.Profiles[budget.DefaultProfile]
	if !ok {
		return "", BudgetProfile{}, nil, fmt.Errorf("unknown defaultProfile %q", budget.DefaultProfile)
	}
	return budget.DefaultProfile, profile, append([]string(nil), profile.Assertions...), nil
}

func budgetExpressionsForPage(budget *BudgetFile, pageURL string, forceProfile string) (string, []string, error) {
	name, _, expressions, err := budgetProfileForPage(budget, pageURL, forceProfile)
	return name, expressions, err
}

func expressionsForRoute(budget *BudgetFile, route BudgetRoute) (string, []string, error) {
	var expressions []string
	if route.Profile != "" {
		profile, ok := budget.Profiles[route.Profile]
		if !ok {
			return "", nil, fmt.Errorf("unknown budget profile %q for route %q", route.Profile, route.URL)
		}
		expressions = append(expressions, profile.Assertions...)
	}
	expressions = append(expressions, route.Assertions...)
	if len(expressions) == 0 {
		return route.Profile, nil, fmt.Errorf("route %q has no profile or assertions", route.URL)
	}
	return route.Profile, append([]string(nil), expressions...), nil
}

func matchBudgetRoute(routes []BudgetRoute, pageURL string) (BudgetRoute, bool) {
	for _, route := range routes {
		if route.URL == "*" || sameURLOrPath(route.URL, pageURL) {
			return route, true
		}
	}
	return BudgetRoute{}, false
}

func sameURLOrPath(pattern, raw string) bool {
	if pattern == raw {
		return true
	}
	patternURL, patternErr := url.Parse(pattern)
	rawURL, rawErr := url.Parse(raw)
	if patternErr == nil && rawErr == nil && patternURL.IsAbs() {
		if !rawURL.IsAbs() {
			return false
		}
		return strings.EqualFold(patternURL.Scheme, rawURL.Scheme) &&
			strings.EqualFold(patternURL.Host, rawURL.Host) &&
			samePath(patternURL.Path, rawURL.Path)
	}
	patternPath := urlPath(pattern)
	rawPath := urlPath(raw)
	if patternPath == "" || rawPath == "" {
		return false
	}
	return samePath(patternPath, rawPath)
}

func urlPath(raw string) string {
	u, err := url.Parse(raw)
	if err != nil {
		return raw
	}
	if u.IsAbs() && u.Path == "" {
		return "/"
	}
	if u.Path == "" {
		return raw
	}
	return u.Path
}

func samePath(a, b string) bool {
	return strings.TrimRight(a, "/") == strings.TrimRight(b, "/")
}

// exemptRecoveredMeasurements handles a failed page whose renderer recovered
// mid-load. The new renderer starts the scene again, and a swap to WebGL also
// fetches the fallback chunk and replaces the canvas, so every measured value
// (LCP, bytes, blocking time, frames) describes the recovery, not the page, and
// is no evidence of a regression either way. Such failures become inconclusive.
// A malformed expression or a required metric the report lacks is a budget or
// evidence error, not a measurement, and keeps failing the page.
func exemptRecoveredMeasurements(page *BudgetPageResult) {
	passed := true
	for i := range page.Assertions {
		a := &page.Assertions[i]
		if a.Passed {
			continue
		}
		if a.Metric == "network_kb" && a.Adjusted {
			// Bytes are judged without the fallback chunk, so a failure is
			// real growth, not the recovery.
			passed = false
			continue
		}
		if page.StallReason != "" && a.Metric != "" {
			a.Inconclusive = true
			page.Inconclusive = true
			continue
		}
		if a.Metric != "" && a.Found {
			a.Inconclusive = true
			page.Inconclusive = true
			continue
		}
		passed = false
	}
	page.Passed = passed
}

func evalBudgetPage(page PageReport, profile string, expressions []string) BudgetPageResult {
	result := BudgetPageResult{
		URL:     page.URL,
		Profile: profile,
		Passed:  true,
	}
	for _, expr := range expressions {
		assertion, err := ParseAssertion(expr)
		if err != nil {
			result.Assertions = append(result.Assertions, BudgetAssertionResult{
				Expression: expr,
				Passed:     false,
				Found:      false,
			})
			result.Passed = false
			continue
		}
		actual, ok := ResolvePageMetric(assertion.Metric, &page)
		skipped := assertion.Optional && !ok
		passed := skipped || (ok && compare(actual, assertion.Op, assertion.Value))
		if !passed {
			result.Passed = false
		}
		result.Assertions = append(result.Assertions, BudgetAssertionResult{
			Expression: expr,
			Metric:     assertion.Metric,
			Op:         assertion.Op,
			Value:      assertion.Value,
			Actual:     actual,
			Passed:     passed,
			Found:      ok,
			Optional:   assertion.Optional,
			Skipped:    skipped,
		})
	}
	return result
}

func coverageUnusedKB(entries []CoverageEntry) float64 {
	total := 0
	for _, e := range entries {
		total += e.UnusedBytes
	}
	return float64(total) / 1024
}
