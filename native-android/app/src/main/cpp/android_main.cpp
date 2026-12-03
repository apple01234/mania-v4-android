#include <aaudio/AAudio.h>
#include <android/input.h>
#include <android/log.h>
#include <android_native_app_glue.h>
#include <EGL/egl.h>
#include <GLES3/gl3.h>
#include <jni.h>
#include <time.h>

#include <algorithm>
#include <array>
#include <atomic>
#include <cmath>
#include <cstdint>
#include <cstdio>
#include <cstring>
#include <memory>
#include <mutex>
#include <string>
#include <unordered_map>
#include <vector>

#include "mania_engine.hpp"
#include "osu_parser.hpp"

#define LOG_TAG "MANIA_V4"
#define LOGI(...) __android_log_print(ANDROID_LOG_INFO, LOG_TAG, __VA_ARGS__)
#define LOGE(...) __android_log_print(ANDROID_LOG_ERROR, LOG_TAG, __VA_ARGS__)

namespace {

constexpr float kTwoPi = 6.28318530717958647692f;

inline int64_t monotonic_now_ns() noexcept {
    struct timespec ts {};
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return static_cast<int64_t>(ts.tv_sec) * 1000000000LL + static_cast<int64_t>(ts.tv_nsec);
}

inline float midi_to_freq(int midi) noexcept {
    return 440.0f * std::pow(2.0f, static_cast<float>(midi - 69) / 12.0f);
}

// --- Thread-safe Import Mailbox (Java worker thread -> Native GL main thread) ---
struct ImportedPcmData {
    std::vector<float> stereo_samples; // interleaved L,R floats
    int sample_rate = 48000;
};

struct PendingBeatmapImport {
    bool ready = false;
    std::vector<maniav4::Chart> charts;
    std::shared_ptr<ImportedPcmData> audio;
};

std::mutex g_import_mutex;
PendingBeatmapImport g_pending_import;

// --- Ultra-Low-Latency Stereo AAudio Engine (Imported PCM + Procedural Synth + 8-Voice Hitsounds) ---
struct HitTriggerMsg {
    uint8_t lane = 0;
    uint8_t is_release = 0;
};

struct ActiveHitVoice {
    const std::vector<float>* pcm = nullptr;
    size_t pos = 0;
    float pan_l = 0.7f;
    float pan_r = 0.7f;
    bool active = false;
};

struct ProAudioEngine {
    static constexpr size_t kQueueCap = 32; // power of 2
    static constexpr size_t kMaxVoices = 8;
    static constexpr size_t kPcmSlotCount = 4;

    AAudioStream* stream = nullptr;
    float sample_rate = 48000.0f;

    // Pre-rendered crisp hitsound PCM buffers
    std::vector<float> hit_outer_pcm;
    std::vector<float> hit_inner_pcm;
    std::vector<float> hit_release_pcm;

    // Lock-free SPSC queue from input thread -> AAudio callback thread
    std::array<HitTriggerMsg, kQueueCap> queue{};
    std::atomic<uint32_t> q_write{0};
    std::atomic<uint32_t> q_read{0};
    std::array<ActiveHitVoice, kMaxVoices> voices{};

    // Lock-free rotating slots for imported decoded .osz/.osu audio (real MP3/OGG/WAV)
    std::array<ImportedPcmData, kPcmSlotCount> pcm_slots{};
    std::atomic<int> active_pcm_slot{-1}; // -1 = use procedural synth BGM
    int next_pcm_slot = 0;

    // Song clock & procedural BGM parameters (audio-master clock)
    std::atomic<uint64_t> song_frames{0};
    std::atomic<int64_t> last_cb_mono_ns{0};
    std::atomic<float> bpm{136.0f};
    std::atomic<uint8_t> synth_seed{1};
    std::atomic<bool> playing{false};

    // Procedural synth state (audio thread only)
    float lead_phase_a = 0.0f;
    float lead_phase_b = 0.0f;
    float bass_phase = 0.0f;
    float bass_lp = 0.0f;
    float kick_phase = 0.0f;
    float pad_phase_0 = 0.0f;
    float pad_phase_1 = 0.0f;
    float pad_phase_2 = 0.0f;
    uint32_t rng_state = 0x12345678u;

    inline float next_noise() noexcept {
        rng_state ^= rng_state << 13;
        rng_state ^= rng_state >> 17;
        rng_state ^= rng_state << 5;
        return static_cast<float>(static_cast<int32_t>(rng_state)) * (1.0f / 2147483648.0f);
    }

    void build_hitsound_buffers(float sr) {
        auto make_hit = [sr](float freq_hz, float dur_sec, float noise_amt) {
            const size_t len = static_cast<size_t>(sr * dur_sec);
            std::vector<float> buf(len, 0.0f);
            float phase = 0.0f;
            uint32_t nseed = static_cast<uint32_t>(freq_hz * 17.0f) | 1u;
            for (size_t i = 0; i < len; ++i) {
                const float t = static_cast<float>(i) / sr;
                const float env = std::exp(-t * 58.0f);
                const float click_env = std::exp(-t * 280.0f);
                const float inst_f = freq_hz * (0.35f + 0.65f * std::exp(-t * 48.0f));
                phase += (kTwoPi * inst_f) / sr;
                const float tonal = std::sin(phase) * 0.68f + std::sin(phase * 2.02f) * 0.22f;
                nseed = nseed * 1664525u + 1013904223u;
                const float n = (static_cast<float>(static_cast<int32_t>(nseed)) / 2147483648.0f);
                const float val = (tonal * env + n * noise_amt * click_env) * 0.72f;
                buf[i] = std::clamp(val, -1.0f, 1.0f);
            }
            return buf;
        };

        hit_outer_pcm = make_hit(1040.0f, 0.055f, 0.42f);
        hit_inner_pcm = make_hit(1240.0f, 0.055f, 0.46f);
        hit_release_pcm = make_hit(840.0f, 0.042f, 0.12f);
    }

