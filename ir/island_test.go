package ir

import (
	"slices"
	"strings"
	"testing"

	clientvm "m31labs.dev/gosx/client/vm"
	"m31labs.dev/gosx/island/program"
)

func TestLowerIslandSimpleElement(t *testing.T) {
	// Build an IR program with a simple island component
	prog := &Program{}

	// Node 0: <div class="counter">
	prog.Nodes = append(prog.Nodes, Node{
		Kind: NodeElement,
		Tag:  "div",
		Attrs: []Attr{
			{Kind: AttrStatic, Name: "class", Value: "counter"},
		},
		Children: []NodeID{1, 2},
		IsStatic: false,
	})
	// Node 1: text "hello"
	prog.Nodes = append(prog.Nodes, Node{
		Kind:     NodeText,
		Text:     "hello",
		IsStatic: true,
	})
	// Node 2: expression {count}
	prog.Nodes = append(prog.Nodes, Node{
		Kind:     NodeExpr,
		Text:     "count",
		IsStatic: false,
	})

	prog.Components = append(prog.Components, Component{
		Name:     "Counter",
		Root:     0,
		IsIsland: true,
	})

	island, err := LowerIsland(prog, 0)
	if err != nil {
		t.Fatalf("lower: %v", err)
	}

	if island.Name != "Counter" {
		t.Fatalf("expected Counter, got %s", island.Name)
	}
	if len(island.Nodes) != 3 {
		t.Fatalf("expected 3 nodes, got %d", len(island.Nodes))
	}
	if island.Nodes[0].Kind != program.NodeElement {
		t.Fatal("expected element")
	}
	if island.Nodes[0].Tag != "div" {
		t.Fatal("expected div")
	}
	if island.Nodes[1].Kind != program.NodeText {
		t.Fatal("expected text")
	}
	if island.Nodes[2].Kind != program.NodeExpr {
		t.Fatal("expected expr")
	}
}

func TestLowerIslandStaticMask(t *testing.T) {
	prog := &Program{}
	prog.Nodes = append(prog.Nodes, Node{Kind: NodeElement, Tag: "div", Children: []NodeID{1}, IsStatic: false})
	prog.Nodes = append(prog.Nodes, Node{Kind: NodeText, Text: "static", IsStatic: true})
	prog.Components = append(prog.Components, Component{Name: "Test", Root: 0, IsIsland: true})

	island, err := LowerIsland(prog, 0)
	if err != nil {
		t.Fatal(err)
	}

	if len(island.StaticMask) != 2 {
		t.Fatalf("expected 2 mask entries, got %d", len(island.StaticMask))
	}
	if island.StaticMask[0] != false {
		t.Fatal("root should not be static")
	}
	if island.StaticMask[1] != true {
		t.Fatal("text should be static")
	}
}

func TestLowerIslandEventAttr(t *testing.T) {
	prog := &Program{}
	prog.Nodes = append(prog.Nodes, Node{
		Kind: NodeElement, Tag: "button",
		Attrs: []Attr{
			{Kind: AttrExpr, Name: "onClick", Expr: "handleClick", IsEvent: true},
		},
	})
	prog.Components = append(prog.Components, Component{Name: "Btn", Root: 0, IsIsland: true})

	island, err := LowerIsland(prog, 0)
	if err != nil {
		t.Fatal(err)
	}

	if len(island.Nodes[0].Attrs) != 1 {
		t.Fatal("expected 1 attr")
	}
	attr := island.Nodes[0].Attrs[0]
	if attr.Kind != program.AttrEvent {
		t.Fatalf("expected AttrEvent, got %d", attr.Kind)
	}
	if attr.Event != "handleClick" {
		t.Fatalf("expected handleClick, got %s", attr.Event)
	}
}

