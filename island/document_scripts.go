package island

import (
	"encoding/json"
	"html"
	"strings"

	xhtml "golang.org/x/net/html"

	runtimehost "m31labs.dev/gosx/client/runtime/host"
)

// ShapeDocumentScripts picks the smallest framework scripts a finished document
// can run with. head is the rendered <head> content; page is the rest of the
// document, in pieces so that no request pays to join them unless the islands
// check needs one string. Both rewrites only ever take scripts away from a page
// that proves it does not use them, so a document assembled some other way
// keeps the full set.
//
// A page whose islands are all compiled ahead of time, with no other runtime
// feature, gets the island-only core in place of the selective bootstrap and
// the patch script. A page with no live navigation feature gets the loader
// that fetches the navigation runtime on demand.
func ShapeDocumentScripts(head string, page ...string) string {
	core := strings.Contains(head, `data-gosx-bootstrap-mode="full"`) && strings.Contains(head, `id="gosx-manifest"`)
	navigation := strings.Contains(head, `data-gosx-navigation="true"`)
	if core {
		headUse := scanDocumentUse(head)
		if !headUse.needsRuntime && headUse.aotManifest {
			bodyUse := scanDocumentUse(strings.Join(page, ""))
			if !bodyUse.needsRuntime && !bodyUse.hasManifest {
				head = useIslandCore(head)
			}
		}
	}
	if navigation && !usesLiveNavigation(head) {
		for _, part := range page {
			if usesLiveNavigation(part) {
				return head
			}
		}
		head = useNavigationLoader(head)
	}
	return head
}

// usesLiveNavigation reports whether markup holds something the navigation
// runtime has to run before the visitor does anything. It runs on every
// navigation page, so it searches the text instead of parsing it. A page that
// only mentions one of these names keeps the full runtime.
func usesLiveNavigation(markup string) bool {
	for _, name := range eagerNavigationAttributes {
		if strings.Contains(markup, name) {
			return true
		}
	}
	if strings.Contains(markup, `data-gosx-prefetch="render"`) || strings.Contains(markup, `data-gosx-prefetch="force"`) {
		return true
	}
	// An inline script that calls the runtime needs it at load.
	for {
		start := strings.Index(markup, "<script")
		if start < 0 {
			return false
		}
		markup = markup[start:]
		open := strings.IndexByte(markup, '>')
		if open < 0 {
			return false
		}
		tag, rest := markup[:open], markup[open+1:]
		end := strings.Index(rest, "</script")
		if end < 0 {
			end = len(rest)
		}
		if !strings.Contains(tag, " src=") && !strings.Contains(tag, "json") && inlineCallsRuntime(rest[:end]) {
			return true
		}
		markup = rest[end:]
	}
}

// inlineCallsRuntime reports whether inline script text uses the runtime. The
// telemetry consent script only sets the configuration the core reads.
func inlineCallsRuntime(text string) bool {
	text = strings.ReplaceAll(text, "__gosx_telemetry_config", "")
	return strings.Contains(text, "__gosx") || strings.Contains(text, "gosx:")
}

type documentUse struct {
	// needsRuntime is set by anything only the full bootstrap serves.
	needsRuntime bool
	hasManifest  bool
	aotManifest  bool
}

// Body attributes an island page may carry without any full-runtime feature:
// the island markup itself, and what the navigation runtime owns.
var islandCoreAttributes = []string{
	"data-gosx-bootstrap-mode", "data-gosx-island", "data-gosx-path", "data-gosx-enhance-layer", "data-gosx-fallback", "data-gosx-on-",
	"data-gosx-handler", "data-gosx-event-value", "data-gosx-implicit", "data-gosx-key",
	"data-gosx-hydrate", "data-gosx-program", "data-gosx-props", "data-gosx-state",
	"data-gosx-link", "data-gosx-prefetch", "data-gosx-aria-current-managed", "data-gosx-native",
	"data-gosx-main", "data-gosx-announce", "data-gosx-form", "data-gosx-managed",
	"data-gosx-navigation", "data-gosx-view-transition", "data-gosx-enhancement-layer", "data-gosx-heartbeat",
	"data-gosx-revalidate", "data-gosx-countdown", "data-gosx-document", "data-gosx-css",
}

// Attributes whose feature starts when the page loads.
var eagerNavigationAttributes = []string{
	"data-gosx-watch", "data-gosx-live", "data-gosx-filter", "data-gosx-heartbeat",
	"data-gosx-revalidate", "data-gosx-countdown", "data-gosx-navigation-beacon",
	"data-gosx-cue", "data-gosx-reorder", "data-gosx-transfer", "data-gosx-toast",
}

func attributeMatches(key string, names []string) bool {
	for _, name := range names {
		if key == name || strings.HasPrefix(key, name) && (strings.HasSuffix(name, "-") || key[len(name)] == '-') {
			return true
		}
	}
	return false
}

func scanDocumentUse(markup string) documentUse {
	var use documentUse
	tokens := xhtml.NewTokenizer(strings.NewReader(markup))
	for kind := tokens.Next(); kind != xhtml.ErrorToken; kind = tokens.Next() {
		if kind != xhtml.StartTagToken && kind != xhtml.SelfClosingTagToken {
			continue
		}
		token := tokens.Token()
		attrs := make(map[string]string, len(token.Attr))
		for _, attr := range token.Attr {
			attrs[attr.Key] = attr.Val
		}
		if token.Data == "script" {
			text := ""
			if kind == xhtml.StartTagToken && tokens.Next() == xhtml.TextToken {
				text = string(tokens.Raw())
			}
			use.script(attrs, text)
			continue
		}
		for key := range attrs {
			if !strings.HasPrefix(key, "data-gosx-") {
				continue
			}
			if key == "data-gosx-enhance" {
				if value := attrs[key]; value != "island" && value != "navigation" && value != "form" {
					use.needsRuntime = true
				}
			} else if key == "data-gosx-live-signal" || !attributeMatches(key, islandCoreAttributes) {
				use.needsRuntime = true
			}
		}
	}
	return use
}

