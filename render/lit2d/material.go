// Ported from pixelcore, https://github.com/xikhar/pixelcore,
// commit 0f429331b51c02bf42aece0c371ec30704129adc.
// MIT License, Copyright (c) 2026 Shikhar. See THIRD_PARTY_NOTICES.md.
// Source: assets/engine/gfx/material.js:28-39,60-67,92-102.
// Changes: value-owned Go table; registration and texture encoding are deferred.

package lit2d

const (
	// MaxMaterials is the number of rows in the material table.
	MaxMaterials = 32
	// MaterialStride is the source float-row size, including three reserved slots.
	MaterialStride = 8
	// MaterialSteps quantizes material properties in units of 1/16.
	MaterialSteps = 16
	// MaterialReceiveScale decodes the receive channel of the material texture.
	MaterialReceiveScale = 255.0 / 112.0
)

// Material describes how a surface receives light. Receive is 0..2; Gloss,
// Transl and Reflect are 0..1. Values are held in 1/MaterialSteps increments.
// Unlit bypasses the lighting terms; presentation is handled by the runtime.
type Material struct {
	Receive, Gloss, Transl, Reflect float64
	Unlit                           bool
}

// MaterialTable is a mount-owned table indexed by the material byte. Row 0
// is plain shading. There is no process-global material registry.
type MaterialTable [MaxMaterials]Material

// DefaultMaterials returns row 0 with receive 1 and all other fields zero,
// matching pixelcore's initial float table. Unused GPU rows are handled later
// by the texture encoder, not by this type.
func DefaultMaterials() MaterialTable {
	return MaterialTable{0: {Receive: 1}}
}
