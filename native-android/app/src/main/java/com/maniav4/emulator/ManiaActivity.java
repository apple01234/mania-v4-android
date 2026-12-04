package com.maniav4.emulator;

import android.app.Activity;
import android.content.Context;
import android.content.Intent;
import android.database.Cursor;
import android.media.MediaCodec;
import android.media.MediaExtractor;
import android.media.MediaFormat;
import android.net.Uri;
import android.opengl.GLSurfaceView;
import android.os.Build;
import android.os.Bundle;
import android.os.SystemClock;
import android.provider.OpenableColumns;
import android.util.Log;
import android.view.DisplayCutout;
import android.view.MotionEvent;
import android.view.View;
import android.view.WindowInsets;
import android.view.WindowManager;
import android.widget.Toast;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.zip.ZipEntry;
import java.util.zip.ZipInputStream;

import javax.microedition.khronos.egl.EGL10;
import javax.microedition.khronos.egl.EGLConfig;
import javax.microedition.khronos.egl.EGLDisplay;
import javax.microedition.khronos.opengles.GL10;

public class ManiaActivity extends Activity {
    private static final String TAG = "MANIA_V4";
    private static final int REQ_OPEN_BEATMAP = 4041;
    private static final int MAX_PCM_SHORTS = 30_000_000;

    static {
        System.loadLibrary("maniav4");
    }

    private final ExecutorService importExecutor = Executors.newSingleThreadExecutor();
    private ManiaGLView glView;

