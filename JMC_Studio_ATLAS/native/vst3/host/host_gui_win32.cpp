// Win32 IPlugView host window. Only compiled on Windows.
#include "host_core.h"
#include <cstdio>

using namespace jmchost;

namespace {
class Frame : public IPlugFrame {
public:
    HWND hwnd = nullptr;
    tresult PLUGIN_API queryInterface(const TUID iid, void** obj) override {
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
        if (!hwnd || !r) return kInvalidArgument;
        RECT rc = {0, 0, r->right - r->left, r->bottom - r->top};
        AdjustWindowRect(&rc, WS_OVERLAPPEDWINDOW, FALSE);
        SetWindowPos(hwnd, nullptr, 0, 0, rc.right - rc.left, rc.bottom - rc.top, SWP_NOMOVE | SWP_NOZORDER | SWP_NOACTIVATE);
        ViewRect nr = *r;
        view->onSize(&nr);
        return kResultOk;
    }
};

LRESULT CALLBACK WndProc(HWND h, UINT m, WPARAM w, LPARAM l) {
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

int cmdGui(Hosted& h) {
    if (!h.ctrl) {
        std::printf("{\"ok\":false,\"error\":\"no_edit_controller\"}\n");
        return 1;
    }
    h.handler.printEdits = true;
    IPlugView* view = h.ctrl->createView(ViewType::kEditor);
    if (!view) {
        std::printf("{\"ok\":false,\"error\":\"no_editor_view\"}\n");
        return 1;
    }
    if (view->isPlatformTypeSupported(kPlatformTypeHWND) != kResultTrue) {
        std::printf("{\"ok\":false,\"error\":\"hwnd_not_supported\"}\n");
        view->release();
        return 1;
    }
    HINSTANCE inst = GetModuleHandleW(nullptr);
    WNDCLASSW wc = {};
    wc.lpfnWndProc = WndProc;
    wc.hInstance = inst;
    wc.lpszClassName = L"JMCVst3HostWindow";
    wc.hCursor = LoadCursor(nullptr, IDC_ARROW);
    RegisterClassW(&wc);
    ViewRect vr = {};
    view->getSize(&vr);
    RECT rc = {0, 0, vr.right - vr.left, vr.bottom - vr.top};
    AdjustWindowRect(&rc, WS_OVERLAPPEDWINDOW, FALSE);
    int wlen = MultiByteToWideChar(CP_UTF8, 0, h.name().c_str(), -1, nullptr, 0);
    std::wstring title(static_cast<size_t>(wlen), L'\0');
    MultiByteToWideChar(CP_UTF8, 0, h.name().c_str(), -1, &title[0], wlen);
    HWND hwnd = CreateWindowExW(0, L"JMCVst3HostWindow", title.c_str(), WS_OVERLAPPEDWINDOW | WS_VISIBLE, CW_USEDEFAULT, CW_USEDEFAULT,
                                rc.right - rc.left, rc.bottom - rc.top, nullptr, nullptr, inst, nullptr);
    Frame frame;
    frame.hwnd = hwnd;
    view->setFrame(&frame);
    if (view->attached(hwnd, kPlatformTypeHWND) != kResultOk) {
        std::printf("{\"ok\":false,\"error\":\"attach_failed\"}\n");
        DestroyWindow(hwnd);
        view->release();
        return 1;
    }
    std::printf("{\"ok\":true,\"event\":\"gui_open\",\"name\":\"%s\"}\n", h.name().c_str());
    std::fflush(stdout);
    MSG msg;
    while (GetMessageW(&msg, nullptr, 0, 0) > 0) {
        TranslateMessage(&msg);
        DispatchMessageW(&msg);
    }
    view->removed();
    view->setFrame(nullptr);
    view->release();
    return 0;
}
