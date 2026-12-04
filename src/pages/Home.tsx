import { useState, useEffect, useRef, useCallback, useMemo, lazy, Suspense } from "react";
import { useSearchParams } from "react-router";
import {
  Play,
  Upload,
  Sliders,
  Cpu,
  Music2,
  RotateCcw,
  ArrowLeft,
  Bot,
  Volume2,
  Trophy,
  AlertCircle,
  CheckCircle2,
  Sparkles,
  Smartphone,
  X,
} from "lucide-react";
import { BUILTIN_CHARTS } from "../mania/builtinCharts";
import { parseImportedFiles } from "../mania/osuParser";
import {
  DEFAULT_SETTINGS,
  LANE_THEMES,
  type BestRecord,
  type LaneColorTheme,
  type ManiaChart,
  type PlayResult,
  type PlaySettings,
} from "../mania/types";

const loadManiaCanvas = () => import("../components/ManiaCanvas");
const ManiaCanvas = lazy(loadManiaCanvas);
const NativeApkPanel = lazy(() => import("../components/NativeApkPanel"));

const SETTINGS_KEY = "mania_v4_settings_v1";
const RECORDS_KEY = "mania_v4_records_v1";

type SideTab = "songs" | "settings" | "apk";
type ScreenMode = "menu" | "playing" | "result";

const VALID_TABS = new Set<SideTab>(["songs", "settings", "apk"]);
const PREVIEW_LANES = [0, 1, 2, 3] as const;
const PREVIEW_KEY_LABELS = ["D", "F", "J", "K"] as const;
const PREVIEW_OFFSETS = [58, 134, 92, 186] as const;
const THEME_KEYS = Object.keys(LANE_THEMES) as LaneColorTheme[];

const TAB_ITEMS = [
  { id: "songs" as const, label: "채보 목록", icon: Music2 },
  { id: "settings" as const, label: "플레이 설정", icon: Sliders },
  { id: "apk" as const, label: "C++ APK", icon: Cpu },
] as const;

const RESULT_JUDGE_ITEMS = [
  { key: "MAX" as const, label: "MAX", color: "text-amber-300" },
  { key: "300" as const, label: "300", color: "text-sky-300" },
  { key: "200" as const, label: "200", color: "text-emerald-300" },
  { key: "100" as const, label: "100", color: "text-purple-300" },
  { key: "50" as const, label: "50", color: "text-orange-300" },
  { key: "MISS" as const, label: "MISS", color: "text-rose-400" },
] as const;

const TOGGLE_OPTIONS = [
  {
    key: "upscroll" as const,
    label: "업스크롤 (아래에서 위로)",
    desc: "노트가 위가 아닌 아래에서 올라오도록 반전해요",
  },
  {
    key: "hitsoundEnabled" as const,
    label: "키 타격음 사용",
    desc: "노트를 칠 때 짧은 아케이드 히트사운드를 재생해요",
  },
  {
    key: "showHitError" as const,
    label: "판정 오차 바 표시",
    desc: "판정선 근처에 빠름·느림(ms) 타이밍 게이지를 띄워요",
  },
  {
    key: "noFail" as const,
    label: "노페일 (체력 0이어도 계속)",
    desc: "모바일 연습 중 게임 오버 없이 끝까지 완주해요",
  },
  {
    key: "autoPlay" as const,
    label: "AUTO 자동 플레이 데모",
    desc: "채보와 싱크를 감상할 수 있게 자동으로 MAX 판정해요",
  },
] as const;

const countFormatter = new Intl.NumberFormat("ko-KR");

function loadSettings(): PlaySettings {
  try {
    const raw = localStorage.getItem(SETTINGS_KEY);
    if (!raw) return DEFAULT_SETTINGS;
    return { ...DEFAULT_SETTINGS, ...JSON.parse(raw) };
  } catch {
    return DEFAULT_SETTINGS;
  }
}

function loadRecords(): Record<string, BestRecord> {
  try {
    const raw = localStorage.getItem(RECORDS_KEY);
    return raw ? JSON.parse(raw) : {};
  } catch {
    return {};
  }
}

