package main

import (
	"cmp"
	"fmt"
	"go/token"
	"path"
	"regexp"
	"slices"
	"sort"
	"strings"
)

const acceptedFile = ".github/api-breaks.txt"

type input struct {
	Module    string
	Tag       string                // baseline release tag
	Lines     []string              // incompatible changes, as apidiff prints them
	Builds    map[string]string     // lines that only one build reports
	Earlier   map[string]bool       // changes since the accepted file's baseline, if it is behind
	Rules     []tierRule            // scripts/pkgmap/layers.txt
	OldRules  []tierRule            // the same file at the release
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
			fmt.Fprintf(&b, "- %s\n", l)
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
		r.Notes = append(r.Notes, fmt.Sprintf("%s is based on %s and %s is now released. To reset it, change the header to `# Baseline: %s` and delete the entries that the gate then calls stale.", acceptedFile, base, in.Tag, in.Tag))
	default:
		r.Failures = append(r.Failures, fmt.Sprintf("%s is based on %s, but the newest tag in this history is %s. Fetch tags, or correct the `# Baseline:` line.", acceptedFile, base, in.Tag))
	}

	unreleased, headed := unreleasedPart(in.Changelog, in.Tag)
	used := map[string]bool{}
	missingHeading := false
	shown := reached(in, func(p *sourcePkg) map[string][]string { return p.refs })
	embedded := reached(in, func(p *sourcePkg) map[string][]string { return p.embeds })
	aliases := newAliases(in.Old, in.New)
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
		subject, tier := "stable package "+where, in.tier(pkg)
		typ := ""
		if m := typeName.FindStringSubmatch(symbol); m != nil {
			typ = m[1]
		}
		at := pkg + "." + typ
		// Callers cannot use the name of such a type, so they know it by another.
		unnamed := typ != "" && (internalPath(pkg) || tier == "internal-use" || !token.IsExported(typ))
		hiddenTag := strings.Contains(line, tagChange) && !token.IsExported(typ)
		switch {
		// Callers meet a type from outside the promise, and the tags of an
		// unexported one, only where a stable package shows them.
		case internalPath(pkg) || tier == "internal-use" || hiddenTag:
			// Apart from tags, only types: a function or value that a stable
			// package passes on is reported there.
			if !hiddenTag && (in.Old[pkg] == nil || !in.Old[pkg].symbols[typ].isType) {
				continue
			}
			by := shown[at]
			if len(by) == 0 {
				continue
			}
			// An experimental package promises nothing about its types, unless a
			// stable type embeds one.
			if tier != "experimental" || internalPath(pkg) || len(embedded[at]) > 0 {
				subject, tier = where+", which stable package "+strings.Join(by, ", ")+" shows to callers", "stable"
			}
		case tier == "experimental" && len(embedded[at]) > 0:
			subject, tier = where+", which stable package "+strings.Join(embedded[at], ", ")+" embeds or aliases", "stable"
		}
		build := ""
		if b := in.Builds[line]; b != "" {
			build = " (" + b + " build only)"
		}
		switch tier {
		case "experimental":
			r.Experimental = append(r.Experimental, "`"+strings.TrimPrefix(line, "- ")+"`"+build)
		case "stable":
			if _, ok := accepted[line]; !ok {
				keep := "Keep the old API"
				if strings.Contains(line, tierChange) {
					keep = "A maintainer decides a tier change. Restore the row in scripts/pkgmap/layers.txt"
				}
				r.Failures = append(r.Failures, fmt.Sprintf("incompatible change in %s%s:\n      %s\n    %s, or add this line to %s (three fields, separated by tabs):\n      %s\tpending\t<what callers must do>%s", subject, build, line, keep, acceptedFile, line, aliasHint(line, pkg, symbol, aliases)))
			}
			name := cmp.Or(symbol, pkg)
			names := []string{name}
			if unnamed {
				public := publicNames(in, at)
				for i, p := range public {
					public[i] = plain(strings.Replace(symbol, typ, p, 1))
				}
				names = append(names, public...)
				if len(public) > 0 {
					name = public[0]
				}
			}
			switch {
			case !headed:
				missingHeading = true
			case !slices.ContainsFunc(names, func(n string) bool { return mentions(breaking(unreleased), n) }):
				r.Failures = append(r.Failures, fmt.Sprintf("CHANGELOG.md does not mention `%s` in a `### Breaking` section. Under `## Unreleased`, in `### Breaking`, say what changed and what callers must do, with the name in backticks (%s).", name, where))
			}
		}
	}
	if missingHeading {
		r.Failures = append(r.Failures, fmt.Sprintf("CHANGELOG.md has no `## %s` heading, so the unreleased part cannot be found. Restore the heading.", in.Tag))
	}
	// While the list is behind, its entries compare with the release it names,
	// and new ones with the newest release.
	if !outdated || in.Earlier != nil {
		var stale []string
		for line := range accepted {
			if !used[line] && !in.Earlier[line] {
				stale = append(stale, line)
			}
		}
		sort.Strings(stale)
		for _, line := range stale {
			r.Failures = append(r.Failures, fmt.Sprintf("stale entry in %s, the gate reports no such change. Delete the line:\n      %s", acceptedFile, line))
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
		case strings.Contains(f[2], "<what callers must do>"):
			problems = append(problems, at+": the upgrade note is still the placeholder. Say what callers must do.")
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
	s, _, _ = strings.Cut(s, ", method set of ") // "T, method set of *T"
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

// ignored requires every side that has the package to ignore it, so that
// turning a library into a command does not hide what it removes.
func ignored(pkg string, old, new map[string]*sourcePkg) bool {
	o, n := old[pkg], new[pkg]
	return (o != nil || n != nil) && (o == nil || o.ignored) && (n == nil || n.ignored)
}

var strictness = map[string]int{"internal-use": 0, "experimental": 1, "stable": 2}

// tier is the stricter of the release's row and today's, for a package that the
// release already had.
func (in input) tier(pkg string) string {
	tier := tierOf(in.Rules, pkg)
	if in.Old[pkg] != nil && len(in.OldRules) > 0 {
		if was := tierOf(in.OldRules, pkg); strictness[was] > strictness[tier] {
			return was
		}
	}
	return tier
}

const tierChange = ": tier changed from stable to "

// demotions lists the stable packages of the release that today's rows no
// longer call stable.
func demotions(in input) []string {
	var out []string
	for dir, p := range in.Old {
		now := tierOf(in.Rules, dir)
		if p.ignored || internalPath(dir) || in.New[dir] == nil || len(in.OldRules) == 0 || tierOf(in.OldRules, dir) != "stable" || now == "stable" {
			continue
		}
		out = append(out, "- package "+path.Join(in.Module, dir)+tierChange+now)
	}
	return out
}

var (
	typeName     = regexp.MustCompile(`^\(?\*?([A-Za-z0-9_]+)`)
	changedSides = regexp.MustCompile(`: changed from (.*)$`)
)

// newAliases names the types that were declared and are now aliases.
func newAliases(old, new map[string]*sourcePkg) map[string]bool {
	out := map[string]bool{}
	for dir, p := range new {
		for name, s := range p.symbols {
			if was := old[dir]; was != nil && s.alias && was.symbols[name].isType && !was.symbols[name].alias {
				out[dir+"."+name] = true
			}
		}
	}
	return out
}

// aliasHint explains a report that may be no break: apidiff does not see that
// an alias names a type identical to the one it replaced.
func aliasHint(line, pkg, symbol string, aliases map[string]bool) string {
	same := false
	if m := changedSides.FindStringSubmatch(line); m != nil {
		for i := strings.Index(m[1], " to "); i >= 0 && !same; {
			same = m[1][:i] == m[1][i+4:]
			next := strings.Index(m[1][i+1:], " to ")
			if next < 0 {
				break
			}
			i += next + 1
		}
	}
	switch {
	case len(aliases) == 0 && same:
		return "\n    Look for a field, result or variable that changed from this type to another one."
	case len(aliases) == 0 || !same && !aliases[pkg+"."+symbol]:
		return ""
	}
	return "\n    A type here is now an alias. If it names an identical type, callers need nothing: record the line with the note `no action needed: alias to an identical type`. Each symbol that the gate lists still has to be named under `### Breaking`, because the gate cannot prove that the two are identical."
}

var breakingHeading = regexp.MustCompile(`(?m)^##.*$`)

// breaking returns the text under the `### Breaking` headings.
func breaking(text string) string {
	var b strings.Builder
	heads := breakingHeading.FindAllStringIndex(text, -1)
	for i, h := range heads {
		if !strings.HasPrefix(text[h[0]:h[1]], "### Breaking") {
			continue
		}
		end := len(text)
		for _, next := range heads[i+1:] {
			if !strings.HasPrefix(text[next[0]:], "####") {
				end = next[0]
				break
			}
		}
		b.WriteString(text[h[1]:end])
	}
	return b.String()
}

// Methods that every Go reader already knows need no comment.
var standardMethods = map[string]bool{"Error": true, "Unwrap": true, "Is": true, "As": true, "String": true}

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

// plain drops type parameters and the parentheses of a receiver.
func plain(s string) string {
	return receiverForm.ReplaceAllString(typeParam.ReplaceAllString(s, ""), "$1")
}

// mentions reports whether a code span names the symbol: `Name`, `pkg.Name`,
// `Type.Method` (written "(*Type).Method" by apidiff) or a package path.
func mentions(text, symbol string) bool {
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
		if p.ignored || internalPath(dir) || in.tier(dir) != "stable" {
			continue
		}
		for name, s := range p.symbols {
			if _, method, ok := strings.Cut(name, "."); s.documented || ok && standardMethods[method] {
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
