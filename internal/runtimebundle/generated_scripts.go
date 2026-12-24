package runtimebundle

import "path"

// GeneratedScripts maps every script this package writes from TypeScript to its
// sources, both as repository paths. `buildbootstrap --check` fails when a
// committed copy differs from what its sources produce, so repository hygiene
// accepts exactly these files as generated JavaScript.
func GeneratedScripts() map[string][]string {
	scripts := map[string][]string{}
	add := func(name string, sources ...string) {
		out := path.Join("client/js", name)
		for _, source := range sources {
			scripts[out] = append(scripts[out], path.Join("client/js", source))
		}
	}
	for _, table := range [][]output{outputs, inlineAssets} {
		for _, entry := range table {
			for _, source := range entry.sources {
				add(entry.name, source.rel)
			}
		}
	}
	for _, table := range [][]embeddedScript{embeddedScripts, pageScripts, devScripts} {
		for _, entry := range table {
			add(entry.output, entry.source)
		}
	}
	return scripts
}
