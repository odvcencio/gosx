package main

import (
	"fmt"
	"regexp"
	"sort"
	"strings"
)

const acceptedFile = ".github/api-breaks.txt"

type input struct {
	Module    string
	Tag       string                // baseline release tag
	Lines     []string              // incompatible changes, as apidiff prints them
	Rules     []tierRule            // scripts/pkgmap/layers.txt
	Old, New  map[string]*sourcePkg // by module-relative folder
	Accepted  []byte                // .github/api-breaks.txt
	Changelog []byte
}

type result struct {
	Failures     []string
	Experimental []string
	Notes        []string
}

func (r result) String() string {
	var b strings.Builder
	for _, n := range r.Notes {
		fmt.Fprintf(&b, "Note: %s\n\n", n)
	}
	if len(r.Experimental) > 0 {
		b.WriteString("Incompatible changes in experimental packages (paste into the pull request):\n\n")
		for _, l := range r.Experimental {
			fmt.Fprintf(&b, "- `%s`\n", strings.TrimPrefix(l, "- "))
		}
		b.WriteString("\n")
	}
	if len(r.Failures) == 0 {
		b.WriteString("apigate: ok\n")
		return b.String()
	}
	fmt.Fprintf(&b, "apigate: %d problem(s)\n\n", len(r.Failures))
	for _, f := range r.Failures {
		fmt.Fprintf(&b, "- %s\n", f)
	}
	return b.String()
}

// releaseVersion is the root Version constant, which every release changes.
var releaseVersion = regexp.MustCompile(`^- Version: value changed from "[0-9.]+" to "[0-9.]+"$`)

func evaluate(in input) result {
	var r result
	accepted, base, problems := parseAccepted(in.Accepted)
	r.Failures = append(r.Failures, problems...)

	// After a release the file still names the previous tag. That must not fail
	// unrelated pull requests, so old entries are then reported, not rejected.
	outdated := false
	switch {
	case base == "" || base == in.Tag:
	case newestTag([]string{base, in.Tag}) == in.Tag:
		outdated = true
		r.Notes = append(r.Notes, fmt.Sprintf("%s is based on %s and %s is now released. To reset it, delete every entry and change the header to `# Baseline: %s`.", acceptedFile, base, in.Tag, in.Tag))
	default:
		r.Failures = append(r.Failures, fmt.Sprintf("%s is based on %s, but the newest tag in this history is %s. Fetch tags, or correct the `# Baseline:` line.", acceptedFile, base, in.Tag))
	}

	unreleased, headed := unreleasedPart(in.Changelog, in.Tag)
	used := map[string]bool{}
	missingHeading := false
	for _, line := range in.Lines {
		if releaseVersion.MatchString(line) {
			continue
		}
		used[line] = true
		pkg, symbol := splitChange(line, in.Module, in.Old, in.New)
		if ignored(pkg, in.Old, in.New) {
			continue
		}
		where := pkg
		if pkg == "." {
			where = "the root package"
		}
		switch tierOf(in.Rules, pkg) {
		case "experimental":
			r.Experimental = append(r.Experimental, line)
		case "stable":
			if _, ok := accepted[line]; !ok {
				r.Failures = append(r.Failures, fmt.Sprintf("incompatible change in stable package %s:\n      %s\n    Keep the old API, or add this line to %s (three fields, separated by tabs):\n      %s\tpending\t<what callers must do>", where, line, acceptedFile, line))
			}
			name := symbol
			if name == "" {
				name = pkg
			}
			switch {
			case !headed:
				missingHeading = true
			case !mentions(unreleased, name):
				r.Failures = append(r.Failures, fmt.Sprintf("CHANGELOG.md does not mention `%s`. Under `## Unreleased`, say what changed and what callers must do, with the name in backticks (%s).", name, where))
			}
		}
	}
	if missingHeading {
		r.Failures = append(r.Failures, fmt.Sprintf("CHANGELOG.md has no `## %s` heading, so the unreleased part cannot be found. Restore the heading.", in.Tag))
	}
	if !outdated {
		var stale []string
		for line := range accepted {
			if !used[line] {
				stale = append(stale, line)
			}
		}
		sort.Strings(stale)
		for _, line := range stale {
			r.Failures = append(r.Failures, fmt.Sprintf("stale entry in %s, apidiff no longer reports it. Delete the line:\n      %s", acceptedFile, line))
		}
	}
	r.Failures = append(r.Failures, undocumented(in)...)
	return r
}

var prField = regexp.MustCompile(`^(pending|#\d+)$`)

