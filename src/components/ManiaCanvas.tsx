import { useEffect, useRef, useState, useCallback } from "react";
import { Pause, Play, RotateCcw, ArrowLeft, Bot, Sparkles } from "lucide-react";
import { ManiaAudioEngine } from "../mania/audioEngine";
import { ManiaEngine } from "../mania/engine";
import { LANE_THEMES, type JudgmentKind, type ManiaChart, type PlayResult, type PlaySettings } from "../mania/types";

interface ManiaCanvasProps {
  chart: ManiaChart;
  settings: PlaySettings;
  onFinish: (result: PlayResult) => void;
  onExit: () => void;
}

const KEY_TO_LANE: Record<string, 0 | 1 | 2 | 3> = {
  KeyD: 0,
  KeyF: 1,
  KeyJ: 2,
  KeyK: 3,
  ArrowLeft: 0,
  ArrowDown: 1,
  ArrowUp: 2,
  ArrowRight: 3,
};

const JUDGE_COLORS: Record<JudgmentKind, string> = {
  MAX: "#FDE047",
  "300": "#38BDF8",
  "200": "#34D399",
  "100": "#C084FC",
  "50": "#FB923C",
  MISS: "#F43F5E",
};

export default function ManiaCanvas({ chart, settings, onFinish, onExit }: ManiaCanvasProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const audioRef = useRef<ManiaAudioEngine | null>(null);
  const engineRef = useRef<ManiaEngine | null>(null);
  const settingsRef = useRef(settings);
  const activePointersRef = useRef<Map<number, 0 | 1 | 2 | 3>>(new Map());
  const pressedKeysRef = useRef<Set<string>>(new Set());
  const finishedReportedRef = useRef(false);

  const [paused, setPaused] = useState(false);
  const pausedRef = useRef(false);
  const [hud, setHud] = useState({ score: 0, accuracy: 100, combo: 0, hp: 100, progress: 0 });
  const [runKey, setRunKey] = useState(0);

  useEffect(() => {
    settingsRef.current = settings;
    audioRef.current?.setVolumes(
      settings.bgmVolume,
      settings.hitsoundEnabled ? settings.hitsoundVolume : 0
    );
  }, [settings]);

  const togglePause = useCallback(() => {
    const audio = audioRef.current;
    if (!audio) return;
    if (pausedRef.current) {
      pausedRef.current = false;
      setPaused(false);
      audio.resume();
    } else {
      pausedRef.current = true;
      setPaused(true);
      audio.pause();
    }
  }, []);

  const handleRestart = useCallback(() => {
    pausedRef.current = false;
    setPaused(false);
    setRunKey((k) => k + 1);
  }, []);

  useEffect(() => {
    finishedReportedRef.current = false;
    pausedRef.current = false;
    setPaused(false);
    activePointersRef.current.clear();
    pressedKeysRef.current.clear();

    const audio = new ManiaAudioEngine();
    audioRef.current = audio;

    const engine = new ManiaEngine(chart, {
      autoPlay: settingsRef.current.autoPlay,
      noFail: settingsRef.current.noFail,
      onHitAudio: (lane, isRelease) => {
        if (settingsRef.current.hitsoundEnabled) {
          audio.playHitSound(lane, isRelease);
        }
      },
    });
    engineRef.current = engine;

    audio.startChart(
      chart,
      settingsRef.current.bgmVolume,
      settingsRef.current.hitsoundEnabled ? settingsRef.current.hitsoundVolume : 0
    );

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.code === "Escape") {
        e.preventDefault();
        togglePause();
        return;
      }
      if (pausedRef.current) return;
      const lane = KEY_TO_LANE[e.code];
      if (lane === undefined || e.repeat || pressedKeysRef.current.has(e.code)) return;
      e.preventDefault();
      pressedKeysRef.current.add(e.code);
      const songMs = audio.getSongTimeMs() + settingsRef.current.audioOffsetMs;
      engine.pressLane(lane, songMs);
    };

    const onKeyUp = (e: KeyboardEvent) => {
      const lane = KEY_TO_LANE[e.code];
      if (lane === undefined) return;
      pressedKeysRef.current.delete(e.code);
      if (pausedRef.current) return;
      const songMs = audio.getSongTimeMs() + settingsRef.current.audioOffsetMs;
      engine.releaseLane(lane, songMs);
    };

    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("keyup", onKeyUp);

    let rafId = 0;
    let lastPerf = performance.now();
    let hudTimer = 0;

    const drawFrame = (now: number) => {
      const dtSec = Math.min(0.05, Math.max(0.001, (now - lastPerf) / 1000));
      lastPerf = now;

      const s = settingsRef.current;
      const songMs = audio.getSongTimeMs() + s.audioOffsetMs;

      if (!pausedRef.current) {
        engine.update(songMs, dtSec);
      }

      const snap = engine.getSnapshot();
      hudTimer += dtSec;
      if (hudTimer >= 0.05) {
        hudTimer = 0;
        setHud({
          score: snap.score,
          accuracy: snap.accuracy,
          combo: snap.combo,
          hp: snap.hp,
          progress: Math.max(0, Math.min(1, songMs / Math.max(1, chart.durationMs))),
        });
      }

      if ((snap.finished || snap.failed) && !finishedReportedRef.current) {
        finishedReportedRef.current = true;
        audio.stop();
        onFinish(engine.buildResult());
        return;
      }

      // Render high-DPI 4K vertical playfield
      const canvas = canvasRef.current;
      if (canvas) {
        const dpr = Math.min(window.devicePixelRatio || 1, 2);
        const w = canvas.clientWidth;
        const h = canvas.clientHeight;
        if (w > 0 && h > 0) {
          if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
            canvas.width = Math.round(w * dpr);
            canvas.height = Math.round(h * dpr);
          }
          const ctx = canvas.getContext("2d");
          if (ctx) {
            ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
            renderStage(ctx, w, h, engine, songMs, s);
          }
        }
      }

      rafId = requestAnimationFrame(drawFrame);
    };

    rafId = requestAnimationFrame(drawFrame);

    return () => {
      cancelAnimationFrame(rafId);
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("keyup", onKeyUp);
      audio.stop();
    };
  }, [chart, runKey, onFinish, togglePause]);

  // Multi-touch lane calculation across the entire playfield width
  const laneFromClientX = (clientX: number): 0 | 1 | 2 | 3 => {
    const el = canvasRef.current;
    if (!el) return 0;
    const rect = el.getBoundingClientRect();
    const rel = (clientX - rect.left) / Math.max(1, rect.width);
    return Math.max(0, Math.min(3, Math.floor(rel * 4))) as 0 | 1 | 2 | 3;
  };

  const handlePointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (pausedRef.current || !audioRef.current || !engineRef.current) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    const lane = laneFromClientX(e.clientX);
    activePointersRef.current.set(e.pointerId, lane);
    const songMs = audioRef.current.getSongTimeMs() + settingsRef.current.audioOffsetMs;
    engineRef.current.pressLane(lane, songMs);
  };

  const handlePointerUpOrCancel = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const lane = activePointersRef.current.get(e.pointerId);
    if (lane === undefined) return;
    activePointersRef.current.delete(e.pointerId);
    if (!audioRef.current || !engineRef.current) return;
    // Only release if no other finger is holding the same lane
    for (const otherLane of activePointersRef.current.values()) {
      if (otherLane === lane) return;
    }
    const songMs = audioRef.current.getSongTimeMs() + settingsRef.current.audioOffsetMs;
    engineRef.current.releaseLane(lane, songMs);
  };

  return (
    <div
      ref={containerRef}
      className="relative w-full h-full flex flex-col bg-[#060811] select-none overflow-hidden"
    >
      {/* Optional Background Image */}
      {chart.backgroundUrl && (
        <img
          src={chart.backgroundUrl}
          alt=""
          className="absolute inset-0 w-full h-full object-cover opacity-20 pointer-events-none"
        />
      )}

      {/* Top Compact HUD */}
      <div className="relative z-10 px-3 pt-2.5 pb-2 bg-gradient-to-b from-[#070912]/95 via-[#070912]/80 to-transparent">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 min-w-0">
            <button
              type="button"
              onClick={togglePause}
              aria-label="일시정지"
              className="w-8 h-8 rounded-lg bg-slate-900/90 border border-slate-700/80 flex items-center justify-center text-slate-200 hover:border-sky-400 transition shrink-0"
            >
              <Pause className="w-4 h-4" />
            </button>
            <div className="min-w-0">
              <div className="flex items-center gap-1.5">
                <p className="text-xs font-bold text-white truncate">{chart.title}</p>
                {settings.autoPlay && (
                  <span className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded bg-amber-400/20 text-amber-300 text-[10px] font-bold shrink-0">
                    <Bot className="w-2.5 h-2.5" /> AUTO
                  </span>
                )}
              </div>
              {/* HP Bar */}
              <div className="w-28 h-1.5 mt-1 rounded-full bg-slate-800 overflow-hidden">
                <div
                  className={`h-full transition-all duration-100 ${
                    hud.hp > 50 ? "bg-sky-400" : hud.hp > 25 ? "bg-amber-400" : "bg-rose-500"
                  }`}
                  style={{ width: `${hud.hp}%` }}
                />
              </div>
            </div>
          </div>

          <div className="text-right tabular-nums shrink-0">
            <p className="text-base font-extrabold tracking-tight text-white leading-none">
              {String(hud.score).padStart(7, "0")}
            </p>
            <p className="text-[11px] font-semibold text-sky-300 mt-0.5">
              {hud.accuracy.toFixed(2)}%
            </p>
          </div>
        </div>

        {/* Song Progress Hairline */}
        <div className="w-full h-0.5 bg-slate-800/80 rounded-full mt-2 overflow-hidden">
          <div
            className="h-full bg-gradient-to-r from-sky-400 to-rose-400"
            style={{ width: `${hud.progress * 100}%` }}
          />
        </div>
      </div>

      {/* Main 4K Playfield Canvas */}
      <canvas
        ref={canvasRef}
        onPointerDown={handlePointerDown}
        onPointerUp={handlePointerUpOrCancel}
        onPointerCancel={handlePointerUpOrCancel}
        className="relative z-10 flex-1 w-full touch-none cursor-pointer"
      />

      {/* Pause Overlay */}
      {paused && (
        <div className="absolute inset-0 z-30 bg-[#070912]/85 backdrop-blur-sm flex flex-col items-center justify-center p-6 text-center">
          <p className="text-xs font-semibold text-sky-400 mb-1">일시정지</p>
          <h3 className="text-xl font-extrabold text-white mb-1">{chart.title}</h3>
          <p className="text-xs text-slate-400 mb-6">{chart.version} · {chart.bpm} BPM</p>

          <div className="w-full max-w-[240px] space-y-2.5">
            <button
              type="button"
              onClick={togglePause}
              className="w-full py-3 rounded-xl bg-sky-400 text-slate-950 font-extrabold text-sm flex items-center justify-center gap-2 hover:bg-sky-300 transition"
            >
              <Play className="w-4 h-4 fill-current" /> 계속 플레이
            </button>
            <button
              type="button"
              onClick={handleRestart}
              className="w-full py-2.5 rounded-xl bg-slate-800 border border-slate-700 text-white font-semibold text-sm flex items-center justify-center gap-2 hover:bg-slate-700 transition"
            >
              <RotateCcw className="w-4 h-4" /> 처음부터 다시
            </button>
            <button
              type="button"
              onClick={onExit}
              className="w-full py-2.5 rounded-xl bg-slate-900 border border-slate-800 text-slate-300 font-semibold text-sm flex items-center justify-center gap-2 hover:text-white transition"
            >
              <ArrowLeft className="w-4 h-4" /> 곡 선택으로
            </button>
          </div>

          <p className="text-[11px] text-slate-500 mt-5 flex items-center gap-1">
            <Sparkles className="w-3 h-3 text-sky-400" /> 모바일은 4레인 멀티터치 · PC는 D F J K 키
          </p>
        </div>
      )}
    </div>
  );
}

