import { useState, useEffect, useRef, useCallback } from "react";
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
} from "lucide-react";
import ManiaCanvas from "../components/ManiaCanvas";
import NativeApkPanel from "../components/NativeApkPanel";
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

const SETTINGS_KEY = "mania_v4_settings_v1";
const RECORDS_KEY = "mania_v4_records_v1";

type SideTab = "songs" | "settings" | "apk";
type ScreenMode = "menu" | "playing" | "result";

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
  const [charts, setCharts] = useState<ManiaChart[]>(BUILTIN_CHARTS);
  const [selectedId, setSelectedId] = useState<string>(BUILTIN_CHARTS[0].id);
  const [settings, setSettings] = useState<PlaySettings>(loadSettings);
  const [records, setRecords] = useState<Record<string, BestRecord>>(loadRecords);
  const [sideTab, setSideTab] = useState<SideTab>("songs");
  const [mode, setMode] = useState<ScreenMode>("menu");
  const [lastResult, setLastResult] = useState<PlayResult | null>(null);
  const [importStatus, setImportStatus] = useState<{ kind: "ok" | "err"; text: string } | null>(null);
  const [dragOver, setDragOver] = useState(false);

  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const currentChart = charts.find((c) => c.id === selectedId) ?? charts[0];
  const currentBest = records[currentChart.id];
  const theme = LANE_THEMES[settings.laneTheme];

  useEffect(() => {
    try {
      localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
    } catch {
      // ignore storage quota
    }
  }, [settings]);

  const updateSetting = <K extends keyof PlaySettings>(key: K, value: PlaySettings[K]) => {
    setSettings((prev) => ({ ...prev, [key]: value }));
  };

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
        text: err instanceof Error ? err.message : "채보 파일을 읽지 못했어요.",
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

  const startPlay = () => {
    setLastResult(null);
    setMode("playing");
  };

  const isPlayingOnMobile = mode === "playing";

  return (
    <div
      className={`min-h-dvh bg-[#070912] text-slate-100 flex flex-col lg:flex-row items-center justify-center ${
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
      {/* Hidden File Input for .osu / .osz */}
      <input
        ref={fileInputRef}
        type="file"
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

      {/* Left: 9:16 Portrait Mobile Playfield Frame */}
      <section
        aria-label="세로 4K 플레이 화면"
        className={`relative bg-[#0B0F1F] border-slate-700/70 overflow-hidden flex flex-col shadow-[0_0_60px_rgba(56,189,248,0.12)] ${
          isPlayingOnMobile
            ? "w-full h-dvh lg:h-[88dvh] lg:max-h-[840px] lg:w-auto lg:aspect-[9/16] lg:rounded-2xl lg:border"
            : "w-full max-w-[430px] aspect-[9/16] max-h-[82dvh] lg:max-h-[88dvh] rounded-2xl border"
        }`}
      >
        {mode === "playing" && (
          <ManiaCanvas
            chart={currentChart}
            settings={settings}
            onFinish={handleFinish}
            onExit={() => setMode("menu")}
          />
        )}

        {mode === "menu" && (
          <div className="flex-1 flex flex-col relative">
            {/* Top Status Strip */}
            <header className="px-4 py-3 bg-[#0F1426]/95 border-b border-slate-800/90 flex items-center justify-between gap-2 z-10">
              <div className="min-w-0">
                <div className="flex items-center gap-1.5">
                  <span className="inline-block w-2 h-2 rounded-full bg-sky-400 shadow-[0_0_8px_#38BDF8]" />
                  <span className="text-[11px] font-bold text-sky-300 tracking-wide">MANIA-V4</span>
                  <span className="text-[10px] px-1.5 py-0.5 rounded bg-slate-800 text-slate-300 font-semibold">
                    세로 4K
                  </span>
                </div>
                <h1 className="text-sm font-extrabold text-white truncate mt-0.5">{currentChart.title}</h1>
              </div>
              <div className="text-right tabular-nums shrink-0">
                <p className="text-xs font-extrabold text-amber-300">★ {currentChart.stars.toFixed(1)}</p>
                <p className="text-[11px] text-slate-400">
                  {currentChart.bpm} BPM · OD {currentChart.od}
                </p>
              </div>
            </header>

            {/* Live Stage Preview Background */}
            <div className="flex-1 grid grid-cols-4 relative bg-gradient-to-b from-[#070A16] via-[#0B1022] to-[#121A36] overflow-hidden">
              {currentChart.backgroundUrl && (
                <img
                  src={currentChart.backgroundUrl}
                  alt=""
                  className="absolute inset-0 w-full h-full object-cover opacity-25 pointer-events-none"
                />
              )}

              {[0, 1, 2, 3].map((lane) => {
                const isInner = lane === 1 || lane === 2;
                const color = isInner ? theme.inner : theme.outer;
                const glow = isInner ? theme.innerGlow : theme.outerGlow;
                const offsets = [58, 132, 92, 186];
                return (
                  <div key={lane} className="border-x border-slate-800/60 relative flex flex-col justify-end">
                    {lane === 1 && (
                      <div
                        className="mx-2.5 rounded-t-sm opacity-45"
                        style={{
                          height: 82,
                          backgroundColor: color,
                          transform: "translateY(-195px)",
                        }}
                      />
                    )}
                    <div
                      className="mx-1.5 h-4 rounded-sm"
                      style={{
                        backgroundColor: color,
                        boxShadow: `0 0 14px ${glow}`,
                        transform: `translateY(-${offsets[lane]}px)`,
                      }}
                    />
                    <div className="h-14 border-t-2 border-amber-300/80 bg-[#0D1326]/90 flex flex-col items-center justify-center">
                      <span className="text-xs font-bold text-slate-200">{["D", "F", "J", "K"][lane]}</span>
                      <span className="text-[9px] text-slate-500">터치</span>
                    </div>
                  </div>
                );
              })}

              {/* Center Play Call-to-Action Overlay */}
              <div className="absolute inset-0 flex flex-col items-center justify-center bg-[#070912]/62 backdrop-blur-[2px] p-5 text-center">
                <div className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-slate-900/85 border border-slate-700/80 text-xs text-slate-200 mb-3">
                  <Smartphone className="w-3.5 h-3.5 text-sky-400" />
                  <span>{currentChart.version}</span>
                  <span className="text-slate-500">·</span>
                  <span className="tabular-nums">{currentChart.notes.length} 노트</span>
                </div>

                <h2 className="text-2xl font-black tracking-tight text-white leading-tight mb-1" style={{ wordBreak: "keep-all" }}>
                  {currentChart.title}
                </h2>
                <p className="text-xs text-slate-300 mb-4">{currentChart.artist}</p>

                {currentBest && (
                  <div className="mb-4 px-3.5 py-2 rounded-xl bg-slate-900/85 border border-amber-400/35 flex items-center gap-3 tabular-nums">
                    <span className="text-lg font-black text-amber-300">{currentBest.grade}</span>
                    <div className="text-left">
                      <p className="text-xs font-bold text-white">
                        {String(currentBest.score).padStart(7, "0")}
                        {currentBest.fullCombo && (
                          <span className="ml-1.5 text-[10px] text-emerald-300 font-extrabold">FC</span>
                        )}
                      </p>
                      <p className="text-[11px] text-slate-400">
                        정확도 {currentBest.accuracy.toFixed(2)}% · 최대 {currentBest.maxCombo} 콤보
                      </p>
                    </div>
                  </div>
                )}

                <div className="flex flex-col gap-2.5 w-full max-w-[230px]">
                  <button
                    type="button"
                    onClick={startPlay}
                    className="w-full py-3.5 rounded-xl bg-gradient-to-r from-sky-400 via-cyan-300 to-rose-400 text-slate-950 font-black text-sm shadow-[0_0_24px_rgba(56,189,248,0.4)] hover:brightness-110 active:scale-[0.98] transition flex items-center justify-center gap-2"
                  >
                    <Play className="w-4 h-4 fill-current" />
                    {settings.autoPlay ? "AUTO 데모 시작" : "플레이 시작"}
                  </button>

                  <div className="flex items-center justify-center gap-2 text-[11px] text-slate-300">
                    <span className="px-2 py-0.5 rounded bg-slate-900/80 border border-slate-700/70 tabular-nums">
                      배속 {settings.scrollSpeed}
                    </span>
                    <span className="px-2 py-0.5 rounded bg-slate-900/80 border border-slate-700/70">
                      {settings.upscroll ? "업스크롤" : "다운스크롤"}
                    </span>
                    <span className="px-2 py-0.5 rounded bg-slate-900/80 border border-slate-700/70 tabular-nums">
                      싱크 {settings.audioOffsetMs >= 0 ? `+${settings.audioOffsetMs}` : settings.audioOffsetMs}ms
                    </span>
                  </div>
                </div>
              </div>
            </div>
          </div>
        )}

        {mode === "result" && lastResult && (
          <div className="flex-1 flex flex-col justify-between p-5 bg-gradient-to-b from-[#0C1226] via-[#090D1C] to-[#070912]">
            <div>
              <div className="flex items-center justify-between">
                <span className="text-xs font-bold text-sky-400">플레이 결과</span>
                {lastResult.autoPlay && (
                  <span className="px-2 py-0.5 rounded bg-amber-400/20 text-amber-300 text-[11px] font-bold inline-flex items-center gap-1">
                    <Bot className="w-3 h-3" /> AUTO 데모
                  </span>
                )}
              </div>
              <h2 className="text-lg font-extrabold text-white mt-1 truncate">{lastResult.chartTitle}</h2>
              <p className="text-xs text-slate-400">{lastResult.version}</p>
            </div>

            {/* Grade & Score Hero */}
            <div className="my-3 p-4 rounded-2xl bg-[#111831]/90 border border-slate-700/70 flex items-center justify-between">
              <div>
                <p className="text-[11px] text-slate-400">최종 점수</p>
                <p className="text-3xl font-black tracking-tight text-white tabular-nums">
                  {String(lastResult.score).padStart(7, "0")}
                </p>
                <div className="flex items-center gap-2 mt-1.5 tabular-nums">
                  <span className="text-xs font-bold text-sky-300">{lastResult.accuracy.toFixed(2)}%</span>
                  <span className="text-xs text-slate-400">최대 {lastResult.maxCombo} 콤보</span>
                </div>
              </div>

              <div className="text-center">
                <div
                  className={`w-16 h-16 rounded-2xl flex items-center justify-center text-3xl font-black border ${
                    lastResult.failed
                      ? "bg-rose-500/20 border-rose-500/60 text-rose-400"
                      : lastResult.grade === "SS" || lastResult.grade === "S"
                        ? "bg-amber-400/20 border-amber-300/60 text-amber-300 shadow-[0_0_24px_rgba(251,191,36,0.3)]"
                        : "bg-sky-400/20 border-sky-400/50 text-sky-300"
                  }`}
                >
                  {lastResult.failed ? "F" : lastResult.grade}
                </div>
                {lastResult.fullCombo && !lastResult.failed && (
                  <p className="text-[10px] font-extrabold text-emerald-300 mt-1">FULL COMBO</p>
                )}
              </div>
            </div>

            {/* Judgment Breakdown */}
            <div className="grid grid-cols-3 gap-2 tabular-nums">
              {[
                { key: "MAX" as const, label: "MAX", color: "text-amber-300" },
                { key: "300" as const, label: "300", color: "text-sky-300" },
                { key: "200" as const, label: "200", color: "text-emerald-300" },
                { key: "100" as const, label: "100", color: "text-purple-300" },
                { key: "50" as const, label: "50", color: "text-orange-300" },
                { key: "MISS" as const, label: "MISS", color: "text-rose-400" },
              ].map((item) => (
                <div
                  key={item.key}
                  className="p-2.5 rounded-xl bg-slate-900/80 border border-slate-800 flex items-center justify-between"
                >
                  <span className={`text-xs font-extrabold ${item.color}`}>{item.label}</span>
                  <span className="text-sm font-bold text-white">{lastResult.counts[item.key]}</span>
                </div>
              ))}
            </div>

            <div className="mt-3 px-3 py-2 rounded-xl bg-slate-900/70 border border-slate-800 flex items-center justify-between text-xs">
              <span className="text-slate-400">평균 판정 오차</span>
              <span className="font-bold tabular-nums text-slate-200">
                {lastResult.meanOffsetMs >= 0 ? `+${lastResult.meanOffsetMs}` : lastResult.meanOffsetMs} ms{" "}
                <span className="text-[11px] font-normal text-slate-400">
                  ({Math.abs(lastResult.meanOffsetMs) < 5 ? "정확함" : lastResult.meanOffsetMs < 0 ? "빠름" : "느림"})
                </span>
              </span>
            </div>

            {/* Action Buttons */}
            <div className="grid grid-cols-2 gap-2.5 mt-4">
              <button
                type="button"
                onClick={startPlay}
                className="py-3 rounded-xl bg-sky-400 text-slate-950 font-extrabold text-sm flex items-center justify-center gap-1.5 hover:bg-sky-300 transition"
              >
                <RotateCcw className="w-4 h-4" /> 다시 플레이
              </button>
              <button
                type="button"
                onClick={() => setMode("menu")}
                className="py-3 rounded-xl bg-slate-800 border border-slate-700 text-white font-bold text-sm flex items-center justify-center gap-1.5 hover:bg-slate-700 transition"
              >
                <ArrowLeft className="w-4 h-4" /> 곡 선택
              </button>
            </div>
          </div>
        )}
      </section>

      {/* Right: Track Selector, Settings & C++20 Android APK Panel */}
      <aside
        className={`${
          isPlayingOnMobile ? "hidden lg:flex" : "flex"
        } w-full max-w-[430px] lg:max-w-[420px] lg:max-h-[88dvh] bg-[#0F1426] border border-slate-800/90 rounded-2xl flex-col overflow-hidden`}
      >
        {/* Tab Bar */}
        <nav className="grid grid-cols-3 border-b border-slate-800 bg-[#0B0F1F]" aria-label="관리 메뉴">
          {[
            { id: "songs" as const, label: "채보 목록", icon: Music2 },
            { id: "settings" as const, label: "플레이 설정", icon: Sliders },
            { id: "apk" as const, label: "C++ APK", icon: Cpu },
          ].map((tab) => {
            const Icon = tab.icon;
            const active = sideTab === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                onClick={() => setSideTab(tab.id)}
                className={`py-3 text-xs font-bold flex items-center justify-center gap-1.5 border-b-2 transition ${
                  active
                    ? "border-sky-400 text-white bg-[#131A33]"
                    : "border-transparent text-slate-400 hover:text-slate-200"
                }`}
              >
                <Icon className={`w-3.5 h-3.5 ${active ? "text-sky-400" : ""}`} />
                <span>{tab.label}</span>
              </button>
            );
          })}
        </nav>

        {/* Tab Body */}
        <div className="p-4 overflow-y-auto space-y-3.5 flex-1">
          {sideTab === "songs" && (
            <>
              {/* .osu / .osz Dropzone */}
              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                className={`w-full p-3.5 rounded-xl border border-dashed text-left transition flex items-center gap-3 ${
                  dragOver
                    ? "border-sky-400 bg-sky-500/15"
                    : "border-slate-700 bg-slate-900/60 hover:border-sky-400/70 hover:bg-slate-900"
                }`}
              >
                <div className="w-10 h-10 rounded-lg bg-sky-500/15 border border-sky-400/30 flex items-center justify-center shrink-0">
                  <Upload className="w-5 h-5 text-sky-300" />
                </div>
                <div className="min-w-0">
                  <p className="text-xs font-bold text-white">.osu / .osz 채보 불러오기</p>
                  <p className="text-[11px] text-slate-400 mt-0.5" style={{ wordBreak: "keep-all" }}>
                    osu!mania 4K 압축팩(.osz) 또는 .osu + 음원을 끌어다 놓아도 바로 플레이돼요
                  </p>
                </div>
              </button>

              {importStatus && (
                <div
                  className={`px-3 py-2 rounded-lg text-xs flex items-center gap-2 ${
                    importStatus.kind === "ok"
                      ? "bg-emerald-500/15 border border-emerald-500/30 text-emerald-300"
                      : "bg-rose-500/15 border border-rose-500/30 text-rose-300"
                  }`}
                >
                  {importStatus.kind === "ok" ? (
                    <CheckCircle2 className="w-4 h-4 shrink-0" />
                  ) : (
                    <AlertCircle className="w-4 h-4 shrink-0" />
                  )}
                  <span className="truncate">{importStatus.text}</span>
                </div>
              )}

              {/* Chart List */}
              <div className="space-y-2">
                {charts.map((chart) => {
                  const selected = chart.id === currentChart.id;
                  const best = records[chart.id];
                  return (
                    <button
                      key={chart.id}
                      type="button"
                      onClick={() => {
                        setSelectedId(chart.id);
                        if (mode !== "playing") setMode("menu");
                      }}
                      className={`w-full text-left p-3 rounded-xl border transition flex items-center justify-between gap-2 ${
                        selected
                          ? "bg-[#151D38] border-sky-400/80 shadow-[0_0_20px_rgba(56,189,248,0.12)]"
                          : "bg-slate-900/60 border-slate-800 hover:border-slate-700"
                      }`}
                    >
                      <div className="min-w-0">
                        <div className="flex items-center gap-1.5">
                          <span
                            className="w-1.5 h-4 rounded-full shrink-0"
                            style={{ backgroundColor: chart.accentHex }}
                          />
                          <p className="text-sm font-bold text-white truncate">{chart.title}</p>
                        </div>
                        <p className="text-[11px] text-slate-400 mt-0.5 truncate">
                          {chart.artist} · {chart.version}
                          {chart.convertedFromKeys !== undefined && (
                            <span className="ml-1 text-amber-300">({chart.convertedFromKeys}K→4K)</span>
                          )}
                        </p>
                      </div>

                      <div className="text-right tabular-nums shrink-0">
                        <p className="text-xs font-extrabold text-amber-300">★ {chart.stars.toFixed(1)}</p>
                        <p className="text-[11px] text-slate-400">{chart.bpm} BPM</p>
                        {best && (
                          <p className="text-[10px] font-bold text-emerald-300 inline-flex items-center gap-0.5">
                            <Trophy className="w-2.5 h-2.5" /> {best.grade} {best.accuracy.toFixed(1)}%
                          </p>
                        )}
                      </div>
                    </button>
                  );
                })}
              </div>

              {/* Quick Controls Note */}
              <div className="p-3 rounded-xl bg-slate-900/60 border border-slate-800/80 text-[11px] text-slate-400 leading-relaxed flex items-start gap-2">
                <Sparkles className="w-4 h-4 text-sky-400 shrink-0 mt-0.5" />
                <p style={{ wordBreak: "keep-all" }}>
                  모바일은 화면 아래 4개 레인을 양손 엄지·검지로 동시에 터치할 수 있어요. PC 미리보기에서는{" "}
                  <strong className="text-slate-200">D · F · J · K</strong> 키나 마우스 클릭으로 바로 테스트해 보세요.
                </p>
              </div>
            </>
          )}

          {sideTab === "settings" && (
            <div className="space-y-4 text-xs">
              {/* Scroll Speed */}
              <div className="space-y-1.5">
                <div className="flex justify-between">
                  <label htmlFor="scroll-speed" className="font-bold text-slate-200">
                    노트 스크롤 배속
                  </label>
                  <span className="font-bold text-sky-300 tabular-nums">{settings.scrollSpeed}</span>
                </div>
                <input
                  id="scroll-speed"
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

              {/* Audio Offset */}
              <div className="space-y-1.5">
                <div className="flex justify-between">
                  <label htmlFor="audio-offset" className="font-bold text-slate-200">
                    오디오 싱크 보정
                  </label>
                  <span className="font-bold text-sky-300 tabular-nums">
                    {settings.audioOffsetMs >= 0 ? `+${settings.audioOffsetMs}` : settings.audioOffsetMs} ms
                  </span>
                </div>
                <input
                  id="audio-offset"
                  type="range"
                  min={-150}
                  max={150}
                  step={5}
                  value={settings.audioOffsetMs}
                  onChange={(e) => updateSetting("audioOffsetMs", Number(e.target.value))}
                  className="w-full accent-sky-400"
                />
              </div>

              {/* Hit Position */}
              <div className="space-y-1.5">
                <div className="flex justify-between">
                  <label htmlFor="hit-pos" className="font-bold text-slate-200">
                    판정선 높이 (세로 화면 기준)
                  </label>
                  <span className="font-bold text-sky-300 tabular-nums">{settings.hitPositionPct}%</span>
                </div>
                <input
                  id="hit-pos"
                  type="range"
                  min={74}
                  max={90}
                  step={1}
                  value={settings.hitPositionPct}
                  onChange={(e) => updateSetting("hitPositionPct", Number(e.target.value))}
                  className="w-full accent-sky-400"
                />
              </div>

              {/* Lane Color Theme */}
              <div className="space-y-1.5">
                <span className="font-bold text-slate-200 block">4K 노트 색상 테마</span>
                <div className="grid grid-cols-3 gap-2">
                  {(Object.keys(LANE_THEMES) as LaneColorTheme[]).map((key) => {
                    const t = LANE_THEMES[key];
                    const active = settings.laneTheme === key;
                    return (
                      <button
                        key={key}
                        type="button"
                        onClick={() => updateSetting("laneTheme", key)}
                        className={`p-2 rounded-lg border text-center transition ${
                          active ? "border-sky-400 bg-slate-800 text-white" : "border-slate-800 bg-slate-900/70 text-slate-400"
                        }`}
                      >
                        <div className="flex justify-center gap-1 mb-1.5">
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
              </div>

              {/* Audio Volumes */}
              <div className="grid grid-cols-2 gap-3 pt-1">
                <div className="space-y-1">
                  <label htmlFor="bgm-vol" className="text-[11px] text-slate-300 flex items-center gap-1">
                    <Volume2 className="w-3.5 h-3.5 text-sky-400" /> BGM {Math.round(settings.bgmVolume * 100)}%
                  </label>
                  <input
                    id="bgm-vol"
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
                  <label htmlFor="sfx-vol" className="text-[11px] text-slate-300 flex items-center gap-1">
                    <Volume2 className="w-3.5 h-3.5 text-rose-400" /> 타격음 {Math.round(settings.hitsoundVolume * 100)}%
                  </label>
                  <input
                    id="sfx-vol"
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

              {/* Toggles */}
              <div className="space-y-2 pt-1">
                {[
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
                    desc: "판정선 근처에 빠름/느림(ms) 타이밍 게이지를 띄워요",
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
                ].map((opt) => (
                  <label
                    key={opt.key}
                    className="flex items-center justify-between gap-3 p-2.5 rounded-xl bg-slate-900/70 border border-slate-800 cursor-pointer"
                  >
                    <div>
                      <p className="font-bold text-slate-200">{opt.label}</p>
                      <p className="text-[11px] text-slate-400 mt-0.5">{opt.desc}</p>
                    </div>
                    <input
                      type="checkbox"
                      checked={settings[opt.key]}
                      onChange={(e) => updateSetting(opt.key, e.target.checked)}
                      className="w-4 h-4 accent-sky-400 shrink-0"
                    />
                  </label>
                ))}
              </div>
            </div>
          )}

          {sideTab === "apk" && <NativeApkPanel />}
        </div>
      </aside>
    </div>
  );
}