func TestLowerIslandLegacyInlineEventDispatches(t *testing.T) {
	prog := &Program{
		Nodes: []Node{
			{Kind: NodeElement, Tag: "div", Children: []NodeID{1, 2}},
			{
				Kind: NodeElement,
				Tag:  "button",
				Attrs: []Attr{{
					Kind:  AttrStatic,
					Name:  "data-on-click",
					Value: "count.Set(count.Get() + 1)",
				}},
				Children: []NodeID{3},
			},
			{Kind: NodeExpr, Text: "count.Get()"},
			{Kind: NodeText, Text: "+1", IsStatic: true},
		},
		Components: []Component{{
			Name:     "Counter",
			Root:     0,
			IsIsland: true,
			Scope: &ComponentScope{Signals: []SignalInfo{{
				Name:     "count",
				Local:    "count",
				InitExpr: "0",
			}}},
		}},
	}

	island, err := LowerIsland(prog, 0)
	if err != nil {
		t.Fatalf("LowerIsland: %v", err)
	}
	if len(island.Nodes[1].Attrs) != 1 {
		t.Fatalf("button attrs = %#v, want one event", island.Nodes[1].Attrs)
	}
	event := island.Nodes[1].Attrs[0]
	if event.Kind != program.AttrEvent || event.Name != "click" || event.Event == "" {
		t.Fatalf("legacy event attr = %#v, want a named click event", event)
	}
	if len(island.Handlers) != 1 || island.Handlers[0].Name != event.Event || len(island.Handlers[0].Body) != 1 {
		t.Fatalf("handlers = %#v, want one synthesized inline handler", island.Handlers)
	}

	runtime := clientvm.NewIsland(island, `{}`)
	patches := runtime.Dispatch(event.Event, `{"type":"click"}`)
	if len(patches) != 1 || patches[0].Kind != clientvm.PatchSetText || patches[0].Text != "1" {
		t.Fatalf("dispatch patches = %#v, want one SetText(1)", patches)
	}
}

func TestLowerIslandSpreadReject(t *testing.T) {
	prog := &Program{}
	prog.Nodes = append(prog.Nodes, Node{
		Kind: NodeElement, Tag: "div",
		Attrs: []Attr{{Kind: AttrSpread, Expr: "props"}},
	})
	prog.Components = append(prog.Components, Component{Name: "Bad", Root: 0, IsIsland: true})

	_, err := LowerIsland(prog, 0)
	if err == nil {
		t.Fatal("expected error for spread attribute")
	}
}

func TestLowerIslandNotIsland(t *testing.T) {
	prog := &Program{}
	prog.Components = append(prog.Components, Component{Name: "Server", Root: 0, IsIsland: false})
	prog.Nodes = append(prog.Nodes, Node{Kind: NodeElement, Tag: "div"})

	_, err := LowerIsland(prog, 0)
	if err == nil {
		t.Fatal("expected error for non-island component")
	}
}

func TestLowerIslandOutOfRange(t *testing.T) {
	prog := &Program{}
	_, err := LowerIsland(prog, 5)
	if err == nil {
		t.Fatal("expected error for out of range")
	}
}

func TestValidateIslandValid(t *testing.T) {
	prog := &Program{}
	prog.Nodes = append(prog.Nodes, Node{
		Kind: NodeElement, Tag: "div",
		Attrs: []Attr{
			{Kind: AttrStatic, Name: "class", Value: "counter"},
			{Kind: AttrExpr, Name: "onClick", Expr: "handleClick", IsEvent: true},
		},
	})
	prog.Components = append(prog.Components, Component{Name: "Good", Root: 0, IsIsland: true})

	diags := Validate(prog)
	for _, d := range diags {
		if d.Message != "" {
			// Filter for island-specific errors only
			t.Logf("diagnostic: %s", d.Message)
		}
	}
}

func TestValidateIslandSpreadRejected(t *testing.T) {
	prog := &Program{}
	prog.Nodes = append(prog.Nodes, Node{
		Kind: NodeElement, Tag: "div",
		Attrs: []Attr{{Kind: AttrSpread, Expr: "props"}},
	})
	prog.Components = append(prog.Components, Component{Name: "Bad", Root: 0, IsIsland: true})

	diags := Validate(prog)
	found := false
	for _, d := range diags {
		if strings.Contains(d.Message, "spread") {
			found = true
		}
	}
	if !found {
		t.Fatal("expected diagnostic about spread attributes")
	}
}