    static aaudio_data_callback_result_t audio_callback(
        AAudioStream* /*s*/, void* user_data, void* audio_data, int32_t num_frames) {
        auto* self = static_cast<ProAudioEngine*>(user_data);
        auto* out = static_cast<float*>(audio_data);

        // Drain lock-free hitsound trigger queue
        uint32_t r = self->q_read.load(std::memory_order_acquire);
        const uint32_t w = self->q_write.load(std::memory_order_acquire);
        while (r != w) {
            const HitTriggerMsg msg = self->queue[r & (kQueueCap - 1)];
            ++r;
            ActiveHitVoice* slot = &self->voices[0];
            size_t oldest_pos = 0;
            for (auto& v : self->voices) {
                if (!v.active) {
                    slot = &v;
                    break;
                }
                if (v.pos >= oldest_pos) {
                    oldest_pos = v.pos;
                    slot = &v;
                }
            }
            const bool inner = (msg.lane == 1 || msg.lane == 2);
            slot->pcm = msg.is_release
                ? &self->hit_release_pcm
                : (inner ? &self->hit_inner_pcm : &self->hit_outer_pcm);
            slot->pos = 0;
            const float pan = (static_cast<float>(msg.lane) - 1.5f) * 0.22f;
            slot->pan_l = 0.72f - pan * 0.35f;
            slot->pan_r = 0.72f + pan * 0.35f;
            slot->active = (slot->pcm != nullptr && !slot->pcm->empty());
        }
        self->q_read.store(r, std::memory_order_release);

        const float sr = self->sample_rate;
        const float inv_sr = 1.0f / sr;
        const bool is_playing = self->playing.load(std::memory_order_relaxed);
        const int pcm_slot = self->active_pcm_slot.load(std::memory_order_acquire);
        const float cur_bpm = self->bpm.load(std::memory_order_relaxed);
        const uint8_t seed = self->synth_seed.load(std::memory_order_relaxed);

        static constexpr std::array<int, 8> kScale1 = {60, 63, 65, 67, 70, 72, 75, 79};
        static constexpr std::array<int, 8> kScale2 = {62, 65, 67, 69, 72, 74, 77, 81};
        static constexpr std::array<int, 8> kScale3 = {57, 60, 62, 64, 67, 69, 72, 76};
        const auto& scale = (seed == 2) ? kScale2 : ((seed == 3) ? kScale3 : kScale1);

        static constexpr std::array<int, 8> kPat1 = {0, 2, 4, 5, 4, 2, 3, 1};
        static constexpr std::array<int, 8> kPat2 = {0, 4, 5, 7, 5, 3, 4, 2};
        static constexpr std::array<int, 8> kPat3 = {0, 5, 7, 4, 6, 7, 5, 3};
        const auto& pat = (seed == 2) ? kPat2 : ((seed == 3) ? kPat3 : kPat1);
        static constexpr std::array<int, 4> kChords = {0, 3, 5, 4};

        const float step_sec = 60.0f / std::max(60.0f, cur_bpm) / 4.0f;
        const float lead_in_sec = 1.8f;
        uint64_t f_cur = self->song_frames.load(std::memory_order_relaxed);

        const ImportedPcmData* ext_pcm = nullptr;
        size_t ext_frames = 0;
        double ext_ratio = 1.0;
        if (pcm_slot >= 0 && pcm_slot < static_cast<int>(kPcmSlotCount)) {
            const auto& candidate = self->pcm_slots[static_cast<size_t>(pcm_slot)];
            if (candidate.stereo_samples.size() >= 2 && candidate.sample_rate > 0) {
                ext_pcm = &candidate;
                ext_frames = candidate.stereo_samples.size() / 2;
                ext_ratio = static_cast<double>(candidate.sample_rate) / static_cast<double>(sr);
            }
        }

        for (int32_t i = 0; i < num_frames; ++i) {
            float mix_l = 0.0f;
            float mix_r = 0.0f;

            if (is_playing) {
                if (ext_pcm != nullptr) {
                    // 1A. Real Imported Track Audio (linear interpolation resampling, zero A/V drift)
                    const double src_pos = static_cast<double>(f_cur) * ext_ratio;
                    const size_t idx0 = static_cast<size_t>(src_pos);
                    if (idx0 + 1 < ext_frames) {
                        const float frac = static_cast<float>(src_pos - static_cast<double>(idx0));
                        const float l0 = ext_pcm->stereo_samples[idx0 * 2];
                        const float r0 = ext_pcm->stereo_samples[idx0 * 2 + 1];
                        const float l1 = ext_pcm->stereo_samples[(idx0 + 1) * 2];
                        const float r1 = ext_pcm->stereo_samples[(idx0 + 1) * 2 + 1];
                        mix_l += (l0 + (l1 - l0) * frac) * 0.78f;
                        mix_r += (r0 + (r1 - r0) * frac) * 0.78f;
                    }
                } else {
                    // 1B. Procedural Stereo Synthwave BGM synced strictly to sample cursor
                    const float song_sec = static_cast<float>(f_cur) * inv_sr;
                    const float rel_sec = song_sec - lead_in_sec;
                    if (rel_sec >= 0.0f) {
                        const float step_f = rel_sec / step_sec;
                        const int step_idx = static_cast<int>(step_f);
                        const float step_t = (step_f - static_cast<float>(step_idx)) * step_sec;
                        const int in_bar = step_idx & 15;
                        const int bar = step_idx >> 4;
                        const int root_idx = kChords[bar & 3];

                        const int beat_step = in_bar & 3;
                        const float beat_t = (static_cast<float>(beat_step) + (step_f - static_cast<float>(step_idx))) * step_sec;
                        if (beat_t < 0.16f) {
                            const float kfreq = 42.0f + 130.0f * std::exp(-beat_t * 36.0f);
                            self->kick_phase += kTwoPi * kfreq * inv_sr;
                            if (self->kick_phase > kTwoPi) self->kick_phase -= kTwoPi;
                            const float kenv = std::exp(-beat_t * 24.0f);
                            const float kick = std::sin(self->kick_phase) * kenv * 0.34f;
                            mix_l += kick;
                            mix_r += kick;
                        }

                        if ((in_bar == 4 || in_bar == 12) && step_t < 0.095f) {
                            const float senv = std::exp(-step_t * 38.0f);
                            const float sn = self->next_noise() * senv * 0.16f;
                            mix_l += sn;
                            mix_r += sn;
                        }

                        if ((in_bar & 1) == 1 && step_t < 0.032f) {
                            const float henv = std::exp(-step_t * 110.0f);
                            const float hh = self->next_noise() * henv * 0.055f;
                            mix_l += hh * 0.9f;
                            mix_r += hh * 1.1f;
                        }

                        const float bass_t = ((in_bar & 1) * step_sec) + step_t;
                        const float bass_freq = midi_to_freq(scale[root_idx % 8] - 24);
                        self->bass_phase += bass_freq * inv_sr;
                        if (self->bass_phase >= 1.0f) self->bass_phase -= 1.0f;
                        const float raw_saw = 2.0f * self->bass_phase - 1.0f;
                        const float cutoff = 0.06f + 0.24f * std::exp(-bass_t * 14.0f);
                        self->bass_lp += cutoff * (raw_saw - self->bass_lp);
                        const float bass = self->bass_lp * std::exp(-bass_t * 4.5f) * 0.22f;
                        mix_l += bass;
                        mix_r += bass;

                        const int arp_slot = (in_bar >> 1) & 7;
                        const int note_idx = (pat[arp_slot] + (bar & 3)) & 7;
                        const float lead_f = midi_to_freq(scale[note_idx] + ((bar & 4) ? 12 : 0));
                        self->lead_phase_a += (lead_f * 0.996f) * inv_sr;
                        self->lead_phase_b += (lead_f * 1.004f) * inv_sr;
                        if (self->lead_phase_a >= 1.0f) self->lead_phase_a -= 1.0f;
                        if (self->lead_phase_b >= 1.0f) self->lead_phase_b -= 1.0f;
                        const float lenv = std::exp(-bass_t * 7.5f) * 0.105f;
                        const float saw_a = (seed == 3)
                            ? (2.0f * self->lead_phase_a - 1.0f)
                            : std::sin(self->lead_phase_a * kTwoPi);
                        const float saw_b = (seed == 3)
                            ? (2.0f * self->lead_phase_b - 1.0f)
                            : std::sin(self->lead_phase_b * kTwoPi);
                        mix_l += saw_a * lenv;
                        mix_r += saw_b * lenv;

                        const float f0 = midi_to_freq(scale[root_idx & 7] - 12);
                        const float f1 = midi_to_freq(scale[(root_idx + 2) & 7] - 12);
                        const float f2 = midi_to_freq(scale[(root_idx + 4) & 7] - 12);
                        self->pad_phase_0 += kTwoPi * f0 * inv_sr;
                        self->pad_phase_1 += kTwoPi * f1 * inv_sr;
                        self->pad_phase_2 += kTwoPi * f2 * inv_sr;
                        if (self->pad_phase_0 > kTwoPi) self->pad_phase_0 -= kTwoPi;
                        if (self->pad_phase_1 > kTwoPi) self->pad_phase_1 -= kTwoPi;
                        if (self->pad_phase_2 > kTwoPi) self->pad_phase_2 -= kTwoPi;
                        const float pad = (std::sin(self->pad_phase_0) + std::sin(self->pad_phase_1) + std::sin(self->pad_phase_2)) * 0.032f;
                        mix_l += pad;
                        mix_r += pad;
                    }
                }
                ++f_cur;
            }

            // 2. 8-Voice Polyphonic Crisp Hitsounds
            for (auto& v : self->voices) {
                if (!v.active || !v.pcm) continue;
                if (v.pos < v.pcm->size()) {
                    const float s = (*v.pcm)[v.pos++];
                    mix_l += s * v.pan_l;
                    mix_r += s * v.pan_r;
                } else {
                    v.active = false;
                }
            }

            out[i * 2] = std::tanh(mix_l * 1.15f);
            out[i * 2 + 1] = std::tanh(mix_r * 1.15f);
        }

        if (is_playing) {
            self->song_frames.store(f_cur, std::memory_order_release);
        }
        self->last_cb_mono_ns.store(monotonic_now_ns(), std::memory_order_release);
        return AAUDIO_CALLBACK_RESULT_CONTINUE;
    }

    void start() {
        if (stream) return;
        AAudioStreamBuilder* builder = nullptr;
        if (AAudio_createStreamBuilder(&builder) != AAUDIO_OK) return;
        AAudioStreamBuilder_setDirection(builder, AAUDIO_DIRECTION_OUTPUT);
        AAudioStreamBuilder_setFormat(builder, AAUDIO_FORMAT_PCM_FLOAT);
        AAudioStreamBuilder_setChannelCount(builder, 2);
        AAudioStreamBuilder_setPerformanceMode(builder, AAUDIO_PERFORMANCE_MODE_LOW_LATENCY);
        AAudioStreamBuilder_setSharingMode(builder, AAUDIO_SHARING_MODE_EXCLUSIVE);
        AAudioStreamBuilder_setDataCallback(builder, audio_callback, this);

        if (AAudioStreamBuilder_openStream(builder, &stream) == AAUDIO_OK) {
            sample_rate = static_cast<float>(AAudioStream_getSampleRate(stream));
            const int32_t burst = AAudioStream_getFramesPerBurst(stream);
            if (burst > 0) {
                AAudioStream_setBufferSizeInFrames(stream, burst * 2);
            }
            build_hitsound_buffers(sample_rate);
            last_cb_mono_ns.store(monotonic_now_ns(), std::memory_order_release);
            AAudioStream_requestStart(stream);
            LOGI("AAudio Pro Stereo started @ %.0f Hz (burst=%d)", sample_rate, burst);
        }
        AAudioStreamBuilder_delete(builder);
    }

    int load_imported_pcm(const ImportedPcmData& data) {
        const int slot = next_pcm_slot;
        next_pcm_slot = (next_pcm_slot + 1) % static_cast<int>(kPcmSlotCount);
        pcm_slots[static_cast<size_t>(slot)] = data;
        return slot;
    }

    void reset_track(float track_bpm, uint8_t seed, int pcm_slot) noexcept {
        active_pcm_slot.store(pcm_slot, std::memory_order_release);
        bpm.store(track_bpm, std::memory_order_relaxed);
        synth_seed.store(seed, std::memory_order_relaxed);
        song_frames.store(0, std::memory_order_release);
        last_cb_mono_ns.store(monotonic_now_ns(), std::memory_order_release);
        playing.store(true, std::memory_order_release);
    }

    void trigger_hitsound(uint8_t lane, bool release) noexcept {
        const uint32_t w = q_write.load(std::memory_order_relaxed);
        const uint32_t r = q_read.load(std::memory_order_acquire);
        if (w - r >= kQueueCap) return;
        queue[w & (kQueueCap - 1)] = HitTriggerMsg{lane, static_cast<uint8_t>(release ? 1 : 0)};
        q_write.store(w + 1, std::memory_order_release);
    }

