package com.maniav4.emulator;

import android.app.NativeActivity;
import android.content.Intent;
import android.database.Cursor;
import android.media.MediaCodec;
import android.media.MediaExtractor;
import android.media.MediaFormat;
import android.net.Uri;
import android.os.Bundle;
import android.provider.OpenableColumns;
import android.util.Log;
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

public class ManiaActivity extends NativeActivity {
    private static final String TAG = "MANIA_V4";
    private static final int REQ_OPEN_BEATMAP = 4041;
    // Cap decoded PCM at ~30M samples (~10 min stereo 48kHz) to stay memory-safe
    private static final int MAX_PCM_SHORTS = 30_000_000;

    static {
        System.loadLibrary("maniav4");
    }

    private final ExecutorService importExecutor = Executors.newSingleThreadExecutor();

    private static native int nativeOnBeatmapImported(
            String[] osuTexts,
            short[] pcmInterleaved,
            int sampleRate,
            int channels
    );

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        // Also support opening .osu / .osz directly via Android "Open with"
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

    /** Called from C++ via JNI when the user taps the top HUD LOAD button. */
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

        // Find matching AudioFilename from first chosen chart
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
                String v = line.substring(5).trim();
                if (v.equals("3")) isMania = true;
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

    /** Decode MP3/OGG/WAV/M4A via Android MediaExtractor + MediaCodec into 16-bit PCM. */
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
