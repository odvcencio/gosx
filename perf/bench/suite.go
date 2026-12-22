package bench

import (
	"fmt"
	"io"
	"path/filepath"
	"slices"
	"strings"
	"time"
)

// Options selects what Run benchmarks.
type Options struct {
	Root  string
	Parts []string
	// Full runs several trials and the slower inputs.
	Full bool
	// GoOverlay benchmarks another Go source state.
	GoOverlay string
	// WireReport reads page weight from an existing wiregate report instead of
	// building the checkout.
	WireReport  string
	Hardware    bool
	RuntimeRoot string
	Scenes      []string
	Log         io.Writer
}

const moduleName = "m31labs.dev/gosx"

// Run benchmarks the selected parts.
func Run(opts Options) *Report {
	if opts.Log == nil {
		opts.Log = io.Discard
	}
	// The page builds take minutes, so a quick run does them only when asked
	// for the part by name.
	buildPages := opts.Full || len(opts.Parts) > 0
	if len(opts.Parts) == 0 {
		opts.Parts = Parts
	}
	rep := &Report{Schema: Schema, Mode: "quick", CreatedAt: time.Now().UTC().Format(time.RFC3339), Machine: CurrentMachine()}
	rep.Revision, rep.Dirty = Revision(opts.Root)
	goOpts := GoOptions{CountBenchtime: "50x", Trials: 3, Overlay: opts.GoOverlay, Log: opts.Log}
	browser := BrowserOptions{Trials: 1, Frames: 5, Hardware: opts.Hardware, RuntimeRoot: opts.RuntimeRoot, Only: opts.Scenes, Log: opts.Log}
	if opts.Full {
		rep.Mode = "full"
		goOpts.TimeBenchtime, goOpts.TimeTrials = "300ms", 6
		browser.Trials, browser.Full = 5, true
	}
	rep.Config = map[string]string{"goBenchtime": goOpts.CountBenchtime, "parts": strings.Join(opts.Parts, ",")}
	for _, part := range Parts {
		if !slices.Contains(opts.Parts, part) {
			continue
		}
		began := time.Now()
		switch part {
		case PartPage:
			rows, measured := pageRows(opts, buildPages)
			if opts.WireReport == "" && !buildPages {
				// Not run, so a comparison does not report its rows as lost.
				rep.Config["parts"] = strings.Join(slices.DeleteFunc(slices.Clone(opts.Parts), func(p string) bool { return p == PartPage }), ",")
			}
			if measured != "" {
				rep.Config["wireMeasuredAt"] = measured
			}
			rep.Add(rows...)
		case Part3D:
			run3D(rep, opts.Root, browser)
		default:
			runGoPart(rep, opts.Root, moduleName, part, goOpts)
		}
		fmt.Fprintf(opts.Log, "bench: %s took %.0f s\n", part, time.Since(began).Seconds())
	}
	return rep
}

func pageRows(opts Options, build bool) ([]Row, string) {
	switch path := opts.WireReport; {
	case path != "":
		if !filepath.IsAbs(path) {
			path = filepath.Join(opts.Root, path)
		}
		return PageRows(path)
	case opts.GoOverlay != "" || opts.RuntimeRoot != "":
		// The production builds use the checkout, so they would report today's
		// pages beside another source state's counts.
		return []Row{{Part: PartPage, Name: "page weight", Metric: "routes", Kind: Count, Status: NotAvailable,
			Reason: "the page builds use the checkout, not the source state of -go-overlay or -runtime-root"}}, ""
	}
	if !build {
		return []Row{{Part: PartPage, Name: "page weight", Metric: "routes", Kind: Count, Status: NotAvailable,
			Reason: "a quick run does not build the production apps; run make bench BENCH_PART=page, or a full run"}}, ""
	}
	return buildPageRows(opts.Root, opts.Log)
}
