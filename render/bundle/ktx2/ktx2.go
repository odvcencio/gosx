// Package ktx2 is the former import path of the KTX2 parser and writer. It
// forwards to m31labs.dev/gosx/assetpipe/ktx2, which has the code.
//
// Deprecated: import m31labs.dev/gosx/assetpipe/ktx2 instead. The types and
// errors here are the same ones, so the two paths can be mixed.
package ktx2

import "m31labs.dev/gosx/assetpipe/ktx2"

// VkFormat values, the same as in assetpipe/ktx2.
const (
	VkFormatR8Unorm                = ktx2.VkFormatR8Unorm
	VkFormatR8SRGB                 = ktx2.VkFormatR8SRGB
	VkFormatR8G8Unorm              = ktx2.VkFormatR8G8Unorm
	VkFormatR8G8SRGB               = ktx2.VkFormatR8G8SRGB
	VkFormatR8G8B8Unorm            = ktx2.VkFormatR8G8B8Unorm
	VkFormatR8G8B8SRGB             = ktx2.VkFormatR8G8B8SRGB
	VkFormatR8G8B8A8Unorm          = ktx2.VkFormatR8G8B8A8Unorm
	VkFormatR8G8B8A8SRGB           = ktx2.VkFormatR8G8B8A8SRGB
	VkFormatB8G8R8A8Unorm          = ktx2.VkFormatB8G8R8A8Unorm
	VkFormatB8G8R8A8SRGB           = ktx2.VkFormatB8G8R8A8SRGB
	VkFormatR16Sfloat              = ktx2.VkFormatR16Sfloat
	VkFormatR16G16Sfloat           = ktx2.VkFormatR16G16Sfloat
	VkFormatR16G16B16A16Sfloat     = ktx2.VkFormatR16G16B16A16Sfloat
	VkFormatR32Sfloat              = ktx2.VkFormatR32Sfloat
	VkFormatR32G32Sfloat           = ktx2.VkFormatR32G32Sfloat
	VkFormatR32G32B32A32Sfloat     = ktx2.VkFormatR32G32B32A32Sfloat
	VkFormatBC1RGBUnormBlock       = ktx2.VkFormatBC1RGBUnormBlock
	VkFormatBC1RGBSRGBBlock        = ktx2.VkFormatBC1RGBSRGBBlock
	VkFormatBC1RGBAUnormBlock      = ktx2.VkFormatBC1RGBAUnormBlock
	VkFormatBC1RGBASRGBBlock       = ktx2.VkFormatBC1RGBASRGBBlock
	VkFormatBC3UnormBlock          = ktx2.VkFormatBC3UnormBlock
	VkFormatBC3SRGBBlock           = ktx2.VkFormatBC3SRGBBlock
	VkFormatBC4UnormBlock          = ktx2.VkFormatBC4UnormBlock
	VkFormatBC5UnormBlock          = ktx2.VkFormatBC5UnormBlock
	VkFormatBC7UnormBlock          = ktx2.VkFormatBC7UnormBlock
	VkFormatBC7SRGBBlock           = ktx2.VkFormatBC7SRGBBlock
	VkFormatETC2R8G8B8UnormBlock   = ktx2.VkFormatETC2R8G8B8UnormBlock
	VkFormatETC2R8G8B8SRGBBlock    = ktx2.VkFormatETC2R8G8B8SRGBBlock
	VkFormatETC2R8G8B8A8UnormBlock = ktx2.VkFormatETC2R8G8B8A8UnormBlock
	VkFormatETC2R8G8B8A8SRGBBlock  = ktx2.VkFormatETC2R8G8B8A8SRGBBlock
	VkFormatASTC4x4UnormBlock      = ktx2.VkFormatASTC4x4UnormBlock
	VkFormatASTC4x4SRGBBlock       = ktx2.VkFormatASTC4x4SRGBBlock
	VkFormatASTC6x6UnormBlock      = ktx2.VkFormatASTC6x6UnormBlock
	VkFormatASTC6x6SRGBBlock       = ktx2.VkFormatASTC6x6SRGBBlock
	VkFormatASTC8x8UnormBlock      = ktx2.VkFormatASTC8x8UnormBlock
	VkFormatASTC8x8SRGBBlock       = ktx2.VkFormatASTC8x8SRGBBlock
)

// Supercompression schemes, the same as in assetpipe/ktx2.
const (
	SupercompressionNone = ktx2.SupercompressionNone
	SupercompressionZlib = ktx2.SupercompressionZlib
)

// Errors of the parser and the writer. They are the values that assetpipe/ktx2
// returns.
var (
	ErrInvalidIdentifier     = ktx2.ErrInvalidIdentifier
	ErrTruncated             = ktx2.ErrTruncated
	ErrUnsupportedFormat     = ktx2.ErrUnsupportedFormat
	ErrUnsupportedScheme     = ktx2.ErrUnsupportedScheme
	ErrUnsupportedGeometry   = ktx2.ErrUnsupportedGeometry
	ErrEncodeFormat          = ktx2.ErrEncodeFormat
	ErrEncodeShape           = ktx2.ErrEncodeShape
	ErrEncodeBlockCompressed = ktx2.ErrEncodeBlockCompressed
	ErrEncodeBlockAlignment  = ktx2.ErrEncodeBlockAlignment
)

type (
	// Image is a parsed KTX2 asset.
	Image = ktx2.Image
	// Level is one mip level of an Image.
	Level = ktx2.Level
	// BlockInfo describes how a VkFormat is arranged for upload.
	BlockInfo = ktx2.BlockInfo
	// BasisTranscoder decodes a BasisLZ payload into uncompressed pixels.
	BasisTranscoder = ktx2.BasisTranscoder
	// Supercompression selects the payload compression the writer applies.
	Supercompression = ktx2.Supercompression
	// EncodeOptions controls container-level choices that Image does not carry.
	EncodeOptions = ktx2.EncodeOptions
)

// RegisterBasisTranscoder installs a global Basis transcoder; nil clears it.
// Both import paths share the one registration.
func RegisterBasisTranscoder(t BasisTranscoder) { ktx2.RegisterBasisTranscoder(t) }

// Parse reads a KTX2 container.
func Parse(data []byte) (*Image, error) { return ktx2.Parse(data) }

// BytesPerPixel returns the pixel stride of an uncompressed VkFormat, or 0 for
// any other.
func BytesPerPixel(vkFormat int) int { return ktx2.BytesPerPixel(vkFormat) }

// IsSupportedFormat reports whether Parse accepts vkFormat.
func IsSupportedFormat(vkFormat int) bool { return ktx2.IsSupportedFormat(vkFormat) }

// FormatBlockInfo returns the block layout of vkFormat.
func FormatBlockInfo(vkFormat int) (BlockInfo, bool) { return ktx2.FormatBlockInfo(vkFormat) }

// Encode writes img as a KTX2 container.
func Encode(img *Image, opts EncodeOptions) ([]byte, error) { return ktx2.Encode(img, opts) }

// KeyValues reads the key/value block of a KTX2 container.
func KeyValues(data []byte) (map[string]string, error) { return ktx2.KeyValues(data) }