function renderStage(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number,
  engine: ManiaEngine,
  songMs: number,
  settings: PlaySettings
): void {
  const theme = LANE_THEMES[settings.laneTheme];
  const laneW = w / 4;
  const hitRatio = settings.hitPositionPct / 100;
  const hitY = settings.upscroll ? h * (1 - hitRatio) : h * hitRatio;
  const dir = settings.upscroll ? -1 : 1; // +1 downscroll, -1 upscroll

  // Scroll velocity: scrollSpeed 22 ≈ 1.05 px/ms at 640px height
  const pxPerMs = (settings.scrollSpeed / 22) * (h / 580);
  const noteHeight = Math.max(15, Math.min(24, h * 0.032));

  // 1. Playfield background
  ctx.clearRect(0, 0, w, h);
  const bgGrad = ctx.createLinearGradient(0, 0, 0, h);
  bgGrad.addColorStop(0, "rgba(7, 10, 22, 0.94)");
  bgGrad.addColorStop(0.65, "rgba(11, 16, 34, 0.94)");
  bgGrad.addColorStop(1, "rgba(16, 22, 46, 0.98)");
  ctx.fillStyle = bgGrad;
  ctx.fillRect(0, 0, w, h);

  // 2. Lane columns, key beams & receptors
  for (let lane = 0; lane < 4; lane++) {
    const x = lane * laneW;
    const isInner = lane === 1 || lane === 2;
    const laneColor = isInner ? theme.inner : theme.outer;
    const laneState = engine.lanes[lane];

    // Subtle alternating lane tint
    ctx.fillStyle = isInner ? "rgba(255,255,255,0.018)" : "rgba(255,255,255,0.006)";
    ctx.fillRect(x, 0, laneW, h);

    // Key beam on press
    if (laneState.pressed || laneState.flashAlpha > 0.02) {
      const intensity = laneState.pressed ? Math.max(0.32, laneState.flashAlpha * 0.5) : laneState.flashAlpha * 0.4;
      const beamH = h * 0.42;
      const beamTop = settings.upscroll ? hitY : hitY - beamH;
      const grad = ctx.createLinearGradient(0, settings.upscroll ? hitY : hitY, 0, settings.upscroll ? hitY + beamH : hitY - beamH);
      grad.addColorStop(0, hexWithAlpha(laneColor, intensity));
      grad.addColorStop(1, "rgba(0,0,0,0)");
      ctx.fillStyle = grad;
      ctx.fillRect(x + 1, beamTop, laneW - 2, beamH);
    }

    // Lane divider
    if (lane > 0) {
      ctx.strokeStyle = "rgba(148, 163, 184, 0.14)";
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(x, 0);
      ctx.lineTo(x, h);
      ctx.stroke();
    }
  }

  // 3. Beat measure lines (subtle horizontal guide)
  const beatMs = 60000 / Math.max(40, engine.chart.bpm);
  const measureMs = beatMs * 4;
  const visibleMs = h / pxPerMs + 300;
  const firstMeasure = Math.max(0, Math.floor((songMs - 300) / measureMs)) * measureMs;
  ctx.strokeStyle = "rgba(148, 163, 184, 0.12)";
  ctx.lineWidth = 1;
  for (let t = firstMeasure; t < songMs + visibleMs; t += measureMs) {
    const y = hitY - dir * (t - songMs) * pxPerMs;
    if (y >= 0 && y <= h) {
      ctx.beginPath();
      ctx.moveTo(0, y);
      ctx.lineTo(w, y);
      ctx.stroke();
    }
  }

  // 4. Judgment line
  ctx.fillStyle = "rgba(252, 211, 77, 0.9)";
  ctx.fillRect(0, hitY - 2, w, 4);
  ctx.fillStyle = "rgba(252, 211, 77, 0.16)";
  ctx.fillRect(0, hitY - 7, w, 14);

  // 5. Render Notes (Hold bodies first, then note heads)
  const padX = Math.max(4, laneW * 0.08);
  const noteW = laneW - padX * 2;

  for (const note of engine.notes) {
    if (note.state === "completed") continue;
    if (note.state === "missed" && songMs - note.endTime > 260) continue;

    const headTime = note.state === "holding" ? Math.max(songMs, note.time) : note.time;
    const headY = hitY - dir * (headTime - songMs) * pxPerMs;
    const tailY = hitY - dir * (note.endTime - songMs) * pxPerMs;

    // Cull notes completely outside viewport
    const minY = Math.min(headY, tailY);
    const maxY = Math.max(headY, tailY);
    if (maxY < -40 || minY > h + 40) continue;

    const x = note.lane * laneW + padX;
    const isInner = note.lane === 1 || note.lane === 2;
    const fill = isInner ? theme.inner : theme.outer;
    const holdFill = isInner ? theme.holdInner : theme.holdOuter;
    const alpha = note.state === "missed" ? 0.3 : 1;

    ctx.save();
    ctx.globalAlpha = alpha;

    // Hold Body
    if (note.isHold) {
      const bodyTop = Math.min(headY, tailY);
      const bodyH = Math.abs(headY - tailY);
      const bodyInset = noteW * 0.14;
      ctx.fillStyle = holdFill;
      ctx.fillRect(x + bodyInset, bodyTop, noteW - bodyInset * 2, bodyH);

      // Center luminous spine inside LN
      ctx.fillStyle = hexWithAlpha(fill, 0.65);
      ctx.fillRect(x + noteW * 0.44, bodyTop, noteW * 0.12, bodyH);

      // Tail cap
      ctx.fillStyle = fill;
      roundRect(ctx, x + bodyInset * 0.5, tailY - 4, noteW - bodyInset, 8, 3);
      ctx.fill();
    }

    // Note Head
    ctx.fillStyle = fill;
    ctx.shadowColor = isInner ? theme.innerGlow : theme.outerGlow;
    ctx.shadowBlur = 10;
    roundRect(ctx, x, headY - noteHeight / 2, noteW, noteHeight, 5);
    ctx.fill();

    // Gloss highlight stripe
    ctx.shadowBlur = 0;
    ctx.fillStyle = "rgba(255, 255, 255, 0.55)";
    roundRect(ctx, x + 4, headY - noteHeight / 2 + 2.5, noteW - 8, 3.5, 2);
    ctx.fill();

    ctx.restore();
  }

  // 6. Bottom (or Top in upscroll) Touch Key Receptors
  const keyLabels = ["D", "F", "J", "K"];
  const padTop = settings.upscroll ? 0 : hitY + 6;
  const padHeight = settings.upscroll ? Math.max(44, hitY - 6) : Math.max(48, h - hitY - 6);

  for (let lane = 0; lane < 4; lane++) {
    const x = lane * laneW;
    const isInner = lane === 1 || lane === 2;
    const accent = isInner ? theme.inner : theme.outer;
    const st = engine.lanes[lane];

    ctx.fillStyle = st.pressed ? hexWithAlpha(accent, 0.34) : "rgba(15, 20, 38, 0.88)";
    ctx.fillRect(x + 2, padTop, laneW - 4, padHeight);

    ctx.strokeStyle = st.pressed ? accent : "rgba(148, 163, 184, 0.2)";
    ctx.lineWidth = st.pressed ? 2 : 1;
    ctx.strokeRect(x + 2.5, padTop + 0.5, laneW - 5, padHeight - 1);

    // Hit burst ring at receptor center
    if (st.flashAlpha > 0.05) {
      ctx.save();
      ctx.strokeStyle = hexWithAlpha(accent, st.flashAlpha * 0.9);
      ctx.lineWidth = 2.5;
      const r = (1 - st.flashAlpha) * 22 + 12;
      ctx.beginPath();
      ctx.ellipse(x + laneW / 2, hitY, r * 1.15, r * 0.45, 0, 0, Math.PI * 2);
      ctx.stroke();
      ctx.restore();
    }

    ctx.fillStyle = st.pressed ? "#FFFFFF" : "rgba(148, 163, 184, 0.65)";
    ctx.font = "700 13px Pretendard, system-ui, sans-serif";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(keyLabels[lane], x + laneW / 2, padTop + padHeight / 2);
  }

  // 7. Center Judgment & Combo Display
  const snap = engine.getSnapshot();
  const judgeAgeMs = songMs - snap.lastJudgmentTime;
  const centerY = settings.upscroll ? h * 0.56 : h * 0.42;

  if (snap.combo > 0) {
    const comboPop = judgeAgeMs >= 0 && judgeAgeMs < 110 ? 1 + (1 - judgeAgeMs / 110) * 0.16 : 1;
    ctx.save();
    ctx.translate(w / 2, centerY - 34);
    ctx.scale(comboPop, comboPop);
    ctx.font = "900 42px Pretendard, system-ui, sans-serif";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillStyle = "rgba(255, 255, 255, 0.95)";
    ctx.shadowColor = "rgba(56, 189, 248, 0.45)";
    ctx.shadowBlur = 14;
    ctx.fillText(String(snap.combo), 0, 0);
    ctx.restore();
  }

  if (snap.lastJudgment && judgeAgeMs >= 0 && judgeAgeMs < 460) {
    const alpha = Math.max(0, 1 - judgeAgeMs / 460);
    const scale = judgeAgeMs < 85 ? 0.85 + (judgeAgeMs / 85) * 0.25 : 1.05 - Math.min(0.05, (judgeAgeMs - 85) / 1000);
    const color = JUDGE_COLORS[snap.lastJudgment];

    ctx.save();
    ctx.globalAlpha = alpha;
    ctx.translate(w / 2, centerY + 12);
    ctx.scale(scale, scale);
    ctx.font = "900 26px Pretendard, system-ui, sans-serif";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillStyle = color;
    ctx.shadowColor = color;
    ctx.shadowBlur = 12;
    ctx.fillText(snap.lastJudgment === "MAX" ? "MAX" : snap.lastJudgment, 0, 0);

    // Early / Late hint
    if (snap.lastJudgment !== "MAX" && snap.lastJudgment !== "MISS") {
      ctx.shadowBlur = 0;
      ctx.font = "700 11px Pretendard, system-ui, sans-serif";
      const isEarly = snap.lastDeltaMs < 0;
      ctx.fillStyle = isEarly ? "#38BDF8" : "#FB7185";
      ctx.fillText(isEarly ? `EARLY ${Math.round(snap.lastDeltaMs)}ms` : `LATE +${Math.round(snap.lastDeltaMs)}ms`, 0, 22);
    }
    ctx.restore();
  }

  // 8. Hit Error Bar (Early <-> Late Timing Gauge)
  if (settings.showHitError) {
    const barW = Math.min(200, w * 0.56);
    const barX = (w - barW) / 2;
    const barY = settings.upscroll ? hitY + 26 : hitY - 26;
    const maxSpanMs = 150;

    ctx.fillStyle = "rgba(15, 23, 42, 0.72)";
    roundRect(ctx, barX, barY - 3, barW, 6, 3);
    ctx.fill();

    // Perfect 300 zone highlight
    const zone300W = (engine.windows.w300 / maxSpanMs) * (barW / 2);
    ctx.fillStyle = "rgba(56, 189, 248, 0.35)";
    ctx.fillRect(w / 2 - zone300W, barY - 2, zone300W * 2, 4);

    // Center tick
    ctx.fillStyle = "#FDE047";
    ctx.fillRect(w / 2 - 1, barY - 6, 2, 12);

    // Recent hit ticks
    for (const err of snap.hitErrors) {
      const clamped = Math.max(-maxSpanMs, Math.min(maxSpanMs, err.deltaMs));
      const tx = w / 2 + (clamped / maxSpanMs) * (barW / 2);
      ctx.fillStyle = JUDGE_COLORS[err.judgment];
      ctx.globalAlpha = 0.72;
      ctx.fillRect(tx - 1, barY - 5, 2, 10);
    }
    ctx.globalAlpha = 1;
  }
}

function roundRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number
): void {
  const radius = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.arcTo(x + w, y, x + w, y + h, radius);
  ctx.arcTo(x + w, y + h, x, y + h, radius);
  ctx.arcTo(x, y + h, x, y, radius);
  ctx.arcTo(x, y, x + w, y, radius);
  ctx.closePath();
}

function hexWithAlpha(hex: string, alpha: number): string {
  const clean = hex.replace("#", "");
  const r = Number.parseInt(clean.slice(0, 2), 16);
  const g = Number.parseInt(clean.slice(2, 4), 16);
  const b = Number.parseInt(clean.slice(4, 6), 16);
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}
