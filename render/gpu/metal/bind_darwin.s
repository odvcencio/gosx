//go:build darwin && !ios && (amd64 || arm64)

#include "textflag.h"

TEXT gosx_metal_dlopen_trampoline<>(SB),NOSPLIT,$0-0
	JMP gosx_metal_dlopen(SB)
GLOBL ·fnmetal_dlopen(SB), RODATA, $8
DATA ·fnmetal_dlopen(SB)/8, $gosx_metal_dlopen_trampoline<>(SB)

TEXT gosx_metal_dlsym_trampoline<>(SB),NOSPLIT,$0-0
	JMP gosx_metal_dlsym(SB)
GLOBL ·fnmetal_dlsym(SB), RODATA, $8
DATA ·fnmetal_dlsym(SB)/8, $gosx_metal_dlsym_trampoline<>(SB)

TEXT gosx_metal_dlclose_trampoline<>(SB),NOSPLIT,$0-0
	JMP gosx_metal_dlclose(SB)
GLOBL ·fnmetal_dlclose(SB), RODATA, $8
DATA ·fnmetal_dlclose(SB)/8, $gosx_metal_dlclose_trampoline<>(SB)

TEXT gosx_metal_objc_msgSend_trampoline<>(SB),NOSPLIT,$0-0
	JMP gosx_metal_objc_msgSend(SB)
GLOBL ·fnmetal_objc_msgSend(SB), RODATA, $8
DATA ·fnmetal_objc_msgSend(SB)/8, $gosx_metal_objc_msgSend_trampoline<>(SB)

TEXT gosx_metal_sel_registerName_trampoline<>(SB),NOSPLIT,$0-0
	JMP gosx_metal_sel_registerName(SB)
GLOBL ·fnmetal_sel_registerName(SB), RODATA, $8
DATA ·fnmetal_sel_registerName(SB)/8, $gosx_metal_sel_registerName_trampoline<>(SB)

TEXT gosx_metal_objc_retain_trampoline<>(SB),NOSPLIT,$0-0
	JMP gosx_metal_objc_retain(SB)
GLOBL ·fnmetal_objc_retain(SB), RODATA, $8
DATA ·fnmetal_objc_retain(SB)/8, $gosx_metal_objc_retain_trampoline<>(SB)

TEXT gosx_metal_objc_release_trampoline<>(SB),NOSPLIT,$0-0
	JMP gosx_metal_objc_release(SB)
GLOBL ·fnmetal_objc_release(SB), RODATA, $8
DATA ·fnmetal_objc_release(SB)/8, $gosx_metal_objc_release_trampoline<>(SB)

TEXT gosx_metal_objc_autoreleasePoolPush_trampoline<>(SB),NOSPLIT,$0-0
	JMP gosx_metal_objc_autoreleasePoolPush(SB)
GLOBL ·fnmetal_objc_autoreleasePoolPush(SB), RODATA, $8
DATA ·fnmetal_objc_autoreleasePoolPush(SB)/8, $gosx_metal_objc_autoreleasePoolPush_trampoline<>(SB)

TEXT gosx_metal_objc_autoreleasePoolPop_trampoline<>(SB),NOSPLIT,$0-0
	JMP gosx_metal_objc_autoreleasePoolPop(SB)
GLOBL ·fnmetal_objc_autoreleasePoolPop(SB), RODATA, $8
DATA ·fnmetal_objc_autoreleasePoolPop(SB)/8, $gosx_metal_objc_autoreleasePoolPop_trampoline<>(SB)