func TestValidateIslandGoroutineRejected(t *testing.T) {
	prog := &Program{}
	prog.Nodes = append(prog.Nodes, Node{
		Kind: NodeExpr, Text: "go func(){}()",
	})
	prog.Components = append(prog.Components, Component{Name: "Bad", Root: 0, IsIsland: true})

	diags := Validate(prog)
	found := false
	for _, d := range diags {
		if strings.Contains(d.Message, "goroutine") {
			found = true
		}
	}
	if !found {
		t.Fatal("expected diagnostic about goroutine")
	}
}

func TestValidateIslandChannelRejected(t *testing.T) {
	prog := &Program{}
	prog.Nodes = append(prog.Nodes, Node{
		Kind: NodeExpr, Text: "<-ch",
	})
	prog.Components = append(prog.Components, Component{Name: "Bad", Root: 0, IsIsland: true})

	diags := Validate(prog)
	found := false
	for _, d := range diags {
		if strings.Contains(d.Message, "channel") {
			found = true
		}
	}
	if !found {
		t.Fatal("expected diagnostic about channels")
	}
}

func TestValidateIslandConditionalComponentRefsAccepted(t *testing.T) {
	prog := &Program{}
	prog.Nodes = append(prog.Nodes, Node{
		Kind:     NodeComponent,
		Tag:      "If",
		Attrs:    []Attr{{Kind: AttrExpr, Name: "when", Expr: "visible"}},
		Children: []NodeID{1},
	})
	prog.Nodes = append(prog.Nodes, Node{Kind: NodeText, Text: "visible"})
	prog.Components = append(prog.Components, Component{Name: "Good", Root: 0, IsIsland: true})

	diags := Validate(prog)
	for _, d := range diags {
		if strings.Contains(d.Message, "not supported inside island components") {
			t.Fatalf("conditional component should validate inside islands, got %q", d.Message)
		}
	}
}

func TestValidateIslandElementAliasComponentRefsAccepted(t *testing.T) {
	prog := &Program{}
	prog.Nodes = append(prog.Nodes, Node{
		Kind: NodeComponent,
		Tag:  "Link",
		Attrs: []Attr{
			{Kind: AttrStatic, Name: "href", Value: "/docs"},
		},
	})
	prog.Components = append(prog.Components, Component{Name: "Good", Root: 0, IsIsland: true})

	diags := Validate(prog)
	for _, d := range diags {
		if strings.Contains(d.Message, "not supported inside island components") {
			t.Fatalf("element alias component should validate inside islands, got %q", d.Message)
		}
	}
}

func TestValidateIslandUnsupportedComponentRefRejected(t *testing.T) {
	prog := &Program{}
	prog.Nodes = append(prog.Nodes, Node{
		Kind: NodeComponent,
		Tag:  "Scene3D",
	})
	prog.Components = append(prog.Components, Component{Name: "Bad", Root: 0, IsIsland: true})

	diags := Validate(prog)
	found := false
	for _, d := range diags {
		if strings.Contains(d.Message, "not supported inside island components") {
			found = true
		}
	}
	if !found {
		t.Fatal("expected diagnostic about unsupported component refs inside islands")
	}
}

// TestValidateIslandRejectsImage covers gosx#201's check-time rule: an
// <Image> reference inside an island component fails ir.Validate with a
// dedicated message naming the plain <img> escape hatch, not the generic
// "not supported inside island components yet" text
// TestValidateIslandUnsupportedComponentRefRejected exercises for other
// tags. ir.Validate runs inside gosx.Compile (see compile.go), so this is
// the check-time surface that gates every real .gsx compile, including
// strictcheck's own (transpile.LoadPackage -> gosx.Compile) and the
// file-router's per-request dev-mode compile (route/filelayout.go).
func TestValidateIslandRejectsImage(t *testing.T) {
	prog := &Program{}
	prog.Nodes = append(prog.Nodes, Node{
		Kind: NodeComponent,
		Tag:  "Image",
		Attrs: []Attr{
			{Kind: AttrStatic, Name: "src", Value: "/hero.png"},
			{Kind: AttrStatic, Name: "alt", Value: "Hero"},
		},
	})
	prog.Components = append(prog.Components, Component{Name: "Bad", Root: 0, IsIsland: true})

	diags := Validate(prog)
	found := false
	for _, d := range diags {
		if strings.Contains(d.Message, "<Image> is not supported inside island components") {
			found = true
			if !strings.Contains(d.Hint, "plain <img>") {
				t.Fatalf("expected the plain <img> escape hatch named in the hint, got %q", d.Hint)
			}
		}
		if strings.Contains(d.Message, "not supported inside island components yet") {
			t.Fatalf("expected the dedicated <Image> message, not the generic one, got %q", d.Message)
		}
	}
	if !found {
		t.Fatal("expected a diagnostic rejecting <Image> inside an island component")
	}
}

