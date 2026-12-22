package bench

import (
	"bufio"
	"bytes"
	"fmt"
	"io"
	"os"
	"os/exec"
	"regexp"
	"strconv"
	"strings"
)

// GoPackages lists the packages each part benchmarks.
var GoPackages = map[string][]string{
	PartServer:   {"./route", "./markup", "./server", "./client/vm"},
	PartRealtime: {"./hub/...", "./crdt", "./netplay"},
	PartEditor:   {"./lsp"},
}

// benchProcs fixes GOMAXPROCS, so parallel benchmarks allocate the same on any
// host and the name suffix Go appends is known.
const benchProcs = "4"

// GoOptions sets how the Go benchmarks run.
type GoOptions struct {
	// CountBenchtime is a fixed iteration count such as "50x". Counts come
	// only from this run, so quick and full reports compare.
	CountBenchtime string
	// Trials is the -count of the fixed run.
	Trials int
	// TimeBenchtime and TimeTrials, when set, add a second run that provides
	// the timings instead of the fixed run.
	TimeBenchtime string
	TimeTrials    int
	// Overlay is passed to go test -overlay, to benchmark another source state.
	Overlay string
	Log     io.Writer
}

var timeUnit = regexp.MustCompile(`(^|[-_/])(ns|us|µs|ms|s|sec|secs|seconds|fps|hz)($|[-_/])`)

// unitKind tells counts from timings. Rates and durations are timings.
func unitKind(unit string) string {
	if timeUnit.MatchString(strings.ToLower(unit)) {
		return Timing
	}
	return Count
}

// ParseGoBench reads go test -bench output into one row per benchmark and unit.
func ParseGoBench(part, module string, output []byte) []Row {
	var rows []Row
	index := map[string]int{}
	pkg := ""
	scanner := bufio.NewScanner(bytes.NewReader(output))
	scanner.Buffer(make([]byte, 1<<20), 1<<20)
	for scanner.Scan() {
		line := scanner.Text()
		if rest, ok := strings.CutPrefix(line, "pkg: "); ok {
			pkg = strings.TrimPrefix(strings.TrimPrefix(rest, module), "/")
			continue
		}
		fields := strings.Fields(line)
		if len(fields) < 4 || !strings.HasPrefix(fields[0], "Benchmark") {
			continue
		}
		if _, err := strconv.Atoi(fields[1]); err != nil {
			continue
		}
		name := pkg + " " + strings.TrimSuffix(strings.TrimPrefix(fields[0], "Benchmark"), "-"+benchProcs)
		for i := 2; i+1 < len(fields); i += 2 {
			value, err := strconv.ParseFloat(fields[i], 64)
			if err != nil {
				break
			}
			unit := fields[i+1]
			key := name + "\x00" + unit
			at, ok := index[key]
			if !ok {
				at = len(rows)
				index[key] = at
				rows = append(rows, Row{Part: part, Name: name, Metric: unit, Kind: unitKind(unit), Status: OK})
			}
			rows[at].Samples = append(rows[at].Samples, value)
		}
	}
	return rows
}

func runGoBench(root string, packages []string, benchtime string, trials int, opts GoOptions) ([]byte, error) {
	args := []string{"test", "-run", "^$", "-bench", ".", "-benchmem", "-p", "1", "-timeout", "30m",
		"-benchtime", benchtime, "-count", strconv.Itoa(trials)}
	if opts.Overlay != "" {
		args = append(args, "-overlay", opts.Overlay)
	}
	cmd := exec.Command("go", append(args, packages...)...)
	cmd.Dir = root
	cmd.Env = append(os.Environ(), "GOWORK=off", "GOMAXPROCS="+benchProcs)
	out, err := cmd.CombinedOutput()
	if err != nil {
		return out, fmt.Errorf("go test -bench: %w", err)
	}
	return out, nil
}

// failureReason picks the lines of a failed run that say what broke.
func failureReason(out []byte, err error) string {
	var keep []string
	for _, line := range strings.Split(string(out), "\n") {
		if strings.Contains(line, ".go:") || strings.HasPrefix(line, "--- FAIL") || strings.HasPrefix(line, "panic:") {
			keep = append(keep, strings.TrimSpace(line))
		}
		if len(keep) == 3 {
			break
		}
	}
	return strings.TrimSpace(err.Error() + " " + strings.Join(keep, "; "))
}

// runGoPart benchmarks one part, one package pattern at a time, so that a
// broken package loses only its own rows.
func runGoPart(rep *Report, root, module, part string, opts GoOptions) {
	for _, pattern := range GoPackages[part] {
		fmt.Fprintf(opts.Log, "bench: %s %s\n", part, pattern)
		fail := func(out []byte, err error) {
			rep.Add(Row{Part: part, Name: strings.TrimPrefix(pattern, "./"), Metric: "go test", Kind: Count, Status: Failed, Reason: failureReason(out, err)})
			opts.Log.Write(out)
		}
		start := LoadAverage()
		out, err := runGoBench(root, []string{pattern}, opts.CountBenchtime, opts.Trials, opts)
		if err != nil {
			fail(out, err)
		}
		rows := ParseGoBench(part, module, out)
		timings := rows
		if opts.TimeBenchtime != "" && err == nil {
			start = LoadAverage()
			timed, err := runGoBench(root, []string{pattern}, opts.TimeBenchtime, opts.TimeTrials, opts)
			if err != nil {
				fail(timed, err)
			}
			timings = ParseGoBench(part, module, timed)
		}
		env := &Env{Machine: rep.Machine.String(), Browser: "none", GPU: "none", Load: [2]float64{start, LoadAverage()}}
		for _, row := range rows {
			if row.Kind == Count {
				rep.Add(row)
			}
		}
		for _, row := range timings {
			if row.Kind == Timing {
				row.Env = env
				rep.Add(row)
			}
		}
	}
}
