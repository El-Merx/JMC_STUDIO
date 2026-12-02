// Win32 IPlugView host window with STA COM (OleInitialize), full Per-Monitor DPI V2,
// IPlugViewContentScaleSupport negotiation, AdjustWindowRectExForDpi, WM_DPICHANGED,
// re-entrancy-safe resizeView/WM_SIZE, and JSON supervisor IPC (BUG-009).
#include "host_core.h"
#include "pluginterfaces/gui/iplugviewcontentscalesupport.h"
#include <objbase.h>
#include <cstdio>
#include <deque>
#include <iostream>
#include <mutex>
#include <thread>

using namespace jmchost;

namespace {
constexpr UINT WM_JMC_IPC = WM_APP + 10;
#ifndef WM_DPICHANGED
#define WM_DPICHANGED 0x02E0
#endif

struct GuiIpcCmd {
    std::string cmd;
    ParamID id = 0;
    double plain = 0.0;
    std::string path;
};

static UINT getWindowDpiSafe(HWND hwnd) {
    HMODULE u32 = GetModuleHandleW(L"user32.dll");
    if (u32) {
        using GetDpiForWindowFn = UINT(WINAPI*)(HWND);
        auto fn = reinterpret_cast<GetDpiForWindowFn>(GetProcAddress(u32, "GetDpiForWindow"));
        if (fn && hwnd) {
            UINT d = fn(hwnd);
            if (d >= 48 && d <= 480) return d;
        }
        using GetDpiForSystemFn = UINT(WINAPI*)();
        auto fnSys = reinterpret_cast<GetDpiForSystemFn>(GetProcAddress(u32, "GetDpiForSystem"));
        if (fnSys) {
            UINT d = fnSys();
            if (d >= 48 && d <= 480) return d;
        }
    }
    HDC hdc = GetDC(hwnd);
    UINT dpi = 96;
    if (hdc) {
        int logX = GetDeviceCaps(hdc, LOGPIXELSX);
        if (logX >= 48 && logX <= 480) dpi = static_cast<UINT>(logX);
        ReleaseDC(hwnd, hdc);
    }
    return dpi;
}

static void adjustWindowRectForDpiSafe(RECT* rc, DWORD style, DWORD exStyle, UINT dpi) {
    HMODULE u32 = GetModuleHandleW(L"user32.dll");
    if (u32) {
        using AdjustDpiFn = BOOL(WINAPI*)(LPRECT, DWORD, BOOL, DWORD, UINT);
        auto fn = reinterpret_cast<AdjustDpiFn>(GetProcAddress(u32, "AdjustWindowRectExForDpi"));
        if (fn && fn(rc, style, FALSE, exStyle, dpi)) return;
    }
    AdjustWindowRectEx(rc, style, FALSE, exStyle);
}

static void enablePerMonitorDpi() {
    HMODULE u32 = GetModuleHandleW(L"user32.dll");
    if (!u32) return;
    using SetProcDpiFn = BOOL(WINAPI*)(HANDLE);
    auto fnProc = reinterpret_cast<SetProcDpiFn>(GetProcAddress(u32, "SetProcessDpiAwarenessContext"));
    if (fnProc) fnProc(reinterpret_cast<HANDLE>(static_cast<intptr_t>(-4))); // DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2
    using SetThreadDpiFn = HANDLE(WINAPI*)(HANDLE);
    auto fnThread = reinterpret_cast<SetThreadDpiFn>(GetProcAddress(u32, "SetThreadDpiAwarenessContext"));
    if (fnThread) fnThread(reinterpret_cast<HANDLE>(static_cast<intptr_t>(-4)));
}

static bool writeStateBytes(const std::string& path, const std::vector<uint8_t>& bytes) {
    if (path.empty()) return false;
#if defined(_WIN32)
    std::wstring wp = Module::utf8ToWide(path);
    FILE* f = _wfopen(wp.c_str(), L"wb");
#else
    FILE* f = std::fopen(path.c_str(), "wb");
#endif
    if (!f) return false;
    size_t w = bytes.empty() ? 0 : std::fwrite(bytes.data(), 1, bytes.size(), f);
    std::fclose(f);
    return w == bytes.size();
}

static std::string jsonEscape(const std::string& s) {
    std::string o;
    for (char c : s) {
        if (c == '"' || c == '\\') o.push_back('\\');
        if (static_cast<unsigned char>(c) >= 0x20) o.push_back(c);
    }
    return o;
}

struct GuiContext {
    Hosted* hosted = nullptr;
    IPlugView* view = nullptr;
    IPlugViewContentScaleSupport* scaleSupport = nullptr;
    HWND hwnd = nullptr;
    DWORD style = WS_OVERLAPPEDWINDOW;
    DWORD exStyle = 0;
    UINT dpi = 96;
    float scaleFactor = 1.0f;
    bool inResize = false;
    bool attached = false;
    std::string stateOutPath;
    std::mutex mtx;
    std::deque<GuiIpcCmd> queue;
};

static void applyWindowClientSize(GuiContext* ctx, int reqW, int reqH, bool notifyView) {
    if (!ctx || !ctx->hwnd || !IsWindow(ctx->hwnd)) return;
    int w = std::max<int>(160, reqW);
    int h = std::max<int>(100, reqH);
    if (ctx->view && ctx->view->canResize() == kResultTrue) {
        ViewRect c = {0, 0, w, h};
        if (ctx->view->checkSizeConstraint(&c) == kResultOk) {
            if (c.right - c.left >= 160) w = c.right - c.left;
            if (c.bottom - c.top >= 100) h = c.bottom - c.top;
        }
    }
    UINT dpi = getWindowDpiSafe(ctx->hwnd);
    ctx->dpi = dpi;
    RECT rc = {0, 0, w, h};
    adjustWindowRectForDpiSafe(&rc, ctx->style, ctx->exStyle, dpi);
    int winW = rc.right - rc.left;
    int winH = rc.bottom - rc.top;

    // Clamp to monitor work area only if larger than screen (preserving aspect ratio? never shrink below plugin min)
    HMONITOR mon = MonitorFromWindow(ctx->hwnd, MONITOR_DEFAULTTONEAREST);
    MONITORINFO mi = {};
    mi.cbSize = sizeof(mi);
    if (GetMonitorInfoW(mon, &mi)) {
        int maxW = std::max<int>(320, mi.rcWork.right - mi.rcWork.left);
        int maxH = std::max<int>(240, mi.rcWork.bottom - mi.rcWork.top);
        if (ctx->view && ctx->view->canResize() == kResultTrue) {
            if (winW > maxW) winW = maxW;
            if (winH > maxH) winH = maxH;
        }
    }

    bool prev = ctx->inResize;
    ctx->inResize = true;
    SetWindowPos(ctx->hwnd, nullptr, 0, 0, winW, winH, SWP_NOMOVE | SWP_NOZORDER | SWP_NOACTIVATE);
    if (notifyView && ctx->view) {
        RECT cr = {};
        GetClientRect(ctx->hwnd, &cr);
        ViewRect nr = {0, 0, std::max<int>(1, cr.right - cr.left), std::max<int>(1, cr.bottom - cr.top)};
        ctx->view->onSize(&nr);
    }
    ctx->inResize = prev;
}

class Frame : public IPlugFrame {
public:
    GuiContext* ctx = nullptr;
    tresult PLUGIN_API queryInterface(const TUID iid, void** obj) override {
        if (!obj) return kInvalidArgument;
        if (FUnknownPrivate::iidEqual(iid, FUnknown::iid) || FUnknownPrivate::iidEqual(iid, IPlugFrame::iid)) {
            *obj = static_cast<IPlugFrame*>(this);
            return kResultOk;
        }
        *obj = nullptr;
        return kNoInterface;
    }
    uint32 PLUGIN_API addRef() override { return 2; }
    uint32 PLUGIN_API release() override { return 1; }
    tresult PLUGIN_API resizeView(IPlugView* view, ViewRect* r) override {
        if (!ctx || !ctx->hwnd || !r || !view) return kInvalidArgument;
        int w = std::max<int>(160, r->right - r->left);
        int h = std::max<int>(100, r->bottom - r->top);
        applyWindowClientSize(ctx, w, h, true);
        return kResultOk;
    }
};

static void processGuiCommands(GuiContext* ctx) {
    if (!ctx || !ctx->hosted) return;
    std::deque<GuiIpcCmd> local;
    {
        std::lock_guard<std::mutex> lk(ctx->mtx);
        local.swap(ctx->queue);
    }
    for (const GuiIpcCmd& c : local) {
        if (c.cmd == "focus") {
            if (ctx->hwnd && IsWindow(ctx->hwnd)) {
                if (IsIconic(ctx->hwnd)) ShowWindow(ctx->hwnd, SW_RESTORE);
                else ShowWindow(ctx->hwnd, SW_SHOW);
                SetForegroundWindow(ctx->hwnd);
            }
            std::printf("{\"ok\":true,\"event\":\"gui_focused\"}\n");
            std::fflush(stdout);
        } else if (c.cmd == "set_param") {
            ctx->hosted->setParamPlain(c.id, c.plain);
            double norm = ctx->hosted->ctrl ? ctx->hosted->ctrl->getParamNormalized(c.id) : 0.0;
            if (ctx->hwnd) InvalidateRect(ctx->hwnd, nullptr, TRUE);
            std::printf("{\"ok\":true,\"event\":\"param_synced\",\"id\":%u,\"plain\":%.9f,\"normalized\":%.9f}\n",
                        static_cast<unsigned>(c.id), c.plain, norm);
            std::fflush(stdout);
        } else if (c.cmd == "simulate_gui_edit") {
            if (ctx->hosted->ctrl) {
                double norm = ctx->hosted->ctrl->plainParamToNormalized(c.id, c.plain);
                ctx->hosted->ctrl->setParamNormalized(c.id, norm);
                ctx->hosted->handler.beginEdit(c.id);
                ctx->hosted->handler.performEdit(c.id, norm);
                ctx->hosted->handler.endEdit(c.id);
                if (!ctx->stateOutPath.empty()) writeStateBytes(ctx->stateOutPath, ctx->hosted->getState());
                if (ctx->hwnd) InvalidateRect(ctx->hwnd, nullptr, TRUE);
            }
        } else if (c.cmd == "save_state") {
            std::string target = c.path.empty() ? ctx->stateOutPath : c.path;
            bool ok = writeStateBytes(target, ctx->hosted->getState());
            std::printf("{\"ok\":%s,\"event\":\"state_saved\"}\n", ok ? "true" : "false");
            std::fflush(stdout);
        } else if (c.cmd == "close") {
            if (ctx->hwnd && IsWindow(ctx->hwnd)) PostMessageW(ctx->hwnd, WM_CLOSE, 0, 0);
        }
    }
}

LRESULT CALLBACK WndProc(HWND h, UINT m, WPARAM w, LPARAM l) {
    if (m == WM_NCCREATE) {
        auto* cs = reinterpret_cast<CREATESTRUCTW*>(l);
        SetWindowLongPtrW(h, GWLP_USERDATA, reinterpret_cast<LONG_PTR>(cs->lpCreateParams));
    }
    auto* ctx = reinterpret_cast<GuiContext*>(GetWindowLongPtrW(h, GWLP_USERDATA));
    if (m == WM_JMC_IPC && ctx) {
        processGuiCommands(ctx);
        return 0;
    }
    if (m == WM_DPICHANGED && ctx && ctx->view) {
        UINT newDpi = HIWORD(w);
        if (newDpi < 48 || newDpi > 480) newDpi = getWindowDpiSafe(h);
        ctx->dpi = newDpi;
        float nextScale = static_cast<float>(newDpi) / 96.0f;
        ctx->scaleFactor = nextScale;
        const auto* suggested = reinterpret_cast<const RECT*>(l);
        bool prev = ctx->inResize;
        ctx->inResize = true;
        if (suggested) {
            SetWindowPos(h, nullptr, suggested->left, suggested->top,
                         suggested->right - suggested->left, suggested->bottom - suggested->top,
                         SWP_NOZORDER | SWP_NOACTIVATE);
        }
        ctx->inResize = prev;
        if (ctx->scaleSupport) {
            ctx->scaleSupport->setContentScaleFactor(nextScale);
        }
        // Re-sync exact client rect with plugin's updated DPI size
        ViewRect vr = {};
        if (ctx->view->getSize(&vr) == kResultOk && (vr.right - vr.left) >= 160 && (vr.bottom - vr.top) >= 100) {
            applyWindowClientSize(ctx, vr.right - vr.left, vr.bottom - vr.top, true);
        }
        return 0;
    }
    if (m == WM_SIZING && ctx && ctx->view && !ctx->inResize && ctx->view->canResize() == kResultTrue) {
        auto* rcWin = reinterpret_cast<RECT*>(l);
        RECT chrome = {0, 0, 0, 0};
        adjustWindowRectForDpiSafe(&chrome, ctx->style, ctx->exStyle, getWindowDpiSafe(h));
        int chromeW = chrome.right - chrome.left;
        int chromeH = chrome.bottom - chrome.top;
        int cw = std::max<int>(160, (rcWin->right - rcWin->left) - chromeW);
        int ch = std::max<int>(100, (rcWin->bottom - rcWin->top) - chromeH);
        ViewRect vr = {0, 0, cw, ch};
        if (ctx->view->checkSizeConstraint(&vr) == kResultOk) {
            int nw = std::max<int>(160, vr.right - vr.left) + chromeW;
            int nh = std::max<int>(100, vr.bottom - vr.top) + chromeH;
            if (w == WMSZ_LEFT || w == WMSZ_TOPLEFT || w == WMSZ_BOTTOMLEFT) rcWin->left = rcWin->right - nw;
            else rcWin->right = rcWin->left + nw;
            if (w == WMSZ_TOP || w == WMSZ_TOPLEFT || w == WMSZ_TOPRIGHT) rcWin->top = rcWin->bottom - nh;
            else rcWin->bottom = rcWin->top + nh;
            return TRUE;
        }
    }
    if (m == WM_SIZE && ctx && ctx->view && !ctx->inResize && ctx->attached && w != SIZE_MINIMIZED) {
        int cw = LOWORD(l);
        int ch = HIWORD(l);
        if (cw > 0 && ch > 0) {
            ViewRect vr = {0, 0, cw, ch};
            if (ctx->view->canResize() == kResultTrue) {
                ctx->view->checkSizeConstraint(&vr);
                bool prev = ctx->inResize;
                ctx->inResize = true;
                ctx->view->onSize(&vr);
                ctx->inResize = prev;
            }
        }
    }
    if (m == WM_SETFOCUS && ctx && ctx->view) {
        ctx->view->onFocus(true);
    }
    if (m == WM_KILLFOCUS && ctx && ctx->view) {
        ctx->view->onFocus(false);
    }
    if (m == WM_CLOSE) {
        DestroyWindow(h);
        return 0;
    }
    if (m == WM_DESTROY) {
        PostQuitMessage(0);
        return 0;
    }
    return DefWindowProcW(h, m, w, l);
}
}  // namespace

