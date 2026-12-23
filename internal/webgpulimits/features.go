package webgpulimits

import (
	"fmt"
	"regexp"
	"strings"
)

var (
	// atomicStore(&drawArgs[base + 4u], value) or drawArgs[base + 4u] = value.
	reArgsWriteA   = regexp.MustCompile(`atomicStore\(\s*&\s*(\w*[Aa]rgs\w*)\s*\[[^\]\n]*\+\s*4u\s*\]\s*,\s*([^;\n]*)\)`)
	reArgsWriteB   = regexp.MustCompile(`(\w*[Aa]rgs\w*)\s*\[[^\]\n]*\+\s*4u\s*\]\s*=\s*([^;\n]*);`)
	reIndirect     = regexp.MustCompile(`\.draw(?:Indexed)?Indirect\(\s*([\w.]*)`)
	reTimestampSet = regexp.MustCompile(`createQuerySet\(\s*\{[^}]*type\s*:\s*["\x27]timestamp["\x27]`)
	reEnable       = regexp.MustCompile(`\benable\s+(\w+)\s*;`)
	// A gate is a test whose failure stops the feature path, as in
	// "if (!x.indirectFirstInstance)" or "x.indirectFirstInstance ? a : b".
	reFirstInstGate = regexp.MustCompile(`!\s*[\w.]*[iI]ndirectFirstInstance\b|[iI]ndirectFirstInstance\s*(?:&&|\?\s)|hasFeature\(\s*["']indirect-first-instance["']\s*\)\s*(?:&&|\?\s|\))\s*(?:\?|&&|\{)`)
)

// enableFeature maps a WGSL "enable" directive to the device feature that
// allows it.
var enableFeature = map[string]string{
	"f16":                  "shader-f16",
	"subgroups":            "subgroups",
	"clip_distances":       "clip-distances",
	"dual_source_blending": "dual-source-blending",
	"primitive_index":      "primitive-index",
}

// featureFindings checks optional-feature use file by file.
func featureFindings(files []*file) []Finding {
	// Pass 1: names of indirect argument arrays that a shader fills with a
	// first instance other than 0. Any file that draws from one needs the
	// feature check too.
	argNames := map[string]bool{}
	var out []Finding
	type writer struct {
		f    *file
		line int
		name string
	}
	var writers []writer
	codes := map[*file]string{}
	for _, f := range files {
		code := stripComments(f.src)
		codes[f] = code
		for _, re := range []*regexp.Regexp{reArgsWriteA, reArgsWriteB} {
			for _, m := range re.FindAllStringSubmatchIndex(code, -1) {
				val := strings.TrimSpace(code[m[4]:m[5]])
				if val == "0u" || val == "0" {
					continue
				}
				name := code[m[2]:m[3]]
				argNames[strings.ToLower(name)] = true
				writers = append(writers, writer{f, lineOf(code, m[0]), name})
			}
		}
	}
	for _, w := range writers {
		if !reFirstInstGate.MatchString(codes[w.f]) {
			out = append(out, Finding{Rule: RuleIndirectFirstInst, File: w.f.path, Line: w.line, Unit: w.name, Entry: "writes",
				Detail: "a shader writes a nonzero first instance into indirect draw arguments, and this file never ends the path when the \"indirect-first-instance\" feature is missing"})
		}
	}
	for _, f := range files {
		code := codes[f]
		for _, m := range reIndirect.FindAllStringSubmatchIndex(code, -1) {
			arg := strings.ToLower(code[m[2]:m[3]])
			consumes := false
			for n := range argNames {
				if strings.Contains(arg, n) {
					consumes = true
				}
			}
			if consumes && !reFirstInstGate.MatchString(code) {
				out = append(out, Finding{Rule: RuleIndirectFirstInst, File: f.path, Line: lineOf(code, m[0]), Unit: code[m[2]:m[3]], Entry: "draws",
					Detail: "draws from indirect arguments that carry a nonzero first instance, and this file never ends the path when the \"indirect-first-instance\" feature is missing"})
			}
		}
		for _, m := range reEnable.FindAllStringSubmatchIndex(code, -1) {
			name := code[m[2]:m[3]]
			feature, ok := enableFeature[name]
			if !ok {
				continue
			}
			if !hasFeatureCheck(code, feature) {
				out = append(out, Finding{Rule: RuleEnableDirective, File: f.path, Line: lineOf(code, m[0]), Unit: "enable " + name,
					Detail: fmt.Sprintf("WGSL \"enable %s;\" needs the %q feature, and this file never checks for it", name, feature)})
			}
		}
		if strings.Contains(code, "primitive_index") && !hasFeatureCheck(code, "primitive-index") &&
			!hasFeatureCheck(code, "chromium-experimental-primitive-index") {
			out = append(out, Finding{Rule: RulePrimitiveIndex, File: f.path, Line: lineOf(code, strings.Index(code, "primitive_index")), Unit: "primitive_index",
				Detail: "uses primitive_index and never checks the \"primitive-index\" feature"})
		}
		// Creating a timestamp query set fails without the feature. Passing a
		// query set on as timestampWrites does not, so only creation counts.
		if m := reTimestampSet.FindStringIndex(code); m != nil && !hasFeatureCheck(code, "timestamp-query") {
			out = append(out, Finding{Rule: RuleTimestampQuery, File: f.path, Line: lineOf(code, m[0]), Unit: "createQuerySet",
				Detail: "creates a timestamp query set and never checks the \"timestamp-query\" feature"})
		}
	}
	return out
}

// hasFeatureCheck reports whether code asks a feature set about the feature.
func hasFeatureCheck(code, feature string) bool {
	re := regexp.MustCompile(`(?:features\??\.has|hasFeature|featureSupported|FeatureSupported)\w*\(\s*(?:[\w.]+\s*,\s*)?["']` + regexp.QuoteMeta(feature) + `["']`)
	return re.MatchString(code)
}

func lineOf(s string, idx int) int {
	if idx < 0 {
		return 0
	}
	return strings.Count(s[:idx], "\n") + 1
}

// stripComments removes // and /* */ comments and keeps strings, templates and
// line breaks.
func stripComments(s string) string {
	var b strings.Builder
	for i := 0; i < len(s); i++ {
		c := s[i]
		switch {
		case c == '/' && i+1 < len(s) && s[i+1] == '/':
			for i < len(s) && s[i] != '\n' {
				i++
			}
			b.WriteByte('\n')
		case c == '/' && i+1 < len(s) && s[i+1] == '*':
			i += 2
			for i+1 < len(s) && !(s[i] == '*' && s[i+1] == '/') {
				if s[i] == '\n' {
					b.WriteByte('\n')
				}
				i++
			}
			i++
		case c == '"' || c == '\'' || c == '`':
			j := i + 1
			for j < len(s) && s[j] != c && (c == '`' || s[j] != '\n') {
				if s[j] == '\\' {
					j++
				}
				j++
			}
			if j >= len(s) {
				j = len(s) - 1
			}
			b.WriteString(s[i : j+1])
			i = j
		default:
			b.WriteByte(c)
		}
	}
	return b.String()
}
