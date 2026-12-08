package com.maniav4.emulator;

import android.app.Activity;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.res.ColorStateList;
import android.database.Cursor;
import android.graphics.Color;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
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
import android.util.TypedValue;
import android.view.Display;
import android.view.DisplayCutout;
import android.view.Gravity;
import android.view.KeyEvent;
import android.view.MotionEvent;
import android.view.View;
import android.view.ViewGroup;
import android.view.WindowManager;
import android.widget.Button;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.SeekBar;
import android.widget.Switch;
import android.widget.TextView;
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
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicInteger;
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
    private static final String PREFS_NAME = "mania_v4_settings_v2";

    private static final String KEY_SCROLL_SPEED = "scroll_speed";
    private static final String KEY_AUDIO_OFFSET = "audio_offset_ms";
    private static final String KEY_HIT_POS = "hit_position_pct";
    private static final String KEY_JUDGE_POS = "judge_position_pct";
    private static final String KEY_SKIN_STYLE = "skin_style";
    private static final String KEY_NOTE_SCALE = "note_scale_pct";
    private static final String KEY_UPSCROLL = "upscroll";
    private static final String KEY_LANE_THEME = "lane_theme";
    private static final String KEY_AUTO_PLAY = "auto_play";
    private static final String KEY_MIRROR = "mirror_mode";
    private static final String KEY_NO_FAIL = "no_fail";
    private static final String KEY_EFFECTS = "effects_enabled";
    private static final String KEY_SLIDE_INPUT = "slide_input";
    private static final String KEY_SHOW_FPS = "show_fps";
    private static final String KEY_BGM_VOL = "bgm_vol";
    private static final String KEY_SFX_VOL = "sfx_vol";

    static {
        System.loadLibrary("maniav4");
    }

    private final ExecutorService importExecutor = Executors.newSingleThreadExecutor();
    private final Object audioStateLock = new Object();
    private final AtomicInteger trackSelectSeq = new AtomicInteger(0);
    private List<File> importedTrackAudioFiles = new ArrayList<>();
    private final LinkedHashMap<String, DecodedPcm> decodedAudioCache = new LinkedHashMap<>(4, 0.75f, true);
    private ManiaGLView glView;
    private LinearLayout topBar;
    private FrameLayout settingsOverlay;
    private FrameLayout calibrationOverlay;
    private FrameLayout resultOverlay;
    private LinearLayout trackListContainer;

    // Settings UI widgets
    private SeekBar speedSeek;
    private TextView speedValText;
    private SeekBar offsetSeek;
    private TextView offsetValText;
    private SeekBar hitPosSeek;
    private TextView hitPosValText;
    private SeekBar judgePosSeek;
    private TextView judgePosValText;
    private SeekBar scaleSeek;
    private TextView scaleValText;
    private final Button[] skinBtns = new Button[3];
    private final Button[] themeBtns = new Button[4];
    private SeekBar bgmSeek;
    private TextView bgmValText;
    private SeekBar sfxSeek;
    private TextView sfxValText;
    private Switch upscrollSwitch;
    private Switch mirrorSwitch;
    private Switch noFailSwitch;
    private Switch effectsSwitch;
    private Switch slideSwitch;
    private Switch fpsSwitch;
    private Switch autoPlaySwitch;

    // Calibration UI widgets
    private TextView calStatusText;
    private TextView calLastDeltaText;
    private Button calApplyBtn;
    private int calMeasuredOffset = 0;

    // Result UI widgets
    private TextView resGradeText;
    private TextView resScoreText;
    private TextView resDetailText;
    private TextView resOffsetText;
    private Button resAutoSyncBtn;
    private int resSuggestedDelta = 0;

    // Persisted settings state (Hitsound default = 0% OFF, Judge pos = 15% top)
    private int scrollSpeed = 24;
    private int audioOffsetMs = 0;
    private int hitPosPct = 84;
    private int judgePosPct = 15;
    private int skinStyle = 0; // 0 = Pro Circle, 1 = Flat Circle, 2 = Bar
    private int noteScalePct = 96;
    private boolean upscroll = false;
    private int laneTheme = 0; // 0 = Mono Chrome, 1 = Studio Blue, 2 = Dark Amber, 3 = Pastel Mint
    private boolean autoPlay = false;
    private boolean mirrorMode = false;
    private boolean noFail = true;
    private boolean effectsEnabled = true;
    private boolean slideInput = false;
    private boolean showFps = true;
    private int bgmVolPct = 80;
    private int sfxVolPct = 0; // Default OFF (0%)

    private boolean settingsVisible = false;
    private boolean calibrationVisible = false;
    private boolean resultVisible = false;
    private boolean syncingUi = false;

    private static native boolean nativeInitGL();
    private static native void nativeResize(int width, int height);
    private static native void nativeSetTopInset(float topInsetPx);
    private static native void nativeRenderFrame();
    private static native int nativeOnTouch(int action, int pointerId, float x, float y, float ageMs);
    private static native void nativeOnKeyLane(int lane, boolean isDown, float ageMs);
    private static native void nativeOnPause();
    private static native void nativeOnResume();
    private static native void nativeSetPaused(boolean paused);
    private static native void nativeApplySettings(
            int scrollSpeed,
            int audioOffsetMs,
            int hitPosPct,
            int judgePosPct,
            int skinStyle,
            int noteScalePct,
            boolean upscroll,
            int laneTheme,
            boolean autoPlay,
            boolean mirrorMode,
            boolean noFail,
            boolean effectsEnabled,
            boolean slideInput,
            boolean showFps,
            float bgmVol,
            float sfxVol
    );
    private static native void nativeStartCalibration();
    private static native void nativeStopCalibration();
    private static native float nativeTapCalibration(float ageMs);
    private static native float[] nativeGetCalibrationSummary();
    private static native float nativeGetAudioLatencyMs();
    private static native float[] nativePollPlaySummary();
    private static native float nativeGetMeanOffsetMs();
    private static native void nativeRestartTrack();
    private static native void nativeSelectTrack(int index);
    private static native boolean nativeIsTrackAudioReady(int index);
    private static native void nativeSelectTrackWithAudio(
            int index,
            short[] pcmInterleaved,
            int sampleRate,
            int channels
    );
    private static native int nativeGetCurrentTrackIndex();
    private static native String[] nativeGetTrackTitles();
    private static native int[] nativeOnBeatmapImported(
            String[] osuTexts,
            String[] audioKeys,
            String initialAudioKey,
            short[] pcmInterleaved,
            int sampleRate,
            int channels
    );

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);

        getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        requestHighRefreshRate();
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            WindowManager.LayoutParams lp = getWindow().getAttributes();
            lp.layoutInDisplayCutoutMode =
                    WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_SHORT_EDGES;
            getWindow().setAttributes(lp);
        }

        loadSavedSettings();
        applyCurrentSettingsToNative();

        FrameLayout root = new FrameLayout(this);
        root.setBackgroundColor(Color.parseColor("#06070A"));

        glView = new ManiaGLView(this);
        root.addView(glView, new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT
        ));

        topBar = buildTopHudBar();
        FrameLayout.LayoutParams topLp = new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT,
                ViewGroup.LayoutParams.WRAP_CONTENT,
                Gravity.TOP | Gravity.START
        );
        topLp.setMargins(dp(8), dp(8), dp(8), 0);
        root.addView(topBar, topLp);

        settingsOverlay = buildSettingsOverlay();
        settingsOverlay.setVisibility(View.GONE);
        root.addView(settingsOverlay, new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT
        ));

        calibrationOverlay = buildCalibrationOverlay();
        calibrationOverlay.setVisibility(View.GONE);
        root.addView(calibrationOverlay, new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT
        ));

        resultOverlay = buildResultOverlay();
        resultOverlay.setVisibility(View.GONE);
        root.addView(resultOverlay, new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT
        ));

        setContentView(root);
        applyImmersiveMode();

        root.setOnApplyWindowInsetsListener((v, insets) -> {
            float topInset = 0f;
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
                DisplayCutout cutout = insets.getDisplayCutout();
                if (cutout != null) {
                    topInset = Math.max(topInset, cutout.getSafeInsetTop());
                }
            }
            nativeSetTopInset(topInset);
            FrameLayout.LayoutParams lp = (FrameLayout.LayoutParams) topBar.getLayoutParams();
            lp.topMargin = Math.round(topInset) + dp(8);
            topBar.setLayoutParams(lp);
            return insets;
        });

        Intent intent = getIntent();
        if (intent != null && intent.getData() != null) {
            handleBeatmapUri(intent.getData());
        }
    }

    @SuppressWarnings("deprecation")
    private void requestHighRefreshRate() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            try {
                Display display = (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R)
                        ? getDisplay()
                        : getWindowManager().getDefaultDisplay();
                if (display != null) {
                    Display.Mode[] modes = display.getSupportedModes();
                    Display.Mode best = display.getMode();
                    for (Display.Mode m : modes) {
                        if (m.getPhysicalWidth() == best.getPhysicalWidth()
                                && m.getPhysicalHeight() == best.getPhysicalHeight()
                                && m.getRefreshRate() > best.getRefreshRate()) {
                            best = m;
                        }
                    }
                    WindowManager.LayoutParams lp = getWindow().getAttributes();
                    lp.preferredDisplayModeId = best.getModeId();
                    getWindow().setAttributes(lp);
                }
            } catch (Exception ignored) {
            }
        }
    }

    private int dp(int value) {
        return Math.round(TypedValue.applyDimension(
                TypedValue.COMPLEX_UNIT_DIP, value, getResources().getDisplayMetrics()));
    }

    private GradientDrawable makePillBg(int fillColor, int strokeColor, int radiusDp, int strokeDp) {
        GradientDrawable d = new GradientDrawable();
        d.setColor(fillColor);
        d.setCornerRadius(dp(radiusDp));
        if (strokeDp > 0) {
            d.setStroke(dp(strokeDp), strokeColor);
        }
        return d;
    }

    private Button makeHudButton(String label, int fillColor, int strokeColor, int textColor) {
        Button b = new Button(this);
        b.setText(label);
        b.setAllCaps(false);
        b.setTextColor(textColor);
        b.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f);
        b.setTypeface(Typeface.DEFAULT_BOLD);
        b.setIncludeFontPadding(false);
        b.setMinHeight(0);
        b.setMinimumHeight(0);
        b.setMinWidth(0);
        b.setMinimumWidth(0);
        b.setPadding(dp(11), dp(7), dp(11), dp(7));
        b.setBackground(makePillBg(fillColor, strokeColor, 7, 1));
        return b;
    }

    private LinearLayout buildTopHudBar() {
        LinearLayout bar = new LinearLayout(this);
        bar.setOrientation(LinearLayout.HORIZONTAL);
        bar.setGravity(Gravity.CENTER_VERTICAL);

        Button settingsBtn = makeHudButton(
                "설정",
                Color.parseColor("#E614171F"),
                Color.parseColor("#3A404E"),
                Color.parseColor("#F1F5F9")
        );
        settingsBtn.setOnClickListener(v -> openSettingsOverlay());

        Button loadBtn = makeHudButton(
                "곡 열기",
                Color.parseColor("#E614171F"),
                Color.parseColor("#3A404E"),
                Color.parseColor("#CBD5E1")
        );
        loadBtn.setOnClickListener(v -> openBeatmapPicker());

        Button restartBtn = makeHudButton(
                "재시작",
                Color.parseColor("#E614171F"),
                Color.parseColor("#3A404E"),
                Color.parseColor("#CBD5E1")
        );
        restartBtn.setOnClickListener(v -> {
            closeResultOverlay();
            nativeRestartTrack();
            showToast("다시 시작");
        });

        LinearLayout.LayoutParams lp1 = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        lp1.rightMargin = dp(6);
        bar.addView(settingsBtn, lp1);

        LinearLayout.LayoutParams lp2 = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        lp2.rightMargin = dp(6);
        bar.addView(loadBtn, lp2);

        bar.addView(restartBtn);
        return bar;
    }

    private FrameLayout buildSettingsOverlay() {
        FrameLayout backdrop = new FrameLayout(this);
        backdrop.setBackgroundColor(Color.parseColor("#CC050608"));
        backdrop.setClickable(true);
        backdrop.setFocusable(true);
        backdrop.setOnClickListener(v -> closeSettingsOverlay());

        LinearLayout card = new LinearLayout(this);
        card.setOrientation(LinearLayout.VERTICAL);
        card.setBackground(makePillBg(
                Color.parseColor("#FA111318"),
                Color.parseColor("#2A2E38"),
                12,
                1
        ));
        card.setClickable(true);

        LinearLayout header = new LinearLayout(this);
        header.setOrientation(LinearLayout.HORIZONTAL);
        header.setGravity(Gravity.CENTER_VERTICAL);
        header.setPadding(dp(16), dp(14), dp(14), dp(12));
        header.setBackground(makePillBg(Color.parseColor("#FF0C0E12"), 0, 12, 0));

        TextView title = new TextView(this);
        title.setText("설정");
        title.setTextColor(Color.WHITE);
        title.setTextSize(TypedValue.COMPLEX_UNIT_SP, 16f);
        title.setTypeface(Typeface.DEFAULT_BOLD);
        header.addView(title, new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));

        Button closeBtn = makeHudButton(
                "계속",
                Color.parseColor("#F1F5F9"),
                Color.parseColor("#F1F5F9"),
                Color.parseColor("#0B0D12")
        );
        closeBtn.setOnClickListener(v -> closeSettingsOverlay());
        header.addView(closeBtn);
        card.addView(header);

        ScrollView scroll = new ScrollView(this);
        scroll.setVerticalScrollBarEnabled(true);
        LinearLayout body = new LinearLayout(this);
        body.setOrientation(LinearLayout.VERTICAL);
        body.setPadding(dp(16), dp(12), dp(16), dp(18));

        // 1. Track selector
        body.addView(makeSectionLabel("채보 목록"));
        trackListContainer = new LinearLayout(this);
        trackListContainer.setOrientation(LinearLayout.VERTICAL);
        body.addView(trackListContainer);

        LinearLayout trackActions = new LinearLayout(this);
        trackActions.setOrientation(LinearLayout.HORIZONTAL);
        LinearLayout.LayoutParams taLp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        taLp.topMargin = dp(6);
        taLp.bottomMargin = dp(14);

        Button importBtn = makeActionBtn("+ .osu / .osz 열기",
                Color.parseColor("#181C24"), Color.parseColor("#3F4756"), Color.parseColor("#F1F5F9"));
        importBtn.setOnClickListener(v -> {
            closeSettingsOverlay();
            openBeatmapPicker();
        });
        LinearLayout.LayoutParams btnHalf1 = new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1.3f);
        btnHalf1.rightMargin = dp(8);
        trackActions.addView(importBtn, btnHalf1);

        Button restartBtn = makeActionBtn("다시 시작",
                Color.parseColor("#181C24"), Color.parseColor("#3F4756"), Color.parseColor("#CBD5E1"));
        restartBtn.setOnClickListener(v -> {
            nativeRestartTrack();
            closeSettingsOverlay();
        });
        trackActions.addView(restartBtn, new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
        body.addView(trackActions, taLp);

        // 2. Scroll Speed (12..40)
        speedValText = new TextView(this);
        body.addView(makeSliderHeader("스크롤 배속", speedValText));
        speedSeek = makeStyledSeekBar(28);
        speedSeek.setOnSeekBarChangeListener(new SimpleSeekListener() {
            @Override
            public void onProgressChanged(SeekBar seekBar, int progress, boolean fromUser) {
                if (syncingUi) return;
                scrollSpeed = 12 + progress;
                updateSettingsValuesUI();
                persistAndApplySettings();
            }
        });
        body.addView(speedSeek, makeSliderLp());

        // 3. Audio Sync Calibration System (-300..+300 ms)
        offsetValText = new TextView(this);
        body.addView(makeSliderHeader("오디오 싱크 보정", offsetValText));
        offsetSeek = makeStyledSeekBar(600);
        offsetSeek.setOnSeekBarChangeListener(new SimpleSeekListener() {
            @Override
            public void onProgressChanged(SeekBar seekBar, int progress, boolean fromUser) {
                if (syncingUi) return;
                audioOffsetMs = progress - 300;
                updateSettingsValuesUI();
                persistAndApplySettings();
            }
        });
        body.addView(offsetSeek, makeSliderLpTight());

        LinearLayout offsetQuickRow = new LinearLayout(this);
        offsetQuickRow.setOrientation(LinearLayout.HORIZONTAL);
        LinearLayout.LayoutParams oqLp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        oqLp.bottomMargin = dp(6);
        addOffsetQuickBtn(offsetQuickRow, "-10", -10, true);
        addOffsetQuickBtn(offsetQuickRow, "-5", -5, true);
        addOffsetQuickBtn(offsetQuickRow, "-1", -1, true);
        addOffsetQuickBtn(offsetQuickRow, "0", 0, true);
        addOffsetQuickBtn(offsetQuickRow, "+1", 1, true);
        addOffsetQuickBtn(offsetQuickRow, "+5", 5, true);
        addOffsetQuickBtn(offsetQuickRow, "+10", 10, false);
        body.addView(offsetQuickRow, oqLp);

        LinearLayout syncToolsRow = new LinearLayout(this);
        syncToolsRow.setOrientation(LinearLayout.HORIZONTAL);
        LinearLayout.LayoutParams stLp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        stLp.bottomMargin = dp(14);

        Button calWizardBtn = makeActionBtn("싱크 자동 측정 (탭)",
                Color.parseColor("#1B2230"), Color.parseColor("#52607A"), Color.parseColor("#F8FAFC"));
        calWizardBtn.setOnClickListener(v -> openCalibrationOverlay());
        LinearLayout.LayoutParams s1 = new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1.2f);
        s1.rightMargin = dp(6);
        syncToolsRow.addView(calWizardBtn, s1);

        Button autoMeanBtn = makeActionBtn("플레이 오차 반영",
                Color.parseColor("#181C24"), Color.parseColor("#3A404E"), Color.parseColor("#CBD5E1"));
        autoMeanBtn.setOnClickListener(v -> {
            float mean = nativeGetMeanOffsetMs();
            if (Math.abs(mean) < 0.5f) {
                showToast("적용할 플레이 오차 데이터가 부족합니다");
                return;
            }
            audioOffsetMs = Math.max(-300, Math.min(300, audioOffsetMs - Math.round(mean)));
            updateSettingsValuesUI();
            persistAndApplySettings();
            showToast("평균 오차 반영 완료 (" + (audioOffsetMs >= 0 ? "+" : "") + audioOffsetMs + "ms)");
        });
        syncToolsRow.addView(autoMeanBtn, new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
        body.addView(syncToolsRow, stLp);

        // 4. Hit Line Position (70..90%)
        hitPosValText = new TextView(this);
        body.addView(makeSliderHeader("판정선 높이", hitPosValText));
        hitPosSeek = makeStyledSeekBar(20);
        hitPosSeek.setOnSeekBarChangeListener(new SimpleSeekListener() {
            @Override
            public void onProgressChanged(SeekBar seekBar, int progress, boolean fromUser) {
                if (syncingUi) return;
                hitPosPct = 70 + progress;
                updateSettingsValuesUI();
                persistAndApplySettings();
            }
        });
        body.addView(hitPosSeek, makeSliderLp());

        // 5. Judge & Combo & Hit Error Position (12..45%, default 15% top)
        judgePosValText = new TextView(this);
        body.addView(makeSliderHeader("판정 · 콤보 · 인디케이터 위치", judgePosValText));
        judgePosSeek = makeStyledSeekBar(33);
        judgePosSeek.setOnSeekBarChangeListener(new SimpleSeekListener() {
            @Override
            public void onProgressChanged(SeekBar seekBar, int progress, boolean fromUser) {
                if (syncingUi) return;
                judgePosPct = 12 + progress;
                updateSettingsValuesUI();
                persistAndApplySettings();
            }
        });
        body.addView(judgePosSeek, makeSliderLp());

        // 6. Note Scale (80..115%)
        scaleValText = new TextView(this);
        body.addView(makeSliderHeader("노트 크기", scaleValText));
        scaleSeek = makeStyledSeekBar(35);
        scaleSeek.setOnSeekBarChangeListener(new SimpleSeekListener() {
            @Override
            public void onProgressChanged(SeekBar seekBar, int progress, boolean fromUser) {
                if (syncingUi) return;
                noteScalePct = 80 + progress;
                updateSettingsValuesUI();
                persistAndApplySettings();
            }
        });
        body.addView(scaleSeek, makeSliderLp());

        // 7. Note Skin (Pro Circle / Flat Circle / Bar)
        body.addView(makeSectionLabel("노트 스킨"));
        LinearLayout skinRow = new LinearLayout(this);
        skinRow.setOrientation(LinearLayout.HORIZONTAL);
        LinearLayout.LayoutParams rowLp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        rowLp.bottomMargin = dp(14);
        String[] skinLabels = {"프로 서클", "플랫 서클", "바형"};
        for (int i = 0; i < 3; i++) {
            final int idx = i;
            Button sb = makeChoiceBtn(skinLabels[i]);
            sb.setOnClickListener(v -> {
                skinStyle = idx;
                updateSettingsValuesUI();
                persistAndApplySettings();
            });
            skinBtns[i] = sb;
            LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f);
            if (i < 2) lp.rightMargin = dp(6);
            skinRow.addView(sb, lp);
        }
        body.addView(skinRow, rowLp);

        // 8. 4K Color Themes
        body.addView(makeSectionLabel("4K 색상 테마"));
        LinearLayout themeRow = new LinearLayout(this);
        themeRow.setOrientation(LinearLayout.HORIZONTAL);
        LinearLayout.LayoutParams tRowLp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        tRowLp.bottomMargin = dp(14);
        String[] themeLabels = {"모노 크롬", "블루", "앰버", "민트"};
        for (int i = 0; i < 4; i++) {
            final int idx = i;
            Button tb = makeChoiceBtn(themeLabels[i]);
            tb.setOnClickListener(v -> {
                laneTheme = idx;
                updateSettingsValuesUI();
                persistAndApplySettings();
            });
            themeBtns[i] = tb;
            LinearLayout.LayoutParams tLp = new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f);
            if (i < 3) tLp.rightMargin = dp(5);
            themeRow.addView(tb, tLp);
        }
        body.addView(themeRow, tRowLp);

        // 9. Volume controls (Hitsound default = 0%)
        bgmValText = new TextView(this);
        body.addView(makeSliderHeader("BGM 음량", bgmValText));
        bgmSeek = makeStyledSeekBar(100);
        bgmSeek.setOnSeekBarChangeListener(new SimpleSeekListener() {
            @Override
            public void onProgressChanged(SeekBar seekBar, int progress, boolean fromUser) {
                if (syncingUi) return;
                bgmVolPct = progress;
                updateSettingsValuesUI();
                persistAndApplySettings();
            }
        });
        body.addView(bgmSeek, makeSliderLp());

        sfxValText = new TextView(this);
        body.addView(makeSliderHeader("타격음 음량 (기본 0% OFF)", sfxValText));
        sfxSeek = makeStyledSeekBar(100);
        sfxSeek.setOnSeekBarChangeListener(new SimpleSeekListener() {
            @Override
            public void onProgressChanged(SeekBar seekBar, int progress, boolean fromUser) {
                if (syncingUi) return;
                sfxVolPct = progress;
                updateSettingsValuesUI();
                persistAndApplySettings();
            }
        });
        body.addView(sfxSeek, makeSliderLp());

        // 10. Switches
        upscrollSwitch = new Switch(this);
        body.addView(makeToggleRow("업스크롤", "판정선을 상단에 배치", upscrollSwitch));
        upscrollSwitch.setOnCheckedChangeListener((btn, checked) -> {
            if (syncingUi) return;
            upscroll = checked;
            persistAndApplySettings();
        });

        mirrorSwitch = new Switch(this);
        body.addView(makeToggleRow("미러 모드 (Mirror)", "4개 레인 좌우 반전", mirrorSwitch));
        mirrorSwitch.setOnCheckedChangeListener((btn, checked) -> {
            if (syncingUi) return;
            mirrorMode = checked;
            persistAndApplySettings();
        });

        slideSwitch = new Switch(this);
        body.addView(makeToggleRow("슬라이드 입력", "손가락 이동 시 인접 레인 입력 전환", slideSwitch));
        slideSwitch.setOnCheckedChangeListener((btn, checked) -> {
            if (syncingUi) return;
            slideInput = checked;
            persistAndApplySettings();
        });

        effectsSwitch = new Switch(this);
        body.addView(makeToggleRow("히트 이펙트", "꺼두면 프레임 안정성 향상", effectsSwitch));
        effectsSwitch.setOnCheckedChangeListener((btn, checked) -> {
            if (syncingUi) return;
            effectsEnabled = checked;
            persistAndApplySettings();
        });

        fpsSwitch = new Switch(this);
        body.addView(makeToggleRow("FPS 표시", "상단 우측 프레임 레이트 표시", fpsSwitch));
        fpsSwitch.setOnCheckedChangeListener((btn, checked) -> {
            if (syncingUi) return;
            showFps = checked;
            persistAndApplySettings();
        });

        noFailSwitch = new Switch(this);
        body.addView(makeToggleRow("노페일 (No Fail)", "체력 0이어도 완주 가능", noFailSwitch));
        noFailSwitch.setOnCheckedChangeListener((btn, checked) -> {
            if (syncingUi) return;
            noFail = checked;
            persistAndApplySettings();
        });

        autoPlaySwitch = new Switch(this);
        body.addView(makeToggleRow("AUTO", "자동 플레이 모드", autoPlaySwitch));
        autoPlaySwitch.setOnCheckedChangeListener((btn, checked) -> {
            if (syncingUi) return;
            autoPlay = checked;
            persistAndApplySettings();
        });

        // Footer
        LinearLayout footerRow = new LinearLayout(this);
        footerRow.setOrientation(LinearLayout.HORIZONTAL);
        LinearLayout.LayoutParams fLp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        fLp.topMargin = dp(10);

        Button resetBtn = makeActionBtn("초기화",
                Color.parseColor("#181C24"), Color.parseColor("#3A404E"), Color.parseColor("#CBD5E1"));
        resetBtn.setOnClickListener(v -> {
            scrollSpeed = 24;
            audioOffsetMs = 0;
            hitPosPct = 84;
            judgePosPct = 15;
            skinStyle = 0;
            noteScalePct = 96;
            upscroll = false;
            laneTheme = 0;
            autoPlay = false;
            mirrorMode = false;
            noFail = true;
            effectsEnabled = true;
            slideInput = false;
            showFps = true;
            bgmVolPct = 80;
            sfxVolPct = 0;
            updateSettingsValuesUI();
            persistAndApplySettings();
            showToast("기본값으로 복원됨");
        });
        LinearLayout.LayoutParams f1 = new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f);
        f1.rightMargin = dp(8);
        footerRow.addView(resetBtn, f1);

        Button resumeBtn = makeActionBtn("플레이로 돌아가기",
                Color.parseColor("#F1F5F9"), Color.parseColor("#F1F5F9"), Color.parseColor("#0B0D12"));
        resumeBtn.setOnClickListener(v -> closeSettingsOverlay());
        footerRow.addView(resumeBtn, new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1.4f));
        body.addView(footerRow, fLp);

        scroll.addView(body);
        card.addView(scroll, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f));

        int maxCardW = Math.min(getResources().getDisplayMetrics().widthPixels - dp(24), dp(420));
        int maxCardH = Math.round(getResources().getDisplayMetrics().heightPixels * 0.86f);
        backdrop.addView(card, new FrameLayout.LayoutParams(maxCardW, maxCardH, Gravity.CENTER));

        updateSettingsValuesUI();
        return backdrop;
    }

    private FrameLayout buildCalibrationOverlay() {
        FrameLayout backdrop = new FrameLayout(this);
        backdrop.setBackgroundColor(Color.parseColor("#E0050608"));
        backdrop.setClickable(true);
        backdrop.setFocusable(true);

        LinearLayout card = new LinearLayout(this);
        card.setOrientation(LinearLayout.VERTICAL);
        card.setPadding(dp(18), dp(18), dp(18), dp(18));
        card.setBackground(makePillBg(
                Color.parseColor("#FA111318"),
                Color.parseColor("#2E3440"),
                12,
                1
        ));

        TextView title = new TextView(this);
        title.setText("오디오 싱크 자동 측정");
        title.setTextColor(Color.WHITE);
        title.setTextSize(TypedValue.COMPLEX_UNIT_SP, 16f);
        title.setTypeface(Typeface.DEFAULT_BOLD);
        card.addView(title);

        TextView sub = new TextView(this);
        sub.setText("120 BPM 비트가 들릴 때마다 아래 영역을 8~12회 탭하세요.");
        sub.setTextColor(Color.parseColor("#94A3B8"));
        sub.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f);
        LinearLayout.LayoutParams subLp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        subLp.topMargin = dp(4);
        subLp.bottomMargin = dp(14);
        card.addView(sub, subLp);

        Button tapPad = new Button(this);
        tapPad.setText("박자에 맞춰 탭");
        tapPad.setAllCaps(false);
        tapPad.setTextColor(Color.WHITE);
        tapPad.setTextSize(TypedValue.COMPLEX_UNIT_SP, 18f);
        tapPad.setTypeface(Typeface.DEFAULT_BOLD);
        tapPad.setBackground(makePillBg(
                Color.parseColor("#1A1F29"),
                Color.parseColor("#52607A"),
                12,
                1
        ));
        tapPad.setOnTouchListener((v, event) -> {
            if (event.getActionMasked() == MotionEvent.ACTION_DOWN) {
                float ageMs = Math.max(0f, (float) (SystemClock.uptimeMillis() - event.getEventTime()));
                float delta = nativeTapCalibration(ageMs);
                float[] sum = nativeGetCalibrationSummary();
                int count = sum != null && sum.length >= 1 ? Math.round(sum[0]) : 0;
                float mean = sum != null && sum.length >= 2 ? sum[1] : 0f;
                float jitter = sum != null && sum.length >= 3 ? sum[2] : 0f;
                calMeasuredOffset = Math.max(-300, Math.min(300, -Math.round(mean)));

                calLastDeltaText.setText(String.format(Locale.US, "방금 탭: %+d ms", Math.round(delta)));
                calStatusText.setText(String.format(
                        Locale.US,
                        "측정 %d회 · 권장 싱크 %+d ms (편차 ±%.1f ms)",
                        count, calMeasuredOffset, jitter
                ));
                calApplyBtn.setEnabled(count >= 4);
                return true;
            }
            return false;
        });
        LinearLayout.LayoutParams padLp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, dp(140));
        padLp.bottomMargin = dp(12);
        card.addView(tapPad, padLp);

        calLastDeltaText = new TextView(this);
        calLastDeltaText.setText("대기 중");
        calLastDeltaText.setTextColor(Color.parseColor("#E2E8F0"));
        calLastDeltaText.setTextSize(TypedValue.COMPLEX_UNIT_SP, 14f);
        calLastDeltaText.setTypeface(Typeface.DEFAULT_BOLD);
        calLastDeltaText.setGravity(Gravity.CENTER);
        card.addView(calLastDeltaText);

        calStatusText = new TextView(this);
        calStatusText.setText("최소 4회 이상 탭하면 권장 오프셋이 계산됩니다.");
        calStatusText.setTextColor(Color.parseColor("#94A3B8"));
        calStatusText.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f);
        calStatusText.setGravity(Gravity.CENTER);
        LinearLayout.LayoutParams stLp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        stLp.topMargin = dp(4);
        stLp.bottomMargin = dp(16);
        card.addView(calStatusText, stLp);

        LinearLayout btnRow = new LinearLayout(this);
        btnRow.setOrientation(LinearLayout.HORIZONTAL);

        Button cancelBtn = makeActionBtn("취소",
                Color.parseColor("#181C24"), Color.parseColor("#3A404E"), Color.parseColor("#CBD5E1"));
        cancelBtn.setOnClickListener(v -> closeCalibrationOverlay(false));
        LinearLayout.LayoutParams c1 = new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f);
        c1.rightMargin = dp(8);
        btnRow.addView(cancelBtn, c1);

        calApplyBtn = makeActionBtn("측정값 적용",
                Color.parseColor("#F1F5F9"), Color.parseColor("#F1F5F9"), Color.parseColor("#0B0D12"));
        calApplyBtn.setEnabled(false);
        calApplyBtn.setOnClickListener(v -> closeCalibrationOverlay(true));
        btnRow.addView(calApplyBtn, new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1.4f));
        card.addView(btnRow);

        int maxW = Math.min(getResources().getDisplayMetrics().widthPixels - dp(32), dp(380));
        backdrop.addView(card, new FrameLayout.LayoutParams(maxW, ViewGroup.LayoutParams.WRAP_CONTENT, Gravity.CENTER));
        return backdrop;
    }

    private FrameLayout buildResultOverlay() {
        FrameLayout backdrop = new FrameLayout(this);
        backdrop.setBackgroundColor(Color.parseColor("#DC050608"));
        backdrop.setClickable(true);
        backdrop.setFocusable(true);

        LinearLayout card = new LinearLayout(this);
        card.setOrientation(LinearLayout.VERTICAL);
        card.setPadding(dp(20), dp(20), dp(20), dp(20));
        card.setBackground(makePillBg(
                Color.parseColor("#FA111318"),
                Color.parseColor("#2E3440"),
                12,
                1
        ));

        resGradeText = new TextView(this);
        resGradeText.setText("S");
        resGradeText.setTextColor(Color.WHITE);
        resGradeText.setTextSize(TypedValue.COMPLEX_UNIT_SP, 42f);
        resGradeText.setTypeface(Typeface.DEFAULT_BOLD);
        resGradeText.setGravity(Gravity.CENTER);
        card.addView(resGradeText);

        resScoreText = new TextView(this);
        resScoreText.setTextColor(Color.parseColor("#E2E8F0"));
        resScoreText.setTextSize(TypedValue.COMPLEX_UNIT_SP, 16f);
        resScoreText.setTypeface(Typeface.DEFAULT_BOLD);
        resScoreText.setGravity(Gravity.CENTER);
        card.addView(resScoreText);

        resDetailText = new TextView(this);
        resDetailText.setTextColor(Color.parseColor("#94A3B8"));
        resDetailText.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f);
        resDetailText.setGravity(Gravity.CENTER);
        LinearLayout.LayoutParams dLp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        dLp.topMargin = dp(10);
        dLp.bottomMargin = dp(8);
        card.addView(resDetailText, dLp);

        resOffsetText = new TextView(this);
        resOffsetText.setTextColor(Color.parseColor("#CBD5E1"));
        resOffsetText.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f);
        resOffsetText.setGravity(Gravity.CENTER);
        LinearLayout.LayoutParams oLp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        oLp.bottomMargin = dp(14);
        card.addView(resOffsetText, oLp);

        resAutoSyncBtn = makeActionBtn("평균 오차로 싱크 보정",
                Color.parseColor("#1B2230"), Color.parseColor("#52607A"), Color.parseColor("#F8FAFC"));
        resAutoSyncBtn.setOnClickListener(v -> {
            audioOffsetMs = Math.max(-300, Math.min(300, audioOffsetMs + resSuggestedDelta));
            updateSettingsValuesUI();
            persistAndApplySettings();
            resAutoSyncBtn.setEnabled(false);
            showToast("싱크 보정 적용 (" + (audioOffsetMs >= 0 ? "+" : "") + audioOffsetMs + "ms)");
        });
        LinearLayout.LayoutParams asLp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        asLp.bottomMargin = dp(10);
        card.addView(resAutoSyncBtn, asLp);

        LinearLayout btnRow = new LinearLayout(this);
        btnRow.setOrientation(LinearLayout.HORIZONTAL);

        Button retryBtn = makeActionBtn("다시 플레이",
                Color.parseColor("#F1F5F9"), Color.parseColor("#F1F5F9"), Color.parseColor("#0B0D12"));
        retryBtn.setOnClickListener(v -> {
            closeResultOverlay();
            nativeRestartTrack();
        });
        LinearLayout.LayoutParams r1 = new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1.2f);
        r1.rightMargin = dp(8);
        btnRow.addView(retryBtn, r1);

        Button settingsBtn = makeActionBtn("설정 / 곡 변경",
                Color.parseColor("#181C24"), Color.parseColor("#3A404E"), Color.parseColor("#CBD5E1"));
        settingsBtn.setOnClickListener(v -> {
            closeResultOverlay();
            openSettingsOverlay();
        });
        btnRow.addView(settingsBtn, new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
        card.addView(btnRow);

        int maxW = Math.min(getResources().getDisplayMetrics().widthPixels - dp(32), dp(360));
        backdrop.addView(card, new FrameLayout.LayoutParams(maxW, ViewGroup.LayoutParams.WRAP_CONTENT, Gravity.CENTER));
        return backdrop;
    }

    private void showResultOverlay(float[] summary) {
        if (summary == null || summary.length < 13) return;
        int score = Math.round(summary[0]);
        float acc = summary[1];
        int maxCombo = Math.round(summary[2]);
        float meanOffset = summary[3];
        int cMax = Math.round(summary[4]);
        int c300 = Math.round(summary[5]);
        int c200 = Math.round(summary[6]);
        int c100 = Math.round(summary[7]);
        int c50 = Math.round(summary[8]);
        int cMiss = Math.round(summary[9]);
        boolean failed = summary[10] > 0.5f;
        int early = Math.round(summary[11]);
        int late = Math.round(summary[12]);

        String grade = failed ? "F"
                : (acc >= 99.999f && cMiss == 0) ? "SS"
                : (acc >= 95f && cMiss == 0) ? "S"
                : (acc >= 90f) ? "A"
                : (acc >= 80f) ? "B"
                : (acc >= 70f) ? "C" : "D";

        resGradeText.setText(grade + (cMiss == 0 && !failed ? "  FC" : ""));
        resScoreText.setText(String.format(Locale.US, "%07d  ·  %.2f%%  ·  MAX %d", score, acc, maxCombo));
        resDetailText.setText(String.format(
                Locale.US,
                "MAX %d  /  300 %d  /  200 %d\n100 %d  /  50 %d  /  MISS %d\nFAST %d  ·  SLOW %d",
                cMax, c300, c200, c100, c50, cMiss, early, late
        ));
        resSuggestedDelta = -Math.round(meanOffset);
        resOffsetText.setText(String.format(
                Locale.US,
                "평균 오차: %+.1f ms  (현재 싱크 %+d ms)",
                meanOffset, audioOffsetMs
        ));
        resAutoSyncBtn.setVisibility(Math.abs(meanOffset) >= 2.0f ? View.VISIBLE : View.GONE);
        resAutoSyncBtn.setEnabled(true);
        resAutoSyncBtn.setText(String.format(Locale.US, "평균 오차로 싱크 보정 (%+d ms)", resSuggestedDelta));

        resultVisible = true;
        resultOverlay.setVisibility(View.VISIBLE);
    }

    private void closeResultOverlay() {
        resultVisible = false;
        if (resultOverlay != null) {
            resultOverlay.setVisibility(View.GONE);
        }
    }

    private void openCalibrationOverlay() {
        calibrationVisible = true;
        calMeasuredOffset = audioOffsetMs;
        calLastDeltaText.setText("대기 중");
        calStatusText.setText(String.format(
                Locale.US, "기기 오디오 버퍼 지연 약 %.1f ms · 4회 이상 탭하세요", nativeGetAudioLatencyMs()));
        calApplyBtn.setEnabled(false);
        if (settingsOverlay != null) settingsOverlay.setVisibility(View.GONE);
        if (calibrationOverlay != null) calibrationOverlay.setVisibility(View.VISIBLE);
        nativeStartCalibration();
    }

    private void closeCalibrationOverlay(boolean apply) {
        nativeStopCalibration();
        calibrationVisible = false;
        if (calibrationOverlay != null) calibrationOverlay.setVisibility(View.GONE);
        if (apply) {
            audioOffsetMs = calMeasuredOffset;
            updateSettingsValuesUI();
            persistAndApplySettings();
            showToast("싱크 적용됨 (" + (audioOffsetMs >= 0 ? "+" : "") + audioOffsetMs + "ms)");
        }
        if (settingsVisible && settingsOverlay != null) {
            settingsOverlay.setVisibility(View.VISIBLE);
        }
    }

    private void addOffsetQuickBtn(LinearLayout parent, String label, int deltaOrZero, boolean marginRight) {
        Button b = makeHudButton(
                label,
                Color.parseColor("#181C24"),
                Color.parseColor("#323846"),
                Color.parseColor("#CBD5E1")
        );
        b.setTextSize(TypedValue.COMPLEX_UNIT_SP, 10.5f);
        b.setPadding(dp(2), dp(6), dp(2), dp(6));
        b.setOnClickListener(v -> {
            if (deltaOrZero == 0) {
                audioOffsetMs = 0;
            } else {
                audioOffsetMs = Math.max(-300, Math.min(300, audioOffsetMs + deltaOrZero));
            }
            updateSettingsValuesUI();
            persistAndApplySettings();
        });
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(
                0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f);
        if (marginRight) lp.rightMargin = dp(3);
        parent.addView(b, lp);
    }

    private TextView makeSectionLabel(String text) {
        TextView tv = new TextView(this);
        tv.setText(text);
        tv.setTextColor(Color.parseColor("#E2E8F0"));
        tv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13f);
        tv.setTypeface(Typeface.DEFAULT_BOLD);
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        lp.bottomMargin = dp(6);
        tv.setLayoutParams(lp);
        return tv;
    }

    private LinearLayout makeSliderHeader(String label, TextView valueView) {
        LinearLayout row = new LinearLayout(this);
        row.setOrientation(LinearLayout.HORIZONTAL);
        row.setGravity(Gravity.CENTER_VERTICAL);

        TextView lbl = new TextView(this);
        lbl.setText(label);
        lbl.setTextColor(Color.parseColor("#E2E8F0"));
        lbl.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13f);
        lbl.setTypeface(Typeface.DEFAULT_BOLD);
        row.addView(lbl, new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));

        valueView.setTextColor(Color.parseColor("#F8FAFC"));
        valueView.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13f);
        valueView.setTypeface(Typeface.DEFAULT_BOLD);
        row.addView(valueView);
        return row;
    }

    private SeekBar makeStyledSeekBar(int max) {
        SeekBar sb = new SeekBar(this);
        sb.setMax(max);
        ColorStateList accent = ColorStateList.valueOf(Color.parseColor("#E2E8F0"));
        sb.setProgressTintList(accent);
        sb.setThumbTintList(accent);
        return sb;
    }

    private LinearLayout.LayoutParams makeSliderLp() {
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        lp.topMargin = dp(2);
        lp.bottomMargin = dp(12);
        return lp;
    }

    private LinearLayout.LayoutParams makeSliderLpTight() {
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        lp.topMargin = dp(2);
        lp.bottomMargin = dp(6);
        return lp;
    }

    private Button makeChoiceBtn(String text) {
        Button b = new Button(this);
        b.setText(text);
        b.setAllCaps(false);
        b.setTextSize(TypedValue.COMPLEX_UNIT_SP, 11.5f);
        b.setTypeface(Typeface.DEFAULT_BOLD);
        b.setMinHeight(0);
        b.setMinimumHeight(0);
        b.setPadding(dp(6), dp(9), dp(6), dp(9));
        return b;
    }

    private Button makeActionBtn(String text, int fill, int stroke, int textCol) {
        Button b = new Button(this);
        b.setText(text);
        b.setAllCaps(false);
        b.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f);
        b.setTypeface(Typeface.DEFAULT_BOLD);
        b.setTextColor(textCol);
        b.setMinHeight(0);
        b.setMinimumHeight(0);
        b.setPadding(dp(10), dp(10), dp(10), dp(10));
        b.setBackground(makePillBg(fill, stroke, 8, 1));
        return b;
    }

    private LinearLayout makeToggleRow(String titleText, String descText, Switch sw) {
        LinearLayout row = new LinearLayout(this);
        row.setOrientation(LinearLayout.HORIZONTAL);
        row.setGravity(Gravity.CENTER_VERTICAL);
        row.setPadding(dp(12), dp(9), dp(12), dp(9));
        row.setBackground(makePillBg(
                Color.parseColor("#151820"),
                Color.parseColor("#252A36"),
                8,
                1
        ));
        LinearLayout.LayoutParams rLp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        rLp.bottomMargin = dp(7);
        row.setLayoutParams(rLp);

        LinearLayout textCol = new LinearLayout(this);
        textCol.setOrientation(LinearLayout.VERTICAL);
        TextView t = new TextView(this);
        t.setText(titleText);
        t.setTextColor(Color.parseColor("#F1F5F9"));
        t.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13f);
        t.setTypeface(Typeface.DEFAULT_BOLD);
        textCol.addView(t);

        TextView d = new TextView(this);
        d.setText(descText);
        d.setTextColor(Color.parseColor("#8B95A5"));
        d.setTextSize(TypedValue.COMPLEX_UNIT_SP, 11f);
        textCol.addView(d);

        row.addView(textCol, new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
        sw.setThumbTintList(ColorStateList.valueOf(Color.parseColor("#E2E8F0")));
        sw.setTrackTintList(ColorStateList.valueOf(Color.parseColor("#333B4A")));
        row.addView(sw);
        row.setOnClickListener(v -> sw.toggle());
        return row;
    }

    private void styleChoiceButton(Button btn, boolean active) {
        if (active) {
            btn.setBackground(makePillBg(
                    Color.parseColor("#232936"),
                    Color.parseColor("#E2E8F0"),
                    8,
                    1
            ));
            btn.setTextColor(Color.WHITE);
        } else {
            btn.setBackground(makePillBg(
                    Color.parseColor("#14171E"),
                    Color.parseColor("#252A36"),
                    8,
                    1
            ));
            btn.setTextColor(Color.parseColor("#8B95A5"));
        }
    }

    private void updateSettingsValuesUI() {
        syncingUi = true;
        try {
            if (speedSeek != null) speedSeek.setProgress(Math.max(0, Math.min(28, scrollSpeed - 12)));
            if (speedValText != null) speedValText.setText(String.valueOf(scrollSpeed));

            if (offsetSeek != null) offsetSeek.setProgress(Math.max(0, Math.min(600, audioOffsetMs + 300)));
            if (offsetValText != null) {
                offsetValText.setText((audioOffsetMs >= 0 ? "+" : "") + audioOffsetMs + " ms");
            }

            if (hitPosSeek != null) hitPosSeek.setProgress(Math.max(0, Math.min(20, hitPosPct - 70)));
            if (hitPosValText != null) hitPosValText.setText(hitPosPct + "%");

            if (judgePosSeek != null) judgePosSeek.setProgress(Math.max(0, Math.min(33, judgePosPct - 12)));
            if (judgePosValText != null) judgePosValText.setText(judgePosPct + "% (상단)");

            if (scaleSeek != null) scaleSeek.setProgress(Math.max(0, Math.min(35, noteScalePct - 80)));
            if (scaleValText != null) scaleValText.setText(noteScalePct + "%");

            for (int i = 0; i < skinBtns.length; i++) {
                if (skinBtns[i] != null) styleChoiceButton(skinBtns[i], skinStyle == i);
            }
            for (int i = 0; i < themeBtns.length; i++) {
                if (themeBtns[i] != null) styleChoiceButton(themeBtns[i], laneTheme == i);
            }

            if (bgmSeek != null) bgmSeek.setProgress(Math.max(0, Math.min(100, bgmVolPct)));
            if (bgmValText != null) bgmValText.setText(bgmVolPct + "%");

            if (sfxSeek != null) sfxSeek.setProgress(Math.max(0, Math.min(100, sfxVolPct)));
            if (sfxValText != null) sfxValText.setText(sfxVolPct == 0 ? "OFF (0%)" : (sfxVolPct + "%"));

            if (upscrollSwitch != null) upscrollSwitch.setChecked(upscroll);
            if (mirrorSwitch != null) mirrorSwitch.setChecked(mirrorMode);
            if (noFailSwitch != null) noFailSwitch.setChecked(noFail);
            if (effectsSwitch != null) effectsSwitch.setChecked(effectsEnabled);
            if (slideSwitch != null) slideSwitch.setChecked(slideInput);
            if (fpsSwitch != null) fpsSwitch.setChecked(showFps);
            if (autoPlaySwitch != null) autoPlaySwitch.setChecked(autoPlay);
        } finally {
            syncingUi = false;
        }
    }

    private void refreshTrackListUI() {
        if (trackListContainer == null) return;
        trackListContainer.removeAllViews();

        String[] titles = nativeGetTrackTitles();
        int currentIdx = nativeGetCurrentTrackIndex();
        if (titles == null) return;

        for (int i = 0; i < titles.length; i++) {
            final int idx = i;
            boolean active = (i == currentIdx);
            Button item = makeChoiceBtn(titles[i]);
            item.setGravity(Gravity.START | Gravity.CENTER_VERTICAL);
            item.setPadding(dp(12), dp(9), dp(12), dp(9));
            styleChoiceButton(item, active);
            item.setOnClickListener(v -> selectTrackFromUI(idx));
            LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(
                    ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
            lp.bottomMargin = dp(6);
            trackListContainer.addView(item, lp);
        }
    }

    private File getImportedAudioForTrack(int idx) {
        synchronized (audioStateLock) {
            if (idx >= 0 && idx < importedTrackAudioFiles.size()) {
                return importedTrackAudioFiles.get(idx);
            }
            return null;
        }
    }

    private DecodedPcm getCachedPcm(String key) {
        synchronized (audioStateLock) {
            return decodedAudioCache.get(key);
        }
    }

    private void putCachedPcm(String key, DecodedPcm pcm) {
        if (key == null || key.isEmpty() || pcm == null || pcm.samples == null) return;
        synchronized (audioStateLock) {
            decodedAudioCache.put(key, pcm);
            while (decodedAudioCache.size() > 3) {
                String oldestKey = decodedAudioCache.keySet().iterator().next();
                decodedAudioCache.remove(oldestKey);
            }
        }
    }

    private void selectTrackFromUI(final int idx) {
        final int seq = trackSelectSeq.incrementAndGet();
        final File targetAudio = getImportedAudioForTrack(idx);

        if (targetAudio == null || !targetAudio.exists() || nativeIsTrackAudioReady(idx)) {
            nativeSelectTrack(idx);
            refreshTrackListUI();
            showToast("채보 변경됨");
            return;
        }

        final String audioKey = targetAudio.getAbsolutePath();
        DecodedPcm cached = getCachedPcm(audioKey);
        if (cached != null && cached.samples != null && cached.samples.length > 0) {
            nativeSelectTrackWithAudio(idx, cached.samples, cached.sampleRate, cached.channels);
            refreshTrackListUI();
            showToast("채보 및 음원 변경됨");
            return;
        }

        showToast("음원 불러오는 중...");
        importExecutor.execute(() -> {
            DecodedPcm decoded = null;
            try {
                decoded = decodeAudioToPcm(targetAudio);
            } catch (Exception e) {
                Log.w(TAG, "Per-track audio decode failed", e);
            }
            if (seq != trackSelectSeq.get()) return;
            if (decoded != null && decoded.samples != null && decoded.samples.length > 0) {
                putCachedPcm(audioKey, decoded);
                nativeSelectTrackWithAudio(idx, decoded.samples, decoded.sampleRate, decoded.channels);
                runOnUiThread(() -> {
                    refreshTrackListUI();
                    showToast("채보 및 음원 변경됨");
                });
            } else {
                nativeSelectTrackWithAudio(idx, null, 0, 0);
                runOnUiThread(() -> {
                    refreshTrackListUI();
                    showToast("채보 변경됨 (내장 신스 재생)");
                });
            }
        });
    }

    private void openSettingsOverlay() {
        closeResultOverlay();
        settingsVisible = true;
        nativeSetPaused(true);
        refreshTrackListUI();
        updateSettingsValuesUI();
        if (settingsOverlay != null) {
            settingsOverlay.setVisibility(View.VISIBLE);
        }
    }

    private void closeSettingsOverlay() {
        settingsVisible = false;
        if (settingsOverlay != null) {
            settingsOverlay.setVisibility(View.GONE);
        }
        nativeSetPaused(false);
        applyImmersiveMode();
    }

    private void loadSavedSettings() {
        SharedPreferences prefs = getSharedPreferences(PREFS_NAME, MODE_PRIVATE);
        scrollSpeed = prefs.getInt(KEY_SCROLL_SPEED, 24);
        audioOffsetMs = prefs.getInt(KEY_AUDIO_OFFSET, 0);
        hitPosPct = prefs.getInt(KEY_HIT_POS, 84);
        judgePosPct = prefs.getInt(KEY_JUDGE_POS, 15);
        skinStyle = prefs.getInt(KEY_SKIN_STYLE, 0);
        noteScalePct = prefs.getInt(KEY_NOTE_SCALE, 96);
        upscroll = prefs.getBoolean(KEY_UPSCROLL, false);
        laneTheme = prefs.getInt(KEY_LANE_THEME, 0);
        autoPlay = prefs.getBoolean(KEY_AUTO_PLAY, false);
        mirrorMode = prefs.getBoolean(KEY_MIRROR, false);
        noFail = prefs.getBoolean(KEY_NO_FAIL, true);
        effectsEnabled = prefs.getBoolean(KEY_EFFECTS, true);
        slideInput = prefs.getBoolean(KEY_SLIDE_INPUT, false);
        showFps = prefs.getBoolean(KEY_SHOW_FPS, true);
        bgmVolPct = prefs.getInt(KEY_BGM_VOL, 80);
        sfxVolPct = prefs.getInt(KEY_SFX_VOL, 0); // Default OFF (0%)
    }

    private void persistAndApplySettings() {
        SharedPreferences.Editor ed = getSharedPreferences(PREFS_NAME, MODE_PRIVATE).edit();
        ed.putInt(KEY_SCROLL_SPEED, scrollSpeed);
        ed.putInt(KEY_AUDIO_OFFSET, audioOffsetMs);
        ed.putInt(KEY_HIT_POS, hitPosPct);
        ed.putInt(KEY_JUDGE_POS, judgePosPct);
        ed.putInt(KEY_SKIN_STYLE, skinStyle);
        ed.putInt(KEY_NOTE_SCALE, noteScalePct);
        ed.putBoolean(KEY_UPSCROLL, upscroll);
        ed.putInt(KEY_LANE_THEME, laneTheme);
        ed.putBoolean(KEY_AUTO_PLAY, autoPlay);
        ed.putBoolean(KEY_MIRROR, mirrorMode);
        ed.putBoolean(KEY_NO_FAIL, noFail);
        ed.putBoolean(KEY_EFFECTS, effectsEnabled);
        ed.putBoolean(KEY_SLIDE_INPUT, slideInput);
        ed.putBoolean(KEY_SHOW_FPS, showFps);
        ed.putInt(KEY_BGM_VOL, bgmVolPct);
        ed.putInt(KEY_SFX_VOL, sfxVolPct);
        ed.apply();

        applyCurrentSettingsToNative();
    }

    private void applyCurrentSettingsToNative() {
        nativeApplySettings(
                scrollSpeed,
                audioOffsetMs,
                hitPosPct,
                judgePosPct,
                skinStyle,
                noteScalePct,
                upscroll,
                laneTheme,
                autoPlay,
                mirrorMode,
                noFail,
                effectsEnabled,
                slideInput,
                showFps,
                bgmVolPct / 100f,
                sfxVolPct / 100f
        );
    }

    // External / Bluetooth Keyboard 4K support (D/F/J/K, Arrows, Esc, R)
    private static int mapKeyCodeToLane(int keyCode) {
        switch (keyCode) {
            case KeyEvent.KEYCODE_D:
            case KeyEvent.KEYCODE_S:
            case KeyEvent.KEYCODE_DPAD_LEFT:
                return 0;
            case KeyEvent.KEYCODE_F:
            case KeyEvent.KEYCODE_DPAD_DOWN:
                return 1;
            case KeyEvent.KEYCODE_J:
            case KeyEvent.KEYCODE_DPAD_UP:
                return 2;
            case KeyEvent.KEYCODE_K:
            case KeyEvent.KEYCODE_L:
            case KeyEvent.KEYCODE_DPAD_RIGHT:
                return 3;
            default:
                return -1;
        }
    }

    @Override
    public boolean onKeyDown(int keyCode, KeyEvent event) {
        if (event.getRepeatCount() == 0) {
            if (keyCode == KeyEvent.KEYCODE_ESCAPE) {
                if (calibrationVisible) closeCalibrationOverlay(false);
                else if (settingsVisible) closeSettingsOverlay();
                else openSettingsOverlay();
                return true;
            }
            if (keyCode == KeyEvent.KEYCODE_R && !settingsVisible && !calibrationVisible) {
                closeResultOverlay();
                nativeRestartTrack();
                return true;
            }
            int lane = mapKeyCodeToLane(keyCode);
            if (lane >= 0 && !settingsVisible && !calibrationVisible && !resultVisible) {
                float ageMs = Math.max(0f, (float) (SystemClock.uptimeMillis() - event.getEventTime()));
                nativeOnKeyLane(lane, true, ageMs);
                return true;
            }
        }
        return super.onKeyDown(keyCode, event);
    }

    @Override
    public boolean onKeyUp(int keyCode, KeyEvent event) {
        int lane = mapKeyCodeToLane(keyCode);
        if (lane >= 0) {
            float ageMs = Math.max(0f, (float) (SystemClock.uptimeMillis() - event.getEventTime()));
            nativeOnKeyLane(lane, false, ageMs);
            return true;
        }
        return super.onKeyUp(keyCode, event);
    }

    @Override
    @SuppressWarnings("deprecation")
    public void onBackPressed() {
        if (calibrationVisible) {
            closeCalibrationOverlay(false);
            return;
        }
        if (resultVisible) {
            closeResultOverlay();
            openSettingsOverlay();
            return;
        }
        if (settingsVisible) {
            closeSettingsOverlay();
            return;
        }
        super.onBackPressed();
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

    private abstract static class SimpleSeekListener implements SeekBar.OnSeekBarChangeListener {
        @Override
        public void onStartTrackingTouch(SeekBar seekBar) {}

        @Override
        public void onStopTrackingTouch(SeekBar seekBar) {}
    }

    /** Custom GLSurfaceView with simultaneous multi-touch, historical batching, and safe EGL fallback. */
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
            if (settingsVisible || calibrationVisible || resultVisible) return true;

            final int action = event.getActionMasked();
            final long nowMs = SystemClock.uptimeMillis();
            final float ageMs = Math.max(0f, (float) (nowMs - event.getEventTime()));

            if (action == MotionEvent.ACTION_CANCEL) {
                for (int i = 0; i < event.getPointerCount(); i++) {
                    nativeOnTouch(action, event.getPointerId(i), event.getX(i), event.getY(i), ageMs);
                }
                return true;
            }

            if (action == MotionEvent.ACTION_MOVE && slideInput) {
                final int ptrCount = event.getPointerCount();
                final int histSize = event.getHistorySize();
                for (int h = 0; h < histSize; h++) {
                    final float hAge = Math.max(0f, (float) (nowMs - event.getHistoricalEventTime(h)));
                    for (int p = 0; p < ptrCount; p++) {
                        nativeOnTouch(action, event.getPointerId(p),
                                event.getHistoricalX(p, h), event.getHistoricalY(p, h), hAge);
                    }
                }
                for (int p = 0; p < ptrCount; p++) {
                    nativeOnTouch(action, event.getPointerId(p), event.getX(p), event.getY(p), ageMs);
                }
                return true;
            }

            if (action == MotionEvent.ACTION_DOWN
                    || action == MotionEvent.ACTION_POINTER_DOWN
                    || action == MotionEvent.ACTION_UP
                    || action == MotionEvent.ACTION_POINTER_UP) {
                final int idx = event.getActionIndex();
                final int ptrId = event.getPointerId(idx);
                nativeOnTouch(action, ptrId, event.getX(idx), event.getY(idx), ageMs);
                return true;
            }
            return true;
        }
    }

    private final class ManiaRenderer implements GLSurfaceView.Renderer {
        private int pollTick = 0;

        @Override
        public void onSurfaceCreated(GL10 gl, EGLConfig config) {
            boolean ok = nativeInitGL();
            if (!ok) {
                showToast("그래픽 초기화 실패");
            } else {
                applyCurrentSettingsToNative();
            }
        }

        @Override
        public void onSurfaceChanged(GL10 gl, int width, int height) {
            nativeResize(width, height);
        }

        @Override
        public void onDrawFrame(GL10 gl) {
            nativeRenderFrame();
            if (++pollTick >= 15) {
                pollTick = 0;
                final float[] summary = nativePollPlaySummary();
                if (summary != null) {
                    runOnUiThread(() -> showResultOverlay(summary));
                }
            }
        }
    }

    private static final class FallbackMsaaConfigChooser implements GLSurfaceView.EGLConfigChooser {
        private static final int EGL_OPENGL_ES2_BIT = 4;

        @Override
        public EGLConfig chooseConfig(EGL10 egl, EGLDisplay display) {
            int[][] candidates = new int[][]{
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
                    {
                            EGL10.EGL_RENDERABLE_TYPE, EGL_OPENGL_ES2_BIT,
                            EGL10.EGL_SURFACE_TYPE, EGL10.EGL_WINDOW_BIT,
                            EGL10.EGL_RED_SIZE, 8,
                            EGL10.EGL_GREEN_SIZE, 8,
                            EGL10.EGL_BLUE_SIZE, 8,
                            EGL10.EGL_ALPHA_SIZE, 8,
                            EGL10.EGL_NONE
                    },
                    {
                            EGL10.EGL_RENDERABLE_TYPE, EGL_OPENGL_ES2_BIT,
                            EGL10.EGL_SURFACE_TYPE, EGL10.EGL_WINDOW_BIT,
                            EGL10.EGL_RED_SIZE, 5,
                            EGL10.EGL_GREEN_SIZE, 6,
                            EGL10.EGL_BLUE_SIZE, 5,
                            EGL10.EGL_NONE
                    },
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
                showToast("파일 선택기를 열지 못했습니다");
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
        trackSelectSeq.incrementAndGet();
        showToast("채보 불러오는 중...");
        importExecutor.execute(() -> {
            try {
                byte[] rawBytes = readAllBytes(uri);
                if (rawBytes == null || rawBytes.length < 16) {
                    showToast("파일을 읽을 수 없습니다");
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
                    int[] accepted = nativeOnBeatmapImported(
                            new String[]{osuText},
                            new String[]{""},
                            "",
                            null,
                            0,
                            0
                    );
                    if (accepted != null && accepted.length > 0) {
                        synchronized (audioStateLock) {
                            importedTrackAudioFiles = new ArrayList<>();
                            importedTrackAudioFiles.add(null);
                            decodedAudioCache.clear();
                        }
                        runOnUiThread(() -> {
                            closeResultOverlay();
                            if (settingsVisible) refreshTrackListUI();
                        });
                        showToast(".osu 불러오기 완료");
                    } else {
                        showToast("유효한 .osu 파일이 아닙니다");
                    }
                }
            } catch (Exception e) {
                Log.e(TAG, "Import failed", e);
                showToast("채보 불러오기 실패");
            }
        });
    }

    private static final class OsuEntry {
        final String text;
        final String dirLower;

        OsuEntry(String text, String dirLower) {
            this.text = text;
            this.dirLower = dirLower;
        }
    }

    private static String normalizeZipPath(String raw) {
        if (raw == null) return "";
        String s = raw.replace('\\', '/').trim();
        while (s.startsWith("/")) s = s.substring(1);
        while (s.startsWith("./")) s = s.substring(2);
        return s;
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

        List<OsuEntry> osu4k = new ArrayList<>();
        List<OsuEntry> osuOther = new ArrayList<>();
        Map<String, File> audioByRelPath = new LinkedHashMap<>();
        Map<String, File> audioByBaseName = new LinkedHashMap<>();
        int audioCounter = 0;

        try (InputStream is = getContentResolver().openInputStream(uri);
             ZipInputStream zis = new ZipInputStream(is)) {
            ZipEntry entry;
            byte[] buf = new byte[16384];
            while ((entry = zis.getNextEntry()) != null) {
                if (entry.isDirectory()) {
                    zis.closeEntry();
                    continue;
                }
                String normPath = normalizeZipPath(entry.getName());
                String normLower = normPath.toLowerCase(Locale.ROOT);
                int slashIdx = normLower.lastIndexOf('/');
                String dirLower = slashIdx >= 0 ? normLower.substring(0, slashIdx) : "";
                String baseName = slashIdx >= 0 ? normPath.substring(slashIdx + 1) : normPath;
                String baseLower = baseName.toLowerCase(Locale.ROOT);

                if (baseLower.endsWith(".osu")) {
                    ByteArrayOutputStream baos = new ByteArrayOutputStream();
                    int n;
                    while ((n = zis.read(buf)) > 0) {
                        baos.write(buf, 0, n);
                    }
                    String text = baos.toString(StandardCharsets.UTF_8.name());
                    OsuEntry parsed = new OsuEntry(text, dirLower);
                    if (is4kBeatmap(text)) {
                        osu4k.add(parsed);
                    } else {
                        osuOther.add(parsed);
                    }
                } else if (baseLower.endsWith(".mp3") || baseLower.endsWith(".ogg")
                        || baseLower.endsWith(".wav") || baseLower.endsWith(".m4a")
                        || baseLower.endsWith(".aac") || baseLower.endsWith(".flac")) {
                    String safeBase = baseName.replaceAll("[^a-zA-Z0-9._-]", "_");
                    File outFile = new File(cacheDir, "a" + (audioCounter++) + "_" + safeBase);
                    try (FileOutputStream fos = new FileOutputStream(outFile)) {
                        int n;
                        while ((n = zis.read(buf)) > 0) {
                            fos.write(buf, 0, n);
                        }
                    }
                    audioByRelPath.put(normLower, outFile);
                    if (!audioByBaseName.containsKey(baseLower)) {
                        audioByBaseName.put(baseLower, outFile);
                    }
                }
                zis.closeEntry();
            }
        }

        List<OsuEntry> chosen = !osu4k.isEmpty() ? osu4k : osuOther;
        if (chosen.isEmpty()) {
            showToast(".osz 안에 .osu 채보가 없습니다");
            return;
        }

        String[] osuArray = new String[chosen.size()];
        String[] audioKeys = new String[chosen.size()];
        List<File> matchedPerChart = new ArrayList<>(chosen.size());
        Map<String, Boolean> distinctAudioPaths = new HashMap<>();

        for (int i = 0; i < chosen.size(); i++) {
            OsuEntry oe = chosen.get(i);
            osuArray[i] = oe.text;
            File matched = findMatchingAudio(oe.text, oe.dirLower, audioByRelPath, audioByBaseName);
            matchedPerChart.add(matched);
            if (matched != null) {
                String abs = matched.getAbsolutePath();
                audioKeys[i] = abs;
                distinctAudioPaths.put(abs, Boolean.TRUE);
            } else {
                audioKeys[i] = "";
            }
        }

        File firstAudio = matchedPerChart.get(0);
        String initialAudioKey = firstAudio != null ? firstAudio.getAbsolutePath() : "";
        DecodedPcm firstPcm = null;
        if (firstAudio != null) {
            try {
                firstPcm = decodeAudioToPcm(firstAudio);
            } catch (Exception e) {
                Log.w(TAG, "Initial audio decode fallback to synth", e);
            }
        }

        int[] accepted;
        if (firstPcm != null && firstPcm.samples != null && firstPcm.samples.length > 0) {
            accepted = nativeOnBeatmapImported(
                    osuArray, audioKeys, initialAudioKey,
                    firstPcm.samples, firstPcm.sampleRate, firstPcm.channels
            );
        } else {
            accepted = nativeOnBeatmapImported(osuArray, audioKeys, "", null, 0, 0);
        }

        if (accepted != null && accepted.length > 0) {
            List<File> alignedFiles = new ArrayList<>(accepted.length);
            for (int origIdx : accepted) {
                alignedFiles.add(
                        (origIdx >= 0 && origIdx < matchedPerChart.size())
                                ? matchedPerChart.get(origIdx)
                                : null
                );
            }
            synchronized (audioStateLock) {
                importedTrackAudioFiles = alignedFiles;
                decodedAudioCache.clear();
            }
            if (firstPcm != null && firstPcm.samples != null && !initialAudioKey.isEmpty()) {
                putCachedPcm(initialAudioKey, firstPcm);
            }

            File actualFirstAudio = alignedFiles.get(0);
            if (actualFirstAudio != null && !actualFirstAudio.getAbsolutePath().equals(initialAudioKey)) {
                try {
                    DecodedPcm altPcm = decodeAudioToPcm(actualFirstAudio);
                    if (altPcm != null && altPcm.samples != null && altPcm.samples.length > 0) {
                        putCachedPcm(actualFirstAudio.getAbsolutePath(), altPcm);
                        nativeSelectTrackWithAudio(0, altPcm.samples, altPcm.sampleRate, altPcm.channels);
                    }
                } catch (Exception e) {
                    Log.w(TAG, "Fallback first track decode failed", e);
                }
            }

            runOnUiThread(() -> {
                closeResultOverlay();
                if (settingsVisible) refreshTrackListUI();
            });

            int audioCnt = distinctAudioPaths.size();
            String msg = audioCnt > 0
                    ? accepted.length + "개 채보 · " + audioCnt + "개 음원 불러오기 완료"
                    : accepted.length + "개 채보 불러오기 완료";
            showToast(msg);
        } else {
            showToast("채보 파싱 실패");
        }
    }

    private static boolean is4kBeatmap(String text) {
        boolean isMania = false;
        boolean is4k = false;
        String clean = (!text.isEmpty() && text.charAt(0) == '\uFEFF') ? text.substring(1) : text;
        String[] lines = clean.split("\\r?\\n");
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

    private static File findMatchingAudio(
            String osuText,
            String osuDirLower,
            Map<String, File> audioByRelPath,
            Map<String, File> audioByBaseName
    ) {
        if (audioByRelPath.isEmpty()) return null;

        String wantedRaw = "";
        String clean = (!osuText.isEmpty() && osuText.charAt(0) == '\uFEFF') ? osuText.substring(1) : osuText;
        String[] lines = clean.split("\\r?\\n");
        for (String raw : lines) {
            String line = raw.trim();
            if (line.equals("[HitObjects]")) break;
            if (line.startsWith("AudioFilename:")) {
                wantedRaw = line.substring(14).trim();
                break;
            }
        }

        String wantedNorm = normalizeZipPath(wantedRaw).toLowerCase(Locale.ROOT);
        if (!wantedNorm.isEmpty()) {
            if (osuDirLower != null && !osuDirLower.isEmpty()) {
                File relHit = audioByRelPath.get(osuDirLower + "/" + wantedNorm);
                if (relHit != null) return relHit;
            }
            File exactHit = audioByRelPath.get(wantedNorm);
            if (exactHit != null) return exactHit;

            int slashIdx = wantedNorm.lastIndexOf('/');
            String wantedBase = slashIdx >= 0 ? wantedNorm.substring(slashIdx + 1) : wantedNorm;
            if (osuDirLower != null && !osuDirLower.isEmpty()) {
                String prefix = osuDirLower + "/";
                for (Map.Entry<String, File> entry : audioByRelPath.entrySet()) {
                    String k = entry.getKey();
                    if (k.startsWith(prefix)) {
                        int s = k.lastIndexOf('/');
                        String b = s >= 0 ? k.substring(s + 1) : k;
                        if (b.equals(wantedBase)) return entry.getValue();
                    }
                }
            }

            File baseHit = audioByBaseName.get(wantedBase);
            if (baseHit != null) return baseHit;
        }

        if (audioByRelPath.size() == 1) {
            return audioByRelPath.values().iterator().next();
        }
        return null;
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
        String p = uri.getLastPathSegment();
        return p != null ? p : "beatmap.osz";
    }
}
