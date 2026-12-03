#pragma once

#include <array>
#include <cstdint>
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

struct LaneState {
    bool pressed = false;
    float flash_alpha = 0.0f;
    Judgment last_judgment = Judgment::MAX;
};

struct EngineStats {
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
};

class ManiaEngine {
public:
    explicit ManiaEngine(Chart chart, bool no_fail = true);

    static HitWindows compute_windows(float od) noexcept;
    static Judgment classify_delta(float abs_delta_ms, const HitWindows& w) noexcept;
    static Chart create_builtin_demo_chart();

    // Returns true if a playable note was hit (trigger hitsound)
    bool press_lane(uint8_t lane, float song_time_ms) noexcept;
    // Returns true if an LN tail was released cleanly
    bool release_lane(uint8_t lane, float song_time_ms) noexcept;
    void update(float song_time_ms, float dt_sec) noexcept;

    const Chart& chart() const noexcept { return chart_; }
    const std::array<LaneState, 4>& lanes() const noexcept { return lanes_; }
    const EngineStats& stats() const noexcept { return stats_; }
    const HitWindows& windows() const noexcept { return windows_; }

private:
    void record_judgment(Judgment j, float delta_ms, float song_time_ms, uint8_t lane) noexcept;
    void recompute_score_and_accuracy() noexcept;

    Chart chart_;
    HitWindows windows_;
    std::array<LaneState, 4> lanes_{};
    EngineStats stats_{};
    uint32_t total_expected_judgments_ = 1;
    uint64_t weighted_score_sum_ = 0;
    bool no_fail_ = true;
};

} // namespace maniav4
