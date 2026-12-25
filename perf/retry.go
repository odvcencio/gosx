package perf

import (
	"fmt"
	"io"
	"os"
)

// RetryRecoveredPages measures again every page in report whose Scene3D
// renderer recovered mid-load (see RendererRecovery), up to
// Scenario.RecoveryRetries (default DefaultRecoveryRetries), and replaces the
// page with the new measurement. Each retry runs a new scenario, so it gets a
// fresh browser with a cold cache, like the first attempt, pinned to the
// route's configured backend.
//
// A renderer recovery on a CI software rasterizer (WebGPU device loss, then a
// new WebGPU renderer or a swap to WebGL) starts the scene again, and the swap
// also fetches the fallback chunk and replaces the canvas. So LCP and byte
// counts describe the recovery instead of the page. Clean retries give the
// budget gate a real measurement; if every retry recovers again,
// EvaluateBudget reports the page as inconclusive (or fails it when
// FailOnInconclusive is enabled).
func RetryRecoveredPages(s *Scenario, report *Report) {
	retryRecoveredPages(s, report, RunScenario)
}

func retryRecoveredPages(s *Scenario, report *Report, run func(*Scenario) (*Report, error)) {
	if s == nil || report == nil {
		return
	}
	diagnostics := s.diagnostics
	if diagnostics == nil {
		diagnostics = os.Stderr
	}
	maxRetries := s.RecoveryRetries
	if maxRetries <= 0 {
		maxRetries = DefaultRecoveryRetries
	}
	retried := false
	for i := range report.Pages {
		reason := RendererRecovery(report.Pages[i])
		if reason == "" {
			continue
		}
		first := report.Pages[i]
		first.InitialAttempt = nil
		url := first.URL
		_, firstBackend := pageRenderer(first)
		routeBackend := s.backendForURL(url)
		fmt.Fprintf(diagnostics, "gosx perf: route %s renderer-recovery=%s during measurement (backend=%s webgl renderer %q); retrying up to %d time(s) in a fresh browser\n",
			url, reason, orNone(firstBackend), webglRendererOf(first), maxRetries)
		retry := *s
		retry.URLs = []string{url}
		retry.Backend = routeBackend
		retry.RouteBackends = nil
		// Keep the retry equivalent to the first attempt: coverage runs only
		// on the first route and interactions only on the last one.
		retry.Coverage = s.Coverage && i == 0
		if i != len(report.Pages)-1 {
			retry.Interactions = nil
		}
		retry.RecordPath, retry.TracePath, retry.HeapSnapshotPath = "", "", ""
		for attempt := 1; attempt <= maxRetries; attempt++ {
			again, err := run(&retry)
			if err != nil || again == nil || len(again.Pages) == 0 {
				fmt.Fprintf(diagnostics, "gosx perf: route %s retry %d/%d failed (%v)\n", url, attempt, maxRetries, err)
				continue
			}
			next := again.Pages[0]
			next.InitialAttempt = &first
			next.RecoveryReason = reason
			report.Pages[i] = next
			retried = true
			if logRetryOutcome(diagnostics, url, next, attempt, maxRetries) {
				break
			}
		}
	}
	if retried {
		finalizeScenarioReport(report)
	}
}

func logRetryOutcome(w io.Writer, url string, page PageReport, attempt, maxRetries int) bool {
	_, backend := pageRenderer(page)
	if reason := RendererRecovery(page); reason != "" {
		if attempt >= maxRetries {
			fmt.Fprintf(w, "gosx perf: route %s retry recovered again (attempt %d/%d, backend=%s, renderer-recovery=%s); its budget will be reported as inconclusive\n", url, attempt, maxRetries, orNone(backend), reason)
		} else {
			fmt.Fprintf(w, "gosx perf: route %s retry %d/%d recovered (backend=%s, renderer-recovery=%s); retrying\n", url, attempt, maxRetries, orNone(backend), reason)
		}
		return false
	}
	fmt.Fprintf(w, "gosx perf: route %s retry measured without a renderer recovery (attempt %d/%d, backend=%s)\n", url, attempt, maxRetries, orNone(backend))
	return true
}

func webglRendererOf(page PageReport) string {
	if page.WebGL == nil {
		return ""
	}
	return page.WebGL.Renderer
}
