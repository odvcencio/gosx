package vm

import (
	"slices"
	"strconv"
	"strings"

	"m31labs.dev/gosx/island/program"
)

func buildRowCaptures(prog *program.Program) map[string][]string {
	var bindings map[string][]string
	for _, node := range prog.Nodes {
		for _, attr := range node.Attrs {
			if attr.Kind != program.AttrEvent || attr.Value == "" {
				continue
			}
			if bindings == nil {
				bindings = make(map[string][]string)
			}
			bindings[attr.Event] = strings.Split(attr.Value, ",")
		}
	}
	return bindings
}

func (vm *VM) captureRowEvent(event ResolvedEvent, index int) ResolvedEvent {
	names := vm.rowCaptures[event.Handler]
	event.captures = make([]Value, len(names))
	for i, name := range names {
		event.captures[i] = vm.props[name]
	}
	event.Handler += "@" + strconv.Itoa(index)
	return event
}

// A reused subtree may move in the flat tree. Copy its event markers before
// giving them their new indices so the old tree remains valid for the diff.
func (node *ResolvedNode) rebaseRowEvents(index int) {
	for i, event := range node.Events {
		if len(event.captures) == 0 {
			continue
		}
		node.Events = slices.Clone(node.Events)
		for j := i; j < len(node.Events); j++ {
			event := &node.Events[j]
			if len(event.captures) > 0 {
				name, _, _ := strings.Cut(event.Handler, "@")
				event.Handler = name + "@" + strconv.Itoa(index)
			}
		}
		attrs := make([]ResolvedAttr, len(node.Attrs), len(node.DOMAttrs))
		copy(attrs, node.Attrs)
		node.DOMAttrs = appendGeneratedDispatchAttrs(attrs, node.Events)
		return
	}
}

// Only the marker on a current resolved node can supply a row binding. The
// browser sends the marker through ordinary dispatch and the VM owns the values.
func (island *Island) resolveHandler(marker string) (*program.Handler, []Value) {
	if handler := island.handlers[marker]; handler != nil {
		if len(island.vm.rowCaptures[marker]) == 0 {
			return handler, nil
		}
		return nil, nil
	}
	if island.vm.rowCaptures == nil {
		return nil, nil
	}
	name, rawIndex, ok := strings.Cut(marker, "@")
	if !ok || island.prev == nil {
		return nil, nil
	}
	index, err := strconv.Atoi(rawIndex)
	if err != nil || uint(index) >= uint(len(island.prev.Nodes)) {
		return nil, nil
	}
	for _, event := range island.prev.Nodes[index].Events {
		if event.Handler == marker && len(event.captures) > 0 {
			return island.handlers[name], event.captures
		}
	}
	return nil, nil
}
