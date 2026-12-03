#include <aaudio/AAudio.h>
#include <android/input.h>
#include <android/log.h>
#include <android_native_app_glue.h>
#include <EGL/egl.h>
#include <GLES3/gl3.h>

#include <algorithm>
#include <array>
#include <atomic>
#include <chrono>
#include <cmath>
#include <cstdint>
#include <memory>
#include <unordered_map>
#include <vector>

#include "mania_engine.hpp"

#define LOG_TAG "MANIA_V4"
#define LOGI(...) __android_log_print(ANDROID_LOG_INFO, LOG_TAG, __VA_ARGS__)
#define LOGE(...) __android_log_print(ANDROID_LOG_ERROR, LOG_TAG, __VA_ARGS__)

namespace {

// --- Ultra-low-latency AAudio Synthesizer (zero external audio library needed) ---
struct LowLatencyAudio {
    AAudioStream* stream = nullptr;
    std::atomic<float> hit_env{0.0f};
    std::atomic<float> hit_freq{1180.0f};
    float phase = 0.0f;
    float sample_rate = 48000.0f;

    static aaudio_data_callback_result_t audio_callback(
        AAudioStream* /*s*/, void* user_data, void* audio_data, int32_t num_frames) {
        auto* self = static_cast<LowLatencyAudio*>(user_data);
        auto* out = static_cast<float*>(audio_data);
        float env = self->hit_env.load(std::memory_order_relaxed);
        const float freq = self->hit_freq.load(std::memory_order_relaxed);
        const float inc = (2.0f * 3.14159265f * freq) / self->sample_rate;

        for (int32_t i = 0; i < num_frames; ++i) {
            float sample = 0.0f;
            if (env > 0.0005f) {
                sample = std::sin(self->phase) * env * 0.32f;
                self->phase += inc;
                if (self->phase > 6.2831853f) self->phase -= 6.2831853f;
                env *= 0.9965f;
            }
            out[i] = sample;
        }
        self->hit_env.store(env, std::memory_order_relaxed);
        return AAUDIO_CALLBACK_RESULT_CONTINUE;
    }

    void start() {
        AAudioStreamBuilder* builder = nullptr;
        if (AAudio_createStreamBuilder(&builder) != AAUDIO_OK) return;
        AAudioStreamBuilder_setDirection(builder, AAUDIO_DIRECTION_OUTPUT);
        AAudioStreamBuilder_setFormat(builder, AAUDIO_FORMAT_PCM_FLOAT);
        AAudioStreamBuilder_setChannelCount(builder, 1);
        AAudioStreamBuilder_setPerformanceMode(builder, AAUDIO_PERFORMANCE_MODE_LOW_LATENCY);
        AAudioStreamBuilder_setSharingMode(builder, AAUDIO_SHARING_MODE_EXCLUSIVE);
        AAudioStreamBuilder_setDataCallback(builder, audio_callback, this);

        if (AAudioStreamBuilder_openStream(builder, &stream) == AAUDIO_OK) {
            sample_rate = static_cast<float>(AAudioStream_getSampleRate(stream));
            AAudioStream_requestStart(stream);
            LOGI("AAudio low-latency stream started @ %.0f Hz", sample_rate);
        }
        AAudioStreamBuilder_delete(builder);
    }

    void trigger_hitsound(uint8_t lane, bool release) noexcept {
        hit_freq.store(release ? (760.0f + lane * 45.0f) : (1120.0f + (lane == 1 || lane == 2 ? 140.0f : 0.0f)),
                       std::memory_order_relaxed);
        hit_env.store(release ? 0.55f : 1.0f, std::memory_order_relaxed);
    }

    void stop() {
        if (stream) {
            AAudioStream_requestStop(stream);
            AAudioStream_close(stream);
            stream = nullptr;
        }
    }
};

// --- Batched OpenGL ES 3.0 2D Quad Renderer ---
struct Vertex2D {
    float x, y;
    float r, g, b, a;
};

constexpr const char* kVertShader = R"(#version 300 es
layout(location = 0) in vec2 aPos;
layout(location = 1) in vec4 aCol;
out vec4 vCol;
void main() {
    gl_Position = vec4(aPos, 0.0, 1.0);
    vCol = aCol;
}
)";

constexpr const char* kFragShader = R"(#version 300 es
precision mediump float;
in vec4 vCol;
out vec4 fragColor;
void main() {
    fragColor = vCol;
}
)";

