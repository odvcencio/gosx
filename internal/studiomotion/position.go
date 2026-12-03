package studiomotion

import (
	"encoding/base64"
	"path/filepath"
	"strconv"
	"strings"
)

const markerPrefix = "gosx-motion-origin-"

// Marker encodes an exact CST span and the source build revision into a Go
// line directive filename. The compiler preserves it even with -trimpath.
func Marker(file, revision string, start, end int) string {
	return markerPrefix + revision + "-" + strconv.Itoa(start) + "-" + strconv.Itoa(end) + "-" + base64.RawURLEncoding.EncodeToString([]byte(file))
}

func DecodeMarker(name string) (file, revision string, start, end int, ok bool) {
	marker := filepath.Base(name)
	if !strings.HasPrefix(marker, markerPrefix) {
		return
	}
	parts := strings.SplitN(strings.TrimPrefix(marker, markerPrefix), "-", 4)
	if len(parts) != 4 || len(parts[0]) != 64 {
		return
	}
	start, err := strconv.Atoi(parts[1])
	if err != nil || start < 0 {
		return "", "", 0, 0, false
	}
	end, err = strconv.Atoi(parts[2])
	if err != nil || end <= start {
		return "", "", 0, 0, false
	}
	path, err := base64.RawURLEncoding.DecodeString(parts[3])
	if err != nil || len(path) == 0 {
		return "", "", 0, 0, false
	}
	return string(path), parts[0], start, end, true
}
