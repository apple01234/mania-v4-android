#include "mania_engine.hpp"

#include <algorithm>
#include <cmath>

namespace maniav4 {

namespace {
constexpr std::array<uint32_t, 6> kAccuracyWeights = {300, 300, 200, 100, 50, 0};
constexpr std::array<uint32_t, 6> kScoreWeights = {320, 300, 200, 100, 50, 0};
constexpr std::array<float, 6> kHpDelta = {2.2f, 1.6f, 0.6f, -1.8f, -4.5f, -8.5f};
} // namespace

ManiaEngine::ManiaEngine(Chart chart, bool no_fail, bool auto_play, bool mirror)
    : chart_(std::move(chart)),
      windows_(compute_windows(chart_.od)),
      no_fail_(no_fail),
      auto_play_(auto_play),
      mirror_(mirror) {
    uint32_t expected = 0;
    for (auto& n : chart_.notes) {
        n.state = NoteState::Pending;
        if (mirror_) {
            n.lane = static_cast<uint8_t>(3u - (n.lane & 3u));
        }
        if (n.end_ms < n.time_ms) {
            n.end_ms = n.time_ms;
            n.is_hold = false;
        }
        expected += n.is_hold ? 2u : 1u;
    }
    if (mirror_) {
        std::sort(chart_.notes.begin(), chart_.notes.end(), [](const Note& a, const Note& b) {
            if (a.time_ms != b.time_ms) return a.time_ms < b.time_ms;
            return a.lane < b.lane;
        });
    }
    total_expected_judgments_ = std::max(1u, expected);
}

HitWindows ManiaEngine::compute_windows(float od) noexcept {
    const float c = std::clamp(od, 0.0f, 10.0f);
    HitWindows w;
    w.max_ms = 16.5f;
    w.w300_ms = 64.0f - 3.0f * c;
    w.w200_ms = 97.0f - 3.0f * c;
    w.w100_ms = 127.0f - 3.0f * c;
    w.w50_ms = 151.0f - 3.0f * c;
    w.miss_ms = 188.0f - 3.0f * c;
    return w;
}

Judgment ManiaEngine::classify_delta(float abs_delta_ms, const HitWindows& w) noexcept {
    if (abs_delta_ms <= w.max_ms) return Judgment::MAX;
    if (abs_delta_ms <= w.w300_ms) return Judgment::W300;
    if (abs_delta_ms <= w.w200_ms) return Judgment::W200;
    if (abs_delta_ms <= w.w100_ms) return Judgment::W100;
    if (abs_delta_ms <= w.w50_ms) return Judgment::W50;
    return Judgment::MISS;
}

bool ManiaEngine::press_lane(uint8_t lane, float song_time_ms) noexcept {
    if (lane >= 4 || stats_.finished || stats_.failed) return false;
    lanes_[lane].pressed = true;
    lanes_[lane].press_anim = 1.0f;
    if (auto_play_) return false;

    Note* target = nullptr;
    for (size_t i = first_active_idx_; i < chart_.notes.size(); ++i) {
        auto& note = chart_.notes[i];
        if (note.lane != lane || note.state != NoteState::Pending) continue;
        const float delta = song_time_ms - static_cast<float>(note.time_ms);
        if (delta < -windows_.miss_ms) break;
        if (std::fabs(delta) <= windows_.miss_ms) {
            target = &note;
            break;
        }
    }

    if (!target) return false;

    const float delta = song_time_ms - static_cast<float>(target->time_ms);
    const Judgment j = classify_delta(std::fabs(delta), windows_);

    if (j == Judgment::MISS) {
        target->state = NoteState::Missed;
        record_judgment(Judgment::MISS, delta, song_time_ms, lane, false);
        if (target->is_hold) {
            record_judgment(Judgment::MISS, delta, song_time_ms, lane, true);
        }
        return false;
    }

    target->state = target->is_hold ? NoteState::Holding : NoteState::Completed;
    record_judgment(j, delta, song_time_ms, lane, false);
    return true;
}

uint8_t ManiaEngine::press_lanes_mask(uint8_t lane_mask, float song_time_ms) noexcept {
    uint8_t hits = 0;
    for (uint8_t lane = 0; lane < 4; ++lane) {
        if ((lane_mask & (1u << lane)) != 0u) {
            if (press_lane(lane, song_time_ms)) {
                hits |= static_cast<uint8_t>(1u << lane);
            }
        }
    }
    return hits;
}

bool ManiaEngine::release_lane(uint8_t lane, float song_time_ms) noexcept {
    if (lane >= 4) return false;
    lanes_[lane].pressed = false;
    if (auto_play_ || stats_.finished || stats_.failed) return false;

    for (size_t i = first_active_idx_; i < chart_.notes.size(); ++i) {
        auto& note = chart_.notes[i];
        if (note.lane == lane && note.state == NoteState::Holding) {
            const float delta = song_time_ms - static_cast<float>(note.end_ms);
            // osu!mania 1.5x LN tail release leniency
            const Judgment j = classify_delta(std::fabs(delta) / 1.5f, windows_);
            note.state = (j == Judgment::MISS) ? NoteState::Missed : NoteState::Completed;
            record_judgment(j, delta, song_time_ms, lane, true);
            return j != Judgment::MISS;
        }
    }
    return false;
}

uint8_t ManiaEngine::release_lanes_mask(uint8_t lane_mask, float song_time_ms) noexcept {
    uint8_t released = 0;
    for (uint8_t lane = 0; lane < 4; ++lane) {
        if ((lane_mask & (1u << lane)) != 0u) {
            if (release_lane(lane, song_time_ms)) {
                released |= static_cast<uint8_t>(1u << lane);
            }
        }
    }
    return released;
}

void ManiaEngine::update(float song_time_ms, float dt_sec) noexcept {
    for (auto& l : lanes_) {
        l.flash_alpha = std::max(0.0f, l.flash_alpha - dt_sec * 5.8f);
        if (l.pressed) {
            l.press_anim = std::min(1.0f, l.press_anim + dt_sec * 18.0f);
        } else {
            l.press_anim = std::max(0.0f, l.press_anim - dt_sec * 14.0f);
        }
        if (auto_play_) {
            l.pressed = false;
        }
    }

    if (stats_.finished || stats_.failed) return;

    for (size_t i = first_active_idx_; i < chart_.notes.size(); ++i) {
        auto& note = chart_.notes[i];
        if (note.state == NoteState::Completed) continue;

        // Early break once well into the future
        if (note.state == NoteState::Pending &&
            static_cast<float>(note.time_ms) > song_time_ms + 320.0f) {
            break;
        }

        if (auto_play_) {
            if (note.state == NoteState::Pending && song_time_ms >= static_cast<float>(note.time_ms)) {
                lanes_[note.lane].pressed = true;
                lanes_[note.lane].press_anim = 1.0f;
                note.state = note.is_hold ? NoteState::Holding : NoteState::Completed;
                record_judgment(Judgment::MAX, 0.0f, song_time_ms, note.lane, false);
            } else if (note.state == NoteState::Holding) {
                lanes_[note.lane].pressed = true;
                lanes_[note.lane].press_anim = 1.0f;
                lanes_[note.lane].flash_alpha = std::max(lanes_[note.lane].flash_alpha, 0.65f);
                if (song_time_ms >= static_cast<float>(note.end_ms)) {
                    note.state = NoteState::Completed;
                    lanes_[note.lane].pressed = false;
                    record_judgment(Judgment::MAX, 0.0f, song_time_ms, note.lane, true);
                }
            }
            continue;
        }

        if (note.state == NoteState::Pending) {
            if (song_time_ms - static_cast<float>(note.time_ms) > windows_.miss_ms) {
                note.state = NoteState::Missed;
                record_judgment(Judgment::MISS, windows_.miss_ms, song_time_ms, note.lane, false);
                if (note.is_hold) {
                    record_judgment(Judgment::MISS, windows_.miss_ms, song_time_ms, note.lane, true);
                }
            }
        } else if (note.state == NoteState::Holding) {
            lanes_[note.lane].flash_alpha = std::max(lanes_[note.lane].flash_alpha, 0.52f);
            if (song_time_ms - static_cast<float>(note.end_ms) > windows_.miss_ms * 1.5f) {
                note.state = NoteState::Completed;
                record_judgment(Judgment::W100, windows_.w100_ms, song_time_ms, note.lane, true);
            }
        }
    }

    // Advance O(visible) cursor past finished/expired notes
    while (first_active_idx_ < chart_.notes.size()) {
        const auto& n = chart_.notes[first_active_idx_];
        if (n.state == NoteState::Completed ||
            (n.state == NoteState::Missed && song_time_ms - static_cast<float>(n.end_ms) > 300.0f)) {
            ++first_active_idx_;
        } else {
            break;
        }
    }

    if (song_time_ms >= static_cast<float>(chart_.duration_ms)) {
        stats_.finished = true;
    }
}

void ManiaEngine::record_judgment(
    Judgment j, float delta_ms, float song_time_ms, uint8_t lane, bool is_release) noexcept {
    const auto idx = static_cast<size_t>(j);
    stats_.counts[idx]++;
    weighted_score_sum_ += kScoreWeights[idx];

    if (j == Judgment::MISS) {
        stats_.combo = 0;
    } else {
        stats_.combo++;
        if (stats_.combo > stats_.max_combo) {
            stats_.max_combo = stats_.combo;
        }
        lanes_[lane].flash_alpha = 1.0f;
    }
    lanes_[lane].last_judgment = j;

    stats_.hp = std::clamp(stats_.hp + kHpDelta[idx], 0.0f, 100.0f);
    if (stats_.hp <= 0.0f && !no_fail_ && !auto_play_) {
        stats_.failed = true;
    }

    stats_.last_judgment = j;
    stats_.has_judgment = true;
    stats_.last_judgment_ms = static_cast<int32_t>(song_time_ms);
    stats_.last_delta_ms = delta_ms;

    if (j != Judgment::MISS) {
        stats_.total_offset_ms += static_cast<double>(delta_ms);
        stats_.offset_sample_count++;
        stats_.mean_offset_ms = static_cast<float>(
            stats_.total_offset_ms / static_cast<double>(stats_.offset_sample_count));

        if (j != Judgment::MAX) {
            if (delta_ms < 0.0f) stats_.early_count++;
            else if (delta_ms > 0.0f) stats_.late_count++;
        }

        stats_.hit_errors[stats_.hit_error_cursor] =
            HitErrorSample{delta_ms, j, static_cast<int32_t>(song_time_ms)};
        stats_.hit_error_cursor = (stats_.hit_error_cursor + 1) % EngineStats::kMaxHitErrors;
        if (stats_.hit_error_count < EngineStats::kMaxHitErrors) {
            stats_.hit_error_count++;
        }
    }

    recompute_score_and_accuracy();

    if (on_hit_) {
        on_hit_(lane, j, is_release);
    }
}

void ManiaEngine::recompute_score_and_accuracy() noexcept {
    uint64_t judged = 0;
    uint64_t acc_sum = 0;
    for (size_t i = 0; i < 6; ++i) {
        judged += stats_.counts[i];
        acc_sum += static_cast<uint64_t>(stats_.counts[i]) * kAccuracyWeights[i];
    }
    stats_.accuracy = (judged == 0)
        ? 100.0f
        : (static_cast<float>(acc_sum) / static_cast<float>(judged * 300u)) * 100.0f;

    const double max_possible = static_cast<double>(total_expected_judgments_) * 320.0;
    stats_.score = static_cast<uint32_t>(
        std::llround((static_cast<double>(weighted_score_sum_) / max_possible) * 1000000.0));
}

Chart ManiaEngine::create_builtin_chart(uint8_t track_index) {
    Chart c;
    uint32_t id = 1;
    const float lead_in = 1800.0f;

    if (track_index == 1) {
        c.title = "Jumpstream Drill";
        c.artist = "4K Practice Pack";
        c.version = "Hard 4K";
        c.bpm = 164.0f;
        c.od = 8.0f;
        c.hp = 7.0f;
        c.synth_seed = 2;

        const float beat_ms = 60000.0f / c.bpm;
        constexpr std::array<uint8_t, 16> seq = {0, 2, 1, 3, 2, 0, 3, 1, 0, 1, 3, 2, 1, 3, 2, 0};
        for (int bar = 0; bar < 16; ++bar) {
            for (int step = 0; step < 8; ++step) {
                const float beat = static_cast<float>(bar * 4) + static_cast<float>(step) * 0.5f;
                const int32_t t = static_cast<int32_t>(std::lround(lead_in + beat * beat_ms));
                const uint8_t lane = seq[(bar * 8 + step) % seq.size()];
                const bool make_hold = (step == 0 && (bar % 2 == 1));
                const int32_t end_t = make_hold ? t + static_cast<int32_t>(beat_ms * 1.0f) : t;
                c.notes.push_back(Note{id++, lane, t, end_t, make_hold, NoteState::Pending});

                if (step == 4 || (step == 0 && bar >= 8)) {
                    const uint8_t pair_lane = static_cast<uint8_t>((lane + 2) % 4);
                    c.notes.push_back(Note{id++, pair_lane, t, t, false, NoteState::Pending});
                }
            }
        }
    } else if (track_index == 2) {
        c.title = "Chordjack Study";
        c.artist = "4K Practice Pack";
        c.version = "Insane 4K";
        c.bpm = 196.0f;
        c.od = 8.5f;
        c.hp = 7.5f;
        c.synth_seed = 3;

        const float beat_ms = 60000.0f / c.bpm;
        constexpr std::array<uint8_t, 16> stream = {0, 1, 2, 3, 2, 1, 0, 2, 3, 1, 2, 0, 3, 2, 1, 0};
        for (int bar = 0; bar < 16; ++bar) {
            const bool burst_bar = (bar >= 4 && bar % 2 == 0);
            const int subdiv = burst_bar ? 16 : 8;
            for (int step = 0; step < subdiv; ++step) {
                const float beat = static_cast<float>(bar * 4) + (static_cast<float>(step) * 4.0f) / static_cast<float>(subdiv);
                const int32_t t = static_cast<int32_t>(std::lround(lead_in + beat * beat_ms));
                const uint8_t lane = stream[(bar * 7 + step) % stream.size()];
                const bool make_hold = (!burst_bar && step == 6);
                const int32_t end_t = make_hold ? t + static_cast<int32_t>(beat_ms * 0.75f) : t;
                c.notes.push_back(Note{id++, lane, t, end_t, make_hold, NoteState::Pending});

                if (step == 0) {
                    const uint8_t pair = static_cast<uint8_t>((lane + 3) % 4);
                    c.notes.push_back(Note{id++, pair, t, t, false, NoteState::Pending});
                }
            }
        }
    } else {
        c.title = "4K Warmup";
        c.artist = "4K Practice Pack";
        c.version = "Normal 4K";
        c.bpm = 136.0f;
        c.od = 7.5f;
        c.hp = 6.5f;
        c.synth_seed = 1;

        const float beat_ms = 60000.0f / c.bpm;
        constexpr std::array<uint8_t, 16> stair = {0, 1, 2, 3, 2, 1, 0, 1, 3, 2, 1, 0, 1, 2, 3, 2};
        for (int bar = 0; bar < 16; ++bar) {
            for (int step = 0; step < 8; ++step) {
                const float beat = static_cast<float>(bar * 4) + static_cast<float>(step) * 0.5f;
                const int32_t t = static_cast<int32_t>(std::lround(lead_in + beat * beat_ms));
                const uint8_t lane = stair[(bar * 8 + step) % stair.size()];
                const bool make_hold = (step == 6);
                const int32_t end_t = make_hold ? t + static_cast<int32_t>(beat_ms * 0.75f) : t;
                c.notes.push_back(Note{id++, lane, t, end_t, make_hold, NoteState::Pending});
            }
        }
    }

    std::sort(c.notes.begin(), c.notes.end(), [](const Note& a, const Note& b) {
        if (a.time_ms != b.time_ms) return a.time_ms < b.time_ms;
        return a.lane < b.lane;
    });
    c.duration_ms = c.notes.empty() ? 5000 : (c.notes.back().end_ms + 2400);
    return c;
}

} // namespace maniav4
