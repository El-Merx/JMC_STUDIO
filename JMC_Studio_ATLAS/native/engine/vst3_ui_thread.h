#pragma once
/**
 * JMC Studio ATLAS — Dedicated Win32 STA UI Thread (and Linux equivalent for CI/tests).
 *
 * Invariant:
 *  - On Windows: initialized with CoInitializeEx(nullptr, COINIT_APARTMENTTHREADED),
 *    Per-Monitor DPI V2 awareness, and runs a real GetMessage/TranslateMessage/DispatchMessage loop.
 *  - ALL VST3 module loading, PlugProvider creation, IEditController, IComponentHandler,
 *    setState/getState/setComponentState, and IPlugView::attached(hwnd, kPlatformTypeHWND)
 *    execute strictly on this thread.
 */
#include <atomic>
#include <condition_variable>
#include <deque>
#include <functional>
#include <mutex>
#include <thread>

#if defined(_WIN32)
#ifndef NOMINMAX
#define NOMINMAX
#endif
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#include <windows.h>
#endif

namespace jmc::engine {

class Vst3UiThread {
public:
    Vst3UiThread();
    ~Vst3UiThread();

    Vst3UiThread(const Vst3UiThread&) = delete;
    Vst3UiThread& operator=(const Vst3UiThread&) = delete;

    bool start();
    void stop();

    bool isRunning() const noexcept { return running_.load(std::memory_order_acquire); }
    bool isCurrentThread() const noexcept;

    // Execute a callable synchronously on the dedicated UI thread.
    void invokeSync(std::function<void()> fn);

    // Post a callable asynchronously to the dedicated UI thread.
    void invokeAsync(std::function<void()> fn);

    // Register a periodic UI timer callback (e.g. draining RT->UI outputParameterChanges at ~30 Hz).
    void setPeriodicCallback(std::function<void()> fn);

private:
    void threadMain();
    void drainTasks();

    std::thread thread_;
    std::atomic<bool> running_{false};
    std::atomic<bool> stopRequested_{false};
    std::thread::id uiThreadId_{};

    std::mutex mtx_;
    std::condition_variable cv_;
    std::deque<std::function<void()>> tasks_;
    std::function<void()> periodicCb_;

#if defined(_WIN32)
    std::atomic<DWORD> winThreadId_{0};
#endif
};

// Elevate current thread to Windows MMCSS "Pro Audio" (no-op returning true on Linux).
class RtAudioThreadGuard {
public:
    RtAudioThreadGuard();
    ~RtAudioThreadGuard();
    bool elevated() const noexcept { return elevated_; }

private:
    bool elevated_ = false;
#if defined(_WIN32)
    HANDLE avrtHandle_ = nullptr;
#endif
};

} // namespace jmc::engine
