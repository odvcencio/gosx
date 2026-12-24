//go:build scene_webview

package main

import (
	"errors"
	"flag"
	"log"
	"os"
	"path/filepath"
	"time"

	"m31labs.dev/gosx/desktop"
)

func main() {
	start := time.Now()
	root := flag.String("root", ".", "GoSX checkout or runtime root")
	hold := flag.Duration("hold", 0, "close automatically after the first complete frame and this duration")
	capture := flag.String("capture", "", "write the first complete 640×360 canvas frame to this PNG path")
	fixture := flag.String("fixture", "basic", "scene fixture: basic or textured")
	shadows := flag.Bool("shadows", true, "enable cast shadows in the textured fixture")
	flag.Parse()
	if err := runWebView(*root, *hold, *capture, *fixture, *shadows, start); err != nil {
		log.Fatal(err)
	}
}

func runWebView(root string, hold time.Duration, capture, fixture string, shadows bool, start time.Time) error {
	page, err := servePage("webview2", root, capture, fixture, shadows)
	if err != nil {
		return err
	}
	defer page.close()

	cache, err := os.UserCacheDir()
	if err != nil {
		return err
	}
	app, err := desktop.New(desktop.Options{
		Title: "GoSX Scene3D · WebView2", Width: 960, Height: 600,
		AppID: "dev.gosx.example.scene-comparison", BackgroundColor: background,
		URL:         page.url,
		UserDataDir: filepath.Join(cache, "gosx-scene-comparison"),
		GPU:         desktop.GPUOptions{Preference: desktop.GPUPreferenceHighPerformance},
	})
	if err != nil {
		return err
	}

	result := make(chan error, 1)
	done := make(chan struct{})
	defer close(done)
	go func() {
		timeout := time.NewTimer(20 * time.Second)
		defer timeout.Stop()
		select {
		case sample := <-page.ready:
			err := sample.accept(start, capture)
			result <- err
			if err != nil {
				_ = app.Close()
			} else if hold > 0 {
				timer := time.NewTimer(hold)
				defer timer.Stop()
				select {
				case <-timer.C:
					_ = app.Close()
				case <-done:
				}
			}
		case <-timeout.C:
			result <- errors.New("WebView2 did not report a complete Scene3D frame")
			_ = app.Close()
		case <-done:
		}
	}()
	if err := app.Run(); err != nil {
		return err
	}
	select {
	case err := <-result:
		return err
	default:
		return errors.New("WebView2 closed before completing a Scene3D frame")
	}
}
