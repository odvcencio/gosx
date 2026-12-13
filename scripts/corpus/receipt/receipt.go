// Command receipt validates a consumer-corpus release receipt written by
// scripts/corpus/run.sh -T. It exits 0 only when the receipt is complete evidence
// for the release commit and tag.
//
//	go run ./scripts/corpus/receipt -receipt receipt.json -commit <40-hex sha> \
//	    -tag v1.2.3 -manifest scripts/corpus/manifest.tsv
package main

import (
	"encoding/json"
	"flag"
	"fmt"
	"os"
	"regexp"
	"strconv"
	"strings"
)

// Schema is the receipt format version this validator reads.
const Schema = 1

var checkNames = []string{"resolve", "build", "vet", "test", "wasm"}

// Receipt mirrors the JSON written by scripts/corpus/receipt.sh.
type Receipt struct {
	Schema        int    `json:"schema"`
	RunnerVersion string `json:"runner_version"`
	Mode          string `json:"mode"`
	ReleaseTag    string `json:"release_tag"`
	Selection     string `json:"selection"`
	Baseline      bool   `json:"baseline"`
	Partial       bool   `json:"partial"`
	GeneratedAt   string `json:"generated_at"`
	Gosx          struct {
		Commit  string `json:"commit"`
		Dirty   bool   `json:"dirty"`
		Ref     string `json:"ref"`
		Version string `json:"version"`
	} `json:"gosx"`
	Consumers []Consumer `json:"consumers"`
	Waivers   []Waiver   `json:"waivers"`
	Problems  []struct {
		Consumer string `json:"consumer"`
		Check    string `json:"check"`
		Kind     string `json:"kind"`
		Detail   string `json:"detail"`
	} `json:"problems"`
	Complete bool `json:"complete"`
}

// Consumer is one consumer's result.
type Consumer struct {
	Name       string  `json:"name"`
	Set        string  `json:"set"`
	Ref        string  `json:"ref"`
	Commit     *string `json:"commit"`
	PinnedGosx *string `json:"pinned_gosx"`
	Checks     []Check `json:"checks"`
}

// Check is one check cell.
type Check struct {
	Check    string  `json:"check"`
	Status   string  `json:"status"`
	Baseline string  `json:"baseline"`
	Seconds  float64 `json:"seconds"`
	Detail   string  `json:"detail"`
	Waiver   string  `json:"waiver"`
}

// Waiver is a known.tsv row applied to a failing check.
type Waiver struct {
	Consumer string   `json:"consumer"`
	Check    string   `json:"check"`
	Reason   string   `json:"reason"`
	Tests    []string `json:"tests"`
	Expires  *string  `json:"expires"`
	KnownRow string   `json:"known_row"`
}

var (
	shaRe = regexp.MustCompile(`^[0-9a-f]{40}$`)
	tagRe = regexp.MustCompile(`^v(\d+)\.(\d+)\.(\d+)$`)
)

func parseTag(s string) ([3]int, bool) {
	m := tagRe.FindStringSubmatch(s)
	if m == nil {
		return [3]int{}, false
	}
	var v [3]int
	for i := range v {
		v[i], _ = strconv.Atoi(m[i+1])
	}
	return v, true
}

// expiredBy reports whether a waiver with the given expiry no longer covers tag.
// A missing or malformed expiry counts as expired.
func expiredBy(expires *string, tag [3]int) bool {
	if expires == nil {
		return true
	}
	e, ok := parseTag(*expires)
	if !ok {
		return true
	}
	for i := range e {
		if tag[i] != e[i] {
			return e[i] < tag[i]
		}
	}
	return true // the waiver ends at its expiry release
}

// ManifestRow holds the manifest columns the validator needs.
type ManifestRow struct {
	Name       string
	Set        string
	Applicable map[string]bool
}

// ParseManifest reads manifest.tsv text.
func ParseManifest(text string) []ManifestRow {
	var rows []ManifestRow
	for _, line := range strings.Split(text, "\n") {
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		f := strings.Split(line, "\t")
		for len(f) < 11 {
			f = append(f, "")
		}
		set := f[10]
		if set == "" {
			set = "games"
		}
		rows = append(rows, ManifestRow{Name: f[0], Set: set, Applicable: map[string]bool{
			"resolve": true, "build": true, "vet": f[5] != "-", "test": f[6] != "-", "wasm": f[8] != "-",
		}})
	}
	return rows
}

