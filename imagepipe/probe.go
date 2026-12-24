package imagepipe

import (
	"image"

	"m31labs.dev/gosx/internal/imageprobe"
)

// MaxImageDimension is the default maximum width or height accepted by the
// image pipeline. It bounds pathological row allocations even for narrow
// images with a very large dimension.
const MaxImageDimension = imageprobe.MaxImageDimension

// MaxImagePixels is the default maximum total number of source pixels.
const MaxImagePixels = imageprobe.MaxImagePixels

// Limits bounds the dimensions of an image accepted by Probe and Decode.
// Zero or negative fields use the corresponding safe default.
type Limits = imageprobe.Limits

// Dimensions holds an image's intrinsic pixel width and height.
type Dimensions = imageprobe.Dimensions

// DefaultImageLimits returns the safe default image limits.
func DefaultImageLimits() Limits { return imageprobe.DefaultImageLimits() }

// Probe reads only the header of the file at path -- through
// image.DecodeConfig, so it never decodes pixel data -- and reports its
// intrinsic dimensions and the sniffed format name. It returns an error for
// a source it cannot recognize, read, or safely process.
func Probe(path string) (Dimensions, string, error) { return imageprobe.Probe(path) }

// ProbeWithLimits is Probe with caller-configurable image dimension limits.
func ProbeWithLimits(path string, limits Limits) (Dimensions, string, error) {
	return imageprobe.ProbeWithLimits(path, limits)
}

// Decode fully decodes the image at path only after validating the dimensions
// reported by image.DecodeConfig. The same limits are checked again against
// the decoded bounds before the image is returned.
func Decode(path string) (image.Image, string, error) { return imageprobe.Decode(path) }

// DecodeWithLimits is Decode with caller-configurable image dimension limits.
func DecodeWithLimits(path string, limits Limits) (image.Image, string, error) {
	return imageprobe.DecodeWithLimits(path, limits)
}