struct NativeAppState {
    EGLDisplay display = EGL_NO_DISPLAY;
    EGLSurface surface = EGL_NO_SURFACE;
    EGLContext context = EGL_NO_CONTEXT;
    GLuint program = 0;
    GLuint vbo = 0;
    int width = 1080;
    int height = 1920;

    std::unique_ptr<maniav4::ManiaEngine> engine;
    LowLatencyAudio audio;
    std::unordered_map<int32_t, uint8_t> pointer_lanes;
    std::vector<Vertex2D> batch;
    std::chrono::steady_clock::time_point start_clock;
    std::chrono::steady_clock::time_point last_frame;
    bool running = false;

    static GLuint compile_shader(GLenum type, const char* src) {
        GLuint s = glCreateShader(type);
        glShaderSource(s, 1, &src, nullptr);
        glCompileShader(s);
        return s;
    }

    bool init_gl(ANativeWindow* window) {
        display = eglGetDisplay(EGL_DEFAULT_DISPLAY);
        eglInitialize(display, nullptr, nullptr);

        const EGLint attribs[] = {
            EGL_RENDERABLE_TYPE, EGL_OPENGL_ES3_BIT,
            EGL_SURFACE_TYPE, EGL_WINDOW_BIT,
            EGL_RED_SIZE, 8, EGL_GREEN_SIZE, 8, EGL_BLUE_SIZE, 8,
            EGL_NONE
        };
        EGLConfig config;
        EGLint num_configs = 0;
        eglChooseConfig(display, attribs, &config, 1, &num_configs);

        const EGLint ctx_attribs[] = { EGL_CONTEXT_CLIENT_VERSION, 3, EGL_NONE };
        surface = eglCreateWindowSurface(display, config, window, nullptr);
        context = eglCreateContext(display, config, EGL_NO_CONTEXT, ctx_attribs);
        if (eglMakeCurrent(display, surface, surface, context) == EGL_FALSE) {
            LOGE("eglMakeCurrent failed");
            return false;
        }
        eglQuerySurface(display, surface, EGL_WIDTH, &width);
        eglQuerySurface(display, surface, EGL_HEIGHT, &height);

        GLuint vs = compile_shader(GL_VERTEX_SHADER, kVertShader);
        GLuint fs = compile_shader(GL_FRAGMENT_SHADER, kFragShader);
        program = glCreateProgram();
        glAttachShader(program, vs);
        glAttachShader(program, fs);
        glLinkProgram(program);
        glDeleteShader(vs);
        glDeleteShader(fs);

        glGenBuffers(1, &vbo);
        glEnable(GL_BLEND);
        glBlendFunc(GL_SRC_ALPHA, GL_ONE_MINUS_SRC_ALPHA);
        batch.reserve(4096);
        return true;
    }

    void term_gl() {
        if (vbo) { glDeleteBuffers(1, &vbo); vbo = 0; }
        if (program) { glDeleteProgram(program); program = 0; }
        if (display != EGL_NO_DISPLAY) {
            eglMakeCurrent(display, EGL_NO_SURFACE, EGL_NO_SURFACE, EGL_NO_CONTEXT);
            if (context != EGL_NO_CONTEXT) eglDestroyContext(display, context);
            if (surface != EGL_NO_SURFACE) eglDestroySurface(display, surface);
            eglTerminate(display);
        }
        display = EGL_NO_DISPLAY;
        surface = EGL_NO_SURFACE;
        context = EGL_NO_CONTEXT;
    }

    void push_rect_px(float x, float y, float w, float h, float r, float g, float b, float a) {
        const float x0 = (x / static_cast<float>(width)) * 2.0f - 1.0f;
        const float x1 = ((x + w) / static_cast<float>(width)) * 2.0f - 1.0f;
        const float y0 = 1.0f - (y / static_cast<float>(height)) * 2.0f;
        const float y1 = 1.0f - ((y + h) / static_cast<float>(height)) * 2.0f;

        batch.push_back({x0, y0, r, g, b, a});
        batch.push_back({x1, y0, r, g, b, a});
        batch.push_back({x1, y1, r, g, b, a});
        batch.push_back({x0, y0, r, g, b, a});
        batch.push_back({x1, y1, r, g, b, a});
        batch.push_back({x0, y1, r, g, b, a});
    }

    float song_time_ms() const {
        const auto now = std::chrono::steady_clock::now();
        return std::chrono::duration<float, std::milli>(now - start_clock).count();
    }

