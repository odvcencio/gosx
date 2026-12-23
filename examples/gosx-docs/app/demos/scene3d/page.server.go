package docs

import (
	docsapp "m31labs.dev/gosx/examples/gosx-docs/app"
	"m31labs.dev/gosx/route"
)

func init() {
	const title = "Geometry Zoo"
	const description = "Explore physical materials and live deformation in GoSX Scene3D."
	docsapp.RegisterStaticDocsPage(title, description, route.FileModuleOptions{})
	docsapp.RegisterDocsPageAt("demos/scene3d/[study]/page.gsx", title, description, route.FileModuleOptions{})
}