    private static native boolean nativeInitGL();
    private static native void nativeResize(int width, int height);
    private static native void nativeSetTopInset(float topInsetPx);
    private static native void nativeRenderFrame();
    private static native int nativeOnTouch(int action, int pointerId, float x, float y, float ageMs);
    private static native void nativeOnPause();
    private static native void nativeOnResume();
    private static native int nativeOnBeatmapImported(
            String[] osuTexts,
            short[] pcmInterleaved,
            int sampleRate,
            int channels
    );

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);

        getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            WindowManager.LayoutParams lp = getWindow().getAttributes();
            lp.layoutInDisplayCutoutMode =
                    WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_SHORT_EDGES;
            getWindow().setAttributes(lp);
        }

        glView = new ManiaGLView(this);
        setContentView(glView);
        applyImmersiveMode();

        glView.setOnApplyWindowInsetsListener((v, insets) -> {
            float topInset = 0f;
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
                DisplayCutout cutout = insets.getDisplayCutout();
                if (cutout != null) {
                    topInset = Math.max(topInset, cutout.getSafeInsetTop());
                }
            }
            nativeSetTopInset(topInset);
            return insets;
        });

        Intent intent = getIntent();
        if (intent != null && intent.getData() != null) {
            handleBeatmapUri(intent.getData());
        }
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        if (intent != null && intent.getData() != null) {
            handleBeatmapUri(intent.getData());
        }
    }

    @Override
    protected void onResume() {
        super.onResume();
        applyImmersiveMode();
        if (glView != null) {
            glView.onResume();
        }
        nativeOnResume();
    }

    @Override
    protected void onPause() {
        nativeOnPause();
        if (glView != null) {
            glView.onPause();
        }
        super.onPause();
    }

    @Override
    public void onWindowFocusChanged(boolean hasFocus) {
        super.onWindowFocusChanged(hasFocus);
        if (hasFocus) {
            applyImmersiveMode();
        }
    }

    @SuppressWarnings("deprecation")
    private void applyImmersiveMode() {
        View decor = getWindow().getDecorView();
        decor.setSystemUiVisibility(
                View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY
                        | View.SYSTEM_UI_FLAG_FULLSCREEN
                        | View.SYSTEM_UI_FLAG_HIDE_NAVIGATION
                        | View.SYSTEM_UI_FLAG_LAYOUT_STABLE
                        | View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN
                        | View.SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION
        );
    }

    /** Custom GLSurfaceView with 4x MSAA -> 2x MSAA -> RGBA8888 fallback and hardware touch timestamps. */
    private final class ManiaGLView extends GLSurfaceView {
        ManiaGLView(Context context) {
            super(context);
            setEGLContextClientVersion(2);
            setPreserveEGLContextOnPause(true);
            setEGLConfigChooser(new FallbackMsaaConfigChooser());
            setRenderer(new ManiaRenderer());
            setRenderMode(GLSurfaceView.RENDERMODE_CONTINUOUSLY);
            setFocusable(true);
            setFocusableInTouchMode(true);
        }

        @Override
        public boolean onTouchEvent(MotionEvent event) {
            final int action = event.getActionMasked();
            final float ageMs = Math.max(0f, (float) (SystemClock.uptimeMillis() - event.getEventTime()));

            if (action == MotionEvent.ACTION_CANCEL) {
                for (int i = 0; i < event.getPointerCount(); i++) {
                    nativeOnTouch(action, event.getPointerId(i), event.getX(i), event.getY(i), ageMs);
                }
                return true;
            }

            if (action == MotionEvent.ACTION_DOWN
                    || action == MotionEvent.ACTION_POINTER_DOWN
                    || action == MotionEvent.ACTION_UP
                    || action == MotionEvent.ACTION_POINTER_UP) {
                final int idx = event.getActionIndex();
                final int ptrId = event.getPointerId(idx);
                final int cmd = nativeOnTouch(action, ptrId, event.getX(idx), event.getY(idx), ageMs);
                if (cmd == 1) {
                    openBeatmapPicker();
                }
                return true;
            }
            return true;
        }
    }

    private final class ManiaRenderer implements GLSurfaceView.Renderer {
        @Override
        public void onSurfaceCreated(GL10 gl, EGLConfig config) {
            boolean ok = nativeInitGL();
            if (!ok) {
                showToast("그래픽 초기화에 실패했어요.");
            }
        }

        @Override
        public void onSurfaceChanged(GL10 gl, int width, int height) {
            nativeResize(width, height);
        }

        @Override
        public void onDrawFrame(GL10 gl) {
            nativeRenderFrame();
        }
    }

    /** Safe EGLConfigChooser: standard RGBA/RGB888 -> RGB565 -> minimal ES2 (avoids OEM window-MSAA black screens). */
    private static final class FallbackMsaaConfigChooser implements GLSurfaceView.EGLConfigChooser {
        private static final int EGL_OPENGL_ES2_BIT = 4;

        @Override
        public EGLConfig chooseConfig(EGL10 egl, EGLDisplay display) {
            int[][] candidates = new int[][]{
                    // 1. Standard opaque RGB888 (matches SurfaceView default opaque format cleanly)
                    {
                            EGL10.EGL_RENDERABLE_TYPE, EGL_OPENGL_ES2_BIT,
                            EGL10.EGL_SURFACE_TYPE, EGL10.EGL_WINDOW_BIT,
                            EGL10.EGL_RED_SIZE, 8,
                            EGL10.EGL_GREEN_SIZE, 8,
                            EGL10.EGL_BLUE_SIZE, 8,
                            EGL10.EGL_DEPTH_SIZE, 0,
                            EGL10.EGL_STENCIL_SIZE, 0,
                            EGL10.EGL_NONE
                    },
                    // 2. Standard RGBA8888
                    {
                            EGL10.EGL_RENDERABLE_TYPE, EGL_OPENGL_ES2_BIT,
                            EGL10.EGL_SURFACE_TYPE, EGL10.EGL_WINDOW_BIT,
                            EGL10.EGL_RED_SIZE, 8,
                            EGL10.EGL_GREEN_SIZE, 8,
                            EGL10.EGL_BLUE_SIZE, 8,
                            EGL10.EGL_ALPHA_SIZE, 8,
                            EGL10.EGL_NONE
                    },
                    // 3. Universal RGB565 fallback
                    {
                            EGL10.EGL_RENDERABLE_TYPE, EGL_OPENGL_ES2_BIT,
                            EGL10.EGL_SURFACE_TYPE, EGL10.EGL_WINDOW_BIT,
                            EGL10.EGL_RED_SIZE, 5,
                            EGL10.EGL_GREEN_SIZE, 6,
                            EGL10.EGL_BLUE_SIZE, 5,
                            EGL10.EGL_NONE
                    },
                    // 4. Minimal OpenGL ES 2.0 fallback
                    {
                            EGL10.EGL_RENDERABLE_TYPE, EGL_OPENGL_ES2_BIT,
                            EGL10.EGL_NONE
                    }
            };

            EGLConfig[] configs = new EGLConfig[1];
            int[] numConfig = new int[1];
            for (int[] spec : candidates) {
                if (egl.eglChooseConfig(display, spec, configs, 1, numConfig)
                        && numConfig[0] > 0 && configs[0] != null) {
                    return configs[0];
                }
            }
            throw new IllegalStateException("No matching EGLConfig found");
        }
    }

    public void openBeatmapPicker() {
        runOnUiThread(() -> {
            try {
                Intent intent = new Intent(Intent.ACTION_OPEN_DOCUMENT);
                intent.addCategory(Intent.CATEGORY_OPENABLE);
                intent.setType("*/*");
                startActivityForResult(intent, REQ_OPEN_BEATMAP);
            } catch (Exception e) {
                Log.e(TAG, "Failed to open beatmap picker", e);
                showToast("파일 선택기를 열지 못했어요.");
            }
        });
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        super.onActivityResult(requestCode, resultCode, data);
        if (requestCode == REQ_OPEN_BEATMAP && resultCode == RESULT_OK && data != null && data.getData() != null) {
            handleBeatmapUri(data.getData());
        }
    }

    private void showToast(final String message) {
        runOnUiThread(() -> Toast.makeText(ManiaActivity.this, message, Toast.LENGTH_SHORT).show());
    }

    private void handleBeatmapUri(final Uri uri) {
        showToast("채보를 불러오는 중...");
        importExecutor.execute(() -> {
            try {
                byte[] rawBytes = readAllBytes(uri);
                if (rawBytes == null || rawBytes.length < 16) {
                    showToast("파일을 읽을 수 없어요.");
                    return;
                }

                String fileName = queryDisplayName(uri);
                boolean isZip = rawBytes.length >= 4
                        && rawBytes[0] == 0x50
                        && rawBytes[1] == 0x4B
                        && (rawBytes[2] == 0x03 || rawBytes[2] == 0x05);

                if (isZip || fileName.toLowerCase(Locale.ROOT).endsWith(".osz")
                        || fileName.toLowerCase(Locale.ROOT).endsWith(".zip")) {
                    importOszArchive(uri);
                } else {
                    String osuText = new String(rawBytes, StandardCharsets.UTF_8);
                    int loaded = nativeOnBeatmapImported(new String[]{osuText}, null, 0, 0);
                    if (loaded > 0) {
                        showToast(".osu 채보 불러오기 완료!");
                    } else {
                        showToast("유효한 .osu 채보가 아니에요.");
                    }
                }
            } catch (Exception e) {
                Log.e(TAG, "Import failed", e);
                showToast("채보 불러오기에 실패했어요.");
            }
        });
    }

    private void importOszArchive(Uri uri) throws Exception {
        File cacheDir = new File(getCacheDir(), "imported_osz");
        if (cacheDir.exists()) {
            File[] old = cacheDir.listFiles();
            if (old != null) {
                for (File f : old) {
                    //noinspection ResultOfMethodCallIgnored
                    f.delete();
                }
            }
        } else {
            //noinspection ResultOfMethodCallIgnored
            cacheDir.mkdirs();
        }

        List<String> osu4k = new ArrayList<>();
        List<String> osuOther = new ArrayList<>();
        Map<String, File> audioFiles = new HashMap<>();

        try (InputStream is = getContentResolver().openInputStream(uri);
             ZipInputStream zis = new ZipInputStream(is)) {
            ZipEntry entry;
            byte[] buf = new byte[16384];
            while ((entry = zis.getNextEntry()) != null) {
                if (entry.isDirectory()) {
                    zis.closeEntry();
                    continue;
                }
                String baseName = new File(entry.getName()).getName();
                String lower = baseName.toLowerCase(Locale.ROOT);

                if (lower.endsWith(".osu")) {
                    ByteArrayOutputStream baos = new ByteArrayOutputStream();
                    int n;
                    while ((n = zis.read(buf)) > 0) {
                        baos.write(buf, 0, n);
                    }
                    String text = baos.toString(StandardCharsets.UTF_8.name());
                    if (is4kBeatmap(text)) {
                        osu4k.add(text);
                    } else {
                        osuOther.add(text);
                    }
                } else if (lower.endsWith(".mp3") || lower.endsWith(".ogg")
                        || lower.endsWith(".wav") || lower.endsWith(".m4a")
                        || lower.endsWith(".aac") || lower.endsWith(".flac")) {
                    File outFile = new File(cacheDir, baseName);
                    try (FileOutputStream fos = new FileOutputStream(outFile)) {
                        int n;
                        while ((n = zis.read(buf)) > 0) {
                            fos.write(buf, 0, n);
                        }
                    }
                    audioFiles.put(lower, outFile);
                }
                zis.closeEntry();
            }
        }

        List<String> chosen = !osu4k.isEmpty() ? osu4k : osuOther;
        if (chosen.isEmpty()) {
            showToast(".osz 안에 .osu 채보가 없어요.");
            return;
        }

        File matchedAudio = findMatchingAudio(chosen.get(0), audioFiles);
        DecodedPcm pcm = null;
        if (matchedAudio != null) {
            try {
                pcm = decodeAudioToPcm(matchedAudio);
            } catch (Exception e) {
                Log.w(TAG, "Audio decode fallback to synth", e);
            }
        }

        String[] osuArray = chosen.toArray(new String[0]);
        int loaded;
        if (pcm != null && pcm.samples != null && pcm.samples.length > 0) {
            loaded = nativeOnBeatmapImported(osuArray, pcm.samples, pcm.sampleRate, pcm.channels);
        } else {
            loaded = nativeOnBeatmapImported(osuArray, null, 0, 0);
        }

        if (loaded > 0) {
            String msg = (pcm != null && pcm.samples != null)
                    ? (loaded + "개 채보 + 음원 불러오기 완료!")
                    : (loaded + "개 채보 불러오기 완료!");
            showToast(msg);
        } else {
            showToast("채보를 파싱하지 못했어요.");
        }
    }

    private static boolean is4kBeatmap(String text) {
        boolean isMania = false;
        boolean is4k = false;
        String[] lines = text.split("\\r?\\n");
        for (String raw : lines) {
            String line = raw.trim();
            if (line.equals("[HitObjects]")) break;
            if (line.startsWith("Mode:")) {
                if (line.substring(5).trim().equals("3")) isMania = true;
            } else if (line.startsWith("CircleSize:")) {
                String v = line.substring(11).trim();
                if (v.equals("4") || v.startsWith("4.0")) is4k = true;
            }
        }
        return isMania && is4k;
    }

    private static File findMatchingAudio(String osuText, Map<String, File> audioFiles) {
        if (audioFiles.isEmpty()) return null;
        String[] lines = osuText.split("\\r?\\n");
        for (String raw : lines) {
            String line = raw.trim();
            if (line.startsWith("AudioFilename:")) {
                String name = line.substring(14).trim().toLowerCase(Locale.ROOT);
                File exact = audioFiles.get(name);
                if (exact != null) return exact;
                break;
            }
        }
        return audioFiles.values().iterator().next();
    }

    private static final class DecodedPcm {
        short[] samples;
        int sampleRate;
        int channels;
    }

    private static DecodedPcm decodeAudioToPcm(File audioFile) throws Exception {
        MediaExtractor extractor = new MediaExtractor();
        extractor.setDataSource(audioFile.getAbsolutePath());

        int audioTrack = -1;
        MediaFormat format = null;
        for (int i = 0; i < extractor.getTrackCount(); i++) {
            MediaFormat f = extractor.getTrackFormat(i);
            String mime = f.getString(MediaFormat.KEY_MIME);
            if (mime != null && mime.startsWith("audio/")) {
                audioTrack = i;
                format = f;
                break;
            }
        }
        if (audioTrack < 0 || format == null) {
            extractor.release();
            return null;
        }

        extractor.selectTrack(audioTrack);
        String mime = format.getString(MediaFormat.KEY_MIME);
        int sampleRate = format.containsKey(MediaFormat.KEY_SAMPLE_RATE)
                ? format.getInteger(MediaFormat.KEY_SAMPLE_RATE) : 44100;
        int channels = format.containsKey(MediaFormat.KEY_CHANNEL_COUNT)
                ? format.getInteger(MediaFormat.KEY_CHANNEL_COUNT) : 2;

        MediaCodec codec = MediaCodec.createDecoderByType(mime);
        codec.configure(format, null, null, 0);
        codec.start();

        ByteArrayOutputStream pcmBytes = new ByteArrayOutputStream(1024 * 512);
        MediaCodec.BufferInfo info = new MediaCodec.BufferInfo();
        boolean sawInputEOS = false;
        boolean sawOutputEOS = false;

        try {
            while (!sawOutputEOS && pcmBytes.size() < MAX_PCM_SHORTS * 2) {
                if (!sawInputEOS) {
                    int inIdx = codec.dequeueInputBuffer(10_000);
                    if (inIdx >= 0) {
                        ByteBuffer inBuf = codec.getInputBuffer(inIdx);
                        int sampleSize = extractor.readSampleData(inBuf, 0);
                        if (sampleSize < 0) {
                            codec.queueInputBuffer(inIdx, 0, 0, 0, MediaCodec.BUFFER_FLAG_END_OF_STREAM);
                            sawInputEOS = true;
                        } else {
                            codec.queueInputBuffer(inIdx, 0, sampleSize, extractor.getSampleTime(), 0);
                            extractor.advance();
                        }
                    }
                }

                int outIdx = codec.dequeueOutputBuffer(info, 10_000);
                if (outIdx >= 0) {
                    if (info.size > 0) {
                        ByteBuffer outBuf = codec.getOutputBuffer(outIdx);
                        if (outBuf != null) {
                            byte[] chunk = new byte[info.size];
                            outBuf.position(info.offset);
                            outBuf.limit(info.offset + info.size);
                            outBuf.get(chunk);
                            pcmBytes.write(chunk);
                        }
                    }
                    codec.releaseOutputBuffer(outIdx, false);
                    if ((info.flags & MediaCodec.BUFFER_FLAG_END_OF_STREAM) != 0) {
                        sawOutputEOS = true;
                    }
                } else if (outIdx == MediaCodec.INFO_OUTPUT_FORMAT_CHANGED) {
                    MediaFormat outFmt = codec.getOutputFormat();
                    if (outFmt.containsKey(MediaFormat.KEY_SAMPLE_RATE)) {
                        sampleRate = outFmt.getInteger(MediaFormat.KEY_SAMPLE_RATE);
                    }
                    if (outFmt.containsKey(MediaFormat.KEY_CHANNEL_COUNT)) {
                        channels = outFmt.getInteger(MediaFormat.KEY_CHANNEL_COUNT);
                    }
                }
            }
        } finally {
            codec.stop();
            codec.release();
            extractor.release();
        }

        byte[] raw = pcmBytes.toByteArray();
        int shortCount = raw.length / 2;
        short[] shorts = new short[shortCount];
        ByteBuffer.wrap(raw).order(ByteOrder.LITTLE_ENDIAN).asShortBuffer().get(shorts);

        DecodedPcm out = new DecodedPcm();
        out.samples = shorts;
        out.sampleRate = sampleRate;
        out.channels = Math.max(1, channels);
        return out;
    }

    private byte[] readAllBytes(Uri uri) throws Exception {
        try (InputStream is = getContentResolver().openInputStream(uri)) {
            if (is == null) return null;
            ByteArrayOutputStream baos = new ByteArrayOutputStream();
            byte[] buf = new byte[16384];
            int n;
            while ((n = is.read(buf)) > 0) {
                baos.write(buf, 0, n);
                if (baos.size() > 64 * 1024 * 1024) break;
            }
            return baos.toByteArray();
        }
    }

    private String queryDisplayName(Uri uri) {
        try (Cursor cursor = getContentResolver().query(uri, null, null, null, null)) {
            if (cursor != null && cursor.moveToFirst()) {
                int idx = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME);
                if (idx >= 0) {
                    String name = cursor.getString(idx);
                    if (name != null) return name;
                }
            }
        } catch (Exception ignored) {
        }
        return "";
    }

    @Override
    protected void onDestroy() {
        importExecutor.shutdownNow();
        super.onDestroy();
    }
}
