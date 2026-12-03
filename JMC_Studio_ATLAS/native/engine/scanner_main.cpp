/**
 * JMC Studio ATLAS — Out-of-Process VST3 Scanner (`jmc-vst3-scanner`).
 *
 * Strictly isolated from the audio engine: scans `.vst3` bundles in provided directories
 * (or standard OS VST3 roots) using Steinberg VST3 SDK 3.8+ `VST3::Hosting::Module`,
 * outputting a single canonical JSON catalog to stdout. A corrupt plugin during scan
 * can NEVER crash `jmc-audio-engine`.
 *
 * Usage:
 *   jmc-vst3-scanner [--dir <path>]... [--bundle <path.vst3>]
 *   jmc-vst3-scanner --version
 */
#include "pluginterfaces/vst/ivstaudioprocessor.h"
#include "public.sdk/source/vst/hosting/module.h"

#include <algorithm>
#include <chrono>
#include <filesystem>
#include <iostream>
#include <string>
#include <vector>

#if defined(_WIN32)
#ifndef NOMINMAX
#define NOMINMAX
#endif
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#include <windows.h>
#include <objbase.h>
#include <shellapi.h>
#endif

namespace fs = std::filesystem;

static std::string pathToUtf8(const fs::path& p) {
    auto u8 = p.u8string();
    return std::string(u8.begin(), u8.end());
}

static fs::path utf8ToPath(const std::string& s) {
    return fs::u8path(s);
}

#if defined(_WIN32)
static std::vector<std::string> getUtf8Args(int /*argc*/, char** /*argv*/) {
    std::vector<std::string> out;
    int wargc = 0;
    LPWSTR* wargv = CommandLineToArgvW(GetCommandLineW(), &wargc);
    if (!wargv) return out;
    for (int i = 0; i < wargc; ++i) {
        int n = WideCharToMultiByte(CP_UTF8, 0, wargv[i], -1, nullptr, 0, nullptr, nullptr);
        if (n > 1) {
            std::string s(static_cast<size_t>(n - 1), '\0');
            WideCharToMultiByte(CP_UTF8, 0, wargv[i], -1, &s[0], n - 1, nullptr, nullptr);
            out.push_back(std::move(s));
        } else {
            out.emplace_back();
        }
    }
    LocalFree(wargv);
    return out;
}
#else
static std::vector<std::string> getUtf8Args(int argc, char** argv) {
    std::vector<std::string> out;
    for (int i = 0; i < argc; ++i) out.emplace_back(argv[i]);
    return out;
}
#endif

static std::string jsonEscape(const std::string& s) {
    std::string out;
    out.reserve(s.size() + 8);
    for (unsigned char c : s) {
        switch (c) {
            case '"': out += "\\\""; break;
            case '\\': out += "\\\\"; break;
            case '\b': out += "\\b"; break;
            case '\f': out += "\\f"; break;
            case '\n': out += "\\n"; break;
            case '\r': out += "\\r"; break;
            case '\t': out += "\\t"; break;
            default:
                if (c < 0x20) {
                    char buf[8];
                    std::snprintf(buf, sizeof(buf), "\\u%04x", c);
                    out += buf;
                } else {
                    out.push_back(static_cast<char>(c));
                }
        }
    }
    return out;
}

struct ScannedPlugin {
    std::string path;
    std::string name;
    std::string vendor;
    std::string version;
    std::string cid;
    std::string subCategories;
    std::string category;
    std::string pluginRole; // "instrument" | "fx" | "fx_midi"
    int classIndex = 0;
    bool isInstrument = false;
    bool hasAudioInput = false;
    bool hasAudioOutput = true;
    bool hasEventInput = false;
};

struct ScanError {
    std::string path;
    std::string error;
};

static bool subCatContainsToken(const std::string& subCats, const std::string& token) {
    size_t pos = 0;
    while (pos <= subCats.size()) {
        size_t next = subCats.find('|', pos);
        std::string part = (next == std::string::npos) ? subCats.substr(pos) : subCats.substr(pos, next - pos);
        if (part == token) return true;
        if (next == std::string::npos) break;
        pos = next + 1;
    }
    return false;
}