    float audio_song_ms(int64_t now_ns) const noexcept {
        const uint64_t frames = song_frames.load(std::memory_order_acquire);
        const int64_t cb_ns = last_cb_mono_ns.load(std::memory_order_acquire);
        const float base_ms = (static_cast<float>(frames) / std::max(8000.0f, sample_rate)) * 1000.0f;
        const float interp_ms = std::clamp(static_cast<float>(now_ns - cb_ns) * 1e-6f, 0.0f, 35.0f);
        return base_ms + interp_ms;
    }

    bool has_active_stream() const noexcept { return stream != nullptr; }

    void stop() {
        playing.store(false, std::memory_order_release);
        if (stream) {
            AAudioStream_requestStop(stream);
            AAudioStream_close(stream);
            stream = nullptr;
        }
    }
};

// --- OpenGL ES 3.0 Dual-Pass Batched Renderer (Alpha + Additive Bloom + Circle/Bar Notes) ---
struct Vertex2D {
    float x, y;
    float r, g, b, a;
};

struct ColorRGBA {
    float r, g, b, a;
};

struct HitParticle {
    bool active = false;
    float x = 0.0f;
    float y = 0.0f;
    float vx = 0.0f;
    float vy = 0.0f;
    float life = 0.0f;
    float max_life = 0.35f;
    float size = 10.0f;
    ColorRGBA col{0.22f, 0.74f, 0.97f, 1.0f};
};

struct PlaylistEntry {
    maniav4::Chart chart;
    bool is_imported = false;
    int pcm_slot = -1;
};

constexpr const char* kVertShader = R"(#version 300 es
layout(location = 0) in vec2 aPos;
layout(location = 1) in vec4 aCol;
out vec4 vCol;
void main() {
    gl_Position = vec4(aPos, 0.0, 1.0);
    vCol = aCol;
}
)";

constexpr const char* kFragShader = R"(#version 300 es
precision mediump float;
in vec4 vCol;
out vec4 fragColor;
void main() {
    fragColor = vCol;
}
)";

// Crisp 5x7 bitmap glyph table for zero-dependency high-DPI HUD text
const uint8_t* glyph_rows(char c) noexcept {
    static constexpr uint8_t kBlank[7] = {0, 0, 0, 0, 0, 0, 0};
    static constexpr uint8_t kDigits[10][7] = {
        {0x0E, 0x11, 0x13, 0x15, 0x19, 0x11, 0x0E},
        {0x04, 0x0C, 0x04, 0x04, 0x04, 0x04, 0x0E},
        {0x0E, 0x11, 0x01, 0x06, 0x08, 0x10, 0x1F},
        {0x1F, 0x02, 0x04, 0x06, 0x01, 0x11, 0x0E},
        {0x02, 0x06, 0x0A, 0x12, 0x1F, 0x02, 0x02},
        {0x1F, 0x10, 0x1E, 0x01, 0x01, 0x11, 0x0E},
        {0x06, 0x08, 0x10, 0x1E, 0x11, 0x11, 0x0E},
        {0x1F, 0x01, 0x02, 0x04, 0x08, 0x08, 0x08},
        {0x0E, 0x11, 0x11, 0x0E, 0x11, 0x11, 0x0E},
        {0x0E, 0x11, 0x11, 0x0F, 0x01, 0x02, 0x0C},
    };
    if (c >= '0' && c <= '9') return kDigits[c - '0'];

    static constexpr uint8_t kA[7] = {0x0E, 0x11, 0x11, 0x1F, 0x11, 0x11, 0x11};
    static constexpr uint8_t kB[7] = {0x1E, 0x11, 0x11, 0x1E, 0x11, 0x11, 0x1E};
    static constexpr uint8_t kC[7] = {0x0E, 0x11, 0x10, 0x10, 0x10, 0x11, 0x0E};
    static constexpr uint8_t kD[7] = {0x1E, 0x11, 0x11, 0x11, 0x11, 0x11, 0x1E};
    static constexpr uint8_t kE[7] = {0x1F, 0x10, 0x10, 0x1E, 0x10, 0x10, 0x1F};
    static constexpr uint8_t kF[7] = {0x1F, 0x10, 0x10, 0x1E, 0x10, 0x10, 0x10};
    static constexpr uint8_t kG[7] = {0x0E, 0x11, 0x10, 0x17, 0x11, 0x11, 0x0F};
    static constexpr uint8_t kH[7] = {0x11, 0x11, 0x11, 0x1F, 0x11, 0x11, 0x11};
    static constexpr uint8_t kI[7] = {0x0E, 0x04, 0x04, 0x04, 0x04, 0x04, 0x0E};
    static constexpr uint8_t kJ[7] = {0x07, 0x02, 0x02, 0x02, 0x12, 0x12, 0x0C};
    static constexpr uint8_t kK[7] = {0x11, 0x12, 0x14, 0x18, 0x14, 0x12, 0x11};
    static constexpr uint8_t kL[7] = {0x10, 0x10, 0x10, 0x10, 0x10, 0x10, 0x1F};
    static constexpr uint8_t kM[7] = {0x11, 0x1B, 0x15, 0x15, 0x11, 0x11, 0x11};
    static constexpr uint8_t kN[7] = {0x11, 0x19, 0x15, 0x13, 0x11, 0x11, 0x11};
    static constexpr uint8_t kO[7] = {0x0E, 0x11, 0x11, 0x11, 0x11, 0x11, 0x0E};
    static constexpr uint8_t kP[7] = {0x1E, 0x11, 0x11, 0x1E, 0x10, 0x10, 0x10};
    static constexpr uint8_t kR[7] = {0x1E, 0x11, 0x11, 0x1E, 0x14, 0x12, 0x11};
    static constexpr uint8_t kS[7] = {0x0F, 0x10, 0x10, 0x0E, 0x01, 0x01, 0x1E};
    static constexpr uint8_t kT[7] = {0x1F, 0x04, 0x04, 0x04, 0x04, 0x04, 0x04};
    static constexpr uint8_t kU[7] = {0x11, 0x11, 0x11, 0x11, 0x11, 0x11, 0x0E};
    static constexpr uint8_t kV[7] = {0x11, 0x11, 0x11, 0x11, 0x11, 0x0A, 0x04};
    static constexpr uint8_t kW[7] = {0x11, 0x11, 0x11, 0x15, 0x15, 0x1B, 0x11};
    static constexpr uint8_t kX[7] = {0x11, 0x11, 0x0A, 0x04, 0x0A, 0x11, 0x11};
    static constexpr uint8_t kY[7] = {0x11, 0x11, 0x0A, 0x04, 0x04, 0x04, 0x04};
    static constexpr uint8_t kDot[7] = {0x00, 0x00, 0x00, 0x00, 0x00, 0x0C, 0x0C};
    static constexpr uint8_t kPct[7] = {0x19, 0x19, 0x02, 0x04, 0x08, 0x13, 0x13};
    static constexpr uint8_t kPlus[7] = {0x00, 0x04, 0x04, 0x1F, 0x04, 0x04, 0x00};
    static constexpr uint8_t kMinus[7] = {0x00, 0x00, 0x00, 0x1F, 0x00, 0x00, 0x00};
    static constexpr uint8_t kSlash[7] = {0x01, 0x02, 0x02, 0x04, 0x08, 0x08, 0x10};

    switch (c) {
        case 'A': return kA; case 'B': return kB; case 'C': return kC; case 'D': return kD;
        case 'E': return kE; case 'F': return kF; case 'G': return kG; case 'H': return kH;
        case 'I': return kI; case 'J': return kJ; case 'K': return kK; case 'L': return kL;
        case 'M': return kM; case 'N': return kN; case 'O': return kO; case 'P': return kP;
        case 'R': return kR; case 'S': return kS; case 'T': return kT; case 'U': return kU;
        case 'V': return kV; case 'W': return kW; case 'X': return kX; case 'Y': return kY;
        case '.': return kDot; case '%': return kPct; case '+': return kPlus;
        case '-': return kMinus; case '/': return kSlash;
        default: return kBlank;
    }
}

ColorRGBA judgment_color(maniav4::Judgment j) noexcept {
    switch (j) {
        case maniav4::Judgment::MAX:  return {0.992f, 0.878f, 0.278f, 1.0f};
        case maniav4::Judgment::W300: return {0.220f, 0.741f, 0.973f, 1.0f};
        case maniav4::Judgment::W200: return {0.204f, 0.827f, 0.600f, 1.0f};
        case maniav4::Judgment::W100: return {0.753f, 0.518f, 0.988f, 1.0f};
        case maniav4::Judgment::W50:  return {0.984f, 0.573f, 0.235f, 1.0f};
        case maniav4::Judgment::MISS: return {0.957f, 0.247f, 0.369f, 1.0f};
    }
    return {1.0f, 1.0f, 1.0f, 1.0f};
}

const char* judgment_label(maniav4::Judgment j) noexcept {
    switch (j) {
        case maniav4::Judgment::MAX:  return "MAX";
        case maniav4::Judgment::W300: return "300";
        case maniav4::Judgment::W200: return "200";
        case maniav4::Judgment::W100: return "100";
        case maniav4::Judgment::W50:  return "50";
        case maniav4::Judgment::MISS: return "MISS";
    }
    return "";
}

struct NativeAppState {
    static constexpr size_t kMaxParticles = 160;

    android_app* app = nullptr;
    EGLDisplay display = EGL_NO_DISPLAY;
    EGLSurface surface = EGL_NO_SURFACE;
    EGLContext context = EGL_NO_CONTEXT;
    GLuint program = 0;
    GLuint vbo = 0;
    int width = 1080;
    int height = 1920;

