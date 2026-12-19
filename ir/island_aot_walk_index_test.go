//go:build !tinygo && !js

package ir

import (
	"fmt"
	"testing"
)

func TestIslandAOTWalkIndexesAllMatchingRoots(t *testing.T) {
	p := &Program{Components: []Component{{Name: "Page", Root: 0}, {Name: "Card", Root: 1}, {Name: "Card", Root: 2}, {Name: "Nested", Root: 3}},
		Nodes: []Node{{Kind: NodeComponent, Tag: "Card"}, {Kind: NodeText}, {Kind: NodeComponent, Tag: "Nested"}, {Kind: NodeText}}}
	got, err := aotWalkSource(p, p.Components[0])
	if err != nil || !got["Page"] || !got["Card"] || !got["Nested"] {
		t.Fatalf("reached %v: %v", got, err)
	}
	p.Nodes[2] = Node{Kind: NodeComponent, Tag: "Page"}
	if _, err := aotWalkSource(p, p.Components[0]); err == nil {
		t.Fatal("cycle through second matching component was missed")
	}
}

func BenchmarkIslandAOTSourceWalkComponentLookup(b *testing.B) {
	for _, n := range []int{16, 512, 4096} {
		b.Run(fmt.Sprint(n), func(b *testing.B) {
			p := &Program{Components: []Component{{Name: "Page"}}, Nodes: []Node{{Kind: NodeFragment}}}
			for i := range n {
				name := fmt.Sprintf("Card%d", i)
				target := NodeID(len(p.Nodes))
				p.Nodes[0].Children = append(p.Nodes[0].Children, target)
				p.Nodes = append(p.Nodes, Node{Kind: NodeComponent, Tag: name}, Node{Kind: NodeText})
				p.Components = append(p.Components, Component{Name: name, Root: target + 1})
			}
			b.ReportAllocs()
			for b.Loop() {
				if result, err := aotWalkSource(p, p.Components[0]); err != nil || len(result) != n+1 {
					b.Fatalf("found %d names: %v", len(result), err)
				}
			}
		})
	}
}