static void scanSingleBundle(const fs::path& bundlePath,
                             std::vector<ScannedPlugin>& plugins,
                             std::vector<ScanError>& errors) {
    const std::string utf8Path = pathToUtf8(bundlePath);
    std::string loadUtf8 = utf8Path;
#if defined(_WIN32)
    {
        std::error_code ec;
        if (fs::is_directory(bundlePath, ec)) {
            fs::path binDir = bundlePath / "Contents" / "x86_64-win";
            fs::path exact = binDir / bundlePath.filename();
            if (fs::is_regular_file(exact, ec)) {
                loadUtf8 = pathToUtf8(exact);
            } else if (fs::is_directory(binDir, ec)) {
                for (const auto& entry : fs::directory_iterator(binDir, ec)) {
                    if (entry.is_regular_file(ec) && entry.path().extension() == ".vst3") {
                        loadUtf8 = pathToUtf8(entry.path());
                        break;
                    }
                }
            }
        }
    }
#endif
    std::string err;
    auto mod = VST3::Hosting::Module::create(loadUtf8, err);
    if (!mod) {
        errors.push_back({utf8Path, err.empty() ? "No se pudo cargar modulo VST3." : err});
        return;
    }
    auto factory = mod->getFactory();
    const std::string factoryVendor = factory.info().vendor();
    int audioIdx = 0;
    for (const auto& ci : factory.classInfos()) {
        if (ci.category() != kVstAudioEffectClass) continue;
        ScannedPlugin p;
        p.path = utf8Path;
        p.name = ci.name();
        p.vendor = ci.vendor().empty() ? factoryVendor : ci.vendor();
        p.version = ci.version();
        p.cid = ci.ID().toString();
        p.subCategories = ci.subCategoriesString();

        // Classify strictly by VST3 subcategories (never treat Fx|... with MIDI as Instrument)
        const bool isSubCatInstrument =
            subCatContainsToken(p.subCategories, "Instrument") ||
            subCatContainsToken(p.subCategories, "Synth") ||
            subCatContainsToken(p.subCategories, "Sampler") ||
            subCatContainsToken(p.subCategories, "Drum");
        const bool isSubCatFx = subCatContainsToken(p.subCategories, "Fx");
        const bool mentionsMidi =
            subCatContainsToken(p.subCategories, "Pitch Shift") ||
            subCatContainsToken(p.subCategories, "Modulation") ||
            subCatContainsToken(p.subCategories, "Filter") ||
            subCatContainsToken(p.subCategories, "External") ||
            p.subCategories.find("MIDI") != std::string::npos;

        // If subcategories explicitly say Fx without Instrument, it is NEVER an Instrument
        p.isInstrument = isSubCatInstrument && !isSubCatFx;
        p.hasAudioInput = !p.isInstrument;
        p.hasAudioOutput = true;
        p.hasEventInput = p.isInstrument || mentionsMidi;
        p.category = p.isInstrument ? "Instrument" : "Fx";
        p.pluginRole = p.isInstrument ? "instrument" : (p.hasEventInput ? "fx_midi" : "fx");
        p.classIndex = audioIdx++;
        plugins.push_back(std::move(p));
    }
}

static void collectBundlesInDir(const fs::path& dir, std::vector<fs::path>& out) {
    std::error_code ec;
    if (!fs::exists(dir, ec)) return;
    if (dir.extension() == ".vst3") {
        out.push_back(dir);
        return;
    }
    if (!fs::is_directory(dir, ec)) return;
    for (auto it = fs::recursive_directory_iterator(dir, fs::directory_options::skip_permission_denied, ec);
         it != fs::recursive_directory_iterator(); it.increment(ec)) {
        if (ec) {
            ec.clear();
            continue;
        }
        const auto& p = it->path();
        if (p.extension() == ".vst3") {
            out.push_back(p);
            if (it->is_directory(ec)) {
                it.disable_recursion_pending();
            }
        }
    }
}

