#pragma once
// JMC Studio ATLAS — Steinberg IBStream + ISizeableStream in-memory binary stream

#include "pluginterfaces/base/ibstream.h"
#include <algorithm>
#include <atomic>
#include <cstdint>
#include <cstring>
#include <vector>

namespace jmc {

class MemoryStream : public Steinberg::IBStream, public Steinberg::ISizeableStream {
public:
    MemoryStream() = default;
    explicit MemoryStream(std::vector<uint8_t> initial) : data_(std::move(initial)), pos_(0) {}
    MemoryStream(const uint8_t* ptr, size_t len) : data_(ptr, ptr + len), pos_(0) {}
    virtual ~MemoryStream() = default;

    Steinberg::tresult PLUGIN_API queryInterface(const Steinberg::TUID _iid, void** obj) override {
        if (!obj) return Steinberg::kInvalidArgument;
        if (Steinberg::FUnknownPrivate::iidEqual(_iid, Steinberg::FUnknown::iid) ||
            Steinberg::FUnknownPrivate::iidEqual(_iid, Steinberg::IBStream::iid)) {
            addRef();
            *obj = static_cast<Steinberg::IBStream*>(this);
            return Steinberg::kResultOk;
        }
        if (Steinberg::FUnknownPrivate::iidEqual(_iid, Steinberg::ISizeableStream::iid)) {
            addRef();
            *obj = static_cast<Steinberg::ISizeableStream*>(this);
            return Steinberg::kResultOk;
        }
        *obj = nullptr;
        return Steinberg::kNoInterface;
    }

    Steinberg::uint32 PLUGIN_API addRef() override {
        return ++refCount_;
    }

    Steinberg::uint32 PLUGIN_API release() override {
        uint32_t r = --refCount_;
        if (r == 0) delete this;
        return r;
    }

    Steinberg::tresult PLUGIN_API read(void* buffer, Steinberg::int32 numBytes, Steinberg::int32* numBytesRead) override {
        if (numBytesRead) *numBytesRead = 0;
        if (!buffer || numBytes < 0) return Steinberg::kInvalidArgument;
        if (numBytes == 0) return Steinberg::kResultOk;
        if (pos_ >= static_cast<int64_t>(data_.size())) {
            return Steinberg::kResultOk;
        }
        int64_t avail = static_cast<int64_t>(data_.size()) - pos_;
        int32_t toRead = static_cast<int32_t>(std::min<int64_t>(numBytes, avail));
        std::memcpy(buffer, data_.data() + pos_, static_cast<size_t>(toRead));
        pos_ += toRead;
        if (numBytesRead) *numBytesRead = toRead;
        return Steinberg::kResultOk;
    }

    Steinberg::tresult PLUGIN_API write(void* buffer, Steinberg::int32 numBytes, Steinberg::int32* numBytesWritten) override {
        if (numBytesWritten) *numBytesWritten = 0;
        if (!buffer || numBytes < 0) return Steinberg::kInvalidArgument;
        if (numBytes == 0) return Steinberg::kResultOk;
        int64_t endPos = pos_ + numBytes;
        if (endPos > static_cast<int64_t>(data_.size())) {
            data_.resize(static_cast<size_t>(endPos), 0);
        }
        std::memcpy(data_.data() + pos_, buffer, static_cast<size_t>(numBytes));
        pos_ = endPos;
        if (numBytesWritten) *numBytesWritten = numBytes;
        return Steinberg::kResultOk;
    }

    Steinberg::tresult PLUGIN_API seek(Steinberg::int64 pos, Steinberg::int32 mode, Steinberg::int64* result) override {
        int64_t next = pos_;
        switch (mode) {
            case kIBSeekSet: next = pos; break;
            case kIBSeekCur: next = pos_ + pos; break;
            case kIBSeekEnd: next = static_cast<int64_t>(data_.size()) + pos; break;
            default: return Steinberg::kInvalidArgument;
        }
        if (next < 0) return Steinberg::kInvalidArgument;
        pos_ = next;
        if (result) *result = pos_;
        return Steinberg::kResultOk;
    }

    Steinberg::tresult PLUGIN_API tell(Steinberg::int64* pos) override {
        if (!pos) return Steinberg::kInvalidArgument;
        *pos = pos_;
        return Steinberg::kResultOk;
    }

    Steinberg::tresult PLUGIN_API getStreamSize(Steinberg::int64& size) override {
        size = static_cast<Steinberg::int64>(data_.size());
        return Steinberg::kResultOk;
    }

    Steinberg::tresult PLUGIN_API setStreamSize(Steinberg::int64 size) override {
        if (size < 0) return Steinberg::kInvalidArgument;
        data_.resize(static_cast<size_t>(size), 0);
        if (pos_ > size) pos_ = size;
        return Steinberg::kResultOk;
    }

    void rewind() { pos_ = 0; }
    size_t size() const { return data_.size(); }
    const std::vector<uint8_t>& bytes() const { return data_; }
    std::vector<uint8_t>& bytes() { return data_; }

private:
    std::atomic<uint32_t> refCount_{1};
    std::vector<uint8_t> data_;
    int64_t pos_ = 0;
};

// Envelope helper packing both component state and optional edit-controller state cleanly
inline std::vector<uint8_t> packDualVstState(const std::vector<uint8_t>& comp, const std::vector<uint8_t>& ctrl) {
    if (ctrl.empty()) return comp;
    static constexpr char kMagic[8] = {'J', 'M', 'C', 'V', 'S', 'T', '3', 1};
    std::vector<uint8_t> out;
    out.reserve(16 + comp.size() + ctrl.size());
    out.insert(out.end(), kMagic, kMagic + 8);
    uint32_t compLen = static_cast<uint32_t>(comp.size());
    uint32_t ctrlLen = static_cast<uint32_t>(ctrl.size());
    const auto* pComp = reinterpret_cast<const uint8_t*>(&compLen);
    const auto* pCtrl = reinterpret_cast<const uint8_t*>(&ctrlLen);
    out.insert(out.end(), pComp, pComp + 4);
    out.insert(out.end(), pCtrl, pCtrl + 4);
    out.insert(out.end(), comp.begin(), comp.end());
    out.insert(out.end(), ctrl.begin(), ctrl.end());
    return out;
}

inline void unpackDualVstState(const std::vector<uint8_t>& raw,
                               std::vector<uint8_t>& compOut,
                               std::vector<uint8_t>& ctrlOut) {
    static constexpr char kMagic[8] = {'J', 'M', 'C', 'V', 'S', 'T', '3', 1};
    if (raw.size() >= 16 && std::memcmp(raw.data(), kMagic, 8) == 0) {
        uint32_t compLen = 0, ctrlLen = 0;
        std::memcpy(&compLen, raw.data() + 8, 4);
        std::memcpy(&ctrlLen, raw.data() + 12, 4);
        if (static_cast<size_t>(16) + compLen + ctrlLen == raw.size()) {
            compOut.assign(raw.begin() + 16, raw.begin() + 16 + compLen);
            ctrlOut.assign(raw.begin() + 16 + compLen, raw.end());
            return;
        }
    }
    compOut = raw;
    ctrlOut.clear();
}

} // namespace jmc
