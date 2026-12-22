package bench

import (
	"fmt"
	"io"
	"math"
	"slices"
	"strconv"
	"strings"
	"text/tabwriter"
)

// Verdicts of a comparison.
const (
	Same = "same"
	// Noise is a change smaller than the measured spread.
	Noise = "noise"
	Up    = "up"
	Down  = "down"
	// Unmeasured is a timing change from a run with one trial, which has no
	// spread to compare it with.
	Unmeasured = "one trial"
	NewRow     = "new"
	GoneRow    = "gone"
	NoValue    = "no value"
	// NotRun is a row of a part or scene the later run left out, such as a
	// full-only scene in a quick run. It is not a loss.
	NotRun = "not run"
)

// Delta is one row of a comparison. Before or After is nil when that report
// has no such row.
type Delta struct {
	Before  *Row   `json:"before,omitempty"`
	After   *Row   `json:"after,omitempty"`
	Verdict string `json:"verdict"`
}

func (d Delta) row() *Row {
	if d.After != nil {
		return d.After
	}
	return d.Before
}

// Judge applies the noise rule to two measured rows: a change smaller than the
// larger of the two spreads is noise.
func Judge(before, after Row) string {
	diff := after.Median - before.Median
	if diff == 0 {
		return Same
	}
	if after.Kind == Timing && (len(before.Samples) < 2 || len(after.Samples) < 2) {
		return Unmeasured
	}
	if math.Abs(diff) < math.Max(before.Spread(), after.Spread()) {
		return Noise
	}
	if diff > 0 {
		return Up
	}
	return Down
}

// Compare pairs the rows of two reports, in the order of the later one.
func Compare(before, after *Report) []Delta {
	old := map[string]*Row{}
	for i := range before.Rows {
		old[before.Rows[i].Key()] = &before.Rows[i]
	}
	var out []Delta
	for i := range after.Rows {
		a := &after.Rows[i]
		b := old[a.Key()]
		delete(old, a.Key())
		d := Delta{Before: b, After: a}
		switch {
		case a.Status == OK && b != nil && b.Status == OK:
			d.Verdict = Judge(*b, *a)
		case a.Status == OK:
			d.Verdict = NewRow
		case b != nil && b.Status == OK:
			d.Verdict = GoneRow
		default:
			d.Verdict = NoValue
		}
		out = append(out, d)
	}
	for i := range before.Rows {
		if b := &before.Rows[i]; old[b.Key()] != nil {
			verdict := GoneRow
			if b.Status != OK {
				verdict = NoValue
			}
			if !ran(after, b) {
				verdict = NotRun
			}
			out = append(out, Delta{Before: b, Verdict: verdict})
		}
	}
	slices.SortStableFunc(out, func(x, y Delta) int {
		return slices.Index(Parts, x.row().Part) - slices.Index(Parts, y.row().Part)
	})
	return out
}

// ran reports whether the run behind rep included the part or scene of row. A
// report that does not say is taken to have run everything.
func ran(rep *Report, row *Row) bool {
	listed := func(key, value string) bool {
		list, ok := rep.Config[key]
		return !ok || slices.Contains(strings.Split(list, ","), value)
	}
	switch {
	case !listed("parts", row.Part):
		return false
	case row.Part != Part3D:
		return true
	case strings.HasPrefix(row.Name, "matrix"):
		_, hasScenes := rep.Config["scenes"]
		return !hasScenes || rep.Config["matrix"] == "true"
	}
	return listed("scenes", row.Name)
}

// CountIncreases returns the counts that rose by at least the measured spread,
// and counts that stopped being measured. Timings never appear here.
func CountIncreases(deltas []Delta) []Delta {
	var out []Delta
	for _, d := range deltas {
		if d.row().Kind == Count && (d.Verdict == Up || d.Verdict == GoneRow) {
			out = append(out, d)
		}
	}
	return out
}

func number(v float64) string {
	if v == math.Trunc(v) {
		return strconv.FormatFloat(v, 'f', 0, 64)
	}
	if math.Abs(v) >= 1000 {
		return strconv.FormatFloat(v, 'f', 0, 64)
	}
	return strconv.FormatFloat(v, 'g', 4, 64)
}

func cell(r *Row) string {
	switch {
	case r == nil:
		return "-"
	case r.Status != OK:
		return r.Status
	}
	return number(r.Median)
}

