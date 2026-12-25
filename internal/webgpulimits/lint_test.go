package webgpulimits

import (
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
)

func repoRoot(t *testing.T) string {
	t.Helper()
	dir, err := filepath.Abs("../..")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(dir, "client", "runtime", "scene3d")); err != nil {
		t.Fatalf("not the repository root: %v", err)
	}
	return dir
}

// TestRuntimeStaysWithinWebGPUCoreLimits is the build-time lint. It scans the
// runtime sources and fails on any finding that is not on the allowlist.
func TestRuntimeStaysWithinWebGPUCoreLimits(t *testing.T) {
	rep, err := Scan(repoRoot(t))
	if err != nil {
		t.Fatal(err)
	}
	t.Logf("scanned %d files, %d WGSL entry points; most storage buffers at one entry point: %d (limit %d); most storage textures: %d (limit %d)",
		rep.Files, rep.Entries, rep.MaxStorageBuffers, MaxStorageBuffersPerStage, rep.MaxStorageTextures, MaxStorageTexturesPerStage)
	if rep.Entries < 100 {
		t.Fatalf("the scan found only %d WGSL entry points; the scanner has lost the shaders", rep.Entries)
	}

	if len(Allowlist) > allowlistCeiling {
		t.Errorf("the allowlist has %d entries and may hold %d: it can only shrink", len(Allowlist), allowlistCeiling)
	}
	date := regexp.MustCompile(`^\d{4}-\d{2}-\d{2}$`)
	allowed := map[string]bool{}
	for _, a := range Allowlist {
		if !date.MatchString(a.Added) || strings.TrimSpace(a.Reason) == "" {
			t.Errorf("allowlist entry %q needs an Added date (YYYY-MM-DD) and a Reason", a.Key)
		}
		allowed[a.Key] = true
	}

	found := map[string]bool{}
	for _, f := range rep.Findings {
		found[f.Key()] = true
		if !allowed[f.Key()] {
			t.Errorf("new WebGPU core-limit violation: %s\n\tkey: %s", f, f.Key())
		}
	}
	for _, a := range Allowlist {
		if !found[a.Key] {
			t.Errorf("stale allowlist entry, the violation is gone: delete it and lower allowlistCeiling\n\t%s", a.Key)
		}
	}
	for _, f := range rep.Findings {
		if allowed[f.Key()] {
			t.Logf("allowed: %s", f)
		}
	}
}

func wgslArray(lines ...string) string {
	var b strings.Builder
	b.WriteString("const WGSL = [\n")
	for _, l := range lines {
		fmt.Fprintf(&b, "  %q,\n", l)
	}
	b.WriteString("].join(\"\\n\");\n")
	return b.String()
}

func storageDecls(n int) []string {
	var out []string
	for i := 0; i < n; i++ {
		out = append(out, fmt.Sprintf("@group(0) @binding(%d) var<storage, read_write> buf%d: array<u32>;", i, i))
	}
	return out
}

func rules(rep Report) []string {
	var out []string
	for _, f := range rep.Findings {
		out = append(out, f.Rule)
	}
	return out
}

func TestStorageBufferLimit(t *testing.T) {
	entry := "@compute @workgroup_size(1) fn main() { buf0[0] = 1u; }"
	ok := ScanSource("a.ts", wgslArray(append(storageDecls(8), entry)...))
	if len(ok.Findings) != 0 || ok.MaxStorageBuffers != 8 {
		t.Fatalf("8 storage buffers should pass: %+v", ok)
	}
	bad := ScanSource("a.ts", wgslArray(append(storageDecls(9), entry)...))
	if got := rules(bad); len(got) != 1 || got[0] != RuleStorageBuffers {
		t.Fatalf("9 storage buffers should fail once: %+v", bad.Findings)
	}
}

func TestStorageBuffersAcrossHelperAndTemplate(t *testing.T) {
	src := "function prefix(): string {\n  return [" + quoteAll(storageDecls(5)) + "].join(\"\\n\");\n}\n" +
		"const EXT = [prefix(), `@group(1) @binding(${1 + 0}) var<storage, read> a: array<u32>;`, " +
		quoteAll(storageDecls(0)) + "\"@group(1) @binding(1) var<storage, read> b: array<u32>;\", \"@group(1) @binding(2) var<storage, read> c: array<u32>;\", \"@group(1) @binding(3) var<storage, read> d: array<u32>;\"," +
		"\"@compute @workgroup_size(1) fn main() {}\"].join(\"\\n\");\n"
	rep := ScanSource("a.ts", src)
	if len(rep.Findings) != 1 || rep.Findings[0].Rule != RuleStorageBuffers || !strings.Contains(rep.Findings[0].Detail, "sees 9 ") {
		t.Fatalf("expected one 9-buffer finding through a helper call and a template, got %+v", rep.Findings)
	}
}

