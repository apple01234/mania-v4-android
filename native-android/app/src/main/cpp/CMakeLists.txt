cmake_minimum_required(VERSION 3.22.1)
project(maniav4 LANGUAGES C CXX)

set(CMAKE_CXX_STANDARD 20)
set(CMAKE_CXX_STANDARD_REQUIRED ON)

# Android Native App Glue
add_library(native_app_glue STATIC
    ${ANDROID_NDK}/sources/android/native_app_glue/android_native_app_glue.c
)
target_include_directories(native_app_glue PUBLIC
    ${ANDROID_NDK}/sources/android/native_app_glue
)

set(CORE_DIR "${CMAKE_CURRENT_SOURCE_DIR}/../../../../core")

add_library(maniav4 SHARED
    android_main.cpp
    ${CORE_DIR}/mania_engine.cpp
    ${CORE_DIR}/osu_parser.cpp
)

target_include_directories(maniav4 PRIVATE
    ${CORE_DIR}
    ${ANDROID_NDK}/sources/android/native_app_glue
)

target_compile_options(maniav4 PRIVATE
    -O3
    -ffast-math
    -fvisibility=hidden
    -Wall
    -Wextra
)

# Prevent linker from stripping android_main entry point
set(CMAKE_SHARED_LINKER_FLAGS "${CMAKE_SHARED_LINKER_FLAGS} -u ANativeActivity_onCreate -Wl,--gc-sections")

target_link_libraries(maniav4
    native_app_glue
    GLESv3
    EGL
    aaudio
    android
    log
)
