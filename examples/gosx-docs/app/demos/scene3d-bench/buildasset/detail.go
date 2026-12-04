package main

import (
	"crypto/sha256"
	_ "embed"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"math"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"

	"m31labs.dev/gosx/assetpipe/texture"
	"m31labs.dev/gosx/internal/toolscript"
	"m31labs.dev/gosx/perf"
)

const detailWidth = 256
const detailSeed = 91
const detailName = "stone-detail-v1.ktx2"

//go:embed terrain-detail.elio
var detailSource []byte

//go:embed bake-detail.ts
var detailBakeJS string

func buildTerrainDetail(output, compiler, bind string) error {
	scratch, err := os.MkdirTemp("", "gosx-terrain-detail-")
	if err != nil {
		return err
	}
	defer os.RemoveAll(scratch)
	source := filepath.Join(scratch, "terrain-detail.elio")
	if err := os.WriteFile(source, detailSource, 0644); err != nil {
		return err
	}
	wgsl, err := exec.Command(compiler, "emit", "wgsl", source).CombinedOutput()
	if err != nil {
		return fmt.Errorf("compile Elio detail: %w\n%s", err, wgsl)
	}
	code, err := json.Marshal(string(wgsl))
	if err != nil {
		return err
	}

	// WebGPU is available on this loopback origin. The bind option also
	// supports Windows Chrome connecting to a WSL asset builder.
	listener, err := net.Listen("tcp4", net.JoinHostPort(bind, "0"))
	if err != nil {
		return err
	}
	server := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		_, _ = fmt.Fprint(w, "<!doctype html><title>GoSX Elio terrain bake</title>")
	}))
	server.Listener = listener
	server.Start()
	defer server.Close()
	browser, err := perf.New(perf.WithTimeout(60 * time.Second))
	if err != nil {
		return err
	}
	defer browser.Close()
	url := fmt.Sprintf("http://127.0.0.1:%d/", listener.Addr().(*net.TCPAddr).Port)
	err = browser.Navigate(url)
	for retry := 0; err != nil && strings.Contains(err.Error(), "ERR_CONNECTION_REFUSED") && retry < 12; retry++ {
		time.Sleep(500 * time.Millisecond)
		err = browser.Navigate(url)
	}
	if err != nil {
		return err
	}
	var result struct {
		Encoded, Vendor, Architecture string
		MS                            float64
	}
	if err := browser.Evaluate(fmt.Sprintf("(() => {%s; return bakeDetail(%s, %d, %d);})()", toolscript.Compile(detailBakeJS, "bake-detail.ts"), code, detailWidth, detailSeed), &result); err != nil {
		return fmt.Errorf("execute Elio detail on WebGPU: %w", err)
	}
	raw, err := base64.StdEncoding.DecodeString(result.Encoded)
	if err != nil {
		return err
	}
	levels, err := detailMipImages(raw)
	if err != nil {
		return err
	}
	data, format, err := texture.EncodeKTX2(levels, texture.EncodeOptions{
		ColorSpace: texture.Linear, Channels: 4, Supercompress: true,
		KeyValues: map[string]string{
			"GoSXBake":         "elio-webgpu",
			"GoSXDetail":       "slope.xy,height,half-slope-moment",
			"GoSXKernelSHA256": fmt.Sprintf("%x", sha256.Sum256(detailSource)),
			"GoSXSeed":         fmt.Sprint(detailSeed),
			"KTXorientation":   "rd",
		},
	})
	if err != nil {
		return err
	}
	if err := writeDetailAsset(output, detailName, data); err != nil {
		return err
	}
	fmt.Printf("%s: %dx%d, %d %s mips, %d bytes, WebGPU %s %s, dispatch and readback %.2f ms\n",
		detailName, detailWidth, detailWidth, len(levels), format, len(data), result.Vendor, result.Architecture, result.MS)
	return nil
}

func writeDetailAsset(output, name string, data []byte) error {
	if err := os.MkdirAll(output, 0755); err != nil {
		return err
	}
	file, err := os.CreateTemp(output, "."+name+"-*")
	if err != nil {
		return err
	}
	defer os.Remove(file.Name())
	if err := file.Chmod(0644); err != nil {
		_ = file.Close()
		return err
	}
	if _, err := file.Write(data); err != nil {
		_ = file.Close()
		return err
	}
	if err := file.Close(); err != nil {
		return err
	}
	return os.Rename(file.Name(), filepath.Join(output, name))
}

func detailMipImages(raw []byte) ([]*texture.Image, error) {
	levels := make([]*texture.Image, 0, texture.MipLevelCount(detailWidth, detailWidth))
	for width := detailWidth; width > 0; width >>= 1 {
		level := texture.NewImage(width, width)
		byteSize := len(level.Pix) * 4
		if len(raw) < byteSize {
			return nil, fmt.Errorf("short GPU readback for the %dpx detail mip", width)
		}
		for i := range level.Pix {
			value := math.Float32frombits(binary.LittleEndian.Uint32(raw[i*4:]))
			if !(value >= 0 && value <= 1) {
				return nil, fmt.Errorf("invalid detail mip value %g at %dpx offset %d", value, width, i)
			}
			level.Pix[i] = value
		}
		levels = append(levels, level)
		raw = raw[byteSize:]
	}
	if len(raw) != 0 {
		return nil, fmt.Errorf("extra GPU detail bytes: %d", len(raw))
	}
	return levels, nil
}
