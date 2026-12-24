package pagecaps

import (
	"strings"

	"golang.org/x/net/html"
	"golang.org/x/net/html/atom"
)

// HTMLState is execution evidence for a node in one parsed document. Script
// selects script elements; Executable also includes handlers and script URLs.
type HTMLState struct {
	Attributes map[string]string
	Inert      bool
	Script     bool
	Executable bool
	Depth      int
}

// WalkHTML is the common execution walk for capabilities and measurement.
// The HTML5 tree builder owns namespaces and scripting-enabled noscript/raw
// text semantics. Only HTML templates make their subtree inert. Encoded srcdoc
// is an attribute, not a child tree; document consumers parse it separately and
// use this same walk for that document with its embedding restrictions.
func WalkHTML(root *html.Node, visit func(*html.Node, HTMLState) error) error {
	var walk func(*html.Node, bool, int) error
	walk = func(node *html.Node, inert bool, depth int) error {
		state := HTMLState{Inert: inert, Depth: depth}
		if node.Type == html.ElementNode {
			state.Inert = inert || htmlTemplate(node)
			state.Attributes = nodeAttributes(node)
			if !state.Inert {
				state.Script = node.DataAtom == atom.Script && ScriptExecutes(node.Namespace, state.Attributes)
				state.Executable = state.Script
				for key, value := range state.Attributes {
					if strings.HasPrefix(key, "on") && len(key) > 2 || (javascriptURLAttribute(node.Data, key) && strings.HasPrefix(scriptASCIILower(strings.TrimSpace(value)), "javascript:")) {
						state.Executable = true
						break
					}
				}
			}
		}
		if err := visit(node, state); err != nil {
			return err
		}
		for child := node.FirstChild; child != nil; child = child.NextSibling {
			if err := walk(child, state.Inert, depth+1); err != nil {
				return err
			}
		}
		return nil
	}
	return walk(root, false, 0)
}

// walkLive visits the nodes outside HTML templates. It reads no attributes:
// most visitors need them for a few elements only.
func walkLive(node *html.Node, depth int, visit func(*html.Node, int) error) error {
	if htmlTemplate(node) {
		return nil
	}
	if err := visit(node, depth); err != nil {
		return err
	}
	for child := node.FirstChild; child != nil; child = child.NextSibling {
		if err := walkLive(child, depth+1, visit); err != nil {
			return err
		}
	}
	return nil
}

func htmlTemplate(node *html.Node) bool {
	return node.Type == html.ElementNode && node.Namespace == "" && node.DataAtom == atom.Template
}

// nodeAttributes keeps the first of like attributes, by lower-case name. It is
// nil for a node without attributes.
func nodeAttributes(node *html.Node) map[string]string {
	if node.Type != html.ElementNode || len(node.Attr) == 0 {
		return nil
	}
	attrs := make(map[string]string, len(node.Attr))
	for _, attr := range node.Attr {
		key := scriptASCIILower(attr.Key)
		if attr.Namespace != "" {
			key = attr.Namespace + ":" + key
		}
		if _, exists := attrs[key]; !exists {
			attrs[key] = attr.Val
		}
	}
	return attrs
}
