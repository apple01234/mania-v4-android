#include <aaudio/AAudio.h>
#include <android/log.h>
#include <GLES2/gl2.h>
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
#include <vector>

#include "mania_engine.hpp"
#include "osu_parser.hpp"

#define LOG_TAG "MANIA_V4"
#define LOGI(...) __android_log_print(ANDROID_LOG_INFO, LOG_TAG, __VA_ARGS__)
#define LOGE(...) __android_log_print(ANDROID_LOG_ERROR, LOG_TAG, __VA_ARGS__)

namespace {

constexpr float kTwoPi = 6.28318530717958647692f;

constexpr int kActionDown = 0;
constexpr int kActionUp = 1;
constexpr int kActionMove = 2;
constexpr int kActionCancel = 3;
constexpr int kActionPointerDown = 5;
constexpr int kActionPointerUp = 6;

inline int64_t monotonic_now_ns() noexcept {
    struct timespec ts {};
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return static_cast<int64_t>(ts.tv_sec) * 1000000000LL + static_cast<int64_t>(ts.tv_nsec);
}

// Precomputed 128-entry MIDI frequency lookup table (eliminates std::pow on real-time audio thread)
struct MidiLut {
    std::array<float, 128> freq{};
    MidiLut() {
        for (int i = 0; i < 128; ++i) {
            freq[static_cast<size_t>(i)] = 440.0f * std::pow(2.0f, static_cast<float>(i - 69) / 12.0f);
        }
    }
    inline float get(int midi) const noexcept {
        return freq[static_cast<size_t>(std::clamp(midi, 0, 127))];
    }
};
const MidiLut g_midi_lut;

// Precomputed 24-segment unit circle LUT (eliminates thousands of sin/cos calls per frame)
struct TrigLut24 {
    static constexpr int kSegs = 24;
    std::array<float, kSegs + 1> c{};
    std::array<float, kSegs + 1> s{};
    TrigLut24() {
        for (int i = 0; i <= kSegs; ++i) {
            const float a = (kTwoPi * static_cast<float>(i)) / static_cast<float>(kSegs);
            c[static_cast<size_t>(i)] = std::cos(a);
            s[static_cast<size_t>(i)] = std::sin(a);
        }
    }
};
const TrigLut24 g_trig24;

struct ImportedPcmData {
    std::vector<float> stereo_samples;
    int sample_rate = 48000;
};

struct PendingBeatmapImport {
    bool ready = false;
    std::vector<maniav4::Chart> charts;
    std::vector<std::string> audio_keys;
    std::string initial_audio_key;
    std::shared_ptr<ImportedPcmData> audio;
};

std::mutex g_import_mutex;
PendingBeatmapImport g_pending_import;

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
    static constexpr size_t kQueueCap = 64;
    static constexpr size_t kMaxVoices = 12;
    static constexpr size_t kPcmSlotCount = 8;

    AAudioStream* stream = nullptr;
    float sample_rate = 48000.0f;
    int32_t burst_frames = 192;

    std::vector<float> hit_outer_pcm;
    std::vector<float> hit_inner_pcm;
    std::vector<float> hit_release_pcm;
    std::vector<float> metro_pcm;

    std::array<HitTriggerMsg, kQueueCap> queue{};
    std::atomic<uint32_t> q_write{0};
    std::atomic<uint32_t> q_read{0};
    std::array<ActiveHitVoice, kMaxVoices> voices{};

    std::array<ImportedPcmData, kPcmSlotCount> pcm_slots{};
    std::atomic<int> active_pcm_slot{-1};
    std::atomic<int> last_cb_pcm_slot{-1};
    int next_pcm_slot = 0;

    std::atomic<uint64_t> song_frames{0};
    std::atomic<int64_t> last_cb_mono_ns{0};
    std::atomic<float> bpm{136.0f};
    std::atomic<uint8_t> synth_seed{1};
    std::atomic<bool> playing{false};
    std::atomic<bool> calibrating{false};
    std::atomic<uint64_t> cal_frames{0};
    std::atomic<float> bgm_gain{0.80f};
    std::atomic<float> sfx_gain{0.0f}; // Default OFF (0%)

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
                const float env = std::exp(-t * 62.0f);
                const float click_env = std::exp(-t * 300.0f);
                const float inst_f = freq_hz * (0.38f + 0.62f * std::exp(-t * 50.0f));
                phase += (kTwoPi * inst_f) / sr;
                const float tonal = std::sin(phase) * 0.65f + std::sin(phase * 2.0f) * 0.20f;
                nseed = nseed * 1664525u + 1013904223u;
                const float n = (static_cast<float>(static_cast<int32_t>(nseed)) / 2147483648.0f);
                const float val = (tonal * env + n * noise_amt * click_env) * 0.70f;
                buf[i] = std::clamp(val, -1.0f, 1.0f);
            }
            return buf;
        };

        hit_outer_pcm = make_hit(980.0f, 0.048f, 0.36f);
        hit_inner_pcm = make_hit(1180.0f, 0.048f, 0.40f);
        hit_release_pcm = make_hit(780.0f, 0.036f, 0.10f);
        metro_pcm = make_hit(1480.0f, 0.042f, 0.22f);
    }

    static aaudio_data_callback_result_t audio_callback(
        AAudioStream* /*s*/, void* user_data, void* audio_data, int32_t num_frames) {
        auto* self = static_cast<ProAudioEngine*>(user_data);
        auto* out = static_cast<float*>(audio_data);

        const float sr = self->sample_rate;
        const float inv_sr = 1.0f / sr;
        const float bgm_g = self->bgm_gain.load(std::memory_order_relaxed);
        const float sfx_g = self->sfx_gain.load(std::memory_order_relaxed);
        const bool is_cal = self->calibrating.load(std::memory_order_acquire);

        // Calibration metronome mode (exact 120 BPM = 500ms interval on AAudio clock)
        if (is_cal) {
            uint64_t cf = self->cal_frames.load(std::memory_order_relaxed);
            const uint64_t beat_frames = std::max<uint64_t>(1, static_cast<uint64_t>(std::llround(sr * 0.5)));
            const auto& mpcm = self->metro_pcm;
            const size_t mlen = mpcm.size();
            const float gain = std::max(0.55f, bgm_g);
            for (int32_t i = 0; i < num_frames; ++i) {
                const uint64_t pos_in_beat = cf % beat_frames;
                float sample = 0.0f;
                if (pos_in_beat < mlen) {
                    sample = mpcm[static_cast<size_t>(pos_in_beat)] * gain;
                }
                out[i * 2] = sample;
                out[i * 2 + 1] = sample;
                ++cf;
            }
            self->cal_frames.store(cf, std::memory_order_release);
            self->last_cb_mono_ns.store(monotonic_now_ns(), std::memory_order_release);
            return AAUDIO_CALLBACK_RESULT_CONTINUE;
        }

        // Drain hitsound trigger queue (skip voice allocation completely when sfx_g <= 0)
        uint32_t r = self->q_read.load(std::memory_order_acquire);
        const uint32_t w = self->q_write.load(std::memory_order_acquire);
        if (sfx_g > 0.0001f) {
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
        } else {
            r = w;
        }
        self->q_read.store(r, std::memory_order_release);

        const bool is_playing = self->playing.load(std::memory_order_relaxed);
        const int pcm_slot = self->active_pcm_slot.load(std::memory_order_acquire);
        self->last_cb_pcm_slot.store(pcm_slot, std::memory_order_release);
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

        const bool mix_sfx = (sfx_g > 0.0001f);

        for (int32_t i = 0; i < num_frames; ++i) {
            float mix_l = 0.0f;
            float mix_r = 0.0f;

            if (is_playing) {
                if (ext_pcm != nullptr) {
                    const double src_pos = static_cast<double>(f_cur) * ext_ratio;
                    const size_t idx0 = static_cast<size_t>(src_pos);
                    if (idx0 + 1 < ext_frames) {
                        const float frac = static_cast<float>(src_pos - static_cast<double>(idx0));
                        const float l0 = ext_pcm->stereo_samples[idx0 * 2];
                        const float r0 = ext_pcm->stereo_samples[idx0 * 2 + 1];
                        const float l1 = ext_pcm->stereo_samples[(idx0 + 1) * 2];
                        const float r1 = ext_pcm->stereo_samples[(idx0 + 1) * 2 + 1];
                        mix_l += (l0 + (l1 - l0) * frac) * 0.80f;
                        mix_r += (r0 + (r1 - r0) * frac) * 0.80f;
                    }
                } else {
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
                        const float bass_freq = g_midi_lut.get(scale[root_idx & 7] - 24);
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
                        const float lead_f = g_midi_lut.get(scale[note_idx] + ((bar & 4) ? 12 : 0));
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

                        const float f0 = g_midi_lut.get(scale[root_idx & 7] - 12);
                        const float f1 = g_midi_lut.get(scale[(root_idx + 2) & 7] - 12);
                        const float f2 = g_midi_lut.get(scale[(root_idx + 4) & 7] - 12);
                        self->pad_phase_0 += kTwoPi * f0 * inv_sr;
                        self->pad_phase_1 += kTwoPi * f1 * inv_sr;
                        self->pad_phase_2 += kTwoPi * f2 * inv_sr;
                        if (self->pad_phase_0 > kTwoPi) self->pad_phase_0 -= kTwoPi;
                        if (self->pad_phase_1 > kTwoPi) self->pad_phase_1 -= kTwoPi;
                        if (self->pad_phase_2 > kTwoPi) self->pad_phase_2 -= kTwoPi;
                        const float pad = (std::sin(self->pad_phase_0) + std::sin(self->pad_phase_1) + std::sin(self->pad_phase_2)) * 0.030f;
                        mix_l += pad;
                        mix_r += pad;
                    }
                }
                ++f_cur;
            }

            mix_l *= bgm_g;
            mix_r *= bgm_g;

            if (mix_sfx) {
                for (auto& v : self->voices) {
                    if (!v.active || !v.pcm) continue;
                    if (v.pos < v.pcm->size()) {
                        const float s = (*v.pcm)[v.pos++] * sfx_g;
                        mix_l += s * v.pan_l;
                        mix_r += s * v.pan_r;
                    } else {
                        v.active = false;
                    }
                }
            }

            out[i * 2] = std::tanh(mix_l * 1.12f);
            out[i * 2 + 1] = std::tanh(mix_r * 1.12f);
        }

        if (is_playing) {
            self->song_frames.store(f_cur, std::memory_order_release);
        }
        self->last_cb_mono_ns.store(monotonic_now_ns(), std::memory_order_release);
        return AAUDIO_CALLBACK_RESULT_CONTINUE;
    }

    bool try_open_stream(aaudio_performance_mode_t perf, aaudio_sharing_mode_t share) {
        AAudioStreamBuilder* builder = nullptr;
        if (AAudio_createStreamBuilder(&builder) != AAUDIO_OK || !builder) return false;
        AAudioStreamBuilder_setDirection(builder, AAUDIO_DIRECTION_OUTPUT);
        AAudioStreamBuilder_setFormat(builder, AAUDIO_FORMAT_PCM_FLOAT);
        AAudioStreamBuilder_setChannelCount(builder, 2);
        AAudioStreamBuilder_setPerformanceMode(builder, perf);
        AAudioStreamBuilder_setSharingMode(builder, share);
        AAudioStreamBuilder_setDataCallback(builder, audio_callback, this);

        const aaudio_result_t res = AAudioStreamBuilder_openStream(builder, &stream);
        AAudioStreamBuilder_delete(builder);
        if (res != AAUDIO_OK || !stream) {
            stream = nullptr;
            return false;
        }
        sample_rate = static_cast<float>(AAudioStream_getSampleRate(stream));
        burst_frames = std::max<int32_t>(64, AAudioStream_getFramesPerBurst(stream));
        AAudioStream_setBufferSizeInFrames(stream, burst_frames * 2);
        build_hitsound_buffers(sample_rate);
        last_cb_mono_ns.store(monotonic_now_ns(), std::memory_order_release);
        if (AAudioStream_requestStart(stream) != AAUDIO_OK) {
            AAudioStream_close(stream);
            stream = nullptr;
            return false;
        }
        return true;
    }

    void start() {
        if (stream) {
            aaudio_stream_state_t st = AAudioStream_getState(stream);
            if (st == AAUDIO_STREAM_STATE_DISCONNECTED || st == AAUDIO_STREAM_STATE_CLOSED) {
                AAudioStream_close(stream);
                stream = nullptr;
            } else {
                return;
            }
        }
        if (try_open_stream(AAUDIO_PERFORMANCE_MODE_LOW_LATENCY, AAUDIO_SHARING_MODE_EXCLUSIVE)) return;
        if (try_open_stream(AAUDIO_PERFORMANCE_MODE_LOW_LATENCY, AAUDIO_SHARING_MODE_SHARED)) return;
        try_open_stream(AAUDIO_PERFORMANCE_MODE_NONE, AAUDIO_SHARING_MODE_SHARED);
    }

    void check_stream_health() {
        if (!stream) return;
        aaudio_stream_state_t st = AAudioStream_getState(stream);
        if (st == AAUDIO_STREAM_STATE_DISCONNECTED) {
            LOGI("AAudio stream disconnected (BT/headset change), reopening...");
            const bool was_playing = playing.load(std::memory_order_acquire);
            AAudioStream_close(stream);
            stream = nullptr;
            start();
            playing.store(was_playing, std::memory_order_release);
        }
    }

    int load_imported_pcm(const ImportedPcmData& data) {
        const int cur_active = active_pcm_slot.load(std::memory_order_acquire);
        const int cb_slot = last_cb_pcm_slot.load(std::memory_order_acquire);
        int slot = next_pcm_slot;
        for (size_t tries = 0; tries < kPcmSlotCount; ++tries) {
            if (slot != cur_active && slot != cb_slot) break;
            slot = (slot + 1) % static_cast<int>(kPcmSlotCount);
        }
        next_pcm_slot = (slot + 1) % static_cast<int>(kPcmSlotCount);
        pcm_slots[static_cast<size_t>(slot)] = data;
        return slot;
    }

    void reset_track(float track_bpm, uint8_t seed, int pcm_slot, bool start_playing) noexcept {
        active_pcm_slot.store(pcm_slot, std::memory_order_release);
        bpm.store(track_bpm, std::memory_order_relaxed);
        synth_seed.store(seed, std::memory_order_relaxed);
        song_frames.store(0, std::memory_order_release);
        last_cb_mono_ns.store(monotonic_now_ns(), std::memory_order_release);
        playing.store(start_playing, std::memory_order_release);
    }

    void trigger_hitsound(uint8_t lane, bool release) noexcept {
        if (sfx_gain.load(std::memory_order_relaxed) <= 0.0001f) return;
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
        const bool is_playing = playing.load(std::memory_order_relaxed);
        const float interp_ms = is_playing
            ? std::clamp(static_cast<float>(now_ns - cb_ns) * 1e-6f, 0.0f, 35.0f)
            : 0.0f;
        return base_ms + interp_ms;
    }

    float calibration_ms(int64_t now_ns) const noexcept {
        const uint64_t frames = cal_frames.load(std::memory_order_acquire);
        const int64_t cb_ns = last_cb_mono_ns.load(std::memory_order_acquire);
        const float base_ms = (static_cast<float>(frames) / std::max(8000.0f, sample_rate)) * 1000.0f;
        const float interp_ms = std::clamp(static_cast<float>(now_ns - cb_ns) * 1e-6f, 0.0f, 35.0f);
        return base_ms + interp_ms;
    }

    float estimated_latency_ms() const noexcept {
        return (static_cast<float>(burst_frames * 2) / std::max(8000.0f, sample_rate)) * 1000.0f;
    }

    bool has_active_stream() const noexcept { return stream != nullptr; }

    void stop() {
        playing.store(false, std::memory_order_release);
        calibrating.store(false, std::memory_order_release);
        if (stream) {
            AAudioStream_requestStop(stream);
            AAudioStream_close(stream);
            stream = nullptr;
        }
    }
};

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
    float max_life = 0.25f;
    float size = 6.0f;
    ColorRGBA col{0.9f, 0.9f, 0.9f, 1.0f};
};

