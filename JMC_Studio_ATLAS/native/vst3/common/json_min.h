#pragma once
// JMC Studio ATLAS — Zero-dependency C++17 JSON, Base64 & UTF-8/UTF-16 utilities

#include <algorithm>
#include <cmath>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <map>
#include <sstream>
#include <stdexcept>
#include <string>
#include <vector>

namespace jmc {

class JsonValue {
public:
    enum Type { Null, Bool, Number, String, Array, Object };

    Type type = Null;
    bool boolVal = false;
    double numVal = 0.0;
    std::string strVal;
    std::vector<JsonValue> arrVal;
    std::vector<std::pair<std::string, JsonValue>> objVal;

    JsonValue() = default;
    static JsonValue makeNull() { return JsonValue(); }
    static JsonValue makeBool(bool b) { JsonValue v; v.type = Bool; v.boolVal = b; return v; }
    static JsonValue makeNumber(double n) {
        JsonValue v;
        v.type = Number;
        v.numVal = std::isfinite(n) ? n : 0.0;
        return v;
    }
    static JsonValue makeInt(int64_t n) { return makeNumber(static_cast<double>(n)); }
    static JsonValue makeString(std::string s) { JsonValue v; v.type = String; v.strVal = std::move(s); return v; }
    static JsonValue makeArray() { JsonValue v; v.type = Array; return v; }
    static JsonValue makeObject() { JsonValue v; v.type = Object; return v; }

    bool isNull() const { return type == Null; }
    bool isBool() const { return type == Bool; }
    bool isNumber() const { return type == Number; }
    bool isString() const { return type == String; }
    bool isArray() const { return type == Array; }
    bool isObject() const { return type == Object; }

    void push(JsonValue v) {
        if (type != Array) type = Array;
        arrVal.push_back(std::move(v));
    }

    void set(const std::string& key, JsonValue v) {
        if (type != Object) type = Object;
        for (auto& kv : objVal) {
            if (kv.first == key) {
                kv.second = std::move(v);
                return;
            }
        }
        objVal.emplace_back(key, std::move(v));
    }

    const JsonValue* get(const std::string& key) const {
        if (type != Object) return nullptr;
        for (const auto& kv : objVal) {
            if (kv.first == key) return &kv.second;
        }
        return nullptr;
    }

    bool has(const std::string& key) const { return get(key) != nullptr; }

    std::string getString(const std::string& key, const std::string& def = "") const {
        const auto* v = get(key);
        return (v && v->type == String) ? v->strVal : def;
    }

    double getNumber(const std::string& key, double def = 0.0) const {
        const auto* v = get(key);
        if (!v) return def;
        if (v->type == Number) return v->numVal;
        if (v->type == String) {
            char* end = nullptr;
            double d = std::strtod(v->strVal.c_str(), &end);
            if (end && end != v->strVal.c_str()) return d;
        }
        return def;
    }

    int64_t getInt(const std::string& key, int64_t def = 0) const {
        return static_cast<int64_t>(std::llround(getNumber(key, static_cast<double>(def))));
    }

    bool getBool(const std::string& key, bool def = false) const {
        const auto* v = get(key);
        if (!v) return def;
        if (v->type == Bool) return v->boolVal;
        if (v->type == Number) return v->numVal != 0.0;
        return def;
    }

