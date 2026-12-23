package bench

import (
	"encoding/json"
	"fmt"
	"io"
	"math"
	"os"
	"slices"
	"strings"
)

// LedgerSchema names the counter ledger format.
const LedgerSchema = "gosx.counter-ledger/v1"

// ledgerTolerance is how far a count may move before the gate says so.
const ledgerTolerance = 0.02

// Ledger holds the counts that are the same on every run, as committed. A
// larger count is worse for every one of them.
type Ledger struct {
	Schema string `json:"schema"`
	// Platform and Go say where the numbers were measured.
	Platform string        `json:"platform"`
	Go       string        `json:"go"`
	Entries  []LedgerEntry `json:"entries"`
	// LeftOut are counts that differed between runs, so nothing gates them.
	LeftOut []LeftOut `json:"leftOut,omitempty"`
	// Removed gives the reason for each entry that was taken out, by key.
	Removed map[string]string `json:"removed,omitempty"`
}

// LedgerEntry is one gated count.
type LedgerEntry struct {
	Part   string  `json:"part"`
	Name   string  `json:"name"`
	Metric string  `json:"metric"`
	Value  float64 `json:"value"`
	// Reason explains the last time the value was made worse.
	Reason string `json:"reason,omitempty"`
}

// LeftOut is a count the ledger does not hold.
type LeftOut struct {
	Key string `json:"key"`
	Why string `json:"why"`
}

func ledgerKey(part, name, metric string) string { return part + " | " + name + " | " + metric }

func (e LedgerEntry) key() string { return ledgerKey(e.Part, e.Name, e.Metric) }

// ParseLedger decodes a ledger file.
func ParseLedger(data []byte) (Ledger, error) {
	var l Ledger
	if err := json.Unmarshal(data, &l); err != nil {
		return Ledger{}, err
	}
	if l.Schema != LedgerSchema {
		return Ledger{}, fmt.Errorf("ledger schema %q, want %q", l.Schema, LedgerSchema)
	}
	seen := map[string]bool{}
	for _, e := range l.Entries {
		if seen[e.key()] {
			return Ledger{}, fmt.Errorf("ledger lists %s twice", e.key())
		}
		seen[e.key()] = true
	}
	return l, nil
}

// ReadLedger loads a ledger file.
func ReadLedger(path string) (Ledger, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		return Ledger{}, err
	}
	return ParseLedger(data)
}

// Write saves the ledger with its entries in a stable order.
func (l Ledger) Write(path string) error {
	l.Entries = slices.Clone(l.Entries)
	slices.SortFunc(l.Entries, func(a, b LedgerEntry) int { return strings.Compare(a.key(), b.key()) })
	l.LeftOut = slices.Clone(l.LeftOut)
	slices.SortFunc(l.LeftOut, func(a, b LeftOut) int { return strings.Compare(a.Key, b.Key) })
	data, err := json.MarshalIndent(l, "", "  ")
	if err != nil {
		return err
	}
	return os.WriteFile(path, append(data, '\n'), 0o644)
}

// counts returns the samples of each count the report measured, and the
// benchmark runs that failed.
func counts(rep *Report) (map[string]Row, []string) {
	out := map[string]Row{}
	var failed []string
	for _, r := range rep.Rows {
		switch {
		case r.Status == Failed:
			failed = append(failed, fmt.Sprintf("%s %s: %s", r.Part, r.Name, r.Reason))
		case r.Kind == Count && r.Status == OK:
			out[ledgerKey(r.Part, r.Name, r.Metric)] = r
		}
	}
	return out, failed
}

// drift is the relative move from old to now. Any move away from zero is
// larger than every tolerance.
func drift(old, now float64) float64 {
	switch {
	case old == now:
		return 0
	case old == 0:
		return math.Inf(int(math.Copysign(1, now)))
	}
	return (now - old) / math.Abs(old)
}

// CheckLedger compares a measurement with the ledger. A count more than 2%
// worse, or one that was not measured, fails. A better or a new count is a
// notice.
func CheckLedger(l Ledger, rep *Report) (failures, notices []string) {
	measured, failures := counts(rep)
	known := map[string]bool{}
	for _, out := range l.LeftOut {
		known[out.Key] = true
	}
	for _, e := range l.Entries {
		known[e.key()] = true
		row, ok := measured[e.key()]
		if !ok {
			failures = append(failures, e.key()+": not measured; if the benchmark is gone, remove the entry and say why")
			continue
		}
		now := row.Median
		switch c := drift(e.Value, now); {
		case c > ledgerTolerance:
			failures = append(failures, fmt.Sprintf("%s: %g, the ledger has %g (%+.1f%%)", e.key(), now, e.Value, 100*c))
		case c < -ledgerTolerance:
			notices = append(notices, fmt.Sprintf("%s improved: %g, the ledger has %g", e.key(), now, e.Value))
		}
	}
	var added []string
	for key := range measured {
		if !known[key] {
			added = append(added, key+" is not in the ledger")
		}
	}
	slices.Sort(added)
	return failures, append(notices, added...)
}