// Fixed-size zero-allocation multi-touch pointer table (supports 16 simultaneous fingers)
struct PointerSlot {
    bool active = false;
    int32_t pointer_id = -1;
    uint8_t lane = 0;
};

struct PlaylistEntry {
    maniav4::Chart chart;
    bool is_imported = false;
    std::string audio_key;
    int pcm_slot = -1;
};

constexpr const char* kVertShader = R"(
attribute vec2 aPos;
attribute vec4 aCol;
varying vec4 vCol;
void main() {
    gl_Position = vec4(aPos, 0.0, 1.0);
    vCol = aCol;
}
)";

constexpr const char* kFragShader = R"(
precision mediump float;
varying vec4 vCol;
void main() {
    gl_FragColor = vCol;
}
)";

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
        case maniav4::Judgment::MAX:  return {0.960f, 0.980f, 1.000f, 1.0f}; // Crisp Platinum White
        case maniav4::Judgment::W300: return {0.980f, 0.800f, 0.240f, 1.0f}; // Classic Gold
        case maniav4::Judgment::W200: return {0.260f, 0.840f, 0.620f, 1.0f}; // Mint Green
        case maniav4::Judgment::W100: return {0.360f, 0.680f, 0.980f, 1.0f}; // Cool Blue
        case maniav4::Judgment::W50:  return {0.720f, 0.560f, 0.960f, 1.0f}; // Soft Violet
        case maniav4::Judgment::MISS: return {0.920f, 0.260f, 0.340f, 1.0f}; // Crimson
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

struct ThemeColors {
    ColorRGBA outer;
    ColorRGBA inner;
    ColorRGBA rim;
};

// Authentic rhythm-game 4K palettes (zero AI neon pink/sky defaults)
ThemeColors theme_colors(int theme_id) noexcept {
    switch (theme_id) {
        case 1: // Studio Blue (White / Cobalt Blue)
            return {{0.945f, 0.955f, 0.970f, 1.0f}, {0.231f, 0.510f, 0.965f, 1.0f}, {0.78f, 0.88f, 1.0f, 1.0f}};
        case 2: // Dark Amber (Ivory / Warm Amber)
            return {{0.900f, 0.910f, 0.925f, 1.0f}, {0.961f, 0.620f, 0.043f, 1.0f}, {1.0f, 0.92f, 0.72f, 1.0f}};
        case 3: // Pastel Mint (White / Emerald Mint)
            return {{0.945f, 0.960f, 0.975f, 1.0f}, {0.204f, 0.827f, 0.600f, 1.0f}, {0.82f, 0.98f, 0.92f, 1.0f}};
        default: // 0: Mono Chrome (osu!mania Tournament Standard: Crisp White / Cyan)
            return {{0.955f, 0.960f, 0.970f, 1.0f}, {0.133f, 0.827f, 0.933f, 1.0f}, {0.85f, 0.96f, 1.0f, 1.0f}};
    }
}

struct NativeAppState {
    static constexpr size_t kMaxParticles = 96;
    static constexpr size_t kMaxPointers = 16;

    std::mutex state_mutex;

    GLuint program = 0;
    GLuint vbo = 0;
    GLint pos_loc = 0;
    GLint col_loc = 1;
    int width = 1080;
    int height = 1920;
    float top_inset = 0.0f;

    std::vector<PlaylistEntry> playlist;
    size_t current_track = 0;
    std::unique_ptr<maniav4::ManiaEngine> engine;
    ProAudioEngine audio;
    std::array<PointerSlot, kMaxPointers> pointers{};
    std::array<uint8_t, 4> key_hold_count{}; // External keyboard per-lane refcount
    std::vector<Vertex2D> batch_alpha;
    std::vector<Vertex2D> batch_add;
    std::array<HitParticle, kMaxParticles> particles{};
    size_t particle_cursor = 0;
    uint32_t particle_rng = 0x9E3779B9u;

    int64_t fallback_start_ns = 0;
    int64_t last_frame_ns = 0;
    float fps_accum = 0.0f;
    int fps_frames = 0;
    int current_fps = 60;
    int health_check_frames = 0;

    // User-configurable play settings
    int scroll_speed = 24;
    int audio_offset_ms = 0;
    int hit_position_pct = 84;
    int judge_pos_pct = 15; // Default near VERY TOP of playfield
    int skin_style = 0;     // 0 = Pro Circle (Clean), 1 = Flat Circle (Minimal), 2 = Bar
    int note_scale_pct = 96; // 80..115%
    bool upscroll = false;
    int lane_theme = 0;     // 0..3
    bool auto_play = false;
    bool mirror_mode = false;
    bool no_fail = true;
    bool effects_enabled = true;
    bool slide_input = false;
    bool show_fps = true;

    bool user_paused = false;
    bool finish_notified = false;
    float paused_song_ms = 0.0f;

    // Audio sync calibration state
    bool cal_active = false;
    std::vector<float> cal_samples;