// The sources of a chunk share one scope, so a shader and the constants it is
// built from can sit in different files.
func TestStorageBuffersInAConstantOfAnotherFile(t *testing.T) {
	shared := newFile("common.ts", "const WGSL_SHARED = [\"@group(1) @binding(0) var<storage, read> shared: array<u32>;\"].join(\"\\n\");\n")
	shader := func(own int) *file {
		return newFile("shader.ts", "const WGSL_MAIN = [WGSL_SHARED, "+quoteAll(storageDecls(own))+", \"@compute @workgroup_size(1) fn main() {}\"].join(\"\\n\");\n")
	}
	if rep := ScanFiles([]*file{shared, shader(7)}); len(rep.Findings) != 0 || rep.MaxStorageBuffers != 8 {
		t.Fatalf("7 storage buffers and a shared one should pass: %+v", rep)
	}
	rep := ScanFiles([]*file{shared, shader(8)})
	if len(rep.Findings) != 1 || rep.Findings[0].File != "shader.ts" || !strings.Contains(rep.Findings[0].Detail, "sees 9 ") {
		t.Fatalf("8 storage buffers and a shared one should fail in shader.ts: %+v", rep.Findings)
	}
	// A name such as code means something else in every file.
	local := newFile("local.ts", "const code = \"@group(1) @binding(0) var<storage, read> other: array<u32>;\";\n")
	user := newFile("user.ts", "function build(code) { return [code, "+quoteAll(storageDecls(8))+", \"@compute @workgroup_size(1) fn main() {}\"].join(\"\\n\"); }\n")
	if rep := ScanFiles([]*file{local, user}); len(rep.Findings) != 0 {
		t.Fatalf("a local variable of another file should not count: %+v", rep.Findings)
	}
}

func quoteAll(lines []string) string {
	var out []string
	for _, l := range lines {
		out = append(out, fmt.Sprintf("%q", l))
	}
	return strings.Join(out, ", ")
}

func TestStorageTextureLimit(t *testing.T) {
	var lines []string
	for i := 0; i < 5; i++ {
		lines = append(lines, fmt.Sprintf("@group(0) @binding(%d) var t%d: texture_storage_2d<rgba8unorm, write>;", i, i))
	}
	lines = append(lines, "@compute @workgroup_size(1) fn main() {}")
	rep := ScanSource("a.ts", wgslArray(lines...))
	if got := rules(rep); len(got) != 1 || got[0] != RuleStorageTextures {
		t.Fatalf("5 storage textures should fail: %+v", rep.Findings)
	}
}

func TestMixedStagesCountByUse(t *testing.T) {
	// 9 storage buffers in a module with a vertex and a fragment entry: each
	// stage sees only what it reaches.
	lines := storageDecls(9)
	lines = append(lines,
		"@vertex fn vs() -> @builtin(position) vec4f { return vec4f(f32(buf0[0] + buf1[0]), 0, 0, 1); }",
		"@fragment fn fs() -> @location(0) vec4f { return vec4f(f32(buf2[0]), 0, 0, 1); }")
	rep := ScanSource("a.ts", wgslArray(lines...))
	if len(rep.Findings) != 0 {
		t.Fatalf("stages that reach 2 and 1 buffers should pass: %+v", rep.Findings)
	}
}

func TestBindGroupLayoutLimit(t *testing.T) {
	var entries []string
	for i := 0; i < 9; i++ {
		entries = append(entries, fmt.Sprintf("{ binding: %d, visibility: GPUShaderStage.COMPUTE, buffer: { type: \"storage\" } }", i))
	}
	src := "device.createBindGroupLayout({ entries: [" + strings.Join(entries, ", ") + "] });"
	rep := ScanSource("a.ts", src)
	if got := rules(rep); len(got) != 1 || got[0] != RuleLayoutBuffers {
		t.Fatalf("9 storage entries visible to compute should fail: %+v", rep.Findings)
	}
	src = "device.createBindGroupLayout({ entries: [" + strings.Join(entries[:8], ", ") + ", { binding: 8, visibility: GPUShaderStage.FRAGMENT, buffer: { type: \"storage\" } }] });"
	if rep := ScanSource("a.ts", src); len(rep.Findings) != 0 {
		t.Fatalf("8 per stage should pass: %+v", rep.Findings)
	}
}