    std::vector<PlaylistEntry> playlist;
    size_t current_track = 0;
    std::unique_ptr<maniav4::ManiaEngine> engine;
    ProAudioEngine audio;
    std::unordered_map<int32_t, uint8_t> pointer_lanes;
    std::vector<Vertex2D> batch_alpha;
    std::vector<Vertex2D> batch_add;
    std::array<HitParticle, kMaxParticles> particles{};
    size_t particle_cursor = 0;
    uint32_t particle_rng = 0x9E3779B9u;

    int64_t fallback_start_ns = 0;
    int64_t last_frame_ns = 0;
    int scroll_speed = 23;
    bool circle_notes = true; // Circle notes enabled by default (toggleable CIR / BAR)
    bool auto_play = false;
    bool running = false;

    void init_builtin_playlist() {
        if (!playlist.empty()) return;
        for (uint8_t i = 0; i < 3; ++i) {
            playlist.push_back(PlaylistEntry{
                maniav4::ManiaEngine::create_builtin_chart(i),
                false,
                -1
            });
        }
    }

    inline float prand01() noexcept {
        particle_rng = particle_rng * 1664525u + 1013904223u;
        return static_cast<float>(particle_rng >> 8) * (1.0f / 16777216.0f);
    }

    static GLuint compile_shader(GLenum type, const char* src) {
        GLuint s = glCreateShader(type);
        glShaderSource(s, 1, &src, nullptr);
        glCompileShader(s);
        return s;
    }

    bool init_gl(ANativeWindow* window) {
        display = eglGetDisplay(EGL_DEFAULT_DISPLAY);
        eglInitialize(display, nullptr, nullptr);

        const EGLint msaa_attribs[] = {
            EGL_RENDERABLE_TYPE, EGL_OPENGL_ES3_BIT,
            EGL_SURFACE_TYPE, EGL_WINDOW_BIT,
            EGL_RED_SIZE, 8, EGL_GREEN_SIZE, 8, EGL_BLUE_SIZE, 8,
            EGL_SAMPLE_BUFFERS, 1,
            EGL_SAMPLES, 4,
            EGL_NONE
        };
        const EGLint fallback_attribs[] = {
            EGL_RENDERABLE_TYPE, EGL_OPENGL_ES3_BIT,
            EGL_SURFACE_TYPE, EGL_WINDOW_BIT,
            EGL_RED_SIZE, 8, EGL_GREEN_SIZE, 8, EGL_BLUE_SIZE, 8,
            EGL_NONE
        };

        EGLConfig config = nullptr;
        EGLint num_configs = 0;
        eglChooseConfig(display, msaa_attribs, &config, 1, &num_configs);
        if (num_configs == 0) {
            eglChooseConfig(display, fallback_attribs, &config, 1, &num_configs);
        }

        const EGLint ctx_attribs[] = { EGL_CONTEXT_CLIENT_VERSION, 3, EGL_NONE };
        surface = eglCreateWindowSurface(display, config, window, nullptr);
        context = eglCreateContext(display, config, EGL_NO_CONTEXT, ctx_attribs);
        if (eglMakeCurrent(display, surface, surface, context) == EGL_FALSE) {
            LOGE("eglMakeCurrent failed");
            return false;
        }
        eglSwapInterval(display, 1);
        eglQuerySurface(display, surface, EGL_WIDTH, &width);
        eglQuerySurface(display, surface, EGL_HEIGHT, &height);

        GLuint vs = compile_shader(GL_VERTEX_SHADER, kVertShader);
        GLuint fs = compile_shader(GL_FRAGMENT_SHADER, kFragShader);
        program = glCreateProgram();
        glAttachShader(program, vs);
        glAttachShader(program, fs);
        glLinkProgram(program);
        glDeleteShader(vs);
        glDeleteShader(fs);

        glGenBuffers(1, &vbo);
        glEnable(GL_BLEND);
        batch_alpha.reserve(32768);
        batch_add.reserve(16384);
        return true;
    }

    void term_gl() {
        if (vbo) { glDeleteBuffers(1, &vbo); vbo = 0; }
        if (program) { glDeleteProgram(program); program = 0; }
        if (display != EGL_NO_DISPLAY) {
            eglMakeCurrent(display, EGL_NO_SURFACE, EGL_NO_SURFACE, EGL_NO_CONTEXT);
            if (context != EGL_NO_CONTEXT) eglDestroyContext(display, context);
            if (surface != EGL_NO_SURFACE) eglDestroySurface(display, surface);
            eglTerminate(display);
        }
        display = EGL_NO_DISPLAY;
        surface = EGL_NO_SURFACE;
        context = EGL_NO_CONTEXT;
    }

    void open_file_picker_jni() {
        if (!app || !app->activity || !app->activity->vm) return;
        JavaVM* vm = app->activity->vm;
        JNIEnv* env = nullptr;
        bool attached = false;
        const jint get_res = vm->GetEnv(reinterpret_cast<void**>(&env), JNI_VERSION_1_6);
        if (get_res == JNI_EDETACHED) {
            if (vm->AttachCurrentThread(&env, nullptr) != JNI_OK || !env) return;
            attached = true;
        } else if (get_res != JNI_OK || !env) {
            return;
        }

        jobject act = app->activity->clazz;
        jclass cls = env->GetObjectClass(act);
        if (cls) {
            jmethodID mid = env->GetMethodID(cls, "openBeatmapPicker", "()V");
            if (mid) {
                env->CallVoidMethod(act, mid);
            }
            env->DeleteLocalRef(cls);
        }

        if (attached) {
            vm->DetachCurrentThread();
        }
    }

    void check_pending_import() {
        PendingBeatmapImport incoming;
        {
            std::lock_guard<std::mutex> lock(g_import_mutex);
            if (!g_pending_import.ready) return;
            incoming.charts = std::move(g_pending_import.charts);
            incoming.audio = std::move(g_pending_import.audio);
            incoming.ready = true;
            g_pending_import.ready = false;
        }

        if (incoming.charts.empty()) return;

        int slot = -1;
        if (incoming.audio && !incoming.audio->stereo_samples.empty()) {
            slot = audio.load_imported_pcm(*incoming.audio);
        }

        // Insert imported charts at front of playlist
        std::vector<PlaylistEntry> new_list;
        new_list.reserve(incoming.charts.size() + playlist.size());
        for (auto& ch : incoming.charts) {
            new_list.push_back(PlaylistEntry{std::move(ch), true, slot});
        }
        // Keep the 3 built-in tracks at the end
        for (auto& old_e : playlist) {
            if (!old_e.is_imported) {
                new_list.push_back(std::move(old_e));
            }
        }
        playlist = std::move(new_list);
        load_track(0);
        LOGI("Loaded %zu imported charts (pcm_slot=%d)", incoming.charts.size(), slot);
    }

    void load_track(size_t track_idx) {
        init_builtin_playlist();
        current_track = track_idx % playlist.size();
        pointer_lanes.clear();
        for (auto& p : particles) p.active = false;

        const auto& entry = playlist[current_track];
        const float track_bpm = entry.chart.bpm;
        const uint8_t seed = entry.chart.synth_seed;

        engine = std::make_unique<maniav4::ManiaEngine>(entry.chart, true, auto_play);
        engine->set_hit_callback([this](uint8_t lane, maniav4::Judgment j, bool is_release) {
            if (j != maniav4::Judgment::MISS) {
                audio.trigger_hitsound(lane, is_release);
                spawn_burst(lane, j, is_release);
            }
        });

        fallback_start_ns = monotonic_now_ns();
        last_frame_ns = fallback_start_ns;
        audio.reset_track(track_bpm, seed, entry.pcm_slot);
    }

    float song_time_ms() const noexcept {
        const int64_t now_ns = monotonic_now_ns();
        if (audio.has_active_stream()) {
            return audio.audio_song_ms(now_ns);
        }
        return static_cast<float>(now_ns - fallback_start_ns) * 1e-6f;
    }

    float song_time_at_event_ns(int64_t event_time_ns) const noexcept {
        const int64_t now_ns = monotonic_now_ns();
        const float now_song = audio.has_active_stream()
            ? audio.audio_song_ms(now_ns)
            : static_cast<float>(now_ns - fallback_start_ns) * 1e-6f;
        const float age_ms = static_cast<float>(now_ns - event_time_ns) * 1e-6f;
        if (age_ms >= 0.0f && age_ms <= 45.0f) {
            return now_song - age_ms;
        }
        return now_song;
    }

    void spawn_burst(uint8_t lane, maniav4::Judgment j, bool is_release) noexcept {
        const float fw = static_cast<float>(width);
        const float fh = static_cast<float>(height);
        const float lane_w = fw * 0.25f;
        const float cx = (static_cast<float>(lane) + 0.5f) * lane_w;
        const float cy = fh * 0.82f;
        const bool inner = (lane == 1 || lane == 2);
        const ColorRGBA lane_col = is_release
            ? ColorRGBA{0.992f, 0.878f, 0.278f, 1.0f}
            : (j == maniav4::Judgment::MAX
                ? ColorRGBA{0.992f, 0.878f, 0.278f, 1.0f}
                : (inner ? ColorRGBA{0.984f, 0.443f, 0.522f, 1.0f}
                         : ColorRGBA{0.220f, 0.741f, 0.973f, 1.0f}));

        for (int i = 0; i < 12; ++i) {
            auto& p = particles[particle_cursor];
            particle_cursor = (particle_cursor + 1) % kMaxParticles;
            const float angle = (kTwoPi * static_cast<float>(i) / 12.0f) + (prand01() - 0.5f) * 0.45f;
            const float speed = (fw * 0.22f) + prand01() * (fw * 0.48f);
            p.active = true;
            p.x = cx + (prand01() - 0.5f) * lane_w * 0.45f;
            p.y = cy;
            p.vx = std::cos(angle) * speed * 0.85f;
            p.vy = std::sin(angle) * speed - fh * 0.12f;
            p.max_life = 0.24f + prand01() * 0.18f;
            p.life = p.max_life;
            p.size = fw * (0.011f + prand01() * 0.012f);
            p.col = (i % 3 == 0) ? ColorRGBA{1.0f, 1.0f, 1.0f, 1.0f} : lane_col;
        }
    }