    void init_builtin_playlist_locked() {
        if (!playlist.empty()) return;
        for (uint8_t i = 0; i < 3; ++i) {
            playlist.push_back(PlaylistEntry{
                maniav4::ManiaEngine::create_builtin_chart(i),
                false,
                {},
                -1
            });
        }
    }

    inline float prand01() noexcept {
        particle_rng = particle_rng * 1664525u + 1013904223u;
        return static_cast<float>(particle_rng >> 8) * (1.0f / 16777216.0f);
    }

    void clear_all_inputs_locked() noexcept {
        for (auto& p : pointers) p.active = false;
        key_hold_count.fill(0);
    }

    bool is_lane_held_locked(uint8_t lane) const noexcept {
        if (lane < 4 && key_hold_count[lane] > 0) return true;
        for (const auto& p : pointers) {
            if (p.active && p.lane == lane) return true;
        }
        return false;
    }

    static GLuint compile_shader(GLenum type, const char* src) {
        GLuint s = glCreateShader(type);
        glShaderSource(s, 1, &src, nullptr);
        glCompileShader(s);
        GLint compiled = 0;
        glGetShaderiv(s, GL_COMPILE_STATUS, &compiled);
        if (!compiled) {
            char log_buf[512];
            glGetShaderInfoLog(s, sizeof(log_buf), nullptr, log_buf);
            LOGE("Shader compile error: %s", log_buf);
        }
        return s;
    }

    bool init_gl() {
        vbo = 0;
        program = 0;

        GLuint vs = compile_shader(GL_VERTEX_SHADER, kVertShader);
        GLuint fs = compile_shader(GL_FRAGMENT_SHADER, kFragShader);
        program = glCreateProgram();
        glAttachShader(program, vs);
        glAttachShader(program, fs);
        glBindAttribLocation(program, 0, "aPos");
        glBindAttribLocation(program, 1, "aCol");
        glLinkProgram(program);
        glDeleteShader(vs);
        glDeleteShader(fs);

        GLint linked = 0;
        glGetProgramiv(program, GL_LINK_STATUS, &linked);
        if (!linked) {
            char log_buf[512];
            glGetProgramInfoLog(program, sizeof(log_buf), nullptr, log_buf);
            LOGE("Program link error: %s", log_buf);
            return false;
        }

        pos_loc = glGetAttribLocation(program, "aPos");
        col_loc = glGetAttribLocation(program, "aCol");

        glGenBuffers(1, &vbo);
        glDisable(GL_DEPTH_TEST);
        glDisable(GL_CULL_FACE);
        glEnable(GL_BLEND);

        batch_alpha.reserve(32768);
        batch_add.reserve(12288);

        {
            std::lock_guard<std::mutex> lock(state_mutex);
            audio.start();
            init_builtin_playlist_locked();
            if (!engine) {
                load_track_locked(current_track);
            } else {
                audio.playing.store(!user_paused && !cal_active, std::memory_order_release);
            }
        }
        return true;
    }

    void on_resize(int w, int h) {
        std::lock_guard<std::mutex> lock(state_mutex);
        if (w > 0 && h > 0) {
            width = w;
            height = h;
        }
    }

    void set_user_paused(bool paused) {
        std::lock_guard<std::mutex> lock(state_mutex);
        if (user_paused == paused) return;
        if (paused) {
            paused_song_ms = raw_song_time_ms();
            user_paused = true;
            clear_all_inputs_locked();
            audio.playing.store(false, std::memory_order_release);
        } else {
            user_paused = false;
            const int64_t now_ns = monotonic_now_ns();
            // Sync AAudio song_frames with exact paused timestamp to prevent resume drift
            const uint64_t resume_frames = static_cast<uint64_t>(
                std::max(0.0f, paused_song_ms) * 0.001f * std::max(8000.0f, audio.sample_rate));
            audio.song_frames.store(resume_frames, std::memory_order_release);
            fallback_start_ns = now_ns - static_cast<int64_t>(paused_song_ms * 1e6f);
            last_frame_ns = now_ns;
            audio.last_cb_mono_ns.store(now_ns, std::memory_order_release);
            if (!cal_active && engine && !engine->stats().finished) {
                audio.playing.store(true, std::memory_order_release);
            }
        }
    }

    void apply_settings(int speed, int offset_ms, int hit_pct, int judge_pct, int skin, int scale_pct,
                        bool up, int theme_id, bool auto_on, bool mirror_on, bool no_fail_on,
                        bool fx_on, bool slide_on, bool fps_on, float bgm_vol, float sfx_vol) {
        std::lock_guard<std::mutex> lock(state_mutex);
        const bool mirror_changed = (mirror_mode != mirror_on);
        scroll_speed = std::clamp(speed, 12, 40);
        audio_offset_ms = std::clamp(offset_ms, -300, 300);
        hit_position_pct = std::clamp(hit_pct, 70, 90);
        judge_pos_pct = std::clamp(judge_pct, 12, 45);
        skin_style = std::clamp(skin, 0, 2);
        note_scale_pct = std::clamp(scale_pct, 80, 115);
        upscroll = up;
        lane_theme = std::clamp(theme_id, 0, 3);
        auto_play = auto_on;
        mirror_mode = mirror_on;
        no_fail = no_fail_on;
        effects_enabled = fx_on;
        slide_input = slide_on;
        show_fps = fps_on;
        audio.bgm_gain.store(std::clamp(bgm_vol, 0.0f, 1.0f), std::memory_order_relaxed);
        audio.sfx_gain.store(std::clamp(sfx_vol, 0.0f, 1.0f), std::memory_order_relaxed);
        if (engine) {
            engine->set_auto_play(auto_play);
            engine->set_no_fail(no_fail);
            if (mirror_changed) {
                load_track_locked(current_track);
            }
        }
    }

    void on_pause() {
        std::lock_guard<std::mutex> lock(state_mutex);
        paused_song_ms = raw_song_time_ms();
        clear_all_inputs_locked();
        audio.stop();
    }

    void on_resume() {
        std::lock_guard<std::mutex> lock(state_mutex);
        audio.start();
        const int64_t now_ns = monotonic_now_ns();
        const uint64_t resume_frames = static_cast<uint64_t>(
            std::max(0.0f, paused_song_ms) * 0.001f * std::max(8000.0f, audio.sample_rate));
        audio.song_frames.store(resume_frames, std::memory_order_release);
        fallback_start_ns = now_ns - static_cast<int64_t>(paused_song_ms * 1e6f);
        last_frame_ns = now_ns;
        if (engine && !user_paused && !cal_active && !engine->stats().finished) {
            audio.playing.store(true, std::memory_order_release);
        }
    }

    void start_calibration() {
        std::lock_guard<std::mutex> lock(state_mutex);
        cal_samples.clear();
        cal_active = true;
        audio.playing.store(false, std::memory_order_release);
        audio.cal_frames.store(0, std::memory_order_release);
        audio.last_cb_mono_ns.store(monotonic_now_ns(), std::memory_order_release);
        audio.calibrating.store(true, std::memory_order_release);
    }

    void stop_calibration() {
        std::lock_guard<std::mutex> lock(state_mutex);
        cal_active = false;
        audio.calibrating.store(false, std::memory_order_release);
    }

    float tap_calibration(float age_ms) {
        std::lock_guard<std::mutex> lock(state_mutex);
        if (!cal_active) return 0.0f;
        const float cal_ms = audio.calibration_ms(monotonic_now_ns()) - std::clamp(age_ms, 0.0f, 45.0f);
        // Nearest 500ms beat grid
        const float nearest = std::round(cal_ms / 500.0f) * 500.0f;
        const float delta = cal_ms - nearest; // positive = tapped late, negative = tapped early
        if (std::fabs(delta) <= 220.0f) {
            cal_samples.push_back(delta);
        }
        return delta;
    }

    // Returns [sampleCount, trimmedMeanMs, jitterStdDevMs]
    std::array<float, 3> compute_calibration_summary() {
        std::lock_guard<std::mutex> lock(state_mutex);
        const size_t n = cal_samples.size();
        if (n == 0) return {0.0f, 0.0f, 0.0f};
        std::vector<float> sorted = cal_samples;
        std::sort(sorted.begin(), sorted.end());
        const size_t trim = (n >= 6) ? (n / 5) : 0;
        const size_t lo = trim;
        const size_t hi = n - trim;
        double sum = 0.0;
        for (size_t i = lo; i < hi; ++i) sum += sorted[i];
        const double mean = sum / static_cast<double>(std::max<size_t>(1, hi - lo));
        double var = 0.0;
        for (size_t i = lo; i < hi; ++i) {
            const double d = sorted[i] - mean;
            var += d * d;
        }
        const float stddev = static_cast<float>(std::sqrt(var / static_cast<double>(std::max<size_t>(1, hi - lo))));
        return {static_cast<float>(n), static_cast<float>(mean), stddev};
    }

    void check_pending_import_locked() {
        PendingBeatmapImport incoming;
        {
            std::lock_guard<std::mutex> lock(g_import_mutex);
            if (!g_pending_import.ready) return;
            incoming.charts = std::move(g_pending_import.charts);
            incoming.audio_keys = std::move(g_pending_import.audio_keys);
            incoming.initial_audio_key = std::move(g_pending_import.initial_audio_key);
            incoming.audio = std::move(g_pending_import.audio);
            incoming.ready = true;
            g_pending_import.ready = false;
        }

        if (incoming.charts.empty()) return;

        int initial_slot = -1;
        if (incoming.audio && !incoming.audio->stereo_samples.empty() && !incoming.initial_audio_key.empty()) {
            initial_slot = audio.load_imported_pcm(*incoming.audio);
        }

        std::vector<PlaylistEntry> new_list;
        new_list.reserve(incoming.charts.size() + playlist.size());
        for (size_t i = 0; i < incoming.charts.size(); ++i) {
            std::string key = (i < incoming.audio_keys.size()) ? std::move(incoming.audio_keys[i]) : std::string{};
            const int assigned_slot =
                (initial_slot >= 0 && !key.empty() && key == incoming.initial_audio_key)
                    ? initial_slot
                    : -1;
            new_list.push_back(PlaylistEntry{std::move(incoming.charts[i]), true, std::move(key), assigned_slot});
        }
        for (auto& old_e : playlist) {
            if (!old_e.is_imported) {
                old_e.pcm_slot = -1;
                new_list.push_back(std::move(old_e));
            }
        }
        playlist = std::move(new_list);
        load_track_locked(0);
    }