func TestIndirectFirstInstanceNeedsAGate(t *testing.T) {
	writer := "const SHADER = [\"@group(0) @binding(0) var<storage, read_write> drawArgs: array<atomic<u32>>;\"," +
		"\"fn f(base: u32, id: u32) { atomicStore(&drawArgs[base + 4u], id << 2u); }\"].join(\"\\n\");\n"
	zero := "const SHADER = [\"fn f(base: u32) { atomicStore(&drawArgs[base + 4u], 0u); }\"].join(\"\\n\");\n"
	if rep := ScanSource("a.ts", zero); len(rep.Findings) != 0 {
		t.Fatalf("a zero first instance needs no feature: %+v", rep.Findings)
	}
	if rep := ScanSource("a.ts", writer); len(rep.Findings) != 1 || rep.Findings[0].Rule != RuleIndirectFirstInst {
		t.Fatalf("a nonzero first instance with no gate should fail: %+v", rep.Findings)
	}
	gated := writer + "const ok = features.has(\"indirect-first-instance\");\nif (!indirectFirstInstance) return { supported: false };\n"
	if rep := ScanSource("a.ts", gated); len(rep.Findings) != 0 {
		t.Fatalf("a gated writer should pass: %+v", rep.Findings)
	}
	user := "if (!indirectFirstInstance) return;\npass.drawIndexedIndirect(bufs.drawArgs, 0);\n"
	if rep := ScanFiles([]*file{newFile("w.ts", writer), newFile("c.ts", user)}); len(rep.Findings) != 0 {
		t.Fatalf("a writer whose every user has the gate should pass: %+v", rep.Findings)
	}
	consumer := "pass.drawIndexedIndirect(bufs.drawArgs, 0);\n"
	if rep := ScanFiles([]*file{newFile("w.ts", writer+"if (!indirectFirstInstance) return;"), newFile("c.ts", consumer)}); len(rep.Findings) != 1 || rep.Findings[0].File != "c.ts" {
		t.Fatalf("a file that draws from those arguments needs a gate too: %+v", rep.Findings)
	}
}

func TestOptionalFeatureChecks(t *testing.T) {
	if rep := ScanSource("a.ts", "const h = \"enable f16;\\n\";"); len(rep.Findings) != 1 || rep.Findings[0].Rule != RuleEnableDirective {
		t.Fatalf("enable f16 with no check should fail: %+v", rep.Findings)
	}
	if rep := ScanSource("a.ts", "const h = device.features.has(\"shader-f16\") ? \"enable f16;\\n\" : \"\";"); len(rep.Findings) != 0 {
		t.Fatalf("a checked enable should pass: %+v", rep.Findings)
	}
	src := "const fs = \"@fragment fn f(@builtin(primitive_index) id: u32) {}\";"
	if rep := ScanSource("a.ts", src); len(rep.Findings) != 1 || rep.Findings[0].Rule != RulePrimitiveIndex {
		t.Fatalf("primitive_index with no check should fail: %+v", rep.Findings)
	}
	if rep := ScanSource("a.ts", src+"\nconst u = hasFeature(\"primitive-index\");"); len(rep.Findings) != 0 {
		t.Fatalf("a checked primitive_index should pass: %+v", rep.Findings)
	}
	q := "const qs = device.createQuerySet({ type: \"timestamp\", count: 2 });"
	if rep := ScanSource("a.ts", q); len(rep.Findings) != 1 || rep.Findings[0].Rule != RuleTimestampQuery {
		t.Fatalf("an unchecked timestamp query set should fail: %+v", rep.Findings)
	}
}

func TestFeatureCheckInTheFilesThatUseTheShader(t *testing.T) {
	const check = "const ok = device.features?.has?.(\"subgroups\");\n"
	shared := newFile("shader.ts", "export const FAST = `enable subgroups;\\n`;\n")
	option := newFile("option.ts", "function build(dims, features = {}) {\n  const fast = features.subgroups === true;\n  return [...(fast ? [\"enable subgroups;\"] : [])];\n}\n")
	always := newFile("always.ts", "function build(dims) {\n  return [\"enable subgroups;\"];\n}\n")
	for _, tc := range []struct {
		name  string
		files []*file
		want  int
	}{
		{"nobody uses it", []*file{shared}, 1},
		{"the user checks", []*file{shared, newFile("a.ts", check+"use(ok ? FAST : SLOW);")}, 0},
		{"one user does not check", []*file{shared, newFile("a.ts", check+"use(FAST);"), newFile("b.ts", "use(FAST);")}, 1},
		{"an import alone is not a use", []*file{shared, newFile("a.ts", check+"import { FAST } from \"./shader.ts\";")}, 1},
		{"a call without options needs no check", []*file{option, newFile("a.ts", check+"build([1, 2], { subgroups: ok });"), newFile("b.ts", "build([1, 2]);")}, 0},
		{"a call with options needs the check", []*file{option, newFile("a.ts", "build([1, 2], { subgroups: true });")}, 1},
		{"a directive with no option needs every caller to check", []*file{always, newFile("a.ts", check+"build([1]);"), newFile("b.ts", "build([1]);")}, 1},
	} {
		if rep := ScanFiles(tc.files); len(rep.Findings) != tc.want {
			t.Errorf("%s: want %d findings, got %+v", tc.name, tc.want, rep.Findings)
		}
	}
}

func TestCommentsAreIgnored(t *testing.T) {
	src := "// enable f16; primitive_index\n/* enable subgroups; */\nconst x = 1;\n"
	if rep := ScanSource("a.ts", src); len(rep.Findings) != 0 {
		t.Fatalf("comments must not count: %+v", rep.Findings)
	}
}
