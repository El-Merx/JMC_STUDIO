// Win32 IPlugView host window with STA COM (OleInitialize), DPI awareness, safe bounds, and JSON supervisor IPC.
#include "host_core.h"
#include <objbase.h>
#include <cstdio>
#include <deque>
#include <iostream>
#include <mutex>
#include <thread>

using namespace jmchost;

namespace {
constexpr UINT WM_JMC_IPC = WM_APP + 10;

struct GuiIpcCmd {
    std::string cmd;
    ParamID id = 0;
    double plain = 0.0;
    std::string path;
};

struct GuiContext {
    Hosted* hosted = nullptr;
    IPlugView* view = nullptr;
    HWND hwnd = nullptr;
    std::string stateOutPath;
    std::mutex mtx;
    std::deque<GuiIpcCmd> queue;
};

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

class Frame : public IPlugFrame {
public:
    HWND hwnd = nullptr;
    DWORD style = WS_OVERLAPPEDWINDOW;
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
        if (!hwnd || !r || !view) return kInvalidArgument;
        int w = std::max<int>(160, r->right - r->left);
        int h = std::max<int>(100, r->bottom - r->top);
        RECT rc = {0, 0, w, h};
        AdjustWindowRect(&rc, style, FALSE);
        SetWindowPos(hwnd, nullptr, 0, 0, rc.right - rc.left, rc.bottom - rc.top, SWP_NOMOVE | SWP_NOZORDER | SWP_NOACTIVATE);
        ViewRect nr = {0, 0, w, h};
        view->onSize(&nr);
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
    if (m == WM_SIZE && ctx && ctx->view && w != SIZE_MINIMIZED) {
        int cw = LOWORD(l);
        int ch = HIWORD(l);
        if (cw > 0 && ch > 0) {
            ViewRect vr = {0, 0, cw, ch};
            if (ctx->view->canResize() == kResultTrue) {
                ctx->view->checkSizeConstraint(&vr);
                ctx->view->onSize(&vr);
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

static void enablePerMonitorDpi() {
    HMODULE u32 = GetModuleHandleW(L"user32.dll");
    if (!u32) return;
    using SetDpiFn = BOOL(WINAPI*)(HANDLE);
    auto fn = reinterpret_cast<SetDpiFn>(GetProcAddress(u32, "SetThreadDpiAwarenessContext"));
    if (fn) fn(reinterpret_cast<HANDLE>(static_cast<intptr_t>(-4))); // DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2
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

    HINSTANCE inst = GetModuleHandleW(nullptr);
    WNDCLASSW wc = {};
    wc.lpfnWndProc = WndProc;
    wc.hInstance = inst;
    wc.lpszClassName = L"JMCVst3HostWindow";
    wc.hCursor = LoadCursor(nullptr, IDC_ARROW);
    wc.hbrBackground = reinterpret_cast<HBRUSH>(COLOR_WINDOW + 1);
    RegisterClassW(&wc);

    ViewRect vr = {0, 0, 640, 420};
    view->getSize(&vr);
    int clientW = std::max<int>(320, vr.right - vr.left);
    int clientH = std::max<int>(200, vr.bottom - vr.top);

    const bool resizable = (view->canResize() == kResultTrue);
    DWORD style = resizable ? WS_OVERLAPPEDWINDOW : (WS_OVERLAPPED | WS_CAPTION | WS_SYSMENU | WS_MINIMIZEBOX);

    RECT rc = {0, 0, clientW, clientH};
    AdjustWindowRect(&rc, style, FALSE);
    int winW = rc.right - rc.left;
    int winH = rc.bottom - rc.top;

    RECT workArea = {0, 0, 1280, 720};
    SystemParametersInfoW(SPI_GETWORKAREA, 0, &workArea, 0);
    int workW = std::max<int>(400, workArea.right - workArea.left);
    int workH = std::max<int>(300, workArea.bottom - workArea.top);
    int posX = workArea.left + std::max<int>(20, (workW - winW) / 2);
    int posY = workArea.top + std::max<int>(20, (workH - winH) / 2);

    std::wstring title = Module::utf8ToWide("JMC SIGNAL HOST - " + h.name());
    GuiContext ctx;
    ctx.hosted = &h;
    ctx.view = view;
    ctx.stateOutPath = stateOutPath;

    HWND hwnd = CreateWindowExW(0, L"JMCVst3HostWindow", title.c_str(), style,
                                posX, posY, winW, winH, nullptr, nullptr, inst, &ctx);
    if (!hwnd) {
        std::printf("{\"ok\":false,\"error\":\"window_create_failed\",\"code\":%lu}\n", static_cast<unsigned long>(GetLastError()));
        std::fflush(stdout);
        view->release();
        if (oleOk) OleUninitialize();
        return 1;
    }
    ctx.hwnd = hwnd;

    Frame frame;
    frame.hwnd = hwnd;
    frame.style = style;
    view->setFrame(&frame);
    tresult att = view->attached(hwnd, kPlatformTypeHWND);
    if (att != kResultOk) {
        std::printf("{\"ok\":false,\"error\":\"attach_failed\",\"code\":%d,\"message\":\"IPlugView::attached rechazo HWND.\"}\n",
                    static_cast<int>(att));
        std::fflush(stdout);
        view->setFrame(nullptr);
        DestroyWindow(hwnd);
        view->release();
        if (oleOk) OleUninitialize();
        return 1;
    }

    // Re-query size in case the plugin adjusted its dimensions inside attached()
    ViewRect vrAfter = {};
    if (view->getSize(&vrAfter) == kResultOk) {
        int aw = vrAfter.right - vrAfter.left;
        int ah = vrAfter.bottom - vrAfter.top;
        if (aw > 64 && ah > 64 && (aw != clientW || ah != clientH)) {
            clientW = aw;
            clientH = ah;
            RECT rc2 = {0, 0, clientW, clientH};
            AdjustWindowRect(&rc2, style, FALSE);
            SetWindowPos(hwnd, nullptr, 0, 0, rc2.right - rc2.left, rc2.bottom - rc2.top, SWP_NOMOVE | SWP_NOZORDER | SWP_NOACTIVATE);
            view->onSize(&vrAfter);
        }
    }

    ShowWindow(hwnd, SW_SHOWNORMAL);
    UpdateWindow(hwnd);
    SetForegroundWindow(hwnd);

    if (!IsWindow(hwnd) || !IsWindowVisible(hwnd)) {
        std::printf("{\"ok\":false,\"error\":\"window_not_visible\"}\n");
        std::fflush(stdout);
        view->removed();
        view->setFrame(nullptr);
        DestroyWindow(hwnd);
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

    std::printf("{\"ok\":true,\"event\":\"gui_open\",\"name\":\"%s\",\"hwnd\":\"0x%llx\",\"width\":%d,\"height\":%d}\n",
                jsonEscape(h.name()).c_str(),
                static_cast<unsigned long long>(reinterpret_cast<uintptr_t>(hwnd)),
                clientW, clientH);
    std::fflush(stdout);

    MSG msg;
    while (GetMessageW(&msg, nullptr, 0, 0) > 0) {
        TranslateMessage(&msg);
        DispatchMessageW(&msg);
    }

    if (!stateOutPath.empty()) {
        writeStateBytes(stateOutPath, h.getState());
    }
    view->removed();
    view->setFrame(nullptr);
    view->release();
    std::printf("{\"ok\":true,\"event\":\"gui_closed\"}\n");
    std::fflush(stdout);
    if (oleOk) OleUninitialize();
    return 0;
}
