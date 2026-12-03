//go:build !gosx_devinspector

package server

import (
	"m31labs.dev/gosx"
	"m31labs.dev/gosx/motion"
)

func appendMotionStudioOrigins(attrs gosx.AttrList, _ *motion.Program) gosx.AttrList { return attrs }
