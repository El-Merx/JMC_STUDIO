//go:build windows

package main

import (
	"fmt"
	"os/exec"
	"runtime"
	"sync"
	"syscall"
	"unsafe"
)

const (
	createNoWindow      = 0x08000000
	wsPopup             = 0x80000000
	wsVisible           = 0x10000000
	wsBorder            = 0x00800000
	wsChild             = 0x40000000
	wsExTopmost         = 0x00000008
	wsExAppWindow       = 0x00040000
	swShow              = 5
	wmCreate            = 0x0001
	wmDestroy           = 0x0002
	wmPaint             = 0x000F
	wmClose             = 0x0010
	wmCtlColorStatic    = 0x0138
	wmAppUpdate         = 0x8001
	wmAppClose          = 0x8002
	pbmSetRange32       = 0x0406
	pbmSetPos           = 0x0402
	pbmSetMarquee       = 0x040A
	pbsSmooth           = 0x01
	pbsMarquee          = 0x08
	smCxScreen          = 0
	smCyScreen          = 1
	transparentBk       = 1
	errorAlreadyExists  = 183
	ssLeft              = 0x0000
	wmSetFont           = 0x0030
	fwBold              = 700
	fwNormal            = 400
	defaultCharset      = 1
	cleartypeQuality    = 5
	ffDontCare          = 0
	outDefaultPrecis    = 0
	clipDefaultPrecis   = 0
)

var (
	user32               = syscall.NewLazyDLL("user32.dll")
	kernel32             = syscall.NewLazyDLL("kernel32.dll")
	gdi32                = syscall.NewLazyDLL("gdi32.dll")
	comctl32             = syscall.NewLazyDLL("comctl32.dll")
	procRegisterClassExW = user32.NewProc("RegisterClassExW")
	procCreateWindowExW  = user32.NewProc("CreateWindowExW")
	procShowWindow       = user32.NewProc("ShowWindow")
	procUpdateWindow     = user32.NewProc("UpdateWindow")
	procGetMessageW      = user32.NewProc("GetMessageW")
	procTranslateMessage = user32.NewProc("TranslateMessage")
	procDispatchMessageW = user32.NewProc("DispatchMessageW")
	procPostMessageW     = user32.NewProc("PostMessageW")
	procSendMessageW     = user32.NewProc("SendMessageW")
	procPostQuitMessage  = user32.NewProc("PostQuitMessage")
	procDefWindowProcW   = user32.NewProc("DefWindowProcW")
	procDestroyWindow    = user32.NewProc("DestroyWindow")
	procSetWindowTextW   = user32.NewProc("SetWindowTextW")
	procGetSystemMetrics = user32.NewProc("GetSystemMetrics")
	procMessageBoxW      = user32.NewProc("MessageBoxW")
	procSetForegroundWnd = user32.NewProc("SetForegroundWindow")
	procGetModuleHandleW = kernel32.NewProc("GetModuleHandleW")
	procCreateMutexW     = kernel32.NewProc("CreateMutexW")
	procCloseHandle      = kernel32.NewProc("CloseHandle")
	procCreateSolidBrush = gdi32.NewProc("CreateSolidBrush")
	procCreateFontW      = gdi32.NewProc("CreateFontW")
	procSetTextColor     = gdi32.NewProc("SetTextColor")
	procSetBkMode        = gdi32.NewProc("SetBkMode")
	procDeleteObject     = gdi32.NewProc("DeleteObject")
	procInitCommonCtrls  = comctl32.NewProc("InitCommonControlsEx")
)

type wndClassExW struct {
	cbSize        uint32
	style         uint32
	lpfnWndProc   uintptr
	cbClsExtra    int32
	cbWndExtra    int32
	hInstance     uintptr
	hIcon         uintptr
	hCursor       uintptr
	hbrBackground uintptr
	lpszMenuName  *uint16
	lpszClassName *uint16
	hIconSm       uintptr
}

type winMsg struct {
	hwnd    uintptr
	message uint32
	wParam  uintptr
	lParam  uintptr
	time    uint32
	ptX     int32
	ptY     int32
}

type initCommonControlsEx struct {
	dwSize uint32
	dwICC  uint32
}

// hideProcessWindow suppresses the console window via CREATE_NO_WINDOW ONLY.
// Critically, we do NOT set HideWindow=true (SW_HIDE), because SW_HIDE hides
// the first WinForms ShowDialog() window spawned inside PowerShell!
func hideProcessWindow(cmd *exec.Cmd) {
	cmd.SysProcAttr = &syscall.SysProcAttr{
		CreationFlags: createNoWindow,
	}
}

func showFatalGuiError(title, message string) {
	tPtr, _ := syscall.UTF16PtrFromString(title)
	mPtr, _ := syscall.UTF16PtrFromString(message)
	// MB_OK | MB_ICONERROR | MB_TOPMOST = 0x00040010
	_, _, _ = procMessageBoxW.Call(0, uintptr(unsafe.Pointer(mPtr)), uintptr(unsafe.Pointer(tPtr)), 0x00040010)
}