export default function Home() {
  const [searchParams, setSearchParams] = useSearchParams();
  const tabParam = searchParams.get("tab") as SideTab | null;
  const sideTab: SideTab = tabParam && VALID_TABS.has(tabParam) ? tabParam : "songs";

  const [charts, setCharts] = useState<ManiaChart[]>(BUILTIN_CHARTS);
  const [selectedId, setSelectedId] = useState<string>(BUILTIN_CHARTS[0].id);
  const [settings, setSettings] = useState<PlaySettings>(loadSettings);
  const [records, setRecords] = useState<Record<string, BestRecord>>(loadRecords);
  const [mode, setMode] = useState<ScreenMode>("menu");
  const [lastResult, setLastResult] = useState<PlayResult | null>(null);
  const [importStatus, setImportStatus] = useState<{ kind: "ok" | "err"; text: string } | null>(null);
  const [dragOver, setDragOver] = useState(false);
  const [previewFlashLane, setPreviewFlashLane] = useState<number | null>(null);
  const [mobileSettingsOpen, setMobileSettingsOpen] = useState(false);

  const fileInputRef = useRef<HTMLInputElement | null>(null);

  // O(1) chart index lookup (js-index-maps)
  const chartMap = useMemo(() => new Map(charts.map((c) => [c.id, c])), [charts]);
  const currentChart = chartMap.get(selectedId) ?? charts[0];
  const currentBest = records[currentChart.id];
  const theme = LANE_THEMES[settings.laneTheme];

  const setSideTab = useCallback(
    (nextTab: SideTab) => {
      setSearchParams(
        (prev) => {
          const next = new URLSearchParams(prev);
          if (nextTab === "songs") next.delete("tab");
          else next.set("tab", nextTab);
          return next;
        },
        { replace: true }
      );
    },
    [setSearchParams]
  );

  const openSettingsQuick = useCallback(() => {
    if (typeof window !== "undefined" && window.innerWidth < 1024) {
      setMobileSettingsOpen(true);
    } else {
      setSideTab("settings");
    }
  }, [setSideTab]);

  useEffect(() => {
    try {
      localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
    } catch {
      // ignore storage quota
    }
  }, [settings]);

  const updateSetting = useCallback(
    <K extends keyof PlaySettings>(key: K, value: PlaySettings[K]) => {
      setSettings((prev) => ({ ...prev, [key]: value }));
    },
    []
  );

  const handleImport = async (fileList: FileList | File[]) => {
    setImportStatus(null);
    try {
      const imported = await parseImportedFiles(fileList);
      setCharts((prev) => [...imported, ...prev]);
      setSelectedId(imported[0].id);
      setMode("menu");
      setSideTab("songs");
      setImportStatus({
        kind: "ok",
        text: `${imported.length}개 채보를 불러왔어요 (${imported[0].title})`,
      });
    } catch (err) {
      setImportStatus({
        kind: "err",
        text: err instanceof Error ? err.message : "채보 파일을 읽지 못했어요. .osu 또는 .osz 파일을 다시 선택해 주세요.",
      });
    }
  };

  const handleFinish = useCallback((result: PlayResult) => {
    setLastResult(result);
    setMode("result");

    if (!result.autoPlay && !result.failed) {
      setRecords((prev) => {
        const existing = prev[result.chartId];
        if (!existing || result.score > existing.score) {
          const next = {
            ...prev,
            [result.chartId]: {
              chartId: result.chartId,
              score: result.score,
              accuracy: result.accuracy,
              maxCombo: result.maxCombo,
              grade: result.grade,
              fullCombo: result.fullCombo,
              updatedAt: result.playedAt,
            },
          };
          try {
            localStorage.setItem(RECORDS_KEY, JSON.stringify(next));
          } catch {
            // ignore
          }
          return next;
        }
        return prev;
      });
    }
  }, []);

  const startPlay = useCallback(() => {
    setLastResult(null);
    setMode("playing");
  }, []);

  const handleExitPlay = useCallback(() => {
    setMode("menu");
  }, []);

  const triggerPreviewLane = (lane: number) => {
    setPreviewFlashLane(lane);
    window.setTimeout(() => {
      setPreviewFlashLane((curr) => (curr === lane ? null : curr));
    }, 180);
  };

  const isPlayingOnMobile = mode === "playing";

  const renderSettingsContent = (idPrefix: string) => (
    <div className="space-y-4 text-xs">
      <div className="space-y-1.5">
        <div className="flex justify-between">
          <label htmlFor={`${idPrefix}-scroll-speed`} className="font-bold text-slate-200">
            노트 스크롤 배속
          </label>
          <span className="font-display font-bold text-sky-300 tabular-nums">
            {settings.scrollSpeed}
          </span>
        </div>
        <input
          id={`${idPrefix}-scroll-speed`}
          name="scrollSpeed"
          type="range"
          min={12}
          max={36}
          step={1}
          value={settings.scrollSpeed}
          onChange={(e) => updateSetting("scrollSpeed", Number(e.target.value))}
          className="w-full accent-sky-400"
        />
        <div className="flex justify-between text-[10px] text-slate-500">
          <span>느림 (12)</span>
          <span>기본 (22)</span>
          <span>고속 (36)</span>
        </div>
      </div>

      <div className="space-y-1.5">
        <div className="flex justify-between">
          <label htmlFor={`${idPrefix}-audio-offset`} className="font-bold text-slate-200">
            오디오 싱크 보정
          </label>
          <span className="font-display font-bold text-sky-300 tabular-nums">
            {settings.audioOffsetMs >= 0 ? `+${settings.audioOffsetMs}` : settings.audioOffsetMs}
            &nbsp;ms
          </span>
        </div>
        <input
          id={`${idPrefix}-audio-offset`}
          name="audioOffsetMs"
          type="range"
          min={-150}
          max={150}
          step={5}
          value={settings.audioOffsetMs}
          onChange={(e) => updateSetting("audioOffsetMs", Number(e.target.value))}
          className="w-full accent-sky-400"
        />
      </div>

      <div className="space-y-1.5">
        <div className="flex justify-between">
          <label htmlFor={`${idPrefix}-hit-pos`} className="font-bold text-slate-200">
            판정선 높이 (세로 화면 기준)
          </label>
          <span className="font-display font-bold text-sky-300 tabular-nums">
            {settings.hitPositionPct}%
          </span>
        </div>
        <input
          id={`${idPrefix}-hit-pos`}
          name="hitPositionPct"
          type="range"
          min={74}
          max={90}
          step={1}
          value={settings.hitPositionPct}
          onChange={(e) => updateSetting("hitPositionPct", Number(e.target.value))}
          className="w-full accent-sky-400"
        />
      </div>

      <fieldset className="space-y-1.5">
        <legend className="font-bold text-slate-200 block">노트 모양 스킨</legend>
        <div className="grid grid-cols-2 gap-2">
          {(
            [
              { id: "circle" as const, label: "서클 노트 (원형)" },
              { id: "bar" as const, label: "바형 노트 (직사각)" },
            ] as const
          ).map((shape) => {
            const active = settings.noteShape === shape.id;
            return (
              <button
                key={shape.id}
                type="button"
                aria-pressed={active}
                onClick={() => updateSetting("noteShape", shape.id)}
                className={`p-2.5 rounded-lg border flex items-center justify-center gap-2 transition-colors ${
                  active
                    ? "border-sky-400 bg-slate-800 text-white"
                    : "border-slate-800 bg-slate-900/70 text-slate-400 hover:border-slate-700"
                }`}
              >
                {shape.id === "circle" ? (
                  <span
                    aria-hidden="true"
                    className="w-4 h-4 rounded-full border-2 border-white flex items-center justify-center"
                    style={{ backgroundColor: theme.outer }}
                  >
                    <span className="w-1.5 h-1.5 rounded-full bg-white" />
                  </span>
                ) : (
                  <span
                    aria-hidden="true"
                    className="w-6 h-2.5 rounded-xs"
                    style={{ backgroundColor: theme.outer }}
                  />
                )}
                <span className="text-[11px] font-bold">{shape.label}</span>
              </button>
            );
          })}
        </div>
      </fieldset>

      <fieldset className="space-y-1.5">
        <legend className="font-bold text-slate-200 block">4K 노트 색상 테마</legend>
        <div className="grid grid-cols-3 gap-2">
          {THEME_KEYS.map((key) => {
            const t = LANE_THEMES[key];
            const active = settings.laneTheme === key;
            return (
              <button
                key={key}
                type="button"
                aria-pressed={active}
                onClick={() => updateSetting("laneTheme", key)}
                className={`p-2 rounded-lg border text-center transition-colors ${
                  active
                    ? "border-sky-400 bg-slate-800 text-white"
                    : "border-slate-800 bg-slate-900/70 text-slate-400 hover:border-slate-700"
                }`}
              >
                <div className="flex justify-center gap-1 mb-1.5" aria-hidden="true">
                  <span className="w-3 h-2 rounded-xs" style={{ backgroundColor: t.outer }} />
                  <span className="w-3 h-2 rounded-xs" style={{ backgroundColor: t.inner }} />
                  <span className="w-3 h-2 rounded-xs" style={{ backgroundColor: t.inner }} />
                  <span className="w-3 h-2 rounded-xs" style={{ backgroundColor: t.outer }} />
                </div>
                <span className="text-[11px] font-semibold">{t.label}</span>
              </button>
            );
          })}
        </div>
      </fieldset>

      <div className="grid grid-cols-2 gap-3 pt-1">
        <div className="space-y-1">
          <label htmlFor={`${idPrefix}-bgm-vol`} className="text-[11px] text-slate-300 flex items-center gap-1">
            <Volume2 className="w-3.5 h-3.5 text-sky-400" aria-hidden="true" /> BGM{" "}
            <span className="tabular-nums">{Math.round(settings.bgmVolume * 100)}%</span>
          </label>
          <input
            id={`${idPrefix}-bgm-vol`}
            name="bgmVolume"
            type="range"
            min={0}
            max={1}
            step={0.05}
            value={settings.bgmVolume}
            onChange={(e) => updateSetting("bgmVolume", Number(e.target.value))}
            className="w-full accent-sky-400"
          />
        </div>
        <div className="space-y-1">
          <label htmlFor={`${idPrefix}-sfx-vol`} className="text-[11px] text-slate-300 flex items-center gap-1">
            <Volume2 className="w-3.5 h-3.5 text-rose-400" aria-hidden="true" /> 타격음{" "}
            <span className="tabular-nums">{Math.round(settings.hitsoundVolume * 100)}%</span>
          </label>
          <input
            id={`${idPrefix}-sfx-vol`}
            name="hitsoundVolume"
            type="range"
            min={0}
            max={1}
            step={0.05}
            value={settings.hitsoundVolume}
            onChange={(e) => updateSetting("hitsoundVolume", Number(e.target.value))}
            className="w-full accent-rose-400"
          />
        </div>
      </div>

      <div className="space-y-2 pt-1">
        {TOGGLE_OPTIONS.map((opt) => (
          <label
            key={opt.key}
            className="flex items-center justify-between gap-3 p-2.5 rounded-xl bg-slate-900/70 border border-slate-800 hover:border-slate-700 transition-colors cursor-pointer"
          >
            <div>
              <p className="font-bold text-slate-200">{opt.label}</p>
              <p className="text-[11px] text-slate-400">{opt.desc}</p>
            </div>
            <input
              type="checkbox"
              name={opt.key}
              checked={settings[opt.key]}
              onChange={(e) => updateSetting(opt.key, e.target.checked)}
              className="w-4 h-4 accent-sky-400 shrink-0"
            />
          </label>
        ))}
      </div>
    </div>
  );

  return (
    <main
      className={`mania-stage-bg min-h-dvh text-slate-100 flex flex-col lg:flex-row items-center justify-center overflow-x-hidden ${
        isPlayingOnMobile ? "p-0 lg:p-5 gap-0 lg:gap-6" : "p-3 sm:p-4 lg:p-6 gap-4 lg:gap-7"
      }`}
      onDragOver={(e) => {
        e.preventDefault();
        setDragOver(true);
      }}
      onDragLeave={() => setDragOver(false)}
      onDrop={(e) => {
        e.preventDefault();
        setDragOver(false);
        if (e.dataTransfer.files.length > 0) {
          handleImport(e.dataTransfer.files);
        }
      }}
    >
      <input
        ref={fileInputRef}
        type="file"
        name="beatmap-files"
        aria-label=".osu 또는 .osz 채보 파일 선택"
        multiple
        accept=".osu,.osz,.zip,.mp3,.ogg,.wav,.m4a"
        className="hidden"
        onChange={(e) => {
          if (e.target.files && e.target.files.length > 0) {
            handleImport(e.target.files);
            e.target.value = "";
          }
        }}
      />

      {/* Left: 9:16 Portrait Mobile Playfield Cabinet */}
      <section
        aria-label="세로 4K 플레이 화면"
        className={`relative bg-[#0B0F1F] border-slate-700/80 overflow-hidden flex flex-col shadow-[0_0_64px_rgba(56,189,248,0.14)] ${
          isPlayingOnMobile
            ? "w-full h-dvh lg:h-[88dvh] lg:max-h-[840px] lg:w-auto lg:aspect-[9/16] lg:rounded-xl lg:border"
            : "w-full max-w-[430px] aspect-[9/16] max-h-[82dvh] lg:max-h-[88dvh] rounded-xl border"
        }`}
      >
        {/* Top Luminous Arcade Hairline */}
        <div
          aria-hidden="true"
          className="h-0.5 w-full bg-gradient-to-r from-sky-400 via-cyan-300 to-rose-400 shrink-0"
        />

        {mode === "playing" ? (
          <Suspense
            fallback={
              <div className="flex-1 flex items-center justify-center bg-[#060811] text-xs text-slate-300">
                플레이 스테이지 불러오는 중…
              </div>
            }
          >
            <ManiaCanvas
              chart={currentChart}
              settings={settings}
              onFinish={handleFinish}
              onExit={handleExitPlay}
            />
          </Suspense>
        ) : null}

        {mode === "menu" ? (
          <div className="flex-1 flex flex-col relative min-h-0">
            {/* Top Status Strip */}
            <header className="px-4 py-3 bg-[#0F1426]/95 border-b border-slate-800/90 flex items-center justify-between gap-2 z-10">
              <div className="min-w-0">
                <div className="flex items-center gap-1.5">
                  <span
                    aria-hidden="true"
                    className="inline-block w-2 h-2 rounded-full bg-sky-400 shadow-[0_0_8px_#38BDF8]"
                  />
                  <span
                    translate="no"
                    className="font-display text-xs font-bold text-sky-300 tracking-wide"
                  >
                    MANIA-V4
                  </span>
                  <span className="text-[10px] px-1.5 py-0.5 rounded bg-slate-800/90 border border-slate-700/70 text-slate-300 font-semibold">
                    세로 4K
                  </span>
                </div>
                <h1 className="text-sm font-extrabold text-white truncate mt-0.5">{currentChart.title}</h1>
              </div>
              <div className="flex items-center gap-2 shrink-0">
                <div className="text-right tabular-nums" translate="no">
                  <p className="font-display text-xs font-bold text-amber-300">
                    ★ {currentChart.stars.toFixed(1)}
                  </p>
                  <p className="text-[11px] text-slate-400">
                    {currentChart.bpm}&nbsp;BPM · OD&nbsp;{currentChart.od}
                  </p>
                </div>
                <button
                  type="button"
                  onClick={openSettingsQuick}
                  aria-label="플레이 설정 열기"
                  className="px-2.5 py-2 rounded-lg bg-slate-800/95 border border-sky-400/50 text-sky-200 hover:bg-slate-700 active:scale-95 transition-all inline-flex items-center gap-1 text-xs font-bold"
                >
                  <Sliders className="w-3.5 h-3.5 text-sky-400" aria-hidden="true" />
                  <span>설정</span>
                </button>
              </div>
            </header>

            {/* Live Stage Preview Background */}
            <div className="flex-1 grid grid-cols-4 relative bg-gradient-to-b from-[#070A16] via-[#0B1022] to-[#121A36] overflow-hidden">
              {currentChart.backgroundUrl ? (
                <img
                  src={currentChart.backgroundUrl}
                  alt=""
                  aria-hidden="true"
                  width={430}
                  height={700}
                  className="absolute inset-0 w-full h-full object-cover opacity-25 pointer-events-none"
                />
              ) : null}

              {PREVIEW_LANES.map((lane) => {
                const isInner = lane === 1 || lane === 2;
                const color = isInner ? theme.inner : theme.outer;
                const glow = isInner ? theme.innerGlow : theme.outerGlow;
                const isFlashing = previewFlashLane === lane;
                const isCircleNote = settings.noteShape === "circle";
                return (
                  <div
                    key={lane}
                    className="border-x border-slate-800/60 relative flex flex-col justify-end"
                  >
                    {lane === 1 ? (
                      <div
                        aria-hidden="true"
                        className={`${isCircleNote ? "mx-auto w-7" : "mx-2.5"} rounded-t-xs opacity-45`}
                        style={{
                          height: 82,
                          backgroundColor: color,
                          transform: "translateY(-195px)",
                        }}
                      />
                    ) : null}
                    {isCircleNote ? (
                      <div
                        aria-hidden="true"
                        className="mx-auto w-10 h-10 rounded-full border-2 border-white/90 flex items-center justify-center"
                        style={{
                          backgroundColor: color,
                          boxShadow: `0 0 16px ${glow}`,
                          transform: `translateY(-${PREVIEW_OFFSETS[lane]}px)`,
                        }}
                      >
                        <span className="w-5 h-5 rounded-full bg-[#070A16]/55 flex items-center justify-center">
                          <span className="w-2 h-2 rounded-full bg-white/90" />
                        </span>
                      </div>
                    ) : (
                      <div
                        aria-hidden="true"
                        className="mx-1.5 h-4 rounded-xs"
                        style={{
                          backgroundColor: color,
                          boxShadow: `0 0 14px ${glow}`,
                          transform: `translateY(-${PREVIEW_OFFSETS[lane]}px)`,
                        }}
                      />
                    )}
                    <button
                      type="button"
                      onClick={() => triggerPreviewLane(lane)}
                      aria-label={`${lane + 1}번 레인(${PREVIEW_KEY_LABELS[lane]}) 터치 미리보기`}
                      className="h-14 border-t-2 border-amber-300/80 flex flex-col items-center justify-center transition-colors relative z-20"
                      style={{
                        backgroundColor: isFlashing ? glow : "rgba(13, 19, 38, 0.92)",
                      }}
                    >
                      <span translate="no" className="font-display text-xs font-bold text-slate-200">
                        {PREVIEW_KEY_LABELS[lane]}
                      </span>
                      <span className="text-[9px] text-slate-400">터치</span>
                    </button>
                  </div>
                );
              })}

              {/* Center Play Call-to-Action Overlay */}
              <div className="absolute inset-x-0 top-0 bottom-14 flex flex-col items-center justify-center bg-[#070912]/62 backdrop-blur-[2px] p-5 text-center z-10">
                <div className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-slate-900/90 border border-slate-700/80 text-xs text-slate-200 mb-3">
                  <Smartphone className="w-3.5 h-3.5 text-sky-400" aria-hidden="true" />
                  <span>{currentChart.version}</span>
                  <span className="text-slate-500" aria-hidden="true">
                    ·
                  </span>
                  <span className="tabular-nums">{countFormatter.format(currentChart.notes.length)} 노트</span>
                </div>

                <h2 className="font-display text-2xl font-bold tracking-tight text-white leading-tight mb-1 text-balance">
                  {currentChart.title}
                </h2>
                <p className="text-xs text-slate-300 mb-4">{currentChart.artist}</p>

                {currentBest ? (
                  <div className="mb-4 px-3.5 py-2 rounded-lg bg-slate-900/90 border border-amber-400/35 flex items-center gap-3 tabular-nums">
                    <span translate="no" className="font-display text-xl font-bold text-amber-300">
                      {currentBest.grade}
                    </span>
                    <div className="text-left">
                      <p className="font-display text-xs font-bold text-white" translate="no">
                        {String(currentBest.score).padStart(7, "0")}
                        {currentBest.fullCombo ? (
                          <span className="ml-1.5 text-[10px] text-emerald-300 font-bold">FC</span>
                        ) : null}
                      </p>
                      <p className="text-[11px] text-slate-400">
                        정확도 {currentBest.accuracy.toFixed(2)}% · 최대 {currentBest.maxCombo} 콤보
                      </p>
                    </div>
                  </div>
                ) : null}

                <div className="flex flex-col gap-2.5 w-full max-w-[236px]">
                  <button
                    type="button"
                    onClick={startPlay}
                    onMouseEnter={() => {
                      loadManiaCanvas();
                    }}
                    onFocus={() => {
                      loadManiaCanvas();
                    }}
                    className="mania-chamfer w-full py-3.5 bg-gradient-to-r from-sky-400 via-cyan-300 to-rose-400 text-slate-950 font-black text-sm shadow-[0_0_26px_rgba(56,189,248,0.42)] hover:brightness-110 active:scale-[0.98] transition-transform flex items-center justify-center gap-2"
                  >
                    <Play className="w-4 h-4 fill-current" aria-hidden="true" />
                    <span>{settings.autoPlay ? "AUTO 데모 시작" : "플레이 시작"}</span>
                  </button>

                  <div className="flex flex-wrap items-center justify-center gap-1.5 text-[11px] text-slate-300">
                    <button
                      type="button"
                      onClick={openSettingsQuick}
                      className="px-2.5 py-1 rounded bg-slate-900/95 border border-sky-400/60 text-sky-200 hover:bg-slate-800 transition-colors inline-flex items-center gap-1 font-bold"
                    >
                      <Sliders className="w-3 h-3 text-sky-400" aria-hidden="true" />
                      <span>설정창</span>
                    </button>
                    <span className="px-2 py-1 rounded bg-slate-900/85 border border-slate-700/70 tabular-nums">
                      배속 {settings.scrollSpeed}
                    </span>
                    <button
                      type="button"
                      onClick={() =>
                        updateSetting("noteShape", settings.noteShape === "circle" ? "bar" : "circle")
                      }
                      className="px-2 py-1 rounded bg-slate-900/90 border border-slate-700/80 text-slate-200 hover:bg-slate-800 transition-colors"
                    >
                      {settings.noteShape === "circle" ? "서클 노트" : "바형 노트"}
                    </button>
                  </div>
                </div>
              </div>
            </div>
          </div>
        ) : null}

        {mode === "result" && lastResult ? (
          <div className="flex-1 flex flex-col justify-between p-5 bg-gradient-to-b from-[#0C1226] via-[#090D1C] to-[#070912]">
            <div>
              <div className="flex items-center justify-between">
                <span className="text-xs font-bold text-sky-400">플레이 결과</span>
                {lastResult.autoPlay ? (
                  <span
                    translate="no"
                    className="px-2 py-0.5 rounded bg-amber-400/20 text-amber-300 text-[11px] font-bold inline-flex items-center gap-1"
                  >
                    <Bot className="w-3 h-3" aria-hidden="true" /> AUTO 데모
                  </span>
                ) : null}
              </div>
              <h2 className="font-display text-lg font-bold text-white mt-1 truncate">
                {lastResult.chartTitle}
              </h2>
              <p className="text-xs text-slate-400">{lastResult.version}</p>
            </div>

            {/* Grade & Score Hero */}
            <div className="my-3 p-4 rounded-xl bg-[#111831]/90 border border-slate-700/70 flex items-center justify-between">
              <div>
                <p className="text-[11px] text-slate-400">최종 점수</p>
                <p
                  translate="no"
                  className="font-display text-3xl font-bold tracking-tight text-white tabular-nums"
                >
                  {String(lastResult.score).padStart(7, "0")}
                </p>
                <div className="flex items-center gap-2 mt-1.5 tabular-nums">
                  <span className="text-xs font-bold text-sky-300">{lastResult.accuracy.toFixed(2)}%</span>
                  <span className="text-xs text-slate-400">최대 {lastResult.maxCombo} 콤보</span>
                </div>
              </div>

              <div className="text-center">
                <div
                  translate="no"
                  className={`mania-chamfer w-16 h-16 flex items-center justify-center font-display text-3xl font-bold border ${
                    lastResult.failed
                      ? "bg-rose-500/20 border-rose-500/60 text-rose-400"
                      : lastResult.grade === "SS" || lastResult.grade === "S"
                        ? "bg-amber-400/20 border-amber-300/60 text-amber-300 shadow-[0_0_24px_rgba(251,191,36,0.3)]"
                        : "bg-sky-400/20 border-sky-400/50 text-sky-300"
                  }`}
                >
                  {lastResult.failed ? "F" : lastResult.grade}
                </div>
                {lastResult.fullCombo && !lastResult.failed ? (
                  <p translate="no" className="font-display text-[10px] font-bold text-emerald-300 mt-1">
                    FULL COMBO
                  </p>
                ) : null}
              </div>
            </div>

            {/* Judgment Breakdown */}
            <div className="grid grid-cols-3 gap-2 tabular-nums">
              {RESULT_JUDGE_ITEMS.map((item) => (
                <div
                  key={item.key}
                  className="p-2.5 rounded-lg bg-slate-900/80 border border-slate-800 flex items-center justify-between"
                >
                  <span translate="no" className={`font-display text-xs font-bold ${item.color}`}>
                    {item.label}
                  </span>
                  <span className="text-sm font-bold text-white">{lastResult.counts[item.key]}</span>
                </div>
              ))}
            </div>

            <div className="mt-3 px-3 py-2 rounded-lg bg-slate-900/70 border border-slate-800 flex items-center justify-between text-xs">
              <span className="text-slate-400">평균 판정 오차</span>
              <span className="font-bold tabular-nums text-slate-200">
                {lastResult.meanOffsetMs >= 0 ? `+${lastResult.meanOffsetMs}` : lastResult.meanOffsetMs}
                &nbsp;ms{" "}
                <span className="text-[11px] font-normal text-slate-400">
                  (
                  {Math.abs(lastResult.meanOffsetMs) < 5
                    ? "정확함"
                    : lastResult.meanOffsetMs < 0
                      ? "빠름"
                      : "느림"}
                  )
                </span>
              </span>
            </div>

            {/* Action Buttons */}
            <div className="grid grid-cols-2 gap-2.5 mt-4">
              <button
                type="button"
                onClick={startPlay}
                className="mania-chamfer-sm py-3 bg-sky-400 text-slate-950 font-extrabold text-sm flex items-center justify-center gap-1.5 hover:bg-sky-300 transition-colors"
              >
                <RotateCcw className="w-4 h-4" aria-hidden="true" /> 다시 플레이
              </button>
              <button
                type="button"
                onClick={() => setMode("menu")}
                className="py-3 rounded-lg bg-slate-800 border border-slate-700 text-white font-bold text-sm flex items-center justify-center gap-1.5 hover:bg-slate-700 transition-colors"
              >
                <ArrowLeft className="w-4 h-4" aria-hidden="true" /> 곡 선택
              </button>
            </div>
          </div>
        ) : null}
      </section>

      {/* Right: Track Selector, Settings & C++20 Android APK Panel */}
      <aside
        aria-label="채보 및 에뮬레이터 설정"
        className={`${
          isPlayingOnMobile ? "hidden lg:flex" : "flex"
        } w-full max-w-[430px] lg:max-w-[420px] lg:max-h-[88dvh] bg-[#0F1426]/95 border border-slate-800/90 rounded-xl flex-col overflow-hidden shadow-[0_18px_48px_rgba(0,0,0,0.45)]`}
      >
        {/* Tab Bar */}
        <div
          role="tablist"
          aria-label="에뮬레이터 메뉴"
          className="grid grid-cols-3 border-b border-slate-800 bg-[#0B0F1F]"
        >
          {TAB_ITEMS.map((tab) => {
            const Icon = tab.icon;
            const active = sideTab === tab.id;
            return (
              <button
                key={tab.id}
                role="tab"
                id={`tab-${tab.id}`}
                aria-selected={active}
                aria-controls={`panel-${tab.id}`}
                type="button"
                onClick={() => setSideTab(tab.id)}
                className={`py-3 text-xs font-bold flex items-center justify-center gap-1.5 border-b-2 transition-colors ${
                  active
                    ? "border-sky-400 text-white bg-[#131A33]"
                    : "border-transparent text-slate-400 hover:text-slate-200"
                }`}
              >
                <Icon className={`w-3.5 h-3.5 ${active ? "text-sky-400" : ""}`} aria-hidden="true" />
                <span>{tab.label}</span>
              </button>
            );
          })}
        </div>

        {/* Tab Body */}
        <div
          role="tabpanel"
          id={`panel-${sideTab}`}
          aria-labelledby={`tab-${sideTab}`}
          className="p-4 overflow-y-auto overscroll-contain space-y-3.5 flex-1"
        >
          {sideTab === "songs" ? (
            <>
              {/* .osu / .osz Dropzone */}
              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                className={`w-full p-3.5 rounded-xl border border-dashed text-left transition-colors flex items-center gap-3 ${
                  dragOver
                    ? "border-sky-400 bg-sky-500/15"
                    : "border-slate-700 bg-slate-900/60 hover:border-sky-400/70 hover:bg-slate-900"
                }`}
              >
                <div className="w-10 h-10 rounded-lg bg-sky-500/15 border border-sky-400/30 flex items-center justify-center shrink-0">
                  <Upload className="w-5 h-5 text-sky-300" aria-hidden="true" />
                </div>
                <div className="min-w-0">
                  <p className="text-xs font-bold text-white">.osu / .osz 채보 불러오기</p>
                  <p className="text-[11px] text-slate-400 mt-0.5">
                    osu!mania 4K 압축팩(.osz) 또는 .osu + 음원을 끌어다 놓아도 바로 플레이돼요
                  </p>
                </div>
              </button>

              {importStatus ? (
                <div
                  role="status"
                  aria-live="polite"
                  className={`px-3 py-2 rounded-lg text-xs flex items-center gap-2 ${
                    importStatus.kind === "ok"
                      ? "bg-emerald-500/15 border border-emerald-500/30 text-emerald-300"
                      : "bg-rose-500/15 border border-rose-500/30 text-rose-300"
                  }`}
                >
                  {importStatus.kind === "ok" ? (
                    <CheckCircle2 className="w-4 h-4 shrink-0" aria-hidden="true" />
                  ) : (
                    <AlertCircle className="w-4 h-4 shrink-0" aria-hidden="true" />
                  )}
                  <span className="truncate">{importStatus.text}</span>
                </div>
              ) : null}

              {/* Chart List */}
              <div className="space-y-2">
                {charts.map((chart) => {
                  const selected = chart.id === currentChart.id;
                  const best = records[chart.id];
                  return (
                    <button
                      key={chart.id}
                      type="button"
                      aria-pressed={selected}
                      onClick={() => {
                        setSelectedId(chart.id);
                        if (mode !== "playing") setMode("menu");
                      }}
                      className={`w-full text-left p-3 rounded-xl border transition-colors flex items-center justify-between gap-2 ${
                        selected
                          ? "bg-[#151D38] border-sky-400/80 shadow-[0_0_20px_rgba(56,189,248,0.12)]"
                          : "bg-slate-900/60 border-slate-800 hover:border-slate-700"
                      }`}
                    >
                      <div className="min-w-0">
                        <div className="flex items-center gap-1.5">
                          <span
                            aria-hidden="true"
                            className="w-1.5 h-4 rounded-full shrink-0"
                            style={{ backgroundColor: chart.accentHex }}
                          />
                          <p className="text-sm font-bold text-white truncate">{chart.title}</p>
                        </div>
                        <p className="text-[11px] text-slate-400 mt-0.5 truncate">
                          {chart.artist} · {chart.version}
                          {chart.convertedFromKeys !== undefined ? (
                            <span className="ml-1 text-amber-300">({chart.convertedFromKeys}K→4K)</span>
                          ) : null}
                        </p>
                      </div>

                      <div className="text-right tabular-nums shrink-0" translate="no">
                        <p className="font-display text-xs font-bold text-amber-300">
                          ★ {chart.stars.toFixed(1)}
                        </p>
                        <p className="text-[11px] text-slate-400">{chart.bpm}&nbsp;BPM</p>
                        {best ? (
                          <p className="text-[10px] font-bold text-emerald-300 inline-flex items-center gap-0.5">
                            <Trophy className="w-2.5 h-2.5" aria-hidden="true" /> {best.grade}{" "}
                            {best.accuracy.toFixed(1)}%
                          </p>
                        ) : null}
                      </div>
                    </button>
                  );
                })}
              </div>

              {/* Quick Controls Note */}
              <div className="p-3 rounded-xl bg-slate-900/60 border border-slate-800/80 text-[11px] text-slate-400 leading-relaxed flex items-start gap-2">
                <Sparkles className="w-4 h-4 text-sky-400 shrink-0 mt-0.5" aria-hidden="true" />
                <p>
                  모바일은 화면 아래 4개 레인을 양손 엄지·검지로 동시에 터치할 수 있어요. PC 미리보기에서는{" "}
                  <strong className="text-slate-200" translate="no">
                    D · F · J · K
                  </strong>{" "}
                  키나 마우스 클릭으로 바로 테스트해 보세요.
                </p>
              </div>
            </>
          ) : null}

          {sideTab === "settings" ? renderSettingsContent("desk") : null}

          {sideTab === "apk" ? (
            <Suspense
              fallback={
                <div className="py-10 text-center text-xs text-slate-400">
                  네이티브 APK 정보 불러오는 중…
                </div>
              }
            >
              <NativeApkPanel />
            </Suspense>
          ) : null}
        </div>
      </aside>

      {/* Mobile Portrait Quick Settings Sheet */}
      {mobileSettingsOpen ? (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="mobile-settings-title"
          className="fixed inset-0 z-50 lg:hidden bg-[#04060E]/80 backdrop-blur-xs flex items-end justify-center p-2"
          onClick={(e) => {
            if (e.target === e.currentTarget) setMobileSettingsOpen(false);
          }}
        >
          <div className="w-full max-w-[430px] max-h-[84dvh] bg-[#0F1426] border border-slate-700/90 rounded-2xl flex flex-col overflow-hidden shadow-[0_-12px_48px_rgba(0,0,0,0.65)]">
            <div className="px-4 py-3 border-b border-slate-800 bg-[#0B0F1F] flex items-center justify-between">
              <div className="flex items-center gap-2">
                <Sliders className="w-4 h-4 text-sky-400" aria-hidden="true" />
                <h2 id="mobile-settings-title" className="text-sm font-extrabold text-white">
                  플레이 설정
                </h2>
              </div>
              <button
                type="button"
                onClick={() => setMobileSettingsOpen(false)}
                aria-label="설정창 닫기"
                className="px-2.5 py-1.5 rounded-lg bg-slate-800 border border-slate-700 text-xs font-bold text-slate-200 hover:bg-slate-700 inline-flex items-center gap-1"
              >
                <X className="w-3.5 h-3.5" aria-hidden="true" />
                <span>닫기</span>
              </button>
            </div>
            <div className="p-4 overflow-y-auto overscroll-contain flex-1">
              {renderSettingsContent("mob")}
            </div>
          </div>
        </div>
      ) : null}
    </main>
  );
}
