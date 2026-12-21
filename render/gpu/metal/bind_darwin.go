//go:build darwin && !ios && (amd64 || arm64)

package metal

import (
	"runtime"
	"sync"
	"syscall"
	"unsafe"
)

// Resolve Metal at runtime so binaries built on a headless Mac, or on a machine
// without Metal hardware, never have a load-time dependency on Metal.framework.
//go:cgo_import_dynamic gosx_metal_dlopen dlopen "/usr/lib/libSystem.B.dylib"
//go:cgo_import_dynamic gosx_metal_dlsym dlsym "/usr/lib/libSystem.B.dylib"
//go:cgo_import_dynamic gosx_metal_dlclose dlclose "/usr/lib/libSystem.B.dylib"
//go:cgo_import_dynamic gosx_metal_objc_msgSend objc_msgSend "/usr/lib/libobjc.A.dylib"
//go:cgo_import_dynamic gosx_metal_sel_registerName sel_registerName "/usr/lib/libobjc.A.dylib"
//go:cgo_import_dynamic gosx_metal_objc_retain objc_retain "/usr/lib/libobjc.A.dylib"
//go:cgo_import_dynamic gosx_metal_objc_release objc_release "/usr/lib/libobjc.A.dylib"
//go:cgo_import_dynamic gosx_metal_objc_autoreleasePoolPush objc_autoreleasePoolPush "/usr/lib/libobjc.A.dylib"
//go:cgo_import_dynamic gosx_metal_objc_autoreleasePoolPop objc_autoreleasePoolPop "/usr/lib/libobjc.A.dylib"

var (
	fnmetal_dlopen                   uintptr
	fnmetal_dlsym                    uintptr
	fnmetal_dlclose                  uintptr
	fnmetal_objc_msgSend             uintptr
	fnmetal_sel_registerName         uintptr
	fnmetal_objc_retain              uintptr
	fnmetal_objc_release             uintptr
	fnmetal_objc_autoreleasePoolPush uintptr
	fnmetal_objc_autoreleasePoolPop  uintptr
)

// These gateways use syscall's system-stack C ABI path, matching the desktop
// Darwin bridge. They require neither cgo nor CGO_LDFLAGS.
//
//go:noescape
func syscall_syscall(fn, a1, a2, a3 uintptr) (r1, r2 uintptr, err syscall.Errno)

//go:noescape
func syscall_syscall6(fn, a1, a2, a3, a4, a5, a6 uintptr) (r1, r2 uintptr, err syscall.Errno)

//go:linkname syscall_syscall syscall.syscall
//go:linkname syscall_syscall6 syscall.syscall6

var metalSelectorCache = struct {
	sync.Mutex
	values map[string]uintptr
}{values: make(map[string]uintptr)}

func metalCString(s string) []byte {
	b := make([]byte, len(s)+1)
	copy(b, s)
	return b
}

func metalSelector(name string) uintptr {
	metalSelectorCache.Lock()
	defer metalSelectorCache.Unlock()
	if sel := metalSelectorCache.values[name]; sel != 0 {
		return sel
	}
	nameBytes := metalCString(name)
	sel, _, _ := syscall_syscall(fnmetal_sel_registerName, uintptr(unsafe.Pointer(&nameBytes[0])), 0, 0)
	runtime.KeepAlive(nameBytes)
	metalSelectorCache.values[name] = sel
	return sel
}

func metalSend0(object, selector uintptr) uintptr {
	result, _, _ := syscall_syscall(fnmetal_objc_msgSend, object, selector, 0)
	return result
}

func metalSend1(object, selector, a uintptr) uintptr {
	result, _, _ := syscall_syscall(fnmetal_objc_msgSend, object, selector, a)
	return result
}

func metalSend2(object, selector, a, b uintptr) uintptr {
	result, _, _ := syscall_syscall6(fnmetal_objc_msgSend, object, selector, a, b, 0, 0)
	return result
}

func metalSend3(object, selector, a, b, c uintptr) uintptr {
	result, _, _ := syscall_syscall6(fnmetal_objc_msgSend, object, selector, a, b, c, 0)
	return result
}

func metalSend4(object, selector, a, b, c, d uintptr) uintptr {
	result, _, _ := syscall_syscall6(fnmetal_objc_msgSend, object, selector, a, b, c, d)
	return result
}

func metalRetain(object uintptr) uintptr {
	if object == 0 {
		return 0
	}
	result, _, _ := syscall_syscall(fnmetal_objc_retain, object, 0, 0)
	return result
}

func metalRelease(object uintptr) {
	if object != 0 {
		_, _, _ = syscall_syscall(fnmetal_objc_release, object, 0, 0)
	}
}

func metalAutoreleasePoolPush() uintptr {
	pool, _, _ := syscall_syscall(fnmetal_objc_autoreleasePoolPush, 0, 0, 0)
	return pool
}

func metalAutoreleasePoolPop(pool uintptr) {
	if pool != 0 {
		_, _, _ = syscall_syscall(fnmetal_objc_autoreleasePoolPop, pool, 0, 0)
	}
}

func metalRuntimeSymbol(name string) uintptr {
	nameBytes := metalCString(name)
	// Darwin RTLD_DEFAULT is the pseudo-handle (void *)-2.
	symbol, _, _ := syscall_syscall(fnmetal_dlsym, ^uintptr(1), uintptr(unsafe.Pointer(&nameBytes[0])), 0)
	runtime.KeepAlive(nameBytes)
	return symbol
}

func metalOpenLibrary(path string) uintptr {
	pathBytes := metalCString(path)
	handle, _, _ := syscall_syscall(fnmetal_dlopen, uintptr(unsafe.Pointer(&pathBytes[0])), 2|4, 0)
	runtime.KeepAlive(pathBytes)
	return handle
}

func metalLookupSymbol(handle uintptr, name string) uintptr {
	nameBytes := metalCString(name)
	symbol, _, _ := syscall_syscall(fnmetal_dlsym, handle, uintptr(unsafe.Pointer(&nameBytes[0])), 0)
	runtime.KeepAlive(nameBytes)
	return symbol
}

func metalCloseLibrary(handle uintptr) {
	if handle != 0 {
		_, _, _ = syscall_syscall(fnmetal_dlclose, handle, 0, 0)
	}
}
