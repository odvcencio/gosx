package docs

import (
	"fmt"
	"strings"

	docsapp "m31labs.dev/gosx/examples/gosx-docs/app"
	demos "m31labs.dev/gosx/examples/gosx-docs/app/demos"
	"m31labs.dev/gosx/route"
)

func init() {
	docsapp.RegisterStaticDocsPage(
		"Documentation",
		"Find guides, source code and live demos for GoSX.",
		route.FileModuleOptions{
			Load: func(ctx *route.RouteContext, page route.FilePage) (any, error) {
				query := normalizedDocsQuery(ctx.Query("q"))
				results := docsapp.SearchDocsCatalog(query)
				examples := matchingDemos(query)
				sections := docsapp.DocsCatalog()
				toc := []map[string]string{{"href": "#search", "label": "Search"}}
				if query == "" {
					toc = append(toc, map[string]string{"href": "#start-here", "label": "Start here"})
				}
				for _, section := range sections {
					toc = append(toc, map[string]string{"href": "#" + section.ID, "label": section.Title})
				}
				return map[string]any{
					"mode":              "",
					"title":             "Documentation",
					"description":       "Build a Go app, add interactivity or take a scene from code to the GPU.",
					"toc":               toc,
					"demos":             examples,
					"hasDemos":          len(examples) > 0,
					"startHere":         query == "",
					"query":             query,
					"hasQuery":          query != "",
					"hasResults":        len(results) > 0,
					"noResults":         query != "" && len(results) == 0 && len(examples) == 0,
					"resultSummary":     docsMatchSummary(query, len(results), len(examples)),
					"results":           docsSearchResultData(results),
					"directorySections": docsDirectoryData(sections),
				}, nil
			},
		},
	)
}

func normalizedDocsQuery(query string) string {
	query = strings.TrimSpace(query)
	runes := []rune(query)
	if len(runes) > 80 {
		query = string(runes[:80])
	}
	return query
}

func docsMatchSummary(query string, guides, demos int) string {
	if demos == 0 {
		if query != "" && guides == 0 {
			return fmt.Sprintf("No guides or demos match %q.", query)
		}
		return docsResultSummary(query, guides)
	}
	guideLabel, demoLabel := "guides", "demos"
	if guides == 1 {
		guideLabel = "guide"
	}
	if demos == 1 {
		demoLabel = "demo"
	}
	return fmt.Sprintf("%d %s and %d %s for %q.", guides, guideLabel, demos, demoLabel, query)
}

func docsResultSummary(query string, count int) string {
	if query == "" {
		return "Search titles, descriptions, keywords, routes, and source paths."
	}
	if count == 0 {
		return fmt.Sprintf("No guides match %q.", query)
	}
	if count == 1 {
		return fmt.Sprintf("1 guide matches %q.", query)
	}
	return fmt.Sprintf("%d guides match %q.", count, query)
}

func docsSearchResultData(results []docsapp.DocSearchResult) []map[string]any {
	sections := docSectionTitles(docsapp.DocsCatalog())
	data := make([]map[string]any, 0, len(results))
	for _, result := range results {
		entry := result.Entry
		data = append(data, map[string]any{
			"title":       entry.Title,
			"href":        entry.Href,
			"description": entry.Description,
			"section":     sections[entry.Section],
			"source":      entry.Source,
			"keywords":    strings.Join(entry.Keywords, " · "),
		})
	}
	return data
}

func docsDirectoryData(sections []docsapp.DocSection) []map[string]any {
	data := make([]map[string]any, 0, len(sections))
	for _, section := range sections {
		entries := make([]map[string]any, 0, len(section.Entries))
		for _, entry := range section.Entries {
			entries = append(entries, map[string]any{
				"title":       entry.Title,
				"href":        entry.Href,
				"description": entry.Description,
				"source":      entry.Source,
			})
		}
		data = append(data, map[string]any{
			"id":          section.ID,
			"title":       section.Title,
			"description": section.Description,
			"entries":     entries,
		})
	}
	return data
}

func docSectionTitles(sections []docsapp.DocSection) map[string]string {
	titles := make(map[string]string, len(sections))
	for _, section := range sections {
		titles[section.ID] = section.Title
	}
	return titles
}

// Keep the index server-rendered and independent of GPU capability probes.
// A demo matches only if every word appears in its public catalog metadata.
func matchingDemos(query string) []demos.DemoDefinition {
	// Normalize punctuation (/, -, _, ., etc.) into term separators so a
	// pasted route such as /demos/beacon or /demos/beacon/ behaves like
	// typing the demo slug.
	lower := strings.ToLower(query)
	isDemoRoute := strings.Contains(lower, "/demos/") || strings.HasPrefix(strings.TrimSpace(lower), "demos/")
	terms := strings.FieldsFunc(lower, func(r rune) bool {
		return !(r >= 'a' && r <= 'z' || r >= '0' && r <= '9')
	})
	if isDemoRoute {
		filtered := terms[:0]
		for _, term := range terms {
			if term != "demos" && term != "demo" {
				filtered = append(filtered, term)
			}
		}
		terms = filtered
	}
	if len(terms) == 0 {
		return nil
	}
	// Exact pasted demo route: a single remaining term equal to a slug wins.
	if isDemoRoute && len(terms) == 1 {
		for _, demo := range demos.Demos() {
			if strings.ToLower(demo.Slug) == terms[0] {
				return []demos.DemoDefinition{demo}
			}
		}
	}
	var matches []demos.DemoDefinition
	for _, demo := range demos.Demos() {
		text := strings.ToLower(strings.Join([]string{
			demo.Slug, demo.Title, demo.Tag, demo.Promise, demo.Lesson, demo.RenderMode, demo.Summary, demo.Shows, demo.DocTitle,
			strings.Join(demo.Facets, " "), strings.Join(demo.Packages, " "),
		}, " "))
		// Also match against punctuation-normalized text so hyphenated
		// slugs/terms line up regardless of separator choice.
		spacedText := strings.Join(strings.FieldsFunc(text, func(r rune) bool {
			return !(r >= 'a' && r <= 'z' || r >= '0' && r <= '9')
		}), " ")
		matched := true
		for _, term := range terms {
			if !strings.Contains(text, term) && !strings.Contains(spacedText, term) {
				matched = false
				break
			}
		}
		if matched {
			matches = append(matches, demo)
		}
	}
	return matches
}
