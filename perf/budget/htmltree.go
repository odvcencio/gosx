package budget

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"io"
	"sort"
	"strconv"
	"strings"
	"unicode/utf8"

	"golang.org/x/net/html"
	"golang.org/x/net/html/atom"
	"m31labs.dev/gosx/internal/pagecaps"
	"m31labs.dev/gosx/internal/starttag"
)

type htmlSourceToken struct {
	kind       html.TokenType
	token      html.Token
	start, end int
	// repeated marks a tag that names an attribute twice. The tokenizer drops
	// the second one, so token cannot show it.
	repeated bool
}
type htmlElement struct {
	element                                     atom.Atom
	namespace, nonce, text, directive, fallback string
	hasNonce, external, executable              bool
	bodyStart, bodyEnd                          int
}
type htmlClassification struct {
	starts     []htmlSourceToken
	elements   []htmlElement
	executable bool
}

// Tree construction owns element semantics. Source markers only associate
// tree elements with raw byte spans; they never enter measured bytes or CSP
// text. Speculative lexical spans can identify tags inside foreign raw-text
// contexts, but only nodes created by the tree builder become elements.
func classifyHTML(body []byte) (htmlClassification, error) {
	var result htmlClassification
	if len(body) > 16<<20 || !utf8.Valid(body) {
		return result, measureFailure("wrong-fixture", "/html")
	}
	tokenizer := html.NewTokenizer(bytes.NewReader(body))
	starts := map[int]htmlSourceToken{}
	offset := 0
	for {
		kind := tokenizer.Next()
		raw := tokenizer.Raw()
		if kind == html.ErrorToken {
			if tokenizer.Err() != io.EOF || len(raw) != 0 {
				return result, measureFailure("wrong-fixture", "/html")
			}
			break
		}
		end := offset + len(raw)
		if kind == html.StartTagToken || kind == html.SelfClosingTagToken || kind == html.EndTagToken {
			if starttag.Repeated(raw) {
				return result, measureFailure("wrong-fixture", "/html/attributes")
			}
			if kind != html.EndTagToken {
				if token, ok := htmlNormalizedToken(tokenizer, kind); ok {
					starts[offset] = htmlSourceToken{kind: kind, token: token, start: offset, end: end}
				}
			}
		}
		offset = end
	}
	// This pass records possible source positions, not namespaces or activity.
	// It must not hide a real script inside e.g. an SVG title. Invalid speculative
	// tokens remain raw bytes and cannot change the authoritative token stream.
	tokenizer = html.NewTokenizer(bytes.NewReader(body))
	tokenizer.AllowCDATA(true)
	offset = 0
	for {
		tokenizer.NextIsNotRawText()
		kind := tokenizer.Next()
		raw := tokenizer.Raw()
		if kind == html.ErrorToken {
			break
		}
		// Both passes read the same tag from the same offset.
		if _, found := starts[offset]; !found && (kind == html.StartTagToken || kind == html.SelfClosingTagToken) {
			end, repeated := offset+len(raw), starttag.Repeated(raw)
			if token, ok := htmlNormalizedToken(tokenizer, kind); ok {
				starts[offset] = htmlSourceToken{kind, token, offset, end, repeated}
			}
		}
		offset += len(raw)
	}
	digest := sha256.Sum256(body)
	suffix := hex.EncodeToString(digest[:16])
	marker := "data-gosx-budget-" + suffix
	tail := "gosx-budget-end-" + suffix
	if bytes.Contains(bytes.ToLower(body), []byte(marker)) || bytes.Contains(body, []byte(tail)) {
		return result, measureFailure("wrong-fixture", "/html")
	}
	// Apply positions in source order, preserving every original byte. A marker
	// in literal raw text is removed from tree text before nonce/hash checking.
	positions := make([]int, 0, len(starts))
	for start := range starts {
		positions = append(positions, start)
	}
	sort.Ints(positions)
	var annotated bytes.Buffer
	annotated.Grow(len(body))
	replacements := make([]string, 0, 2*(len(positions)+1))
	cursor := 0
	for _, i := range positions {
		// Speculative raw-text tokens can overlap a previously emitted tag.
		if i < cursor {
			continue
		}
		item := starts[i]
		stop := item.end - 1
		if item.kind == html.SelfClosingTagToken {
			stop--
		}
		// Distinct keys survive html/body attribute merging. A shared key
		// would retain only the first root tag's source position.
		position := strconv.Itoa(i)
		insertion := " " + marker + "-" + position + "=" + position + " "
		annotated.Write(body[cursor:stop])
		annotated.WriteString(insertion)
		annotated.Write(body[stop:item.end])
		replacements = append(replacements, insertion, "")
		cursor = item.end
	}
	annotated.Write(body[cursor:])
	sentinel := "<!--" + tail + "-->"
	annotated.WriteString(sentinel)
	replacements = append(replacements, sentinel, "")
	var replacer *strings.Replacer
	root, err := html.ParseWithOptions(bytes.NewReader(annotated.Bytes()), html.ParseOptionEnableScripting(true))
	if err != nil {
		return result, measureFailure("wrong-fixture", "/html")
	}
	// Every injected string contains the digest. Most trees have no marker
	// inside an attribute or text node, so skip building a replacement trie.
	strip := func(value string) string {
		if !strings.Contains(value, suffix) {
			return value
		}
		if replacer == nil {
			replacer = strings.NewReplacer(replacements...)
		}
		return replacer.Replace(value)
	}
	consumed := false
	associated := map[int]bool{}
	err = pagecaps.WalkHTML(root, func(node *html.Node, state pagecaps.HTMLState) error {
		if node.Type == html.CommentNode && node.Data == tail || node.Type == html.TextNode && strings.Contains(node.Data, sentinel) {
			consumed = true
		}
		result.executable = result.executable || state.Executable
		if node.Type == html.ElementNode && htmlNormalizedElement(node.DataAtom) {
			attrs := map[string]string{}
			var sources []htmlSourceToken
			for _, attr := range node.Attr {
				if attr.Namespace == "" && strings.HasPrefix(attr.Key, marker+"-") {
					start, e := strconv.Atoi(attr.Val)
					if e != nil {
						return measureFailure("wrong-fixture", "/html")
					}
					if source, found := starts[start]; found {
						sources = append(sources, source)
					}
					continue
				}
				key := attr.Key
				if attr.Namespace != "" {
					key = attr.Namespace + ":" + key
				}
				if _, exists := attrs[key]; !exists {
					attrs[key] = strip(attr.Val)
				}
			}
			sort.Slice(sources, func(i, j int) bool { return sources[i].start < sources[j].start })
			contributed := map[string]bool{}
			for _, source := range sources {
				if source.token.DataAtom != node.DataAtom {
					return measureFailure("wrong-fixture", "/html")
				}
				if source.repeated {
					return measureFailure("wrong-fixture", "/html/attributes")
				}
				if node.Namespace == "" && (node.DataAtom == atom.Html || node.DataAtom == atom.Body) {
					// Root attributes merge only when their name is absent. Keep
					// ignored later values literal, even on an accepted root tag.
					var merged []html.Attribute
					for _, attr := range source.token.Attr {
						if !contributed[attr.Key] {
							merged = append(merged, attr)
							contributed[attr.Key] = true
						}
					}
					source.token.Attr = merged
				}
				if !associated[source.start] {
					result.starts = append(result.starts, source)
					associated[source.start] = true
				}
			}
			source, found := htmlSourceToken{}, len(sources) > 0
			if found {
				source = sources[0]
			}
			var text strings.Builder
			for child := node.FirstChild; child != nil; child = child.NextSibling {
				if child.Type == html.TextNode {
					text.WriteString(child.Data)
				}
			}
			element := htmlElement{element: node.DataAtom, namespace: node.Namespace, text: strip(text.String())}
			element.nonce, element.hasNonce = attrs["nonce"]
			switch node.DataAtom {
			case atom.Script:
				if node.Namespace != "" && node.Namespace != "svg" {
					break
				}
				element.directive, element.fallback = "script-src-elem", "script-src"
				element.executable = state.Script
				_, element.external = attrs["src"]
				if node.Namespace == "svg" {
					_, href := attrs["href"]
					_, xlink := attrs["xlink:href"]
					element.external = href || xlink
				}
				if !found {
					return measureFailure("wrong-fixture", "/html")
				}
				element.bodyStart, element.bodyEnd, err = htmlScriptSource(body, source, node.Namespace)
				if err != nil {
					return err
				}
			case atom.Style:
				element.directive, element.fallback = "style-src-elem", "style-src"
			case atom.Link:
				if node.Namespace != "" {
					break
				}
				for _, rel := range strings.Fields(cspLower(attrs["rel"])) {
					if rel == "stylesheet" || rel == "preload" && strings.EqualFold(attrs["as"], "style") {
						element.directive, element.fallback = "style-src-elem", "style-src"
						break
					}
					if rel == "modulepreload" || rel == "preload" && strings.EqualFold(attrs["as"], "script") {
						element.directive, element.fallback = "script-src-elem", "script-src"
					}
				}
				element.external = true
			}
			if !state.Inert && element.directive != "" && (node.Namespace == "" || node.Namespace == "svg") {
				result.elements = append(result.elements, element)
			}
		}
		return nil
	})
	if err != nil {
		return result, err
	}
	// The pinned tree builder explicitly ignores remaining tokens in some
	// foreign/template combinations. Missing end evidence must fail closed.
	if !consumed {
		return result, measureFailure("wrong-fixture", "/html")
	}
	sort.Slice(result.starts, func(i, j int) bool { return result.starts[i].start < result.starts[j].start })
	return result, nil
}

