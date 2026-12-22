package wire

import "strings"

// NavigationResources lists what the first in-page navigation from one measured
// page to another fetches: the next document, every resource on its load path
// that the first page did not load, and the navigation runtime when the first
// page only names it for loading on demand.
func NavigationResources(from, to Route) []Resource {
	loaded := map[string]bool{}
	var out []Resource
	for _, resource := range from.Resources {
		if resource.Kind != KindLazyScript {
			loaded[resource.URL] = true
		}
	}
	for _, resource := range from.Resources {
		if resource.Kind == KindLazyScript && !loaded[resource.URL] && strings.Contains(resource.URL, "/navigation-managed.") {
			loaded[resource.URL] = true
			out = append(out, resource)
		}
	}
	out = append(out, to.Document)
	for _, resource := range to.Resources {
		if resource.Kind != KindLazyScript && !loaded[resource.URL] {
			loaded[resource.URL] = true
			out = append(out, resource)
		}
	}
	return out
}
