#pragma once

#include <array>
#include <cstdint>
#include <cstddef>
#if defined(__linux__)
#include <time.h>
#endif

namespace jmc::engine {

enum class CallbackStage : size_t { input, capture, midi, instrument, trackFx, pdc, buses, masterRack, trackMix, masterOutput, count };
inline constexpr size_t kCallbackStages = static_cast<size_t>(CallbackStage::count);
inline constexpr std::array<const char*, kCallbackStages> kCallbackStageNames{
    "input", "capture", "midi", "instrument", "trackFx", "pdc", "buses", "masterRack", "trackMix", "masterOutput"
};

inline int64_t callbackCpuNs() noexcept {
#if defined(__linux__)
    timespec now{};
    if (clock_gettime(CLOCK_THREAD_CPUTIME_ID, &now) == 0)
        return static_cast<int64_t>(now.tv_sec) * 1000000000 + now.tv_nsec;
#endif
    return 0;
}

struct CallbackProfile {
    int64_t start = 0;
    std::array<int64_t, kCallbackStages> stageNs{};
    int64_t longestPluginNs = 0;
    int32_t longestPluginTrack = -1;
    int32_t longestPluginSlot = -1;
};

class CallbackStageTimer {
public:
    CallbackStageTimer(CallbackProfile* profile, CallbackStage stage,
                       int32_t track = -1, int32_t slot = -1) noexcept
        : profile_(profile), stage_(stage), track_(track), slot_(slot),
          start_(profile ? callbackCpuNs() : 0) {}

    ~CallbackStageTimer() {
        if (!start_) return;
        const auto end = callbackCpuNs();
        if (end < start_) return;
        const auto elapsed = end - start_;
        profile_->stageNs[static_cast<size_t>(stage_)] += elapsed;
        if (track_ >= 0 && elapsed > profile_->longestPluginNs) {
            profile_->longestPluginNs = elapsed;
            profile_->longestPluginTrack = track_;
            profile_->longestPluginSlot = slot_;
        }
    }

    CallbackStageTimer(const CallbackStageTimer&) = delete;
    CallbackStageTimer& operator=(const CallbackStageTimer&) = delete;

private:
    CallbackProfile* profile_;
    CallbackStage stage_;
    int32_t track_;
    int32_t slot_;
    int64_t start_;
};

} // namespace jmc::engine