    static void appendEscapedString(std::string& out, const std::string& s) {
        out.push_back('"');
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
                        std::snprintf(buf, sizeof(buf), "\\u%04x", static_cast<unsigned>(c));
                        out += buf;
                    } else {
                        out.push_back(static_cast<char>(c));
                    }
                    break;
            }
        }
        out.push_back('"');
    }

    void serializeTo(std::string& out) const {
        switch (type) {
            case Null:
                out += "null";
                break;
            case Bool:
                out += (boolVal ? "true" : "false");
                break;
            case Number: {
                if (!std::isfinite(numVal)) {
                    out += "0";
                } else {
                    double intPart = 0.0;
                    if (std::modf(numVal, &intPart) == 0.0 &&
                        numVal >= -9007199254740991.0 && numVal <= 9007199254740991.0) {
                        char buf[32];
                        std::snprintf(buf, sizeof(buf), "%lld", static_cast<long long>(numVal));
                        out += buf;
                    } else {
                        char buf[64];
                        std::snprintf(buf, sizeof(buf), "%.10g", numVal);
                        out += buf;
                    }
                }
                break;
            }
            case String:
                appendEscapedString(out, strVal);
                break;
            case Array:
                out.push_back('[');
                for (size_t i = 0; i < arrVal.size(); ++i) {
                    if (i > 0) out.push_back(',');
                    arrVal[i].serializeTo(out);
                }
                out.push_back(']');
                break;
            case Object:
                out.push_back('{');
                for (size_t i = 0; i < objVal.size(); ++i) {
                    if (i > 0) out.push_back(',');
                    appendEscapedString(out, objVal[i].first);
                    out.push_back(':');
                    objVal[i].second.serializeTo(out);
                }
                out.push_back('}');
                break;
        }
    }

    std::string dump() const {
        std::string out;
        out.reserve(256);
        serializeTo(out);
        return out;
    }
};

namespace detail {
class JsonParser {
    const std::string& src_;
    size_t pos_ = 0;

    void skipWs() {
        while (pos_ < src_.size()) {
            char c = src_[pos_];
            if (c == ' ' || c == '\t' || c == '\r' || c == '\n') ++pos_;
            else break;
        }
    }

    char peek() {
        skipWs();
        if (pos_ >= src_.size()) throw std::runtime_error("Unexpected end of JSON");
        return src_[pos_];
    }

    static void appendUtf8(std::string& out, uint32_t cp) {
        if (cp <= 0x7F) {
            out.push_back(static_cast<char>(cp));
        } else if (cp <= 0x7FF) {
            out.push_back(static_cast<char>(0xC0 | ((cp >> 6) & 0x1F)));
            out.push_back(static_cast<char>(0x80 | (cp & 0x3F)));
        } else if (cp <= 0xFFFF) {
            out.push_back(static_cast<char>(0xE0 | ((cp >> 12) & 0x0F)));
            out.push_back(static_cast<char>(0x80 | ((cp >> 6) & 0x3F)));
            out.push_back(static_cast<char>(0x80 | (cp & 0x3F)));
        } else {
            out.push_back(static_cast<char>(0xF0 | ((cp >> 18) & 0x07)));
            out.push_back(static_cast<char>(0x80 | ((cp >> 12) & 0x3F)));
            out.push_back(static_cast<char>(0x80 | ((cp >> 6) & 0x3F)));
            out.push_back(static_cast<char>(0x80 | (cp & 0x3F)));
        }
    }

    uint32_t parseHex4() {
        if (pos_ + 4 > src_.size()) throw std::runtime_error("Invalid \\u escape");
        uint32_t v = 0;
        for (int i = 0; i < 4; ++i) {
            char c = src_[pos_++];
            v <<= 4;
            if (c >= '0' && c <= '9') v |= static_cast<uint32_t>(c - '0');
            else if (c >= 'a' && c <= 'f') v |= static_cast<uint32_t>(10 + c - 'a');
            else if (c >= 'A' && c <= 'F') v |= static_cast<uint32_t>(10 + c - 'A');
            else throw std::runtime_error("Invalid hex digit in JSON");
        }
        return v;
    }

