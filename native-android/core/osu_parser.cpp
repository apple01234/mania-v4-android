#include "osu_parser.hpp"

#include <algorithm>
#include <cmath>
#include <cstdlib>
#include <sstream>
#include <string>

namespace maniav4 {

namespace {

std::string trim(std::string_view sv) {
    size_t start = 0;
    while (start < sv.size() && (sv[start] == ' ' || sv[start] == '\t' || sv[start] == '\r' || sv[start] == '\n')) {
        ++start;
    }
    size_t end = sv.size();
    while (end > start && (sv[end - 1] == ' ' || sv[end - 1] == '\t' || sv[end - 1] == '\r' || sv[end - 1] == '\n')) {
        --end;
    }
    return std::string(sv.substr(start, end - start));
}

std::vector<std::string> split(const std::string& s, char delim) {
    std::vector<std::string> out;
    size_t pos = 0;
    while (pos <= s.size()) {
        size_t next = s.find(delim, pos);
        if (next == std::string::npos) {
            out.emplace_back(s.substr(pos));
            break;
        }
        out.emplace_back(s.substr(pos, next - pos));
        pos = next + 1;
    }
    return out;
}

struct TimingSection {
    float time_ms = 0.0f;
    float bpm = 140.0f;
};

} // namespace

std::optional<Chart> parse_osu_beatmap(std::string_view content) {
    // Strip UTF-8 BOM if present
    if (content.size() >= 3 &&
        static_cast<unsigned char>(content[0]) == 0xEF &&
        static_cast<unsigned char>(content[1]) == 0xBB &&
        static_cast<unsigned char>(content[2]) == 0xBF) {
        content.remove_prefix(3);
    }

    Chart chart;
    chart.title = "Untitled 4K";
    chart.artist = "Unknown";
    chart.version = "4K";

    std::string section;
    std::vector<TimingSection> timing_sections;
    uint32_t note_id = 1;

    std::istringstream stream{std::string(content)};
    std::string raw_line;

    while (std::getline(stream, raw_line)) {
        std::string line = trim(raw_line);
        if (line.empty() || line.rfind("//", 0) == 0) continue;

        if (line.front() == '[' && line.back() == ']') {
            section = line.substr(1, line.size() - 2);
            continue;
        }

        if (section == "General" || section == "Metadata" || section == "Difficulty") {
            const auto colon = line.find(':');
            if (colon == std::string::npos) continue;
            const std::string key = trim(std::string_view(line).substr(0, colon));
            const std::string val = trim(std::string_view(line).substr(colon + 1));

            if (section == "General") {
                if (key == "AudioFilename") chart.audio_filename = val;
            } else if (section == "Metadata") {
                if (key == "Title" && !val.empty()) chart.title = val;
                if (key == "TitleUnicode" && !val.empty()) chart.title = val;
                if (key == "Artist" && !val.empty()) chart.artist = val;
                if (key == "ArtistUnicode" && !val.empty()) chart.artist = val;
                if (key == "Version" && !val.empty()) chart.version = val;
            } else if (section == "Difficulty") {
                if (key == "OverallDifficulty") {
                    const float od = std::strtof(val.c_str(), nullptr);
                    if (std::isfinite(od)) chart.od = std::clamp(od, 0.0f, 10.0f);
                }
                if (key == "HPDrainRate") {
                    const float hp = std::strtof(val.c_str(), nullptr);
                    if (std::isfinite(hp)) chart.hp = std::clamp(hp, 0.0f, 10.0f);
                }
            }
        } else if (section == "TimingPoints") {
            auto parts = split(line, ',');
            if (parts.size() >= 2) {
                const float tp_time = std::strtof(parts[0].c_str(), nullptr);
                const float beat_len = std::strtof(parts[1].c_str(), nullptr);
                const int uninherited = parts.size() >= 7 ? std::atoi(parts[6].c_str()) : 1;
                if (std::isfinite(beat_len) && beat_len > 10.0f && beat_len < 10000.0f && uninherited != 0) {
                    const float bpm = std::clamp(60000.0f / beat_len, 40.0f, 400.0f);
                    timing_sections.push_back(TimingSection{std::isfinite(tp_time) ? tp_time : 0.0f, bpm});
                }
            }
        } else if (section == "HitObjects") {
            auto parts = split(line, ',');
            if (parts.size() < 4) continue;
            const float x = std::strtof(parts[0].c_str(), nullptr);
            const float raw_time = std::strtof(parts[2].c_str(), nullptr);
            if (!std::isfinite(x) || !std::isfinite(raw_time)) continue;
            const int32_t time_ms = std::max<int32_t>(0, static_cast<int32_t>(std::lround(raw_time)));
            const int type = std::atoi(parts[3].c_str());

            const int lane_raw = static_cast<int>(std::floor((x * 4.0f) / 512.0f));
            const uint8_t lane = static_cast<uint8_t>(std::clamp(lane_raw, 0, 3));

            const bool is_hold_flag = (type & 128) != 0;
            int32_t end_ms = time_ms;
            if (is_hold_flag && parts.size() >= 6) {
                const auto extra = split(parts[5], ':');
                if (!extra.empty()) {
                    const float raw_end = std::strtof(extra[0].c_str(), nullptr);
                    if (std::isfinite(raw_end)) {
                        const int32_t parsed_end = static_cast<int32_t>(std::lround(raw_end));
                        if (parsed_end > time_ms + 30) {
                            end_ms = parsed_end;
                        }
                    }
                }
            }

            chart.notes.push_back(Note{
                note_id++,
                lane,
                time_ms,
                end_ms,
                end_ms > time_ms,
                NoteState::Pending
            });
        }
    }

    if (chart.notes.empty()) {
        return std::nullopt;
    }

    std::sort(chart.notes.begin(), chart.notes.end(), [](const Note& a, const Note& b) {
        if (a.time_ms != b.time_ms) return a.time_ms < b.time_ms;
        return a.lane < b.lane;
    });

    // Deduplicate overlapping notes on the same lane/timestamp (when converting 5K-7K -> 4K)
    std::vector<Note> deduped;
    deduped.reserve(chart.notes.size());
    for (const auto& n : chart.notes) {
        if (!deduped.empty() &&
            deduped.back().lane == n.lane &&
            std::abs(deduped.back().time_ms - n.time_ms) <= 2) {
            if (n.is_hold && !deduped.back().is_hold) {
                deduped.back() = n;
            }
            continue;
        }
        deduped.push_back(n);
    }
    chart.notes = std::move(deduped);

    int32_t last_end = 0;
    for (const auto& n : chart.notes) {
        last_end = std::max(last_end, n.end_ms);
    }
    chart.duration_ms = last_end + 2200;

    // Pick dominant BPM across multi-BPM charts by longest section duration
    if (!timing_sections.empty()) {
        std::sort(timing_sections.begin(), timing_sections.end(),
                  [](const TimingSection& a, const TimingSection& b) { return a.time_ms < b.time_ms; });
        float best_bpm = timing_sections[0].bpm;
        float best_span = -1.0f;
        for (size_t i = 0; i < timing_sections.size(); ++i) {
            const float next_t = (i + 1 < timing_sections.size())
                ? timing_sections[i + 1].time_ms
                : static_cast<float>(last_end);
            const float span = std::max(0.0f, next_t - timing_sections[i].time_ms);
            if (span > best_span) {
                best_span = span;
                best_bpm = timing_sections[i].bpm;
            }
        }
        chart.bpm = best_bpm;
    }

    return chart;
}

} // namespace maniav4
