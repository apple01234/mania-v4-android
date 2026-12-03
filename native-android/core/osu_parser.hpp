#pragma once

#include "mania_engine.hpp"
#include <optional>
#include <string_view>

namespace maniav4 {

/**
 * Lightweight zero-dependency .osu (v14) beatmap parser for 4K Mania.
 * Maps hit object X coordinates with floor(x * 4 / 512) clamped to 0..3.
 */
std::optional<Chart> parse_osu_beatmap(std::string_view content);

} // namespace maniav4
