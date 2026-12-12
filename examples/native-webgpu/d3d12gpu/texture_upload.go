package d3d12gpu

import "math"

// checkedTextureUploadLayout validates a texture upload against the
// destination texture's mip extent and computes the staging layout with
// checked arithmetic. The unchecked products it replaces (source range,
// aligned pitch, staging size) could overflow int before any bounds check
// ran, letting the row-copy loop slice out of range on a hostile or buggy
// descriptor. It reports ok=false for every invalid descriptor; callers
// record gpu.ErrInvalidDesc and must not touch the source or staging data.
//
// The pitch keeps the historical slack over the 256-byte alignment
// (rowBytes + 511 + 255, rounded down to a 256 multiple): GoGPU's staging
// belt can place an upload between D3D12's 512-byte footprint boundaries,
// and the extra room keeps every row inside the staging buffer.
func checkedTextureUploadLayout(blockSize, destWidth, destHeight, destLayers, level, layer, bytesPerRow, rowsPerImage, width, height, dataLen int) (rowBytes, pitch, stagingSize int, ok bool) {
	if blockSize <= 0 || destWidth <= 0 || destHeight <= 0 || destLayers <= 0 ||
		level < 0 || level > 30 || layer < 0 || layer >= destLayers ||
		width <= 0 || height <= 0 || int64(width) > math.MaxUint32 || int64(height) > math.MaxUint32 {
		return 0, 0, 0, false
	}
	mipWidth, mipHeight := destWidth, destHeight
	for i := 0; i < level && (mipWidth > 1 || mipHeight > 1); i++ {
		mipWidth = max(1, mipWidth/2)
		mipHeight = max(1, mipHeight/2)
	}
	if width > mipWidth || height > mipHeight || bytesPerRow < 0 || rowsPerImage < height {
		return 0, 0, 0, false
	}
	var valid bool
	if rowBytes, valid = checkedMul(width, blockSize); !valid || bytesPerRow < rowBytes {
		return 0, 0, 0, false
	}
	required, valid := checkedMul(height-1, bytesPerRow)
	if !valid {
		return 0, 0, 0, false
	}
	if required, valid = checkedAdd(required, rowBytes); !valid || dataLen < required {
		return 0, 0, 0, false
	}
	aligned, valid := checkedAdd(rowBytes, 511+255)
	if !valid {
		return 0, 0, 0, false
	}
	pitch = aligned &^ 255
	if pitch < rowBytes || int64(pitch) > math.MaxUint32 {
		return 0, 0, 0, false
	}
	if stagingSize, valid = checkedMul(pitch, height); !valid {
		return 0, 0, 0, false
	}
	return rowBytes, pitch, stagingSize, true
}

func checkedMul(a, b int) (int, bool) {
	if a < 0 || b < 0 || (a != 0 && b > math.MaxInt/a) {
		return 0, false
	}
	return a * b, true
}

func checkedAdd(a, b int) (int, bool) {
	if a < 0 || b < 0 || a > math.MaxInt-b {
		return 0, false
	}
	return a + b, true
}