func (use *documentUse) script(attrs map[string]string, text string) {
	if attrs["id"] == "gosx-manifest" {
		use.hasManifest = true
		use.aotManifest = aotOnlyManifest(text)
		return
	}
	switch strings.ToLower(strings.TrimSpace(attrs["type"])) {
	case "", "text/javascript", "application/javascript", "module":
	default:
		return
	}
	if attrs["src"] != "" {
		switch attrs["data-gosx-script"] {
		case "host-compat", "patch", "bootstrap":
			return
		case "":
			if attrs["data-gosx-navigation"] != "" || attrs["data-gosx-navigation-companion"] != "" {
				return
			}
		}
		// An application or lifecycle script may call any runtime API.
		use.needsRuntime = true
		return
	}
	if inlineCallsRuntime(text) {
		use.needsRuntime = true
	}
}

// aotOnlyManifest reports whether a page manifest declares nothing but islands
// compiled ahead of time.
func aotOnlyManifest(text string) bool {
	var manifest map[string]json.RawMessage
	if json.Unmarshal([]byte(text), &manifest) != nil {
		return false
	}
	var islands []struct {
		ProgramRef    string `json:"programRef"`
		ProgramFormat string `json:"programFormat"`
		Static        bool   `json:"static"`
	}
	for key, value := range manifest {
		switch key {
		case "version", "bundles", "runtime":
		case "islands":
			if json.Unmarshal(value, &islands) != nil {
				return false
			}
		default:
			switch strings.TrimSpace(string(value)) {
			case "null", "[]", "{}", `""`, "false":
			default:
				return false
			}
		}
	}
	active := 0
	for _, island := range islands {
		if island.Static {
			continue
		}
		format := strings.ToLower(island.ProgramFormat)
		if format != "aot" && format != "wasm" && !(format == "" && strings.HasSuffix(island.ProgramRef, ".wasm")) {
			return false
		}
		active++
	}
	return active > 0
}

// rewriteTags passes each tag of rendered markup through edit, which returns
// the replacement and whether it changed anything. Unchanged tokens keep their
// exact bytes.
func rewriteTags(markup string, edit func(tag string, attrs map[string]string) (string, bool)) string {
	var out strings.Builder
	out.Grow(len(markup))
	tokens := xhtml.NewTokenizer(strings.NewReader(markup))
	dropEndTag := false
	for kind := tokens.Next(); kind != xhtml.ErrorToken; kind = tokens.Next() {
		raw := string(tokens.Raw())
		if dropEndTag && kind == xhtml.EndTagToken {
			dropEndTag = false
			continue
		}
		if kind == xhtml.StartTagToken || kind == xhtml.SelfClosingTagToken {
			token := tokens.Token()
			attrs := make(map[string]string, len(token.Attr))
			for _, attr := range token.Attr {
				attrs[attr.Key] = attr.Val
			}
			if replacement, changed := edit(token.Data, attrs); changed {
				out.WriteString(replacement)
				dropEndTag = replacement == "" && token.Data == "script"
				continue
			}
		}
		out.WriteString(raw)
	}
	return out.String()
}

func useIslandCore(head string) string {
	patch := ""
	full := false
	rewriteTags(head, func(tag string, attrs map[string]string) (string, bool) {
		if tag == "script" && attrs["data-gosx-script"] == "patch" {
			patch = attrs["src"]
		}
		if tag == "script" && attrs["data-gosx-script"] == "bootstrap" {
			// PageRuntime.EnableBootstrap asks for the full runtime by name.
			_, full = attrs["data-gosx-full-runtime"]
		}
		return "", false
	})
	if patch == "" || full {
		return head
	}
	return rewriteTags(head, func(tag string, attrs map[string]string) (string, bool) {
		switch {
		case tag == "script" && attrs["data-gosx-script"] == "patch":
			return "", true
		case tag == "script" && attrs["data-gosx-script"] == "bootstrap":
			nonce := ""
			if attrs["nonce"] != "" {
				nonce = ` nonce="` + html.EscapeString(attrs["nonce"]) + `"`
			}
			return `<script defer data-gosx-script="bootstrap" data-gosx-bootstrap-mode="islands" data-gosx-navigation-patch-url="` +
				html.EscapeString(patch) + `" crossorigin="anonymous" referrerpolicy="no-referrer" src="` +
				runtimehost.IslandCoreAsset.Path + `"` + nonce + `>`, true
		case tag == "link" && attrs["rel"] == "preload" && strings.Contains(attrs["href"], "bootstrap-feature-islands"):
			return "", true
		}
		return "", false
	})
}

// useNavigationLoader points the navigation tag at the loader and names the
// runtime it replaces. It splices the one attribute so that the tag keeps its
// nonce and companion URLs.
func useNavigationLoader(head string) string {
	start := strings.Index(head, `<script data-gosx-navigation="true"`)
	if start < 0 {
		return head
	}
	end := strings.IndexByte(head[start:], '>')
	if end < 0 {
		return head
	}
	tag := head[start : start+end]
	const src = ` src="`
	at := strings.Index(tag, src)
	if at < 0 || strings.Contains(tag, "data-gosx-navigation-runtime-url") {
		return head
	}
	value := start + at + len(src)
	length := strings.IndexByte(head[value:], '"')
	if length <= 0 {
		return head
	}
	return head[:value] + runtimehost.NavigationLoaderAsset.Path +
		`" data-gosx-navigation-runtime-url="` + head[value:value+length] + head[value+length:]
}