// htmlNormalizedToken is Tokenizer.Token for the current tag, but it decodes the
// attributes of normalized elements only.
func htmlNormalizedToken(tokenizer *html.Tokenizer, kind html.TokenType) (html.Token, bool) {
	name, more := tokenizer.TagName()
	element := atom.Lookup(name)
	if !htmlNormalizedElement(element) {
		return html.Token{}, false
	}
	token := html.Token{Type: kind, DataAtom: element, Data: element.String()}
	for more {
		var key, value []byte
		key, value, more = tokenizer.TagAttr()
		token.Attr = append(token.Attr, html.Attribute{Key: atom.String(key), Val: string(value)})
	}
	return token, true
}

// These are the only elements with declarable transient attributes. A start
// span enters normalization only after it is associated with a real tree node;
// tag-shaped bytes in script text, noscript and srcdoc remain literal bytes.
func htmlNormalizedElement(element atom.Atom) bool {
	return htmlSourceElement(element) || element == atom.Html || element == atom.Body || element == atom.Meta
}

func htmlSourceElement(element atom.Atom) bool {
	return element == atom.Script || element == atom.Style || element == atom.Link
}

// Only raw span accounting happens here. The tree has already selected the
// namespace, script kind and activity; tokenizer tag names cannot declare a
// script executable or a template inert.
func htmlScriptSource(body []byte, source htmlSourceToken, namespace string) (int, int, error) {
	if namespace == "svg" && source.kind == html.SelfClosingTagToken {
		return source.end, source.end, nil
	}
	// Reading the start tag again puts the tokenizer in the script data state. A
	// fragment tokenizer for "script" reads the rest of the input as plain text.
	tokenizer := html.NewTokenizer(bytes.NewReader(body[source.start:]))
	tokenizer.AllowCDATA(namespace == "svg")
	tokenizer.Next()
	offset, depth := source.end, 1
	for {
		if namespace == "svg" {
			tokenizer.NextIsNotRawText()
		}
		kind := tokenizer.Next()
		raw := tokenizer.Raw()
		if kind == html.ErrorToken {
			return 0, 0, measureFailure("wrong-fixture", "/html")
		}
		if kind == html.EndTagToken && tokenizer.Token().DataAtom == atom.Script {
			depth--
			if depth == 0 {
				return source.end, offset, nil
			}
		} else if namespace == "svg" && kind == html.StartTagToken && tokenizer.Token().DataAtom == atom.Script {
			depth++
		}
		offset += len(raw)
	}
}
