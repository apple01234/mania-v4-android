cmake_minimum_required(VERSION 3.22.1)
project(maniav4 LANGUAGES C CXX)

set(CMAKE_CXX_STANDARD 20)
set(CMAKE_CXX_STANDARD_REQUIRED ON)

set(CORE_DIR "${CMAKE_CURRENT_SOURCE_DIR}/../../../../core")

add_library(maniav4 SHARED
    android_main.cpp
    ${CORE_DIR}/mania_engine.cpp
    ${CORE_DIR}/osu_parser.cpp
)

target_include_directories(maniav4 PRIVATE
    ${CORE_DIR}
)

target_compile_options(maniav4 PRIVATE
    -O3
    -ffast-math
    -fvisibility=hidden
    -Wall
    -Wextra
)

set(CMAKE_SHARED_LINKER_FLAGS "${CMAKE_SHARED_LINKER_FLAGS} -Wl,--gc-sections")

target_link_libraries(maniav4
    GLESv2
    aaudio
    log
)
