//go:build windows && amd64

package main

import (
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"syscall"
	"unsafe"
)

// Matches DXGI_ADAPTER_DESC1 on Windows x64. Do not include the LUID in reports.
type adapterDesc struct {
	Description                                   [128]uint16
	Vendor, Device, Subsystem, Revision           uint32
	DedicatedVideo, DedicatedSystem, SharedSystem uintptr
	LUIDLow                                       uint32
	LUIDHigh                                      int32
	Flags                                         uint32
}

func graphicsAdapters() ([]GPU, string) {
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	sys := os.Getenv("SystemRoot")
	if sys == "" || !filepath.IsAbs(sys) {
		return nil, "SystemRoot no disponible"
	}
	dll := syscall.NewLazyDLL(filepath.Join(sys, "System32", "dxgi.dll"))
	proc := dll.NewProc("CreateDXGIFactory1")
	if err := proc.Find(); err != nil {
		return nil, "DXGI no disponible"
	}
	iid := guid{0x770aae78, 0xf26f, 0x4dba, [8]byte{0xa8, 0x29, 0x25, 0x3c, 0x83, 0xd1, 0xb3, 0x87}}
	var factory uintptr
	hr, _, _ := proc.Call(uintptr(unsafe.Pointer(&iid)), uintptr(unsafe.Pointer(&factory)))
	if !hresult(hr) || factory == 0 {
		return nil, fmt.Sprintf("CreateDXGIFactory1: 0x%08X", uint32(hr))
	}
	vt := *(*[14]uintptr)(unsafe.Pointer(*(*uintptr)(unsafe.Pointer(factory))))
	defer syscall.SyscallN(vt[2], factory)
	result := []GPU{}
	for i := uintptr(0); i < 32; i++ {
		var a uintptr
		hr, _, _ = syscall.SyscallN(vt[12], factory, i, uintptr(unsafe.Pointer(&a)))
		if uint32(hr) == 0x887a0002 {
			return result, "Inventario DXGI; no demuestra aceleración funcional."
		}
		if !hresult(hr) || a == 0 {
			return result, fmt.Sprintf("Enumeración DXGI incompleta: 0x%08X", uint32(hr))
		}
		av := *(*[11]uintptr)(unsafe.Pointer(*(*uintptr)(unsafe.Pointer(a))))
		var d adapterDesc
		hr, _, _ = syscall.SyscallN(av[10], a, uintptr(unsafe.Pointer(&d)))
		syscall.SyscallN(av[2], a)
		if !hresult(hr) {
			return result, fmt.Sprintf("GetDesc1: 0x%08X", uint32(hr))
		}
		result = append(result, GPU{Name: syscall.UTF16ToString(d.Description[:]), Vendor: d.Vendor, DedicatedMemory: uint64(d.DedicatedVideo), SharedMemory: uint64(d.SharedSystem), Software: d.Flags&2 != 0})
	}
	return result, "Inventario DXGI limitado a 32 adaptadores."
}

// Count registered 64-bit ASIO drivers without instantiating or executing them.
func registeredASIO() *uint32 {
	var key syscall.Handle
	name, _ := syscall.UTF16PtrFromString(`SOFTWARE\ASIO`)
	err := syscall.RegOpenKeyEx(syscall.HKEY_LOCAL_MACHINE, name, 0, syscall.KEY_READ|syscall.KEY_WOW64_64KEY, &key)
	if err == syscall.ERROR_FILE_NOT_FOUND {
		v := uint32(0)
		return &v
	}
	if err != nil {
		return nil
	}
	defer syscall.RegCloseKey(key)
	var count uint32
	if syscall.RegQueryInfoKey(key, nil, nil, nil, &count, nil, nil, nil, nil, nil, nil, nil) != nil {
		return nil
	}
	return &count
}