func TestValidateIslandAcceptsSignalAliasExprsFromComponentScope(t *testing.T) {
	prog := &Program{}
	prog.Nodes = append(prog.Nodes, Node{
		Kind: NodeExpr,
		Text: "count.Get()",
	})
	prog.Components = append(prog.Components, Component{
		Name:     "Counter",
		Root:     0,
		IsIsland: true,
		Scope: &ComponentScope{
			Signals: []SignalInfo{{Name: "$count", Local: "count", InitExpr: "0", TypeHint: "int"}},
		},
	})

	diags := Validate(prog)
	for _, d := range diags {
		if strings.Contains(d.Message, "island expression error") {
			t.Fatalf("expected alias signal expression to validate, got %q", d.Message)
		}
	}
}

func TestValidateIslandRejectsChannelCreationInAttrExpr(t *testing.T) {
	prog := &Program{}
	prog.Nodes = append(prog.Nodes, Node{
		Kind: NodeElement,
		Tag:  "div",
		Attrs: []Attr{
			{Kind: AttrExpr, Name: "data-bad", Expr: "make(chan int)"},
		},
	})
	prog.Components = append(prog.Components, Component{Name: "Bad", Root: 0, IsIsland: true})

	diags := Validate(prog)
	found := false
	for _, d := range diags {
		if strings.Contains(d.Message, "channel creation") {
			found = true
		}
	}
	if !found {
		t.Fatal("expected diagnostic about channel creation in attribute expression")
	}
}

func TestLowerIslandEachComponent(t *testing.T) {
	prog := &Program{}
	prog.Nodes = append(prog.Nodes,
		Node{
			Kind:     NodeComponent,
			Tag:      "Each",
			Attrs:    []Attr{{Kind: AttrExpr, Name: "of", Expr: "items"}, {Kind: AttrStatic, Name: "as", Value: "item"}, {Kind: AttrStatic, Name: "index", Value: "i"}},
			Children: []NodeID{1},
		},
		Node{
			Kind:     NodeElement,
			Tag:      "li",
			Children: []NodeID{2, 3, 4},
		},
		Node{Kind: NodeExpr, Text: "i"},
		Node{Kind: NodeText, Text: ":"},
		Node{Kind: NodeExpr, Text: "item"},
	)
	prog.Components = append(prog.Components, Component{Name: "List", Root: 0, IsIsland: true})

	island, err := LowerIsland(prog, 0)
	if err != nil {
		t.Fatalf("lower: %v", err)
	}
	if len(island.Nodes) != 5 {
		t.Fatalf("expected 5 lowered nodes, got %d", len(island.Nodes))
	}
	if island.Nodes[0].Kind != program.NodeForEach {
		t.Fatalf("expected NodeForEach, got %s", island.Nodes[0].Kind)
	}
	if got := forEachStaticAttr(island.Nodes[0].Attrs, "as"); got != "item" {
		t.Fatalf("expected each alias item, got %q", got)
	}
	if got := forEachStaticAttr(island.Nodes[0].Attrs, "index"); got != "i" {
		t.Fatalf("expected each index alias i, got %q", got)
	}
	if island.Nodes[1].Kind != program.NodeElement || island.Nodes[1].Tag != "li" {
		t.Fatalf("expected li child element, got %+v", island.Nodes[1])
	}
	if island.Nodes[2].Kind != program.NodeExpr || island.Nodes[3].Kind != program.NodeText || island.Nodes[4].Kind != program.NodeExpr {
		t.Fatalf("expected li children to lower through each scope, got %+v %+v %+v", island.Nodes[2], island.Nodes[3], island.Nodes[4])
	}
}