func change(d Delta) string {
	if d.Before == nil || d.After == nil || d.Before.Status != OK || d.After.Status != OK {
		return "-"
	}
	diff := d.After.Median - d.Before.Median
	if diff == 0 {
		return "0"
	}
	text := number(diff)
	if diff > 0 {
		text = "+" + text
	}
	if d.Before.Median != 0 {
		text += fmt.Sprintf(" (%+.1f%%)", diff/math.Abs(d.Before.Median)*100)
	}
	return text
}

func metricName(r *Row) string {
	if r.Unit != "" && !strings.Contains(r.Metric, r.Unit) {
		return r.Metric + " (" + r.Unit + ")"
	}
	return r.Metric
}

var sections = []struct{ kind, title string }{{Count, "Counts"}, {Timing, "Timings"}}

// WriteComparison prints before, after and change for every row, counts first.
func WriteComparison(w io.Writer, before, after *Report) {
	deltas := Compare(before, after)
	fmt.Fprintf(w, "before: %s %s %s\nafter:  %s %s %s\n", short(before.Revision), before.Mode, before.Machine, short(after.Revision), after.Mode, after.Machine)
	writeWireAge(w, "before", before)
	writeWireAge(w, "after", after)
	for key, value := range after.Config {
		if old, ok := before.Config[key]; ok && old != value && key == "goBenchtime" {
			fmt.Fprintf(w, "warning: %s differs (%s before, %s after); counts may not compare\n", key, old, value)
		}
	}
	for _, section := range sections {
		tw := tabwriter.NewWriter(w, 0, 4, 2, ' ', 0)
		fmt.Fprintf(tw, "\n%s\npart\tname\tmetric\tbefore\tafter\tchange\tverdict\n", section.title)
		for _, d := range deltas {
			r := d.row()
			if r.Kind != section.kind || d.Verdict == NotRun {
				continue
			}
			fmt.Fprintf(tw, "%s\t%s\t%s\t%s\t%s\t%s\t%s\n", r.Part, r.Name, metricName(r), cell(d.Before), cell(d.After), change(d), d.Verdict)
		}
		tw.Flush()
	}
	writeNotRun(w, deltas)
	writeReasons(w, after)
}

// writeNotRun names what the later run left out, in place of a row for each.
func writeNotRun(w io.Writer, deltas []Delta) {
	var names []string
	rows := 0
	for _, d := range deltas {
		if d.Verdict != NotRun {
			continue
		}
		rows++
		name := d.row().Part
		if name == Part3D {
			name = d.row().Name
		}
		if !slices.Contains(names, name) {
			names = append(names, name)
		}
	}
	if rows > 0 {
		fmt.Fprintf(w, "\nnot run in the later report (%d rows): %s\n", rows, strings.Join(names, ", "))
	}
}

// WriteTable prints one report, counts first.
func WriteTable(w io.Writer, rep *Report) {
	fmt.Fprintf(w, "%s %s %s\n", short(rep.Revision), rep.Mode, rep.Machine)
	writeWireAge(w, "report", rep)
	for _, section := range sections {
		tw := tabwriter.NewWriter(w, 0, 4, 2, ' ', 0)
		fmt.Fprintf(tw, "\n%s\npart\tname\tmetric\tmedian\tspread\ttrials\n", section.title)
		for i := range rep.Rows {
			r := &rep.Rows[i]
			if r.Kind == section.kind && r.Status == OK {
				fmt.Fprintf(tw, "%s\t%s\t%s\t%s\t%s\t%d\n", r.Part, r.Name, metricName(r), number(r.Median), number(r.Spread()), len(r.Samples))
			}
		}
		tw.Flush()
	}
	writeReasons(w, rep)
}

// writeWireAge says how old the page weight numbers are: a quick run reads the
// wire report that is already there.
func writeWireAge(w io.Writer, label string, rep *Report) {
	if at := rep.Config["wireMeasuredAt"]; at != "" {
		fmt.Fprintf(w, "%s: page weight from a wire report measured %s\n", label, at)
	}
}

// writeReasons lists what has no value, one line per name and reason.
func writeReasons(w io.Writer, rep *Report) {
	seen := map[string]bool{}
	for _, r := range rep.Rows {
		if r.Status == OK {
			continue
		}
		line := fmt.Sprintf("%s: %s %s: %s", r.Status, r.Part, r.Name, r.Reason)
		if !seen[line] {
			if len(seen) == 0 {
				fmt.Fprintln(w)
			}
			fmt.Fprintln(w, line)
			seen[line] = true
		}
	}
}

func short(revision string) string {
	if len(revision) > 10 {
		return revision[:10]
	}
	return revision
}
