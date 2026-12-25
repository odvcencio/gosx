package main

import (
	"slices"
	"strings"
	"testing"
)

func appendTestULEB(dst []byte, value uint32) []byte {
	for value >= 0x80 {
		dst = append(dst, byte(value)|0x80)
		value >>= 7
	}
	return append(dst, byte(value))
}

func appendTestWasmSection(dst []byte, id byte, payload []byte) []byte {
	dst = append(dst, id)
	dst = appendTestULEB(dst, uint32(len(payload)))
	return append(dst, payload...)
}

func TestWasmSizeReportParsesSectionsAndNameSubsections(t *testing.T) {
	data := []byte{0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00}
	data = appendTestWasmSection(data, 1, []byte{0xaa, 0xbb})
	name := []byte{4, 'n', 'a', 'm', 'e', 0, 2, 1, 'm', 1, 2, 1, 'f'}
	data = appendTestWasmSection(data, 0, name)

	report, err := ParseWasmSizeReport(data)
	if err != nil {
		t.Fatal(err)
	}
	if report.TotalBytes != len(data) || len(report.Sections) != 2 {
		t.Fatalf("report = %+v", report)
	}
	if section := report.Sections[0]; section.ID != 1 || section.Name != "type" || section.PayloadBytes != 2 || section.EncodedBytes != 4 {
		t.Fatalf("type section = %+v", section)
	}
	custom := report.Sections[1]
	if custom.ID != 0 || custom.Name != "custom" || custom.CustomName != "name" || custom.PayloadBytes != uint32(len(name)) {
		t.Fatalf("name section = %+v", custom)
	}
	if len(custom.NameSubsections) != 2 {
		t.Fatalf("name subsections = %+v", custom.NameSubsections)
	}
	if got := custom.NameSubsections[0]; got.ID != 0 || got.Name != "module" || got.PayloadBytes != 2 || got.EncodedBytes != 4 {
		t.Fatalf("module subsection = %+v", got)
	}
	if got := custom.NameSubsections[1]; got.ID != 1 || got.Name != "function" || got.PayloadBytes != 2 {
		t.Fatalf("function subsection = %+v", got)
	}
}

func TestWasmSizeReportRejectsMalformedBinary(t *testing.T) {
	validHeader := []byte{0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00}
	cases := map[string][]byte{
		"magic":             []byte("not wasm"),
		"version":           {0x00, 0x61, 0x73, 0x6d, 0x02, 0x00, 0x00, 0x00},
		"truncated leb":     append(append([]byte(nil), validHeader...), 1, 0x80),
		"oversized section": append(append([]byte(nil), validHeader...), 1, 3, 0xaa),
		"invalid id":        append(append([]byte(nil), validHeader...), 14, 0),
	}
	for name, data := range cases {
		t.Run(name, func(t *testing.T) {
			if _, err := ParseWasmSizeReport(data); err == nil {
				t.Fatal("expected malformed module to be rejected")
			}
		})
	}
}

func TestWasmSizeReportRejectsMalformedNameSection(t *testing.T) {
	data := []byte{0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00}
	data = appendTestWasmSection(data, 0, []byte{4, 'n', 'a', 'm', 'e', 0, 4, 0})
	if _, err := ParseWasmSizeReport(data); err == nil || !strings.Contains(err.Error(), "name subsection") {
		t.Fatalf("ParseWasmSizeReport error = %v, want malformed name subsection", err)
	}
}

func TestWasmImportClosureReportRanksAndChecksRuntimeBlocks(t *testing.T) {
	packages := []GoImportPackage{
		{ImportPath: "m31labs.dev/gosx/app", Imports: []string{"m31labs.dev/gosx/feature", "image/png"}},
		{ImportPath: "m31labs.dev/gosx/feature", Imports: []string{"m31labs.dev/turboquant/simd"}},
		{ImportPath: "m31labs.dev/turboquant/simd"},
		{ImportPath: "image/png"},
	}
	report, err := BuildWasmImportClosureReport("core", packages)
	if err != nil {
		t.Fatal(err)
	}
	if report.PackageCount != 4 || len(report.RankedPackages) != 4 {
		t.Fatalf("report = %+v", report)
	}
	if got := report.RankedPackages[0]; got.ImportPath != "m31labs.dev/turboquant/simd" || got.TransitiveImporters != 2 {
		t.Fatalf("top attribution = %+v", got)
	}
	if len(report.BlockedImports) != 2 || report.BlockedImports[0] != "image/png" || report.BlockedImports[1] != "m31labs.dev/turboquant/simd" {
		t.Fatalf("blocked imports = %v", report.BlockedImports)
	}
	if err := report.CheckBlockedImports(); err == nil || !strings.Contains(err.Error(), "image/png") {
		t.Fatalf("CheckBlockedImports() = %v", err)
	}

	engine, err := BuildWasmImportClosureReport("engine", []GoImportPackage{{ImportPath: "m31labs.dev/gosx/render/gpu/jsgpu/webgl"}})
	if err != nil {
		t.Fatal(err)
	}
	if len(engine.BlockedImports) != 1 || engine.CheckBlockedImports() == nil {
		t.Fatalf("engine report = %+v", engine)
	}
	engine, err = BuildWasmImportClosureReport("engine", []GoImportPackage{{ImportPath: "image/png"}, {ImportPath: "m31labs.dev/gosx/render/bundle"}, {ImportPath: "m31labs.dev/gosx/render/boardgpu"}})
	if err != nil {
		t.Fatal(err)
	}
	if want := []string{"image/png", "m31labs.dev/gosx/render/bundle"}; !slices.Equal(engine.BlockedImports, want) {
		t.Fatalf("engine blocked imports = %v, want %v", engine.BlockedImports, want)
	}
	islands, err := BuildWasmImportClosureReport("islands", []GoImportPackage{{ImportPath: "m31labs.dev/gosx/ir"}})
	if err != nil {
		t.Fatal(err)
	}
	if len(islands.BlockedImports) != 1 {
		t.Fatalf("islands blocked imports = %v", islands.BlockedImports)
	}
}

func TestWasmImportClosureReportRejectsUnknownRuntime(t *testing.T) {
	if _, err := BuildWasmImportClosureReport("full", nil); err == nil {
		t.Fatal("unknown runtime accepted")
	}
}