func TestLowerIslandConditionalComponent(t *testing.T) {
	prog := &Program{}
	prog.Nodes = append(prog.Nodes,
		Node{
			Kind:     NodeComponent,
			Tag:      "Show",
			Attrs:    []Attr{{Kind: AttrExpr, Name: "when", Expr: "visible"}, {Kind: AttrStatic, Name: "fallback", Value: "hidden"}},
			Children: []NodeID{1},
		},
		Node{Kind: NodeText, Text: "visible"},
	)
	prog.Components = append(prog.Components, Component{Name: "Conditional", Root: 0, IsIsland: true})

	island, err := LowerIsland(prog, 0)
	if err != nil {
		t.Fatalf("LowerIsland failed: %v", err)
	}
	root := island.Nodes[island.Root]
	if root.Kind != program.NodeConditional {
		t.Fatalf("expected conditional root, got %s", root.Kind)
	}
	if len(root.Children) != 1 {
		t.Fatalf("expected one conditional child, got %#v", root.Children)
	}
	if len(root.Attrs) != 1 || root.Attrs[0].Name != "fallback" {
		t.Fatalf("expected fallback attr, got %#v", root.Attrs)
	}
}

func TestLowerIslandElementAliasComponents(t *testing.T) {
	prog := &Program{}
	prog.Nodes = append(prog.Nodes,
		Node{
			Kind: NodeComponent,
			Tag:  "Link",
			Attrs: []Attr{
				{Kind: AttrStatic, Name: "href", Value: "/docs"},
			},
			Children: []NodeID{1},
		},
		Node{Kind: NodeText, Text: "Docs"},
	)
	prog.Components = append(prog.Components, Component{Name: "Aliases", Root: 0, IsIsland: true})

	island, err := LowerIsland(prog, 0)
	if err != nil {
		t.Fatalf("LowerIsland failed: %v", err)
	}
	root := island.Nodes[island.Root]
	if root.Kind != program.NodeElement || root.Tag != "a" {
		t.Fatalf("expected Link to lower to <a>, got kind=%s tag=%q", root.Kind, root.Tag)
	}
}

// TestLowerIslandRejectsImage covers gosx#201: <Image> inside an island
// component is rejected outright, not silently downgraded to a plain <img>
// the way islandElementAlias used to lower it (see
// TestLowerIslandElementAliasComponents above, which no longer includes an
// <Image> case). An island re-renders client-side from its own program and
// cannot rebuild the manifest-driven <picture> markup <Image> emits on the
// server, so one tag name must not mean two contracts.
func TestLowerIslandRejectsImage(t *testing.T) {
	prog := &Program{}
	prog.Nodes = append(prog.Nodes,
		Node{
			Kind: NodeComponent,
			Tag:  "Image",
			Attrs: []Attr{
				{Kind: AttrStatic, Name: "src", Value: "/hero.png"},
				{Kind: AttrStatic, Name: "alt", Value: "Hero"},
			},
		},
	)
	prog.Components = append(prog.Components, Component{Name: "HasImage", Root: 0, IsIsland: true})

	_, err := LowerIsland(prog, 0)
	if err == nil {
		t.Fatal("expected LowerIsland to reject <Image> inside an island component")
	}
	for _, snippet := range []string{"<Image>", "not supported inside island components", "plain <img>"} {
		if !strings.Contains(err.Error(), snippet) {
			t.Fatalf("expected %q in error, got %v", snippet, err)
		}
	}
}

