package main

import (
	"bytes"
	"errors"
	"fmt"
	"sort"
	"strings"
)

var wasmMagic = [4]byte{0x00, 0x61, 0x73, 0x6d}
var wasmVersion1 = [4]byte{0x01, 0x00, 0x00, 0x00}

// WasmSection describes one encoded section in a WebAssembly module.
type WasmSection struct {
	ID              uint8
	Name            string
	PayloadBytes    uint32
	EncodedBytes    uint64
	CustomName      string
	NameSubsections []WasmNameSubsection
}

// WasmNameSubsection describes one subsection of the custom "name" section.
type WasmNameSubsection struct {
	ID           uint8
	Name         string
	PayloadBytes uint32
	EncodedBytes uint64
}

// WasmSizeReport contains byte-level section sizes for a WebAssembly module.
type WasmSizeReport struct {
	TotalBytes int
	Sections   []WasmSection
}

// ParseWasmSizeReport parses a version 1 WebAssembly module without relying on
// external tooling. Section sizes include their id and encoded length prefix;
// PayloadBytes counts only the section body.
func ParseWasmSizeReport(data []byte) (WasmSizeReport, error) {
	var report WasmSizeReport
	if len(data) < 8 || !bytes.Equal(data[:4], wasmMagic[:]) {
		return report, errors.New("invalid WebAssembly magic or truncated header")
	}
	if !bytes.Equal(data[4:8], wasmVersion1[:]) {
		return report, fmt.Errorf("unsupported WebAssembly version %x", data[4:8])
	}
	report.TotalBytes = len(data)
	pos := 8
	for pos < len(data) {
		sectionStart := pos
		id := data[pos]
		pos++
		if id > 13 {
			return WasmSizeReport{}, fmt.Errorf("invalid WebAssembly section id %d at byte %d", id, sectionStart)
		}
		length, err := readWasmULEB(data, &pos, 32)
		if err != nil {
			return WasmSizeReport{}, fmt.Errorf("section %d length: %w", id, err)
		}
		if uint64(length) > uint64(len(data)-pos) {
			return WasmSizeReport{}, fmt.Errorf("section %d payload length %d exceeds remaining %d bytes", id, length, len(data)-pos)
		}
		end := pos + int(length)
		section := WasmSection{
			ID:           id,
			Name:         wasmSectionName(id),
			PayloadBytes: length,
			EncodedBytes: uint64(end - sectionStart),
		}
		if id == 0 {
			section.CustomName, section.NameSubsections, err = parseWasmCustomSection(data[pos:end])
			if err != nil {
				return WasmSizeReport{}, fmt.Errorf("custom section at byte %d: %w", sectionStart, err)
			}
		}
		report.Sections = append(report.Sections, section)
		pos = end
	}
	return report, nil
}

func readWasmULEB(data []byte, pos *int, bits uint) (uint32, error) {
	if bits != 32 {
		return 0, fmt.Errorf("unsupported LEB128 width %d", bits)
	}
	var value uint32
	for i := 0; i < 5; i++ {
		if *pos >= len(data) {
			return 0, errors.New("truncated unsigned LEB128 value")
		}
		b := data[*pos]
		(*pos)++
		if i == 4 && b&0xf0 != 0 {
			return 0, errors.New("unsigned LEB128 value overflows uint32")
		}
		value |= uint32(b&0x7f) << (7 * i)
		if b&0x80 == 0 {
			return value, nil
		}
	}
	return 0, errors.New("unsigned LEB128 value is longer than five bytes")
}

func parseWasmCustomSection(payload []byte) (string, []WasmNameSubsection, error) {
	pos := 0
	name, err := readWasmName(payload, &pos)
	if err != nil {
		return "", nil, err
	}
	if name != "name" {
		return name, nil, nil
	}
	var sections []WasmNameSubsection
	for pos < len(payload) {
		start := pos
		id := payload[pos]
		pos++
		length, err := readWasmULEB(payload, &pos, 32)
		if err != nil {
			return "", nil, fmt.Errorf("name subsection %d length: %w", id, err)
		}
		if uint64(length) > uint64(len(payload)-pos) {
			return "", nil, fmt.Errorf("name subsection %d length %d exceeds remaining %d bytes", id, length, len(payload)-pos)
		}
		pos += int(length)
		sections = append(sections, WasmNameSubsection{
			ID:           id,
			Name:         wasmNameSubsectionName(id),
			PayloadBytes: length,
			EncodedBytes: uint64(pos - start),
		})
	}
	return name, sections, nil
}

func readWasmName(data []byte, pos *int) (string, error) {
	length, err := readWasmULEB(data, pos, 32)
	if err != nil {
		return "", fmt.Errorf("name length: %w", err)
	}
	if uint64(length) > uint64(len(data)-*pos) {
		return "", fmt.Errorf("name length %d exceeds remaining %d bytes", length, len(data)-*pos)
	}
	end := *pos + int(length)
	name := string(data[*pos:end])
	*pos = end
	return name, nil
}

func wasmSectionName(id uint8) string {
	names := [...]string{"custom", "type", "import", "function", "table", "memory", "global", "export", "start", "element", "code", "data", "data_count", "tag"}
	if int(id) < len(names) {
		return names[id]
	}
	return fmt.Sprintf("section_%d", id)
}

