package aot

import (
	"bytes"
	"encoding/binary"
	"fmt"
	"strings"

	"m31labs.dev/gosx/internal/wasmgen"
)

// OptimizeStats records size-reduction work performed on an AOT WASM module.
type OptimizeStats struct {
	PrunedImports   int
	PrunedFunctions int
	FoldedFunctions int
	PrunedGlobals   int
	StrippedBytes   int
}

// optimizeModule compacts a wasmgen.Module deterministically by:
//  1. Folding identical defined functions (ICF)
//  2. Pruning unreachable internal functions and unused import stubs
//  3. Pruning unreferenced internal globals
//
// All exports, memory layout, constant data, and observable semantics are
// preserved identically and validated by wasmgen.Validate.
func optimizeModule(m wasmgen.Module) (wasmgen.Module, OptimizeStats, error) {
	var stats OptimizeStats
	cur := cloneWASMModule(m)

	// Run folding + reachability iteratively until fixpoint (merging identical
	// functions can make additional helpers identical or dead).
	for pass := 0; pass < 4; pass++ {
		folded, fCount, err := foldIdenticalFunctions(cur)
		if err != nil {
			return m, OptimizeStats{}, err
		}
		stats.FoldedFunctions += fCount
		pruned, impDrop, fnDrop, err := pruneUnreachableCode(folded)
		if err != nil {
			return m, OptimizeStats{}, err
		}
		stats.PrunedImports += impDrop
		stats.PrunedFunctions += fnDrop
		cur = pruned
		if fCount == 0 && impDrop == 0 && fnDrop == 0 {
			break
		}
	}

	prunedGlobals, gDrop, err := pruneUnusedGlobals(cur)
	if err != nil {
		return m, OptimizeStats{}, err
	}
	stats.PrunedGlobals = gDrop
	cur = prunedGlobals

	return cur, stats, nil
}

func cloneWASMModule(m wasmgen.Module) wasmgen.Module {
	out := wasmgen.Module{
		Imports:   append([]wasmgen.Import(nil), m.Imports...),
		Functions: make([]wasmgen.Function, len(m.Functions)),
		Globals:   append([]wasmgen.Global(nil), m.Globals...),
		Exports:   append([]wasmgen.Export(nil), m.Exports...),
		Data:      append([]byte(nil), m.Data...),
		Metadata:  append([]byte(nil), m.Metadata...),
	}
	for i, fn := range m.Functions {
		fnCopy := fn
		fnCopy.Signature.Params = append([]wasmgen.ValueType(nil), fn.Signature.Params...)
		fnCopy.Body = append([]byte(nil), fn.Body...)
		out.Functions[i] = fnCopy
	}
	return out
}

func functionKey(fn wasmgen.Function) string {
	var b bytes.Buffer
	b.WriteByte(byte(fn.Signature.Result))
	b.WriteByte(':')
	for _, p := range fn.Signature.Params {
		b.WriteByte(byte(p))
	}
	b.WriteByte(':')
	var tmp [12]byte
	binary.LittleEndian.PutUint32(tmp[0:4], fn.I32Locals)
	binary.LittleEndian.PutUint32(tmp[4:8], fn.I64Locals)
	binary.LittleEndian.PutUint32(tmp[8:12], uint32(len(fn.Body)))
	b.Write(tmp[:])
	b.Write(fn.Body)
	return b.String()
}

func foldIdenticalFunctions(m wasmgen.Module) (wasmgen.Module, int, error) {
	nImports := uint32(len(m.Imports))
	seen := make(map[string]uint32, len(m.Functions))
	remap := make([]uint32, len(m.Imports)+len(m.Functions))
	for i := range m.Imports {
		remap[i] = uint32(i)
	}
	var kept []wasmgen.Function
	folded := 0
	for i, fn := range m.Functions {
		origIdx := nImports + uint32(i)
		key := functionKey(fn)
		if canonical, exists := seen[key]; exists {
			remap[origIdx] = canonical
			folded++
			continue
		}
		newIdx := nImports + uint32(len(kept))
		seen[key] = newIdx
		remap[origIdx] = newIdx
		kept = append(kept, fn)
	}
	if folded == 0 {
		return m, 0, nil
	}
	out := m
	out.Functions = kept
	for i := range out.Exports {
		if out.Exports[i].Name != "memory" {
			out.Exports[i].Function = remap[out.Exports[i].Function]
		}
	}
	for i := range out.Functions {
		rewritten, _, err := scanAndRewriteBody(out.Functions[i].Body, remap, nil)
		if err != nil {
			return m, 0, err
		}
		out.Functions[i].Body = rewritten
	}
	return out, folded, nil
}

