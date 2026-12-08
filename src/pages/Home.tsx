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
  Volume2,
  Trophy,
  AlertCircle,
  CheckCircle2,
  Activity,
  X,
} from "lucide-react";
import { BUILTIN_CHARTS } from "../mania/builtinCharts";
import { ManiaAudioEngine } from "../mania/audioEngine";
import { parseImportedFiles } from "../mania/osuParser";
import {
  DEFAULT_SETTINGS,
  LANE_THEMES,
  type BestRecord,
  type LaneColorTheme,
  type ManiaChart,
  type NoteShape,
  type PlayResult,
  type PlaySettings,
} from "../mania/types";

const loadManiaCanvas = () => import("../components/ManiaCanvas");
const ManiaCanvas = lazy(loadManiaCanvas);
const NativeApkPanel = lazy(() => import("../components/NativeApkPanel"));

const SETTINGS_KEY = "mania_v4_settings_v2";
const RECORDS_KEY = "mania_v4_records_v1";

type SideTab = "songs" | "settings" | "apk";
type ScreenMode = "menu" | "playing" | "result";

const VALID_TABS = new Set<SideTab>(["songs", "settings", "apk"]);
const PREVIEW_LANES = [0, 1, 2, 3] as const;
const PREVIEW_KEY_LABELS = ["D", "F", "J", "K"] as const;
const PREVIEW_OFFSETS = [56, 130, 88, 180] as const;
const THEME_KEYS = Object.keys(LANE_THEMES) as LaneColorTheme[];

const TAB_ITEMS = [
  { id: "songs" as const, label: "채보 목록", icon: Music2 },
  { id: "settings" as const, label: "설정", icon: Sliders },
  { id: "apk" as const, label: "Android", icon: Cpu },
] as const;

const SKIN_OPTIONS: { id: NoteShape; label: string }[] = [
  { id: "circle", label: "프로 서클" },
  { id: "flat_circle", label: "플랫 서클" },
  { id: "bar", label: "바형" },
];

const RESULT_JUDGE_ITEMS = [
  { key: "MAX" as const, label: "MAX", color: "text-zinc-100" },
  { key: "300" as const, label: "300", color: "text-amber-300" },
  { key: "200" as const, label: "200", color: "text-emerald-400" },
  { key: "100" as const, label: "100", color: "text-blue-400" },
  { key: "50" as const, label: "50", color: "text-violet-400" },
  { key: "MISS" as const, label: "MISS", color: "text-rose-400" },
] as const;

const TOGGLE_OPTIONS = [
  {
    key: "upscroll" as const,
    label: "업스크롤",
    desc: "판정선을 상단에 배치 (아래→위 스크롤)",
  },
  {
    key: "mirrorMode" as const,
    label: "미러 모드 (Mirror)",
    desc: "4개 레인을 좌우 반전",
  },
  {
    key: "hitsoundEnabled" as const,
    label: "타격음 사용 (기본 OFF)",
    desc: "노트 타격 시 짧은 클릭음 재생",
  },
  {
    key: "showHitError" as const,
    label: "상단 판정 오차 바",
    desc: "상단에 FAST/SLOW(ms) 및 평균 오차 마커 표시",
  },
  {
    key: "autoLatencyComp" as const,
    label: "출력 지연 자동 보정",
    desc: "브라우저 AudioContext 출력 지연을 자동 반영",
  },
  {
    key: "slideInput" as const,
    label: "터치 슬라이드 입력",
    desc: "손가락 이동 시 인접 레인 입력 자동 전환",
  },
  {
    key: "effectsEnabled" as const,
    label: "히트 이펙트",
    desc: "끄면 저사양 기기 프레임 안정성 향상",
  },
  {
    key: "noFail" as const,
    label: "노페일 (No Fail)",
    desc: "체력 0이어도 완주 유지",
  },
  {
    key: "autoPlay" as const,
    label: "AUTO",
    desc: "채보 확인용 자동 플레이",
  },
] as const;

const countFormatter = new Intl.NumberFormat("ko-KR");