// Validate returns every reason the receipt is not complete evidence for commit
// and tag. manifest lists the consumers that must be present (the games set always;
// the libraries set only when the receipt selected it).
func Validate(r *Receipt, commit, tag string, manifest []ManifestRow) []string {
	var p []string
	add := func(f string, a ...any) { p = append(p, fmt.Sprintf(f, a...)) }

	tagV, ok := parseTag(tag)
	if !ok {
		add("release tag %q is not vMAJOR.MINOR.PATCH", tag)
	}
	if !shaRe.MatchString(commit) {
		add("expected commit %q is not a full 40-character lowercase sha", commit)
	}
	if r.Schema != Schema {
		add("receipt schema %d, want %d", r.Schema, Schema)
	}
	if r.Mode != "release" {
		add("receipt mode %q, want release (run.sh -T)", r.Mode)
	}
	if r.ReleaseTag != tag {
		add("receipt is for release %q, not %q", r.ReleaseTag, tag)
	}
	if r.Gosx.Commit != commit {
		add("receipt is for GoSX commit %q, not %q", r.Gosx.Commit, commit)
	}
	if r.Gosx.Dirty {
		add("receipt was made from a checkout with local edits")
	}
	if r.Partial {
		add("receipt is from a partial run (-c or -a)")
	}
	if !r.Complete || len(r.Problems) > 0 {
		add("receipt records %d unresolved problem(s)", len(r.Problems))
		for _, pr := range r.Problems {
			add("  recorded: %s %s (%s): %s", pr.Consumer, pr.Check, pr.Kind, pr.Detail)
		}
	}

	byName := map[string]*Consumer{}
	for i := range r.Consumers {
		byName[r.Consumers[i].Name] = &r.Consumers[i]
	}
	for _, m := range manifest {
		// A library is required only when the receipt selected it (the
		// libraries or all selections); the games set is always required.
		if m.Set != "games" && r.Selection != "libraries" && r.Selection != "all" && byName[m.Name] == nil {
			continue
		}
		c := byName[m.Name]
		if c == nil {
			add("required consumer %s has no result", m.Name)
			continue
		}
		if c.Commit == nil || *c.Commit == "" {
			add("%s: no consumer commit recorded (fetch failed)", m.Name)
		}
		validateChecks(c, m, r.Waivers, add)
	}

	for _, w := range r.Waivers {
		if expiredBy(w.Expires, tagV) {
			add("waiver %s %s expired (expires %s, release %s)", w.Consumer, w.Check, strDeref(w.Expires), tag)
		}
	}
	return p
}

func validateChecks(c *Consumer, m ManifestRow, waivers []Waiver, add func(string, ...any)) {
	if len(c.Checks) != len(checkNames) {
		add("%s: %d check results, want %d", c.Name, len(c.Checks), len(checkNames))
	}
	got := map[string]Check{}
	for _, ck := range c.Checks {
		got[ck.Check] = ck
	}
	for _, name := range checkNames {
		ck, ok := got[name]
		if !ok {
			add("%s %s: no result", c.Name, name)
			continue
		}
		switch ck.Status {
		case "PASS":
			if !m.Applicable[name] {
				add("%s %s: ran a check the manifest disables", c.Name, name)
			}
		case "N/A":
			if m.Applicable[name] {
				add("%s %s: marked N/A but the manifest defines it", c.Name, name)
			}
		case "FAIL", "TIMEOUT":
			var w *Waiver
			for i := range waivers {
				if waivers[i].Consumer == c.Name && waivers[i].Check == name {
					w = &waivers[i]
				}
			}
			// An expired waiver is reported with the waiver list below.
			if ck.Waiver != "waived" || w == nil {
				add("%s %s: %s without a waiver (baseline %s)", c.Name, name, ck.Status, ck.Baseline)
			}
		default:
			add("%s %s: status %s (%s)", c.Name, name, ck.Status, ck.Detail)
		}
	}
}

func strDeref(s *string) string {
	if s == nil {
		return "(none)"
	}
	return *s
}

func main() {
	file := flag.String("receipt", "", "receipt.json from run.sh -T")
	commit := flag.String("commit", "", "full sha of the commit being released")
	tag := flag.String("tag", "", "release tag, vMAJOR.MINOR.PATCH")
	manifestPath := flag.String("manifest", "", "manifest.tsv from the default branch")
	flag.Parse()
	if *file == "" || *commit == "" || *tag == "" || *manifestPath == "" {
		flag.Usage()
		os.Exit(2)
	}
	data, err := os.ReadFile(*file)
	if err != nil {
		fmt.Fprintln(os.Stderr, "receipt:", err)
		os.Exit(2)
	}
	var r Receipt
	if err := json.Unmarshal(data, &r); err != nil {
		fmt.Fprintln(os.Stderr, "receipt: not valid JSON:", err)
		os.Exit(1)
	}
	mtext, err := os.ReadFile(*manifestPath)
	if err != nil {
		fmt.Fprintln(os.Stderr, "receipt:", err)
		os.Exit(2)
	}
	problems := Validate(&r, strings.ToLower(*commit), *tag, ParseManifest(string(mtext)))
	if len(problems) > 0 {
		fmt.Fprintf(os.Stderr, "receipt rejected for %s at %s:\n", *tag, *commit)
		for _, p := range problems {
			fmt.Fprintln(os.Stderr, " -", p)
		}
		os.Exit(1)
	}
	fmt.Printf("receipt ok: %s at %s, %d consumers, %d waivers\n", *tag, *commit, len(r.Consumers), len(r.Waivers))
}