    void load_track_locked(size_t track_idx) {
        init_builtin_playlist_locked();
        current_track = track_idx % playlist.size();
        clear_all_inputs_locked();
        finish_notified = false;
        for (auto& p : particles) p.active = false;

        const auto& entry = playlist[current_track];
        const float track_bpm = entry.chart.bpm;
        const uint8_t seed = entry.chart.synth_seed;

        engine = std::make_unique<maniav4::ManiaEngine>(entry.chart, no_fail, auto_play, mirror_mode);
        engine->set_hit_callback([this](uint8_t lane, maniav4::Judgment j, bool is_release) {
            if (j != maniav4::Judgment::MISS) {
                audio.trigger_hitsound(lane, is_release);
                if (effects_enabled) {
                    spawn_burst_locked(lane, j, is_release);
                }
            }
        });

        paused_song_ms = 0.0f;
        fallback_start_ns = monotonic_now_ns();
        last_frame_ns = fallback_start_ns;
        audio.reset_track(track_bpm, seed, entry.pcm_slot, !user_paused && !cal_active);
    }

    float raw_song_time_ms() const noexcept {
        if (user_paused) return paused_song_ms;
        const int64_t now_ns = monotonic_now_ns();
        if (audio.has_active_stream()) {
            return audio.audio_song_ms(now_ns);
        }
        return static_cast<float>(now_ns - fallback_start_ns) * 1e-6f;
    }

    float song_time_ms() const noexcept {
        return raw_song_time_ms() + static_cast<float>(audio_offset_ms);
    }

    float song_time_with_age_ms(float age_ms) const noexcept {
        const float now_song = song_time_ms();
        const float clamped_age = std::clamp(age_ms, 0.0f, 45.0f);
        return now_song - clamped_age;
    }

    float calc_hit_y(float fh, float hud_bottom) const noexcept {
        const float ratio = static_cast<float>(hit_position_pct) / 100.0f;
        if (upscroll) {
            return std::max(hud_bottom + fh * 0.11f, fh * (1.0f - ratio) + hud_bottom * 0.55f);
        }
        return fh * ratio;
    }

    void spawn_burst_locked(uint8_t lane, maniav4::Judgment j, bool is_release) noexcept {
        const float fw = static_cast<float>(std::max(1, width));
        const float fh = static_cast<float>(std::max(1, height));
        const float hud_bottom = std::min(top_inset, fh * 0.12f) + fh * 0.095f;
        const float lane_w = fw * 0.25f;
        const float cx = (static_cast<float>(lane) + 0.5f) * lane_w;
        const float cy = calc_hit_y(fh, hud_bottom);
        const bool inner = (lane == 1 || lane == 2);
        const ThemeColors tc = theme_colors(lane_theme);
        const ColorRGBA lane_col = is_release
            ? ColorRGBA{0.96f, 0.96f, 0.98f, 0.9f}
            : (j == maniav4::Judgment::MAX ? tc.rim : (inner ? tc.inner : tc.outer));

        // Clean minimal micro-sparks (6 subtle sparks, never blocking upcoming notes)
        for (int i = 0; i < 6; ++i) {
            auto& p = particles[particle_cursor];
            particle_cursor = (particle_cursor + 1) % kMaxParticles;
            const float angle = (kTwoPi * static_cast<float>(i) / 6.0f) + (prand01() - 0.5f) * 0.4f;
            const float speed = (fw * 0.14f) + prand01() * (fw * 0.22f);
            p.active = true;
            p.x = cx + (prand01() - 0.5f) * lane_w * 0.24f;
            p.y = cy;
            p.vx = std::cos(angle) * speed * 0.85f;
            p.vy = std::sin(angle) * speed + (upscroll ? fh * 0.06f : -fh * 0.06f);
            p.max_life = 0.16f + prand01() * 0.10f;
            p.life = p.max_life;
            p.size = fw * (0.0055f + prand01() * 0.0045f);
            p.col = (i % 2 == 0) ? ColorRGBA{1.0f, 1.0f, 1.0f, 0.85f} : lane_col;
        }
    }

    inline float to_ndc_x(float x, float fw) const noexcept { return (x / fw) * 2.0f - 1.0f; }
    inline float to_ndc_y(float y, float fh) const noexcept { return 1.0f - (y / fh) * 2.0f; }

    void push_quad(std::vector<Vertex2D>& dst, float fw, float fh, float x, float y, float w, float h,
                   ColorRGBA top_c, ColorRGBA bot_c) {
        const float x0 = to_ndc_x(x, fw);
        const float x1 = to_ndc_x(x + w, fw);
        const float y0 = to_ndc_y(y, fh);
        const float y1 = to_ndc_y(y + h, fh);

        dst.push_back({x0, y0, top_c.r, top_c.g, top_c.b, top_c.a});
        dst.push_back({x1, y0, top_c.r, top_c.g, top_c.b, top_c.a});
        dst.push_back({x1, y1, bot_c.r, bot_c.g, bot_c.b, bot_c.a});
        dst.push_back({x0, y0, top_c.r, top_c.g, top_c.b, top_c.a});
        dst.push_back({x1, y1, bot_c.r, bot_c.g, bot_c.b, bot_c.a});
        dst.push_back({x0, y1, bot_c.r, bot_c.g, bot_c.b, bot_c.a});
    }

    void push_rect(std::vector<Vertex2D>& dst, float fw, float fh, float x, float y, float w, float h, ColorRGBA c) {
        push_quad(dst, fw, fh, x, y, w, h, c, c);
    }

    void push_triangle(std::vector<Vertex2D>& dst, float fw, float fh,
                       float x0, float y0, float x1, float y1, float x2, float y2, ColorRGBA c) {
        dst.push_back({to_ndc_x(x0, fw), to_ndc_y(y0, fh), c.r, c.g, c.b, c.a});
        dst.push_back({to_ndc_x(x1, fw), to_ndc_y(y1, fh), c.r, c.g, c.b, c.a});
        dst.push_back({to_ndc_x(x2, fw), to_ndc_y(y2, fh), c.r, c.g, c.b, c.a});
    }

    // Fast LUT-driven circle (zero trig calls per frame)
    void push_circle(std::vector<Vertex2D>& dst, float fw, float fh, float cx, float cy, float radius,
                     ColorRGBA center_c, ColorRGBA edge_c) {
        const float ncx = to_ndc_x(cx, fw);
        const float ncy = to_ndc_y(cy, fh);
        float prev_x = to_ndc_x(cx + radius, fw);
        float prev_y = ncy;
        for (int i = 1; i <= TrigLut24::kSegs; ++i) {
            const float nx = to_ndc_x(cx + g_trig24.c[static_cast<size_t>(i)] * radius, fw);
            const float ny = to_ndc_y(cy + g_trig24.s[static_cast<size_t>(i)] * radius, fh);
            dst.push_back({ncx, ncy, center_c.r, center_c.g, center_c.b, center_c.a});
            dst.push_back({prev_x, prev_y, edge_c.r, edge_c.g, edge_c.b, edge_c.a});
            dst.push_back({nx, ny, edge_c.r, edge_c.g, edge_c.b, edge_c.a});
            prev_x = nx;
            prev_y = ny;
        }
    }

