//go:build !scene_webview && !scene_chrome

package main

import (
	"errors"
	"flag"
	"fmt"
	"image/png"
	"log"
	"os"
	"runtime"
	"time"

	"m31labs.dev/gosx/render/bundle"
	"m31labs.dev/gosx/render/gpu/native"
	"m31labs.dev/gosx/render/gpu/native/window"
	"m31labs.dev/gosx/scene/preview"
)

type config struct {
	smoke    bool
	hold     time.Duration
	capture  string
	fixture  string
	shadows  bool
	allowCPU bool
}

func main() {
	var cfg config
	flag.BoolVar(&cfg.smoke, "smoke", false, "present the scene, exercise resize and restore, then close")
	flag.DurationVar(&cfg.hold, "hold", 0, "close automatically after first scene presentation and this duration")
	flag.StringVar(&cfg.capture, "capture", "", "write the first rendered 640×360 frame to this PNG path")
	flag.StringVar(&cfg.fixture, "fixture", "basic", "scene fixture: basic or textured")
	flag.BoolVar(&cfg.shadows, "shadows", true, "enable cast shadows in the textured fixture")
	flag.BoolVar(&cfg.allowCPU, "allow-cpu", false, "accept a software graphics driver on a machine with no GPU")
	flag.Parse()
	if err := run(cfg); err != nil {
		log.Fatal(err)
	}
}

func run(cfg config) error {
	start := time.Now()
	props, err := sceneFixture(cfg.fixture, cfg.shadows)
	if err != nil {
		return err
	}
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()

	var (
		win      *window.Window
		device   *native.Device
		renderer *bundle.Renderer
	)
	frame := preview.Bundle(props, preview.Options{})
	smoke := smokeTest{enabled: cfg.smoke}
	firstFrame := true
	draw := func(width, height int) error {
		capturing := firstFrame && cfg.capture != ""
		if err := device.Resize(width, height); err != nil {
			return err
		}
		if capturing {
			device.CaptureNextFrame()
		}
		if err := renderer.Frame(frame, width, height, 0); err != nil {
			return err
		}
		if capturing {
			if err := writeCapture(device, cfg.capture); err != nil {
				return err
			}
		}
		if err := device.Present(); err != nil {
			return err
		}
		if firstFrame {
			firstFrame = false
			log.Printf("first_scene_present_accepted_ms=%.3f framebuffer=%dx%d", float64(time.Since(start).Microseconds())/1000, width, height)
			if cfg.hold > 0 {
				time.AfterFunc(cfg.hold, win.RequestClose)
			}
		}
		smoke.presented(win, width, height)
		return nil
	}
	win, err = window.Open(window.Options{
		Title: "GoSX Scene3D", Width: viewportWidth, Height: viewportHeight, Draw: draw,
	})
	if err != nil {
		return err
	}
	defer win.Close()
	device, err = native.Open(win.Target(), native.Options{AllowCPU: cfg.allowCPU})
	if err != nil {
		return err
	}
	defer device.Destroy()
	renderer, err = bundle.New(bundle.Config{
		Device: device, Surface: device.Surface(), SRGBColors: true, ShadowPCF: true,
	})
	if err != nil {
		return fmt.Errorf("initialize production bundle renderer: %w", err)
	}
	defer renderer.Destroy()

	info := device.AdapterInfo()
	log.Printf("profile=native renderer=render/bundle backend=%v adapter=%q type=%v driver=%q vendor=%#x device=%#x scene=%s objects=%d viewport=%dx%d",
		device.Backend(), info.Name, info.DeviceType, info.DriverInfo, info.VendorID, info.DeviceID,
		fixtureDigest(props), len(frame.InstancedMeshes), viewportWidth, viewportHeight)

	if cfg.smoke {
		timeout := time.AfterFunc(20*time.Second, win.RequestClose)
		defer timeout.Stop()
	}
	if err := win.Run(); err != nil {
		return err
	}
	return smoke.result()
}

// smokeTest walks the window through resize, minimize and restore. Each step
// starts only after a frame of the step before it reached the screen.
type smokeTest struct {
	enabled bool
	step    int
	width   int
	height  int
	err     error
}

const (
	smokeResizing = iota + 1
	smokeMinimized
	smokeRestoring
	smokeDone
)

func (s *smokeTest) presented(win *window.Window, width, height int) {
	if !s.enabled {
		return
	}
	switch s.step {
	case 0:
		s.step, s.width, s.height = smokeResizing, width, height
		s.post(win, func() error { return win.Resize(800, 480) })
	case smokeResizing:
		if width == s.width && height == s.height {
			return
		}
		log.Printf("smoke resized framebuffer=%dx%d", width, height)
		s.step = smokeMinimized
		s.post(win, func() error {
			time.AfterFunc(500*time.Millisecond, func() {
				s.post(win, func() error {
					s.step = smokeRestoring
					return win.Restore()
				})
			})
			return win.Minimize()
		})
	case smokeRestoring:
		s.step = smokeDone
		win.RequestClose()
	}
}

func (s *smokeTest) post(win *window.Window, action func() error) {
	win.Post(func() {
		if err := action(); err != nil {
			s.err = err
			win.RequestClose()
		}
	})
}

func (s *smokeTest) result() error {
	if s.enabled && s.err == nil && s.step != smokeDone {
		return fmt.Errorf("smoke test timed out during step %d", s.step)
	}
	if s.enabled && s.err == nil {
		fmt.Println("presentation, resize and restore completed")
	}
	return s.err
}

func writeCapture(device *native.Device, path string) error {
	frame, err := device.Capture()
	if err != nil {
		return fmt.Errorf("capture native frame: %w", err)
	}
	if frame.Bounds().Dx() != viewportWidth || frame.Bounds().Dy() != viewportHeight {
		return fmt.Errorf("capture requires a %dx%d client area, got %v", viewportWidth, viewportHeight, frame.Bounds())
	}
	file, err := os.Create(path)
	if err != nil {
		return err
	}
	return errors.Join(png.Encode(file, frame), file.Close())
}