    std::string parseString() {
        if (peek() != '"') throw std::runtime_error("Expected '\"'");
        ++pos_;
        std::string out;
        while (pos_ < src_.size()) {
            char c = src_[pos_++];
            if (c == '"') return out;
            if (c == '\\') {
                if (pos_ >= src_.size()) throw std::runtime_error("Untruncated escape");
                char e = src_[pos_++];
                switch (e) {
                    case '"': out.push_back('"'); break;
                    case '\\': out.push_back('\\'); break;
                    case '/': out.push_back('/'); break;
                    case 'b': out.push_back('\b'); break;
                    case 'f': out.push_back('\f'); break;
                    case 'n': out.push_back('\n'); break;
                    case 'r': out.push_back('\r'); break;
                    case 't': out.push_back('\t'); break;
                    case 'u': {
                        uint32_t cp = parseHex4();
                        if (cp >= 0xD800 && cp <= 0xDBFF && pos_ + 2 <= src_.size() &&
                            src_[pos_] == '\\' && src_[pos_ + 1] == 'u') {
                            pos_ += 2;
                            uint32_t low = parseHex4();
                            if (low >= 0xDC00 && low <= 0xDFFF) {
                                cp = 0x10000 + (((cp - 0xD800) << 10) | (low - 0xDC00));
                            }
                        }
                        appendUtf8(out, cp);
                        break;
                    }
                    default: out.push_back(e); break;
                }
            } else {
                out.push_back(c);
            }
        }
        throw std::runtime_error("Unterminated JSON string");
    }

    JsonValue parseNumber() {
        size_t start = pos_;
        if (pos_ < src_.size() && src_[pos_] == '-') ++pos_;
        while (pos_ < src_.size() && src_[pos_] >= '0' && src_[pos_] <= '9') ++pos_;
        if (pos_ < src_.size() && src_[pos_] == '.') {
            ++pos_;
            while (pos_ < src_.size() && src_[pos_] >= '0' && src_[pos_] <= '9') ++pos_;
        }
        if (pos_ < src_.size() && (src_[pos_] == 'e' || src_[pos_] == 'E')) {
            ++pos_;
            if (pos_ < src_.size() && (src_[pos_] == '+' || src_[pos_] == '-')) ++pos_;
            while (pos_ < src_.size() && src_[pos_] >= '0' && src_[pos_] <= '9') ++pos_;
        }
        std::string sub = src_.substr(start, pos_ - start);
        char* end = nullptr;
        double val = std::strtod(sub.c_str(), &end);
        if (!end || end == sub.c_str()) throw std::runtime_error("Invalid JSON number");
        return JsonValue::makeNumber(val);
    }

public:
    explicit JsonParser(const std::string& s) : src_(s) {
        // Strip UTF-8 BOM if present
        if (src_.size() >= 3 &&
            static_cast<unsigned char>(src_[0]) == 0xEF &&
            static_cast<unsigned char>(src_[1]) == 0xBB &&
            static_cast<unsigned char>(src_[2]) == 0xBF) {
            pos_ = 3;
        }
    }

    JsonValue parseValue() {
        char c = peek();
        if (c == '"') return JsonValue::makeString(parseString());
        if (c == '{') {
            ++pos_;
            JsonValue obj = JsonValue::makeObject();
            if (peek() == '}') { ++pos_; return obj; }
            while (true) {
                std::string key = parseString();
                if (peek() != ':') throw std::runtime_error("Expected ':' in JSON object");
                ++pos_;
                JsonValue val = parseValue();
                obj.set(key, std::move(val));
                char sep = peek();
                if (sep == '}') { ++pos_; break; }
                if (sep != ',') throw std::runtime_error("Expected ',' or '}' in JSON object");
                ++pos_;
            }
            return obj;
        }
        if (c == '[') {
            ++pos_;
            JsonValue arr = JsonValue::makeArray();
            if (peek() == ']') { ++pos_; return arr; }
            while (true) {
                arr.push(parseValue());
                char sep = peek();
                if (sep == ']') { ++pos_; break; }
                if (sep != ',') throw std::runtime_error("Expected ',' or ']' in JSON array");
                ++pos_;
            }
            return arr;
        }
        if (c == 't') {
            if (src_.compare(pos_, 4, "true") != 0) throw std::runtime_error("Invalid literal");
            pos_ += 4;
            return JsonValue::makeBool(true);
        }
        if (c == 'f') {
            if (src_.compare(pos_, 5, "false") != 0) throw std::runtime_error("Invalid literal");
            pos_ += 5;
            return JsonValue::makeBool(false);
        }
        if (c == 'n') {
            if (src_.compare(pos_, 4, "null") != 0) throw std::runtime_error("Invalid literal");
            pos_ += 4;
            return JsonValue::makeNull();
        }
        if (c == '-' || (c >= '0' && c <= '9')) {
            return parseNumber();
        }
        throw std::runtime_error("Unexpected character in JSON");
    }

