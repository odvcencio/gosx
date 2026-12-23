package docs

import (
	"log"

	docsapp "m31labs.dev/gosx/examples/gosx-docs/app"
	"m31labs.dev/gosx/route"
)

const geometryZooPath = "/demos/scene3d/"

type studyLink struct {
	Slug   string
	Label  string
	Href   string
	Active bool
}

func init() {
	if err := route.RegisterFileModuleHere(route.FileModuleOptions{Load: loadGeometryZoo}); err != nil {
		log.Fatal(err)
	}
}

func loadGeometryZoo(ctx *route.RouteContext, _ route.FilePage) (any, error) {
	slug := ctx.Param("study")
	specimen := findStudy(slug)
	if slug != "" && specimen.Slug == "" {
		return nil, route.NotFound("Unknown Geometry Zoo material")
	}
	active := specimen.Slug
	links := []studyLink{{Slug: "materials", Label: "Materials", Href: geometryZooPath, Active: active == ""}}
	for _, item := range studies {
		links = append(links, studyLink{Slug: item.Slug, Label: item.Name, Href: geometryZooPath + item.Slug, Active: item.Slug == active})
	}

	data := map[string]any{"studies": links, "active": active, "deformable": active != ""}
	poster := "/demos/posters/scene3d.webp"
	if active == "" {
		data["scene"] = GeometryZooProgram()
		data["title"] = "Physical materials"
		data["description"] = "Turn dispersive crystal, iridescent film, brushed metal, velvet and clearcoat under one light rig. The five gold spheres go from polished to matte."
		data["posterWidth"], data["posterHeight"] = 1000, 625
	} else {
		raised := ctx.Query("load") == "high"
		props, err := deformableScene(specimen, raised)
		if err != nil {
			return nil, err
		}
		base := geometryZooPath + active
		high := base + "?load=high"
		data["scene"], data["title"], data["description"] = props, specimen.Title, specimen.Description
		data["action"], data["actionURL"], data["resetURL"], data["loadLabel"] = specimen.Action, high, base, "Standard load"
		if raised {
			data["action"], data["actionURL"], data["resetURL"], data["loadLabel"] = specimen.Recovery, base, high, "High load"
		}
		poster = "/demos/posters/deformable.webp"
		if active != studyCloth {
			poster = "/demos/posters/deformable-" + active + ".webp"
		}
		data["posterWidth"], data["posterHeight"], data["modelURL"] = 1152, 492, modelURL
	}
	data["poster"] = poster
	docsapp.AddScenePosterPreload(ctx, poster)
	return data, nil
}
