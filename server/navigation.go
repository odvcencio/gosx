package server

import (
	"html"
	"strings"

	xhtml "golang.org/x/net/html"

	"m31labs.dev/gosx"
	runtimehost "m31labs.dev/gosx/client/runtime/host"
)

// navigationScriptWithNonce renders the framework-owned page-navigation
// runtime. It is intentionally unexported: App.EnableNavigation is the sole
// owner of this script, which prevents applications from accidentally
// creating a second runtime with a stale or missing request nonce.
func navigationScriptWithNonce(nonce string) gosx.Node {
	// Bootstrap scripts are also deferred. Document order keeps navigation
	// available before bootstrap without making first paint wait for this asset.
	// Omit integrity: cached HTML may request an older hash during a deploy,
	// and the server deliberately supplies current bytes with revalidation.
	var tag strings.Builder
	tag.WriteString(`<script data-gosx-navigation="true"` + nonceAttr(nonce) + ` defer crossorigin="anonymous" referrerpolicy="no-referrer" src="` + runtimehost.ManagedNavigationAsset.Path + `"`)
	for _, asset := range runtimehost.NavigationCompanionAssets() {
		tag.WriteString(` data-gosx-` + asset.Name + `-url="` + asset.Path + `"`)
	}
	tag.WriteString(`></script>`)
	return gosx.RawHTML(tag.String())
}

func nonceAttr(nonce string) string {
	if nonce == "" {
		return ""
	}
	return ` nonce="` + html.EscapeString(nonce) + `"`
}

// Discover real body attributes, including a feature on <body> itself.
func navigationCompanionScripts(body, nonce string) string {
	if !strings.Contains(strings.ToLower(body), "data-gosx-") {
		return ""
	}
	marked := map[string]bool{}
	tokens := xhtml.NewTokenizer(strings.NewReader(body))
	templateDepth := 0
	for kind := tokens.Next(); kind != xhtml.ErrorToken; kind = tokens.Next() {
		switch kind {
		case xhtml.StartTagToken, xhtml.SelfClosingTagToken:
			token := tokens.Token()
			if token.Data == "template" && kind == xhtml.StartTagToken {
				templateDepth++
			}
			if templateDepth > 0 {
				continue
			}
			for _, attr := range token.Attr {
				switch attr.Key {
				case "data-gosx-reorder", "data-gosx-transfer":
					if strings.ToLower(strings.TrimSpace(attr.Val)) != "false" {
						marked[strings.TrimPrefix(attr.Key, "data-gosx-")] = true
					}
				case "data-gosx-countdown":
					marked["countdown"] = true
				case "data-gosx-countdown-cue":
					marked["cues"] = true
				case "data-gosx-watch-effect":
					for _, effect := range strings.Split(attr.Val, ",") {
						if strings.HasPrefix(strings.TrimSpace(effect), "cue:") {
							marked["cues"] = true
						}
					}
				}
			}
		case xhtml.EndTagToken:
			if name, _ := tokens.TagName(); string(name) == "template" && templateDepth > 0 {
				templateDepth--
			}
		}
	}
	var tags strings.Builder
	for _, asset := range runtimehost.NavigationCompanionAssets() {
		name := strings.TrimPrefix(asset.Name, "navigation-")
		if marked[name] {
			tags.WriteString(`<script defer data-gosx-navigation-companion="` + name + `" crossorigin="anonymous" referrerpolicy="no-referrer" src="` + asset.Path + `"` + nonceAttr(nonce) + `></script>`)
		}
	}
	return tags.String()
}

// Link renders an anchor tag opted into the GoSX page-navigation runtime.
func Link(href string, args ...any) gosx.Node {
	attrs := gosx.Attrs(
		gosx.Attr("href", href),
		gosx.BoolAttr(NavigationLinkAttr),
		gosx.Attr(NavigationLinkStateAttr, "idle"),
		gosx.Attr(NavigationLinkCurrentPolicyAttr, "auto"),
		gosx.Attr(NavigationLinkPrefetchStateAttr, "idle"),
	)
	attrs = append(attrs, gosx.ProgressiveEnhancementAttrs(gosx.ProgressiveEnhancementOptions{
		Kind:     "navigation",
		Layer:    "bootstrap",
		Fallback: "native-link",
	})...)
	prefixed := append([]any{
		attrs,
	}, args...)
	return gosx.El("a", prefixed...)
}

// Form renders a form tag opted into the GoSX navigation/runtime submission
// layer while preserving native HTML fallback behavior.
func Form(args ...any) gosx.Node {
	prefixed := append([]any{
		gosx.ManagedFormAttrs(gosx.ManagedFormOptions{
			State:    "idle",
			Layer:    "bootstrap",
			Fallback: "native-form",
		}),
	}, args...)
	return gosx.El("form", prefixed...)
}

// HeadOutlet wraps head content in stable markers so the navigation runtime can
// replace managed head nodes during client-side page swaps.
func HeadOutlet(head gosx.Node) gosx.Node {
	return gosx.Fragment(
		gosx.RawHTML(`<meta name="gosx-head-start" content="">`),
		head,
		gosx.RawHTML(`<meta name="gosx-head-end" content="">`),
	)
}
