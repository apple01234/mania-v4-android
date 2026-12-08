#include "mania_engine.hpp"
#include "osu_parser.hpp"

#include <cassert>
#include <cmath>
#include <cstring>
#include <iostream>

int main() {
    using namespace maniav4;

    const char* sample_osu = R"(osu file format v14

[General]
AudioFilename: audio.ogg
Mode: 3

[Metadata]
Title: Practice 4K Test
Artist: 4K Pack
Version: Hard 4K

[Difficulty]
CircleSize:4
OverallDifficulty:8
HPDrainRate:7

[TimingPoints]
0,500,4,1,0,100,1,0
500,375,4,1,0,100,1,0

[HitObjects]
64,192,1000,1,0,0:0:0:0:
192,192,1500,1,0,0:0:0:0:
320,192,2000,128,0,2600:0:0:0:
448,192,3000,1,0,0:0:0:0:
)";

    auto parsed = parse_osu_beatmap(sample_osu);
    assert(parsed.has_value());
    assert(parsed->title == "Practice 4K Test");
    // Dominant BPM should be 160 BPM (from 500ms..3000ms) rather than 120 BPM intro
    assert(std::fabs(parsed->bpm - 160.0f) < 0.1f);
    assert(parsed->notes.size() == 4);
    assert(parsed->notes[0].lane == 0 && !parsed->notes[0].is_hold);
    assert(parsed->notes[1].lane == 1 && !parsed->notes[1].is_hold);
    assert(parsed->notes[2].lane == 2 && parsed->notes[2].is_hold && parsed->notes[2].end_ms == 2600);
    assert(parsed->notes[3].lane == 3 && !parsed->notes[3].is_hold);

    ManiaEngine engine(*parsed, true, false);
    int hit_cb_count = 0;
    engine.set_hit_callback([&](uint8_t, Judgment, bool) { ++hit_cb_count; });

    // Hit note 0 within MAX window (+8ms)
    assert(engine.press_lane(0, 1008.0f));
    assert(engine.stats().counts[static_cast<size_t>(Judgment::MAX)] == 1);
    assert(engine.stats().combo == 1);
    assert(engine.stats().hit_error_count == 1);

    // Hit note 1 within 300 window (+30ms on OD 8 -> w300 = 40ms)
    assert(engine.press_lane(1, 1530.0f));
    assert(engine.stats().counts[static_cast<size_t>(Judgment::W300)] == 1);
    assert(engine.stats().combo == 2);
    assert(engine.stats().late_count == 1);
    assert(engine.stats().early_count == 0);

    // Hit LN head on lane 2 at exact time, release tail at +15ms (MAX)
    assert(engine.press_lane(2, 2000.0f));
    engine.update(2300.0f, 0.016f);
    assert(engine.release_lane(2, 2615.0f));
    assert(engine.stats().combo == 4);
    // Full-song mean offset = (8 + 30 + 0 + 15) / 4 = 13.25 ms
    assert(std::fabs(engine.stats().mean_offset_ms - 13.25f) < 0.05f);

    // Miss note 3 by advancing past miss window
    engine.update(3400.0f, 0.016f);
    assert(engine.stats().counts[static_cast<size_t>(Judgment::MISS)] == 1);
    assert(engine.stats().combo == 0);
    assert(engine.stats().max_combo == 4);
    assert(hit_cb_count == 5);

    // Advance to song end
    engine.update(static_cast<float>(parsed->duration_ms) + 10.0f, 0.016f);
    assert(engine.stats().finished);

    // Test simultaneous 4-key chord via press_lanes_mask + Mirror mode
    const char* chord_osu = R"(osu file format v14
[Metadata]
Title: 4K Chord Test
[Difficulty]
OverallDifficulty:8
[HitObjects]
64,192,1000,1,0,0:0:0:0:
192,192,1000,1,0,0:0:0:0:
320,192,1000,1,0,0:0:0:0:
448,192,1000,1,0,0:0:0:0:
64,192,1500,1,0,0:0:0:0:
)";
    auto chord_parsed = parse_osu_beatmap(chord_osu);
    assert(chord_parsed.has_value());
    ManiaEngine chord_eng(*chord_parsed, true, false, true); // mirror = true
    assert(chord_eng.is_mirror());
    uint8_t hit_mask = chord_eng.press_lanes_mask(0x0Fu, 1002.0f);
    assert(hit_mask == 0x0Fu);
    assert(chord_eng.stats().combo == 4);
    // Mirrored lane 0 -> lane 3 for note at 1500ms
    assert(chord_eng.press_lane(3, 1500.0f));
    assert(chord_eng.stats().combo == 5);
    assert(std::strcmp(chord_eng.stats().grade(), "SS") == 0);
    assert(chord_eng.stats().is_full_combo());

    // Verify all 3 built-in tracks + AUTO play achieves 1,000,000 score & 100% accuracy
    for (uint8_t track = 0; track < 3; ++track) {
        auto chart = ManiaEngine::create_builtin_chart(track);
        assert(!chart.notes.empty());
        ManiaEngine auto_eng(chart, true, true);
        for (float t = 0.0f; t <= static_cast<float>(chart.duration_ms) + 20.0f; t += 4.0f) {
            auto_eng.update(t, 0.004f);
        }
        assert(auto_eng.stats().finished);
        assert(auto_eng.stats().score == 1000000);
        assert(std::fabs(auto_eng.stats().accuracy - 100.0f) < 0.01f);
        assert(auto_eng.stats().counts[static_cast<size_t>(Judgment::MISS)] == 0);
    }

    // Verify UTF-8 BOM, negative timestamp clamping, malformed LN & 7K->4K dedupe
    const std::string bom_osu = std::string("\xEF\xBB\xBF") +
        "osu file format v14\n[Metadata]\nTitle: BOM Map\n[HitObjects]\n"
        "32,192,-50,128,0,10:0:0:0:\n80,192,1000,1,0,0:0:0:0:\n90,192,1000,1,0,0:0:0:0:\n";
    auto bom_parsed = parse_osu_beatmap(bom_osu);
    assert(bom_parsed.has_value());
    assert(bom_parsed->title == "BOM Map");
    assert(bom_parsed->notes.size() == 2);
    assert(bom_parsed->notes[0].time_ms == 0 && !bom_parsed->notes[0].is_hold);

    std::cout << "C++20 ManiaEngine v2.0 (Simultaneous 4K Chord + Mirror + Full Mean Offset + Multi-BPM + Practice Tracks) PASSED! Score="
              << engine.stats().score << " Acc=" << engine.stats().accuracy << "%\n";
    return 0;
}
