//go:build linux

package window

import (
	"io"
	"net"
	"os"
	"path/filepath"
	"slices"
	"testing"
)

func TestWaylandInfoLiveProbe(t *testing.T) {
	sock := waylandSocketPath()
	if sock == "" {
		t.Skip("WAYLAND_DISPLAY/XDG_RUNTIME_DIR not set")
	}
	if _, err := os.Stat(sock); err != nil {
		t.Skipf("Wayland socket %q unavailable: %v", sock, err)
	}
	avail, globals := WaylandInfo()
	if !avail {
		t.Fatalf("expected live Wayland socket %q to report available=true", sock)
	}
	if len(globals) == 0 {
		t.Fatalf("expected non-empty Wayland globals from %q", sock)
	}
	if !slices.Contains(globals, "wl_compositor") {
		t.Fatalf("expected wl_compositor in Wayland globals, got %v", globals)
	}
	if !slices.Contains(globals, "wl_shm") {
		t.Fatalf("expected wl_shm in Wayland globals, got %v", globals)
	}
	t.Logf("Wayland available=%v globals=%d (%v)", avail, len(globals), globals)
}

func TestWaylandInfoUnreachableSocket(t *testing.T) {
	t.Setenv("XDG_RUNTIME_DIR", t.TempDir())
	t.Setenv("WAYLAND_DISPLAY", "does-not-exist-99")
	avail, globals := WaylandInfo()
	if avail || len(globals) != 0 {
		t.Fatalf("expected (false, nil) for missing socket, got (%v, %v)", avail, globals)
	}
}

func TestWaylandInfoSyntheticServer(t *testing.T) {
	dir := t.TempDir()
	sock := filepath.Join(dir, "wayland-test")
	ln, err := net.Listen("unix", sock)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = ln.Close() }()

	done := make(chan struct{})
	go func() {
		defer close(done)
		conn, err := ln.Accept()
		if err != nil {
			return
		}
		defer func() { _ = conn.Close() }()
		var req [24]byte
		if _, err := io.ReadFull(conn, req[:]); err != nil {
			return
		}
		bo := waylandByteOrder()
		writeGlobal := func(name uint32, iface string, ver uint32) {
			s := append([]byte(iface), 0)
			padded := (len(s) + 3) &^ 3
			msgLen := 8 + 4 + 4 + padded + 4
			buf := make([]byte, msgLen)
			bo.PutUint32(buf[0:4], wlRegistryID)
			bo.PutUint32(buf[4:8], (uint32(msgLen)<<16)|uint32(wlRegistryGlobalOp))
			bo.PutUint32(buf[8:12], name)
			bo.PutUint32(buf[12:16], uint32(len(s)))
			copy(buf[16:], s)
			bo.PutUint32(buf[16+padded:20+padded], ver)
			_, _ = conn.Write(buf)
		}
		writeGlobal(1, "wl_compositor", 5)
		writeGlobal(2, "wl_shm", 1)
		writeGlobal(3, "xdg_wm_base", 4)
		// wl_callback(3).done(serial=1)
		var cb [12]byte
		bo.PutUint32(cb[0:4], wlSyncCallbackID)
		bo.PutUint32(cb[4:8], (uint32(12)<<16)|uint32(wlCallbackDoneOp))
		bo.PutUint32(cb[8:12], 1)
		_, _ = conn.Write(cb[:])
	}()

	t.Setenv("WAYLAND_DISPLAY", sock)
	avail, globals := WaylandInfo()
	<-done
	if !avail {
		t.Fatal("expected synthetic Wayland server to report available=true")
	}
	want := []string{"wl_compositor", "wl_shm", "xdg_wm_base"}
	if !slices.Equal(globals, want) {
		t.Fatalf("got globals %v, want %v", globals, want)
	}
}
