// Media Foundation camera discovery (separate translation unit: MF headers clash with <audioclient.h>/<ksmedia.h> under MinGW).
#if defined(_WIN32)
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <windows.h>
#include <mfapi.h>
#include <mfidl.h>
#include <mfreadwrite.h>
#include <string>
#include "../vst3/common/json_min.h"

namespace jmcsig {
using jmc::JsonValue;
static std::string narrowW(const wchar_t* w) {
    if (!w) return "";
    int n = WideCharToMultiByte(CP_UTF8, 0, w, -1, nullptr, 0, nullptr, nullptr);
    std::string s(static_cast<size_t>(n > 0 ? n - 1 : 0), '\0');
    if (n > 1) WideCharToMultiByte(CP_UTF8, 0, w, -1, &s[0], n, nullptr, nullptr);
    return s;
}
void enumerateCameras(JsonValue& root) {
    CoInitializeEx(nullptr, COINIT_MULTITHREADED);
    JsonValue cams = JsonValue::makeArray();
    if (SUCCEEDED(MFStartup(MF_VERSION))) {
        IMFAttributes* attr = nullptr;
        if (SUCCEEDED(MFCreateAttributes(&attr, 1))) {
            attr->SetGUID(MF_DEVSOURCE_ATTRIBUTE_SOURCE_TYPE, MF_DEVSOURCE_ATTRIBUTE_SOURCE_TYPE_VIDCAP_GUID);
            IMFActivate** devs = nullptr;
            UINT32 count = 0;
            if (SUCCEEDED(MFEnumDeviceSources(attr, &devs, &count))) {
                for (UINT32 i = 0; i < count; ++i) {
                    JsonValue o = JsonValue::makeObject();
                    WCHAR* nm = nullptr; UINT32 l = 0;
                    if (SUCCEEDED(devs[i]->GetAllocatedString(MF_DEVSOURCE_ATTRIBUTE_FRIENDLY_NAME, &nm, &l))) { o.set("name", JsonValue::makeString(narrowW(nm))); CoTaskMemFree(nm); }
                    WCHAR* link = nullptr;
                    if (SUCCEEDED(devs[i]->GetAllocatedString(MF_DEVSOURCE_ATTRIBUTE_SOURCE_TYPE_VIDCAP_SYMBOLIC_LINK, &link, &l))) { o.set("symbolicLink", JsonValue::makeString(narrowW(link))); CoTaskMemFree(link); }
                    JsonValue modes = JsonValue::makeArray();
                    IMFMediaSource* src = nullptr;
                    if (SUCCEEDED(devs[i]->ActivateObject(IID_PPV_ARGS(&src)))) {
                        IMFSourceReader* rd = nullptr;
                        if (SUCCEEDED(MFCreateSourceReaderFromMediaSource(src, nullptr, &rd))) {
                            for (DWORD k = 0; k < 64; ++k) {
                                IMFMediaType* mt = nullptr;
                                if (FAILED(rd->GetNativeMediaType(MF_SOURCE_READER_FIRST_VIDEO_STREAM, k, &mt))) break;
                                UINT32 w = 0, h = 0, fn = 0, fd = 1;
                                MFGetAttributeSize(mt, MF_MT_FRAME_SIZE, &w, &h);
                                MFGetAttributeRatio(mt, MF_MT_FRAME_RATE, &fn, &fd);
                                GUID sub = {};
                                mt->GetGUID(MF_MT_SUBTYPE, &sub);
                                JsonValue m = JsonValue::makeObject();
                                m.set("width", JsonValue::makeInt(w)); m.set("height", JsonValue::makeInt(h));
                                m.set("fps", JsonValue::makeNumber(fd ? static_cast<double>(fn) / fd : 0.0));
                                m.set("fourcc", JsonValue::makeString(std::string(reinterpret_cast<const char*>(&sub.Data1), 4)));
                                modes.push(std::move(m));
                                mt->Release();
                            }
                            rd->Release();
                        }
                        src->Shutdown();
                        src->Release();
                    }
                    o.set("modes", std::move(modes));
                    cams.push(std::move(o));
                    devs[i]->Release();
                }
                CoTaskMemFree(devs);
            }
            attr->Release();
        }
        MFShutdown();
    }
    root.set("cameras", std::move(cams));
}

}  // namespace jmcsig
#endif
