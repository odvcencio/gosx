package main

import (
	"bytes"
	"cmp"
	"encoding/json"
	"fmt"
	"io"
	"path"
	"path/filepath"
	"slices"
	"strings"
)

// entry identifies a finding by folder, not by file or line, so that moving code
// inside a package is not a new finding. Identical findings appear once each.
type entry struct{ dir, check, message string }

type finding struct {
	entry
	file         string
	line, column int
	// detail is the whole message when the entry keeps only part of it.
	detail string
}

// baseline is the file of accepted findings. A note is an optional fourth
// column that says why an entry is still there.
type baseline struct {
	version string
	entries []entry
	notes   map[entry]string
}

const header = "# Accepted staticcheck findings: folder, check, message and an optional note, tab separated.\n" +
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
		file = relative(root, file)
		message := strings.Join(strings.Fields(d.Message), " ")
		e, detail := entryFor(file, d.Code, message), ""
		if e.message != message {
			detail = message
		}
		found = append(found, finding{e, file, d.Location.Line, d.Location.Column, detail})
	}
}

// entryFor returns the entry of a finding in file. A deprecation message ends
// with the words of the Deprecated comment. The entry leaves them out, so that
// better words are not a new finding.
func entryFor(file, check, message string) entry {
	if check == "SA1019" {
		message, _, _ = strings.Cut(message, ": ")
	}
	return entry{path.Dir(file), check, message}
}

func parseBaseline(data []byte) (baseline, error) {
	b := baseline{notes: map[entry]string{}}
	for i, line := range strings.Split(string(data), "\n") {
		line = strings.TrimSuffix(line, "\r") // Git may check out Windows line endings.
		if v, ok := strings.CutPrefix(line, "# staticcheck "); ok {
			b.version = v
		}
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		fields := strings.Split(line, "\t")
		if len(fields) != 3 && len(fields) != 4 {
			return b, fmt.Errorf("baseline line %d: want folder, check, message and an optional note", i+1)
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
		out = fmt.Appendf(out, "%s\t%s\t%s", e.dir, e.check, e.message)
		if note := notes[e]; note != "" {
			out = fmt.Appendf(out, "\t%s", note)
		}
		out = append(out, '\n')
	}
	return out
}

func order(a, b entry) int {
	return cmp.Or(strings.Compare(a.dir, b.dir), strings.Compare(a.check, b.check), strings.Compare(a.message, b.message))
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
	slices.SortFunc(added, func(a, b finding) int {
		return cmp.Or(strings.Compare(a.file, b.file), a.line-b.line, order(a.entry, b.entry))
	})
	return added, stale, kept
}

// folderMoves returns the pairs of folders that git saw a Go file move between.
func folderMoves(renamed map[string]string) map[[2]string]bool {
	moves := map[[2]string]bool{}
	for from, to := range renamed {
		if strings.HasSuffix(to, ".go") && path.Dir(from) != path.Dir(to) {
			moves[[2]string{path.Dir(from), path.Dir(to)}] = true
		}
	}
	return moves
}

type move struct{ from, to entry }

// follow pairs each entry of gone with one of came that is the same finding in a
// folder that files moved to. rest is what of came has no partner.
func follow(gone, came []entry, moves map[[2]string]bool) (moved []move, rest []entry) {
	used := make([]bool, len(gone))
next:
	for _, to := range came {
		for i, from := range gone {
			if !used[i] && from.check == to.check && from.message == to.message && moves[[2]string{from.dir, to.dir}] {
				used[i] = true
				moved = append(moved, move{from, to})
				continue next
			}
		}
		rest = append(rest, to)
	}
	return moved, rest
}

// grew returns the entries that the base baseline does not contain, following
// moved files.
func grew(current, before []entry, moves map[[2]string]bool) []entry {
	left := counts(before)
	var came []entry
	for _, e := range current {
		if left[e] > 0 {
			left[e]--
			continue
		}
		came = append(came, e)
	}
	var gone []entry
	for _, e := range before {
		if left[e] > 0 {
			left[e]--
			gone = append(gone, e)
		}
	}
	_, rest := follow(gone, came, moves)
	return rest
}

// fromEdits drops from grown what a tool upgrade may add: an entry stays in the
// result when the findings in untouched files do not account for all of it.
func fromEdits(grown, current, before []entry, found []finding, edited map[string]bool) []entry {
	untouched := map[entry]int{}
	for _, f := range found {
		if !edited[f.file] {
			untouched[f.entry]++
		}
	}
	now, old := counts(current), counts(before)
	var out []entry
	for _, e := range grown {
		if now[e] > max(old[e], untouched[e]) {
			now[e]--
			out = append(out, e)
		}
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