    void ensureEnd() {
        skipWs();
        if (pos_ != src_.size()) throw std::runtime_error("Trailing data after JSON");
    }
};
} // namespace detail

inline JsonValue parseJson(const std::string& text) {
    detail::JsonParser p(text);
    JsonValue v = p.parseValue();
    p.ensureEnd();
    return v;
}

// --- Base64 ---
inline size_t base64EncodedSize(size_t rawBytes) {
    return ((rawBytes + 2) / 3) * 4;
}

inline size_t base64EncodeInto(const uint8_t* data, size_t len, char* outBuf) {
    static constexpr char kTable[] =
        "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    size_t j = 0;
    size_t i = 0;
    while (i + 3 <= len) {
        uint32_t n = (static_cast<uint32_t>(data[i]) << 16) |
                     (static_cast<uint32_t>(data[i + 1]) << 8) |
                     static_cast<uint32_t>(data[i + 2]);
        outBuf[j++] = kTable[(n >> 18) & 63];
        outBuf[j++] = kTable[(n >> 12) & 63];
        outBuf[j++] = kTable[(n >> 6) & 63];
        outBuf[j++] = kTable[n & 63];
        i += 3;
    }
    if (i < len) {
        uint32_t n = static_cast<uint32_t>(data[i]) << 16;
        if (i + 1 < len) n |= static_cast<uint32_t>(data[i + 1]) << 8;
        outBuf[j++] = kTable[(n >> 18) & 63];
        outBuf[j++] = kTable[(n >> 12) & 63];
        outBuf[j++] = (i + 1 < len) ? kTable[(n >> 6) & 63] : '=';
        outBuf[j++] = '=';
    }
    return j;
}

inline std::string base64Encode(const uint8_t* data, size_t len) {
    if (len == 0) return "";
    std::string out(base64EncodedSize(len), '\0');
    base64EncodeInto(data, len, &out[0]);
    return out;
}

inline std::string base64Encode(const std::vector<uint8_t>& bytes) {
    return bytes.empty() ? std::string() : base64Encode(bytes.data(), bytes.size());
}

inline size_t base64DecodeInto(const char* src, size_t srcLen, uint8_t* out, size_t maxOut) {
    auto val = [](unsigned char c) -> int {
        if (c >= 'A' && c <= 'Z') return c - 'A';
        if (c >= 'a' && c <= 'z') return c - 'a' + 26;
        if (c >= '0' && c <= '9') return c - '0' + 52;
        if (c == '+' || c == '-') return 62;
        if (c == '/' || c == '_') return 63;
        return -1;
    };
    size_t written = 0;
    uint32_t acc = 0;
    int bits = 0;
    for (size_t i = 0; i < srcLen; ++i) {
        unsigned char c = static_cast<unsigned char>(src[i]);
        if (c == '=') break;
        int d = val(c);
        if (d < 0) continue;
        acc = (acc << 6) | static_cast<uint32_t>(d);
        bits += 6;
        if (bits >= 8) {
            bits -= 8;
            if (written < maxOut) {
                out[written++] = static_cast<uint8_t>((acc >> bits) & 0xFFu);
            }
        }
    }
    return written;
}

inline std::vector<uint8_t> base64Decode(const std::string& s) {
    if (s.empty()) return {};
    std::vector<uint8_t> out((s.size() * 3) / 4 + 4);
    size_t n = base64DecodeInto(s.data(), s.size(), out.data(), out.size());
    out.resize(n);
    return out;
}

