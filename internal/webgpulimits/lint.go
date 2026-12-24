// Package webgpulimits is a build-time lint that keeps the Scene3D runtime
// inside the WebGPU core limits.
//
// A device that asks for nothing extra gets the default limits and no optional
// features. This package reads the runtime's TypeScript and WGSL sources and
// reports:
//
//   - a shader stage that sees more than 8 storage buffers or 4 storage
//     textures, in a WGSL module or in a bind group layout literal;
//   - use of an optional feature (indirect first instance, primitive_index,
//     WGSL "enable" directives, timestamp queries) in a file that never checks
//     for it.
//
// The scanner reads source text. It does not run the runtime and it does not
// track scopes. It resolves string constants, array joins, templates and calls
// to named functions, and it drops what it cannot resolve, so its counts are a
// floor: a violation it reports is real, and a clean result is not a proof.
// Known violations sit on the dated allowlist in allowlist.go.
package webgpulimits

import (
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
)

// Finding is one violation.
type Finding struct {
	Rule   string
	File   string // repository-relative, slash separated
	Line   int
	Unit   string // the const, function or call that holds the shader or layout
	Entry  string // the entry point, when the rule is per entry point
	Detail string
}

// Key is the stable identity the allowlist matches on. It leaves out the line
// so an edit that moves code does not break the match.
func (f Finding) Key() string {
	return strings.Join([]string{f.Rule, f.File, f.Unit, f.Entry}, "|")
}

func (f Finding) String() string {
	loc := fmt.Sprintf("%s:%d", f.File, f.Line)
	name := f.Unit
	if f.Entry != "" {
		name += " " + f.Entry
	}
	return fmt.Sprintf("%s [%s] %s: %s", loc, f.Rule, name, f.Detail)
}

// Rule names.
const (
	RuleStorageBuffers    = "storage-buffers"
	RuleStorageTextures   = "storage-textures"
	RuleLayoutBuffers     = "layout-storage-buffers"
	RuleLayoutTextures    = "layout-storage-textures"
	RuleIndirectFirstInst = "indirect-first-instance"
	RulePrimitiveIndex    = "primitive-index"
	RuleEnableDirective   = "enable-directive"
	RuleTimestampQuery    = "timestamp-query"
)

// Report is the result of a scan: the findings, and what the scan covered, so
// a reader can see that it looked at shaders and did not pass by finding none.
type Report struct {
	Findings []Finding
	// Files is how many source files were read.
	Files int
	// Entries is how many WGSL entry points the scan analyzed.
	Entries int
	// MaxStorageBuffers and MaxStorageTextures are the highest counts any one
	// entry point showed, whether or not they broke a limit.
	MaxStorageBuffers, MaxStorageTextures int
}

// Scan reads every runtime source under root and returns the report, with
// findings sorted.
// root is the repository root. It reads client/runtime, client/js/bootstrap-src
// and any .wgsl files below them, and skips node_modules and tests.
func Scan(root string) (Report, error) {
	var files []*file
	for _, dir := range []string{"client/runtime", "client/js/bootstrap-src"} {
		base := filepath.Join(root, filepath.FromSlash(dir))
		err := filepath.WalkDir(base, func(path string, d fs.DirEntry, err error) error {
			if err != nil {
				return err
			}
			if d.IsDir() {
				switch d.Name() {
				case "node_modules", "tests", "generated":
					return filepath.SkipDir
				}
				return nil
			}
			name := d.Name()
			if !(strings.HasSuffix(name, ".ts") || strings.HasSuffix(name, ".wgsl")) ||
				strings.HasSuffix(name, ".d.ts") || strings.Contains(name, ".test.") {
				return nil
			}
			data, err := os.ReadFile(path)
			if err != nil {
				return err
			}
			rel, _ := filepath.Rel(root, path)
			files = append(files, newFile(filepath.ToSlash(rel), string(data)))
			return nil
		})
		if err != nil {
			return Report{}, err
		}
	}
	return ScanFiles(files), nil
}

// ScanSource scans one in-memory file. It is for tests.
func ScanSource(path, src string) Report {
	return ScanFiles([]*file{newFile(path, src)})
}

// ScanFiles scans a set of files as one corpus.
func ScanFiles(files []*file) Report {
	c := newCorpus(files)
	var out []Finding
	var stats Report
	stats.Files = len(files)
	for _, f := range files {
		ev := newEvaluator(c)
		if strings.HasSuffix(f.path, ".wgsl") {
			out = append(out, moduleFindings(&stats, f, f.path, 1, f.src)...)
		} else {
			for _, d := range f.decls {
				value := ev.evalDecl(d)
				if !value.at {
					continue
				}
				text := value.String()
				if !reEntry.MatchString(text) {
					continue
				}
				out = append(out, moduleFindings(&stats, f, d.name, d.line, text)...)
			}
			out = append(out, inlineModules(&stats, f, ev)...)
			out = append(out, layoutFindings(f)...)
		}
	}
	out = append(out, featureFindings(files)...)
	stats.Findings = dedupe(out)
	return stats
}

func moduleFindings(stats *Report, f *file, unit string, line int, text string) []Finding {
	var out []Finding
	for _, e := range analyzeWGSL(text) {
		stats.Entries++
		stats.MaxStorageBuffers = max(stats.MaxStorageBuffers, len(e.StorageBuffers))
		stats.MaxStorageTextures = max(stats.MaxStorageTextures, len(e.StorageTextures))
		if n := len(e.StorageBuffers); n > MaxStorageBuffersPerStage {
			out = append(out, Finding{Rule: RuleStorageBuffers, File: f.path, Line: line, Unit: unit, Entry: e.Name,
				Detail: fmt.Sprintf("%s stage sees %d storage buffers (limit %d): %s", e.Stage, n, MaxStorageBuffersPerStage, strings.Join(e.StorageBuffers, ", "))})
		}
		if n := len(e.StorageTextures); n > MaxStorageTexturesPerStage {
			out = append(out, Finding{Rule: RuleStorageTextures, File: f.path, Line: line, Unit: unit, Entry: e.Name,
				Detail: fmt.Sprintf("%s stage sees %d storage textures (limit %d): %s", e.Stage, n, MaxStorageTexturesPerStage, strings.Join(e.StorageTextures, ", "))})
		}
	}
	return out
}

