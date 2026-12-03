package aot

import (
	"bytes"
	"encoding/binary"
	"testing"

	"m31labs.dev/gosx/internal/wasmgen"
	"m31labs.dev/gosx/island/program"
)

func TestOptimizeModulePrunesUnusedImportsDeadFunctionsAndStaysWellUnderBudget(t *testing.T) {
	// Standalone counter unit with an unreachable dead literal expression and no
	// event inputs (so the gosx_aot_v1.input import stub is unused).
	u := counterPropUnit(t)
	unusedLit := addExpression(&u, program.OpLitInt, program.TypeInt, Int, "999999")
	unusedAdd := addExpression(&u, program.OpAdd, program.TypeInt, Int, "", unusedLit, unusedLit)
	_ = unusedAdd
	u = refreshBindingUnit(t, u)

	e, err := emitDOMExpressions(u, []uint32{0})
	if err != nil {
		t.Fatal(err)
	}
	e.module.Exports = append(e.module.Exports,
		wasmgen.Export{Name: "begin", Function: e.transactions[transactionBegin]},
		wasmgen.Export{Name: "commit", Function: e.transactions[transactionCommit]},
		wasmgen.Export{Name: "abort", Function: e.transactions[transactionAbort]},
		wasmgen.Export{Name: "store", Function: e.transactions[transactionStore]},
		wasmgen.Export{Name: "bind", Function: e.dom.bind},
		wasmgen.Export{Name: "render", Function: e.dom.render},
	)
	unoptRaw, err := wasmgen.Encode(e.module)
	if err != nil {
		t.Fatal(err)
	}
	optMod, stats, err := optimizeModule(e.module)
	if err != nil {
		t.Fatalf("optimizeModule: %v", err)
	}
	optRaw, err := wasmgen.Encode(optMod)
	if err != nil {
		t.Fatalf("wasmgen.Encode optimized: %v", err)
	}
	if err := wasmgen.Validate(optRaw); err != nil {
		t.Fatalf("wasmgen.Validate optimized: %v", err)
	}
	if stats.PrunedImports == 0 {
		t.Fatalf("expected unused input import stub to be pruned, stats=%+v", stats)
	}
	if stats.PrunedFunctions < 2 {
		t.Fatalf("expected at least 2 unreachable functions pruned, stats=%+v", stats)
	}
	if len(optRaw) >= len(unoptRaw) {
		t.Fatalf("expected optimized raw WASM (%d B) < unoptimized (%d B)", len(optRaw), len(unoptRaw))
	}

	// Regression check: standalone linked artifact stays well below 5 KiB Brotli
	// and ProgramBrotliLimit (4 KiB).
	art, err := Link([]Unit{u})
	if err != nil {
		t.Fatalf("Link optimized unit: %v", err)
	}
	if art.Receipt.BrotliBytes == 0 || art.Receipt.BrotliBytes >= 3072 || art.Receipt.BrotliBytes > ProgramBrotliLimit {
		t.Fatalf("regression: standalone Brotli %d B exceeds tight sub-3 KiB / %d B budget (raw=%d B)",
			art.Receipt.BrotliBytes, ProgramBrotliLimit, art.Receipt.RawBytes)
	}
	t.Logf("optimized standalone AOT: raw=%d B, brotli=%d B (pruned imports=%d, funcs=%d, folded=%d, globals=%d)",
		art.Receipt.RawBytes, art.Receipt.BrotliBytes, stats.PrunedImports, stats.PrunedFunctions, stats.FoldedFunctions, stats.PrunedGlobals)
}

func TestStripRedundantCustomSectionsPreservesMetadataAndStripsDebugNameSections(t *testing.T) {
	u := counterPropUnit(t)
	art, err := Link([]Unit{u})
	if err != nil {
		t.Fatal(err)
	}

	appendCustomSection := func(dst []byte, name string, data []byte) []byte {
		var payload []byte
		payload = binary.AppendUvarint(payload, uint64(len(name)))
		payload = append(payload, name...)
		payload = append(payload, data...)
		dst = append(dst, 0)
		dst = binary.AppendUvarint(dst, uint64(len(payload)))
		return append(dst, payload...)
	}

	bloated := append([]byte(nil), art.Bytes...)
	bloated = appendCustomSection(bloated, "name", bytes.Repeat([]byte{'n'}, 256))
	bloated = appendCustomSection(bloated, ".debug_info", bytes.Repeat([]byte{'d'}, 256))
	bloated = appendCustomSection(bloated, "producers", []byte("gosx-test"))

	stripped, count, err := StripRedundantCustomSections(bloated)
	if err != nil {
		t.Fatalf("StripRedundantCustomSections: %v", err)
	}
	if count == 0 || !bytes.Equal(stripped, art.Bytes) {
		t.Fatalf("stripped module did not restore canonical clean bytes: strippedBytes=%d len=%d want=%d", count, len(stripped), len(art.Bytes))
	}
}
