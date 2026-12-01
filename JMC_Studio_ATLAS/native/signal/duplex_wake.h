#pragma once
// Wake the IPC consumer immediately when the device produces a block.
// OS event notification is nonblocking; no mutex, busy spin or fixed 1-ms polling in the callback.
#if defined(_WIN32)
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <windows.h>
#include <mmsystem.h>
#else
#include <sys/eventfd.h>
#include <poll.h>
#include <unistd.h>
#include <cerrno>
#include <cstdint>
#endif

namespace jmcsig {
class DuplexWake {
public:
#if defined(_WIN32)
    DuplexWake() : event_(CreateEventW(nullptr, FALSE, FALSE, nullptr)) {}
    ~DuplexWake() { if (event_) CloseHandle(event_); }
    bool valid() const noexcept { return event_ != nullptr; }
    void notify() noexcept { if (event_) (void)SetEvent(event_); }
    void wait() noexcept { if (event_) (void)MsgWaitForMultipleObjects(1, &event_, FALSE, 10, QS_ALLINPUT); }
private:
    HANDLE event_;
#else
    DuplexWake() : fd_(eventfd(0, EFD_NONBLOCK | EFD_CLOEXEC)) {}
    ~DuplexWake() { if (fd_ >= 0) close(fd_); }
    bool valid() const noexcept { return fd_ >= 0; }
    void notify() noexcept { const uint64_t one = 1; if (fd_ >= 0) (void)write(fd_, &one, sizeof(one)); }
    void wait() noexcept {
        struct pollfd p{fd_, POLLIN, 0};
        if (fd_ >= 0 && poll(&p, 1, 10) > 0) {
            uint64_t count = 0; (void)read(fd_, &count, sizeof(count));
        }
    }
private:
    int fd_;
#endif
    DuplexWake(const DuplexWake&) = delete;
    DuplexWake& operator=(const DuplexWake&) = delete;
};

// This timer request is scoped to the duplex worker process. Device callbacks are not timer-driven;
// the request improves the synthetic fixture and worker-side scheduling on Windows.
class ScopedDuplexTimer {
public:
#if defined(_WIN32)
    ScopedDuplexTimer() : active_(timeBeginPeriod(1) == TIMERR_NOERROR) {}
    ~ScopedDuplexTimer() { release(); }
    bool active() const noexcept { return active_; }
    void release() noexcept { if (active_) { (void)timeEndPeriod(1); active_ = false; } }
private:
    bool active_;
#else
    bool active() const noexcept { return false; }
    void release() noexcept {}
#endif
};
} // namespace jmcsig