// inlineModules handles createShaderModule({ code: <expr> }) where the code is
// written in the call rather than held in a named constant.
func inlineModules(stats *Report, f *file, ev *evaluator) []Finding {
	var out []Finding
	toks := f.toks
	for i := 0; i+2 < len(toks); i++ {
		if toks[i].kind != tIdent || toks[i].val != "createShaderModule" || toks[i+1].val != "(" {
			continue
		}
		end := matching(toks, i+1)
		args := toks[i+2 : min(end, len(toks))]
		for j := 0; j+1 < len(args); j++ {
			if args[j].kind == tIdent && args[j].val == "code" && args[j+1].val == ":" {
				stop := exprEnd(args, j+2)
				text := ev.eval(f, args[j+2:stop]).String()
				if reEntry.MatchString(text) {
					out = append(out, moduleFindings(stats, f, "createShaderModule", toks[i].line, text)...)
				}
			}
		}
	}
	return out
}

func dedupe(in []Finding) []Finding {
	seen := map[string]bool{}
	var out []Finding
	for _, f := range in {
		k := f.Key()
		if seen[k] {
			continue
		}
		seen[k] = true
		out = append(out, f)
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].File != out[j].File {
			return out[i].File < out[j].File
		}
		if out[i].Line != out[j].Line {
			return out[i].Line < out[j].Line
		}
		return out[i].Key() < out[j].Key()
	})
	return out
}

var (
	reVisibility = regexp.MustCompile(`visibility\s*:\s*([^,}]+)`)
	reBufType    = regexp.MustCompile(`buffer\s*:\s*\{[^}]*type\s*:\s*["'](storage|read-only-storage)["']`)
	reStorageTex = regexp.MustCompile(`storageTexture\s*:`)
)

// layoutFindings reads createBindGroupLayout calls whose entries are written
// as object literals and counts storage bindings per stage by visibility.
// Entries built by a loop or a helper are out of reach.
func layoutFindings(f *file) []Finding {
	var out []Finding
	toks := f.toks
	for i := 0; i+1 < len(toks); i++ {
		if toks[i].kind != tIdent || toks[i].val != "createBindGroupLayout" || toks[i+1].val != "(" {
			continue
		}
		end := matching(toks, i+1)
		args := toks[i+2 : min(end, len(toks))]
		var entries [][]token
		for j := 0; j+2 < len(args); j++ {
			if args[j].val == "entries" && args[j+1].val == ":" && args[j+2].val == "[" {
				close := matching(args, j+2)
				entries = append(entries, splitTop(args[j+3:min(close, len(args))], ",")...)
			}
		}
		buf := map[string]int{}
		tex := map[string]int{}
		for _, el := range entries {
			text := tokensText(el)
			stages := visibilityStages(text)
			if m := reBufType.FindString(text); m != "" {
				for _, s := range stages {
					buf[s]++
				}
			}
			if reStorageTex.MatchString(text) {
				for _, s := range stages {
					tex[s]++
				}
			}
		}
		for _, s := range []string{"vertex", "fragment", "compute"} {
			if buf[s] > MaxStorageBuffersPerStage {
				out = append(out, Finding{Rule: RuleLayoutBuffers, File: f.path, Line: toks[i].line, Unit: "createBindGroupLayout", Entry: s,
					Detail: fmt.Sprintf("layout gives the %s stage %d storage buffers (limit %d)", s, buf[s], MaxStorageBuffersPerStage)})
			}
			if tex[s] > MaxStorageTexturesPerStage {
				out = append(out, Finding{Rule: RuleLayoutTextures, File: f.path, Line: toks[i].line, Unit: "createBindGroupLayout", Entry: s,
					Detail: fmt.Sprintf("layout gives the %s stage %d storage textures (limit %d)", s, tex[s], MaxStorageTexturesPerStage)})
			}
		}
	}
	return out
}

func tokensText(toks []token) string {
	var b strings.Builder
	for _, t := range toks {
		switch t.kind {
		case tString:
			b.WriteString(`"` + t.val + `"`)
		default:
			b.WriteString(t.val)
		}
		b.WriteByte(' ')
	}
	return b.String()
}

// visibilityStages reads a visibility expression such as
// "GPUShaderStage.COMPUTE | GPUShaderStage.FRAGMENT" or a number (1 vertex,
// 2 fragment, 4 compute). An expression it cannot read gives no stages.
func visibilityStages(entry string) []string {
	m := reVisibility.FindStringSubmatch(entry)
	if m == nil {
		return nil
	}
	v := m[1]
	var out []string
	for _, s := range []string{"VERTEX", "FRAGMENT", "COMPUTE"} {
		if strings.Contains(v, s) {
			out = append(out, strings.ToLower(s))
		}
	}
	if len(out) == 0 {
		switch n := strings.TrimSpace(v); n {
		case "1":
			out = []string{"vertex"}
		case "2":
			out = []string{"fragment"}
		case "4":
			out = []string{"compute"}
		case "3":
			out = []string{"vertex", "fragment"}
		case "6":
			out = []string{"fragment", "compute"}
		case "7":
			out = []string{"vertex", "fragment", "compute"}
		}
	}
	return out
}