    inline float to_ndc_x(float x) const noexcept { return (x / static_cast<float>(width)) * 2.0f - 1.0f; }
    inline float to_ndc_y(float y) const noexcept { return 1.0f - (y / static_cast<float>(height)) * 2.0f; }

    void push_quad(std::vector<Vertex2D>& dst, float x, float y, float w, float h,
                   ColorRGBA top_c, ColorRGBA bot_c) {
        const float x0 = to_ndc_x(x);
        const float x1 = to_ndc_x(x + w);
        const float y0 = to_ndc_y(y);
        const float y1 = to_ndc_y(y + h);

        dst.push_back({x0, y0, top_c.r, top_c.g, top_c.b, top_c.a});
        dst.push_back({x1, y0, top_c.r, top_c.g, top_c.b, top_c.a});
        dst.push_back({x1, y1, bot_c.r, bot_c.g, bot_c.b, bot_c.a});
        dst.push_back({x0, y0, top_c.r, top_c.g, top_c.b, top_c.a});
        dst.push_back({x1, y1, bot_c.r, bot_c.g, bot_c.b, bot_c.a});
        dst.push_back({x0, y1, bot_c.r, bot_c.g, bot_c.b, bot_c.a});
    }

    void push_rect(std::vector<Vertex2D>& dst, float x, float y, float w, float h, ColorRGBA c) {
        push_quad(dst, x, y, w, h, c, c);
    }

    void push_circle(std::vector<Vertex2D>& dst, float cx, float cy, float radius,
                     ColorRGBA center_c, ColorRGBA edge_c, int segs = 24) {
        const float ncx = to_ndc_x(cx);
        const float ncy = to_ndc_y(cy);
        float prev_x = to_ndc_x(cx + radius);
        float prev_y = ncy;
        for (int i = 1; i <= segs; ++i) {
            const float a = (kTwoPi * static_cast<float>(i)) / static_cast<float>(segs);
            const float nx = to_ndc_x(cx + std::cos(a) * radius);
            const float ny = to_ndc_y(cy + std::sin(a) * radius);
            dst.push_back({ncx, ncy, center_c.r, center_c.g, center_c.b, center_c.a});
            dst.push_back({prev_x, prev_y, edge_c.r, edge_c.g, edge_c.b, edge_c.a});
            dst.push_back({nx, ny, edge_c.r, edge_c.g, edge_c.b, edge_c.a});
            prev_x = nx;
            prev_y = ny;
        }
    }

    void push_ring(std::vector<Vertex2D>& dst, float cx, float cy, float inner_r, float outer_r,
                   ColorRGBA c, int segs = 24) {
        float prev_ix = to_ndc_x(cx + inner_r);
        float prev_iy = to_ndc_y(cy);
        float prev_ox = to_ndc_x(cx + outer_r);
        float prev_oy = prev_iy;
        for (int i = 1; i <= segs; ++i) {
            const float a = (kTwoPi * static_cast<float>(i)) / static_cast<float>(segs);
            const float ca = std::cos(a);
            const float sa = std::sin(a);
            const float nix = to_ndc_x(cx + ca * inner_r);
            const float niy = to_ndc_y(cy + sa * inner_r);
            const float nox = to_ndc_x(cx + ca * outer_r);
            const float noy = to_ndc_y(cy + sa * outer_r);
            dst.push_back({prev_ix, prev_iy, c.r, c.g, c.b, c.a});
            dst.push_back({prev_ox, prev_oy, c.r, c.g, c.b, c.a});
            dst.push_back({nox, noy, c.r, c.g, c.b, c.a});
            dst.push_back({prev_ix, prev_iy, c.r, c.g, c.b, c.a});
            dst.push_back({nox, noy, c.r, c.g, c.b, c.a});
            dst.push_back({nix, niy, c.r, c.g, c.b, c.a});
            prev_ix = nix;
            prev_iy = niy;
            prev_ox = nox;
            prev_oy = noy;
        }
    }

    void push_diamond(std::vector<Vertex2D>& dst, float cx, float cy, float rx, float ry, ColorRGBA c) {
        const float nx = to_ndc_x(cx);
        const float ny = to_ndc_y(cy);
        const float lx = to_ndc_x(cx - rx);
        const float rxp = to_ndc_x(cx + rx);
        const float ty = to_ndc_y(cy - ry);
        const float by = to_ndc_y(cy + ry);

        dst.push_back({nx, ty, c.r, c.g, c.b, c.a});
        dst.push_back({rxp, ny, c.r, c.g, c.b, c.a});
        dst.push_back({nx, by, c.r, c.g, c.b, c.a});
        dst.push_back({nx, ty, c.r, c.g, c.b, c.a});
        dst.push_back({nx, by, c.r, c.g, c.b, c.a});
        dst.push_back({lx, ny, c.r, c.g, c.b, c.a});
    }

    void push_text(std::vector<Vertex2D>& dst, const char* text, float cx, float cy,
                   float px_size, ColorRGBA col, bool centered) {
        const size_t len = std::strlen(text);
        if (len == 0) return;
        const float char_w = px_size * 6.0f;
        const float total_w = static_cast<float>(len) * char_w - px_size;
        const float start_x = centered ? (cx - total_w * 0.5f) : cx;
        const float start_y = cy - px_size * 3.5f;

        for (size_t i = 0; i < len; ++i) {
            const uint8_t* rows = glyph_rows(text[i]);
            const float gx = start_x + static_cast<float>(i) * char_w;
            for (int row = 0; row < 7; ++row) {
                const uint8_t bits = rows[row];
                if (bits == 0) continue;
                for (int bit = 0; bit < 5; ++bit) {
                    if (bits & (1u << (4 - bit))) {
                        push_rect(dst,
                                  gx + static_cast<float>(bit) * px_size,
                                  start_y + static_cast<float>(row) * px_size,
                                  px_size * 0.92f,
                                  px_size * 0.92f,
                                  col);
                    }
                }
            }
        }
    }

    void flush_batch(const std::vector<Vertex2D>& verts, bool additive) {
        if (verts.empty()) return;
        if (additive) {
            glBlendFunc(GL_SRC_ALPHA, GL_ONE);
        } else {
            glBlendFunc(GL_SRC_ALPHA, GL_ONE_MINUS_SRC_ALPHA);
        }
        glUseProgram(program);
        glBindBuffer(GL_ARRAY_BUFFER, vbo);
        glBufferData(GL_ARRAY_BUFFER,
                     static_cast<GLsizeiptr>(verts.size() * sizeof(Vertex2D)),
                     verts.data(),
                     GL_STREAM_DRAW);
        glEnableVertexAttribArray(0);
        glVertexAttribPointer(0, 2, GL_FLOAT, GL_FALSE, sizeof(Vertex2D), reinterpret_cast<void*>(0));
        glEnableVertexAttribArray(1);
        glVertexAttribPointer(1, 4, GL_FLOAT, GL_FALSE, sizeof(Vertex2D), reinterpret_cast<void*>(2 * sizeof(float)));
        glDrawArrays(GL_TRIANGLES, 0, static_cast<GLsizei>(verts.size()));
    }

