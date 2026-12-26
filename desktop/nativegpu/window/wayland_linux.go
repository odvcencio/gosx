//go:build linux

package window

import (
	"encoding/binary"
	"io"
	"net"
	"os"
	"path/filepath"
	"strings"
	"time"
	"unsafe"
)

const (
	wlDisplayID        uint32 = 1
	wlRegistryID       uint32 = 2
	wlSyncCallbackID   uint32 = 3
	wlDisplaySyncOp    uint16 = 0
	wlDisplayGetRegOp  uint16 = 1
	wlDisplayErrorOp   uint16 = 0
	wlRegistryGlobalOp uint16 = 0
	wlCallbackDoneOp   uint16 = 0
	wlProbeTimeout            = 500 * time.Millisecond
	wlMaxMsgSize              = 65536
	wlMaxEvents               = 512
	wlMaxGlobals              = 512
)

func waylandByteOrder() binary.ByteOrder {
	var v uint16 = 1
	if *(*byte)(unsafe.Pointer(&v)) == 1 {
		return binary.LittleEndian
	}
	return binary.BigEndian
}

func waylandSocketPath() string {
	disp := os.Getenv("WAYLAND_DISPLAY")
	if disp == "" {
		return ""
	}
	if filepath.IsAbs(disp) {
		return disp
	}
	rt := os.Getenv("XDG_RUNTIME_DIR")
	if rt == "" {
		return ""
	}
	return filepath.Join(rt, disp)
}

// WaylandInfo performs a zero-CGO Unix socket Wayland wire protocol probe
// (wl_display.get_registry + wl_display.sync) and returns whether a Wayland
// compositor responded along with the advertised wl_registry.global interface
// names (e.g. wl_compositor, wl_shm, xdg_wm_base). Surface creation keeps
// automatic X11 fallback so WSLg/X11 environments remain supported.
func WaylandInfo() (available bool, globals []string) {
	sock := waylandSocketPath()
	if sock == "" {
		return false, nil
	}
	return probeWaylandSocket(sock)
}

func probeWaylandSocket(sockPath string) (available bool, globals []string) {
	conn, err := net.DialTimeout("unix", sockPath, wlProbeTimeout)
	if err != nil {
		return false, nil
	}
	defer func() { _ = conn.Close() }()
	_ = conn.SetDeadline(time.Now().Add(wlProbeTimeout))

	bo := waylandByteOrder()

	// Pipeline wl_display.get_registry(new_id=2) and wl_display.sync(new_id=3).
	var req [24]byte
	bo.PutUint32(req[0:4], wlDisplayID)
	bo.PutUint32(req[4:8], (uint32(12)<<16)|uint32(wlDisplayGetRegOp))
	bo.PutUint32(req[8:12], wlRegistryID)

	bo.PutUint32(req[12:16], wlDisplayID)
	bo.PutUint32(req[16:20], (uint32(12)<<16)|uint32(wlDisplaySyncOp))
	bo.PutUint32(req[20:24], wlSyncCallbackID)

	if _, err := conn.Write(req[:]); err != nil {
		return false, nil
	}

	var hdr [8]byte
	var payload []byte
	for i := 0; i < wlMaxEvents; i++ {
		if _, err := io.ReadFull(conn, hdr[:]); err != nil {
			break
		}
		objID := bo.Uint32(hdr[0:4])
		sizeOp := bo.Uint32(hdr[4:8])
		size := int(sizeOp >> 16)
		op := uint16(sizeOp & 0xFFFF)
		if size < 8 || size > wlMaxMsgSize {
			return false, nil
		}
		plen := size - 8
		if cap(payload) < plen {
			payload = make([]byte, plen)
		} else {
			payload = payload[:plen]
		}
		if plen > 0 {
			if _, err := io.ReadFull(conn, payload); err != nil {
				break
			}
		}

		if objID == wlDisplayID && op == wlDisplayErrorOp {
			return false, nil
		}
		if objID == wlRegistryID && op == wlRegistryGlobalOp && len(payload) >= 12 {
			// name(u32), ifaceLen(u32), ifaceBytes(padded to 4), version(u32)
			ifaceLen := int(bo.Uint32(payload[4:8]))
			if ifaceLen > 0 && 8+ifaceLen <= len(payload) && len(globals) < wlMaxGlobals {
				name := strings.TrimRight(string(payload[8:8+ifaceLen]), "\x00")
				if name != "" {
					globals = append(globals, name)
				}
			}
			continue
		}
		if objID == wlSyncCallbackID && op == wlCallbackDoneOp {
			return true, globals
		}
	}

	if len(globals) > 0 {
		return true, globals
	}
	return false, nil
}