func wasmNameSubsectionName(id uint8) string {
	names := [...]string{"module", "function", "local", "label", "type", "table", "memory", "global", "element", "data", "field", "tag"}
	if int(id) < len(names) {
		return names[id]
	}
	return fmt.Sprintf("name_subsection_%d", id)
}

// GoImportPackage is the import information for one package from go list -json.
type GoImportPackage struct {
	ImportPath string   `json:"ImportPath"`
	Imports    []string `json:"Imports"`
}

// WasmPackageAttribution ranks a package by how many packages in the closure
// depend on it, directly or transitively.
type WasmPackageAttribution struct {
	ImportPath          string
	DirectImporters     int
	TransitiveImporters int
}

// WasmImportClosureReport summarizes a runtime's Go dependency graph.
type WasmImportClosureReport struct {
	Runtime        string
	PackageCount   int
	RankedPackages []WasmPackageAttribution
	BlockedImports []string
}

// BuildWasmImportClosureReport ranks packages by transitive reach and applies
// the same blocked-import rules as scripts/check-wasm-size.sh. Runtime must be
// "core", "islands", or "engine".
func BuildWasmImportClosureReport(runtime string, packages []GoImportPackage) (WasmImportClosureReport, error) {
	runtime = strings.ToLower(strings.TrimSpace(runtime))
	if runtime != "core" && runtime != "islands" && runtime != "engine" {
		return WasmImportClosureReport{}, fmt.Errorf("unknown wasm runtime %q", runtime)
	}
	byPath := make(map[string]GoImportPackage, len(packages))
	for _, pkg := range packages {
		if pkg.ImportPath == "" {
			return WasmImportClosureReport{}, errors.New("Go import closure contains an empty import path")
		}
		byPath[pkg.ImportPath] = pkg
	}

	report := WasmImportClosureReport{Runtime: runtime, PackageCount: len(byPath)}
	directImporters := make(map[string]map[string]struct{}, len(byPath))
	reverse := make(map[string][]string, len(byPath))
	for importer, pkg := range byPath {
		seen := make(map[string]struct{}, len(pkg.Imports))
		for _, imported := range pkg.Imports {
			if _, exists := byPath[imported]; !exists {
				continue
			}
			if _, duplicate := seen[imported]; duplicate {
				continue
			}
			seen[imported] = struct{}{}
			reverse[imported] = append(reverse[imported], importer)
			if directImporters[imported] == nil {
				directImporters[imported] = make(map[string]struct{})
			}
			directImporters[imported][importer] = struct{}{}
		}
	}

	for path := range byPath {
		dependents := make(map[string]struct{})
		queue := append([]string(nil), reverse[path]...)
		for len(queue) > 0 {
			dependent := queue[0]
			queue = queue[1:]
			if dependent == path {
				continue
			}
			if _, seen := dependents[dependent]; seen {
				continue
			}
			dependents[dependent] = struct{}{}
			queue = append(queue, reverse[dependent]...)
		}
		report.RankedPackages = append(report.RankedPackages, WasmPackageAttribution{
			ImportPath:          path,
			DirectImporters:     len(directImporters[path]),
			TransitiveImporters: len(dependents),
		})
		if wasmImportBlocked(runtime, path) {
			report.BlockedImports = append(report.BlockedImports, path)
		}
	}
	sort.Slice(report.RankedPackages, func(i, j int) bool {
		a, b := report.RankedPackages[i], report.RankedPackages[j]
		if a.TransitiveImporters != b.TransitiveImporters {
			return a.TransitiveImporters > b.TransitiveImporters
		}
		if a.DirectImporters != b.DirectImporters {
			return a.DirectImporters > b.DirectImporters
		}
		return a.ImportPath < b.ImportPath
	})
	sort.Strings(report.BlockedImports)
	return report, nil
}

// CheckBlockedImports returns an error if this report contains a package
// forbidden by the matching production runtime closure guard.
func (report WasmImportClosureReport) CheckBlockedImports() error {
	if len(report.BlockedImports) == 0 {
		return nil
	}
	return fmt.Errorf("blocked imports in %s wasm runtime: %s", report.Runtime, strings.Join(report.BlockedImports, ", "))
}

func wasmImportBlocked(runtime, importPath string) bool {
	if runtime == "engine" {
		for _, root := range []string{"image", "m31labs.dev/gosx/render/bundle", "m31labs.dev/gosx/render/gpu/jsgpu"} {
			if importPath == root || strings.HasPrefix(importPath, root+"/") {
				return true
			}
		}
		return false
	}
	for _, root := range []string{"image", "regexp", "crypto"} {
		if importPath == root || strings.HasPrefix(importPath, root+"/") {
			return true
		}
	}
	const gosxPrefix = "m31labs.dev/gosx/"
	if strings.HasPrefix(importPath, gosxPrefix) {
		rest := strings.TrimPrefix(importPath, gosxPrefix)
		for _, root := range []string{"crdt", "ir", "motion", "det", "render", "scene", "physics"} {
			if rest == root || strings.HasPrefix(rest, root+"/") {
				return true
			}
		}
	}
	return importPath == "m31labs.dev/turboquant" || strings.HasPrefix(importPath, "m31labs.dev/turboquant/")
}