func pruneUnreachableCode(m wasmgen.Module) (wasmgen.Module, int, int, error) {
	nImports := len(m.Imports)
	total := nImports + len(m.Functions)
	reachable := make([]bool, total)
	var queue []uint32

	mark := func(idx uint32) {
		if int(idx) < total && !reachable[idx] {
			reachable[idx] = true
			queue = append(queue, idx)
		}
	}
	for _, exp := range m.Exports {
		if exp.Name != "memory" {
			mark(exp.Function)
		}
	}

	for head := 0; head < len(queue); head++ {
		idx := queue[head]
		if int(idx) < nImports {
			continue
		}
		fn := m.Functions[int(idx)-nImports]
		callees, _, err := scanBodyRefs(fn.Body)
		if err != nil {
			return m, 0, 0, err
		}
		for _, callee := range callees {
			mark(callee)
		}
	}

	var keptImports []wasmgen.Import
	var keptFuncs []wasmgen.Function
	remap := make([]uint32, total)
	prunedImp, prunedFn := 0, 0

	for i, imp := range m.Imports {
		if reachable[i] {
			remap[i] = uint32(len(keptImports))
			keptImports = append(keptImports, imp)
		} else {
			prunedImp++
		}
	}
	for i, fn := range m.Functions {
		origIdx := nImports + i
		if reachable[origIdx] {
			remap[origIdx] = uint32(len(keptImports) + len(keptFuncs))
			keptFuncs = append(keptFuncs, fn)
		} else {
			prunedFn++
		}
	}
	if prunedImp == 0 && prunedFn == 0 {
		return m, 0, 0, nil
	}

	out := m
	out.Imports = keptImports
	out.Functions = keptFuncs
	for i := range out.Exports {
		if out.Exports[i].Name != "memory" {
			out.Exports[i].Function = remap[out.Exports[i].Function]
		}
	}
	for i := range out.Functions {
		rewritten, _, err := scanAndRewriteBody(out.Functions[i].Body, remap, nil)
		if err != nil {
			return m, 0, 0, err
		}
		out.Functions[i].Body = rewritten
	}
	return out, prunedImp, prunedFn, nil
}

func pruneUnusedGlobals(m wasmgen.Module) (wasmgen.Module, int, error) {
	if len(m.Globals) == 0 {
		return m, 0, nil
	}
	used := make([]bool, len(m.Globals))
	for _, fn := range m.Functions {
		_, globals, err := scanBodyRefs(fn.Body)
		if err != nil {
			return m, 0, err
		}
		for _, g := range globals {
			if int(g) < len(used) {
				used[g] = true
			}
		}
	}
	remap := make([]uint32, len(m.Globals))
	var kept []wasmgen.Global
	dropped := 0
	for i, g := range m.Globals {
		if used[i] {
			remap[i] = uint32(len(kept))
			kept = append(kept, g)
		} else {
			dropped++
		}
	}
	if dropped == 0 {
		return m, 0, nil
	}
	out := m
	out.Globals = kept
	for i := range out.Functions {
		rewritten, _, err := scanAndRewriteBody(out.Functions[i].Body, nil, remap)
		if err != nil {
			return m, 0, err
		}
		out.Functions[i].Body = rewritten
	}
	return out, dropped, nil
}

func scanBodyRefs(body []byte) (callees, globals []uint32, err error) {
	_, refs, err := scanAndRewriteBody(body, nil, nil)
	return refs.callees, refs.globals, err
}

type bodyRefs struct {
	callees []uint32
	globals []uint32
}

