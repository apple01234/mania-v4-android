#include "mania_engine.hpp"
#include "osu_parser.hpp"

#include <cassert>
#include <cmath>
#include <iostream>

int main() {
    using namespace maniav4;

    const char* sample_osu = R"(osu file format v14

[General]
AudioFilename: audio.ogg
Mode: 3

[Metadata]
Title: Starlight 4K Test
Artist: V4 Lab
Version: Hard 4K

[Difficulty]
CircleSize:4
OverallDifficulty:8
HPDrainRate:7

[TimingPoints]
0,375,4,1,0,100,1,0

[HitObjects]
64,192,1000,1,0,0:0:0:0:
192,192,1500,1,0,0:0:0:0:
320,192,2000,128,0,2600:0:0:0:0:
448,192,3000,1,0,0:0:0:0:
)";

    auto parsed = parse_osu_beatmap(sample_osu);
    assert(parsed.has_value());
    assert(parsed->title == "Starlight 4K Test");
    assert(std::fabs(parsed->bpm - 160.0f) < 0.1f);
    assert(parsed->notes.size() == 4);
    assert(parsed->notes[0].lane == 0 && !parsed->notes[0].is_hold);
    assert(parsed->notes[1].lane == 1 && !parsed->notes[1].is_hold);
    assert(parsed->notes[2].lane == 2 && parsed->notes[2].is_hold && parsed->notes[2].end_ms == 2600);
    assert(parsed->notes[3].lane == 3 && !parsed->notes[3].is_hold);

    ManiaEngine engine(*parsed, true);

    // Hit note 0 within MAX window (+8ms)
    assert(engine.press_lane(0, 1008.0f));
    assert(engine.stats().counts[static_cast<size_t>(Judgment::MAX)] == 1);
    assert(engine.stats().combo == 1);

    // Hit note 1 within 300 window (+30ms on OD 8 -> w300 = 40ms)
    assert(engine.press_lane(1, 1530.0f));
    assert(engine.stats().counts[static_cast<size_t>(Judgment::W300)] == 1);
    assert(engine.stats().combo == 2);

    // Hit LN head on lane 2 at exact time, release tail at +15ms (MAX)
    assert(engine.press_lane(2, 2000.0f));
    engine.update(2300.0f, 0.016f);
    assert(engine.release_lane(2, 2615.0f));
    assert(engine.stats().combo == 4);

    // Miss note 3 by advancing past miss window
    engine.update(3400.0f, 0.016f);
    assert(engine.stats().counts[static_cast<size_t>(Judgment::MISS)] == 1);
    assert(engine.stats().combo == 0);
    assert(engine.stats().max_combo == 4);

    // Advance to song end
    engine.update(static_cast<float>(parsed->duration_ms) + 10.0f, 0.016f);
    assert(engine.stats().finished);

    std::cout << "C++20 ManiaEngine & OsuParser tests PASSED! Score="
              << engine.stats().score << " Acc=" << engine.stats().accuracy << "%\n";
    return 0;
}
