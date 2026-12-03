//go:build gosx_devinspector

package server

import (
	"encoding/json"

	"m31labs.dev/gosx"
	"m31labs.dev/gosx/motion"
)

func appendMotionStudioOrigins(attrs gosx.AttrList, program *motion.Program) gosx.AttrList {
	origins := motion.StudioOrigins(program)
	if origins.Schema != 0 {
		if data, err := json.Marshal(origins); err == nil {
			return append(attrs, gosx.Attr("data-gosx-motion-origins", string(data)))
		}
	}
	return attrs
}