// TestLowerIslandRejectsImageNestedInsideAnotherElement proves the
// rejection fires for an <Image> anywhere in the island's node tree, not
// only when it is the root node.
func TestLowerIslandRejectsImageNestedInsideAnotherElement(t *testing.T) {
	prog := &Program{}
	prog.Nodes = append(prog.Nodes,
		Node{
			Kind:     NodeElement,
			Tag:      "div",
			Children: []NodeID{1},
		},
		Node{
			Kind: NodeComponent,
			Tag:  "Image",
			Attrs: []Attr{
				{Kind: AttrStatic, Name: "src", Value: "/hero.png"},
				{Kind: AttrStatic, Name: "alt", Value: "Hero"},
			},
		},
	)
	prog.Components = append(prog.Components, Component{Name: "WrapsImage", Root: 0, IsIsland: true})

	_, err := LowerIsland(prog, 0)
	if err == nil {
		t.Fatal("expected LowerIsland to reject a nested <Image> inside an island component")
	}
	if !strings.Contains(err.Error(), "<Image>") {
		t.Fatalf("expected <Image> named in the error, got %v", err)
	}
}

func TestLowerIslandEmitsComponentScopeDefs(t *testing.T) {
	prog := &Program{}
	prog.Nodes = append(prog.Nodes,
		Node{
			Kind: NodeElement,
			Tag:  "button",
			Attrs: []Attr{
				{Kind: AttrExpr, Name: "onInput", Expr: "sync", IsEvent: true},
			},
			Children: []NodeID{1},
		},
		Node{Kind: NodeExpr, Text: "labelUpper"},
	)
	prog.Components = append(prog.Components, Component{
		Name:     "Editor",
		Root:     0,
		IsIsland: true,
		Scope: &ComponentScope{
			Signals: []SignalInfo{
				{Name: "label", Local: "label", InitExpr: `"draft"`, TypeHint: "string"},
			},
			Computeds: []ComputedInfo{
				{Name: "labelUpper", BodyExpr: "label.Get()"},
			},
			Handlers: []HandlerInfo{
				{Name: "sync", Statements: []string{"label.Set(value)"}},
			},
			Locals: map[string]string{
				"label":      "signal",
				"labelUpper": "computed",
				"sync":       "handler",
			},
		},
	})

	island, err := LowerIsland(prog, 0)
	if err != nil {
		t.Fatalf("lower: %v", err)
	}
	if len(island.Signals) != 1 || island.Signals[0].Name != "label" {
		t.Fatalf("expected emitted signal def for label, got %+v", island.Signals)
	}
	if len(island.Computeds) != 1 || island.Computeds[0].Name != "labelUpper" {
		t.Fatalf("expected emitted computed def for labelUpper, got %+v", island.Computeds)
	}
	if len(island.Handlers) != 1 || island.Handlers[0].Name != "sync" || len(island.Handlers[0].Body) != 1 {
		t.Fatalf("expected emitted sync handler body, got %+v", island.Handlers)
	}

	foundEventGet := false
	for _, expr := range island.Exprs {
		if expr.Op == program.OpEventGet && expr.Value == "value" {
			foundEventGet = true
			break
		}
	}
	if !foundEventGet {
		t.Fatalf("expected handler lowering to expose event value in expr table, got %+v", island.Exprs)
	}
}

func TestIslandEventTypeAliasesAndUnknownNames(t *testing.T) {
	// Spellings both runtime name mappers resolved on main keep working.
	for name, want := range map[string]string{
		"onClick": "click", "onKeyDown": "keydown", "onWheel": "wheel",
		"onKeydown": "keydown", "onKeyup": "keyup", "onPointerdown": "pointerdown",
		"onPointermove": "pointermove", "onPointerup": "pointerup",
		"onPointercancel": "pointercancel", "onDragstart": "dragstart",
		"onDragend": "dragend", "onDragover": "dragover", "onDragleave": "dragleave",
		"onclick": "click", "onDblclick": "dblclick",
	} {
		if got, ok := islandEventType(name); !ok || got != want {
			t.Errorf("islandEventType(%q) = %q, %v; want %q", name, got, ok, want)
		}
	}
	for _, name := range []string{"onMouseDown", "onScroll", "onKey", "onLaserPointer", "on", "x"} {
		if got, ok := islandEventType(name); ok {
			t.Errorf("islandEventType(%q) = %q, want unresolved", name, got)
		}
	}
}