func acquireSingleInstanceMutex(name string) (func(), error) {
	nPtr, _ := syscall.UTF16PtrFromString(name)
	h, _, lastErr := procCreateMutexW.Call(0, 0, uintptr(unsafe.Pointer(nPtr)))
	if h == 0 {
		return func() {}, fmt.Errorf("no se pudo inicializar bloqueo de instalacion: %v", lastErr)
	}
	if errno, ok := lastErr.(syscall.Errno); ok && errno == errorAlreadyExists {
		_, _, _ = procCloseHandle.Call(h)
		return func() {}, fmt.Errorf("ya hay otra instalacion de JMC Studio ATLAS en curso")
	}
	return func() {
		_, _, _ = procCloseHandle.Call(h)
	}, nil
}

type bootstrapUI struct {
	mu       sync.Mutex
	hwnd     uintptr
	lblTitle uintptr
	lblStat  uintptr
	lblSub   uintptr
	prog     uintptr
	bgBrush  uintptr
	fontHdr  uintptr
	fontTxt  uintptr
	status   string
	sub      string
	percent  int
	done     chan struct{}
	ready    chan struct{}
}

var (
	activeUI   *bootstrapUI
	activeUIMu sync.Mutex
)

func rgb(r, g, b uint32) uintptr {
	return uintptr(r | (g << 8) | (b << 16))
}

func bootstrapWndProc(hwnd uintptr, msg uint32, wParam, lParam uintptr) uintptr {
	activeUIMu.Lock()
	ui := activeUI
	activeUIMu.Unlock()

	switch msg {
	case wmCtlColorStatic:
		if ui != nil {
			_, _, _ = procSetBkMode.Call(wParam, transparentBk)
			if lParam == ui.lblTitle {
				_, _, _ = procSetTextColor.Call(wParam, rgb(82, 217, 199))
			} else if lParam == ui.lblSub {
				_, _, _ = procSetTextColor.Call(wParam, rgb(158, 172, 189))
			} else {
				_, _, _ = procSetTextColor.Call(wParam, rgb(237, 241, 247))
			}
			return ui.bgBrush
		}
	case wmAppUpdate:
		if ui != nil {
			ui.mu.Lock()
			st := ui.status
			sub := ui.sub
			pct := ui.percent
			ui.mu.Unlock()
			if ui.lblStat != 0 {
				p, _ := syscall.UTF16PtrFromString(st)
				_, _, _ = procSetWindowTextW.Call(ui.lblStat, uintptr(unsafe.Pointer(p)))
			}
			if ui.lblSub != 0 {
				p, _ := syscall.UTF16PtrFromString(sub)
				_, _, _ = procSetWindowTextW.Call(ui.lblSub, uintptr(unsafe.Pointer(p)))
			}
			if ui.prog != 0 {
				if pct < 0 {
					pct = 0
				}
				if pct > 100 {
					pct = 100
				}
				_, _, _ = procSendMessageW.Call(ui.prog, pbmSetPos, uintptr(pct), 0)
			}
		}
		return 0
	case wmAppClose:
		_, _, _ = procDestroyWindow.Call(hwnd)
		return 0
	case wmDestroy:
		_, _, _ = procPostQuitMessage.Call(0)
		return 0
	}
	r, _, _ := procDefWindowProcW.Call(hwnd, uintptr(msg), wParam, lParam)
	return r
}