    // Fast LUT-driven ring
    void push_ring(std::vector<Vertex2D>& dst, float fw, float fh, float cx, float cy,
                   float inner_r, float outer_r, ColorRGBA c) {
        float prev_ix = to_ndc_x(cx + inner_r, fw);
        float prev_iy = to_ndc_y(cy, fh);
        float prev_ox = to_ndc_x(cx + outer_r, fw);
        float prev_oy = prev_iy;
        for (int i = 1; i <= TrigLut24::kSegs; ++i) {
            const float ca = g_trig24.c[static_cast<size_t>(i)];
            const float sa = g_trig24.s[static_cast<size_t>(i)];
            const float nix = to_ndc_x(cx + ca * inner_r, fw);
            const float niy = to_ndc_y(cy + sa * inner_r, fh);
            const float nox = to_ndc_x(cx + ca * outer_r, fw);
            const float noy = to_ndc_y(cy + sa * outer_r, fh);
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

    void push_text(std::vector<Vertex2D>& dst, float fw, float fh, const char* text, float cx, float cy,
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
                        push_rect(dst, fw, fh,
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
        if (verts.empty() || program == 0 || vbo == 0) return;
        if (additive) {
            glBlendFunc(GL_SRC_ALPHA, GL_ONE);
        } else {
            glBlendFunc(GL_SRC_ALPHA, GL_ONE_MINUS_SRC_ALPHA);
        }
        glUseProgram(program);
        glBindBuffer(GL_ARRAY_BUFFER, vbo);
        const auto byte_size = static_cast<GLsizeiptr>(verts.size() * sizeof(Vertex2D));
        // Buffer orphaning prevents GPU pipeline stall on mobile tile-based GPUs
        glBufferData(GL_ARRAY_BUFFER, byte_size, nullptr, GL_STREAM_DRAW);
        glBufferSubData(GL_ARRAY_BUFFER, 0, byte_size, verts.data());
        glEnableVertexAttribArray(static_cast<GLuint>(pos_loc));
        glVertexAttribPointer(static_cast<GLuint>(pos_loc), 2, GL_FLOAT, GL_FALSE, sizeof(Vertex2D), reinterpret_cast<void*>(0));
        glEnableVertexAttribArray(static_cast<GLuint>(col_loc));
        glVertexAttribPointer(static_cast<GLuint>(col_loc), 4, GL_FLOAT, GL_FALSE, sizeof(Vertex2D), reinterpret_cast<void*>(2 * sizeof(float)));
        glDrawArrays(GL_TRIANGLES, 0, static_cast<GLsizei>(verts.size()));
    }

    int handle_touch(int action, int pointer_id, float x, float y, float age_ms) {
        std::lock_guard<std::mutex> lock(state_mutex);
        if (!engine || width <= 0 || height <= 0 || user_paused || cal_active) return 0;

        const float song_ms = song_time_with_age_ms(age_ms);
        const float fw = static_cast<float>(width);
        const float fh = static_cast<float>(height);
        const float hud_top = std::min(top_inset, fh * 0.12f);
        const float hud_bottom = hud_top + fh * 0.095f;

        if (action == kActionDown || action == kActionPointerDown) {
            if (y <= hud_bottom) return 0;
            const uint8_t lane = static_cast<uint8_t>(std::clamp(static_cast<int>((x / fw) * 4.0f), 0, 3));
            // Assign or update fixed pointer slot (zero heap allocation)
            PointerSlot* slot = nullptr;
            for (auto& p : pointers) {
                if (p.active && p.pointer_id == pointer_id) {
                    slot = &p;
                    break;
                }
                if (!p.active && !slot) {
                    slot = &p;
                }
            }
            if (slot) {
                slot->active = true;
                slot->pointer_id = pointer_id;
                slot->lane = lane;
            }
            engine->press_lane(lane, song_ms);
            return 0;
        }

        if (action == kActionMove && slide_input) {
            for (auto& p : pointers) {
                if (!p.active || p.pointer_id != pointer_id) continue;
                const uint8_t new_lane = static_cast<uint8_t>(std::clamp(static_cast<int>((x / fw) * 4.0f), 0, 3));
                if (new_lane != p.lane) {
                    const uint8_t old_lane = p.lane;
                    p.lane = new_lane;
                    if (!is_lane_held_locked(old_lane)) {
                        engine->release_lane(old_lane, song_ms);
                    }
                    engine->press_lane(new_lane, song_ms);
                }
                break;
            }
            return 0;
        }

        if (action == kActionUp || action == kActionPointerUp || action == kActionCancel) {
            for (auto& p : pointers) {
                if (p.active && p.pointer_id == pointer_id) {
                    const uint8_t lane = p.lane;
                    p.active = false;
                    if (!is_lane_held_locked(lane)) {
                        engine->release_lane(lane, song_ms);
                    }
                    break;
                }
            }
            return 0;
        }
        return 0;
    }

    void handle_key_lane(int lane_int, bool is_down, float age_ms) {
        std::lock_guard<std::mutex> lock(state_mutex);
        if (!engine || user_paused || cal_active || lane_int < 0 || lane_int > 3) return;
        const uint8_t lane = static_cast<uint8_t>(lane_int);
        const float song_ms = song_time_with_age_ms(age_ms);
        if (is_down) {
            key_hold_count[lane]++;
            if (key_hold_count[lane] == 1) {
                engine->press_lane(lane, song_ms);
            }
        } else {
            if (key_hold_count[lane] > 0) key_hold_count[lane]--;
            if (!is_lane_held_locked(lane)) {
                engine->release_lane(lane, song_ms);
            }
        }
    }

    void render_frame() {
        int cur_w = 0;
        int cur_h = 0;

        {
            std::lock_guard<std::mutex> lock(state_mutex);
            check_pending_import_locked();
            if (!engine || width <= 0 || height <= 0) return;

            if (++health_check_frames >= 90) {
                health_check_frames = 0;
                audio.check_stream_health();
            }

            cur_w = width;
            cur_h = height;

            const int64_t now_ns = monotonic_now_ns();
            const float raw_dt = std::clamp(static_cast<float>(now_ns - last_frame_ns) * 1e-9f, 0.001f, 0.05f);
            last_frame_ns = now_ns;

            fps_accum += raw_dt;
            fps_frames++;
            if (fps_accum >= 0.5f) {
                current_fps = static_cast<int>(std::lround(static_cast<float>(fps_frames) / fps_accum));
                fps_accum = 0.0f;
                fps_frames = 0;
            }

            const float dt = (user_paused || cal_active) ? 0.0f : raw_dt;
            const float song_ms = song_time_ms();
            if (!user_paused && !cal_active) {
                engine->update(song_ms, dt);

                const float fh = static_cast<float>(cur_h);
                const float gravity = fh * 0.45f;
                for (auto& p : particles) {
                    if (!p.active) continue;
                    p.life -= dt;
                    if (p.life <= 0.0f) {
                        p.active = false;
                        continue;
                    }
                    p.x += p.vx * dt;
                    p.y += p.vy * dt;
                    p.vy += (upscroll ? -gravity : gravity) * dt;
                }
            }

            batch_alpha.clear();
            batch_add.clear();

            const float fw = static_cast<float>(cur_w);
            const float fh = static_cast<float>(cur_h);
            const float hud_top = std::min(top_inset, fh * 0.12f);
            const float hud_h = fh * 0.092f;
            const float hud_bottom = hud_top + hud_h;

            const float lane_w = fw * 0.25f;
            const float hit_y = calc_hit_y(fh, hud_bottom);
            const float dir = upscroll ? -1.0f : 1.0f;
            const float px_per_ms = std::max(0.15f, (static_cast<float>(scroll_speed) / 22.0f) * (fh / 580.0f));
            const float scale_mul = static_cast<float>(note_scale_pct) / 100.0f;
            const float note_h = std::clamp(fh * 0.026f * scale_mul, 20.0f, 48.0f);
            const float pad_x = lane_w * (0.08f + (1.0f - scale_mul) * 0.12f);
            const float note_w = std::max(16.0f, lane_w - pad_x * 2.0f);
            const float circle_r = std::min(lane_w * 0.43f, fh * 0.032f) * scale_mul;
            const bool is_circle = (skin_style == 0 || skin_style == 1);
            const bool is_flat_circle = (skin_style == 1);
            const ThemeColors tc = theme_colors(lane_theme);

            const float beat_ms = 60000.0f / std::max(40.0f, engine->chart().bpm);

            // 1. Pure Pitch-Dark Studio Playfield (Zero AI neon wash)
            push_quad(batch_alpha, fw, fh, 0.0f, 0.0f, fw, fh,
                      {0.024f, 0.026f, 0.032f, 1.0f},
                      {0.035f, 0.039f, 0.048f, 1.0f});

            // 2. Lane Columns, Subtle Key Beams, Hairline Dividers & Receptors
            const float pad_top = upscroll ? hud_bottom : (hit_y + 4.0f);
            const float pad_h = upscroll
                ? std::max(36.0f, hit_y - hud_bottom - 4.0f)
                : std::max(44.0f, fh - hit_y - 4.0f);

            for (int lane = 0; lane < 4; ++lane) {
                const float lx = static_cast<float>(lane) * lane_w;
                const float cx = lx + lane_w * 0.5f;
                const bool inner = (lane == 1 || lane == 2);
                const ColorRGBA accent = inner ? tc.inner : tc.outer;

                push_rect(batch_alpha, fw, fh, lx, 0.0f, lane_w, fh,
                          {1.0f, 1.0f, 1.0f, inner ? 0.018f : 0.004f});

                if (lane > 0) {
                    push_rect(batch_alpha, fw, fh, lx - 0.75f, 0.0f, 1.5f, fh,
                              {0.65f, 0.68f, 0.75f, 0.14f});
                }

                const auto& st = engine->lanes()[lane];
                if (st.pressed || st.flash_alpha > 0.02f) {
                    const float inten = st.pressed
                        ? std::max(0.24f, st.flash_alpha * 0.34f)
                        : st.flash_alpha * 0.26f;
                    const float beam_h = fh * 0.38f;
                    if (upscroll) {
                        push_quad(batch_add, fw, fh, lx + 1.0f, hit_y, lane_w - 2.0f, beam_h,
                                  {accent.r, accent.g, accent.b, inten},
                                  {accent.r, accent.g, accent.b, 0.0f});
                    } else {
                        push_quad(batch_add, fw, fh, lx + 1.0f, hit_y - beam_h, lane_w - 2.0f, beam_h,
                                  {accent.r, accent.g, accent.b, 0.0f},
                                  {accent.r, accent.g, accent.b, inten});
                    }
                }

                // Matte Touch Pad
                push_rect(batch_alpha, fw, fh, lx + 2.0f, pad_top, lane_w - 4.0f, pad_h,
                          st.pressed ? ColorRGBA{accent.r, accent.g, accent.b, 0.22f}
                                     : ColorRGBA{0.042f, 0.046f, 0.056f, 0.95f});
                const float bar_accent_y = upscroll ? (pad_top + pad_h - 4.0f) : (pad_top + 1.0f);
                push_rect(batch_alpha, fw, fh, lx + 4.0f, bar_accent_y, lane_w - 8.0f, 3.0f,
                          st.pressed ? ColorRGBA{1.0f, 1.0f, 1.0f, 0.90f}
                                     : ColorRGBA{accent.r, accent.g, accent.b, 0.42f});

                if (is_circle) {
                    // Minimalist Pro Circle Receptor with smooth 0.90x press compression
                    const float r_press = circle_r * (1.0f - st.press_anim * 0.10f);
                    push_circle(batch_alpha, fw, fh, cx, hit_y, r_press,
                                st.pressed ? ColorRGBA{accent.r, accent.g, accent.b, 0.26f}
                                           : ColorRGBA{0.03f, 0.035f, 0.045f, 0.80f},
                                st.pressed ? ColorRGBA{accent.r, accent.g, accent.b, 0.16f}
                                           : ColorRGBA{0.03f, 0.035f, 0.045f, 0.80f});
                    push_ring(batch_alpha, fw, fh, cx, hit_y, r_press - 4.5f, r_press,
                              st.pressed ? ColorRGBA{1.0f, 1.0f, 1.0f, 0.95f}
                                         : ColorRGBA{0.78f, 0.82f, 0.88f, 0.52f});
                }

                if (effects_enabled && st.flash_alpha > 0.06f) {
                    if (is_circle) {
                        const float rr = circle_r + (1.0f - st.flash_alpha) * lane_w * 0.16f;
                        push_ring(batch_add, fw, fh, cx, hit_y, rr - 3.0f, rr,
                                  {accent.r, accent.g, accent.b, st.flash_alpha * 0.48f});
                    } else {
                        push_rect(batch_add, fw, fh, lx + 4.0f, hit_y - 6.0f, lane_w - 8.0f, 12.0f,
                                  {accent.r, accent.g, accent.b, st.flash_alpha * 0.42f});
                    }
                }
            }

            // 3. Subtle Measure Lines
            const float measure_ms = beat_ms * 4.0f;
            const float visible_ms = std::min(8000.0f, fh / px_per_ms + 300.0f);
            const float first_m = std::max(0.0f, std::floor((song_ms - 300.0f) / measure_ms)) * measure_ms;
            for (float t = first_m; t < song_ms + visible_ms; t += measure_ms) {
                const float y = hit_y - dir * (t - song_ms) * px_per_ms;
                if (y >= hud_bottom && y <= fh) {
                    push_rect(batch_alpha, fw, fh, 0.0f, y - 0.75f, fw, 1.5f, {0.65f, 0.68f, 0.75f, 0.12f});
                }
            }

            // 4. Crisp 2px Judgment Line (clean, no giant yellow neon bar)
            push_rect(batch_alpha, fw, fh, 0.0f, hit_y - 1.5f, fw, 3.0f,
                      {0.92f, 0.94f, 0.98f, is_circle ? 0.32f : 0.88f});

            // 5. Render Notes (Redesigned Pro Circle / Flat Circle / Bar) & Hold Bodies
            const auto& notes = engine->chart().notes;
            const float future_cutoff = song_ms + visible_ms + 220.0f;

            for (size_t i = engine->first_active_index(); i < notes.size(); ++i) {
                const auto& n = notes[i];
                if (static_cast<float>(n.time_ms) > future_cutoff) break;
                if (n.state == maniav4::NoteState::Completed) continue;
                if (n.state == maniav4::NoteState::Missed &&
                    song_ms - static_cast<float>(n.end_ms) > 240.0f) continue;

                const float head_t = (n.state == maniav4::NoteState::Holding)
                    ? std::max(song_ms, static_cast<float>(n.time_ms))
                    : static_cast<float>(n.time_ms);
                const float head_y = hit_y - dir * (head_t - song_ms) * px_per_ms;
                const float tail_y = hit_y - dir * (static_cast<float>(n.end_ms) - song_ms) * px_per_ms;
                if (std::max(head_y, tail_y) < -70.0f || std::min(head_y, tail_y) > fh + 70.0f) continue;

                const bool inner = (n.lane == 1 || n.lane == 2);
                const ColorRGBA col = inner ? tc.inner : tc.outer;
                const float alpha = (n.state == maniav4::NoteState::Missed) ? 0.25f : 1.0f;
                const float x = static_cast<float>(n.lane) * lane_w + pad_x;
                const float cx = static_cast<float>(n.lane) * lane_w + lane_w * 0.5f;

                if (n.is_hold) {
                    const float top = std::min(head_y, tail_y);
                    const float bh = std::abs(head_y - tail_y);
                    if (is_circle) {
                        const float bw = circle_r * 1.24f;
                        // Clean LN rail with crisp side borders
                        push_rect(batch_alpha, fw, fh, cx - bw * 0.5f, top, bw, bh,
                                  {col.r, col.g, col.b, 0.28f * alpha});
                        push_rect(batch_alpha, fw, fh, cx - bw * 0.5f, top, 3.0f, bh,
                                  {col.r, col.g, col.b, 0.72f * alpha});
                        push_rect(batch_alpha, fw, fh, cx + bw * 0.5f - 3.0f, top, 3.0f, bh,
                                  {col.r, col.g, col.b, 0.72f * alpha});
                        // Clean semicircular tail cap
                        push_circle(batch_alpha, fw, fh, cx, tail_y, bw * 0.5f,
                                    {col.r, col.g, col.b, 0.82f * alpha},
                                    {col.r, col.g, col.b, 0.72f * alpha});
                    } else {
                        push_rect(batch_alpha, fw, fh, x + note_w * 0.12f, top, note_w * 0.76f, bh,
                                  {col.r, col.g, col.b, 0.30f * alpha});
                        push_rect(batch_alpha, fw, fh, x + note_w * 0.12f, top, 3.0f, bh,
                                  {col.r, col.g, col.b, 0.72f * alpha});
                        push_rect(batch_alpha, fw, fh, x + note_w * 0.88f - 3.0f, top, 3.0f, bh,
                                  {col.r, col.g, col.b, 0.72f * alpha});
                        push_rect(batch_alpha, fw, fh, x + note_w * 0.10f, tail_y - 4.0f, note_w * 0.80f, 8.0f,
                                  {col.r, col.g, col.b, 0.90f * alpha});
                    }
                }

                if (is_circle) {
                    if (is_flat_circle) {
                        // Flat Minimal Circle: high-readability matte disc with crisp dark border
                        push_circle(batch_alpha, fw, fh, cx, head_y, circle_r + 2.5f,
                                    {0.02f, 0.02f, 0.03f, 0.92f * alpha},
                                    {0.02f, 0.02f, 0.03f, 0.92f * alpha});
                        push_circle(batch_alpha, fw, fh, cx, head_y, circle_r,
                                    {col.r, col.g, col.b, alpha},
                                    {col.r * 0.88f, col.g * 0.88f, col.b * 0.88f, alpha});
                        push_ring(batch_alpha, fw, fh, cx, head_y, circle_r * 0.72f, circle_r * 0.82f,
                                  {1.0f, 1.0f, 1.0f, 0.38f * alpha});
                    } else {
                        // Pro Circle (Clean): Ceramic shaded disc + crisp dark separator + bright inner bevel ring (zero bullseye dot)
                        push_circle(batch_alpha, fw, fh, cx, head_y, circle_r + 3.0f,
                                    {0.02f, 0.02f, 0.03f, 0.95f * alpha},
                                    {0.02f, 0.02f, 0.03f, 0.95f * alpha});
                        push_circle(batch_alpha, fw, fh, cx, head_y, circle_r,
                                    {std::min(1.0f, col.r * 1.08f + 0.08f),
                                     std::min(1.0f, col.g * 1.08f + 0.08f),
                                     std::min(1.0f, col.b * 1.08f + 0.08f), alpha},
                                    {col.r * 0.74f, col.g * 0.74f, col.b * 0.74f, alpha});
                        // Subtle recessed inner ring for crisp separation during dense jacks
                        push_ring(batch_alpha, fw, fh, cx, head_y, circle_r * 0.58f, circle_r * 0.67f,
                                  {0.04f, 0.05f, 0.07f, 0.34f * alpha});
                        // Crisp outer rim
                        push_ring(batch_alpha, fw, fh, cx, head_y, circle_r - 3.5f, circle_r,
                                  {1.0f, 1.0f, 1.0f, 0.82f * alpha});
                    }
                } else {
                    // Clean Pro Bar Note
                    push_rect(batch_alpha, fw, fh, x - 2.0f, head_y - note_h * 0.5f - 2.0f, note_w + 4.0f, note_h + 4.0f,
                              {0.02f, 0.02f, 0.03f, 0.92f * alpha});
                    push_quad(batch_alpha, fw, fh, x, head_y - note_h * 0.5f, note_w, note_h,
                              {std::min(1.0f, col.r * 1.06f), std::min(1.0f, col.g * 1.06f), std::min(1.0f, col.b * 1.06f), alpha},
                              {col.r * 0.80f, col.g * 0.80f, col.b * 0.80f, alpha});
                    push_rect(batch_alpha, fw, fh, x + 4.0f, head_y - note_h * 0.5f + 2.0f, note_w - 8.0f, 3.0f,
                              {1.0f, 1.0f, 1.0f, 0.55f * alpha});
                }
            }

            // 6. Minimal Micro Hit Sparks
            if (effects_enabled) {
                for (const auto& p : particles) {
                    if (!p.active) continue;
                    const float ratio = p.life / p.max_life;
                    const float sz = p.size * (0.4f + ratio * 0.6f);
                    push_rect(batch_add, fw, fh, p.x - sz, p.y - sz, sz * 2.0f, sz * 2.0f,
                              {p.col.r, p.col.g, p.col.b, ratio * 0.85f});
                }
            }

            // 7. TOP-ALIGNED Indicator, Hit Error Bar, Combo & Judgment (almost at very top!)
            const auto& st = engine->stats();
            const float top_anchor_y = upscroll
                ? (fh * (1.0f - static_cast<float>(judge_pos_pct) / 100.0f) - fh * 0.04f)
                : std::max(hud_bottom + fh * 0.022f, fh * (static_cast<float>(judge_pos_pct) / 100.0f));

            // 7a. Hit Error Bar right at top anchor (never blocks reading zone)
            const float bar_w = fw * 0.56f;
            const float bar_x = (fw - bar_w) * 0.5f;
            const float bar_y = top_anchor_y;
            const float max_span_ms = 150.0f;

            push_rect(batch_alpha, fw, fh, bar_x, bar_y - 3.0f, bar_w, 6.0f, {0.06f, 0.07f, 0.09f, 0.85f});
            const float z200_w = (engine->windows().w200_ms / max_span_ms) * (bar_w * 0.5f);
            const float z300_w = (engine->windows().w300_ms / max_span_ms) * (bar_w * 0.5f);
            const float zmax_w = (engine->windows().max_ms / max_span_ms) * (bar_w * 0.5f);
            push_rect(batch_alpha, fw, fh, fw * 0.5f - z200_w, bar_y - 2.0f, z200_w * 2.0f, 4.0f, {0.26f, 0.84f, 0.62f, 0.22f});
            push_rect(batch_alpha, fw, fh, fw * 0.5f - z300_w, bar_y - 2.5f, z300_w * 2.0f, 5.0f, {0.98f, 0.80f, 0.24f, 0.34f});
            push_rect(batch_alpha, fw, fh, fw * 0.5f - zmax_w, bar_y - 2.5f, zmax_w * 2.0f, 5.0f, {0.96f, 0.98f, 1.00f, 0.48f});
            push_rect(batch_alpha, fw, fh, fw * 0.5f - 1.5f, bar_y - 8.0f, 3.0f, 16.0f, {1.0f, 1.0f, 1.0f, 0.92f});

            for (size_t i = 0; i < st.hit_error_count; ++i) {
                const auto& e = st.hit_errors[i];
                const float clamped = std::clamp(e.delta_ms, -max_span_ms, max_span_ms);
                const float tx = fw * 0.5f + (clamped / max_span_ms) * (bar_w * 0.5f);
                ColorRGBA ec = judgment_color(e.judgment);
                ec.a = 0.78f;
                push_rect(batch_alpha, fw, fh, tx - 1.5f, bar_y - 6.0f, 3.0f, 12.0f, ec);
            }

            // Live Mean Offset Triangle Marker above Hit Error Bar
            if (st.offset_sample_count > 0) {
                const float clamped_mean = std::clamp(st.mean_offset_ms, -max_span_ms, max_span_ms);
                const float mx = fw * 0.5f + (clamped_mean / max_span_ms) * (bar_w * 0.5f);
                push_triangle(batch_alpha, fw, fh,
                              mx, bar_y - 5.0f,
                              mx - 7.0f, bar_y - 14.0f,
                              mx + 7.0f, bar_y - 14.0f,
                              {0.98f, 0.98f, 1.0f, 0.95f});
            }

            // 7b. Combo & Judgment directly underneath top Hit Error Bar
            const float judge_age = song_ms - static_cast<float>(st.last_judgment_ms);
            const float combo_y = top_anchor_y + fh * 0.042f;
            const float judge_y = top_anchor_y + fh * 0.082f;

            if (st.combo > 0) {
                const float pop = (judge_age >= 0.0f && judge_age < 90.0f)
                    ? (1.0f + (1.0f - judge_age / 90.0f) * 0.12f)
                    : 1.0f;
                char combo_buf[16];
                std::snprintf(combo_buf, sizeof(combo_buf), "%u", st.combo);
                const float c_px = fw * 0.0145f * pop;
                push_text(batch_alpha, fw, fh, combo_buf, fw * 0.5f, combo_y, c_px,
                          {0.98f, 0.98f, 1.0f, 0.96f}, true);
            }

            if (st.has_judgment && judge_age >= 0.0f && judge_age < 400.0f) {
                const float alpha = std::max(0.0f, 1.0f - judge_age / 400.0f);
                const float scale = (judge_age < 70.0f)
                    ? (0.90f + (judge_age / 70.0f) * 0.15f)
                    : 1.0f;
                ColorRGBA jc = judgment_color(st.last_judgment);
                jc.a = alpha;
                const char* lbl = judgment_label(st.last_judgment);
                const float j_px = fw * 0.0098f * scale;
                push_text(batch_alpha, fw, fh, lbl, fw * 0.5f, judge_y, j_px, jc, true);

                if (st.last_judgment != maniav4::Judgment::MAX && st.last_judgment != maniav4::Judgment::MISS) {
                    char el_buf[24];
                    const int dms = static_cast<int>(std::lround(st.last_delta_ms));
                    if (dms < 0) {
                        std::snprintf(el_buf, sizeof(el_buf), "FAST %d", dms);
                    } else {
                        std::snprintf(el_buf, sizeof(el_buf), "SLOW +%d", dms);
                    }
                    const ColorRGBA elc = (dms < 0)
                        ? ColorRGBA{0.36f, 0.74f, 0.98f, alpha}
                        : ColorRGBA{0.96f, 0.44f, 0.48f, alpha};
                    push_text(batch_alpha, fw, fh, el_buf, fw * 0.5f, judge_y + fh * 0.028f, fw * 0.0044f, elc, true);
                }
            }

            // 8. Clean Matte Top HUD Strip
            push_rect(batch_alpha, fw, fh, 0.0f, 0.0f, fw, hud_bottom, {0.032f, 0.035f, 0.044f, 0.94f});
            push_rect(batch_alpha, fw, fh, 0.0f, hud_bottom - 1.5f, fw, 1.5f, {0.20f, 0.22f, 0.28f, 0.85f});

            // Score & Accuracy (top-right)
            char score_buf[16];
            std::snprintf(score_buf, sizeof(score_buf), "%07u", st.score);
            char acc_buf[24];
            std::snprintf(acc_buf, sizeof(acc_buf), "%.2f%%", st.accuracy);

            push_text(batch_alpha, fw, fh, score_buf, fw * 0.835f, hud_top + hud_h * 0.28f, fw * 0.0056f, {0.96f, 0.97f, 0.99f, 1.0f}, true);
            push_text(batch_alpha, fw, fh, acc_buf, fw * 0.855f, hud_top + hud_h * 0.58f, fw * 0.0044f, {0.72f, 0.76f, 0.84f, 1.0f}, true);

            if (show_fps) {
                char fps_buf[20];
                std::snprintf(fps_buf, sizeof(fps_buf), "%d FPS", current_fps);
                push_text(batch_alpha, fw, fh, fps_buf, fw * 0.855f, hud_top + hud_h * 0.82f, fw * 0.0034f, {0.50f, 0.54f, 0.62f, 0.90f}, true);
            }

            // HP Bar (bottom-left of HUD strip)
            const float hp_pct = std::clamp(st.hp / 100.0f, 0.0f, 1.0f);
            const ColorRGBA hp_col = (st.hp > 50.0f)
                ? ColorRGBA{0.82f, 0.86f, 0.92f, 0.92f}
                : (st.hp > 25.0f ? ColorRGBA{0.96f, 0.72f, 0.16f, 0.95f}
                                 : ColorRGBA{0.92f, 0.26f, 0.34f, 0.95f});
            push_rect(batch_alpha, fw, fh, fw * 0.024f, hud_top + hud_h * 0.78f, fw * 0.58f, 6.0f, {0.10f, 0.11f, 0.15f, 0.92f});
            push_rect(batch_alpha, fw, fh, fw * 0.024f, hud_top + hud_h * 0.78f, fw * 0.58f * hp_pct, 6.0f, hp_col);

            // Song Progress Hairline
            const float prog = std::clamp(song_ms / static_cast<float>(std::max(1, engine->chart().duration_ms)), 0.0f, 1.0f);
            push_rect(batch_alpha, fw, fh, 0.0f, hud_bottom - 3.0f, fw * prog, 3.0f, {tc.inner.r, tc.inner.g, tc.inner.b, 0.90f});
        }

        glViewport(0, 0, cur_w, cur_h);
        glClearColor(0.024f, 0.026f, 0.032f, 1.0f);
        glClear(GL_COLOR_BUFFER_BIT);
        flush_batch(batch_alpha, false);
        flush_batch(batch_add, true);
    }
};

NativeAppState& get_app() {
    static NativeAppState instance;
    return instance;
}

} // namespace

extern "C" JNIEXPORT jboolean JNICALL
Java_com_maniav4_emulator_ManiaActivity_nativeInitGL(JNIEnv* /*env*/, jclass /*clazz*/) {
    return get_app().init_gl() ? JNI_TRUE : JNI_FALSE;
}

extern "C" JNIEXPORT void JNICALL
Java_com_maniav4_emulator_ManiaActivity_nativeResize(JNIEnv* /*env*/, jclass /*clazz*/, jint w, jint h) {
    get_app().on_resize(static_cast<int>(w), static_cast<int>(h));
}

extern "C" JNIEXPORT void JNICALL
Java_com_maniav4_emulator_ManiaActivity_nativeSetTopInset(JNIEnv* /*env*/, jclass /*clazz*/, jfloat topInsetPx) {
    auto& app = get_app();
    std::lock_guard<std::mutex> lock(app.state_mutex);
    app.top_inset = std::max(0.0f, static_cast<float>(topInsetPx));
}

extern "C" JNIEXPORT void JNICALL
Java_com_maniav4_emulator_ManiaActivity_nativeRenderFrame(JNIEnv* /*env*/, jclass /*clazz*/) {
    get_app().render_frame();
}

extern "C" JNIEXPORT jint JNICALL
Java_com_maniav4_emulator_ManiaActivity_nativeOnTouch(
    JNIEnv* /*env*/, jclass /*clazz*/, jint action, jint pointerId, jfloat x, jfloat y, jfloat ageMs) {
    return get_app().handle_touch(
        static_cast<int>(action),
        static_cast<int>(pointerId),
        static_cast<float>(x),
        static_cast<float>(y),
        static_cast<float>(ageMs));
}

extern "C" JNIEXPORT void JNICALL
Java_com_maniav4_emulator_ManiaActivity_nativeOnKeyLane(
    JNIEnv* /*env*/, jclass /*clazz*/, jint lane, jboolean isDown, jfloat ageMs) {
    get_app().handle_key_lane(static_cast<int>(lane), isDown == JNI_TRUE, static_cast<float>(ageMs));
}

extern "C" JNIEXPORT void JNICALL
Java_com_maniav4_emulator_ManiaActivity_nativeOnPause(JNIEnv* /*env*/, jclass /*clazz*/) {
    get_app().on_pause();
}

extern "C" JNIEXPORT void JNICALL
Java_com_maniav4_emulator_ManiaActivity_nativeOnResume(JNIEnv* /*env*/, jclass /*clazz*/) {
    get_app().on_resume();
}

extern "C" JNIEXPORT void JNICALL
Java_com_maniav4_emulator_ManiaActivity_nativeSetPaused(JNIEnv* /*env*/, jclass /*clazz*/, jboolean paused) {
    get_app().set_user_paused(paused == JNI_TRUE);
}

extern "C" JNIEXPORT void JNICALL
Java_com_maniav4_emulator_ManiaActivity_nativeApplySettings(
    JNIEnv* /*env*/,
    jclass /*clazz*/,
    jint scrollSpeed,
    jint audioOffsetMs,
    jint hitPosPct,
    jint judgePosPct,
    jint skinStyle,
    jint noteScalePct,
    jboolean upscroll,
    jint laneTheme,
    jboolean autoPlay,
    jboolean mirrorMode,
    jboolean noFail,
    jboolean effectsEnabled,
    jboolean slideInput,
    jboolean showFps,
    jfloat bgmVol,
    jfloat sfxVol) {
    get_app().apply_settings(
        static_cast<int>(scrollSpeed),
        static_cast<int>(audioOffsetMs),
        static_cast<int>(hitPosPct),
        static_cast<int>(judgePosPct),
        static_cast<int>(skinStyle),
        static_cast<int>(noteScalePct),
        upscroll == JNI_TRUE,
        static_cast<int>(laneTheme),
        autoPlay == JNI_TRUE,
        mirrorMode == JNI_TRUE,
        noFail == JNI_TRUE,
        effectsEnabled == JNI_TRUE,
        slideInput == JNI_TRUE,
        showFps == JNI_TRUE,
        static_cast<float>(bgmVol),
        static_cast<float>(sfxVol));
}

extern "C" JNIEXPORT void JNICALL
Java_com_maniav4_emulator_ManiaActivity_nativeStartCalibration(JNIEnv* /*env*/, jclass /*clazz*/) {
    get_app().start_calibration();
}

extern "C" JNIEXPORT void JNICALL
Java_com_maniav4_emulator_ManiaActivity_nativeStopCalibration(JNIEnv* /*env*/, jclass /*clazz*/) {
    get_app().stop_calibration();
}

extern "C" JNIEXPORT jfloat JNICALL
Java_com_maniav4_emulator_ManiaActivity_nativeTapCalibration(JNIEnv* /*env*/, jclass /*clazz*/, jfloat ageMs) {
    return get_app().tap_calibration(static_cast<float>(ageMs));
}

extern "C" JNIEXPORT jfloatArray JNICALL
Java_com_maniav4_emulator_ManiaActivity_nativeGetCalibrationSummary(JNIEnv* env, jclass /*clazz*/) {
    auto res = get_app().compute_calibration_summary();
    jfloatArray out = env->NewFloatArray(3);
    if (out) {
        env->SetFloatArrayRegion(out, 0, 3, res.data());
    }
    return out;
}

extern "C" JNIEXPORT jfloat JNICALL
Java_com_maniav4_emulator_ManiaActivity_nativeGetAudioLatencyMs(JNIEnv* /*env*/, jclass /*clazz*/) {
    return get_app().audio.estimated_latency_ms();
}

extern "C" JNIEXPORT jfloatArray JNICALL
Java_com_maniav4_emulator_ManiaActivity_nativePollPlaySummary(JNIEnv* env, jclass /*clazz*/) {
    auto& app = get_app();
    std::lock_guard<std::mutex> lock(app.state_mutex);
    if (!app.engine) return nullptr;
    const auto& st = app.engine->stats();
    if ((!st.finished && !st.failed) || app.finish_notified) return nullptr;
    app.finish_notified = true;
    app.audio.playing.store(false, std::memory_order_release);

    // [score, acc, maxCombo, meanOffset, cMax, c300, c200, c100, c50, cMiss, failed, early, late]
    std::array<float, 13> data = {
        static_cast<float>(st.score),
        st.accuracy,
        static_cast<float>(st.max_combo),
        st.mean_offset_ms,
        static_cast<float>(st.counts[0]),
        static_cast<float>(st.counts[1]),
        static_cast<float>(st.counts[2]),
        static_cast<float>(st.counts[3]),
        static_cast<float>(st.counts[4]),
        static_cast<float>(st.counts[5]),
        st.failed ? 1.0f : 0.0f,
        static_cast<float>(st.early_count),
        static_cast<float>(st.late_count)
    };
    jfloatArray out = env->NewFloatArray(static_cast<jsize>(data.size()));
    if (out) {
        env->SetFloatArrayRegion(out, 0, static_cast<jsize>(data.size()), data.data());
    }
    return out;
}

extern "C" JNIEXPORT jfloat JNICALL
Java_com_maniav4_emulator_ManiaActivity_nativeGetMeanOffsetMs(JNIEnv* /*env*/, jclass /*clazz*/) {
    auto& app = get_app();
    std::lock_guard<std::mutex> lock(app.state_mutex);
    if (!app.engine) return 0.0f;
    return app.engine->stats().mean_offset_ms;
}

extern "C" JNIEXPORT void JNICALL
Java_com_maniav4_emulator_ManiaActivity_nativeRestartTrack(JNIEnv* /*env*/, jclass /*clazz*/) {
    auto& app = get_app();
    std::lock_guard<std::mutex> lock(app.state_mutex);
    app.check_pending_import_locked();
    app.load_track_locked(app.current_track);
}

extern "C" JNIEXPORT void JNICALL
Java_com_maniav4_emulator_ManiaActivity_nativeSelectTrack(JNIEnv* /*env*/, jclass /*clazz*/, jint idx) {
    auto& app = get_app();
    std::lock_guard<std::mutex> lock(app.state_mutex);
    app.check_pending_import_locked();
    if (idx >= 0) {
        app.load_track_locked(static_cast<size_t>(idx));
    }
}

extern "C" JNIEXPORT jboolean JNICALL
Java_com_maniav4_emulator_ManiaActivity_nativeIsTrackAudioReady(JNIEnv* /*env*/, jclass /*clazz*/, jint idx) {
    auto& app = get_app();
    std::lock_guard<std::mutex> lock(app.state_mutex);
    app.check_pending_import_locked();
    app.init_builtin_playlist_locked();
    if (idx < 0 || static_cast<size_t>(idx) >= app.playlist.size()) return JNI_TRUE;
    const auto& e = app.playlist[static_cast<size_t>(idx)];
    if (!e.is_imported || e.audio_key.empty()) return JNI_TRUE;
    return e.pcm_slot >= 0 ? JNI_TRUE : JNI_FALSE;
}

static std::shared_ptr<ImportedPcmData> convert_jni_pcm(
    JNIEnv* env, jshortArray pcmInterleaved, jint sampleRate, jint channels) {
    if (!pcmInterleaved || sampleRate <= 0 || channels <= 0) return nullptr;
    const jsize total_shorts = env->GetArrayLength(pcmInterleaved);
    if (total_shorts <= 0) return nullptr;
    jshort* raw = env->GetShortArrayElements(pcmInterleaved, nullptr);
    if (!raw) return nullptr;

    auto pcm_ptr = std::make_shared<ImportedPcmData>();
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
    return pcm_ptr;
}

extern "C" JNIEXPORT void JNICALL
Java_com_maniav4_emulator_ManiaActivity_nativeSelectTrackWithAudio(
    JNIEnv* env,
    jclass /*clazz*/,
    jint idx,
    jshortArray pcmInterleaved,
    jint sampleRate,
    jint channels) {
    auto pcm_ptr = convert_jni_pcm(env, pcmInterleaved, sampleRate, channels);
    auto& app = get_app();
    std::lock_guard<std::mutex> lock(app.state_mutex);
    app.check_pending_import_locked();
    app.init_builtin_playlist_locked();
    if (idx < 0 || static_cast<size_t>(idx) >= app.playlist.size()) return;

    const size_t target = static_cast<size_t>(idx);
    if (pcm_ptr && !pcm_ptr->stereo_samples.empty()) {
        const int new_slot = app.audio.load_imported_pcm(*pcm_ptr);
        const std::string target_key = app.playlist[target].audio_key;
        for (auto& entry : app.playlist) {
            if (entry.pcm_slot == new_slot) {
                entry.pcm_slot = -1;
            }
        }
        app.playlist[target].pcm_slot = new_slot;
        if (!target_key.empty()) {
            for (auto& entry : app.playlist) {
                if (entry.is_imported && entry.audio_key == target_key) {
                    entry.pcm_slot = new_slot;
                }
            }
        }
    } else {
        app.playlist[target].pcm_slot = -1;
    }
    app.load_track_locked(target);
}

extern "C" JNIEXPORT jint JNICALL
Java_com_maniav4_emulator_ManiaActivity_nativeGetCurrentTrackIndex(JNIEnv* /*env*/, jclass /*clazz*/) {
    auto& app = get_app();
    std::lock_guard<std::mutex> lock(app.state_mutex);
    app.check_pending_import_locked();
    return static_cast<jint>(app.current_track);
}

extern "C" JNIEXPORT jobjectArray JNICALL
Java_com_maniav4_emulator_ManiaActivity_nativeGetTrackTitles(JNIEnv* env, jclass /*clazz*/) {
    auto& app = get_app();
    std::lock_guard<std::mutex> lock(app.state_mutex);
    app.check_pending_import_locked();
    app.init_builtin_playlist_locked();

    auto safe_mutf8 = [](const std::string& in) -> std::string {
        std::string out;
        out.reserve(in.size());
        for (size_t i = 0; i < in.size();) {
            const unsigned char c = static_cast<unsigned char>(in[i]);
            if (c < 0x80) {
                out.push_back(static_cast<char>(c));
                ++i;
            } else if ((c & 0xE0) == 0xC0 && i + 1 < in.size() &&
                       (static_cast<unsigned char>(in[i + 1]) & 0xC0) == 0x80) {
                out.append(in, i, 2);
                i += 2;
            } else if ((c & 0xF0) == 0xE0 && i + 2 < in.size() &&
                       (static_cast<unsigned char>(in[i + 1]) & 0xC0) == 0x80 &&
                       (static_cast<unsigned char>(in[i + 2]) & 0xC0) == 0x80) {
                out.append(in, i, 3);
                i += 3;
            } else {
                ++i;
            }
        }
        return out;
    };

    jclass strCls = env->FindClass("java/lang/String");
    jobjectArray arr = env->NewObjectArray(static_cast<jsize>(app.playlist.size()), strCls, nullptr);
    for (size_t i = 0; i < app.playlist.size(); ++i) {
        const auto& e = app.playlist[i];
        std::string label = (e.is_imported ? "[파일] " : "[기본] ") + safe_mutf8(e.chart.title) + " (" + safe_mutf8(e.chart.version) + ")";
        jstring jstr = env->NewStringUTF(label.c_str());
        env->SetObjectArrayElement(arr, static_cast<jsize>(i), jstr);
        env->DeleteLocalRef(jstr);
    }
    return arr;
}

extern "C" JNIEXPORT jintArray JNICALL
Java_com_maniav4_emulator_ManiaActivity_nativeOnBeatmapImported(
    JNIEnv* env,
    jclass /*clazz*/,
    jobjectArray osuTexts,
    jobjectArray audioKeys,
    jstring initialAudioKey,
    jshortArray pcmInterleaved,
    jint sampleRate,
    jint channels) {
    if (!osuTexts) return env->NewIntArray(0);

    std::vector<maniav4::Chart> parsed_charts;
    std::vector<std::string> parsed_audio_keys;
    std::vector<jint> accepted_indices;

    const jsize count = env->GetArrayLength(osuTexts);
    const jsize key_count = audioKeys ? env->GetArrayLength(audioKeys) : 0;

    for (jsize i = 0; i < count; ++i) {
        auto jstr = static_cast<jstring>(env->GetObjectArrayElement(osuTexts, i));
        if (!jstr) continue;
        const char* chars = env->GetStringUTFChars(jstr, nullptr);
        if (chars) {
            auto parsed = maniav4::parse_osu_beatmap(chars);
            if (parsed.has_value()) {
                std::string key_str;
                if (audioKeys && i < key_count) {
                    auto jkey = static_cast<jstring>(env->GetObjectArrayElement(audioKeys, i));
                    if (jkey) {
                        const char* kchars = env->GetStringUTFChars(jkey, nullptr);
                        if (kchars) {
                            key_str = kchars;
                            env->ReleaseStringUTFChars(jkey, kchars);
                        }
                        env->DeleteLocalRef(jkey);
                    }
                }
                parsed_charts.push_back(std::move(*parsed));
                parsed_audio_keys.push_back(std::move(key_str));
                accepted_indices.push_back(i);
            }
            env->ReleaseStringUTFChars(jstr, chars);
        }
        env->DeleteLocalRef(jstr);
    }

    if (parsed_charts.empty()) return env->NewIntArray(0);

    std::string init_key;
    if (initialAudioKey) {
        const char* ikchars = env->GetStringUTFChars(initialAudioKey, nullptr);
        if (ikchars) {
            init_key = ikchars;
            env->ReleaseStringUTFChars(initialAudioKey, ikchars);
        }
    }

    auto pcm_ptr = convert_jni_pcm(env, pcmInterleaved, sampleRate, channels);
    {
        std::lock_guard<std::mutex> lock(g_import_mutex);
        g_pending_import.charts = std::move(parsed_charts);
        g_pending_import.audio_keys = std::move(parsed_audio_keys);
        g_pending_import.initial_audio_key = std::move(init_key);
        g_pending_import.audio = std::move(pcm_ptr);
        g_pending_import.ready = true;
    }

    jintArray out = env->NewIntArray(static_cast<jsize>(accepted_indices.size()));
    if (out && !accepted_indices.empty()) {
        env->SetIntArrayRegion(out, 0, static_cast<jsize>(accepted_indices.size()), accepted_indices.data());
    }
    return out;
}
