#include "vst3_ui_thread.h"

#include <chrono>
#include <future>

#if defined(_WIN32)
#include <avrt.h>
#include <objbase.h>
#endif

namespace jmc::engine {

#if defined(_WIN32)
static constexpr UINT WM_JMC_UI_WAKE = WM_APP + 41;
static constexpr UINT_PTR kPeriodicTimerId = 4101;

static void enablePerMonitorDpiV2() {
    HMODULE u32 = GetModuleHandleW(L"user32.dll");
    if (!u32) return;
    using SetProcDpiFn = BOOL(WINAPI*)(HANDLE);
    auto fnProc = reinterpret_cast<SetProcDpiFn>(GetProcAddress(u32, "SetProcessDpiAwarenessContext"));
    if (fnProc) fnProc(reinterpret_cast<HANDLE>(static_cast<intptr_t>(-4)));
    using SetThreadDpiFn = HANDLE(WINAPI*)(HANDLE);
    auto fnThread = reinterpret_cast<SetThreadDpiFn>(GetProcAddress(u32, "SetThreadDpiAwarenessContext"));
    if (fnThread) fnThread(reinterpret_cast<HANDLE>(static_cast<intptr_t>(-4)));
}
#endif

Vst3UiThread::Vst3UiThread() = default;

Vst3UiThread::~Vst3UiThread() {
    stop();
}

bool Vst3UiThread::start() {
    if (running_.load(std::memory_order_acquire)) return true;
    stopRequested_.store(false, std::memory_order_release);

    std::promise<bool> readyPromise;
    auto readyFuture = readyPromise.get_future();

    thread_ = std::thread([this, &readyPromise]() {
        uiThreadId_ = std::this_thread::get_id();
#if defined(_WIN32)
        // Strict STA COM initialization required by VST3 IPlugView / Win32 HWND editors
        HRESULT hr = CoInitializeEx(nullptr, COINIT_APARTMENTTHREADED);
        const bool comInit = SUCCEEDED(hr);
        enablePerMonitorDpiV2();
        // Force creation of Win32 message queue before signaling ready
        MSG dummy{};
        PeekMessageW(&dummy, nullptr, WM_USER, WM_USER, PM_NOREMOVE);
        winThreadId_.store(GetCurrentThreadId(), std::memory_order_release);
        UINT_PTR timerId = SetTimer(nullptr, kPeriodicTimerId, 33, nullptr);
        running_.store(true, std::memory_order_release);
        readyPromise.set_value(true);

        MSG msg{};
        while (!stopRequested_.load(std::memory_order_acquire)) {
            BOOL ret = GetMessageW(&msg, nullptr, 0, 0);
            if (ret <= 0) break;
            if (msg.message == WM_JMC_UI_WAKE) {
                drainTasks();
                continue;
            }
            if (msg.message == WM_TIMER && msg.hwnd == nullptr) {
                drainTasks();
                std::function<void()> cb;
                {
                    std::lock_guard<std::mutex> lk(mtx_);
                    cb = periodicCb_;
                }
                if (cb) cb();
                continue;
            }
            TranslateMessage(&msg);
            DispatchMessageW(&msg);
        }
        drainTasks();
        if (timerId) KillTimer(nullptr, timerId);
        running_.store(false, std::memory_order_release);
        if (comInit) CoUninitialize();
#else
        running_.store(true, std::memory_order_release);
        readyPromise.set_value(true);
        threadMain();
        running_.store(false, std::memory_order_release);
#endif
    });

    return readyFuture.get();
}

void Vst3UiThread::stop() {
    if (!thread_.joinable()) return;
    stopRequested_.store(true, std::memory_order_release);
#if defined(_WIN32)
    DWORD tid = winThreadId_.load(std::memory_order_acquire);
    if (tid != 0) {
        PostThreadMessageW(tid, WM_QUIT, 0, 0);
    }
#else
    cv_.notify_all();
#endif
    if (std::this_thread::get_id() != uiThreadId_) {
        thread_.join();
    } else {
        thread_.detach();
    }
}

bool Vst3UiThread::isCurrentThread() const noexcept {
    return running_.load(std::memory_order_acquire) && (std::this_thread::get_id() == uiThreadId_);
}

void Vst3UiThread::invokeSync(std::function<void()> fn) {
    if (!fn) return;
    if (isCurrentThread()) {
        fn();
        return;
    }
    if (!running_.load(std::memory_order_acquire)) {
        fn();
        return;
    }
    std::promise<void> done;
    auto fut = done.get_future();
    invokeAsync([&done, f = std::move(fn)]() mutable {
        try {
            f();
            done.set_value();
        } catch (...) {
            done.set_exception(std::current_exception());
        }
    });
    fut.get();
}

void Vst3UiThread::invokeAsync(std::function<void()> fn) {
    if (!fn) return;
    {
        std::lock_guard<std::mutex> lk(mtx_);
        tasks_.push_back(std::move(fn));
    }
#if defined(_WIN32)
    DWORD tid = winThreadId_.load(std::memory_order_acquire);
    if (tid != 0) {
        PostThreadMessageW(tid, WM_JMC_UI_WAKE, 0, 0);
    }
#else
    cv_.notify_one();
#endif
}

void Vst3UiThread::setPeriodicCallback(std::function<void()> fn) {
    std::lock_guard<std::mutex> lk(mtx_);
    periodicCb_ = std::move(fn);
}

void Vst3UiThread::drainTasks() {
    std::deque<std::function<void()>> local;
    {
        std::lock_guard<std::mutex> lk(mtx_);
        local.swap(tasks_);
    }
    for (auto& fn : local) {
        if (fn) fn();
    }
}

void Vst3UiThread::threadMain() {
    while (!stopRequested_.load(std::memory_order_acquire)) {
        {
            std::unique_lock<std::mutex> lk(mtx_);
            cv_.wait_for(lk, std::chrono::milliseconds(33), [this]() {
                return stopRequested_.load(std::memory_order_acquire) || !tasks_.empty();
            });
        }
        drainTasks();
        std::function<void()> cb;
        {
            std::lock_guard<std::mutex> lk(mtx_);
            cb = periodicCb_;
        }
        if (cb) cb();
    }
    drainTasks();
}

// ==================== RT AUDIO THREAD MMCSS GUARD ====================

RtAudioThreadGuard::RtAudioThreadGuard() {
#if defined(_WIN32)
    DWORD taskIndex = 0;
    avrtHandle_ = AvSetMmThreadCharacteristicsW(L"Pro Audio", &taskIndex);
    if (avrtHandle_) {
        AvSetMmThreadPriority(avrtHandle_, AVRT_PRIORITY_CRITICAL);
        elevated_ = true;
    }
#else
    elevated_ = true;
#endif
}

RtAudioThreadGuard::~RtAudioThreadGuard() {
#if defined(_WIN32)
    if (avrtHandle_) {
        AvRevertMmThreadCharacteristics(avrtHandle_);
        avrtHandle_ = nullptr;
    }
#endif
}

} // namespace jmc::engine
