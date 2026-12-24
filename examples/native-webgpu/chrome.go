//go:build scene_chrome

package main

import (
	"errors"
	"flag"
	"fmt"
	"log"
	"os"
	"os/exec"
	"runtime"
	"strings"
	"time"

	"m31labs.dev/gosx/browsertest"
)

func main() {
	start := time.Now()
	root := flag.String("root", ".", "GoSX checkout or runtime root")
	flag.Duration("hold", 0, "accepted for the compare command; Chrome closes after its first complete frame")
	capture := flag.String("capture", "", "write the first complete 640×360 canvas frame to this PNG path")
	fixture := flag.String("fixture", "basic", "scene fixture: basic or textured")
	shadows := flag.Bool("shadows", true, "enable cast shadows in the textured fixture")
	software := flag.Bool("software", false, "render with Chrome's bundled SwiftShader instead of the system GPU")
	chrome := flag.String("chrome", "", "Chrome or Chromium executable (default: the installed one)")
	flag.Parse()
	if err := runChrome(*root, *capture, *fixture, *shadows, *software, *chrome, start); err != nil {
		log.Fatal(err)
	}
}

func runChrome(root, capture, fixture string, shadows, software bool, chrome string, start time.Time) error {
	page, err := servePage("chrome", root, capture, fixture, shadows)
	if err != nil {
		return err
	}
	defer page.close()
	if chrome == "" {
		if chrome, err = browsertest.FindChrome(); err != nil {
			return err
		}
	}
	profile, err := os.MkdirTemp("", "gosx-scene-chrome-")
	if err != nil {
		return err
	}
	defer os.RemoveAll(profile)

	args := []string{"--headless=new", "--enable-unsafe-webgpu", "--ignore-gpu-blocklist"}
	if software {
		args = browsertest.SwiftShaderWebGPUFlags()
	}
	if runtime.GOOS == "linux" {
		// Without Vulkan compositing, headless Chrome on Linux exports a blank
		// WebGPU canvas.
		args = append(args, "--enable-features=Vulkan")
		if software {
			args = append(args, "--use-vulkan=swiftshader")
		} else {
			args = append(args, "--use-vulkan=native", "--use-angle=vulkan")
		}
	}
	if browsertest.NoSandboxRequested() {
		args = append(args, "--no-sandbox")
	}
	args = append(args, "--no-first-run", "--no-default-browser-check", "--force-device-scale-factor=1",
		"--window-size=960,600", "--user-data-dir="+profile, page.url)
	log.Printf("chrome=%q flags=%q", chrome, strings.Join(args[:len(args)-1], " "))
	command := exec.Command(chrome, args...)
	if err := command.Start(); err != nil {
		return fmt.Errorf("start Chrome: %w", err)
	}
	exited := make(chan error, 1)
	go func() { exited <- command.Wait() }()
	stop := func() {
		_ = command.Process.Kill()
		<-exited
	}
	select {
	case sample := <-page.ready:
		defer stop()
		return sample.accept(start, capture)
	case err := <-exited:
		return fmt.Errorf("Chrome closed before completing a Scene3D frame: %v", err)
	case <-time.After(60 * time.Second):
		defer stop()
		return errors.New("Chrome did not report a complete Scene3D frame")
	}
}
