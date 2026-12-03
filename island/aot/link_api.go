package aot

import (
	"encoding/json"
	"fmt"

	"m31labs.dev/gosx/internal/wasmgen"
)

// RuntimeMetadata is embedded in linked AOT WASM modules so a browser host
// can bind DOM paths, marshal prop/event scalar inputs, and dispatch handlers
// directly without core.wasm.
type RuntimeMetadata struct {
	Component string                  `json:"component"`
	Tags      []string                `json:"tags"`
	Handlers  []string                `json:"handlers"`
	Signals   []RuntimeSignalMetadata `json:"signals"`
	Inputs    []RuntimeInputMetadata  `json:"inputs"`
	Bindings  []Binding               `json:"bindings"`
}

type RuntimeSignalMetadata struct {
	Slot     uint32     `json:"slot"`
	Name     string     `json:"name"`
	Kind     ScalarKind `json:"kind"`
	RootSlot uint32     `json:"rootSlot"`
}

type RuntimeInputMetadata struct {
	ID       uint32     `json:"id"`
	Source   string     `json:"source"`
	Root     string     `json:"root"`
	Path     []string   `json:"path"`
	Kind     ScalarKind `json:"kind"`
	RootSlot uint32     `json:"rootSlot"`
}

// Link compiles one or more proved AOT island units into a canonical,
// validated WASM artifact with standalone or linked runtime exports.
func Link(units []Unit) (Artifact, error) {
	return LinkWithOptions(units, DefaultOptions())
}

// LinkWithOptions compiles proved AOT island units under an exact compiler
// profile contract. A single unit produces a compact standalone module within
// ProgramRawLimit/ProgramBrotliLimit; multiple units produce a linked page module.
func LinkWithOptions(units []Unit, options Options) (Artifact, error) {
	ordered, _, _, err := canonicalUnits(units, options)
	if err != nil {
		return Artifact{}, err
	}
	if len(ordered) == 1 {
		return linkStandaloneUnit(ordered[0], options)
	}
	return linkMultiUnits(ordered, options)
}

func linkStandaloneUnit(unit Unit, options Options) (Artifact, error) {
	e, err := emitDOMExpressions(unit, []uint32{0})
	if err != nil {
		return Artifact{}, err
	}
	initSignalsFn, err := standaloneInitSignalsFunction(e)
	if err != nil {
		return Artifact{}, err
	}
	initSignalsIdx := appendModuleFunction(&e.module, initSignalsFn)
	dispatchIdx := appendModuleFunction(&e.module, standaloneDispatchFunction(e))

	meta := buildStandaloneMetadata(e)
	metaJSON, err := json.Marshal(meta)
	if err != nil {
		return Artifact{}, fmt.Errorf("encode AOT metadata: %w", err)
	}
	for len(e.module.Data)%4 != 0 {
		e.module.Data = append(e.module.Data, 0)
	}
	if len(e.module.Data)+len(metaJSON) > wasmgen.MaxDataBytes {
		return Artifact{}, fmt.Errorf("AOT metadata exceeds constant segment")
	}
	metaPtr := int32(wasmgen.ConstantOffset + len(e.module.Data))
	metaLen := int32(len(metaJSON))
	e.module.Data = append(e.module.Data, metaJSON...)

	metaPtrIdx := appendModuleFunction(&e.module, i32ConstFunction(metaPtr))
	metaLenIdx := appendModuleFunction(&e.module, i32ConstFunction(metaLen))
	workingIdx := appendModuleFunction(&e.module, globalGetFunction(arenaBaseGlobal))
	committedIdx := appendModuleFunction(&e.module, globalGetFunction(committedBaseGlobal))
	statusIdx := appendModuleFunction(&e.module, globalGetFunction(errorGlobal))

	e.module.Exports = append(e.module.Exports,
		wasmgen.Export{Name: "metaPtr", Function: metaPtrIdx},
		wasmgen.Export{Name: "metaLen", Function: metaLenIdx},
		wasmgen.Export{Name: "begin", Function: e.transactions[transactionBegin]},
		wasmgen.Export{Name: "commit", Function: e.transactions[transactionCommit]},
		wasmgen.Export{Name: "abort", Function: e.transactions[transactionAbort]},
		wasmgen.Export{Name: "store", Function: e.transactions[transactionStore]},
		wasmgen.Export{Name: "initSignals", Function: initSignalsIdx},
		wasmgen.Export{Name: "bind", Function: e.dom.bind},
		wasmgen.Export{Name: "render", Function: e.dom.render},
		wasmgen.Export{Name: "dispatch", Function: dispatchIdx},
		wasmgen.Export{Name: "working", Function: workingIdx},
		wasmgen.Export{Name: "committed", Function: committedIdx},
		wasmgen.Export{Name: "status", Function: statusIdx},
	)
	if e.computed != nil {
		e.module.Exports = append(e.module.Exports, wasmgen.Export{Name: "initialize", Function: e.computed.initialize})
	}
	optimized, _, err := optimizeModule(e.module)
	if err != nil {
		return Artifact{}, fmt.Errorf("optimize AOT module: %w", err)
	}
	return materializeArtifact(optimized, []Unit{unit}, options, true)
}