    void render_frame() {
        if (display == EGL_NO_DISPLAY) return;

        // Check if Java file picker finished importing a .osu / .osz beatmap
        check_pending_import();
        if (!engine) return;

        const int64_t now_ns = monotonic_now_ns();
        const float dt = std::clamp(static_cast<float>(now_ns - last_frame_ns) * 1e-9f, 0.001f, 0.05f);
        last_frame_ns = now_ns;

        const float song_ms = song_time_ms();
        engine->update(song_ms, dt);

        const float gravity = static_cast<float>(height) * 0.65f;
        for (auto& p : particles) {
            if (!p.active) continue;
            p.life -= dt;
            if (p.life <= 0.0f) {
                p.active = false;
                continue;
            }
            p.x += p.vx * dt;
            p.y += p.vy * dt;
            p.vy += gravity * dt;
        }

        if (engine->stats().finished) {
            load_track(current_track);
            return;
        }

        glViewport(0, 0, width, height);
        glClearColor(0.024f, 0.035f, 0.075f, 1.0f);
        glClear(GL_COLOR_BUFFER_BIT);

        batch_alpha.clear();
        batch_add.clear();

        const float fw = static_cast<float>(width);
        const float fh = static_cast<float>(height);
        const float lane_w = fw * 0.25f;
        const float hit_y = fh * 0.82f;
        const float px_per_ms = (static_cast<float>(scroll_speed) / 22.0f) * (fh / 580.0f);
        const float note_h = std::clamp(fh * 0.029f, 26.0f, 52.0f);
        const float pad_x = lane_w * 0.075f;
        const float note_w = lane_w - pad_x * 2.0f;
        const float circle_r = std::min(note_w * 0.44f, fh * 0.033f);

        const float beat_ms = 60000.0f / std::max(40.0f, engine->chart().bpm);
        const float beat_phase = (song_ms > 0.0f) ? std::fmod(song_ms, beat_ms) / beat_ms : 0.0f;
        const float beat_pulse = std::pow(1.0f - beat_phase, 3.0f);

        // 1. Vertical Deep Subculture Stage Gradient
        push_quad(batch_alpha, 0.0f, 0.0f, fw, fh,
                  {0.024f, 0.035f, 0.078f, 1.0f},
                  {0.067f, 0.102f, 0.220f, 1.0f});

        if (beat_pulse > 0.02f) {
            push_quad(batch_add, 0.0f, hit_y - fh * 0.22f, fw, fh * 0.22f,
                      {0.220f, 0.741f, 0.973f, 0.0f},
                      {0.220f, 0.741f, 0.973f, 0.14f * beat_pulse});
        }

        // 2. Lane Columns, Gradient Key Beams, Dividers & Receptors
        for (int lane = 0; lane < 4; ++lane) {
            const float lx = static_cast<float>(lane) * lane_w;
            const float cx = lx + lane_w * 0.5f;
            const bool inner = (lane == 1 || lane == 2);
            const ColorRGBA accent = inner
                ? ColorRGBA{0.984f, 0.443f, 0.522f, 1.0f}
                : ColorRGBA{0.220f, 0.741f, 0.973f, 1.0f};

            push_rect(batch_alpha, lx, 0.0f, lane_w, fh,
                      {1.0f, 1.0f, 1.0f, inner ? 0.024f : 0.008f});

            if (lane > 0) {
                push_rect(batch_alpha, lx - 1.0f, 0.0f, 2.0f, fh,
                          {0.58f, 0.64f, 0.72f, 0.18f});
            }

            const auto& st = engine->lanes()[lane];
            if (st.pressed || st.flash_alpha > 0.02f) {
                const float inten = st.pressed
                    ? std::max(0.40f, st.flash_alpha * 0.58f)
                    : st.flash_alpha * 0.45f;
                const float beam_h = fh * 0.46f;
                push_quad(batch_add, lx + 2.0f, hit_y - beam_h, lane_w - 4.0f, beam_h,
                          {accent.r, accent.g, accent.b, 0.0f},
                          {accent.r, accent.g, accent.b, inten});
            }

            // Bottom touch pad
            push_rect(batch_alpha, lx + 3.0f, hit_y + 8.0f, lane_w - 6.0f, fh - hit_y - 12.0f,
                      st.pressed ? ColorRGBA{accent.r, accent.g, accent.b, 0.36f}
                                 : ColorRGBA{0.051f, 0.071f, 0.141f, 0.92f});
            push_rect(batch_alpha, lx + 6.0f, hit_y + 10.0f, lane_w - 12.0f, 6.0f,
                      st.pressed ? ColorRGBA{1.0f, 1.0f, 1.0f, 0.96f}
                                 : ColorRGBA{accent.r, accent.g, accent.b, 0.62f});

            // Circle-note receptor ring right on the judgment line
            if (circle_notes) {
                push_circle(batch_alpha, cx, hit_y, circle_r,
                            st.pressed ? ColorRGBA{accent.r, accent.g, accent.b, 0.38f}
                                       : ColorRGBA{0.027f, 0.039f, 0.086f, 0.72f},
                            st.pressed ? ColorRGBA{accent.r, accent.g, accent.b, 0.30f}
                                       : ColorRGBA{0.027f, 0.039f, 0.086f, 0.72f},
                            24);
                push_ring(batch_alpha, cx, hit_y, circle_r - 5.5f, circle_r,
                          st.pressed ? ColorRGBA{1.0f, 1.0f, 1.0f, 0.96f}
                                     : ColorRGBA{accent.r, accent.g, accent.b, 0.85f},
                          24);
            }

            // Expanding hit shockwave at judgment line
            if (st.flash_alpha > 0.05f) {
                if (circle_notes) {
                    const float rr = circle_r + (1.0f - st.flash_alpha) * lane_w * 0.28f;
                    push_ring(batch_add, cx, hit_y, rr - 5.0f, rr,
                              {accent.r, accent.g, accent.b, st.flash_alpha * 0.75f}, 24);
                } else {
                    const float r = (1.0f - st.flash_alpha) * lane_w * 0.48f + lane_w * 0.16f;
                    push_diamond(batch_add, cx, hit_y, r * 1.1f, r * 0.36f,
                                 {accent.r, accent.g, accent.b, st.flash_alpha * 0.55f});
                }
            }

            char key_lbl[2] = {static_cast<char>('1' + lane), '\0'};
            push_text(batch_alpha, key_lbl, cx, hit_y + (fh - hit_y) * 0.56f,
                      fw * 0.0085f,
                      st.pressed ? ColorRGBA{1.0f, 1.0f, 1.0f, 1.0f}
                                 : ColorRGBA{0.58f, 0.64f, 0.72f, 0.72f},
                      true);
        }

        // 3. Measure Beat Lines
        const float measure_ms = beat_ms * 4.0f;
        const float visible_ms = fh / px_per_ms + 300.0f;
        const float first_m = std::max(0.0f, std::floor((song_ms - 300.0f) / measure_ms)) * measure_ms;
        for (float t = first_m; t < song_ms + visible_ms; t += measure_ms) {
            const float y = hit_y - (t - song_ms) * px_per_ms;
            if (y >= fh * 0.095f && y <= hit_y) {
                push_rect(batch_alpha, 0.0f, y - 1.0f, fw, 2.0f, {0.58f, 0.64f, 0.72f, 0.16f});
            }
        }

        // 4. Luminous Judgment Line
        push_rect(batch_add, 0.0f, hit_y - 12.0f, fw, 24.0f,
                  {0.992f, 0.878f, 0.278f, 0.18f + 0.14f * beat_pulse});
        push_rect(batch_alpha, 0.0f, hit_y - 3.0f, fw, 6.0f,
                  {0.992f, 0.878f, 0.278f, circle_notes ? 0.65f : 0.96f});

        // 5. Render Notes (Circle or Bar Skin) & Hold Bodies
        const auto& notes = engine->chart().notes;
        const float future_cutoff = song_ms + visible_ms + 220.0f;

        for (size_t i = engine->first_active_index(); i < notes.size(); ++i) {
            const auto& n = notes[i];
            if (static_cast<float>(n.time_ms) > future_cutoff) break;
            if (n.state == maniav4::NoteState::Completed) continue;
            if (n.state == maniav4::NoteState::Missed &&
                song_ms - static_cast<float>(n.end_ms) > 260.0f) continue;

            const float head_t = (n.state == maniav4::NoteState::Holding)
                ? std::max(song_ms, static_cast<float>(n.time_ms))
                : static_cast<float>(n.time_ms);
            const float head_y = hit_y - (head_t - song_ms) * px_per_ms;
            const float tail_y = hit_y - (static_cast<float>(n.end_ms) - song_ms) * px_per_ms;
            if (std::max(head_y, tail_y) < -70.0f || std::min(head_y, tail_y) > fh + 70.0f) continue;

            const bool inner = (n.lane == 1 || n.lane == 2);
            const ColorRGBA col = inner
                ? ColorRGBA{0.984f, 0.443f, 0.522f, 1.0f}
                : ColorRGBA{0.220f, 0.741f, 0.973f, 1.0f};
            const float alpha = (n.state == maniav4::NoteState::Missed) ? 0.28f : 1.0f;
            const float x = static_cast<float>(n.lane) * lane_w + pad_x;
            const float cx = static_cast<float>(n.lane) * lane_w + lane_w * 0.5f;

            if (n.is_hold) {
                const float top = std::min(head_y, tail_y);
                const float bh = std::abs(head_y - tail_y);
                if (circle_notes) {
                    const float bw = circle_r * 1.18f;
                    push_rect(batch_alpha, cx - bw * 0.5f, top, bw, bh,
                              {col.r, col.g, col.b, 0.34f * alpha});
                    push_rect(batch_add, cx - bw * 0.16f, top, bw * 0.32f, bh,
                              {col.r, col.g, col.b, (0.55f + 0.25f * beat_pulse) * alpha});
                    // Circular tail cap
                    push_circle(batch_alpha, cx, tail_y, circle_r * 0.62f,
                                {col.r, col.g, col.b, 0.95f * alpha},
                                {col.r, col.g, col.b, 0.90f * alpha}, 18);
                    push_ring(batch_alpha, cx, tail_y, circle_r * 0.50f, circle_r * 0.64f,
                              {1.0f, 1.0f, 1.0f, 0.80f * alpha}, 18);
                } else {
                    push_rect(batch_alpha, x + note_w * 0.13f, top, note_w * 0.74f, bh,
                              {col.r, col.g, col.b, 0.34f * alpha});
                    push_rect(batch_add, x + note_w * 0.43f, top, note_w * 0.14f, bh,
                              {col.r, col.g, col.b, (0.55f + 0.25f * beat_pulse) * alpha});
                    push_rect(batch_alpha, x + note_w * 0.08f, tail_y - 6.0f, note_w * 0.84f, 12.0f,
                              {col.r, col.g, col.b, 0.92f * alpha});
                }
            }

            if (circle_notes) {
                // Outer additive neon bloom circle
                push_circle(batch_add, cx, head_y, circle_r * 1.24f,
                            {col.r, col.g, col.b, 0.34f * alpha},
                            {col.r, col.g, col.b, 0.0f}, 20);
                // Vivid main circle body
                push_circle(batch_alpha, cx, head_y, circle_r,
                            {col.r, col.g, col.b, alpha},
                            {col.r, col.g, col.b, alpha}, 24);
                // Dark subculture inner core for high-speed stream readability
                push_circle(batch_alpha, cx, head_y, circle_r * 0.56f,
                            {0.027f, 0.039f, 0.086f, 0.56f * alpha},
                            {0.027f, 0.039f, 0.086f, 0.50f * alpha}, 18);
                // Bright center core dot
                push_circle(batch_alpha, cx, head_y, circle_r * 0.23f,
                            {1.0f, 1.0f, 1.0f, 0.96f * alpha},
                            {1.0f, 1.0f, 1.0f, 0.85f * alpha}, 12);
                // Crisp outer white rim ring
                push_ring(batch_alpha, cx, head_y, circle_r - 5.0f, circle_r,
                          {1.0f, 1.0f, 1.0f, 0.90f * alpha}, 24);
            } else {
                push_rect(batch_add, x - 5.0f, head_y - note_h * 0.5f - 5.0f, note_w + 10.0f, note_h + 10.0f,
                          {col.r, col.g, col.b, 0.28f * alpha});
                push_rect(batch_alpha, x, head_y - note_h * 0.5f, note_w, note_h,
                          {col.r, col.g, col.b, alpha});
                push_rect(batch_alpha, x + 8.0f, head_y - note_h * 0.5f + 5.0f, note_w - 16.0f, note_h * 0.22f,
                          {1.0f, 1.0f, 1.0f, 0.68f * alpha});
            }
        }

        // 6. Diamond Hit-Burst Particles (Additive)
        for (const auto& p : particles) {
            if (!p.active) continue;
            const float ratio = p.life / p.max_life;
            const float r = p.size * (0.45f + ratio * 0.65f);
            push_diamond(batch_add, p.x, p.y, r, r, {p.col.r, p.col.g, p.col.b, ratio});
        }

        // 7. Live Hit Error Bar
        const auto& st = engine->stats();
        const float bar_w = fw * 0.58f;
        const float bar_x = (fw - bar_w) * 0.5f;
        const float bar_y = hit_y - (circle_notes ? (circle_r + fh * 0.022f) : (fh * 0.032f));
        const float max_span_ms = 150.0f;

        push_rect(batch_alpha, bar_x, bar_y - 4.0f, bar_w, 8.0f, {0.06f, 0.09f, 0.16f, 0.78f});
        const float z300_w = (engine->windows().w300_ms / max_span_ms) * (bar_w * 0.5f);
        push_rect(batch_alpha, fw * 0.5f - z300_w, bar_y - 3.0f, z300_w * 2.0f, 6.0f,
                  {0.220f, 0.741f, 0.973f, 0.36f});
        push_rect(batch_alpha, fw * 0.5f - 2.0f, bar_y - 10.0f, 4.0f, 20.0f,
                  {0.992f, 0.878f, 0.278f, 0.95f});

        for (size_t i = 0; i < st.hit_error_count; ++i) {
            const auto& e = st.hit_errors[i];
            const float clamped = std::clamp(e.delta_ms, -max_span_ms, max_span_ms);
            const float tx = fw * 0.5f + (clamped / max_span_ms) * (bar_w * 0.5f);
            ColorRGBA ec = judgment_color(e.judgment);
            ec.a = 0.80f;
            push_rect(batch_alpha, tx - 2.0f, bar_y - 8.0f, 4.0f, 16.0f, ec);
        }

        // 8. Center Combo & Judgment Display
        const float judge_age = song_ms - static_cast<float>(st.last_judgment_ms);
        const float center_y = fh * 0.41f;

        if (st.combo > 0) {
            const float pop = (judge_age >= 0.0f && judge_age < 110.0f)
                ? (1.0f + (1.0f - judge_age / 110.0f) * 0.18f)
                : 1.0f;
            char combo_buf[16];
            std::snprintf(combo_buf, sizeof(combo_buf), "%u", st.combo);
            const float c_px = fw * 0.017f * pop;
            push_text(batch_add, combo_buf, fw * 0.5f, center_y - fh * 0.045f, c_px * 1.04f,
                      {0.220f, 0.741f, 0.973f, 0.40f}, true);
            push_text(batch_alpha, combo_buf, fw * 0.5f, center_y - fh * 0.045f, c_px,
                      {1.0f, 1.0f, 1.0f, 0.96f}, true);
        }

        if (st.has_judgment && judge_age >= 0.0f && judge_age < 460.0f) {
            const float alpha = std::max(0.0f, 1.0f - judge_age / 460.0f);
            const float scale = (judge_age < 85.0f)
                ? (0.85f + (judge_age / 85.0f) * 0.24f)
                : 1.02f;
            ColorRGBA jc = judgment_color(st.last_judgment);
            jc.a = alpha;
            const char* lbl = judgment_label(st.last_judgment);
            const float j_px = fw * 0.0115f * scale;
            push_text(batch_add, lbl, fw * 0.5f, center_y + fh * 0.020f, j_px * 1.06f,
                      {jc.r, jc.g, jc.b, alpha * 0.45f}, true);
            push_text(batch_alpha, lbl, fw * 0.5f, center_y + fh * 0.020f, j_px, jc, true);

            if (st.last_judgment != maniav4::Judgment::MAX && st.last_judgment != maniav4::Judgment::MISS) {
                char el_buf[24];
                const int dms = static_cast<int>(std::lround(st.last_delta_ms));
                if (dms < 0) {
                    std::snprintf(el_buf, sizeof(el_buf), "EARLY %d", dms);
                } else {
                    std::snprintf(el_buf, sizeof(el_buf), "LATE +%d", dms);
                }
                const ColorRGBA elc = (dms < 0)
                    ? ColorRGBA{0.220f, 0.741f, 0.973f, alpha}
                    : ColorRGBA{0.984f, 0.443f, 0.522f, alpha};
                push_text(batch_alpha, el_buf, fw * 0.5f, center_y + fh * 0.056f, fw * 0.0052f, elc, true);
            }
        }

        // 9. Top Interactive Arcade HUD Strip (9.5% height)
        const float hud_h = fh * 0.098f;
        push_quad(batch_alpha, 0.0f, 0.0f, fw, hud_h,
                  {0.027f, 0.039f, 0.086f, 0.96f},
                  {0.027f, 0.039f, 0.086f, 0.74f});
        push_rect(batch_alpha, 0.0f, 0.0f, fw, 4.0f, {0.220f, 0.741f, 0.973f, 0.95f});

        // 5 Interactive Pills across top-left: [TRK] [LOAD] [CIR/BAR] [SPD] [AUTO]
        const float btn_y = hud_h * 0.14f;
        const float btn_h = hud_h * 0.42f;
        const float btn_w = fw * 0.112f;
        const float gap = fw * 0.011f;
        const float bx0 = fw * 0.020f;

        const bool cur_imported = (!playlist.empty() && playlist[current_track].is_imported);
        char trk_lbl[8];
        std::snprintf(trk_lbl, sizeof(trk_lbl), "%c%u",
                      cur_imported ? 'I' : 'T',
                      static_cast<unsigned>(current_track + 1));
        char spd_lbl[8];
        std::snprintf(spd_lbl, sizeof(spd_lbl), "S%d", scroll_speed);

        auto draw_pill = [&](float x, float w, const char* txt, ColorRGBA bg, ColorRGBA fg) {
            push_rect(batch_alpha, x, btn_y, w, btn_h, bg);
            push_text(batch_alpha, txt, x + w * 0.5f, btn_y + btn_h * 0.5f, fw * 0.0044f, fg, true);
        };

        draw_pill(bx0 + (btn_w + gap) * 0.0f, btn_w, trk_lbl,
                  {0.10f, 0.15f, 0.28f, 0.92f}, {0.992f, 0.878f, 0.278f, 1.0f});
        draw_pill(bx0 + (btn_w + gap) * 1.0f, btn_w * 1.15f, "LOAD",
                  {0.12f, 0.28f, 0.22f, 0.94f}, {0.30f, 0.95f, 0.68f, 1.0f});
        draw_pill(bx0 + (btn_w + gap) * 2.15f, btn_w, circle_notes ? "CIR" : "BAR",
                  circle_notes ? ColorRGBA{0.22f, 0.14f, 0.32f, 0.94f} : ColorRGBA{0.10f, 0.15f, 0.28f, 0.92f},
                  circle_notes ? ColorRGBA{0.984f, 0.443f, 0.522f, 1.0f} : ColorRGBA{0.220f, 0.741f, 0.973f, 1.0f});
        draw_pill(bx0 + (btn_w + gap) * 3.15f, btn_w, spd_lbl,
                  {0.10f, 0.15f, 0.28f, 0.92f}, {0.220f, 0.741f, 0.973f, 1.0f});
        draw_pill(bx0 + (btn_w + gap) * 4.15f, btn_w * 1.08f, "AUTO",
                  auto_play ? ColorRGBA{0.992f, 0.750f, 0.180f, 0.92f} : ColorRGBA{0.10f, 0.15f, 0.28f, 0.92f},
                  auto_play ? ColorRGBA{0.05f, 0.07f, 0.12f, 1.0f} : ColorRGBA{0.75f, 0.80f, 0.88f, 1.0f});

        // Score & Accuracy (top-right)
        char score_buf[16];
        std::snprintf(score_buf, sizeof(score_buf), "%07u", st.score);
        char acc_buf[16];
        std::snprintf(acc_buf, sizeof(acc_buf), "%.2f%%", st.accuracy);

        push_text(batch_alpha, score_buf, fw * 0.835f, hud_h * 0.30f, fw * 0.0062f, {1.0f, 1.0f, 1.0f, 1.0f}, true);
        push_text(batch_alpha, acc_buf, fw * 0.855f, hud_h * 0.62f, fw * 0.0048f, {0.220f, 0.741f, 0.973f, 1.0f}, true);

        // HP Bar
        const float hp_pct = std::clamp(st.hp / 100.0f, 0.0f, 1.0f);
        const ColorRGBA hp_col = (st.hp > 50.0f)
            ? ColorRGBA{0.220f, 0.741f, 0.973f, 0.96f}
            : (st.hp > 25.0f ? ColorRGBA{0.984f, 0.749f, 0.141f, 0.96f}
                             : ColorRGBA{0.957f, 0.247f, 0.369f, 0.96f});
        push_rect(batch_alpha, bx0, hud_h * 0.70f, fw * 0.62f, 10.0f, {0.12f, 0.16f, 0.26f, 0.90f});
        push_rect(batch_alpha, bx0, hud_h * 0.70f, fw * 0.62f * hp_pct, 10.0f, hp_col);

        // Song Progress Hairline
        const float prog = std::clamp(song_ms / static_cast<float>(std::max(1, engine->chart().duration_ms)), 0.0f, 1.0f);
        push_rect(batch_alpha, 0.0f, hud_h - 4.0f, fw, 4.0f, {0.10f, 0.14f, 0.24f, 0.85f});
        push_rect(batch_alpha, 0.0f, hud_h - 4.0f, fw * prog, 4.0f, {0.984f, 0.443f, 0.522f, 0.95f});

        flush_batch(batch_alpha, false);
        flush_batch(batch_add, true);

        eglSwapBuffers(display, surface);
    }
};