function loadSettings(): PlaySettings {
  try {
    const raw = localStorage.getItem(SETTINGS_KEY);
    if (!raw) return DEFAULT_SETTINGS;
    const parsed = JSON.parse(raw) as Partial<PlaySettings>;
    const merged: PlaySettings = { ...DEFAULT_SETTINGS, ...parsed };
    if (!(merged.laneTheme in LANE_THEMES)) merged.laneTheme = "mono";
    return merged;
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

function computeTrimmedCalibration(samples: number[]): { mean: number; jitter: number } {
  if (samples.length === 0) return { mean: 0, jitter: 0 };
  const sorted = [...samples].sort((a, b) => a - b);
  const trim = sorted.length >= 6 ? Math.floor(sorted.length / 5) : 0;
  const sliced = sorted.slice(trim, sorted.length - trim);
  const mean = sliced.reduce((s, v) => s + v, 0) / sliced.length;
  const variance = sliced.reduce((s, v) => s + (v - mean) * (v - mean), 0) / sliced.length;
  return { mean, jitter: Math.sqrt(variance) };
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

  // Audio Sync Calibration Modal state
  const [calOpen, setCalOpen] = useState(false);
  const [calSamples, setCalSamples] = useState<number[]>([]);
  const [calLastDelta, setCalLastDelta] = useState<number | null>(null);
  const [calBeatFlash, setCalBeatFlash] = useState(false);
  const calAudioRef = useRef<ManiaAudioEngine | null>(null);
  const calRafRef = useRef<number>(0);

  const fileInputRef = useRef<HTMLInputElement | null>(null);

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

  // Calibration lifecycle
  const openCalibration = useCallback(() => {
    setCalSamples([]);
    setCalLastDelta(null);
    setCalOpen(true);
    const engine = new ManiaAudioEngine();
    calAudioRef.current = engine;
    engine.ensureContext();
    engine.setVolumes(Math.max(0.65, settings.bgmVolume), 0);
    engine.startCalibration();

    const loop = () => {
      const phase = engine.getCalibrationPhase();
      setCalBeatFlash(phase < 0.16);
      calRafRef.current = requestAnimationFrame(loop);
    };
    calRafRef.current = requestAnimationFrame(loop);
  }, [settings.bgmVolume]);

  const closeCalibration = useCallback(
    (apply: boolean) => {
      cancelAnimationFrame(calRafRef.current);
      calAudioRef.current?.dispose();
      calAudioRef.current = null;
      if (apply && calSamples.length >= 4) {
        const { mean } = computeTrimmedCalibration(calSamples);
        const recommended = Math.max(-300, Math.min(300, -Math.round(mean)));
        updateSetting("audioOffsetMs", recommended);
      }
      setCalOpen(false);
    },
    [calSamples, updateSetting]
  );

  const handleCalibrationTap = useCallback((eventTimeStamp: number) => {
    const delta = calAudioRef.current?.measureCalibrationTapMs(eventTimeStamp);
    if (delta === null || delta === undefined) return;
    setCalLastDelta(Math.round(delta));
    setCalSamples((prev) => [...prev.slice(-15), delta]);
  }, []);

  useEffect(() => {
    if (!calOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.repeat) return;
      if (e.code === "Escape") {
        e.preventDefault();
        closeCalibration(false);
        return;
      }
      if (e.code === "Space" || e.code === "KeyD" || e.code === "KeyF" || e.code === "KeyJ" || e.code === "KeyK") {
        e.preventDefault();
        handleCalibrationTap(e.timeStamp);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [calOpen, closeCalibration, handleCalibrationTap]);

  const calSummary = useMemo(() => computeTrimmedCalibration(calSamples), [calSamples]);
  const calRecommendedOffset = Math.max(-300, Math.min(300, -Math.round(calSummary.mean)));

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
        text: `${imported.length}개 채보 불러오기 완료 (${imported[0].title})`,
      });
    } catch (err) {
      setImportStatus({
        kind: "err",
        text: err instanceof Error ? err.message : "유효한 .osu 또는 .osz 파일을 선택하세요.",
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
    }, 150);
  };

  const isPlayingOnMobile = mode === "playing";

  const renderSettingsContent = (idPrefix: string) => (
    <div className="space-y-4 text-xs">
      {/* Scroll Speed */}
      <div className="space-y-1.5">
        <div className="flex justify-between">
          <label htmlFor={`${idPrefix}-scroll-speed`} className="font-semibold text-zinc-200">
            스크롤 배속
          </label>
          <span className="font-mono font-bold text-zinc-100 tabular-nums">
            {settings.scrollSpeed}
          </span>
        </div>
        <input
          id={`${idPrefix}-scroll-speed`}
          name="scrollSpeed"
          type="range"
          min={12}
          max={40}
          step={1}
          value={settings.scrollSpeed}
          onChange={(e) => updateSetting("scrollSpeed", Number(e.target.value))}
          className="w-full accent-zinc-200"
        />
        <div className="flex justify-between text-[10px] text-zinc-500">
          <span>12</span>
          <span>24 (기본)</span>
          <span>40</span>
        </div>
      </div>

      {/* Audio Sync Calibration */}
      <div className="space-y-2 p-3 rounded-lg bg-zinc-900/80 border border-zinc-800">
        <div className="flex justify-between items-center">
          <label htmlFor={`${idPrefix}-audio-offset`} className="font-semibold text-zinc-200">
            오디오 싱크 보정
          </label>
          <span className="font-mono font-bold text-zinc-100 tabular-nums">
            {settings.audioOffsetMs >= 0 ? `+${settings.audioOffsetMs}` : settings.audioOffsetMs} ms
          </span>
        </div>
        <input
          id={`${idPrefix}-audio-offset`}
          name="audioOffsetMs"
          type="range"
          min={-300}
          max={300}
          step={1}
          value={settings.audioOffsetMs}
          onChange={(e) => updateSetting("audioOffsetMs", Number(e.target.value))}
          className="w-full accent-zinc-200"
        />
        <div className="grid grid-cols-7 gap-1">
          {([-10, -5, -1, 0, 1, 5, 10] as const).map((d) => (
            <button
              key={d}
              type="button"
              onClick={() =>
                updateSetting(
                  "audioOffsetMs",
                  d === 0 ? 0 : Math.max(-300, Math.min(300, settings.audioOffsetMs + d))
                )
              }
              className="py-1 rounded bg-zinc-950 border border-zinc-800 text-[10px] font-mono text-zinc-300 hover:border-zinc-600"
            >
              {d === 0 ? "0" : d > 0 ? `+${d}` : d}
            </button>
          ))}
        </div>
        <button
          type="button"
          onClick={openCalibration}
          className="w-full py-2 rounded-md bg-zinc-100 text-zinc-950 font-bold text-xs flex items-center justify-center gap-1.5 hover:bg-white transition-colors"
        >
          <Activity className="w-3.5 h-3.5" aria-hidden="true" />
          <span>싱크 자동 측정 (탭 마법사)</span>
        </button>
      </div>

      {/* Hit Position & Judge Position */}
      <div className="grid grid-cols-2 gap-3">
        <div className="space-y-1">
          <div className="flex justify-between">
            <label htmlFor={`${idPrefix}-hit-pos`} className="font-semibold text-zinc-200">
              판정선 높이
            </label>
            <span className="font-mono font-bold text-zinc-100 tabular-nums">
              {settings.hitPositionPct}%
            </span>
          </div>
          <input
            id={`${idPrefix}-hit-pos`}
            type="range"
            min={70}
            max={90}
            step={1}
            value={settings.hitPositionPct}
            onChange={(e) => updateSetting("hitPositionPct", Number(e.target.value))}
            className="w-full accent-zinc-200"
          />
        </div>
        <div className="space-y-1">
          <div className="flex justify-between">
            <label htmlFor={`${idPrefix}-judge-pos`} className="font-semibold text-zinc-200">
              판정·콤보 위치
            </label>
            <span className="font-mono font-bold text-zinc-100 tabular-nums">
              {settings.judgePositionPct}%
            </span>
          </div>
          <input
            id={`${idPrefix}-judge-pos`}
            type="range"
            min={12}
            max={45}
            step={1}
            value={settings.judgePositionPct}
            onChange={(e) => updateSetting("judgePositionPct", Number(e.target.value))}
            className="w-full accent-zinc-200"
          />
        </div>
      </div>

      {/* Note Scale */}
      <div className="space-y-1">
        <div className="flex justify-between">
          <label htmlFor={`${idPrefix}-note-scale`} className="font-semibold text-zinc-200">
            노트 크기
          </label>
          <span className="font-mono font-bold text-zinc-100 tabular-nums">
            {settings.noteScalePct}%
          </span>
        </div>
        <input
          id={`${idPrefix}-note-scale`}
          type="range"
          min={80}
          max={115}
          step={1}
          value={settings.noteScalePct}
          onChange={(e) => updateSetting("noteScalePct", Number(e.target.value))}
          className="w-full accent-zinc-200"
        />
      </div>

      {/* Note Skin */}
      <fieldset className="space-y-1.5">
        <legend className="font-semibold text-zinc-200 block">노트 스킨</legend>
        <div className="grid grid-cols-3 gap-2">
          {SKIN_OPTIONS.map((shape) => {
            const active = settings.noteShape === shape.id;
            return (
              <button
                key={shape.id}
                type="button"
                aria-pressed={active}
                onClick={() => updateSetting("noteShape", shape.id)}
                className={`p-2 rounded-lg border text-center transition-colors ${
                  active
                    ? "border-zinc-200 bg-zinc-800 text-white"
                    : "border-zinc-800 bg-zinc-900/70 text-zinc-400 hover:border-zinc-700"
                }`}
              >
                <span className="text-[11px] font-semibold">{shape.label}</span>
              </button>
            );
          })}
        </div>
      </fieldset>

      {/* 4K Color Themes */}
      <fieldset className="space-y-1.5">
        <legend className="font-semibold text-zinc-200 block">4K 색상 테마</legend>
        <div className="grid grid-cols-4 gap-1.5">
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
                    ? "border-zinc-200 bg-zinc-800 text-white"
                    : "border-zinc-800 bg-zinc-900/70 text-zinc-400 hover:border-zinc-700"
                }`}
              >
                <div className="flex justify-center gap-0.5 mb-1.5" aria-hidden="true">
                  <span className="w-2.5 h-2 rounded-xs" style={{ backgroundColor: t.outer }} />
                  <span className="w-2.5 h-2 rounded-xs" style={{ backgroundColor: t.inner }} />
                  <span className="w-2.5 h-2 rounded-xs" style={{ backgroundColor: t.inner }} />
                  <span className="w-2.5 h-2 rounded-xs" style={{ backgroundColor: t.outer }} />
                </div>
                <span className="text-[10px] font-semibold">{t.label}</span>
              </button>
            );
          })}
        </div>
      </fieldset>

      {/* Volume */}
      <div className="grid grid-cols-2 gap-3 pt-1">
        <div className="space-y-1">
          <label htmlFor={`${idPrefix}-bgm-vol`} className="text-[11px] text-zinc-300 flex items-center gap-1">
            <Volume2 className="w-3.5 h-3.5 text-zinc-400" aria-hidden="true" /> BGM{" "}
            <span className="tabular-nums font-mono">{Math.round(settings.bgmVolume * 100)}%</span>
          </label>
          <input
            id={`${idPrefix}-bgm-vol`}
            type="range"
            min={0}
            max={1}
            step={0.05}
            value={settings.bgmVolume}
            onChange={(e) => updateSetting("bgmVolume", Number(e.target.value))}
            className="w-full accent-zinc-200"
          />
        </div>
        <div className="space-y-1">
          <label htmlFor={`${idPrefix}-sfx-vol`} className="text-[11px] text-zinc-300 flex items-center gap-1">
            <Volume2 className="w-3.5 h-3.5 text-zinc-400" aria-hidden="true" /> 타격음{" "}
            <span className="tabular-nums font-mono">
              {settings.hitsoundVolume === 0 ? "OFF" : `${Math.round(settings.hitsoundVolume * 100)}%`}
            </span>
          </label>
          <input
            id={`${idPrefix}-sfx-vol`}
            type="range"
            min={0}
            max={1}
            step={0.05}
            value={settings.hitsoundVolume}
            onChange={(e) => {
              const v = Number(e.target.value);
              setSettings((prev) => ({
                ...prev,
                hitsoundVolume: v,
                hitsoundEnabled: v > 0,
              }));
            }}
            className="w-full accent-zinc-200"
          />
        </div>
      </div>

      {/* Toggles */}
      <div className="space-y-1.5 pt-1">
        {TOGGLE_OPTIONS.map((opt) => (
          <label
            key={opt.key}
            className="flex items-center justify-between gap-3 p-2.5 rounded-lg bg-zinc-900/70 border border-zinc-800 hover:border-zinc-700 transition-colors cursor-pointer"
          >
            <div>
              <p className="font-semibold text-zinc-200">{opt.label}</p>
              <p className="text-[11px] text-zinc-500">{opt.desc}</p>
            </div>
            <input
              type="checkbox"
              name={opt.key}
              checked={settings[opt.key]}
              onChange={(e) => updateSetting(opt.key, e.target.checked)}
              className="w-4 h-4 accent-zinc-200 shrink-0"
            />
          </label>
        ))}
      </div>

      <button
        type="button"
        onClick={() => setSettings(DEFAULT_SETTINGS)}
        className="w-full py-2 rounded-lg bg-zinc-900 border border-zinc-800 text-zinc-400 hover:text-zinc-100 font-semibold text-xs transition-colors"
      >
        설정 초기화
      </button>
    </div>
  );

  return (
    <main
      className={`mania-stage-bg min-h-dvh text-zinc-100 flex flex-col lg:flex-row items-center justify-center overflow-x-hidden ${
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
        aria-label=".osu 또는 .osz 파일 선택"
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

      {/* Left: 9:16 Portrait Playfield */}
      <section
        aria-label="4K 플레이 화면"
        className={`relative bg-[#06070A] border-zinc-800 overflow-hidden flex flex-col shadow-2xl ${
          isPlayingOnMobile
            ? "w-full h-dvh lg:h-[88dvh] lg:max-h-[840px] lg:w-auto lg:aspect-[9/16] lg:rounded-xl lg:border"
            : "w-full max-w-[430px] aspect-[9/16] max-h-[82dvh] lg:max-h-[88dvh] rounded-xl border"
        }`}
      >
        {mode === "playing" ? (
          <Suspense
            fallback={
              <div className="flex-1 flex items-center justify-center bg-[#06070A] text-xs text-zinc-400">
                로딩 중…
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
            <header className="px-4 py-3 bg-[#0A0C10] border-b border-zinc-800/90 flex items-center justify-between gap-2 z-10">
              <div className="min-w-0">
                <div className="flex items-center gap-1.5">
                  <span translate="no" className="font-mono text-xs font-bold text-zinc-200 tracking-wide">
                    MANIA 4K
                  </span>
                  <span className="text-[10px] px-1.5 py-0.5 rounded bg-zinc-900 border border-zinc-800 text-zinc-400 font-medium">
                    v2.0
                  </span>
                </div>
                <h1 className="text-sm font-bold text-white truncate mt-0.5">{currentChart.title}</h1>
              </div>
              <div className="flex items-center gap-2 shrink-0">
                <div className="text-right tabular-nums font-mono" translate="no">
                  <p className="text-xs font-bold text-zinc-200">★ {currentChart.stars.toFixed(1)}</p>
                  <p className="text-[11px] text-zinc-500">
                    {currentChart.bpm} BPM · OD {currentChart.od}
                  </p>
                </div>
                <button
                  type="button"
                  onClick={openSettingsQuick}
                  aria-label="설정 열기"
                  className="px-2.5 py-1.5 rounded-md bg-zinc-900 border border-zinc-700 text-zinc-200 hover:bg-zinc-800 transition-colors inline-flex items-center gap-1 text-xs font-semibold"
                >
                  <Sliders className="w-3.5 h-3.5 text-zinc-400" aria-hidden="true" />
                  <span>설정</span>
                </button>
              </div>
            </header>

            {/* Stage Preview */}
            <div className="flex-1 grid grid-cols-4 relative bg-[#06070A] overflow-hidden">
              {currentChart.backgroundUrl ? (
                <img
                  src={currentChart.backgroundUrl}
                  alt=""
                  aria-hidden="true"
                  width={430}
                  height={700}
                  className="absolute inset-0 w-full h-full object-cover opacity-20 pointer-events-none"
                />
              ) : null}

              {PREVIEW_LANES.map((lane) => {
                const isInner = lane === 1 || lane === 2;
                const color = isInner ? theme.inner : theme.outer;
                const isFlashing = previewFlashLane === lane;
                const isCircleNote = settings.noteShape !== "bar";
                return (
                  <div
                    key={lane}
                    className="border-x border-zinc-900 relative flex flex-col justify-end"
                  >
                    {lane === 1 ? (
                      <div
                        aria-hidden="true"
                        className={`${isCircleNote ? "mx-auto w-7" : "mx-2.5"} opacity-35`}
                        style={{
                          height: 82,
                          backgroundColor: color,
                          transform: "translateY(-190px)",
                        }}
                      />
                    ) : null}
                    {isCircleNote ? (
                      <div
                        aria-hidden="true"
                        className="mx-auto w-9 h-9 rounded-full border-2 border-white/85 flex items-center justify-center shadow-md"
                        style={{
                          backgroundColor: color,
                          transform: `translateY(-${PREVIEW_OFFSETS[lane]}px)`,
                        }}
                      >
                        {settings.noteShape === "circle" ? (
                          <span className="w-5 h-5 rounded-full border-2 border-black/35" />
                        ) : null}
                      </div>
                    ) : (
                      <div
                        aria-hidden="true"
                        className="mx-1.5 h-3.5 rounded-xs"
                        style={{
                          backgroundColor: color,
                          transform: `translateY(-${PREVIEW_OFFSETS[lane]}px)`,
                        }}
                      />
                    )}
                    <button
                      type="button"
                      onClick={() => triggerPreviewLane(lane)}
                      aria-label={`${lane + 1}번 레인(${PREVIEW_KEY_LABELS[lane]})`}
                      className="h-14 border-t border-zinc-700 flex flex-col items-center justify-center transition-colors relative z-20"
                      style={{
                        backgroundColor: isFlashing ? "rgba(255,255,255,0.16)" : "#0B0D12",
                      }}
                    >
                      <span translate="no" className="font-mono text-xs font-bold text-zinc-300">
                        {PREVIEW_KEY_LABELS[lane]}
                      </span>
                    </button>
                  </div>
                );
              })}

              {/* Center Overlay */}
              <div className="absolute inset-x-0 top-0 bottom-14 flex flex-col items-center justify-center bg-[#06070A]/70 backdrop-blur-[1px] p-5 text-center z-10">
                <div className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded bg-zinc-900/90 border border-zinc-800 text-[11px] text-zinc-300 mb-3 font-mono">
                  <span>{currentChart.version}</span>
                  <span className="text-zinc-600">·</span>
                  <span>{countFormatter.format(currentChart.notes.length)} NOTES</span>
                </div>

                <h2 className="text-2xl font-bold tracking-tight text-white leading-tight mb-1 text-balance">
                  {currentChart.title}
                </h2>
                <p className="text-xs text-zinc-400 mb-4">{currentChart.artist}</p>

                {currentBest ? (
                  <div className="mb-4 px-3.5 py-2 rounded-lg bg-zinc-900/90 border border-zinc-700/80 flex items-center gap-3 tabular-nums">
                    <span translate="no" className="font-mono text-xl font-bold text-zinc-100">
                      {currentBest.grade}
                    </span>
                    <div className="text-left">
                      <p className="font-mono text-xs font-bold text-white" translate="no">
                        {String(currentBest.score).padStart(7, "0")}
                        {currentBest.fullCombo ? (
                          <span className="ml-1.5 text-[10px] text-emerald-400 font-bold">FC</span>
                        ) : null}
                      </p>
                      <p className="text-[11px] text-zinc-400">
                        {currentBest.accuracy.toFixed(2)}% · {currentBest.maxCombo} COMBO
                      </p>
                    </div>
                  </div>
                ) : null}

                <div className="flex flex-col gap-2 w-full max-w-[230px]">
                  <button
                    type="button"
                    onClick={startPlay}
                    onMouseEnter={() => {
                      loadManiaCanvas();
                    }}
                    onFocus={() => {
                      loadManiaCanvas();
                    }}
                    className="w-full py-3 rounded-lg bg-zinc-100 text-zinc-950 font-bold text-sm hover:bg-white active:scale-[0.98] transition-all flex items-center justify-center gap-2"
                  >
                    <Play className="w-4 h-4 fill-current" aria-hidden="true" />
                    <span>{settings.autoPlay ? "AUTO 시작" : "플레이"}</span>
                  </button>

                  <div className="flex flex-wrap items-center justify-center gap-1.5 text-[11px] text-zinc-300">
                    <button
                      type="button"
                      onClick={openCalibration}
                      className="px-2.5 py-1 rounded bg-zinc-900 border border-zinc-700 text-zinc-200 hover:bg-zinc-800 inline-flex items-center gap-1 font-medium"
                    >
                      <Activity className="w-3 h-3 text-zinc-400" aria-hidden="true" />
                      <span>싱크 {settings.audioOffsetMs >= 0 ? `+${settings.audioOffsetMs}` : settings.audioOffsetMs}ms</span>
                    </button>
                    <span className="px-2 py-1 rounded bg-zinc-900 border border-zinc-800 font-mono tabular-nums text-zinc-400">
                      배속 {settings.scrollSpeed}
                    </span>
                  </div>
                </div>
              </div>
            </div>
          </div>
        ) : null}

        {mode === "result" && lastResult ? (
          <div className="flex-1 flex flex-col justify-between p-5 bg-[#090B0F]">
            <div>
              <div className="flex items-center justify-between">
                <span className="text-xs font-semibold text-zinc-400">플레이 결과</span>
                {lastResult.autoPlay ? (
                  <span translate="no" className="px-2 py-0.5 rounded bg-zinc-800 text-zinc-300 text-[11px] font-semibold">
                    AUTO
                  </span>
                ) : null}
              </div>
              <h2 className="text-lg font-bold text-white mt-1 truncate">{lastResult.chartTitle}</h2>
              <p className="text-xs text-zinc-500">{lastResult.version}</p>
            </div>

            <div className="my-3 p-4 rounded-lg bg-zinc-900/90 border border-zinc-800 flex items-center justify-between">
              <div>
                <p className="text-[11px] text-zinc-500">SCORE</p>
                <p translate="no" className="font-mono text-3xl font-bold tracking-tight text-white tabular-nums">
                  {String(lastResult.score).padStart(7, "0")}
                </p>
                <div className="flex items-center gap-2 mt-1 tabular-nums font-mono">
                  <span className="text-xs font-bold text-zinc-200">{lastResult.accuracy.toFixed(2)}%</span>
                  <span className="text-xs text-zinc-500">MAX {lastResult.maxCombo}</span>
                </div>
              </div>

              <div className="text-center">
                <div
                  translate="no"
                  className="w-16 h-16 rounded-lg flex items-center justify-center font-mono text-3xl font-bold border border-zinc-700 bg-zinc-950 text-white"
                >
                  {lastResult.failed ? "F" : lastResult.grade}
                </div>
                {lastResult.fullCombo && !lastResult.failed ? (
                  <p translate="no" className="font-mono text-[10px] font-bold text-emerald-400 mt-1">
                    FULL COMBO
                  </p>
                ) : null}
              </div>
            </div>

            <div className="grid grid-cols-3 gap-1.5 tabular-nums font-mono">
              {RESULT_JUDGE_ITEMS.map((item) => (
                <div
                  key={item.key}
                  className="p-2 rounded bg-zinc-900/80 border border-zinc-800 flex items-center justify-between"
                >
                  <span translate="no" className={`text-xs font-bold ${item.color}`}>
                    {item.label}
                  </span>
                  <span className="text-sm font-bold text-white">{lastResult.counts[item.key]}</span>
                </div>
              ))}
            </div>

            <div className="mt-2.5 p-3 rounded-lg bg-zinc-900/80 border border-zinc-800 space-y-2 text-xs">
              <div className="flex items-center justify-between">
                <span className="text-zinc-400">전체 평균 오차</span>
                <span className="font-mono font-bold tabular-nums text-zinc-100">
                  {lastResult.meanOffsetMs >= 0 ? `+${lastResult.meanOffsetMs}` : lastResult.meanOffsetMs} ms
                  <span className="ml-1.5 text-[11px] font-normal text-zinc-500">
                    (FAST {lastResult.earlyCount} · SLOW {lastResult.lateCount})
                  </span>
                </span>
              </div>
              {Math.abs(lastResult.meanOffsetMs) >= 2 && !lastResult.autoPlay ? (
                <button
                  type="button"
                  onClick={() => {
                    const delta = -Math.round(lastResult.meanOffsetMs);
                    updateSetting(
                      "audioOffsetMs",
                      Math.max(-300, Math.min(300, settings.audioOffsetMs + delta))
                    );
                  }}
                  className="w-full py-1.5 rounded bg-zinc-800 border border-zinc-700 text-zinc-100 font-semibold hover:bg-zinc-700 transition-colors"
                >
                  평균 오차로 싱크 자동 보정 ({-Math.round(lastResult.meanOffsetMs) >= 0 ? "+" : ""}
                  {-Math.round(lastResult.meanOffsetMs)} ms)
                </button>
              ) : null}
            </div>

            <div className="grid grid-cols-2 gap-2 mt-3">
              <button
                type="button"
                onClick={startPlay}
                className="py-2.5 rounded-lg bg-zinc-100 text-zinc-950 font-bold text-sm flex items-center justify-center gap-1.5 hover:bg-white transition-colors"
              >
                <RotateCcw className="w-4 h-4" aria-hidden="true" /> 다시 플레이
              </button>
              <button
                type="button"
                onClick={() => setMode("menu")}
                className="py-2.5 rounded-lg bg-zinc-900 border border-zinc-700 text-zinc-200 font-semibold text-sm flex items-center justify-center gap-1.5 hover:bg-zinc-800 transition-colors"
              >
                <ArrowLeft className="w-4 h-4" aria-hidden="true" /> 곡 선택
              </button>
            </div>
          </div>
        ) : null}
      </section>

      {/* Right: Track Selector, Settings & Android Panel */}
      <aside
        aria-label="채보 및 설정"
        className={`${
          isPlayingOnMobile ? "hidden lg:flex" : "flex"
        } w-full max-w-[430px] lg:max-w-[420px] lg:max-h-[88dvh] bg-[#0B0D12] border border-zinc-800/90 rounded-xl flex-col overflow-hidden shadow-xl`}
      >
        <div
          role="tablist"
          aria-label="메뉴"
          className="grid grid-cols-3 border-b border-zinc-800 bg-[#090B0F]"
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
                className={`py-3 text-xs font-semibold flex items-center justify-center gap-1.5 border-b-2 transition-colors ${
                  active
                    ? "border-zinc-100 text-white bg-zinc-900/60"
                    : "border-transparent text-zinc-500 hover:text-zinc-200"
                }`}
              >
                <Icon className="w-3.5 h-3.5" aria-hidden="true" />
                <span>{tab.label}</span>
              </button>
            );
          })}
        </div>

        <div
          role="tabpanel"
          id={`panel-${sideTab}`}
          aria-labelledby={`tab-${sideTab}`}
          className="p-4 overflow-y-auto overscroll-contain space-y-3 flex-1"
        >
          {sideTab === "songs" ? (
            <>
              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                className={`w-full p-3 rounded-lg border border-dashed text-left transition-colors flex items-center gap-3 ${
                  dragOver
                    ? "border-zinc-300 bg-zinc-800/50"
                    : "border-zinc-700 bg-zinc-900/50 hover:border-zinc-500"
                }`}
              >
                <div className="w-9 h-9 rounded-md bg-zinc-800 border border-zinc-700 flex items-center justify-center shrink-0">
                  <Upload className="w-4 h-4 text-zinc-200" aria-hidden="true" />
                </div>
                <div className="min-w-0">
                  <p className="text-xs font-semibold text-white">.osu / .osz 불러오기</p>
                  <p className="text-[11px] text-zinc-500 mt-0.5">
                    4K 채보팩(.osz) 또는 .osu + 음원 파일 선택 / 드래그
                  </p>
                </div>
              </button>

              {importStatus ? (
                <div
                  role="status"
                  aria-live="polite"
                  className={`px-3 py-2 rounded-lg text-xs flex items-center gap-2 ${
                    importStatus.kind === "ok"
                      ? "bg-emerald-500/10 border border-emerald-500/30 text-emerald-300"
                      : "bg-rose-500/10 border border-rose-500/30 text-rose-300"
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

              <div className="space-y-1.5">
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
                      className={`w-full text-left p-3 rounded-lg border transition-colors flex items-center justify-between gap-2 ${
                        selected
                          ? "bg-zinc-900 border-zinc-400"
                          : "bg-zinc-950/70 border-zinc-800/90 hover:border-zinc-700"
                      }`}
                    >
                      <div className="min-w-0">
                        <div className="flex items-center gap-2">
                          <span
                            aria-hidden="true"
                            className="w-1 h-3.5 rounded-full shrink-0"
                            style={{ backgroundColor: chart.accentHex }}
                          />
                          <p className="text-sm font-semibold text-white truncate">{chart.title}</p>
                        </div>
                        <p className="text-[11px] text-zinc-500 mt-0.5 truncate">
                          {chart.artist} · {chart.version}
                          {chart.convertedFromKeys !== undefined ? (
                            <span className="ml-1 text-zinc-400">({chart.convertedFromKeys}K→4K)</span>
                          ) : null}
                        </p>
                      </div>

                      <div className="text-right tabular-nums font-mono shrink-0" translate="no">
                        <p className="text-xs font-bold text-zinc-200">★ {chart.stars.toFixed(1)}</p>
                        <p className="text-[11px] text-zinc-500">{chart.bpm} BPM</p>
                        {best ? (
                          <p className="text-[10px] font-bold text-emerald-400 inline-flex items-center gap-0.5">
                            <Trophy className="w-2.5 h-2.5" aria-hidden="true" /> {best.grade}{" "}
                            {best.accuracy.toFixed(1)}%
                          </p>
                        ) : null}
                      </div>
                    </button>
                  );
                })}
              </div>

              <div className="p-3 rounded-lg bg-zinc-900/60 border border-zinc-800 text-[11px] text-zinc-400 leading-relaxed">
                모바일 4레인 동시 멀티터치 · PC 키보드{" "}
                <strong className="text-zinc-200 font-mono" translate="no">
                  D F J K
                </strong>{" "}
                / 방향키 / <strong className="text-zinc-200 font-mono">R</strong> 재시작 /{" "}
                <strong className="text-zinc-200 font-mono">Esc</strong> 일시정지
              </div>
            </>
          ) : null}

          {sideTab === "settings" ? renderSettingsContent("desk") : null}

          {sideTab === "apk" ? (
            <Suspense
              fallback={
                <div className="py-10 text-center text-xs text-zinc-500">로딩 중…</div>
              }
            >
              <NativeApkPanel />
            </Suspense>
          ) : null}
        </div>
      </aside>

      {/* Mobile Settings Sheet */}
      {mobileSettingsOpen ? (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="mobile-settings-title"
          className="fixed inset-0 z-50 lg:hidden bg-black/80 backdrop-blur-xs flex items-end justify-center p-2"
          onClick={(e) => {
            if (e.target === e.currentTarget) setMobileSettingsOpen(false);
          }}
        >
          <div className="w-full max-w-[430px] max-h-[84dvh] bg-[#0B0D12] border border-zinc-700 rounded-xl flex flex-col overflow-hidden">
            <div className="px-4 py-3 border-b border-zinc-800 bg-[#090B0F] flex items-center justify-between">
              <h2 id="mobile-settings-title" className="text-sm font-bold text-white">
                설정
              </h2>
              <button
                type="button"
                onClick={() => setMobileSettingsOpen(false)}
                aria-label="닫기"
                className="px-2.5 py-1 rounded bg-zinc-800 border border-zinc-700 text-xs font-semibold text-zinc-200 inline-flex items-center gap-1"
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

      {/* Audio Sync Calibration Wizard Modal */}
      {calOpen ? (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="cal-title"
          className="fixed inset-0 z-50 bg-black/85 backdrop-blur-xs flex items-center justify-center p-4"
        >
          <div className="w-full max-w-[380px] bg-[#0E1016] border border-zinc-700 rounded-xl p-5 space-y-4">
            <div className="flex items-center justify-between">
              <h2 id="cal-title" className="text-base font-bold text-white">
                오디오 싱크 자동 측정
              </h2>
              <span className="text-[11px] font-mono text-zinc-400">120 BPM</span>
            </div>
            <p className="text-xs text-zinc-400">
              비트가 들릴 때마다 아래 버튼(또는 Space / D F J K)을 8~12회 탭하세요.
            </p>

            <button
              type="button"
              onPointerDown={(e) => {
                e.preventDefault();
                handleCalibrationTap(e.timeStamp);
              }}
              className={`w-full h-32 rounded-lg border font-bold text-base transition-colors ${
                calBeatFlash
                  ? "bg-zinc-200 border-white text-zinc-950"
                  : "bg-zinc-900 border-zinc-700 text-zinc-100 hover:bg-zinc-800"
              }`}
            >
              박자에 맞춰 탭 ({calSamples.length}회)
            </button>

            <div className="p-3 rounded-lg bg-zinc-950 border border-zinc-800 text-center space-y-1 font-mono">
              <p className="text-sm font-bold text-white">
                {calLastDelta === null
                  ? "대기 중"
                  : `방금 탭: ${calLastDelta >= 0 ? `+${calLastDelta}` : calLastDelta} ms`}
              </p>
              <p className="text-xs text-zinc-400">
                {calSamples.length >= 4
                  ? `권장 싱크: ${calRecommendedOffset >= 0 ? `+${calRecommendedOffset}` : calRecommendedOffset} ms (편차 ±${calSummary.jitter.toFixed(1)} ms)`
                  : "최소 4회 이상 탭하면 권장 오프셋이 계산됩니다"}
              </p>
            </div>

            <div className="grid grid-cols-2 gap-2">
              <button
                type="button"
                onClick={() => closeCalibration(false)}
                className="py-2.5 rounded-lg bg-zinc-900 border border-zinc-700 text-zinc-300 font-semibold text-xs hover:bg-zinc-800"
              >
                취소
              </button>
              <button
                type="button"
                disabled={calSamples.length < 4}
                onClick={() => closeCalibration(true)}
                className="py-2.5 rounded-lg bg-zinc-100 text-zinc-950 font-bold text-xs hover:bg-white disabled:opacity-40"
              >
                측정값 적용
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </main>
  );
}
