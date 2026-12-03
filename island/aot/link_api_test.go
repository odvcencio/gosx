package aot

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"os/exec"
	"reflect"
	"testing"
	"time"

	"m31labs.dev/gosx/client/vm"
	"m31labs.dev/gosx/internal/wasmgen"
	"m31labs.dev/gosx/island/program"
)

func counterPropUnit(t *testing.T) Unit {
	t.Helper()
	u := staticUnit(t)
	u.Component = "example/components.LiveCounter"
	u.Contract.Component = u.Component
	u.Program.Name = "LiveCounter"
	u.Program.Props = []program.PropDef{{Name: "Initial", Type: program.TypeInt}}

	propInit := addExpression(&u, program.OpPropGet, program.TypeInt, Int, "Initial")
	one := addExpression(&u, program.OpLitInt, program.TypeInt, Int, "1")
	read := addExpression(&u, program.OpSignalGet, program.TypeInt, Int, "count")
	add := addExpression(&u, program.OpAdd, program.TypeInt, Int, "", read, one)
	write := addExpression(&u, program.OpSignalSet, program.TypeAny, AnyZero, "count", add)
	u.Contract.Expressions[write].Pure = false

	u.Contract.Inputs = []InputContract{
		{ID: 0, Source: "prop", Root: "Initial", Path: []string{}, Kind: Int, Exprs: []program.ExprID{propInit}},
	}
	u.Program.Signals = []program.SignalDef{{Name: "count", Type: program.TypeInt, Init: propInit}}
	u.Contract.Signals = []StateContract{{Slot: 0, Name: "count", Kind: Int}}
	u.Program.Handlers = []program.Handler{{Name: "increment", Body: []program.ExprID{write}}}

	label := program.NodeID(len(u.Program.Nodes))
	exprNode := label + 1
	u.Program.Nodes = []program.Node{
		{Kind: program.NodeElement, Tag: "button", Attrs: []program.Attr{
			{Kind: program.AttrStatic, Name: "type", Value: "button"},
			{Kind: program.AttrEvent, Name: "onClick", Event: "increment"},
		}, Children: []program.NodeID{label, exprNode}},
		{Kind: program.NodeText, Text: "Island count:"},
		{Kind: program.NodeExpr, Expr: read},
	}
	u.Program.StaticMask = []bool{false, true, false}
	return refreshBindingUnit(t, u)
}

func TestLinkStandaloneCounterModuleSizeAndExecution(t *testing.T) {
	u := counterPropUnit(t)
	artifact, err := Link([]Unit{u})
	if err != nil {
		t.Fatalf("Link standalone counter failed: %v", err)
	}
	if len(artifact.Bytes) == 0 || len(artifact.Brotli) == 0 {
		t.Fatal("expected non-empty WASM and Brotli bytes")
	}
	if artifact.Receipt.RawBytes > ProgramRawLimit {
		t.Fatalf("standalone raw size %d exceeds ProgramRawLimit %d", artifact.Receipt.RawBytes, ProgramRawLimit)
	}
	if artifact.Receipt.BrotliBytes >= 5*1024 || artifact.Receipt.BrotliBytes > ProgramBrotliLimit {
		t.Fatalf("standalone brotli size %d exceeds budget", artifact.Receipt.BrotliBytes)
	}
	t.Logf("standalone counter AOT WASM: raw=%d bytes, brotli=%d bytes", artifact.Receipt.RawBytes, artifact.Receipt.BrotliBytes)

	var mod wasmgen.Module
	// Run the real linked bytes directly through Node WebAssembly.instantiate.
	if err := wasmgen.Validate(artifact.Bytes); err != nil {
		t.Fatalf("wasmgen.Validate failed: %v", err)
	}
	_ = mod

	type runOut struct {
		Metadata RuntimeMetadata
		Statuses []int32
		Patches  [][]vm.PatchOp
	}
	var got runOut
	data := struct {
		WASM    string
		Initial string
	}{
		WASM:    base64.StdEncoding.EncodeToString(artifact.Bytes),
		Initial: scalarTransport(program.TypeInt, 0, 5, ""),
	}

	// Execute the raw artifact bytes in Node directly to prove self-contained execution.
	execCompiledArtifact(t, artifact.Bytes, `
  const api = instance.exports;
  const metaBytes = memory.subarray(api.metaPtr(), api.metaPtr() + api.metaLen());
  const meta = JSON.parse(Buffer.from(metaBytes).toString('utf8'));
  const statuses = [];
  statuses.push(api.begin(0, 0, 1));
  const propInput = meta.inputs.find(i => i.source === 'prop' && i.root === 'Initial');
  memory.set(Buffer.from(data.Initial, 'base64'), 32768);
  statuses.push(api.store(propInput.rootSlot, 32768));
  statuses.push(api.initSignals(0));
  statuses.push(api.bind(0));
  statuses.push(api.render(0, 1));
  statuses.push(api.commit(0, 0));
  if (patches.length !== 0) throw new Error('initial render emitted patches');
  const batches = [];
  for (let seq = 1; seq <= 3; seq++) {
    statuses.push(api.begin(seq, 0, 0), api.dispatch(0, 0), api.render(0, 0), api.commit(seq, 0));
    batches.push(patches.splice(0));
  }
  process.stdout.write(JSON.stringify({ Metadata: meta, Statuses: statuses, Patches: batches }));
`, data, &got)

	for i, s := range got.Statuses {
		if s != 0 {
			t.Fatalf("status[%d] = %d, want 0 (all statuses=%v)", i, s, got.Statuses)
		}
	}
	if got.Metadata.Component != u.Component || len(got.Metadata.Handlers) != 1 || got.Metadata.Handlers[0] != "increment" {
		t.Fatalf("unexpected embedded metadata: %+v", got.Metadata)
	}
	model := vm.NewIsland(u.Program, `{"Initial":5}`)
	defer model.Dispose()
	for step := range 3 {
		want := model.Dispatch("increment", "")
		if !reflect.DeepEqual(got.Patches[step], want) {
			t.Fatalf("step %d patches = %+v, want %+v", step, got.Patches[step], want)
		}
	}
}

