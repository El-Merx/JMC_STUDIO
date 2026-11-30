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

var kernel = syscall.NewLazyDLL("kernel32.dll")
var ole = syscall.NewLazyDLL("ole32.dll")

type memoryStatus struct {
	Length, Load                                                                      uint32
	Total, Available, TotalPage, AvailPage, TotalVirtual, AvailVirtual, AvailExtended uint64
}
type guid struct {
	A    uint32
	B, C uint16
	D    [8]byte
}

func platform(r *Report) {
	m := memoryStatus{Length: uint32(unsafe.Sizeof(memoryStatus{}))}
	if ok, _, _ := kernel.NewProc("GlobalMemoryStatusEx").Call(uintptr(unsafe.Pointer(&m))); ok != 0 {
		r.MemoryTotal = &m.Total
		r.MemoryAvailable = &m.Available
	}
	if cwd, err := os.Getwd(); err == nil {
		if w, err := syscall.UTF16PtrFromString(cwd); err == nil {
			var free uint64
			if ok, _, _ := kernel.NewProc("GetDiskFreeSpaceExW").Call(uintptr(unsafe.Pointer(w)), uintptr(unsafe.Pointer(&free)), 0, 0); ok != 0 {
				r.DiskAvailable = &free
			}
		}
	}
	r.AudioInputs, r.AudioOutputs, r.AudioStatus = audioEndpoints(r)
	r.GPUs, r.GPUStatus = graphicsAdapters()
	r.ASIORegistered = registeredASIO()
	r.MIDIInputs, r.MIDIOutputs = midiEndpoints()
}
func hresult(v uintptr) bool { return int32(v) >= 0 }
func countEndpoints(en uintptr, flow uintptr) (*uint32, error) {
	table := *(*[5]uintptr)(unsafe.Pointer(*(*uintptr)(unsafe.Pointer(en))))
	var collection uintptr
	hr, _, _ := syscall.SyscallN(table[3], en, flow, 1, uintptr(unsafe.Pointer(&collection)))
	if !hresult(hr) || collection == 0 {
		return nil, fmt.Errorf("EnumAudioEndpoints: 0x%08X", uint32(hr))
	}
	vt := *(*[5]uintptr)(unsafe.Pointer(*(*uintptr)(unsafe.Pointer(collection))))
	defer syscall.SyscallN(vt[2], collection)
	var count uint32
	hr, _, _ = syscall.SyscallN(vt[3], collection, uintptr(unsafe.Pointer(&count)))
	if !hresult(hr) {
		return nil, fmt.Errorf("GetCount: 0x%08X", uint32(hr))
	}
	return &count, nil
}
func audioEndpoints(r *Report) (*uint32, *uint32, string) {
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	hr, _, _ := ole.NewProc("CoInitializeEx").Call(0, 0)
	if !hresult(hr) {
		return nil, nil, fmt.Sprintf("COM no disponible: 0x%08X", uint32(hr))
	}
	defer ole.NewProc("CoUninitialize").Call()
	cls := guid{0xbcde0395, 0xe52f, 0x467c, [8]byte{0x8e, 0x3d, 0xc4, 0x57, 0x92, 0x91, 0x69, 0x2e}}
	iid := guid{0xa95664d2, 0x9614, 0x4f35, [8]byte{0xa7, 0x46, 0xde, 0x8d, 0xb6, 0x36, 0x17, 0xe6}}
	var en uintptr
	hr, _, _ = ole.NewProc("CoCreateInstance").Call(uintptr(unsafe.Pointer(&cls)), 0, 1, uintptr(unsafe.Pointer(&iid)), uintptr(unsafe.Pointer(&en)))
	if !hresult(hr) || en == 0 {
		return nil, nil, fmt.Sprintf("MMDevice no disponible: 0x%08X", uint32(hr))
	}
	vt := *(*[5]uintptr)(unsafe.Pointer(*(*uintptr)(unsafe.Pointer(en))))
	defer syscall.SyscallN(vt[2], en)
	r.WasapiCapture = defaultMixFormat(en, 1)
	r.WasapiRender = defaultMixFormat(en, 0)
	in, e1 := countEndpoints(en, 1)
	out, e2 := countEndpoints(en, 0)
	if e1 != nil || e2 != nil {
		return in, out, fmt.Sprintf("Enumeración parcial: %v / %v", e1, e2)
	}
	return in, out, "Puntos de conexión activos enumerados mediante MMDevice; no prueba ASIO, canales físicos ni streaming WASAPI."
}

// WinMM inventory only. Does not open devices or claim MIDI streaming.
func midiEndpoints() (*uint32, *uint32) {
	sys := os.Getenv("SystemRoot")
	if sys == "" || !filepath.IsAbs(sys) {
		return nil, nil
	}
	dll := syscall.NewLazyDLL(filepath.Join(sys, "System32", "winmm.dll"))
	in, out := dll.NewProc("midiInGetNumDevs"), dll.NewProc("midiOutGetNumDevs")
	if in.Find() != nil || out.Find() != nil {
		return nil, nil
	}
	a, _, _ := in.Call()
	b, _, _ := out.Call()
	x, y := uint32(a), uint32(b)
	return &x, &y
}

// Read the default eConsole endpoint's shared-mode format and device periods.
// No Initialize/Start, capture or audio rendering occurs. These are not measured latencies.
func defaultMixFormat(en, flow uintptr) *MixFormat {
	vt := *(*[5]uintptr)(unsafe.Pointer(*(*uintptr)(unsafe.Pointer(en))))
	var device uintptr
	hr, _, _ := syscall.SyscallN(vt[4], en, flow, 0, uintptr(unsafe.Pointer(&device)))
	if !hresult(hr) || device == 0 {
		return nil
	}
	dv := *(*[4]uintptr)(unsafe.Pointer(*(*uintptr)(unsafe.Pointer(device))))
	defer syscall.SyscallN(dv[2], device)
	iid := guid{0x1cb9ad4c, 0xdbfa, 0x4c32, [8]byte{0xb1, 0x78, 0xc2, 0xf5, 0x68, 0xa7, 0x03, 0xb2}}
	var client uintptr
	hr, _, _ = syscall.SyscallN(dv[3], device, uintptr(unsafe.Pointer(&iid)), 1, 0, uintptr(unsafe.Pointer(&client)))
	if !hresult(hr) || client == 0 {
		return nil
	}
	cv := *(*[10]uintptr)(unsafe.Pointer(*(*uintptr)(unsafe.Pointer(client))))
	defer syscall.SyscallN(cv[2], client)
	var fmtPtr uintptr
	hr, _, _ = syscall.SyscallN(cv[8], client, uintptr(unsafe.Pointer(&fmtPtr)))
	if !hresult(hr) || fmtPtr == 0 {
		return nil
	}
	defer ole.NewProc("CoTaskMemFree").Call(fmtPtr)
	channels := *(*uint16)(unsafe.Pointer(fmtPtr + 2))
	rate := *(*uint32)(unsafe.Pointer(fmtPtr + 4))
	bits := *(*uint16)(unsafe.Pointer(fmtPtr + 14))
	if channels == 0 || rate == 0 || bits == 0 {
		return nil
	}
	var normal, minimum int64
	hr, _, _ = syscall.SyscallN(cv[9], client, uintptr(unsafe.Pointer(&normal)), uintptr(unsafe.Pointer(&minimum)))
	if !hresult(hr) || normal < 0 || minimum < 0 {
		normal = 0
		minimum = 0
	}
	return &MixFormat{Channels: channels, SampleRate: rate, BitsPerSample: bits, DefaultPeriod100ns: normal, MinimumPeriod100ns: minimum}
}