// --- UTF-16 <-> UTF-8 helpers (for Steinberg::char16 / String128) ---
template <typename Char16T>
inline std::string utf16ToUtf8(const Char16T* u16, size_t maxChars = 128) {
    if (!u16) return "";
    std::string out;
    for (size_t i = 0; i < maxChars && u16[i] != 0; ++i) {
        uint32_t cp = static_cast<uint16_t>(u16[i]);
        if (cp >= 0xD800 && cp <= 0xDBFF && i + 1 < maxChars) {
            uint32_t low = static_cast<uint16_t>(u16[i + 1]);
            if (low >= 0xDC00 && low <= 0xDFFF) {
                cp = 0x10000 + (((cp - 0xD800) << 10) | (low - 0xDC00));
                ++i;
            }
        }
        if (cp <= 0x7F) {
            out.push_back(static_cast<char>(cp));
        } else if (cp <= 0x7FF) {
            out.push_back(static_cast<char>(0xC0 | ((cp >> 6) & 0x1F)));
            out.push_back(static_cast<char>(0x80 | (cp & 0x3F)));
        } else if (cp <= 0xFFFF) {
            out.push_back(static_cast<char>(0xE0 | ((cp >> 12) & 0x0F)));
            out.push_back(static_cast<char>(0x80 | ((cp >> 6) & 0x3F)));
            out.push_back(static_cast<char>(0x80 | (cp & 0x3F)));
        } else {
            out.push_back(static_cast<char>(0xF0 | ((cp >> 18) & 0x07)));
            out.push_back(static_cast<char>(0x80 | ((cp >> 12) & 0x3F)));
            out.push_back(static_cast<char>(0x80 | ((cp >> 6) & 0x3F)));
            out.push_back(static_cast<char>(0x80 | (cp & 0x3F)));
        }
    }
    return out;
}

template <typename Char16T>
inline void utf8ToUtf16(const std::string& utf8, Char16T* dst, size_t maxChars = 128) {
    if (!dst || maxChars == 0) return;
    size_t outIdx = 0;
    size_t i = 0;
    while (i < utf8.size() && outIdx + 1 < maxChars) {
        unsigned char c = static_cast<unsigned char>(utf8[i]);
        uint32_t cp = 0;
        if (c < 0x80) {
            cp = c;
            i += 1;
        } else if ((c & 0xE0) == 0xC0 && i + 1 < utf8.size()) {
            cp = ((c & 0x1F) << 6) | (static_cast<unsigned char>(utf8[i + 1]) & 0x3F);
            i += 2;
        } else if ((c & 0xF0) == 0xE0 && i + 2 < utf8.size()) {
            cp = ((c & 0x0F) << 12) |
                 ((static_cast<unsigned char>(utf8[i + 1]) & 0x3F) << 6) |
                 (static_cast<unsigned char>(utf8[i + 2]) & 0x3F);
            i += 3;
        } else if ((c & 0xF8) == 0xF0 && i + 3 < utf8.size()) {
            cp = ((c & 0x07) << 18) |
                 ((static_cast<unsigned char>(utf8[i + 1]) & 0x3F) << 12) |
                 ((static_cast<unsigned char>(utf8[i + 2]) & 0x3F) << 6) |
                 (static_cast<unsigned char>(utf8[i + 3]) & 0x3F);
            i += 4;
        } else {
            cp = '?';
            i += 1;
        }
        if (cp <= 0xFFFF) {
            dst[outIdx++] = static_cast<Char16T>(cp);
        } else if (outIdx + 2 < maxChars) {
            cp -= 0x10000;
            dst[outIdx++] = static_cast<Char16T>(0xD800 + ((cp >> 10) & 0x3FF));
            dst[outIdx++] = static_cast<Char16T>(0xDC00 + (cp & 0x3FF));
        } else {
            break;
        }
    }
    dst[outIdx] = 0;
}

} // namespace jmc
