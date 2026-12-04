// Ported from pixelcore, https://github.com/xikhar/pixelcore,
// commit 0f429331b51c02bf42aece0c371ec30704129adc.
// MIT License, Copyright (c) 2026 Shikhar. See THIRD_PARTY_NOTICES.md.
// Changes: pure-Go data contracts and deterministic depth and scroll helpers.

//gosx:deterministic

// Package lit2d defines the scene contract for a lit pixel-art renderer with
// depth, parallax, sunlight, global illumination, and palette presentation.
// The planned runtime will execute the frame graph on WebGPU or WebGL2.
// This package currently contains core data types and defaults only; frame
// building, transport, and GPU rendering are separate work.
// See docs/lit2d.md (planned) for the user guide.
package lit2d
