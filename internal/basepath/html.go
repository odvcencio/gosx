package basepath

import (
	"strings"

	"golang.org/x/net/html"
)

// HTML rewrites URL attributes without inspecting scripts, text, or arbitrary
// JSON. Unchanged tokens retain their original bytes, including script nonces.
func HTML(prefix, markup string) string {
	if prefix == "" {
		return markup
	}
	z := html.NewTokenizer(strings.NewReader(markup))
	var out strings.Builder
	for {
		kind := z.Next()
		if kind == html.ErrorToken {
			break
		}
		raw := append([]byte(nil), z.Raw()...)
		if kind != html.StartTagToken && kind != html.SelfClosingTagToken {
			out.Write(raw)
			continue
		}
		token := z.Token()
		// Track rewriting explicitly; a path beginning with the mount may
		// still be an internal route. Repeated passes keep public URLs intact.
		prefixed := false
		for _, attr := range token.Attr {
			if attr.Key == "data-gosx-url-prefix" && attr.Val == prefix {
				prefixed = true
				break
			}
		}
		if prefixed {
			out.Write(raw)
			continue
		}
		changed := false
		for i := range token.Attr {
			a := &token.Attr[i]
			value := a.Val
			switch a.Key {
			case "href", "src", "action", "formaction", "poster", "data-gosx-engine-bytecode", "data-gosx-region-src", "data-gosx-region-url", "data-gosx-revalidate-src", "data-gosx-live-src":
				a.Val = URL(prefix, value)
			case "data-gosx-action", "data-gosx-reorder-action", "data-gosx-transfer-action":
				method, target, ok := strings.Cut(value, " ")
				if ok {
					a.Val = method + " " + URL(prefix, target)
				} else {
					a.Val = URL(prefix, value)
				}
			case "srcset":
				// A data URL can contain commas; leave such lists to their author.
				if !strings.Contains(value, "data:") {
					a.Val = rewriteSrcset(prefix, value)
				}
			}
			if (strings.HasPrefix(a.Key, "data-gosx-scene3d-") || strings.HasPrefix(a.Key, "data-gosx-navigation-")) && strings.HasSuffix(a.Key, "-url") {
				a.Val = URL(prefix, value)
			}
			changed = changed || value != a.Val
		}
		if changed {
			token.Attr = append(token.Attr, html.Attribute{Key: "data-gosx-url-prefix", Val: prefix})
			out.WriteString(token.String())
		} else {
			out.Write(raw)
		}
	}
	return out.String()
}

// rewriteSrcset prefixes each candidate URL. A comma may be part of a URL,
// so candidates are split by the WHATWG rule: the URL runs to whitespace
// (trailing commas are separators), descriptors run to the next comma.
func rewriteSrcset(prefix, value string) string {
	var out []string
	rest := value
	for {
		rest = strings.TrimLeft(rest, " \t\n\r\f,")
		if rest == "" {
			break
		}
		end := strings.IndexAny(rest, " \t\n\r\f")
		var url, descriptors string
		var hasDescriptor bool
		if end < 0 {
			url = strings.TrimRight(rest, ",")
			rest = ""
		} else {
			url = rest[:end]
			rest = rest[end:]
			if strings.HasSuffix(url, ",") {
				url = strings.TrimRight(url, ",")
			} else {
				// Descriptors run to the next comma.
				rest = strings.TrimLeft(rest, " \t\n\r\f")
				if comma := strings.Index(rest, ","); comma >= 0 {
					descriptors = strings.TrimSpace(rest[:comma])
					rest = rest[comma+1:]
				} else {
					descriptors = strings.TrimSpace(rest)
					rest = ""
				}
				hasDescriptor = descriptors != ""
			}
		}
		candidate := URL(prefix, url)
		if hasDescriptor {
			candidate += " " + strings.Join(strings.Fields(descriptors), " ")
		}
		out = append(out, candidate)
	}
	return strings.Join(out, ", ")
}