// Ratchet compares a ledger with the one of the base branch. A larger value or
// a dropped entry needs a reason that the base did not already carry.
func (l Ledger) Ratchet(base Ledger) []string {
	head := map[string]LedgerEntry{}
	for _, e := range l.Entries {
		head[e.key()] = e
	}
	var out []string
	for _, b := range base.Entries {
		h, ok := head[b.key()]
		switch {
		case !ok && !newReason(base.Removed[b.key()], l.Removed[b.key()]):
			out = append(out, b.key()+": entry removed without a reason in removed")
		case ok && h.Value > b.Value && !newReason(b.Reason, h.Reason):
			out = append(out, fmt.Sprintf("%s: raised from %g to %g without a new reason", b.key(), b.Value, h.Value))
		}
	}
	return out
}

// newReason reports whether head states a reason that base did not carry, the
// rule of perf/wire.
func newReason(base, head string) bool {
	head = strings.TrimSpace(head)
	return head != "" && head != strings.TrimSpace(base)
}

// Update returns the ledger with every entry that moved more than 2% set to
// the measurement, gone entries removed and new counts added. Making a count
// worse or removing it needs a reason.
func (l Ledger) Update(rep *Report, reason string) (Ledger, error) {
	measured, failed := counts(rep)
	if len(failed) > 0 {
		return l, fmt.Errorf("benchmarks failed: %s", strings.Join(failed, "; "))
	}
	out := l
	out.Entries, out.Removed = nil, map[string]string{}
	for key, why := range l.Removed {
		out.Removed[key] = why
	}
	known := map[string]bool{}
	for _, o := range l.LeftOut {
		known[o.Key] = true
	}
	var needReason []string
	for _, e := range l.Entries {
		known[e.key()] = true
		row, ok := measured[e.key()]
		if !ok {
			needReason = append(needReason, e.key()+" is gone")
			out.Removed[e.key()] = reason
			continue
		}
		now := row.Median
		switch c := drift(e.Value, now); {
		case c > ledgerTolerance:
			needReason = append(needReason, fmt.Sprintf("%s rose from %g to %g", e.key(), e.Value, now))
			e.Value, e.Reason = now, reason
		case c < -ledgerTolerance:
			e.Value, e.Reason = now, ""
		}
		out.Entries = append(out.Entries, e)
	}
	for key, row := range measured {
		if !known[key] {
			out.Entries = append(out.Entries, LedgerEntry{Part: row.Part, Name: row.Name, Metric: row.Metric, Value: row.Median})
		}
	}
	if len(needReason) > 0 && strings.TrimSpace(reason) == "" {
		return l, fmt.Errorf("give a -reason; %s", strings.Join(needReason, "; "))
	}
	return out, nil
}

// Calibrate builds a ledger from repeated measurements. It keeps a count only
// if every run on every platform measured it and each platform saw one value,
// and takes the values of the platform that runs the gate.
func Calibrate(gate string, reports []*Report) (Ledger, error) {
	type run struct {
		platform string
		counts   map[string]Row
	}
	var runs []run
	l := Ledger{Schema: LedgerSchema, Platform: gate}
	keys := map[string]bool{}
	for _, rep := range reports {
		measured, failed := counts(rep)
		if len(failed) > 0 {
			return l, fmt.Errorf("a calibration run failed: %s", strings.Join(failed, "; "))
		}
		platform := rep.Machine.OS + "/" + rep.Machine.Arch
		if platform == gate {
			l.Go = rep.Machine.Go
		}
		runs = append(runs, run{platform, measured})
		for key := range measured {
			keys[key] = true
		}
	}
	if l.Go == "" {
		return l, fmt.Errorf("no calibration report from %s", gate)
	}
	for key := range keys {
		seen := map[string][]float64{}
		why := ""
		var row Row
		for _, r := range runs {
			got, ok := r.counts[key]
			if !ok {
				why = "not measured in every run on " + r.platform
				continue
			}
			seen[r.platform] = append(seen[r.platform], got.Samples...)
			if r.platform == gate {
				row = got
			}
		}
		for platform, samples := range seen {
			if low, high := slices.Min(samples), slices.Max(samples); why == "" && low != high {
				why = fmt.Sprintf("%g to %g between runs on %s", low, high, platform)
			}
		}
		if why != "" {
			l.LeftOut = append(l.LeftOut, LeftOut{Key: key, Why: why})
			continue
		}
		l.Entries = append(l.Entries, LedgerEntry{Part: row.Part, Name: row.Name, Metric: row.Metric, Value: row.Samples[0]})
	}
	return l, nil
}

// WriteLedgerResult prints the outcome of a check.
func WriteLedgerResult(w io.Writer, entries int, failures, notices []string) {
	for _, n := range notices {
		fmt.Fprintln(w, "notice:", n)
	}
	if len(notices) > 0 {
		fmt.Fprintln(w, "notice: to update the ledger, run make test-counters COUNTER_FLAGS=-write (a worse count also needs -reason=...)")
	}
	for _, f := range failures {
		fmt.Fprintln(w, "FAIL", f)
	}
	if len(failures) > 0 {
		fmt.Fprintln(w, `If the extra work is intended, record it: make test-counters COUNTER_FLAGS='-write -reason="<why it is worth it>"'`)
	} else {
		fmt.Fprintf(w, "counter ledger passed: %d entries\n", entries)
	}
}
