package docs

import (
	"strings"

	docsapp "m31labs.dev/gosx/examples/gosx-docs/app"
	"m31labs.dev/gosx/route"
)

func init() {
	docsapp.RegisterDocsPage("Getting Started", "GoSX is a Go framework for server-rendered web apps.", route.FileModuleOptions{
		Load: func(ctx *route.RouteContext, page route.FilePage) (any, error) {
			return map[string]any{
				"commands": strings.Join([]string{
					strings.TrimSpace(docsapp.DocSample("getting-started/quickstart-install.bash.sample")),
					strings.TrimSpace(docsapp.DocSample("getting-started/quickstart-init.bash.sample")),
					strings.TrimSpace(docsapp.DocSample("getting-started/quickstart-run.bash.sample")),
				}, "\n"),
				"sample004":   docsapp.DocSample("getting-started/code-003.text.sample"),
				"sample005":   docsapp.DocSample("getting-started/code-007.bash.sample"),
				"sample006":   docsapp.DocSample("getting-started/quickstart-page.gosx.sample"),
				"mode":        "light",
				"title":       "Getting Started",
				"description": "GoSX is a Go framework for server-rendered web apps.",
				"toc": []map[string]string{
					{"href": "#quickstart-heading", "label": "Start"},
					{"href": "#prerequisites", "label": "Prerequisites"},
					{"href": "#timing", "label": "Measured time"},
					{"href": "#troubleshooting", "label": "Troubleshooting"},
					{"href": "#project-files", "label": "Project files"},
				},
			}, nil
		},
	})
}
