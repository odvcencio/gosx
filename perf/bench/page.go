package bench

import (
	"encoding/json"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"

	"m31labs.dev/gosx/perf/wire"
)

// wireReportSchema is the schema of the report cmd wiregate writes.
const wireReportSchema = "gosx.wire-report/v1"

// PageRows turns a wire report into page weight counts. It returns when the
// report was measured, or "" with one "not available" row.
func PageRows(path string) ([]Row, string) {
	unavailable := func(reason string) ([]Row, string) {
		return []Row{{Part: PartPage, Name: "wire report", Metric: "routes", Kind: Count, Status: NotAvailable, Reason: reason}}, ""
	}
	if path == "" {
		return unavailable("no wire report was given")
	}
	data, err := os.ReadFile(path)
	if err != nil {
		return unavailable("no wire report at " + path + "; run make wire-gate")
	}
	var report struct {
		Schema     string       `json:"schema"`
		MeasuredAt string       `json:"measuredAt"`
		Routes     []wire.Route `json:"routes"`
	}
	if err := json.Unmarshal(data, &report); err != nil || report.Schema != wireReportSchema {
		return unavailable(fmt.Sprintf("%s is not a %s report", path, wireReportSchema))
	}
	var rows []Row
	for _, route := range report.Routes {
		name := route.App + " " + route.Route
		add := func(metric string, value int64) {
			rows = append(rows, Row{Part: PartPage, Name: name, Metric: metric, Kind: Count, Status: OK, Samples: []float64{float64(value)}})
		}
		add("requests", int64(route.Requests))
		add("totalWireBytes", route.TotalWireBytes)
		add("frameworkJsWireBytes", route.FrameworkJSWireBytes)
		add("lazyWireBytes", route.LazyWireBytes)
		add("inlineScriptBytes", route.InlineScriptBytes)
		kinds := make([]string, 0, len(route.WireBytes))
		for kind := range route.WireBytes {
			kinds = append(kinds, kind)
		}
		slices.Sort(kinds)
		for _, kind := range kinds {
			add("wireBytes."+kind, route.WireBytes[kind])
		}
	}
	return rows, report.MeasuredAt
}

var (
	wirePageLine     = regexp.MustCompile(`^PAGE (.+) requests=(\d+) bytes=(\d+)$`)
	wireResourceLine = regexp.MustCompile(`^  (\S+)\s+(\d+) `)
)

// parseWirePages reads what cmd wirepages prints: one PAGE line per page or
// navigation, then one line per response. Lazy chunks are not in the totals.
func parseWirePages(output []byte) []Row {
	var rows []Row
	var name string
	kinds := map[string]int64{}
	add := func(metric string, value int64) {
		rows = append(rows, Row{Part: PartPage, Name: name, Metric: metric, Kind: Count, Status: OK, Samples: []float64{float64(value)}})
	}
	flush := func() {
		sorted := make([]string, 0, len(kinds))
		for kind := range kinds {
			sorted = append(sorted, kind)
		}
		slices.Sort(sorted)
		for _, kind := range sorted {
			// A navigation counts the lazy chunk it fetches in its total; a page
			// does not.
			if kind == wire.KindLazyScript && !strings.Contains(name, " -> ") {
				add("lazyWireBytes", kinds[kind])
			} else {
				add("wireBytes."+kind, kinds[kind])
			}
		}
		clear(kinds)
	}
	for _, line := range strings.Split(string(output), "\n") {
		if m := wirePageLine.FindStringSubmatch(line); m != nil {
			flush()
			name = "pages " + m[1]
			requests, _ := strconv.ParseInt(m[2], 10, 64)
			total, _ := strconv.ParseInt(m[3], 10, 64)
			add("requests", requests)
			add("totalWireBytes", total)
		} else if m := wireResourceLine.FindStringSubmatch(line); m != nil && name != "" {
			n, _ := strconv.ParseInt(m[2], 10, 64)
			kinds[m[1]] += n
		} else if strings.HasPrefix(line, "---") {
			flush()
			name = ""
		}
	}
	flush()
	return rows
}

// buildPageRows does the work of make wire-gate and make wire-pages on the
// checkout: it builds the production apps, serves them and counts. The two run
// side by side, on different ports. It returns when the wire gate measured.
func buildPageRows(root string, log io.Writer) ([]Row, string) {
	failed := func(name, reason string) Row {
		return Row{Part: PartPage, Name: name, Metric: "run", Kind: Count, Status: Failed, Reason: reason}
	}
	out, err := filepath.Abs(filepath.Join(root, "build", "bench", "wire-gate"))
	if err != nil {
		return []Row{failed("wire-gate", err.Error())}, ""
	}
	report := filepath.Join(out, "wire-report.json")
	// A report left by an earlier run must never stand in for this one.
	if err := os.Remove(report); err != nil && !os.IsNotExist(err) {
		return []Row{failed("wire-gate", err.Error())}, ""
	}
	script := func(name string, env ...string) ([]byte, error) {
		cmd := exec.Command("sh", "./scripts/"+name)
		cmd.Dir, cmd.Env = root, append(append(os.Environ(), "GOWORK=off"), env...)
		return cmd.CombinedOutput()
	}
	type result struct {
		out []byte
		err error
	}
	pages := make(chan result, 1)
	go func() {
		out, err := script("wire-pages.sh")
		pages <- result{out, err}
	}()
	// The gate fails on a budget breach; its report is still good.
	gateOut, gateErr := script("wire-gate.sh", "WIRE_GATE_MODE=check", "WIRE_GATE_OUT="+out)
	log.Write(gateOut)

	var rows []Row
	measured := ""
	if _, err := os.Stat(report); err != nil {
		rows = append(rows, failed("wire-gate", scriptReason(gateOut, gateErr)))
	} else {
		var gate []Row
		gate, measured = PageRows(report)
		rows = append(rows, gate...)
	}
	second := <-pages
	log.Write(second.out)
	if parsed := parseWirePages(second.out); second.err == nil && len(parsed) > 0 {
		rows = append(rows, parsed...)
	} else {
		rows = append(rows, failed("wire-pages", scriptReason(second.out, second.err)))
	}
	return rows, measured
}

// scriptReason picks the line of a failed script that says what broke.
func scriptReason(out []byte, err error) string {
	reason := fmt.Sprintf("no result (%v)", err)
	for _, line := range strings.Split(string(out), "\n") {
		if strings.Contains(line, "error") || strings.HasPrefix(line, "wire-gate:") || strings.HasPrefix(line, "wirepages:") {
			return reason + ": " + strings.TrimSpace(line)
		}
	}
	return reason
}