int32_t handle_input(android_app* app, AInputEvent* event) {
    auto* st = static_cast<NativeAppState*>(app->userData);
    if (!st || !st->engine || AInputEvent_getType(event) != AINPUT_EVENT_TYPE_MOTION) {
        return 0;
    }

    const int32_t action = AMotionEvent_getAction(event);
    const int32_t masked = action & AMOTION_EVENT_ACTION_MASK;
    const int32_t ptr_index = (action & AMOTION_EVENT_ACTION_POINTER_INDEX_MASK)
        >> AMOTION_EVENT_ACTION_POINTER_INDEX_SHIFT;
    const int32_t ptr_id = AMotionEvent_getPointerId(event, ptr_index);

    const int64_t event_ns = AMotionEvent_getEventTime(event);
    const float song_ms = st->song_time_at_event_ns(event_ns);

    if (masked == AMOTION_EVENT_ACTION_DOWN || masked == AMOTION_EVENT_ACTION_POINTER_DOWN) {
        const float x = AMotionEvent_getX(event, ptr_index);
        const float y = AMotionEvent_getY(event, ptr_index);
        const float fw = static_cast<float>(st->width);
        const float fh = static_cast<float>(st->height);

        // Top HUD Controls (top 9.8% of screen)
        if (y < fh * 0.098f) {
            const float bx0 = fw * 0.020f;
            const float btn_w = fw * 0.112f;
            const float gap = fw * 0.011f;

            const float x0 = bx0;
            const float x1 = bx0 + (btn_w + gap) * 1.0f;
            const float x2 = bx0 + (btn_w + gap) * 2.15f;
            const float x3 = bx0 + (btn_w + gap) * 3.15f;
            const float x4 = bx0 + (btn_w + gap) * 4.15f;

            if (x >= x0 && x <= x0 + btn_w) {
                st->load_track(st->current_track + 1);
                return 1;
            }
            if (x >= x1 && x <= x1 + btn_w * 1.15f) {
                st->open_file_picker_jni();
                return 1;
            }
            if (x >= x2 && x <= x2 + btn_w) {
                st->circle_notes = !st->circle_notes;
                return 1;
            }
            if (x >= x3 && x <= x3 + btn_w) {
                st->scroll_speed = (st->scroll_speed >= 33) ? 18 : (st->scroll_speed + 3);
                return 1;
            }
            if (x >= x4 && x <= x4 + btn_w * 1.08f) {
                st->auto_play = !st->auto_play;
                st->engine->set_auto_play(st->auto_play);
                return 1;
            }
            // Tapping right score area restarts current track
            if (x > fw * 0.68f) {
                st->load_track(st->current_track);
                return 1;
            }
            return 1;
        }

        const uint8_t lane = static_cast<uint8_t>(std::clamp(static_cast<int>((x / fw) * 4.0f), 0, 3));
        st->pointer_lanes[ptr_id] = lane;
        st->engine->press_lane(lane, song_ms);
        return 1;
    }

    if (masked == AMOTION_EVENT_ACTION_UP ||
        masked == AMOTION_EVENT_ACTION_POINTER_UP ||
        masked == AMOTION_EVENT_ACTION_CANCEL) {
        auto it = st->pointer_lanes.find(ptr_id);
        if (it != st->pointer_lanes.end()) {
            const uint8_t lane = it->second;
            st->pointer_lanes.erase(it);
            bool still_held = false;
            for (const auto& kv : st->pointer_lanes) {
                if (kv.second == lane) {
                    still_held = true;
                    break;
                }
            }
            if (!still_held) {
                st->engine->release_lane(lane, song_ms);
            }
        }
        return 1;
    }
    return 0;
}