    void render_frame() {
        if (display == EGL_NO_DISPLAY || !engine) return;

        const auto now = std::chrono::steady_clock::now();
        const float dt = std::clamp(std::chrono::duration<float>(now - last_frame).count(), 0.001f, 0.05f);
        last_frame = now;

        const float song_ms = song_time_ms();
        engine->update(song_ms, dt);

        // Auto-loop demo chart for continuous native testing
        if (engine->stats().finished) {
            engine = std::make_unique<maniav4::ManiaEngine>(maniav4::ManiaEngine::create_builtin_demo_chart(), true);
            start_clock = now;
        }

        glViewport(0, 0, width, height);
        glClearColor(0.027f, 0.035f, 0.071f, 1.0f);
        glClear(GL_COLOR_BUFFER_BIT);

        batch.clear();
        const float fw = static_cast<float>(width);
        const float fh = static_cast<float>(height);
        const float lane_w = fw * 0.25f;
        const float hit_y = fh * 0.83f;
        const float px_per_ms = fh / 580.0f;
        const float note_h = std::clamp(fh * 0.026f, 22.0f, 44.0f);

        // 1. 4K Lane Columns & Key Beams
        for (int lane = 0; lane < 4; ++lane) {
            const float lx = lane * lane_w;
            const bool inner = (lane == 1 || lane == 2);
            const float nr = inner ? 0.984f : 0.220f;
            const float ng = inner ? 0.443f : 0.741f;
            const float nb = inner ? 0.522f : 0.973f;

            // Lane divider
            if (lane > 0) {
                push_rect_px(lx - 1.0f, 0.0f, 2.0f, fh, 0.58f, 0.64f, 0.72f, 0.16f);
            }

            const auto& st = engine->lanes()[lane];
            if (st.pressed || st.flash_alpha > 0.02f) {
                const float alpha = st.pressed ? std::max(0.28f, st.flash_alpha * 0.45f) : st.flash_alpha * 0.35f;
                push_rect_px(lx + 2.0f, hit_y - fh * 0.36f, lane_w - 4.0f, fh * 0.36f, nr, ng, nb, alpha);
            }

            // Bottom touch receptor pad
            const float pad_alpha = st.pressed ? 0.42f : 0.14f;
            push_rect_px(lx + 4.0f, hit_y + 8.0f, lane_w - 8.0f, fh - hit_y - 16.0f, nr, ng, nb, pad_alpha);
        }

        // 2. Judgment Line (Gold)
        push_rect_px(0.0f, hit_y - 3.0f, fw, 6.0f, 0.988f, 0.827f, 0.302f, 0.92f);

        // 3. Notes & Hold Bodies
        const float pad_x = lane_w * 0.08f;
        const float note_w = lane_w - pad_x * 2.0f;
        for (const auto& n : engine->chart().notes) {
            if (n.state == maniav4::NoteState::Completed) continue;
            if (n.state == maniav4::NoteState::Missed && song_ms - static_cast<float>(n.end_ms) > 260.0f) continue;

            const float head_t = (n.state == maniav4::NoteState::Holding)
                ? std::max(song_ms, static_cast<float>(n.time_ms))
                : static_cast<float>(n.time_ms);
            const float head_y = hit_y - (head_t - song_ms) * px_per_ms;
            const float tail_y = hit_y - (static_cast<float>(n.end_ms) - song_ms) * px_per_ms;
            if (std::max(head_y, tail_y) < -60.0f || std::min(head_y, tail_y) > fh + 60.0f) continue;

            const bool inner = (n.lane == 1 || n.lane == 2);
            const float nr = inner ? 0.984f : 0.220f;
            const float ng = inner ? 0.443f : 0.741f;
            const float nb = inner ? 0.522f : 0.973f;
            const float alpha = (n.state == maniav4::NoteState::Missed) ? 0.30f : 1.0f;
            const float x = n.lane * lane_w + pad_x;

            if (n.is_hold) {
                const float top = std::min(head_y, tail_y);
                const float bh = std::abs(head_y - tail_y);
                push_rect_px(x + note_w * 0.14f, top, note_w * 0.72f, bh, nr, ng, nb, 0.38f * alpha);
            }
            push_rect_px(x, head_y - note_h * 0.5f, note_w, note_h, nr, ng, nb, alpha);
        }

        // 4. Top HP Bar
        const float hp_pct = engine->stats().hp / 100.0f;
        push_rect_px(24.0f, 36.0f, (fw - 48.0f), 12.0f, 0.15f, 0.20f, 0.32f, 0.85f);
        push_rect_px(24.0f, 36.0f, (fw - 48.0f) * hp_pct, 12.0f, 0.220f, 0.741f, 0.973f, 0.95f);

        // Flush single draw call
        if (!batch.empty()) {
            glUseProgram(program);
            glBindBuffer(GL_ARRAY_BUFFER, vbo);
            glBufferData(GL_ARRAY_BUFFER,
                         static_cast<GLsizeiptr>(batch.size() * sizeof(Vertex2D)),
                         batch.data(),
                         GL_STREAM_DRAW);
            glEnableVertexAttribArray(0);
            glVertexAttribPointer(0, 2, GL_FLOAT, GL_FALSE, sizeof(Vertex2D), reinterpret_cast<void*>(0));
            glEnableVertexAttribArray(1);
            glVertexAttribPointer(1, 4, GL_FLOAT, GL_FALSE, sizeof(Vertex2D), reinterpret_cast<void*>(2 * sizeof(float)));
            glDrawArrays(GL_TRIANGLES, 0, static_cast<GLsizei>(batch.size()));
        }

        eglSwapBuffers(display, surface);
    }
};

