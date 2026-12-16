package server

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"image/png"
	"io"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path"
	"path/filepath"
	"strings"
	"time"
)

// MicrocosmPosterRequest describes the camera and output size for one still
// image rendered by EOS Microcosm.
type MicrocosmPosterRequest struct {
	YawDeg   float64
	PitchDeg float64
	Radius   float64
	Height   float64
	FOVDeg   float64
	Width    int
	HeightPx int
	Alt      string
}

type microcosmRenderRequest struct {
	Format   string  `json:"Format"`
	Width    int     `json:"Width"`
	HeightPx int     `json:"HeightPx"`
	YawDeg   float64 `json:"YawDeg"`
	PitchDeg float64 `json:"PitchDeg"`
	Radius   float64 `json:"Radius"`
	Height   float64 `json:"Height"`
	FOVDeg   float64 `json:"FOVDeg"`
}

var pngSignature = []byte("\x89PNG\r\n\x1a\n")

// FetchMicrocosmPoster requests a PNG still from an EOS Microcosm endpoint and
// stores it under a short content-addressed name in outDir.
func FetchMicrocosmPoster(ctx context.Context, endpoint string, req MicrocosmPosterRequest, outDir string, publicURLPrefix string) (ScenePosterConfig, string, error) {
	body, err := json.Marshal(microcosmRenderRequest{
		Format: "png", Width: req.Width, HeightPx: req.HeightPx,
		YawDeg: req.YawDeg, PitchDeg: req.PitchDeg, Radius: req.Radius,
		Height: req.Height, FOVDeg: req.FOVDeg,
	})
	if err != nil {
		return ScenePosterConfig{}, "", fmt.Errorf("encode Microcosm render request: %w", err)
	}
	renderURL := strings.TrimRight(endpoint, "/") + "/v1/render"
	httpReq, err := http.NewRequestWithContext(ctx, http.MethodPost, renderURL, bytes.NewReader(body))
	if err != nil {
		return ScenePosterConfig{}, "", fmt.Errorf("create Microcosm render request: %w", err)
	}
	httpReq.Header.Set("Content-Type", "application/json")
	response, err := (&http.Client{Timeout: 15 * time.Second}).Do(httpReq)
	if err != nil {
		return ScenePosterConfig{}, "", fmt.Errorf("request Microcosm poster: %w", err)
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK {
		_, _ = io.Copy(io.Discard, response.Body)
		return ScenePosterConfig{}, "", fmt.Errorf("Microcosm render returned %s", response.Status)
	}
	pngBytes, err := io.ReadAll(response.Body)
	if err != nil {
		return ScenePosterConfig{}, "", fmt.Errorf("read Microcosm poster: %w", err)
	}
	if !bytes.HasPrefix(pngBytes, pngSignature) {
		return ScenePosterConfig{}, "", errors.New("Microcosm render response is not a PNG")
	}

	width, height := req.Width, req.HeightPx
	if width <= 0 || height <= 0 {
		decoded, err := png.DecodeConfig(bytes.NewReader(pngBytes))
		if err != nil {
			return ScenePosterConfig{}, "", fmt.Errorf("decode Microcosm poster dimensions: %w", err)
		}
		if width <= 0 {
			width = decoded.Width
		}
		if height <= 0 {
			height = decoded.Height
		}
	}

	digest := sha256.Sum256(pngBytes)
	hash := hex.EncodeToString(digest[:])[:12]
	filename := "poster-" + hash + ".png"
	filePath := filepath.Join(outDir, filename)
	if err := os.MkdirAll(outDir, 0o755); err != nil {
		return ScenePosterConfig{}, "", fmt.Errorf("create poster output directory: %w", err)
	}
	if err := os.WriteFile(filePath, pngBytes, 0o644); err != nil {
		return ScenePosterConfig{}, "", fmt.Errorf("write Microcosm poster: %w", err)
	}
	return ScenePosterConfig{
		URL: path.Join(publicURLPrefix, filename), Alt: req.Alt,
		Width: width, Height: height,
	}, filePath, nil
}

// RenderMicrocosmPosterFromPLY starts EOS Microcosm for a PLY scene, waits for
// its HTTP health endpoint, renders a poster, and then stops the child process.
func RenderMicrocosmPosterFromPLY(ctx context.Context, eosBin, plyPath, upAxis, device string, req MicrocosmPosterRequest, outDir, publicURLPrefix string) (ScenePosterConfig, string, error) {
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return ScenePosterConfig{}, "", fmt.Errorf("reserve Microcosm port: %w", err)
	}
	addr := listener.Addr().String()
	if err := listener.Close(); err != nil {
		return ScenePosterConfig{}, "", fmt.Errorf("release Microcosm port: %w", err)
	}
	args := []string{"microcosm", "serve", "--scene", plyPath, "--listen", addr}
	if upAxis != "" {
		args = append(args, "--up-axis", upAxis)
	}
	if device != "" {
		args = append(args, "--device", device)
	}
	cmd := exec.CommandContext(ctx, eosBin, args...)
	if err := cmd.Start(); err != nil {
		return ScenePosterConfig{}, "", fmt.Errorf("start EOS Microcosm: %w", err)
	}
	processDone := make(chan error, 1)
	go func() {
		processDone <- cmd.Wait()
		close(processDone)
	}()
	defer stopMicrocosmProcess(cmd, processDone)

	client := &http.Client{Timeout: 90 * time.Second}
	healthURL := "http://" + addr + "/v1/health"
	ticker := time.NewTicker(100 * time.Millisecond)
	defer ticker.Stop()
	for {
		if err := ctx.Err(); err != nil {
			return ScenePosterConfig{}, "", fmt.Errorf("wait for EOS Microcosm: %w", err)
		}
		select {
		case err := <-processDone:
			if err == nil {
				err = errors.New("process exited before becoming healthy")
			}
			return ScenePosterConfig{}, "", fmt.Errorf("EOS Microcosm exited before becoming healthy: %w", err)
		default:
		}
		healthReq, err := http.NewRequestWithContext(ctx, http.MethodGet, healthURL, nil)
		if err != nil {
			return ScenePosterConfig{}, "", fmt.Errorf("create Microcosm health request: %w", err)
		}
		response, requestErr := client.Do(healthReq)
		if requestErr == nil {
			_, _ = io.Copy(io.Discard, response.Body)
			_ = response.Body.Close()
			if response.StatusCode == http.StatusOK {
				return FetchMicrocosmPoster(ctx, "http://"+addr, req, outDir, publicURLPrefix)
			}
		}
		select {
		case <-ctx.Done():
			return ScenePosterConfig{}, "", fmt.Errorf("wait for EOS Microcosm: %w", ctx.Err())
		case err := <-processDone:
			if err == nil {
				err = errors.New("process exited before becoming healthy")
			}
			return ScenePosterConfig{}, "", fmt.Errorf("EOS Microcosm exited before becoming healthy: %w", err)
		case <-ticker.C:
		}
	}
}

func stopMicrocosmProcess(cmd *exec.Cmd, processDone <-chan error) {
	if cmd.Process == nil {
		return
	}
	_ = cmd.Process.Signal(os.Interrupt)
	select {
	case <-processDone:
		return
	case <-time.After(time.Second):
		_ = cmd.Process.Kill()
		<-processDone
	}
}
