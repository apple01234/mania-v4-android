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
import android.view.DisplayCutout;
import android.view.Gravity;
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
    private static final String PREFS_NAME = "mania_v4_settings_v1";

    private static final String KEY_SCROLL_SPEED = "scroll_speed";
    private static final String KEY_AUDIO_OFFSET = "audio_offset_ms";
    private static final String KEY_HIT_POS = "hit_position_pct";
    private static final String KEY_CIRCLE_NOTES = "circle_notes";
    private static final String KEY_UPSCROLL = "upscroll";
    private static final String KEY_LANE_THEME = "lane_theme";
    private static final String KEY_AUTO_PLAY = "auto_play";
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
    private LinearLayout trackListContainer;

    // Settings UI widgets for live sync & reset
    private SeekBar speedSeek;
    private TextView speedValText;
    private SeekBar offsetSeek;
    private TextView offsetValText;
    private SeekBar hitPosSeek;
    private TextView hitPosValText;
    private Button shapeCircleBtn;
    private Button shapeBarBtn;
    private final Button[] themeBtns = new Button[3];
    private SeekBar bgmSeek;
    private TextView bgmValText;
    private SeekBar sfxSeek;
    private TextView sfxValText;
    private Switch upscrollSwitch;
    private Switch autoPlaySwitch;

    // Persisted settings state
    private int scrollSpeed = 23;
    private int audioOffsetMs = 0;
    private int hitPosPct = 82;
    private boolean circleNotes = true;
    private boolean upscroll = false;
    private int laneTheme = 0;
    private boolean autoPlay = false;
    private int bgmVolPct = 85;
    private int sfxVolPct = 90;
    private boolean settingsVisible = false;
    private boolean syncingUi = false;

    private static native boolean nativeInitGL();
    private static native void nativeResize(int width, int height);
    private static native void nativeSetTopInset(float topInsetPx);
    private static native void nativeRenderFrame();
    private static native int nativeOnTouch(int action, int pointerId, float x, float y, float ageMs);
    private static native void nativeOnPause();
    private static native void nativeOnResume();
    private static native void nativeSetPaused(boolean paused);
    private static native void nativeApplySettings(
            int scrollSpeed,
            int audioOffsetMs,
            int hitPosPct,
            boolean circleNotes,
            boolean upscroll,
            int laneTheme,
            boolean autoPlay,
            float bgmVol,
            float sfxVol
    );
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
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            WindowManager.LayoutParams lp = getWindow().getAttributes();
            lp.layoutInDisplayCutoutMode =
                    WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_SHORT_EDGES;
            getWindow().setAttributes(lp);
        }

        loadSavedSettings();
        applyCurrentSettingsToNative();

        FrameLayout root = new FrameLayout(this);
        root.setBackgroundColor(Color.parseColor("#060914"));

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
        b.setBackground(makePillBg(fillColor, strokeColor, 9, 1));
        b.setElevation(dp(3));
        return b;
    }

    private LinearLayout buildTopHudBar() {
        LinearLayout bar = new LinearLayout(this);
        bar.setOrientation(LinearLayout.HORIZONTAL);
        bar.setGravity(Gravity.CENTER_VERTICAL);

        Button settingsBtn = makeHudButton(
                "\u2699 설정",
                Color.parseColor("#E6101B36"),
                Color.parseColor("#38BDF8"),
                Color.parseColor("#E0F2FE")
        );
        settingsBtn.setOnClickListener(v -> openSettingsOverlay());

        Button loadBtn = makeHudButton(
                "불러오기",
                Color.parseColor("#E60F2422"),
                Color.parseColor("#34D399"),
                Color.parseColor("#D1FAE5")
        );
        loadBtn.setOnClickListener(v -> openBeatmapPicker());

        Button restartBtn = makeHudButton(
                "\u21BB",
                Color.parseColor("#E6151C32"),
                Color.parseColor("#475569"),
                Color.parseColor("#CBD5E1")
        );
        restartBtn.setOnClickListener(v -> {
            nativeRestartTrack();
            showToast("처음부터 다시 시작해요.");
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
        backdrop.setBackgroundColor(Color.parseColor("#C804060E"));
        backdrop.setClickable(true);
        backdrop.setFocusable(true);
        backdrop.setOnClickListener(v -> closeSettingsOverlay());

        LinearLayout card = new LinearLayout(this);
        card.setOrientation(LinearLayout.VERTICAL);
        card.setBackground(makePillBg(
                Color.parseColor("#FA0F1426"),
                Color.parseColor("#334155"),
                18,
                1
        ));
        card.setClickable(true);

        // Header
        LinearLayout header = new LinearLayout(this);
        header.setOrientation(LinearLayout.HORIZONTAL);
        header.setGravity(Gravity.CENTER_VERTICAL);
        header.setPadding(dp(16), dp(14), dp(14), dp(12));
        header.setBackground(makePillBg(Color.parseColor("#FF0B0F1F"), 0, 16, 0));

        TextView title = new TextView(this);
        title.setText("\u2699 플레이 설정");
        title.setTextColor(Color.WHITE);
        title.setTextSize(TypedValue.COMPLEX_UNIT_SP, 16f);
        title.setTypeface(Typeface.DEFAULT_BOLD);
        LinearLayout.LayoutParams titleLp = new LinearLayout.LayoutParams(
                0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f);
        header.addView(title, titleLp);

        Button closeBtn = makeHudButton(
                "계속하기",
                Color.parseColor("#38BDF8"),
                Color.parseColor("#7DD3FC"),
                Color.parseColor("#06101F")
        );
        closeBtn.setOnClickListener(v -> closeSettingsOverlay());
        header.addView(closeBtn);
        card.addView(header);

        // Scrollable Body
        ScrollView scroll = new ScrollView(this);
        scroll.setVerticalScrollBarEnabled(true);
        LinearLayout body = new LinearLayout(this);
        body.setOrientation(LinearLayout.VERTICAL);
        body.setPadding(dp(16), dp(12), dp(16), dp(18));

        // 1. Track selector & Import
        body.addView(makeSectionLabel("곡 / 채보 선택"));
        trackListContainer = new LinearLayout(this);
        trackListContainer.setOrientation(LinearLayout.VERTICAL);
        body.addView(trackListContainer);

        LinearLayout trackActions = new LinearLayout(this);
        trackActions.setOrientation(LinearLayout.HORIZONTAL);
        LinearLayout.LayoutParams taLp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        taLp.topMargin = dp(6);
        taLp.bottomMargin = dp(14);

        Button importBtn = makeActionBtn("+ .osu / .osz 불러오기",
                Color.parseColor("#112C27"), Color.parseColor("#34D399"), Color.parseColor("#A7F3D0"));
        importBtn.setOnClickListener(v -> {
            closeSettingsOverlay();
            openBeatmapPicker();
        });
        LinearLayout.LayoutParams btnHalf1 = new LinearLayout.LayoutParams(
                0, ViewGroup.LayoutParams.WRAP_CONTENT, 1.35f);
        btnHalf1.rightMargin = dp(8);
        trackActions.addView(importBtn, btnHalf1);

        Button restartBtn = makeActionBtn("처음부터 다시",
                Color.parseColor("#1E293B"), Color.parseColor("#475569"), Color.parseColor("#E2E8F0"));
        restartBtn.setOnClickListener(v -> {
            nativeRestartTrack();
            closeSettingsOverlay();
        });
        LinearLayout.LayoutParams btnHalf2 = new LinearLayout.LayoutParams(
                0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f);
        trackActions.addView(restartBtn, btnHalf2);
        body.addView(trackActions, taLp);

        // 2. Scroll Speed (12..36)
        speedValText = new TextView(this);
        body.addView(makeSliderHeader("노트 스크롤 배속", speedValText));
        speedSeek = makeStyledSeekBar(24);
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

        // 3. Audio Offset (-150..+150 ms, step 5 -> 0..60)
        offsetValText = new TextView(this);
        body.addView(makeSliderHeader("오디오 싱크 보정", offsetValText));
        offsetSeek = makeStyledSeekBar(60);
        offsetSeek.setOnSeekBarChangeListener(new SimpleSeekListener() {
            @Override
            public void onProgressChanged(SeekBar seekBar, int progress, boolean fromUser) {
                if (syncingUi) return;
                audioOffsetMs = (progress - 30) * 5;
                updateSettingsValuesUI();
                persistAndApplySettings();
            }
        });
        body.addView(offsetSeek, makeSliderLpTight());

        LinearLayout offsetQuickRow = new LinearLayout(this);
        offsetQuickRow.setOrientation(LinearLayout.HORIZONTAL);
        LinearLayout.LayoutParams oqLp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        oqLp.bottomMargin = dp(12);
        addOffsetQuickBtn(offsetQuickRow, "-10 ms", -10, true);
        addOffsetQuickBtn(offsetQuickRow, "-5 ms", -5, true);
        addOffsetQuickBtn(offsetQuickRow, "0 ms", 0, true);
        addOffsetQuickBtn(offsetQuickRow, "+5 ms", 5, true);
        addOffsetQuickBtn(offsetQuickRow, "+10 ms", 10, false);
        body.addView(offsetQuickRow, oqLp);

        // 4. Hit Line Position (70%..88% -> 0..18)
        hitPosValText = new TextView(this);
        body.addView(makeSliderHeader("판정선 높이 (세로 화면)", hitPosValText));
        hitPosSeek = makeStyledSeekBar(18);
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

        // 5. Note Shape Skin
        body.addView(makeSectionLabel("노트 모양 스킨"));
        LinearLayout shapeRow = new LinearLayout(this);
        shapeRow.setOrientation(LinearLayout.HORIZONTAL);
        LinearLayout.LayoutParams rowLp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        rowLp.bottomMargin = dp(14);

        shapeCircleBtn = makeChoiceBtn("서클 노트 (원형)");
        shapeCircleBtn.setOnClickListener(v -> {
            circleNotes = true;
            updateSettingsValuesUI();
            persistAndApplySettings();
        });
        shapeBarBtn = makeChoiceBtn("바형 노트 (직사각)");
        shapeBarBtn.setOnClickListener(v -> {
            circleNotes = false;
            updateSettingsValuesUI();
            persistAndApplySettings();
        });

        LinearLayout.LayoutParams halfA = new LinearLayout.LayoutParams(
                0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f);
        halfA.rightMargin = dp(8);
        shapeRow.addView(shapeCircleBtn, halfA);
        shapeRow.addView(shapeBarBtn, new LinearLayout.LayoutParams(
                0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
        body.addView(shapeRow, rowLp);

        // 6. Lane Color Theme
        body.addView(makeSectionLabel("4K 노트 색상 테마"));
        LinearLayout themeRow = new LinearLayout(this);
        themeRow.setOrientation(LinearLayout.HORIZONTAL);
        LinearLayout.LayoutParams tRowLp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        tRowLp.bottomMargin = dp(14);
        String[] themeLabels = {"서브컬처", "클래식", "아케이드"};
        for (int i = 0; i < 3; i++) {
            final int idx = i;
            Button tb = makeChoiceBtn(themeLabels[i]);
            tb.setOnClickListener(v -> {
                laneTheme = idx;
                updateSettingsValuesUI();
                persistAndApplySettings();
            });
            themeBtns[i] = tb;
            LinearLayout.LayoutParams tLp = new LinearLayout.LayoutParams(
                    0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f);
            if (i < 2) tLp.rightMargin = dp(6);
            themeRow.addView(tb, tLp);
        }
        body.addView(themeRow, tRowLp);

        // 7. Volume controls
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
        body.addView(makeSliderHeader("타격음 음량", sfxValText));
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

        // 8. Switches (Upscroll & AUTO)
        upscrollSwitch = new Switch(this);
        body.addView(makeToggleRow("업스크롤 (아래 \u2192 위)", "판정선을 상단에 두고 노트가 위로 올라와요.", upscrollSwitch));
        upscrollSwitch.setOnCheckedChangeListener((btn, checked) -> {
            if (syncingUi) return;
            upscroll = checked;
            persistAndApplySettings();
        });

        autoPlaySwitch = new Switch(this);
        body.addView(makeToggleRow("AUTO 자동 플레이", "엔진이 모든 노트를 완벽하게 연주해요.", autoPlaySwitch));
        autoPlaySwitch.setOnCheckedChangeListener((btn, checked) -> {
            if (syncingUi) return;
            autoPlay = checked;
            persistAndApplySettings();
        });

        // 9. Footer Reset & Resume buttons
        LinearLayout footerRow = new LinearLayout(this);
        footerRow.setOrientation(LinearLayout.HORIZONTAL);
        LinearLayout.LayoutParams fLp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        fLp.topMargin = dp(10);

        Button resetBtn = makeActionBtn("기본값 복원",
                Color.parseColor("#1E293B"), Color.parseColor("#475569"), Color.parseColor("#CBD5E1"));
        resetBtn.setOnClickListener(v -> {
            scrollSpeed = 23;
            audioOffsetMs = 0;
            hitPosPct = 82;
            circleNotes = true;
            upscroll = false;
            laneTheme = 0;
            autoPlay = false;
            bgmVolPct = 85;
            sfxVolPct = 90;
            updateSettingsValuesUI();
            persistAndApplySettings();
            showToast("설정을 기본값으로 되돌렸어요.");
        });
        LinearLayout.LayoutParams f1 = new LinearLayout.LayoutParams(
                0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f);
        f1.rightMargin = dp(8);
        footerRow.addView(resetBtn, f1);

        Button resumeBtn = makeActionBtn("플레이로 돌아가기",
                Color.parseColor("#38BDF8"), Color.parseColor("#7DD3FC"), Color.parseColor("#06101F"));
        resumeBtn.setOnClickListener(v -> closeSettingsOverlay());
        LinearLayout.LayoutParams f2 = new LinearLayout.LayoutParams(
                0, ViewGroup.LayoutParams.WRAP_CONTENT, 1.4f);
        footerRow.addView(resumeBtn, f2);
        body.addView(footerRow, fLp);

        scroll.addView(body);
        card.addView(scroll, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f));

        int maxCardW = Math.min(getResources().getDisplayMetrics().widthPixels - dp(24), dp(420));
        int maxCardH = Math.round(getResources().getDisplayMetrics().heightPixels * 0.84f);
        FrameLayout.LayoutParams cardLp = new FrameLayout.LayoutParams(maxCardW, maxCardH, Gravity.CENTER);
        backdrop.addView(card, cardLp);

        updateSettingsValuesUI();
        return backdrop;
    }

    private void addOffsetQuickBtn(LinearLayout parent, String label, int deltaOrZero, boolean marginRight) {
        Button b = makeHudButton(
                label,
                Color.parseColor("#162038"),
                Color.parseColor("#334155"),
                Color.parseColor("#CBD5E1")
        );
        b.setTextSize(TypedValue.COMPLEX_UNIT_SP, 11f);
        b.setPadding(dp(4), dp(6), dp(4), dp(6));
        b.setOnClickListener(v -> {
            if (deltaOrZero == 0) {
                audioOffsetMs = 0;
            } else {
                audioOffsetMs = Math.max(-150, Math.min(150, audioOffsetMs + deltaOrZero));
            }
            updateSettingsValuesUI();
            persistAndApplySettings();
        });
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(
                0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f);
        if (marginRight) lp.rightMargin = dp(4);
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

        valueView.setTextColor(Color.parseColor("#38BDF8"));
        valueView.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13f);
        valueView.setTypeface(Typeface.DEFAULT_BOLD);
        row.addView(valueView);
        return row;
    }

    private SeekBar makeStyledSeekBar(int max) {
        SeekBar sb = new SeekBar(this);
        sb.setMax(max);
        ColorStateList sky = ColorStateList.valueOf(Color.parseColor("#38BDF8"));
        sb.setProgressTintList(sky);
        sb.setThumbTintList(sky);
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
        b.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f);
        b.setTypeface(Typeface.DEFAULT_BOLD);
        b.setMinHeight(0);
        b.setMinimumHeight(0);
        b.setPadding(dp(8), dp(10), dp(8), dp(10));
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
        b.setPadding(dp(10), dp(11), dp(10), dp(11));
        b.setBackground(makePillBg(fill, stroke, 10, 1));
        return b;
    }

    private LinearLayout makeToggleRow(String titleText, String descText, Switch sw) {
        LinearLayout row = new LinearLayout(this);
        row.setOrientation(LinearLayout.HORIZONTAL);
        row.setGravity(Gravity.CENTER_VERTICAL);
        row.setPadding(dp(12), dp(10), dp(12), dp(10));
        row.setBackground(makePillBg(
                Color.parseColor("#141B30"),
                Color.parseColor("#28354D"),
                12,
                1
        ));
        LinearLayout.LayoutParams rLp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        rLp.bottomMargin = dp(8);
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
        d.setTextColor(Color.parseColor("#94A3B8"));
        d.setTextSize(TypedValue.COMPLEX_UNIT_SP, 11f);
        textCol.addView(d);

        row.addView(textCol, new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
        sw.setThumbTintList(ColorStateList.valueOf(Color.parseColor("#38BDF8")));
        sw.setTrackTintList(ColorStateList.valueOf(Color.parseColor("#334155")));
        row.addView(sw);
        row.setOnClickListener(v -> sw.toggle());
        return row;
    }

    private void styleChoiceButton(Button btn, boolean active) {
        if (active) {
            btn.setBackground(makePillBg(
                    Color.parseColor("#172C49"),
                    Color.parseColor("#38BDF8"),
                    10,
                    2
            ));
            btn.setTextColor(Color.WHITE);
        } else {
            btn.setBackground(makePillBg(
                    Color.parseColor("#11172A"),
                    Color.parseColor("#293548"),
                    10,
                    1
            ));
            btn.setTextColor(Color.parseColor("#94A3B8"));
        }
    }

    private void updateSettingsValuesUI() {
        syncingUi = true;
        try {
            if (speedSeek != null) speedSeek.setProgress(Math.max(0, Math.min(24, scrollSpeed - 12)));
            if (speedValText != null) speedValText.setText(String.valueOf(scrollSpeed));

            if (offsetSeek != null) offsetSeek.setProgress(Math.max(0, Math.min(60, (audioOffsetMs / 5) + 30)));
            if (offsetValText != null) {
                offsetValText.setText((audioOffsetMs >= 0 ? "+" : "") + audioOffsetMs + " ms");
            }

            if (hitPosSeek != null) hitPosSeek.setProgress(Math.max(0, Math.min(18, hitPosPct - 70)));
            if (hitPosValText != null) hitPosValText.setText(hitPosPct + "%");

            if (shapeCircleBtn != null) styleChoiceButton(shapeCircleBtn, circleNotes);
            if (shapeBarBtn != null) styleChoiceButton(shapeBarBtn, !circleNotes);

            for (int i = 0; i < themeBtns.length; i++) {
                if (themeBtns[i] != null) styleChoiceButton(themeBtns[i], laneTheme == i);
            }

            if (bgmSeek != null) bgmSeek.setProgress(Math.max(0, Math.min(100, bgmVolPct)));
            if (bgmValText != null) bgmValText.setText(bgmVolPct + "%");

            if (sfxSeek != null) sfxSeek.setProgress(Math.max(0, Math.min(100, sfxVolPct)));
            if (sfxValText != null) sfxValText.setText(sfxVolPct + "%");

            if (upscrollSwitch != null) upscrollSwitch.setChecked(upscroll);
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
            // Keep at most 3 decoded songs (~40 MB max) in Java cache for instant re-switching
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
            showToast("선택한 채보로 변경했어요.");
            return;
        }

        final String audioKey = targetAudio.getAbsolutePath();
        DecodedPcm cached = getCachedPcm(audioKey);
        if (cached != null && cached.samples != null && cached.samples.length > 0) {
            nativeSelectTrackWithAudio(idx, cached.samples, cached.sampleRate, cached.channels);
            refreshTrackListUI();
            showToast("선택한 채보와 음원으로 변경했어요.");
            return;
        }

        showToast("곡 음원을 불러오는 중...");
        importExecutor.execute(() -> {
            DecodedPcm decoded = null;
            try {
                decoded = decodeAudioToPcm(targetAudio);
            } catch (Exception e) {
                Log.w(TAG, "Per-track audio decode failed, falling back to synth", e);
            }
            if (seq != trackSelectSeq.get()) {
                return;
            }
            if (decoded != null && decoded.samples != null && decoded.samples.length > 0) {
                putCachedPcm(audioKey, decoded);
                nativeSelectTrackWithAudio(idx, decoded.samples, decoded.sampleRate, decoded.channels);
                runOnUiThread(() -> {
                    refreshTrackListUI();
                    showToast("선택한 채보와 음원으로 변경했어요.");
                });
            } else {
                nativeSelectTrackWithAudio(idx, null, 0, 0);
                runOnUiThread(() -> {
                    refreshTrackListUI();
                    showToast("채보로 변경했어요 (음원 디코딩 불가로 신스 재생).");
                });
            }
        });
    }

    private void openSettingsOverlay() {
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
        scrollSpeed = prefs.getInt(KEY_SCROLL_SPEED, 23);
        audioOffsetMs = prefs.getInt(KEY_AUDIO_OFFSET, 0);
        hitPosPct = prefs.getInt(KEY_HIT_POS, 82);
        circleNotes = prefs.getBoolean(KEY_CIRCLE_NOTES, true);
        upscroll = prefs.getBoolean(KEY_UPSCROLL, false);
        laneTheme = prefs.getInt(KEY_LANE_THEME, 0);
        autoPlay = prefs.getBoolean(KEY_AUTO_PLAY, false);
        bgmVolPct = prefs.getInt(KEY_BGM_VOL, 85);
        sfxVolPct = prefs.getInt(KEY_SFX_VOL, 90);
    }

    private void persistAndApplySettings() {
        SharedPreferences.Editor ed = getSharedPreferences(PREFS_NAME, MODE_PRIVATE).edit();
        ed.putInt(KEY_SCROLL_SPEED, scrollSpeed);
        ed.putInt(KEY_AUDIO_OFFSET, audioOffsetMs);
        ed.putInt(KEY_HIT_POS, hitPosPct);
        ed.putBoolean(KEY_CIRCLE_NOTES, circleNotes);
        ed.putBoolean(KEY_UPSCROLL, upscroll);
        ed.putInt(KEY_LANE_THEME, laneTheme);
        ed.putBoolean(KEY_AUTO_PLAY, autoPlay);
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
                circleNotes,
                upscroll,
                laneTheme,
                autoPlay,
                bgmVolPct / 100f,
                sfxVolPct / 100f
        );
    }

    @Override
    @SuppressWarnings("deprecation")
    public void onBackPressed() {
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

    /** Custom GLSurfaceView with safe EGL config fallback and hardware touch timestamps. */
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
            if (settingsVisible) return true;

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
                nativeOnTouch(action, ptrId, event.getX(idx), event.getY(idx), ageMs);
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
        }
    }

    /** Safe EGLConfigChooser: standard RGB888 -> RGBA8888 -> RGB565 -> minimal ES2. */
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
        trackSelectSeq.incrementAndGet();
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
                            if (settingsVisible) refreshTrackListUI();
                        });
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
                    // Unique on-disk name prevents subfolder collisions (e.g. song1/audio.mp3 vs song2/audio.mp3)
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
            showToast(".osz 안에 .osu 채보가 없어요.");
            return;
        }

        // Resolve EACH pattern's own matching audio file independently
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

        // Decode initial track's audio immediately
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

            // Edge case: if original index 0 failed to parse and accepted[0] uses a different song, decode it now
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
                if (settingsVisible) refreshTrackListUI();
            });

            int audioCnt = distinctAudioPaths.size();
            String msg;
            if (audioCnt > 1) {
                msg = accepted.length + "개 채보 + " + audioCnt + "개 곡 음원 불러오기 완료!";
            } else if (audioCnt == 1) {
                msg = accepted.length + "개 채보 + 음원 불러오기 완료!";
            } else {
                msg = accepted.length + "개 채보 불러오기 완료!";
            }
            showToast(msg);
        } else {
            showToast("채보를 파싱하지 못했어요.");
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
            // 1. Exact path relative to this .osu's own folder
            if (osuDirLower != null && !osuDirLower.isEmpty()) {
                File relHit = audioByRelPath.get(osuDirLower + "/" + wantedNorm);
                if (relHit != null) return relHit;
            }
            // 2. Exact path from ZIP root
            File exactHit = audioByRelPath.get(wantedNorm);
            if (exactHit != null) return exactHit;

            // 3. Same folder basename match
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

            // 4. Archive-wide basename match
            File baseHit = audioByBaseName.get(wantedBase);
            if (baseHit != null) return baseHit;
        }

        // Fallback only when AudioFilename is absent or missing in archive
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
        return "";
    }

    @Override
    protected void onDestroy() {
        importExecutor.shutdownNow();
        super.onDestroy();
    }
}