func TestLinkStandaloneComputedAndEventModules(t *testing.T) {
	computed := linkedComputedUnit(t, "DerivedCounter", 1, 1, 4)
	computedArtifact, err := Link([]Unit{computed})
	if err != nil {
		t.Fatalf("Link computed failed: %v", err)
	}
	if computedArtifact.Receipt.BrotliBytes >= 5*1024 {
		t.Fatalf("computed brotli size %d exceeds 5 KiB", computedArtifact.Receipt.BrotliBytes)
	}

	var got struct {
		Statuses []int32
		Patches  [][]vm.PatchOp
	}
	execCompiledArtifact(t, computedArtifact.Bytes, `
  const api = instance.exports;
  const statuses = [api.begin(0,0,1), api.initSignals(0), api.initialize(0), api.bind(0), api.render(0,1), api.commit(0,0)];
  const batches = [];
  for (let seq = 1; seq <= 2; seq++) {
    statuses.push(api.begin(seq,0,0), api.dispatch(0,0), api.render(0,0), api.commit(seq,0));
    batches.push(patches.splice(0));
  }
  process.stdout.write(JSON.stringify({ Statuses: statuses, Patches: batches }));
`, nil, &got)
	for i, s := range got.Statuses {
		if s != 0 {
			t.Fatalf("computed status[%d] = %d", i, s)
		}
	}
	model := vm.NewIsland(computed.Program, "")
	defer model.Dispose()
	for step := range 2 {
		want := model.Dispatch("increment", "")
		if !reflect.DeepEqual(got.Patches[step], want) {
			t.Fatalf("computed step %d patches = %+v, want %+v", step, got.Patches[step], want)
		}
	}
}

func TestLinkMultiUnitProducesLinkedPageArtifact(t *testing.T) {
	a := counterPropUnit(t)
	b := linkedComputedUnit(t, "Second", 1, 1, 2)
	artifact, err := Link([]Unit{b, a})
	if err != nil {
		t.Fatalf("Link multi-unit failed: %v", err)
	}
	if len(artifact.Programs) != 2 || len(artifact.Standalone) != 0 {
		t.Fatalf("unexpected linked artifact descriptors: programs=%d standalone=%d", len(artifact.Programs), len(artifact.Standalone))
	}
	reordered, err := Link([]Unit{a, b})
	if err != nil || !bytes.Equal(artifact.Bytes, reordered.Bytes) {
		t.Fatalf("multi-unit Link is not order-independent: err=%v", err)
	}
}

func execCompiledArtifact(t *testing.T, wasmBytes []byte, script string, data any, out any) {
	t.Helper()
	node, err := exec.LookPath("node")
	if err != nil {
		t.Skip("Node is unavailable for WebAssembly execution")
	}
	payload, err := json.Marshal(data)
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	bootstrap := `
const fs = require('node:fs');
const data = JSON.parse(fs.readFileSync(0, 'utf8'));
const wasm = Buffer.from(process.argv[1], 'base64');
(async () => {
  let memory, view, metadata;
  const patches = [];
  const imports = {
    gosx_aot_v1: {
      input: () => -2,
      bind: () => 0,
      patch: (id, kind, binding, attribute, pointer) => {
        if (!metadata) {
          const ptr = instance.exports.metaPtr();
          const len = instance.exports.metaLen();
          metadata = JSON.parse(Buffer.from(memory.subarray(ptr, ptr + len)).toString('utf8'));
        }
        const desc = metadata.bindings[binding];
        const op = { kind, path: desc.path };
        if (kind !== 2 && pointer) {
          const start = view.getUint32(pointer + 16, true);
          const length = view.getUint32(pointer + 20, true);
          const text = Buffer.from(memory.subarray(start, start + length)).toString('utf8');
          if (text) op.text = text;
        }
        if (attribute !== -1) op.attrName = desc.attributes[attribute];
        patches.push(op);
        return 0;
      }
    }
  };
  const { instance } = await WebAssembly.instantiate(wasm, imports);
  memory = new Uint8Array(instance.exports.memory.buffer);
  view = new DataView(instance.exports.memory.buffer);
  ` + script + `
})().catch(err => { process.stderr.write(String(err)); process.exitCode = 1; });
`
	cmd := exec.CommandContext(ctx, node, "-e", bootstrap, base64.StdEncoding.EncodeToString(wasmBytes))
	cmd.Stdin = bytes.NewReader(payload)
	result, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("WebAssembly artifact execution failed: %v\n%s", err, result)
	}
	if err := json.Unmarshal(result, out); err != nil {
		t.Fatalf("unmarshal artifact result: %v (%s)", err, result)
	}
}
