package pagecaps

import (
	"bytes"
	"fmt"
	"maps"
	"math/rand/v2"
	"reflect"
	"slices"
	"strings"
	"testing"

	"golang.org/x/net/html"
)

// walkDocuments mixes the pieces that change what is live, what a script body
// is, and how attributes are named.
func walkDocuments() []string {
	pieces := []string{
		"<p Class=a CLASS=b>x</p>", "<template>", "</template>", "<svg>", "</svg>", "<math>", "</math>", "<foreignObject>",
		"<script>run()\r\n</script>", "<script>run()\n</script>", "<SCRIPT Type=module type=x>a&amp;b</SCRIPT>", "<script/>", "</script>",
		`<script src=/a.js async>fallback</script>`, `<script type="application/json">{}</script>`, "<script>\x00É", "<![CDATA[<b>]]>",
		`<iframe srcdoc="&lt;script&gt;child()&lt;/script&gt;&lt;template&gt;&lt;script&gt;x&lt;/script&gt;"></iframe>`,
		`<iframe sandbox srcdoc="&lt;script&gt;blocked()&lt;/script&gt;"></iframe>`, `<base href="/base/">`, `<iframe src="javascript:frame()"></iframe>`,
		`<button onclick="run()" ONCLICK=other>`, `<a xlink:href="javascript:run()" É=1>`, "<title>", "<!-- ", " -->", "<", ">", `"`,
	}
	random := rand.New(rand.NewPCG(3, 4))
	documents := slices.Clone(pieces)
	for range 3000 {
		var b strings.Builder
		for range 1 + random.IntN(9) {
			b.WriteString(pieces[random.IntN(len(pieces))])
		}
		documents = append(documents, b.String())
	}
	return documents
}

// Document.Walk must visit what WalkHTML calls live, with the same attributes.
func TestDocumentWalkMatchesWalkHTML(t *testing.T) {
	type visit struct {
		node  *html.Node
		depth int
	}
	for _, body := range walkDocuments() {
		root, err := html.Parse(strings.NewReader(body))
		if err != nil {
			t.Fatal(err)
		}
		var want, got []visit
		attributes := map[*html.Node]map[string]string{}
		_ = WalkHTML(root, func(node *html.Node, state HTMLState) error {
			if !state.Inert {
				want = append(want, visit{node, state.Depth})
				attributes[node] = state.Attributes
			}
			return nil
		})
		_ = (&Document{Root: root}).Walk(func(node *html.Node, attrs map[string]string, depth int) error {
			got = append(got, visit{node, depth})
			if !maps.Equal(attrs, attributes[node]) {
				t.Errorf("%q: <%s> attributes %v, want %v", body, node.Data, attrs, attributes[node])
			}
			return nil
		})
		if !slices.Equal(got, want) {
			t.Fatalf("%q: visited %d nodes, want %d", body, len(got), len(want))
		}
	}
}

func TestNodeAttributes(t *testing.T) {
	node := &html.Node{Type: html.ElementNode, Attr: []html.Attribute{
		{Key: "Class", Val: "a"}, {Key: "class", Val: "b"}, {Key: "É", Val: "c"}, {Key: "\u212a", Val: "d"}, {Namespace: "xlink", Key: "HREF", Val: "e"}, {Key: "href", Val: "f"},
		{Key: "\xff", Val: "g"},
	}}
	// Only ASCII letters fold: U+212A is not a k.
	want := map[string]string{"class": "a", "É": "c", "\u212a": "d", "xlink:href": "e", "href": "f", "\ufffd": "g"}
	if got := nodeAttributes(node); !maps.Equal(got, want) {
		t.Errorf("attributes %v, want %v", got, want)
	}
}

// Reading a whole token decodes its attributes. The scan avoids that, and must
// find the same scripts.
func TestScriptSourcesMatchWholeTokens(t *testing.T) {
	for _, document := range walkDocuments() {
		data := []byte(document)
		var want []rawScript
		var script *rawScript
		lexer := html.NewTokenizer(bytes.NewReader(data))
		for kind := lexer.Next(); kind != html.ErrorToken; kind = lexer.Next() {
			raw := bytes.Clone(lexer.Raw())
			token := lexer.Token()
			switch {
			case script != nil && kind == html.EndTagToken && token.Data == "script":
				want = append(want, *script)
				script = nil
			case script != nil:
				script.body = append(script.body, raw...)
			case (kind == html.StartTagToken || kind == html.SelfClosingTagToken) && token.Data == "script":
				script = &rawScript{}
				for _, attr := range slices.Backward(token.Attr) {
					switch attr.Key {
					case "type":
						script.typ = attr.Val
					case "src":
						script.src = attr.Val
					}
				}
			}
		}
		if script != nil {
			script.body = append(script.body, lexer.Raw()...)
			want = append(want, *script)
		}
		if got := readScriptSources(data).raw; !slices.EqualFunc(got, want, func(a, b rawScript) bool {
			return bytes.Equal(a.body, b.body) && a.typ == b.typ && a.src == b.src
		}) {
			t.Fatalf("%q: scripts %q, want %q", document, got, want)
		}
	}
}

func TestInspectWithoutScriptBodies(t *testing.T) {
	scripts := 0
	for _, body := range walkDocuments() {
		inspect := func(run func(*DocumentTree, func(*Document, ExecutableSource)) (Capabilities, error), bodies bool) ([]string, Capabilities) {
			tree, err := ParseDocumentTree([]byte(body), "/", nil)
			if err != nil {
				t.Fatalf("%q: %v", body, err)
			}
			var sources []string
			caps, err := run(tree, func(doc *Document, source ExecutableSource) {
				if source.Script {
					scripts++
					if bodies {
						source.Body, source.ExactBody = nil, false
					}
				}
				sources = append(sources, fmt.Sprintf("%s %+v", doc.Key, source))
			})
			if err != nil {
				t.Fatalf("%q: %v", body, err)
			}
			// The handlers of one element have no fixed order.
			slices.Sort(sources)
			return sources, caps
		}
		want, wantCaps := inspect(InspectDocumentTree, true)
		got, gotCaps := inspect(InspectDocumentTreeWithoutScriptBodies, false)
		if !slices.Equal(got, want) || !reflect.DeepEqual(gotCaps, wantCaps) {
			t.Fatalf("%q:\n%q %+v\nwant\n%q %+v", body, got, gotCaps, want, wantCaps)
		}
	}
	if scripts == 0 {
		t.Fatal("no document has an executable script")
	}
}
