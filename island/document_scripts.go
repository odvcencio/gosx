package island

import (
	"html"
	"strings"

	xhtml "golang.org/x/net/html"

	runtimehost "m31labs.dev/gosx/client/runtime/host"
)

// ShapeDocumentScripts picks the smallest framework scripts a finished document
// can run with. head is the rendered <head> content, htmlAttrs and bodyAttrs
// are the attributes of the two outer tags, and body is the rest. Both rewrites
// only ever take scripts away from a page that proves it does not use them.
// When in doubt, the page keeps the full set.
//
// A page whose islands are all compiled ahead of time, with no other runtime
// feature, gets the island-only core in place of the selective bootstrap and
// the patch script.
//
// A page with nothing that calls or needs the navigation runtime before the
// visitor navigates gets the loader that fetches the runtime on demand. Its
// bootstrap, if it has one, must be unable to add such markup later: the core,
// the lite bootstrap, or a full one that runs only ahead-of-time islands.
func ShapeDocumentScripts(head, htmlAttrs, bodyAttrs, body string) string {
	bootstrap := strings.Contains(head, `data-gosx-script="bootstrap"`)
	// PageRuntime.EnableBootstrap asks for the full runtime by name, and a VM
	// island or an engine needs it. Neither is worth parsing the page to learn.
	lite := bootstrap && strings.Contains(head, `data-gosx-bootstrap-mode="lite"`)
	islandsOnly := bootstrap && strings.Contains(head, `data-gosx-bootstrap-mode="full"`) &&
		strings.Contains(head, `id="gosx-manifest"`) &&
		!strings.Contains(head, `.gxi"`) && !strings.Contains(head, `"engines":[{`)
	core := islandsOnly && !strings.Contains(head, "data-gosx-full-runtime")
	navigation := strings.Contains(head, `data-gosx-navigation="true"`) && (!bootstrap || lite || islandsOnly)
	if !core && !navigation {
		return head
	}
	var use documentUse
	use.scan(head, true)
	use.tagAttributes(htmlAttrs)
	use.tagAttributes(bodyAttrs)
	if (!core || use.needsRuntime) && (!navigation || use.needsNavigation) {
		return head
	}
	use.scan(body, false)
	// Every bootstrap serves disclosures; without one the runtime does.
	if use.disclosure && !bootstrap {
		use.needsNavigation = true
	}
	if core && !use.needsRuntime && use.aotManifest {
		head = useIslandCore(head)
	}
	if navigation && !use.needsNavigation && (!bootstrap || lite || use.aotManifest) {
		head = useNavigationLoader(head)
	}
	return head
}