func TestLowerIslandKeepsUnknownEventAttrBuilding(t *testing.T) {
	prog := &Program{}
	prog.Nodes = append(prog.Nodes, Node{
		Kind: NodeElement, Tag: "div",
		Attrs: []Attr{{Kind: AttrExpr, Name: "onKey", Expr: "zap", IsEvent: true}},
	})
	prog.Components = append(prog.Components, Component{Name: "Legacy", Root: 0, IsIsland: true})
	if _, err := LowerIsland(prog, 0); err != nil {
		t.Fatalf("an unresolved handler name must not break the build: %v", err)
	}
}

func TestLowerIslandAcceptsGestureEvents(t *testing.T) {
	for _, name := range []string{"onWheel", "onDblClick", "onContextMenu", "onLostPointerCapture"} {
		prog := &Program{}
		prog.Nodes = append(prog.Nodes, Node{
			Kind: NodeElement, Tag: "div",
			Attrs: []Attr{{Kind: AttrExpr, Name: name, Expr: "h", IsEvent: true}},
		})
		prog.Components = append(prog.Components, Component{Name: "Ok", Root: 0, IsIsland: true})
		island, err := LowerIsland(prog, 0)
		if err != nil {
			t.Fatalf("%s: %v", name, err)
		}
		got := island.Nodes[0].Attrs[0]
		if got.Kind != program.AttrEvent || got.Name != name || got.Event != "h" {
			t.Fatalf("%s: attr = %#v", name, got)
		}
	}
	for _, legacy := range []string{"wheel", "dblclick", "contextmenu", "lostpointercapture"} {
		if !legacyInlineEventSupported(legacy) {
			t.Fatalf("legacy data-on-%s must be supported", legacy)
		}
	}
}

func TestEventFieldTypeCoversGestureFields(t *testing.T) {
	for name, want := range map[string]program.ExprType{
		"offsetX": program.TypeFloat, "offsetY": program.TypeFloat,
		"elementWidth": program.TypeFloat, "elementHeight": program.TypeFloat,
		"deltaX": program.TypeFloat, "deltaY": program.TypeFloat,
		"deltaMode": program.TypeInt,
	} {
		if got := eventFieldType(name); got != want {
			t.Errorf("eventFieldType(%s) = %v, want %v", name, got, want)
		}
		if !slices.Contains(islandEventFields, name) {
			t.Errorf("islandEventFields lacks %s", name)
		}
	}
}

func TestLowerIslandNegativeIndexReturnsError(t *testing.T) {
	if _, err := LowerIsland(&Program{}, -1); err == nil {
		t.Fatal("LowerIsland(-1) accepted, want range error")
	}
}

func TestLowerIslandSignalExponentInitializerIsNumeric(t *testing.T) {
	prog := &Program{
		Nodes: []Node{
			{Kind: NodeElement, Tag: "div", Children: []NodeID{1}},
			{Kind: NodeExpr, Text: "n.Get()"},
		},
		Components: []Component{{
			Name: "Counter", Root: 0, IsIsland: true,
			Scope: &ComponentScope{Signals: []SignalInfo{{Name: "n", Local: "n", InitExpr: "1e3", TypeHint: "float"}}},
		}},
	}
	island, err := LowerIsland(prog, 0)
	if err != nil {
		t.Fatalf("LowerIsland: %v", err)
	}
	if len(island.Signals) != 1 {
		t.Fatalf("signals = %#v, want 1", island.Signals)
	}
	init := island.Exprs[island.Signals[0].Init]
	if init.Op != program.OpLitFloat {
		t.Fatalf("signal initializer op = %v, want OpLitFloat (init expr %#v)", init.Op, init)
	}
	got := clientvm.NewVM(island, nil).Eval(island.Signals[0].Init)
	if got.Number() != 1000 {
		t.Fatalf("signal initializer value = %v, want 1000", got.Number())
	}
	prog.Components[0].Scope.Signals[0].InitExpr = "1 +"
	if _, err := LowerIsland(prog, 0); err == nil || !strings.Contains(err.Error(), "initializer") {
		t.Fatalf("unsupported signal initializer error = %v, want initializer error", err)
	}
}
