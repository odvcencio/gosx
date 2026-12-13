//go:build !js || !wasm

package scene

import (
	"bytes"
	"fmt"
	"image"
	"image/color"
	"image/png"
	"io"
)

// DecodeHeightmapPNG reads a grayscale PNG. A 16-bit file keeps every bit; an
// 8-bit or color file uses its luminance scaled to 16 bits. The image's top
// row becomes the terrain's minimum-Z row.
//
// DecodeHeightmapPNG is not available in js/wasm builds, which do not link the
// PNG codec. In the browser, build the heightmap with HeightmapFromRaw, or
// decode the PNG on the server.
func DecodeHeightmapPNG(r io.Reader) (*Heightmap, error) {
	// Read the PNG configuration first so an oversized image is rejected
	// before its pixels are decompressed. The bytes DecodeConfig consumed
	// are replayed, which keeps non-seekable readers working.
	var prefix bytes.Buffer
	cfg, err := png.DecodeConfig(io.TeeReader(r, &prefix))
	if err != nil {
		return nil, fmt.Errorf("scene: decode heightmap: %w", err)
	}
	columns, rows := cfg.Width, cfg.Height
	if !validHeightmapSize(columns, rows) {
		return nil, errHeightmapSize
	}
	img, _, err := image.Decode(io.MultiReader(bytes.NewReader(prefix.Bytes()), r))
	if err != nil {
		return nil, fmt.Errorf("scene: decode heightmap: %w", err)
	}
	bounds := img.Bounds()
	if bounds.Dx() != columns || bounds.Dy() != rows {
		return nil, errHeightmapSize
	}
	h := &Heightmap{Columns: columns, Rows: rows, Data: make([]uint16, columns*rows)}
	for row := 0; row < rows; row++ {
		for column := 0; column < columns; column++ {
			var value uint16
			switch typed := img.(type) {
			case *image.Gray16:
				value = typed.Gray16At(bounds.Min.X+column, bounds.Min.Y+row).Y
			case *image.Gray:
				value = uint16(typed.GrayAt(bounds.Min.X+column, bounds.Min.Y+row).Y) * 257
			default:
				value = color.Gray16Model.Convert(img.At(bounds.Min.X+column, bounds.Min.Y+row)).(color.Gray16).Y
			}
			h.Data[row*columns+column] = value
		}
	}
	return h, nil
}
