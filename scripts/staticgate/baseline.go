package main

import (
	"bytes"
	"cmp"
	"encoding/json"
	"fmt"
	"io"
	"path/filepath"
	"slices"
	"strings"
)

// entry identifies a finding without its line number, so that edits elsewhere
// in a file do not change it. Identical findings appear once each.
type entry struct{ file, check, message string }

type finding struct {
	entry
	line, column int
}

// baseline is the file of accepted findings. A note is an optional fourth
// column that says why an entry is still there.
type baseline struct {
	version string
	entries []entry
	notes   map[entry]string
}

const header = "# Accepted staticcheck findings: file, check, message and an optional note, tab separated.\n" +
	"# Do not add lines. `make test-static-update` removes the ones you fix.\n" +
	"# staticcheck "

// parseFindings reads `staticcheck -f json` output from a run in dir and makes
// the file names relative to root.
func parseFindings(root, dir string, data []byte) ([]finding, error) {
	var found []finding
	for dec := json.NewDecoder(bytes.NewReader(data)); ; {
		var d struct {
			Code, Message string
			Location      struct {
				File         string
				Line, Column int
			}
		}
		if err := dec.Decode(&d); err == io.EOF {
			return found, nil
		} else if err != nil {
			return nil, fmt.Errorf("read staticcheck output: %w", err)
		}
		file := d.Location.File
		// Merged results name files relative to the directory of the run.
		if file != "" && !filepath.IsAbs(file) {
			file = filepath.Join(dir, file)
		}
		e := entry{relative(root, file), d.Code, strings.Join(strings.Fields(d.Message), " ")}
		found = append(found, finding{e, d.Location.Line, d.Location.Column})
	}
}

func parseBaseline(data []byte) (baseline, error) {
	b := baseline{notes: map[entry]string{}}
	for i, line := range strings.Split(string(data), "\n") {
		if v, ok := strings.CutPrefix(line, "# staticcheck "); ok {
			b.version = v
		}
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		fields := strings.Split(line, "\t")
		if len(fields) != 3 && len(fields) != 4 {
			return b, fmt.Errorf("baseline line %d: want file, check, message and an optional note", i+1)
		}
		e := entry{fields[0], fields[1], fields[2]}
		b.entries = append(b.entries, e)
		if len(fields) == 4 {
			b.notes[e] = fields[3]
		}
	}
	return b, nil
}

func formatBaseline(entries []entry, notes map[entry]string) []byte {
	sorted := slices.Clone(entries)
	slices.SortFunc(sorted, order)
	out := []byte(header + version + "\n")
	for _, e := range sorted {
		out = fmt.Appendf(out, "%s\t%s\t%s", e.file, e.check, e.message)
		if note := notes[e]; note != "" {
			out = fmt.Appendf(out, "\t%s", note)
		}
		out = append(out, '\n')
	}
	return out
}

func order(a, b entry) int {
	return cmp.Or(strings.Compare(a.file, b.file), strings.Compare(a.check, b.check), strings.Compare(a.message, b.message))
}

func counts(entries []entry) map[entry]int {
	n := map[entry]int{}
	for _, e := range entries {
		n[e]++
	}
	return n
}

// accept turns every finding into an entry.
func accept(found []finding) []entry {
	out := make([]entry, len(found))
	for i, f := range found {
		out[i] = f.entry
	}
	return out
}

// compare splits the findings and the baseline into what is new, what no longer
// matches and what still does.
func compare(found []finding, known []entry) (added []finding, stale, kept []entry) {
	left := counts(known)
	for _, f := range found {
		if left[f.entry] > 0 {
			left[f.entry]--
			kept = append(kept, f.entry)
			continue
		}
		added = append(added, f)
	}
	for _, e := range known {
		if left[e] > 0 {
			left[e]--
			stale = append(stale, e)
		}
	}
	slices.SortFunc(added, func(a, b finding) int { return cmp.Or(order(a.entry, b.entry), a.line-b.line) })
	return added, stale, kept
}

// grew returns the entries that the base baseline does not contain, following
// renamed files.
func grew(current, before []entry, renamed map[string]string) []entry {
	left := map[entry]int{}
	for _, e := range before {
		if to, ok := renamed[e.file]; ok {
			e.file = to
		}
		left[e]++
	}
	var out []entry
	for _, e := range current {
		if left[e] > 0 {
			left[e]--
			continue
		}
		out = append(out, e)
	}
	return out
}

// renames reads `git diff --name-status -M -z` into old path to new path.
func renames(diff []byte) map[string]string {
	out := map[string]string{}
	fields := strings.Split(string(diff), "\x00")
	for i := 0; i+1 < len(fields); i += 2 {
		if strings.HasPrefix(fields[i], "R") && i+2 < len(fields) {
			out[fields[i+1]] = fields[i+2]
			i++
		}
	}
	return out
}