void handle_cmd(android_app* app, int32_t cmd) {
    auto* st = static_cast<NativeAppState*>(app->userData);
    switch (cmd) {
        case APP_CMD_INIT_WINDOW:
            if (app->window) {
                st->init_gl(app->window);
                st->audio.start();
                st->init_builtin_playlist();
                if (!st->engine) {
                    st->load_track(st->current_track);
                }
                st->running = true;
            }
            break;
        case APP_CMD_TERM_WINDOW:
            st->running = false;
            st->audio.stop();
            st->term_gl();
            break;
        default:
            break;
    }
}

} // namespace

// JNI callback invoked by ManiaActivity.java after importing .osu / .osz + decoded PCM audio
extern "C" JNIEXPORT jint JNICALL
Java_com_maniav4_emulator_ManiaActivity_nativeOnBeatmapImported(
    JNIEnv* env,
    jclass /*clazz*/,
    jobjectArray osuTexts,
    jshortArray pcmInterleaved,
    jint sampleRate,
    jint channels) {
    if (!osuTexts) return 0;

    std::vector<maniav4::Chart> parsed_charts;
    const jsize count = env->GetArrayLength(osuTexts);
    for (jsize i = 0; i < count; ++i) {
        auto jstr = static_cast<jstring>(env->GetObjectArrayElement(osuTexts, i));
        if (!jstr) continue;
        const char* chars = env->GetStringUTFChars(jstr, nullptr);
        if (chars) {
            auto parsed = maniav4::parse_osu_beatmap(chars);
            if (parsed.has_value()) {
                parsed_charts.push_back(std::move(*parsed));
            }
            env->ReleaseStringUTFChars(jstr, chars);
        }
        env->DeleteLocalRef(jstr);
    }

    if (parsed_charts.empty()) return 0;

    std::shared_ptr<ImportedPcmData> pcm_ptr;
    if (pcmInterleaved && sampleRate > 0 && channels > 0) {
        const jsize total_shorts = env->GetArrayLength(pcmInterleaved);
        if (total_shorts > 0) {
            jshort* raw = env->GetShortArrayElements(pcmInterleaved, nullptr);
            if (raw) {
                pcm_ptr = std::make_shared<ImportedPcmData>();
                pcm_ptr->sample_rate = static_cast<int>(sampleRate);
                const size_t frames = static_cast<size_t>(total_shorts) / static_cast<size_t>(channels);
                pcm_ptr->stereo_samples.resize(frames * 2);
                constexpr float kInvShort = 1.0f / 32768.0f;
                if (channels == 1) {
                    for (size_t f = 0; f < frames; ++f) {
                        const float v = static_cast<float>(raw[f]) * kInvShort;
                        pcm_ptr->stereo_samples[f * 2] = v;
                        pcm_ptr->stereo_samples[f * 2 + 1] = v;
                    }
                } else {
                    for (size_t f = 0; f < frames; ++f) {
                        pcm_ptr->stereo_samples[f * 2] = static_cast<float>(raw[f * channels]) * kInvShort;
                        pcm_ptr->stereo_samples[f * 2 + 1] = static_cast<float>(raw[f * channels + 1]) * kInvShort;
                    }
                }
                env->ReleaseShortArrayElements(pcmInterleaved, raw, JNI_ABORT);
            }
        }
    }

    const int loaded = static_cast<int>(parsed_charts.size());
    {
        std::lock_guard<std::mutex> lock(g_import_mutex);
        g_pending_import.charts = std::move(parsed_charts);
        g_pending_import.audio = std::move(pcm_ptr);
        g_pending_import.ready = true;
    }
    return loaded;
}

extern "C" void android_main(android_app* app) {
    NativeAppState state;
    state.app = app;
    app->userData = &state;
    app->onAppCmd = handle_cmd;
    app->onInputEvent = handle_input;

    while (true) {
        int events = 0;
        android_poll_source* source = nullptr;
        const int timeout = state.running ? 0 : -1;
        while (ALooper_pollOnce(timeout, nullptr, &events, reinterpret_cast<void**>(&source)) >= 0) {
            if (source) source->process(app, source);
            if (app->destroyRequested != 0) {
                state.audio.stop();
                state.term_gl();
                return;
            }
        }
        if (state.running) {
            state.render_frame();
        }
    }
}