int cmdGui(Hosted& h, const std::string& stateOutPath) {
    HRESULT hrOle = OleInitialize(nullptr);
    bool oleOk = SUCCEEDED(hrOle);
    enablePerMonitorDpi();

    if (!h.ctrl) {
        std::printf("{\"ok\":false,\"error\":\"no_edit_controller\",\"message\":\"El plugin no expone IEditController.\"}\n");
        std::fflush(stdout);
        if (oleOk) OleUninitialize();
        return 1;
    }
    h.handler.printEdits = true;
    IPlugView* view = h.ctrl->createView(ViewType::kEditor);
    if (!view) {
        std::printf("{\"ok\":false,\"error\":\"no_editor_view\",\"message\":\"El plugin no incluye vista grafica nativa (createView devolvio null).\"}\n");
        std::fflush(stdout);
        if (oleOk) OleUninitialize();
        return 1;
    }
    if (view->isPlatformTypeSupported(kPlatformTypeHWND) != kResultTrue) {
        std::printf("{\"ok\":false,\"error\":\"hwnd_not_supported\",\"message\":\"El plugin no soporta ventana Win32 HWND.\"}\n");
        std::fflush(stdout);
        view->release();
        if (oleOk) OleUninitialize();
        return 1;
    }

    // Query optional Steinberg IPlugViewContentScaleSupport (critical for JUCE / Toontrack SD3 / EZdrummer / EZbass on HiDPI!)
    IPlugViewContentScaleSupport* scaleSupport = nullptr;
    if (view->queryInterface(IPlugViewContentScaleSupport::iid, reinterpret_cast<void**>(&scaleSupport)) != kResultOk) {
        scaleSupport = nullptr;
    }

    HINSTANCE inst = GetModuleHandleW(nullptr);
    WNDCLASSW wc = {};
    wc.style = CS_HREDRAW | CS_VREDRAW;
    wc.lpfnWndProc = WndProc;
    wc.hInstance = inst;
    wc.lpszClassName = L"JMCVst3HostWindow";
    wc.hCursor = LoadCursor(nullptr, IDC_ARROW);
    wc.hbrBackground = CreateSolidBrush(RGB(17, 21, 30));
    RegisterClassW(&wc);

    const UINT initialDpi = getWindowDpiSafe(nullptr);
    const float initialScale = static_cast<float>(initialDpi) / 96.0f;

    // Notify content scale BEFORE getSize/attached when supported (per Steinberg VST3 3.6.6 spec)
    bool scaleHandled = false;
    if (scaleSupport) {
        scaleHandled = (scaleSupport->setContentScaleFactor(initialScale) == kResultTrue);
    }

    ViewRect vr = {0, 0, 640, 420};
    view->getSize(&vr);
    int clientW = std::max<int>(320, vr.right - vr.left);
    int clientH = std::max<int>(200, vr.bottom - vr.top);

    const bool resizable = (view->canResize() == kResultTrue);
    DWORD style = resizable ? WS_OVERLAPPEDWINDOW : (WS_OVERLAPPED | WS_CAPTION | WS_SYSMENU | WS_MINIMIZEBOX);
    DWORD exStyle = 0;

    RECT rc = {0, 0, clientW, clientH};
    adjustWindowRectForDpiSafe(&rc, style, exStyle, initialDpi);
    int winW = rc.right - rc.left;
    int winH = rc.bottom - rc.top;

    RECT workArea = {0, 0, 1280, 720};
    SystemParametersInfoW(SPI_GETWORKAREA, 0, &workArea, 0);
    int workW = std::max<int>(400, workArea.right - workArea.left);
    int workH = std::max<int>(300, workArea.bottom - workArea.top);
    int posX = workArea.left + std::max<int>(16, (workW - winW) / 2);
    int posY = workArea.top + std::max<int>(16, (workH - winH) / 2);

    std::wstring title = Module::utf8ToWide("JMC SIGNAL HOST - " + h.name());
    GuiContext ctx;
    ctx.hosted = &h;
    ctx.view = view;
    ctx.scaleSupport = scaleSupport;
    ctx.style = style;
    ctx.exStyle = exStyle;
    ctx.dpi = initialDpi;
    ctx.scaleFactor = initialScale;
    ctx.stateOutPath = stateOutPath;

    HWND hwnd = CreateWindowExW(exStyle, L"JMCVst3HostWindow", title.c_str(), style,
                                posX, posY, winW, winH, nullptr, nullptr, inst, &ctx);
    if (!hwnd) {
        std::printf("{\"ok\":false,\"error\":\"window_create_failed\",\"code\":%lu}\n", static_cast<unsigned long>(GetLastError()));
        std::fflush(stdout);
        if (scaleSupport) scaleSupport->release();
        view->release();
        if (oleOk) OleUninitialize();
        return 1;
    }
    ctx.hwnd = hwnd;

    Frame frame;
    frame.ctx = &ctx;
    view->setFrame(&frame);
    tresult att = view->attached(hwnd, kPlatformTypeHWND);
    if (att != kResultOk) {
        std::printf("{\"ok\":false,\"error\":\"attach_failed\",\"code\":%d,\"message\":\"IPlugView::attached rechazo HWND.\"}\n",
                    static_cast<int>(att));
        std::fflush(stdout);
        view->setFrame(nullptr);
        DestroyWindow(hwnd);
        if (scaleSupport) scaleSupport->release();
        view->release();
        if (oleOk) OleUninitialize();
        return 1;
    }
    ctx.attached = true;

    // Re-apply content scale factor using exact HWND monitor DPI after attach (some plugins only react once attached)
    UINT actualDpi = getWindowDpiSafe(hwnd);
    float actualScale = static_cast<float>(actualDpi) / 96.0f;
    ctx.dpi = actualDpi;
    ctx.scaleFactor = actualScale;
    if (scaleSupport) {
        if (scaleSupport->setContentScaleFactor(actualScale) == kResultTrue) scaleHandled = true;
    }

    // Re-query authoritative size after attached() + setContentScaleFactor() and fit exact client rect with DPI chrome
    ViewRect vrAfter = {};
    if (view->getSize(&vrAfter) == kResultOk) {
        int aw = vrAfter.right - vrAfter.left;
        int ah = vrAfter.bottom - vrAfter.top;
        if (aw >= 160 && ah >= 100) {
            clientW = aw;
            clientH = ah;
        }
    }
    applyWindowClientSize(&ctx, clientW, clientH, true);

    ShowWindow(hwnd, SW_SHOWNORMAL);
    UpdateWindow(hwnd);
    SetForegroundWindow(hwnd);

    RECT finalClient = {};
    GetClientRect(hwnd, &finalClient);
    int actualClientW = std::max<int>(0, finalClient.right - finalClient.left);
    int actualClientH = std::max<int>(0, finalClient.bottom - finalClient.top);

    if (!IsWindow(hwnd) || !IsWindowVisible(hwnd)) {
        std::printf("{\"ok\":false,\"error\":\"window_not_visible\"}\n");
        std::fflush(stdout);
        view->removed();
        view->setFrame(nullptr);
        DestroyWindow(hwnd);
        if (scaleSupport) scaleSupport->release();
        view->release();
        if (oleOk) OleUninitialize();
        return 1;
    }

    // Start background stdin IPC reader -> posts WM_JMC_IPC to GUI thread
    std::thread([&ctx, hwnd] {
        std::string line;
        while (std::getline(std::cin, line)) {
            if (line.empty()) continue;
            jmc::JsonValue v;
            try { v = jmc::parseJson(line); } catch (...) { continue; }
            GuiIpcCmd cmd;
            const auto* c = v.get("cmd");
            if (!c || !c->isString()) continue;
            cmd.cmd = c->strVal;
            if (const auto* idv = v.get("id")) if (idv->isNumber()) cmd.id = static_cast<ParamID>(idv->numVal);
            if (const auto* pv = v.get("plain")) if (pv->isNumber()) cmd.plain = pv->numVal;
            if (const auto* pth = v.get("path")) if (pth->isString()) cmd.path = pth->strVal;
            {
                std::lock_guard<std::mutex> lk(ctx.mtx);
                ctx.queue.push_back(std::move(cmd));
            }
            if (IsWindow(hwnd)) PostMessageW(hwnd, WM_JMC_IPC, 0, 0);
            if (line.find("\"close\"") != std::string::npos) break;
        }
    }).detach();

    std::printf(
        "{\"ok\":true,\"event\":\"gui_open\",\"name\":\"%s\",\"hwnd\":\"0x%llx\",\"width\":%d,\"height\":%d,"
        "\"clientWidth\":%d,\"clientHeight\":%d,\"dpi\":%u,\"scaleFactor\":%.3f,\"supportsContentScale\":%s,\"resizable\":%s}\n",
        jsonEscape(h.name()).c_str(),
        static_cast<unsigned long long>(reinterpret_cast<uintptr_t>(hwnd)),
        clientW, clientH, actualClientW, actualClientH,
        actualDpi, actualScale,
        scaleSupport ? "true" : "false",
        resizable ? "true" : "false");
    std::fflush(stdout);

    MSG msg;
    while (GetMessageW(&msg, nullptr, 0, 0) > 0) {
        TranslateMessage(&msg);
        DispatchMessageW(&msg);
    }

    // Persist component + controller state on clean window close
    if (!stateOutPath.empty()) {
        writeStateBytes(stateOutPath, h.getState());
    }
    view->removed();
    view->setFrame(nullptr);
    if (scaleSupport) scaleSupport->release();
    view->release();
    if (oleOk) OleUninitialize();
    std::printf("{\"ok\":true,\"event\":\"gui_closed\"}\n");
    std::fflush(stdout);
    return 0;
}