func linkMultiUnits(ordered []Unit, options Options) (Artifact, error) {
	l, err := buildLinkedLayout(ordered, options)
	if err != nil {
		return Artifact{}, err
	}
	c, err := linkProgramCode(l)
	if err != nil {
		return Artifact{}, err
	}
	workingIdx := appendModuleFunction(&c.module, globalGetFunction(arenaBaseGlobal))
	committedIdx := appendModuleFunction(&c.module, globalGetFunction(committedBaseGlobal))
	statusIdx := appendModuleFunction(&c.module, globalGetFunction(errorGlobal))

	tx := c.programs[0].transactions
	c.module.Exports = append(c.module.Exports,
		wasmgen.Export{Name: "initPage", Function: c.initPage},
		wasmgen.Export{Name: "abortPage", Function: c.abortPage},
		wasmgen.Export{Name: "prepareEvent", Function: c.prepareEvent},
		wasmgen.Export{Name: "prepareShared", Function: c.prepareShared},
		wasmgen.Export{Name: "checkpoint", Function: c.checkpoint},
		wasmgen.Export{Name: "dispatch", Function: c.dispatch},
		wasmgen.Export{Name: "initialize", Function: c.initialize},
		wasmgen.Export{Name: "bind", Function: c.bind},
		wasmgen.Export{Name: "render", Function: c.render},
		wasmgen.Export{Name: "dispose", Function: c.dispose},
		wasmgen.Export{Name: "begin", Function: c.indices[0][tx[transactionBegin]]},
		wasmgen.Export{Name: "commit", Function: c.indices[0][tx[transactionCommit]]},
		wasmgen.Export{Name: "abort", Function: c.indices[0][tx[transactionAbort]]},
		wasmgen.Export{Name: "store", Function: c.indices[0][tx[transactionStore]]},
		wasmgen.Export{Name: "working", Function: workingIdx},
		wasmgen.Export{Name: "committed", Function: committedIdx},
		wasmgen.Export{Name: "status", Function: statusIdx},
	)
	optimized, _, err := optimizeModule(c.module)
	if err != nil {
		return Artifact{}, fmt.Errorf("optimize linked AOT module: %w", err)
	}
	return materializeArtifact(optimized, ordered, options, false)
}