type documentUse struct {
	// needsRuntime is set by anything only the full bootstrap serves.
	needsRuntime bool
	// needsNavigation is set by anything that may call or need the navigation
	// runtime before the visitor navigates.
	needsNavigation bool
	disclosure      bool
	aotManifest     bool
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

// Attributes the navigation runtime has to act on before the visitor navigates:
// features that start on load, controls that answer a click or a gesture, and
// places where markup with such a feature can arrive later.
var eagerNavigationAttributes = []string{
	"data-gosx-watch", "data-gosx-live", "data-gosx-filter", "data-gosx-heartbeat",
	"data-gosx-revalidate", "data-gosx-countdown", "data-gosx-navigation-beacon",
	"data-gosx-navigation-companion", "data-gosx-cue", "data-gosx-reorder",
	"data-gosx-transfer", "data-gosx-toast", "data-gosx-action",
	"data-gosx-region", "data-gosx-deferred",
}

var disclosureAttributes = []string{"data-gosx-disclosure"}

// attributeMatches reports whether key is one of names or belongs to its
// family. HTML attribute names are not case-sensitive.
func attributeMatches(key string, names []string) bool {
	for _, name := range names {
		if len(key) < len(name) || !strings.EqualFold(key[:len(name)], name) {
			continue
		}
		if len(key) == len(name) || strings.HasSuffix(name, "-") || key[len(name)] == '-' {
			return true
		}
	}
	return false
}

func (use *documentUse) everything() {
	use.needsRuntime, use.needsNavigation = true, true
}

// scan reads rendered markup once, without allocating: it runs on every page
// that could take a smaller script. Text and comments are skipped. Markup it
// cannot follow counts as using everything.
func (use *documentUse) scan(markup string, head bool) {
	for i := 0; ; {
		open := strings.IndexByte(markup[i:], '<')
		if open < 0 {
			return
		}
		i += open + 1
		if strings.HasPrefix(markup[i:], "!--") {
			end := strings.Index(markup[i+1:], "-->")
			if end < 0 {
				use.everything()
				return
			}
			i += 1 + end + 3
			continue
		}
		if i >= len(markup) || !isASCIILetter(markup[i]) {
			continue // an end tag, a doctype, or a bare "<" in text
		}
		start := i
		for i < len(markup) && !isTagBreak(markup[i]) {
			i++
		}
		tag := markup[start:i]
		var script scriptTag
		isScript := strings.EqualFold(tag, "script")
		for {
			name, value, next, ok := nextAttribute(markup, i)
			if !ok {
				use.everything()
				return
			}
			i = next
			if name == "" {
				break
			}
			if isScript {
				script.attribute(name, value)
			}
			use.attribute(name, value, isScript)
		}
		raw := isScript || strings.EqualFold(tag, "style") || strings.EqualFold(tag, "textarea") || strings.EqualFold(tag, "title")
		if !raw {
			continue
		}
		end := indexEndTag(markup[i:], tag)
		if end < 0 {
			use.everything()
			return
		}
		if isScript {
			use.script(script, markup[i:i+end], head)
		}
		i += end
	}
}

// tagAttributes reads the attributes of one start tag, given without the tag.
func (use *documentUse) tagAttributes(attributes string) {
	for i := 0; i < len(attributes); {
		name, value, next, ok := nextAttribute(attributes, i)
		if !ok || name == "" {
			use.everything()
			return
		}
		use.attribute(name, value, false)
		i = next
	}
}

func isASCIILetter(c byte) bool { return 'a' <= c|0x20 && c|0x20 <= 'z' }

func isSpace(c byte) bool { return c == ' ' || c == '\n' || c == '\t' || c == '\r' || c == '\f' }

func isTagBreak(c byte) bool { return isSpace(c) || c == '/' || c == '>' }

// nextAttribute reads one attribute of the start tag at i. An empty name means
// the tag ended, and next is past it. ok is false when the markup ends first.
func nextAttribute(markup string, i int) (name, value string, next int, ok bool) {
	for i < len(markup) && (isSpace(markup[i]) || markup[i] == '/') {
		i++
	}
	if i >= len(markup) {
		return "", "", i, false
	}
	if markup[i] == '>' {
		return "", "", i + 1, true
	}
	start := i
	for i++; i < len(markup) && !isTagBreak(markup[i]) && markup[i] != '='; i++ {
	}
	name = markup[start:i]
	for i < len(markup) && isSpace(markup[i]) {
		i++
	}
	if i >= len(markup) || markup[i] != '=' {
		return name, "", i, true
	}
	for i++; i < len(markup) && isSpace(markup[i]); i++ {
	}
	if i >= len(markup) {
		return "", "", i, false
	}
	if quote := markup[i]; quote == '"' || quote == '\'' {
		end := strings.IndexByte(markup[i+1:], quote)
		if end < 0 {
			return "", "", i, false
		}
		return name, markup[i+1 : i+1+end], i + end + 2, true
	}
	start = i
	for i < len(markup) && !isSpace(markup[i]) && markup[i] != '>' {
		i++
	}
	return name, markup[start:i], i, true
}

// indexEndTag finds "</tag" in s, ignoring case.
func indexEndTag(s, tag string) int {
	for from := 0; ; {
		at := strings.Index(s[from:], "</")
		if at < 0 {
			return -1
		}
		from += at
		if rest := s[from+2:]; len(rest) >= len(tag) && strings.EqualFold(rest[:len(tag)], tag) {
			return from
		}
		from += 2
	}
}

func (use *documentUse) attribute(name, value string, onScript bool) {
	// An inline handler or a script URL may call any runtime API.
	if len(name) > 2 && strings.EqualFold(name[:2], "on") {
		use.everything()
		return
	}
	const scheme = "javascript:"
	if url := strings.TrimSpace(value); len(url) >= len(scheme) && strings.EqualFold(url[:len(scheme)], scheme) {
		use.everything()
		return
	}
	const prefix = "data-gosx-"
	if onScript || len(name) < len(prefix) || !strings.EqualFold(name[:len(prefix)], prefix) {
		return
	}
	if attributeMatches(name, disclosureAttributes) {
		use.disclosure = true
	}
	if attributeMatches(name, eagerNavigationAttributes) ||
		strings.EqualFold(name, "data-gosx-prefetch") && (strings.EqualFold(value, "render") || strings.EqualFold(value, "force")) {
		use.needsNavigation = true
	}
	switch {
	case strings.EqualFold(name, "data-gosx-enhance"):
		if value != "island" && value != "navigation" && value != "form" {
			use.needsRuntime = true
		}
	case strings.EqualFold(name, "data-gosx-live-signal") || !attributeMatches(name, islandCoreAttributes):
		use.needsRuntime = true
	}
}

// scriptTag is what the choice reads from a <script> start tag.
type scriptTag struct {
	id, kind, role             string
	src, navigation, companion bool
	beacon, standalone         bool
}

func (tag *scriptTag) attribute(name, value string) {
	switch {
	case strings.EqualFold(name, "id"):
		tag.id = value
	case strings.EqualFold(name, "type"):
		tag.kind = value
	case strings.EqualFold(name, "src"):
		tag.src = true
	case strings.EqualFold(name, "data-gosx-script"):
		tag.role = value
	case strings.EqualFold(name, "data-gosx-navigation"):
		tag.navigation = true
	case strings.EqualFold(name, "data-gosx-navigation-companion"):
		tag.companion = true
	case strings.EqualFold(name, "data-gosx-navigation-beacon"):
		tag.beacon = true
	case strings.EqualFold(name, "data-gosx-standalone"):
		tag.standalone = true
	}
}

func (use *documentUse) script(tag scriptTag, text string, head bool) {
	if tag.beacon {
		use.needsNavigation = true
	}
	if tag.id == "gosx-manifest" {
		if head {
			use.aotManifest = aotOnlyManifest(text)
		} else {
			use.needsRuntime = true
		}
		return
	}
	switch kind := strings.TrimSpace(tag.kind); {
	case kind == "", strings.EqualFold(kind, "text/javascript"), strings.EqualFold(kind, "application/javascript"), strings.EqualFold(kind, "module"):
	default:
		return // data, not code
	}
	switch {
	// data-gosx-standalone is the author's word that a script calls no GoSX
	// API and listens for no GoSX event, so nothing has to be there for it.
	case tag.standalone:
	case tag.src && (tag.role == "host-compat" || tag.navigation):
	case tag.src && tag.companion:
		// A companion is written only for a feature the runtime has to run.
		use.needsNavigation = true
	case tag.src && head && (tag.role == "patch" || tag.role == "bootstrap"):
	case !tag.src && setsOnlyTelemetryConfig(text):
	default:
		// An application or lifecycle script may call any runtime API.
		use.everything()
	}
}

// setsOnlyTelemetryConfig recognises the telemetry consent script, which only
// sets the configuration the core reads.
func setsOnlyTelemetryConfig(text string) bool {
	const prefix = "window.__gosx_telemetry_config=Object.assign({},window.__gosx_telemetry_config||{},"
	return strings.HasPrefix(text, prefix) && strings.HasSuffix(text, ");") && strings.Count(text, "__gosx") == 2
}

// aotOnlyManifest reports whether a page manifest declares nothing but islands
// compiled ahead of time. It reads the text in place, because it runs on every
// such page. Text it cannot follow is not such a manifest.
func aotOnlyManifest(text string) bool {
	active := 0
	ok := jsonWhole(text, func(key, value string) bool {
		switch key {
		case "version", "bundles", "runtime":
			return true
		case "islands":
			return jsonElements(value, func(element string) bool {
				var ref, format string
				static := false
				if !jsonWhole(element, func(key, value string) bool {
					switch key {
					case "programRef":
						ref = strings.Trim(value, `"`)
					case "programFormat":
						format = strings.Trim(value, `"`)
					case "static":
						static = value == "true"
					}
					return true
				}) {
					return false
				}
				if static {
					return true
				}
				active++
				return strings.EqualFold(format, "aot") || strings.EqualFold(format, "wasm") ||
					format == "" && strings.HasSuffix(ref, ".wasm")
			})
		}
		switch value {
		case "null", "[]", "{}", `""`, "false":
			return true
		}
		return false
	})
	return ok && active > 0
}

// jsonWhole passes each member of the object that is all of text to member,
// with the key unquoted and the value as written. It stops, and reports false,
// when member does or when the text is not such an object.
func jsonWhole(text string, member func(key, value string) bool) bool {
	i := jsonSpace(text, 0)
	if i >= len(text) || text[i] != '{' {
		return false
	}
	for i = jsonSpace(text, i+1); i < len(text) && text[i] != '}'; {
		end := jsonValueEnd(text, i)
		if end < 0 || text[i] != '"' {
			return false
		}
		key := text[i+1 : end-1]
		if i = jsonSpace(text, end); i >= len(text) || text[i] != ':' {
			return false
		}
		i = jsonSpace(text, i+1)
		if end = jsonValueEnd(text, i); end < 0 || !member(key, text[i:end]) {
			return false
		}
		if i = jsonSpace(text, end); i < len(text) && text[i] == ',' {
			i = jsonSpace(text, i+1)
		}
	}
	return i < len(text) && jsonSpace(text, i+1) == len(text)
}

// jsonElements is jsonWhole for an array; null is an empty one.
func jsonElements(text string, element func(value string) bool) bool {
	if text == "null" {
		return true
	}
	if len(text) < 2 || text[0] != '[' {
		return false
	}
	for i := jsonSpace(text, 1); i < len(text)-1; {
		end := jsonValueEnd(text, i)
		if end < 0 || !element(text[i:end]) {
			return false
		}
		if i = jsonSpace(text, end); text[i] == ',' {
			i = jsonSpace(text, i+1)
		}
	}
	return true
}

func jsonSpace(text string, i int) int {
	for i < len(text) && isSpace(text[i]) {
		i++
	}
	return i
}

// jsonValueEnd returns the index after the value at i, or -1.
func jsonValueEnd(text string, i int) int {
	depth := 0
	for start := i; i < len(text); i++ {
		switch text[i] {
		case '"':
			for i++; i < len(text) && text[i] != '"'; i++ {
				if text[i] == '\\' {
					i++
				}
			}
			if i >= len(text) {
				return -1
			}
			if depth == 0 {
				return i + 1
			}
		case '{', '[':
			depth++
		case '}', ']':
			if depth == 0 {
				return jsonScalarEnd(start, i)
			}
			if depth--; depth == 0 {
				return i + 1
			}
		case ',', ':', ' ', '\n', '\r', '\t':
			if depth == 0 {
				return jsonScalarEnd(start, i)
			}
		}
	}
	return -1
}

func jsonScalarEnd(start, end int) int {
	if end == start {
		return -1
	}
	return end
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
