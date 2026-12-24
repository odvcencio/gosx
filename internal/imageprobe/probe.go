// Package imageprobe reads the size, the format and the pixels of local image
// files, within limits. Package imagepipe exposes it to the build; strictcheck
// uses it to tell whether an <Image> source is a readable image.
package imageprobe

import (
	"fmt"
	"image"
	_ "image/gif"  // register GIF decoding for Probe/Decode
	_ "image/jpeg" // register JPEG decoding for Probe/Decode
	_ "image/png"  // register PNG decoding for Probe/Decode
	"os"

	_ "golang.org/x/image/webp" // register WebP decoding for Probe/Decode; cheap, pure-Go, no wazero runtime
)

// MaxImageDimension is the default maximum width or height accepted by the
// image pipeline. It bounds pathological row allocations even for narrow
// images with a very large dimension.
const MaxImageDimension = 16384

// MaxImagePixels is the default maximum total number of source pixels.
const MaxImagePixels = 64_000_000

// Limits bounds the dimensions of an image accepted by Probe and Decode.
// Zero or negative fields use the corresponding safe default.
type Limits struct {
	MaxDimension int
	MaxPixels    int
}

// DefaultImageLimits returns the safe default image limits.
func DefaultImageLimits() Limits {
	return Limits{MaxDimension: MaxImageDimension, MaxPixels: MaxImagePixels}
}

func normalizedLimits(limits Limits) Limits {
	defaults := DefaultImageLimits()
	if limits.MaxDimension <= 0 {
		limits.MaxDimension = defaults.MaxDimension
	}
	if limits.MaxPixels <= 0 {
		limits.MaxPixels = defaults.MaxPixels
	}
	return limits
}

func validateDimensions(path string, dims Dimensions, limits Limits) error {
	limits = normalizedLimits(limits)
	if dims.Width <= 0 || dims.Height <= 0 {
		return fmt.Errorf("imagepipe: %s has invalid dimensions %dx%d", path, dims.Width, dims.Height)
	}
	if dims.Width > limits.MaxDimension || dims.Height > limits.MaxDimension {
		return fmt.Errorf("imagepipe: %s dimensions %dx%d exceed maximum dimension %d", path, dims.Width, dims.Height, limits.MaxDimension)
	}
	// Divide before multiplying so validation cannot overflow on platforms
	// where int is narrower than the source image's declared dimensions.
	if dims.Width > limits.MaxPixels/dims.Height {
		return fmt.Errorf("imagepipe: %s dimensions %dx%d exceed maximum pixel count %d", path, dims.Width, dims.Height, limits.MaxPixels)
	}
	return nil
}

// Dimensions holds an image's intrinsic pixel width and height.
type Dimensions struct {
	Width  int
	Height int
}

// Probe reads only the header of the file at path -- through
// image.DecodeConfig, so it never decodes pixel data -- and reports its
// intrinsic dimensions and the sniffed format name. It returns an error for
// a source it cannot recognize, read, or safely process.
func Probe(path string) (Dimensions, string, error) {
	return ProbeWithLimits(path, DefaultImageLimits())
}

// ProbeWithLimits is Probe with caller-configurable image dimension limits.
func ProbeWithLimits(path string, limits Limits) (Dimensions, string, error) {
	f, err := os.Open(path)
	if err != nil {
		return Dimensions{}, "", fmt.Errorf("imagepipe: open %s: %w", path, err)
	}
	defer f.Close()

	cfg, format, err := image.DecodeConfig(f)
	if err != nil {
		return Dimensions{}, "", fmt.Errorf("imagepipe: probe %s: %w", path, err)
	}
	dims := Dimensions{Width: cfg.Width, Height: cfg.Height}
	if err := validateDimensions(path, dims, limits); err != nil {
		return Dimensions{}, "", err
	}
	return dims, format, nil
}

// Decode fully decodes the image at path only after validating the dimensions
// reported by image.DecodeConfig. The same limits are checked again against
// the decoded bounds before the image is returned.
func Decode(path string) (image.Image, string, error) {
	return DecodeWithLimits(path, DefaultImageLimits())
}

// DecodeWithLimits is Decode with caller-configurable image dimension limits.
func DecodeWithLimits(path string, limits Limits) (image.Image, string, error) {
	f, err := os.Open(path)
	if err != nil {
		return nil, "", fmt.Errorf("imagepipe: open %s: %w", path, err)
	}
	defer f.Close()

	cfg, format, err := image.DecodeConfig(f)
	if err != nil {
		return nil, "", fmt.Errorf("imagepipe: probe %s: %w", path, err)
	}
	configDims := Dimensions{Width: cfg.Width, Height: cfg.Height}
	if err := validateDimensions(path, configDims, limits); err != nil {
		return nil, "", err
	}
	if _, err := f.Seek(0, 0); err != nil {
		return nil, "", fmt.Errorf("imagepipe: rewind %s after probe: %w", path, err)
	}

	img, decodedFormat, err := image.Decode(f)
	if err != nil {
		return nil, "", fmt.Errorf("imagepipe: decode %s: %w", path, err)
	}
	bounds := img.Bounds()
	decodedDims := Dimensions{Width: bounds.Dx(), Height: bounds.Dy()}
	if err := validateDimensions(path, decodedDims, limits); err != nil {
		return nil, "", err
	}
	if decodedDims != configDims || decodedFormat != format {
		return nil, "", fmt.Errorf("imagepipe: %s changed between config and decode", path)
	}
	return img, decodedFormat, nil
}