func parseAccepted(data []byte) (entries map[string]bool, base string, problems []string) {
	entries = map[string]bool{}
	for i, line := range strings.Split(string(data), "\n") {
		line = strings.TrimRight(line, "\r")
		at := fmt.Sprintf("%s:%d", acceptedFile, i+1)
		if rest, ok := strings.CutPrefix(line, "# Baseline:"); ok {
			base = strings.TrimSpace(rest)
			if !stableTag.MatchString(base) {
				problems = append(problems, at+": write the baseline as `# Baseline: vX.Y.Z`")
				base = ""
			}
			continue
		}
		if strings.TrimSpace(line) == "" || strings.HasPrefix(line, "#") {
			continue
		}
		f := strings.Split(line, "\t")
		switch {
		case len(f) != 3:
			problems = append(problems, at+": want three fields separated by single tabs: apidiff line, `#<pull request>` or `pending`, upgrade note")
		case !prField.MatchString(f[1]):
			problems = append(problems, at+": the second field must be `#<number>` or `pending`")
		case strings.TrimSpace(f[2]) == "":
			problems = append(problems, at+": the upgrade note is empty. Say what callers must do.")
		case entries[f[0]]:
			problems = append(problems, at+": this change is already listed. Delete the line.")
		}
		if len(f) > 0 {
			entries[f[0]] = true
		}
	}
	if base == "" {
		problems = append(problems, acceptedFile+": add a `# Baseline: vX.Y.Z` line that names the release the entries compare with")
	}
	return entries, base, problems
}

// splitChange returns the package folder ("." for the root) and the symbol of
// one apidiff line. The symbol is empty when the line is about a whole package.
func splitChange(line, module string, trees ...map[string]*sourcePkg) (pkg, symbol string) {
	s := strings.TrimPrefix(line, "- ")
	if rest, ok := strings.CutPrefix(s, "package "); ok {
		path, _, _ := strings.Cut(rest, ": ")
		if path == module {
			return ".", ""
		}
		return strings.TrimPrefix(path, module+"/"), ""
	}
	s, _, _ = strings.Cut(s, ": ")
	s, _, _ = strings.Cut(s, ", ") // "T, method set of *T"
	rest, sub := strings.CutPrefix(s, "./")
	if !sub {
		rest, sub = strings.CutPrefix(s, module+"/")
	}
	if !sub {
		return ".", strings.TrimPrefix(s, module+".")
	}
	for _, tree := range trees {
		for dir := range tree {
			if len(dir) > len(pkg) && strings.HasPrefix(rest, dir+".") {
				pkg = dir
			}
		}
	}
	if pkg == "" {
		// Unknown folder: keep it, so that it is checked rather than skipped.
		pkg, symbol, _ = strings.Cut(rest, ".")
		return pkg, symbol
	}
	return pkg, rest[len(pkg)+1:]
}

func ignored(pkg string, old, new map[string]*sourcePkg) bool {
	if p := new[pkg]; p != nil {
		return p.ignored
	}
	p := old[pkg]
	return p != nil && p.ignored
}

// unreleasedPart is everything above the heading of the baseline release. It
// also covers a version whose notes are written but whose tag does not exist yet.
func unreleasedPart(changelog []byte, tag string) (string, bool) {
	heading := regexp.MustCompile(`(?m)^## \[?` + regexp.QuoteMeta(tag) + `([^0-9.]|$)`)
	loc := heading.FindIndex(changelog)
	if loc == nil {
		return "", false
	}
	return string(changelog[:loc[0]]), true
}

var (
	codeSpan  = regexp.MustCompile("`[^`\n]+`")
	typeParam = regexp.MustCompile(`\[[^\]]*\]`)
	// receiverForm matches "(*Type)" and "(Type)", but not a call's arguments.
	receiverForm = regexp.MustCompile(`\(\*?([A-Z][A-Za-z0-9_]*)\)`)
)

// mentions reports whether a code span names the symbol: `Name`, `pkg.Name`,
// `Type.Method` (written "(*Type).Method" by apidiff) or a package path.
func mentions(text, symbol string) bool {
	plain := func(s string) string {
		return receiverForm.ReplaceAllString(typeParam.ReplaceAllString(s, ""), "$1")
	}
	word := regexp.MustCompile(`(^|[^A-Za-z0-9_])` + regexp.QuoteMeta(plain(symbol)) + `($|[^A-Za-z0-9_])`)
	for _, span := range codeSpan.FindAllString(text, -1) {
		if word.MatchString(plain(span)) {
			return true
		}
	}
	return false
}

// undocumented lists exported symbols that are new in stable packages and have
// no doc comment.
func undocumented(in input) []string {
	var out []string
	for dir, p := range in.New {
		if p.ignored || tierOf(in.Rules, dir) != "stable" {
			continue
		}
		for name, s := range p.symbols {
			if s.documented {
				continue
			}
			if old := in.Old[dir]; old != nil {
				if _, ok := old.symbols[name]; ok {
					continue
				}
			}
			out = append(out, fmt.Sprintf("%s: new exported symbol %s in a stable package has no doc comment. Add one, or unexport it.", s.pos, name))
		}
	}
	sort.Strings(out)
	return out
}
