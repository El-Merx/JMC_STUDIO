#pragma once
// Single persistent helper for independent track DSP. No thread creation,
// allocation, mutex or disk I/O on the callback. A dispatched block must
// finish before reduction; a stuck third-party plug-in remains a host risk.
// Deliberately opt-in until measured on real hardware.
#include <atomic>
#include <thread>
#if defined(_WIN32)
#include <windows.h>
#include <avrt.h>
#elif defined(__linux__)
#include <semaphore.h>
#include <cerrno>
#endif

namespace jmc::engine {
class TrackParallelWorker {
public:
    TrackParallelWorker() = default;
    ~TrackParallelWorker() { stop(); }
    TrackParallelWorker(const TrackParallelWorker&) = delete;
    TrackParallelWorker& operator=(const TrackParallelWorker&) = delete;

    bool start() {
        if (thread_.joinable()) return true;
#if defined(_WIN32)
        wake_ = CreateEventW(nullptr, FALSE, FALSE, nullptr);
        if (!wake_) return false;
#elif defined(__linux__)
        if (sem_init(&wake_, 0, 0) != 0) return false;
#else
        return false;
#endif
        stopping_.store(false, std::memory_order_relaxed);
        try {
            thread_ = std::thread([this] { loop(); });
        } catch (...) {
            closeWake();
            return false;
        }
        return true;
    }

    using Task = void (*)(void*) noexcept;
    bool dispatch(Task task, void* context) noexcept {
        task_ = task;
        context_ = context;
        done_.store(false, std::memory_order_relaxed);
        published_.store(true, std::memory_order_release);
        if (!signal()) {
            published_.store(false, std::memory_order_release);
            done_.store(true, std::memory_order_release);
            return false;
        }
        return true;
    }

    void wait() noexcept {
        // Worker has independent work and never calls back into this thread.
        // Do not block on a mutex or spin while no audio block is outstanding.
        while (!done_.load(std::memory_order_acquire)) std::this_thread::yield();
    }

private:
    bool signal() noexcept {
#if defined(_WIN32)
        return SetEvent(wake_) != FALSE;
#elif defined(__linux__)
        return sem_post(&wake_) == 0;
#else
        return false;
#endif
    }
    void closeWake() noexcept {
#if defined(_WIN32)
        if (wake_) { CloseHandle(wake_); wake_ = nullptr; }
#elif defined(__linux__)
        sem_destroy(&wake_);
#endif
    }
    void stop() noexcept {
        if (!thread_.joinable()) return;
        stopping_.store(true, std::memory_order_release);
        signal();
        thread_.join();
        closeWake();
    }
    void loop() noexcept {
#if defined(_WIN32)
        DWORD taskIndex = 0;
        HANDLE mmcss = AvSetMmThreadCharacteristicsW(L"Pro Audio", &taskIndex);
        if (mmcss) AvSetMmThreadPriority(mmcss, AVRT_PRIORITY_NORMAL);
#endif
        for (;;) {
#if defined(_WIN32)
            if (WaitForSingleObject(wake_, INFINITE) != WAIT_OBJECT_0) break;
#elif defined(__linux__)
            int result;
            do { result = sem_wait(&wake_); } while (result != 0 && errno == EINTR);
            if (result != 0) break;
#else
            break;
#endif
            if (stopping_.load(std::memory_order_acquire)) break;
            if (published_.exchange(false, std::memory_order_acq_rel)) {
                task_(context_);
                done_.store(true, std::memory_order_release);
            }
        }
#if defined(_WIN32)
        if (mmcss) AvRevertMmThreadCharacteristics(mmcss);
#endif
    }
    std::thread thread_;
#if defined(_WIN32)
    HANDLE wake_ = nullptr;
#elif defined(__linux__)
    sem_t wake_{};
#endif
    Task task_ = nullptr;
    void* context_ = nullptr;
    std::atomic<bool> stopping_{false}, published_{false}, done_{true};
};
} // namespace jmc::engine
