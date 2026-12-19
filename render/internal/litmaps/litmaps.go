// Package litmaps defines the native and software material layout shared
// with the lit shader in client/runtime/scene3d/lit/native-lit.wgsl.
package litmaps

// Flags use the exact integer range of textureParams2.z, stored as float32.
const (
	ORM uint32 = 1 << iota
	Occlusion
	Height
	SpecularIntensity
	SpecularColor
	SharedSpecular
)

// MaxScale caps UV displacement at the same scale as the browser.
const MaxScale = 0.15
