// Command gosxbench benchmarks GoSX itself and compares two runs.
//
//	gosxbench run [-full] [-part server,3d] [-out report.json]
//	gosxbench compare [-fail-on-count-increase] before.json after.json
package main

import (
	"flag"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strings"

	"m31labs.dev/gosx/perf/bench"
)

func main() {
	if err := run(os.Args[1:], os.Stdout); err != nil {
		fmt.Fprintln(os.Stderr, "gosxbench:", err)
		os.Exit(1)
	}
}

func list(value string) []string {
	return strings.FieldsFunc(value, func(r rune) bool { return r == ',' || r == ' ' })
}

func run(args []string, stdout io.Writer) error {
	if len(args) == 0 {
		return fmt.Errorf("usage: gosxbench run|compare|ledger")
	}
	fs := flag.NewFlagSet(args[0], flag.ContinueOnError)
	switch args[0] {
	case "run":
		full := fs.Bool("full", false, "several trials, with medians and spread")
		parts := fs.String("part", "", "comma-separated parts: "+strings.Join(bench.Parts, ", ")+" (default all)")
		out := fs.String("out", "build/bench/report.json", "report file")
		root := fs.String("root", ".", "repository root")
		overlay := fs.String("go-overlay", "", "go test -overlay file, to benchmark another source state")
		runtimeRoot := fs.String("runtime-root", os.Getenv("GOSX_BUILT_RUNTIME_ROOT"), "prebuilt browser bundles")
		wire := fs.String("wire-report", "", "read page weight from this wiregate report instead of building the checkout")
		hardware := fs.Bool("hardware", false, "use the host GPU instead of software rendering")
		scenes := fs.String("scenes", "", "comma-separated 3D scene IDs (default all)")
		if err := fs.Parse(args[1:]); err != nil {
			return err
		}
		for _, part := range list(*parts) {
			if !slices.Contains(bench.Parts, part) {
				return fmt.Errorf("unknown part %q; parts are %s", part, strings.Join(bench.Parts, ", "))
			}
		}
		report := bench.Run(bench.Options{
			Root: *root, Parts: list(*parts), Full: *full, GoOverlay: *overlay, WireReport: *wire,
			Hardware: *hardware, RuntimeRoot: *runtimeRoot, Scenes: list(*scenes), Log: os.Stderr,
		})
		if err := bench.Save(*out, report); err != nil {
			return err
		}
		bench.WriteTable(stdout, report)
		fmt.Fprintln(stdout, "\nreport:", *out)
		if report.HasFailures() {
			return fmt.Errorf("some benchmarks failed; see the report")
		}
		return nil
	case "compare":
		gate := fs.Bool("fail-on-count-increase", false, "exit 1 when a count rose or is no longer measured")
		if err := fs.Parse(args[1:]); err != nil {
			return err
		}
		if fs.NArg() != 2 {
			return fmt.Errorf("usage: gosxbench compare [-fail-on-count-increase] before.json after.json")
		}
		before, err := bench.Load(fs.Arg(0))
		if err != nil {
			return err
		}
		after, err := bench.Load(fs.Arg(1))
		if err != nil {
			return err
		}
		bench.WriteComparison(stdout, before, after)
		if n := len(bench.CountIncreases(bench.Compare(before, after))); *gate && n > 0 {
			return fmt.Errorf("%d counts rose or are no longer measured", n)
		}
		return nil
	case "ledger":
		return ledger(fs, args[1:], stdout)
	}
	return fmt.Errorf("unknown command %q", args[0])
}

// gatePlatform is the platform CI runs on; the ledger holds its numbers.
const gatePlatform = "linux/amd64"

// ledger gates the counts that are the same on every run against the committed
// file. -write updates the file; -calibrate builds it from repeated runs.
func ledger(fs *flag.FlagSet, args []string, stdout io.Writer) error {
	root := fs.String("root", ".", "repository root")
	file := fs.String("file", "perf/bench/ledger.json", "ledger, relative to the root")
	base := fs.String("base", "origin/main", "git ref whose ledger the change must not loosen without a reason; none to skip")
	overlay := fs.String("go-overlay", "", "go test -overlay file")
	write := fs.Bool("write", false, "set moved entries to the measurement")
	reason := fs.String("reason", "", "with -write, why a count got worse or went away")
	calibrate := fs.Bool("calibrate", false, "build the ledger from the report files named as arguments")
	if err := fs.Parse(args); err != nil {
		return err
	}
	path := *file
	if !filepath.IsAbs(path) {
		path = filepath.Join(*root, path)
	}
	if *calibrate {
		var reports []*bench.Report
		for _, name := range fs.Args() {
			rep, err := bench.Load(name)
			if err != nil {
				return err
			}
			reports = append(reports, rep)
		}
		built, err := bench.Calibrate(gatePlatform, reports)
		if err != nil {
			return err
		}
		fmt.Fprintf(stdout, "%d entries, %d left out\n", len(built.Entries), len(built.LeftOut))
		return built.Write(path)
	}
	if platform := runtime.GOOS + "/" + runtime.GOARCH; platform != gatePlatform {
		return fmt.Errorf("the ledger holds %s numbers and this is %s; run the gate on Linux", gatePlatform, platform)
	}
	committed, err := bench.ReadLedger(path)
	if err != nil {
		return err
	}
	report := bench.Run(bench.Options{
		Root: *root, Parts: []string{bench.PartServer, bench.PartRealtime, bench.PartEditor},
		GoOverlay: *overlay, Log: os.Stderr,
	})
	if report.Machine.Go != committed.Go {
		fmt.Fprintf(stdout, "notice: the ledger was measured with %s and this is %s\n", committed.Go, report.Machine.Go)
	}
	if *write {
		if committed, err = committed.Update(report, *reason); err != nil {
			return err
		}
		if err := committed.Write(path); err != nil {
			return err
		}
	}
	failures, notices := bench.CheckLedger(committed, report)
	if *base != "none" {
		previous, found, err := ledgerAt(*root, *base, *file)
		if err != nil {
			return err
		}
		if found {
			failures = append(failures, committed.Ratchet(previous)...)
		} else {
			fmt.Fprintf(stdout, "notice: %s has no ledger yet, so nothing to ratchet against\n", *base)
		}
	}
	bench.WriteLedgerResult(stdout, len(committed.Entries), failures, notices)
	if len(failures) > 0 {
		return fmt.Errorf("counter ledger failed: %d findings", len(failures))
	}
	return nil
}

// ledgerAt reads the ledger of a git ref. A ref that does not resolve is an
// error, so that a shallow checkout cannot skip the ratchet unseen.
func ledgerAt(root, ref, file string) (bench.Ledger, bool, error) {
	git := func(args ...string) ([]byte, error) {
		cmd := exec.Command("git", args...)
		cmd.Dir = root
		return cmd.Output()
	}
	if _, err := git("rev-parse", "--verify", "--quiet", ref+"^{commit}"); err != nil {
		return bench.Ledger{}, false, fmt.Errorf("no git ref %s; fetch it, or pass -base=none", ref)
	}
	listed, err := git("ls-tree", "--name-only", ref, "--", file)
	if err != nil || len(listed) == 0 {
		return bench.Ledger{}, false, err
	}
	data, err := git("show", ref+":"+file)
	if err != nil {
		return bench.Ledger{}, false, err
	}
	l, err := bench.ParseLedger(data)
	return l, true, err
}
