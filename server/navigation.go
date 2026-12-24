package server

import (
	"html"
	"strings"

	"m31labs.dev/gosx"
	runtimehost "m31labs.dev/gosx/client/runtime/host"
	"m31labs.dev/gosx/internal/companion"
	"m31labs.dev/gosx/internal/companion/scan"
	"m31labs.dev/gosx/markup"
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
	return companionScriptTags(scan.Document(body), nonce)
}

// documentCompanionScripts uses the markers recorded while body was written.
// It scans the rendered bodyHTML only when raw HTML of unknown origin can
// change how the rest parses.
func documentCompanionScripts(bodyAttrs string, body gosx.Node, bodyHTML, nonce string) string {
	open := "<body" + bodyAttrs + ">"
	marked, exact := markup.CompanionMarks(body, scan.Fragment)
	if !exact {
		return navigationCompanionScripts(open+bodyHTML, nonce)
	}
	return companionScriptTags(marked|scan.Document(open), nonce)
}

// recordedBody keeps body's markers on its rendered form.
func recordedBody(body gosx.Node, bodyHTML string) gosx.Node {
	marked, exact := markup.CompanionMarks(body, scan.Fragment)
	if !exact {
		return gosx.RawHTML(bodyHTML)
	}
	return markup.MarkedHTML(bodyHTML, marked, markup.KnownBalanced(body))
}

func companionScriptTags(marked companion.Set, nonce string) string {
	if marked == 0 {
		return ""
	}
	var tags strings.Builder
	for _, asset := range runtimehost.NavigationCompanionAssets() {
		name := strings.TrimPrefix(asset.Name, "navigation-")
		if marked.Has(name) {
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