// scanAndRewriteBody parses the exact wasmgen instruction stream, collects
// referenced function/global indices, and optionally rewrites call (0x10) and
// global.get/set (0x23/0x24) indices.
func scanAndRewriteBody(body []byte, fnRemap, globalRemap []uint32) ([]byte, bodyRefs, error) {
	var refs bodyRefs
	var out []byte
	rewrite := fnRemap != nil || globalRemap != nil
	if rewrite {
		out = make([]byte, 0, len(body))
	}

	pos := 0
	readU32 := func() (uint32, int, error) {
		val, n := binary.Uvarint(body[pos:])
		if n <= 0 || val > 0xffffffff {
			return 0, 0, fmt.Errorf("aot optimize: invalid u32 leb128 at %d", pos)
		}
		pos += n
		return uint32(val), n, nil
	}
	readSigned := func(bits int) (int, error) {
		start := pos
		for i := 0; i < (bits+6)/7; i++ {
			if pos >= len(body) {
				return 0, fmt.Errorf("aot optimize: truncated signed leb128")
			}
			b := body[pos]
			pos++
			if b&0x80 == 0 {
				return pos - start, nil
			}
		}
		return 0, fmt.Errorf("aot optimize: overlong signed leb128")
	}

	for pos < len(body) {
		opStart := pos
		op := body[pos]
		pos++

		switch {
		case op == 0x00 || op == 0x01 || op == 0x05 || op == 0x0b || op == 0x0f || op == 0x1a || op == 0x1b ||
			(op >= 0x45 && op <= 0x5a) || (op >= 0x67 && op <= 0x8a) || op == 0xa7 || op == 0xac || op == 0xad:
			if rewrite {
				out = append(out, op)
			}
		case op >= 0x02 && op <= 0x04:
			if pos >= len(body) {
				return nil, refs, fmt.Errorf("aot optimize: truncated block type")
			}
			bt := body[pos]
			pos++
			if rewrite {
				out = append(out, op, bt)
			}
		case op == 0x0c || op == 0x0d || (op >= 0x20 && op <= 0x22) || op == 0x3f:
			_, n, err := readU32()
			if err != nil {
				return nil, refs, err
			}
			if rewrite {
				out = append(out, body[opStart:opStart+1+n]...)
			}
		case op == 0x0e:
			count, _, err := readU32()
			if err != nil {
				return nil, refs, err
			}
			for i := uint32(0); i <= count; i++ {
				if _, _, err := readU32(); err != nil {
					return nil, refs, err
				}
			}
			if rewrite {
				out = append(out, body[opStart:pos]...)
			}
		case op == 0x10:
			idx, _, err := readU32()
			if err != nil {
				return nil, refs, err
			}
			refs.callees = append(refs.callees, idx)
			if rewrite {
				mapped := idx
				if fnRemap != nil {
					mapped = fnRemap[idx]
				}
				out = append(out, op)
				out = wasmgen.AppendU32(out, mapped)
			}
		case op == 0x23 || op == 0x24:
			idx, _, err := readU32()
			if err != nil {
				return nil, refs, err
			}
			refs.globals = append(refs.globals, idx)
			if rewrite {
				mapped := idx
				if globalRemap != nil {
					mapped = globalRemap[idx]
				}
				out = append(out, op)
				out = wasmgen.AppendU32(out, mapped)
			}
		case isMemoryOp(op):
			if _, _, err := readU32(); err != nil {
				return nil, refs, err
			}
			if _, _, err := readU32(); err != nil {
				return nil, refs, err
			}
			if rewrite {
				out = append(out, body[opStart:pos]...)
			}
		case op == 0x41:
			if _, err := readSigned(32); err != nil {
				return nil, refs, err
			}
			if rewrite {
				out = append(out, body[opStart:pos]...)
			}
		case op == 0x42:
			if _, err := readSigned(64); err != nil {
				return nil, refs, err
			}
			if rewrite {
				out = append(out, body[opStart:pos]...)
			}
		default:
			return nil, refs, fmt.Errorf("aot optimize: unsupported opcode 0x%02x", op)
		}
	}
	return out, refs, nil
}

func isMemoryOp(op byte) bool {
	return op == 0x28 || op == 0x29 || (op >= 0x2c && op <= 0x37) || (op >= 0x3a && op <= 0x3e)
}

// StripRedundantCustomSections removes debug, symbol-name, producer, and
// source-map custom sections from a raw WebAssembly binary while keeping all
// standard sections and the compiler's gosx.aot.v1 metadata section intact.
func StripRedundantCustomSections(wasm []byte) ([]byte, int, error) {
	if len(wasm) < 8 || string(wasm[:4]) != "\x00asm" {
		return nil, 0, fmt.Errorf("aot: invalid wasm header")
	}
	out := make([]byte, 0, len(wasm))
	out = append(out, wasm[:8]...)
	pos := 8
	stripped := 0

	for pos < len(wasm) {
		secStart := pos
		secID := wasm[pos]
		pos++
		secLen, n := binary.Uvarint(wasm[pos:])
		if n <= 0 || uint64(pos+n)+secLen > uint64(len(wasm)) {
			return nil, 0, fmt.Errorf("aot: truncated wasm section %d", secID)
		}
		pos += n
		payload := wasm[pos : pos+int(secLen)]
		pos += int(secLen)

		if secID == 0 {
			nameLen, nn := binary.Uvarint(payload)
			if nn > 0 && uint64(nn)+nameLen <= uint64(len(payload)) {
				name := string(payload[nn : nn+int(nameLen)])
				if isRedundantCustomSection(name) {
					stripped += pos - secStart
					continue
				}
			}
		}
		out = append(out, wasm[secStart:pos]...)
	}
	return out, stripped, nil
}

func isRedundantCustomSection(name string) bool {
	if name == wasmgen.CustomName {
		return false
	}
	switch name {
	case "name", "sourceMappingURL", "external_debug_info", "producers", "linking", "build_id", "target_features":
		return true
	default:
		return strings.HasPrefix(name, ".debug_") || strings.HasPrefix(name, "reloc.")
	}
}