int main(int argc, char** argv) {
#if defined(_WIN32)
    HRESULT comHr = CoInitializeEx(nullptr, COINIT_APARTMENTTHREADED);
    const bool comInit = SUCCEEDED(comHr);
#endif
    auto args = getUtf8Args(argc, argv);
    std::vector<fs::path> dirs;
    std::vector<fs::path> explicitBundles;

    for (size_t i = 1; i < args.size(); ++i) {
        const std::string& a = args[i];
        if (a == "--version") {
            std::cout << "{\"scanner\":\"jmc-vst3-scanner\",\"sdk\":\"Steinberg VST3 SDK 3.8.1 (MIT)\",\"ok\":true}\n";
#if defined(_WIN32)
            if (comInit) CoUninitialize();
#endif
            return 0;
        } else if (a == "--dir" && i + 1 < args.size()) {
            dirs.push_back(utf8ToPath(args[++i]));
        } else if (a == "--bundle" && i + 1 < args.size()) {
            explicitBundles.push_back(utf8ToPath(args[++i]));
        } else if (a.rfind("--", 0) != 0) {
            fs::path p = utf8ToPath(a);
            if (p.extension() == ".vst3") explicitBundles.push_back(p);
            else dirs.push_back(p);
        }
    }

    if (dirs.empty() && explicitBundles.empty()) {
#if defined(_WIN32)
        dirs.emplace_back("C:\\Program Files\\Common Files\\VST3");
#else
        if (const char* home = std::getenv("HOME")) {
            dirs.push_back(fs::path(home) / ".vst3");
        }
        dirs.emplace_back("/usr/lib/vst3");
        dirs.emplace_back("/usr/local/lib/vst3");
#endif
    }

    std::vector<fs::path> bundles = explicitBundles;
    for (const auto& d : dirs) {
        collectBundlesInDir(d, bundles);
    }
    std::sort(bundles.begin(), bundles.end());
    bundles.erase(std::unique(bundles.begin(), bundles.end()), bundles.end());

    std::vector<ScannedPlugin> plugins;
    std::vector<ScanError> errors;
    for (const auto& b : bundles) {
        scanSingleBundle(b, plugins, errors);
    }

    std::cout << "{\"ok\":true,\"scanner\":\"jmc-vst3-scanner\",\"sdk\":\"3.8.1-MIT\",\"bundleCount\":"
              << bundles.size() << ",\"plugins\":[";
    for (size_t i = 0; i < plugins.size(); ++i) {
        const auto& p = plugins[i];
        if (i > 0) std::cout << ",";
        std::cout << "{"
                  << "\"path\":\"" << jsonEscape(p.path) << "\","
                  << "\"name\":\"" << jsonEscape(p.name) << "\","
                  << "\"vendor\":\"" << jsonEscape(p.vendor) << "\","
                  << "\"version\":\"" << jsonEscape(p.version) << "\","
                  << "\"cid\":\"" << jsonEscape(p.cid) << "\","
                  << "\"subCategories\":\"" << jsonEscape(p.subCategories) << "\","
                  << "\"category\":\"" << jsonEscape(p.category) << "\","
                  << "\"pluginRole\":\"" << jsonEscape(p.pluginRole) << "\","
                  << "\"classIndex\":" << p.classIndex << ","
                  << "\"isInstrument\":" << (p.isInstrument ? "true" : "false") << ","
                  << "\"hasAudioInput\":" << (p.hasAudioInput ? "true" : "false") << ","
                  << "\"hasAudioOutput\":" << (p.hasAudioOutput ? "true" : "false") << ","
                  << "\"hasEventInput\":" << (p.hasEventInput ? "true" : "false")
                  << "}";
    }
    std::cout << "],\"errors\":[";
    for (size_t i = 0; i < errors.size(); ++i) {
        if (i > 0) std::cout << ",";
        std::cout << "{\"path\":\"" << jsonEscape(errors[i].path)
                  << "\",\"error\":\"" << jsonEscape(errors[i].error) << "\"}";
    }
    std::cout << "]}\n";
    return 0;
}