func startBootstrapUI(title, initialStatus string) *bootstrapUI {
	ui := &bootstrapUI{
		status: initialStatus,
		sub:    "Extrayendo y verificando archivos precompilados sin ventana de consola...",
		done:   make(chan struct{}),
		ready:  make(chan struct{}),
	}
	activeUIMu.Lock()
	activeUI = ui
	activeUIMu.Unlock()

	go func() {
		runtime.LockOSThread()
		defer runtime.UnlockOSThread()
		defer close(ui.done)

		icc := initCommonControlsEx{dwSize: uint32(unsafe.Sizeof(initCommonControlsEx{})), dwICC: 0x00000020}
		_, _, _ = procInitCommonCtrls.Call(uintptr(unsafe.Pointer(&icc)))

		hInst, _, _ := procGetModuleHandleW.Call(0)
		clsName, _ := syscall.UTF16PtrFromString("JMCAtlasSetupBootstrapWnd")
		winTitle, _ := syscall.UTF16PtrFromString(title)

		ui.bgBrush, _, _ = procCreateSolidBrush.Call(rgb(14, 18, 24))
		segoe, _ := syscall.UTF16PtrFromString("Segoe UI")
		ui.fontHdr, _, _ = procCreateFontW.Call(uintptr(^uint32(21)), 0, 0, 0, fwBold, 0, 0, 0, defaultCharset, outDefaultPrecis, clipDefaultPrecis, cleartypeQuality, ffDontCare, uintptr(unsafe.Pointer(segoe)))
		ui.fontTxt, _, _ = procCreateFontW.Call(uintptr(^uint32(14)), 0, 0, 0, fwNormal, 0, 0, 0, defaultCharset, outDefaultPrecis, clipDefaultPrecis, cleartypeQuality, ffDontCare, uintptr(unsafe.Pointer(segoe)))

		wc := wndClassExW{
			cbSize:        uint32(unsafe.Sizeof(wndClassExW{})),
			lpfnWndProc:   syscall.NewCallback(bootstrapWndProc),
			hInstance:     hInst,
			hbrBackground: ui.bgBrush,
			lpszClassName: clsName,
		}
		_, _, _ = procRegisterClassExW.Call(uintptr(unsafe.Pointer(&wc)))

		w, h := int32(520), int32(196)
		sw, _, _ := procGetSystemMetrics.Call(smCxScreen)
		sh, _, _ := procGetSystemMetrics.Call(smCyScreen)
		x := (int32(sw) - w) / 2
		y := (int32(sh) - h) / 2

		hwnd, _, _ := procCreateWindowExW.Call(
			wsExAppWindow|wsExTopmost,
			uintptr(unsafe.Pointer(clsName)),
			uintptr(unsafe.Pointer(winTitle)),
			wsPopup|wsBorder|wsVisible,
			uintptr(x), uintptr(y), uintptr(w), uintptr(h),
			0, 0, hInst, 0,
		)
		ui.hwnd = hwnd
		if hwnd == 0 {
			close(ui.ready)
			return
		}

		staticCls, _ := syscall.UTF16PtrFromString("STATIC")
		hdrText, _ := syscall.UTF16PtrFromString("JMC STUDIO / ATLAS " + installerVersion)
		ui.lblTitle, _, _ = procCreateWindowExW.Call(0, uintptr(unsafe.Pointer(staticCls)), uintptr(unsafe.Pointer(hdrText)), wsChild|wsVisible|ssLeft, 24, 22, 472, 32, hwnd, 0, hInst, 0)
		_, _, _ = procSendMessageW.Call(ui.lblTitle, wmSetFont, ui.fontHdr, 1)

		stText, _ := syscall.UTF16PtrFromString(initialStatus)
		ui.lblStat, _, _ = procCreateWindowExW.Call(0, uintptr(unsafe.Pointer(staticCls)), uintptr(unsafe.Pointer(stText)), wsChild|wsVisible|ssLeft, 24, 66, 472, 24, hwnd, 0, hInst, 0)
		_, _, _ = procSendMessageW.Call(ui.lblStat, wmSetFont, ui.fontTxt, 1)

		progCls, _ := syscall.UTF16PtrFromString("msctls_progress32")
		ui.prog, _, _ = procCreateWindowExW.Call(0, uintptr(unsafe.Pointer(progCls)), 0, wsChild|wsVisible|pbsSmooth, 24, 102, 472, 22, hwnd, 0, hInst, 0)
		_, _, _ = procSendMessageW.Call(ui.prog, pbmSetRange32, 0, 100)
		_, _, _ = procSendMessageW.Call(ui.prog, pbmSetPos, 2, 0)

		subText, _ := syscall.UTF16PtrFromString(ui.sub)
		ui.lblSub, _, _ = procCreateWindowExW.Call(0, uintptr(unsafe.Pointer(staticCls)), uintptr(unsafe.Pointer(subText)), wsChild|wsVisible|ssLeft, 24, 138, 472, 34, hwnd, 0, hInst, 0)
		_, _, _ = procSendMessageW.Call(ui.lblSub, wmSetFont, ui.fontTxt, 1)

		_, _, _ = procShowWindow.Call(hwnd, swShow)
		_, _, _ = procUpdateWindow.Call(hwnd)
		_, _, _ = procSetForegroundWnd.Call(hwnd)
		close(ui.ready)

		var m winMsg
		for {
			r, _, _ := procGetMessageW.Call(uintptr(unsafe.Pointer(&m)), 0, 0, 0)
			if int32(r) <= 0 {
				break
			}
			_, _, _ = procTranslateMessage.Call(uintptr(unsafe.Pointer(&m)))
			_, _, _ = procDispatchMessageW.Call(uintptr(unsafe.Pointer(&m)))
		}
		if ui.fontHdr != 0 {
			_, _, _ = procDeleteObject.Call(ui.fontHdr)
		}
		if ui.fontTxt != 0 {
			_, _, _ = procDeleteObject.Call(ui.fontTxt)
		}
		if ui.bgBrush != 0 {
			_, _, _ = procDeleteObject.Call(ui.bgBrush)
		}
	}()

	<-ui.ready
	return ui
}

func (u *bootstrapUI) Update(status, sub string, percent int) {
	if u == nil || u.hwnd == 0 {
		return
	}
	u.mu.Lock()
	u.status = status
	if sub != "" {
		u.sub = sub
	}
	u.percent = percent
	u.mu.Unlock()
	_, _, _ = procPostMessageW.Call(u.hwnd, wmAppUpdate, 0, 0)
}

func (u *bootstrapUI) Close() {
	if u == nil || u.hwnd == 0 {
		return
	}
	_, _, _ = procPostMessageW.Call(u.hwnd, wmAppClose, 0, 0)
	<-u.done
}
