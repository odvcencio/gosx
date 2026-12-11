//go:build !scene_webview

package main

import (
	"flag"
	"fmt"
	"image/png"
	"log"
	"os"
	"runtime"
	"time"

	"m31labs.dev/gosx/examples/native-webgpu/d3d12gpu"
	"m31labs.dev/gosx/render/bundle"
	"m31labs.dev/gosx/scene/preview"
)

func main() {
	smoke := flag.Bool("smoke", false, "present the scene, exercise resize and restore, then close")
	hold := flag.Duration("hold", 0, "close automatically after first scene presentation and this duration")
	capture := flag.String("capture", "", "write the first rendered 640×360 frame to this PNG path")
	fixture := flag.String("fixture", "basic", "scene fixture: basic or textured")
	shadows := flag.Bool("shadows", true, "enable cast shadows in the textured fixture")
	flag.Parse()
	if err := run(*smoke, *hold, *capture, *fixture, *shadows); err != nil {
		log.Fatal(err)
	}
}

func run(smoke bool, hold time.Duration, capture, fixture string, shadows bool) error {
	start := time.Now()
	props, err := sceneFixture(fixture, shadows)
	if err != nil {
		return err
	}
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()

	window, err := openWindow()
	if err != nil {
		return err
	}
	defer window.close()
	device, err := d3d12gpu.Open(window.handle, window.instance)
	if err != nil {
		return err
	}
	defer device.Destroy()

	renderer, err := bundle.New(bundle.Config{
		Device: device, Surface: device.Surface(), SRGBColors: true, ShadowPCF: true,
	})
	if err != nil {
		return fmt.Errorf("initialize production bundle renderer: %w", err)
	}
	defer renderer.Destroy()

	frame := preview.Bundle(props, preview.Options{})
	info := device.AdapterInfo()
	log.Printf("profile=native renderer=render/bundle backend=D3D12 adapter=%q vendor=%#x device=%#x scene=%s objects=%d viewport=%dx%d",
		info.Name, info.VendorID, info.DeviceID, fixtureDigest(props), len(frame.InstancedMeshes), viewportWidth, viewportHeight)

	var firstFrame bool
	window.draw = func(width, height uint32) (bool, error) {
		if err := device.Resize(int(width), int(height)); err != nil {
			return false, err
		}
		if !firstFrame && capture != "" {
			device.CaptureNextFrame()
		}
		if err := renderer.Frame(frame, int(width), int(height), 0); err != nil {
			return false, err
		}
		if !firstFrame && capture != "" {
			if err := writeCapture(device, capture); err != nil {
				return false, err
			}
		}
		if err := device.Present(); err != nil {
			return false, err
		}
		if !firstFrame {
			firstFrame = true
			log.Printf("first_scene_present_accepted_ms=%.3f framebuffer=%dx%d", float64(time.Since(start).Microseconds())/1000, width, height)
			if hold > 0 {
				window.closeAfter(hold)
			}
		}
		return true, nil
	}
	return window.run(smoke)
}

func writeCapture(device *d3d12gpu.Device, path string) error {
	frame, err := device.Capture()
	if err != nil {
		return fmt.Errorf("capture D3D12 frame: %w", err)
	}
	if frame.Bounds().Dx() != viewportWidth || frame.Bounds().Dy() != viewportHeight {
		return fmt.Errorf("capture requires a %dx%d client area, got %v", viewportWidth, viewportHeight, frame.Bounds())
	}
	file, err := os.Create(path)
	if err != nil {
		return err
	}
	encodeErr := png.Encode(file, frame)
	closeErr := file.Close()
	if encodeErr != nil {
		return encodeErr
	}
	return closeErr
}