int32_t handle_input(android_app* app, AInputEvent* event) {
    auto* st = static_cast<NativeAppState*>(app->userData);
    if (!st || !st->engine || AInputEvent_getType(event) != AINPUT_EVENT_TYPE_MOTION) {
        return 0;
    }

    const int32_t action = AMotionEvent_getAction(event);
    const int32_t masked = action & AMOTION_EVENT_ACTION_MASK;
    const int32_t ptr_index = (action & AMOTION_EVENT_ACTION_POINTER_INDEX_MASK)
        >> AMOTION_EVENT_ACTION_POINTER_INDEX_SHIFT;
    const int32_t ptr_id = AMotionEvent_getPointerId(event, ptr_index);
    const float song_ms = st->song_time_ms();

    if (masked == AMOTION_EVENT_ACTION_DOWN || masked == AMOTION_EVENT_ACTION_POINTER_DOWN) {
        const float x = AMotionEvent_getX(event, ptr_index);
        const uint8_t lane = static_cast<uint8_t>(std::clamp(static_cast<int>((x / static_cast<float>(st->width)) * 4.0f), 0, 3));
        st->pointer_lanes[ptr_id] = lane;
        if (st->engine->press_lane(lane, song_ms)) {
            st->audio.trigger_hitsound(lane, false);
        }
        return 1;
    }

    if (masked == AMOTION_EVENT_ACTION_UP || masked == AMOTION_EVENT_ACTION_POINTER_UP || masked == AMOTION_EVENT_ACTION_CANCEL) {
        auto it = st->pointer_lanes.find(ptr_id);
        if (it != st->pointer_lanes.end()) {
            const uint8_t lane = it->second;
            st->pointer_lanes.erase(it);
            bool still_held = false;
            for (const auto& kv : st->pointer_lanes) {
                if (kv.second == lane) { still_held = true; break; }
            }
            if (!still_held && st->engine->release_lane(lane, song_ms)) {
                st->audio.trigger_hitsound(lane, true);
            }
        }
        return 1;
    }
    return 0;
}

void handle_cmd(android_app* app, int32_t cmd) {
    auto* st = static_cast<NativeAppState*>(app->userData);
    switch (cmd) {
        case APP_CMD_INIT_WINDOW:
            if (app->window) {
                st->init_gl(app->window);
                st->engine = std::make_unique<maniav4::ManiaEngine>(maniav4::ManiaEngine::create_builtin_demo_chart(), true);
                st->start_clock = std::chrono::steady_clock::now();
                st->last_frame = st->start_clock;
                st->audio.start();
                st->running = true;
            }
            break;
        case APP_CMD_TERM_WINDOW:
            st->running = false;
            st->audio.stop();
            st->term_gl();
            break;
        default:
            break;
    }
}

} // namespace

extern "C" void android_main(android_app* app) {
    NativeAppState state;
    app->userData = &state;
    app->onAppCmd = handle_cmd;
    app->onInputEvent = handle_input;

    while (true) {
        int events = 0;
        android_poll_source* source = nullptr;
        const int timeout = state.running ? 0 : -1;
        while (ALooper_pollOnce(timeout, nullptr, &events, reinterpret_cast<void**>(&source)) >= 0) {
            if (source) source->process(app, source);
            if (app->destroyRequested != 0) {
                state.audio.stop();
                state.term_gl();
                return;
            }
        }
        if (state.running) {
            state.render_frame();
        }
    }
}