func buildStandaloneMetadata(e *expressionEmitter) RuntimeMetadata {
	handlers := make([]string, len(e.unit.Program.Handlers))
	for i, h := range e.unit.Program.Handlers {
		handlers[i] = h.Name
	}
	signals := make([]RuntimeSignalMetadata, len(e.unit.Contract.Signals))
	for i, sig := range e.unit.Contract.Signals {
		rootSlot := uint32(0)
		if int(sig.Slot) < len(e.state.rows) {
			rootSlot = e.state.rows[sig.Slot]
		}
		signals[i] = RuntimeSignalMetadata{
			Slot:     sig.Slot,
			Name:     sig.Name,
			Kind:     sig.Kind,
			RootSlot: rootSlot,
		}
	}
	inputs := make([]RuntimeInputMetadata, len(e.unit.Contract.Inputs))
	for i, in := range e.unit.Contract.Inputs {
		rootSlot := NoBindingName
		if i < len(e.state.inputRows) {
			rootSlot = e.state.inputRows[i]
		}
		path := in.Path
		if path == nil {
			path = []string{}
		}
		inputs[i] = RuntimeInputMetadata{
			ID:       in.ID,
			Source:   in.Source,
			Root:     in.Root,
			Path:     path,
			Kind:     in.Kind,
			RootSlot: rootSlot,
		}
	}
	tags := e.dom.bindings.Tags
	if tags == nil {
		tags = []string{}
	}
	bindings := e.dom.bindings.Bindings
	if bindings == nil {
		bindings = []Binding{}
	}
	return RuntimeMetadata{
		Component: e.unit.Component,
		Tags:      tags,
		Handlers:  handlers,
		Signals:   signals,
		Inputs:    inputs,
		Bindings:  bindings,
	}
}

func appendModuleFunction(m *wasmgen.Module, fn wasmgen.Function) uint32 {
	idx := uint32(len(m.Imports) + len(m.Functions))
	m.Functions = append(m.Functions, fn)
	return idx
}

func i32ConstFunction(value int32) wasmgen.Function {
	var b instructions
	b.i32(value)
	b.op(0x0b)
	return wasmgen.Function{Signature: i32Signature(0), Body: b}
}

func globalGetFunction(global uint32) wasmgen.Function {
	var b instructions
	b.index(0x23, global)
	b.op(0x0b)
	return wasmgen.Function{Signature: i32Signature(0), Body: b}
}

func standaloneInitSignalsFunction(e *expressionEmitter) (wasmgen.Function, error) {
	var b instructions
	b.statusGuard()
	b.index(0x23, pendingGlobal)
	b.op(0x45)
	b.statusFailure(statusBusy)
	b.index(0x23, initializedGlobal)
	b.statusFailure(statusBadSequence)
	b.get(0)
	b.index(0x10, e.state.lookup)
	b.set(2)
	b.statusGuard()
	for slot, sig := range e.unit.Program.Signals {
		if int(sig.Init) >= len(e.functions) || e.functions[sig.Init] == NoBindingName {
			return wasmgen.Function{}, fmt.Errorf("signal %s initializer is not a scalar expression", sig.Name)
		}
		b.get(0)
		b.index(0x10, e.functions[sig.Init])
		b.set(1)
		b.statusGuard()
		b.i32(e.state.dataBase + int32(slot)*4)
		b.get(2)
		b.i32(int32(len(e.unit.Program.Signals)) * 4)
		b.op(0x6c)
		b.op(0x6a)
		b.memory(0x28, 2, 0)
		b.set(3)
		b.get(3)
		b.get(1)
		b.index(0x10, e.transactions[transactionStore])
		b.op(0x1a)
		b.statusGuard()
	}
	b.i32(0)
	b.op(0x0b)
	return wasmgen.Function{Signature: i32Signature(1), I32Locals: 3, Body: b}, nil
}

func standaloneDispatchFunction(e *expressionEmitter) wasmgen.Function {
	var b instructions
	b.statusGuard()
	b.index(0x23, pendingGlobal)
	b.op(0x45)
	b.statusFailure(statusBusy)
	b.get(0)
	b.index(0x10, e.state.lookup)
	b.op(0x1a)
	b.statusGuard()
	for id, fn := range e.handlers {
		b.get(1)
		b.i32(int32(id))
		b.op(0x46)
		b.op(0x04)
		b.op(0x40)
		b.get(0)
		b.checkedStatusCall(fn, 2)
		b.i32(0)
		b.op(0x0f)
		b.op(0x0b)
	}
	b.i32(statusBadInput)
	b.index(0x24, errorGlobal)
	b.i32(statusBadInput)
	b.op(0x0b)
	return wasmgen.Function{Signature: i32Signature(2), I32Locals: 1, Body: b}
}
