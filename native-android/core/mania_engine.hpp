#pragma once

#include <array>
#include <cstdint>
#include <functional>
#include <string>
#include <vector>

namespace maniav4 {

enum class Judgment : uint8_t {
    MAX = 0,
    W300,
    W200,
    W100,
    W50,
    MISS
};

enum class NoteState : uint8_t {
    Pending = 0,
    Holding,
    Completed,
    Missed
};

struct Note {
    uint32_t id = 0;
    uint8_t lane = 0;     // 0..3
    int32_t time_ms = 0;  // hit start time
    int32_t end_ms = 0;   // equals time_ms for tap, > time_ms for LN
    bool is_hold = false;
    NoteState state = NoteState::Pending;
};

struct Chart {
    std::string title;
    std::string artist;
    std::string version;
    std::string audio_filename;
    float bpm = 140.0f;
    float od = 7.5f;
    float hp = 7.0f;
    int32_t duration_ms = 0;
    uint8_t synth_seed = 1; // 1..3 procedural BGM style
    std::vector<Note> notes;
};

struct HitWindows {
    float max_ms = 16.5f;
    float w300_ms = 41.5f;
    float w200_ms = 74.5f;
    float w100_ms = 104.5f;
    float w50_ms = 128.5f;
    float miss_ms = 165.5f;
};

struct HitErrorSample {
    float delta_ms = 0.0f;
    Judgment judgment = Judgment::MAX;
    int32_t song_ms = 0;
};

struct LaneState {
    bool pressed = false;
    float flash_alpha = 0.0f;
    float press_anim = 0.0f; // 0..1 smooth receptor compression
    Judgment last_judgment = Judgment::MAX;
};

struct EngineStats {
    static constexpr size_t kMaxHitErrors = 32;

    std::array<uint32_t, 6> counts{}; // indexed by Judgment
    uint32_t combo = 0;
    uint32_t max_combo = 0;
    uint32_t score = 0;
    float accuracy = 100.0f;
    float hp = 100.0f;
    Judgment last_judgment = Judgment::MAX;
    bool has_judgment = false;
    int32_t last_judgment_ms = -10000;
    float last_delta_ms = 0.0f;
    bool finished = false;
    bool failed = false;

    // Full-song cumulative timing statistics (not truncated to ring buffer)
    double total_offset_ms = 0.0;
    uint32_t offset_sample_count = 0;
    float mean_offset_ms = 0.0f;
    uint32_t early_count = 0;
    uint32_t late_count = 0;

    std::array<HitErrorSample, kMaxHitErrors> hit_errors{};
    size_t hit_error_count = 0;
    size_t hit_error_cursor = 0;

    const char* grade() const noexcept {
        if (failed) return "F";
        if (accuracy >= 99.999f && counts[static_cast<size_t>(Judgment::MISS)] == 0) return "SS";
        if (accuracy >= 95.0f && counts[static_cast<size_t>(Judgment::MISS)] == 0) return "S";
        if (accuracy >= 90.0f) return "A";
        if (accuracy >= 80.0f) return "B";
        if (accuracy >= 70.0f) return "C";
        return "D";
    }

    bool is_full_combo() const noexcept {
        return !failed && counts[static_cast<size_t>(Judgment::MISS)] == 0 && max_combo > 0;
    }
};

using HitCallback = std::function<void(uint8_t lane, Judgment judgment, bool is_release)>;

class ManiaEngine {
public:
    explicit ManiaEngine(Chart chart, bool no_fail = true, bool auto_play = false, bool mirror = false);

    static HitWindows compute_windows(float od) noexcept;
    static Judgment classify_delta(float abs_delta_ms, const HitWindows& w) noexcept;
    static Chart create_builtin_chart(uint8_t track_index);
    static Chart create_builtin_demo_chart() { return create_builtin_chart(0); }

    void set_hit_callback(HitCallback cb) { on_hit_ = std::move(cb); }
    void set_auto_play(bool enabled) noexcept { auto_play_ = enabled; }
    void set_no_fail(bool enabled) noexcept { no_fail_ = enabled; }
    bool is_auto_play() const noexcept { return auto_play_; }
    bool is_mirror() const noexcept { return mirror_; }

    // Returns true if a playable note was hit (trigger hitsound)
    bool press_lane(uint8_t lane, float song_time_ms) noexcept;
    // Atomic simultaneous multi-lane chord press (bit 0..3 = lanes 0..3)
    uint8_t press_lanes_mask(uint8_t lane_mask, float song_time_ms) noexcept;
    // Returns true if an LN tail was released cleanly
    bool release_lane(uint8_t lane, float song_time_ms) noexcept;
    // Atomic simultaneous multi-lane release
    uint8_t release_lanes_mask(uint8_t lane_mask, float song_time_ms) noexcept;
    void update(float song_time_ms, float dt_sec) noexcept;

    const Chart& chart() const noexcept { return chart_; }
    const std::array<LaneState, 4>& lanes() const noexcept { return lanes_; }
    const EngineStats& stats() const noexcept { return stats_; }
    const HitWindows& windows() const noexcept { return windows_; }
    size_t first_active_index() const noexcept { return first_active_idx_; }

private:
    void record_judgment(Judgment j, float delta_ms, float song_time_ms, uint8_t lane, bool is_release) noexcept;
    void recompute_score_and_accuracy() noexcept;

    Chart chart_;
    HitWindows windows_;
    std::array<LaneState, 4> lanes_{};
    EngineStats stats_{};
    uint32_t total_expected_judgments_ = 1;
    uint64_t weighted_score_sum_ = 0;
    size_t first_active_idx_ = 0;
    bool no_fail_ = true;
    bool auto_play_ = false;
    bool mirror_ = false;
    HitCallback on_hit_;
};

} // namespace maniav4
