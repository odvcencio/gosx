// go test ./internal/pagegen -update writes this file from static/page.gsx. DO NOT EDIT.

package pagegen_test

import "m31labs.dev/gosx/route"

func init() {
	route.RegisterCompiledPage(route.CompiledPage{
		SourceHash: "30a6b51f25912687e6aa24fa5d46272339cc4906edf006ca10f74b194d7f433a",
		IRDigest:   "9912ff8cf4a2e1ee02de40e4ad77d4563604cad18dad55a8e7d1f0623a8ac379",
		Component:  "Page",
		Source:     "static/page.gsx",
		Render:     page1Component0,
		Constant:   true,
	})
}

// page1Component0 renders Page.
func page1Component0(w *route.PageWriter) {
	w.Start("<article class=\"prose\"")
	w.OpenTag("article", ">")
	w.Raw(" ")
	w.Start("<h1")
	w.OpenTag("h1", ">")
	w.Raw("A mostly static page &amp; its &#34;quotes&#34;")
	w.CloseTag("h1")
	w.Raw(" ")
	w.Start("<p")
	w.OpenTag("p", ">")
	w.Raw("The first paragraph has ")
	w.Start("<strong")
	w.OpenTag("strong", ">")
	w.Raw("strong")
	w.CloseTag("strong")
	w.Raw(" and ")
	w.Start("<em")
	w.OpenTag("em", ">")
	w.Raw("emphasised")
	w.CloseTag("em")
	w.Raw(" words.")
	w.CloseTag("p")
	w.Raw(" ")
	w.Start("<p")
	w.OpenTag("p", ">")
	w.Raw("The second paragraph links ")
	w.Start("<a href=\"/rows\"")
	w.OpenTag("a", ">")
	w.Raw("to the table")
	w.CloseTag("a")
	w.Raw(".")
	w.CloseTag("p")
	w.Raw(" ")
	w.Start("<ul")
	w.OpenTag("ul", ">")
	w.Raw(" ")
	w.Start("<li")
	w.OpenTag("li", ">")
	w.Raw("One")
	w.CloseTag("li")
	w.Raw(" ")
	w.Start("<li")
	w.OpenTag("li", ">")
	w.Raw("Two")
	w.CloseTag("li")
	w.Raw(" ")
	w.Start("<li")
	w.OpenTag("li", ">")
	w.Raw("Three")
	w.CloseTag("li")
	w.Raw(" ")
	w.CloseTag("ul")
	w.Raw(" ")
	w.Start("<img src=\"/a.png\" alt=\"A\"")
	w.OpenTag("img", " />")
	w.Raw(" ")
	w.Start("<input type=\"checkbox\" checked")
	w.OpenTag("input", " />")
	w.Raw(" ")
	w.Start("<footer")
	w.OpenTag("footer", ">")
	w.Raw("Written for the tests.")
	w.CloseTag("footer")
	w.Raw(" ")
	w.CloseTag("article")
}
