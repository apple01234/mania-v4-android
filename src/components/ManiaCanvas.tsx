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

interface HitParticle {
  active: boolean;
  x: number;
  y: number;
  vx: number;
  vy: number;
  life: number;
  maxLife: number;
  size: number;
  color: string;
}

const MAX_PARTICLES = 128;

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

const KEY_LABELS = ["D", "F", "J", "K"] as const;

export default function ManiaCanvas({ chart, settings, onFinish, onExit }: ManiaCanvasProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const audioRef = useRef<ManiaAudioEngine | null>(null);
  const engineRef = useRef<ManiaEngine | null>(null);
  const settingsRef = useRef(settings);
  const activePointersRef = useRef<Map<number, 0 | 1 | 2 | 3>>(new Map());
  const pressedKeysRef = useRef<Set<string>>(new Set());
  const finishedReportedRef = useRef(false);
  const sizeRef = useRef({ w: 0, h: 0, dpr: 1 });
  const reducedMotionRef = useRef(false);

  // Pre-allocated zero-GC hit-burst particle pool
  const particlesRef = useRef<HitParticle[]>(
    Array.from({ length: MAX_PARTICLES }, () => ({
      active: false,
      x: 0,
      y: 0,
      vx: 0,
      vy: 0,
      life: 0,
      maxLife: 0.35,
      size: 4,
      color: "#38BDF8",
    }))
  );
  const particleCursorRef = useRef(0);

  // Transient HUD DOM refs — zero React re-renders during 60-120fps gameplay
  const scoreElRef = useRef<HTMLParagraphElement | null>(null);
  const accElRef = useRef<HTMLParagraphElement | null>(null);
  const perfElRef = useRef<HTMLSpanElement | null>(null);
  const hpBarElRef = useRef<HTMLDivElement | null>(null);
  const progressBarElRef = useRef<HTMLDivElement | null>(null);

  const [paused, setPaused] = useState(false);
  const pausedRef = useRef(false);
  const [runKey, setRunKey] = useState(0);

  const spawnBurst = useCallback((lane: number, color: string) => {
    if (reducedMotionRef.current) return;
    const { w, h } = sizeRef.current;
    if (w <= 0 || h <= 0) return;
    const s = settingsRef.current;
    const laneW = w * 0.25;
    const cx = lane * laneW + laneW * 0.5;
    const hitRatio = s.hitPositionPct / 100;
    const cy = s.upscroll ? h * (1 - hitRatio) : h * hitRatio;
    const pool = particlesRef.current;

    for (let i = 0; i < 10; i++) {
      const p = pool[particleCursorRef.current];
      particleCursorRef.current = (particleCursorRef.current + 1) % MAX_PARTICLES;
      const angle = (Math.PI * 2 * i) / 10 + (Math.random() - 0.5) * 0.45;
      const speed = 110 + Math.random() * 190;
      p.active = true;
      p.x = cx + (Math.random() - 0.5) * laneW * 0.45;
      p.y = cy;
      p.vx = Math.cos(angle) * speed * 0.9;
      p.vy = Math.sin(angle) * speed - (s.upscroll ? -50 : 70);
      p.maxLife = 0.24 + Math.random() * 0.16;
      p.life = p.maxLife;
      p.size = 3 + Math.random() * 3.5;
      p.color = i % 3 === 0 ? "#FFFFFF" : color;
    }
  }, []);

  useEffect(() => {
    settingsRef.current = settings;
    audioRef.current?.setVolumes(
      settings.bgmVolume,
      settings.hitsoundEnabled ? settings.hitsoundVolume : 0
    );
  }, [settings]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const mq = window.matchMedia("(prefers-reduced-motion: reduce)");
    reducedMotionRef.current = mq.matches;
    const onMqChange = (e: MediaQueryListEvent) => {
      reducedMotionRef.current = e.matches;
    };
    mq.addEventListener("change", onMqChange);

    const syncSize = (width: number, height: number) => {
      const dpr = Math.min(window.devicePixelRatio || 1, 2.5);
      sizeRef.current = { w: width, h: height, dpr };
      const targetW = Math.round(width * dpr);
      const targetH = Math.round(height * dpr);
      if (targetW > 0 && targetH > 0 && (canvas.width !== targetW || canvas.height !== targetH)) {
        canvas.width = targetW;
        canvas.height = targetH;
      }
    };

    const rect = canvas.getBoundingClientRect();
    syncSize(rect.width, rect.height);

    const ro = new ResizeObserver((entries) => {
      for (const entry of entries) {
        syncSize(entry.contentRect.width, entry.contentRect.height);
      }
    });
    ro.observe(canvas);

    return () => {
      ro.disconnect();
      mq.removeEventListener("change", onMqChange);
    };
  }, []);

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
    for (const p of particlesRef.current) p.active = false;

    const audio = new ManiaAudioEngine();
    audioRef.current = audio;

    const engine = new ManiaEngine(chart, {
      autoPlay: settingsRef.current.autoPlay,
      noFail: settingsRef.current.noFail,
      onHitAudio: (lane, isRelease) => {
        if (settingsRef.current.hitsoundEnabled) {
          audio.playHitSound(lane, isRelease);
        }
        const t = LANE_THEMES[settingsRef.current.laneTheme];
        const col = lane === 1 || lane === 2 ? t.inner : t.outer;
        spawnBurst(lane, isRelease ? "#FDE047" : col);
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
      // Sub-ms hardware event timestamped judging
      const songMs = audio.getSongTimeAtEventMs(e.timeStamp) + settingsRef.current.audioOffsetMs;
      engine.pressLane(lane, songMs);
    };

    const onKeyUp = (e: KeyboardEvent) => {
      const lane = KEY_TO_LANE[e.code];
      if (lane === undefined) return;
      pressedKeysRef.current.delete(e.code);
      if (pausedRef.current) return;
      const songMs = audio.getSongTimeAtEventMs(e.timeStamp) + settingsRef.current.audioOffsetMs;
      engine.releaseLane(lane, songMs);
    };

    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("keyup", onKeyUp);

    let rafId = 0;
    let lastPerf = performance.now();
    let lastScore = -1;
    let lastAccStr = "";
    let firstVisibleIdx = 0;
    let fpsAccum = 0;
    let fpsFrames = 0;
    const invDuration = 1 / Math.max(1, chart.durationMs);

    const drawFrame = (now: number) => {
      const dtSec = Math.min(0.05, Math.max(0.001, (now - lastPerf) / 1000));
      lastPerf = now;

      fpsAccum += dtSec;
      fpsFrames++;
      if (fpsAccum >= 0.45 && perfElRef.current) {
        const fps = Math.round(fpsFrames / fpsAccum);
        const lat = audio.getOutputLatencyMs();
        perfElRef.current.textContent = lat > 0 ? `${fps} FPS · ${lat}ms` : `${fps} FPS`;
        fpsAccum = 0;
        fpsFrames = 0;
      }

      const s = settingsRef.current;
      const songMs = audio.getSongTimeMs() + s.audioOffsetMs;

      if (!pausedRef.current) {
        engine.update(songMs, dtSec);
        // Step hit-burst particles
        for (const p of particlesRef.current) {
          if (!p.active) continue;
          p.life -= dtSec;
          if (p.life <= 0) {
            p.active = false;
            continue;
          }
          p.x += p.vx * dtSec;
          p.y += p.vy * dtSec;
          p.vy += 380 * dtSec;
        }
      }

      const snap = engine.getSnapshot();

      if (scoreElRef.current && snap.score !== lastScore) {
        lastScore = snap.score;
        scoreElRef.current.textContent = String(snap.score).padStart(7, "0");
      }
      const accStr = `${snap.accuracy.toFixed(2)}%`;
      if (accElRef.current && accStr !== lastAccStr) {
        lastAccStr = accStr;
        accElRef.current.textContent = accStr;
      }
      if (hpBarElRef.current) {
        hpBarElRef.current.style.transform = `scaleX(${Math.max(0, Math.min(1, snap.hp / 100))})`;
        hpBarElRef.current.style.backgroundColor =
          snap.hp > 50 ? "#38BDF8" : snap.hp > 25 ? "#FBBF24" : "#F43F5E";
      }
      if (progressBarElRef.current) {
        const progress = Math.max(0, Math.min(1, songMs * invDuration));
        progressBarElRef.current.style.transform = `scaleX(${progress})`;
      }

      if ((snap.finished || snap.failed) && !finishedReportedRef.current) {
        finishedReportedRef.current = true;
        audio.stop();
        onFinish(engine.buildResult());
        return;
      }

      const notes = engine.notes;
      while (firstVisibleIdx < notes.length) {
        const n = notes[firstVisibleIdx];
        if (n.state === "completed" || (n.state === "missed" && songMs - n.endTime > 260)) {
          firstVisibleIdx++;
        } else {
          break;
        }
      }

      const canvas = canvasRef.current;
      const { w, h, dpr } = sizeRef.current;
      if (canvas && w > 0 && h > 0) {
        const ctx = canvas.getContext("2d", { alpha: false });
        if (ctx) {
          ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
          renderStage(
            ctx,
            w,
            h,
            engine,
            songMs,
            s,
            firstVisibleIdx,
            particlesRef.current,
            reducedMotionRef.current
          );
        }
      }

      rafId = requestAnimationFrame(drawFrame);
    };

    rafId = requestAnimationFrame(drawFrame);

    return () => {
      cancelAnimationFrame(rafId);
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("keyup", onKeyUp);
      audio.dispose();
    };
  }, [chart, runKey, onFinish, togglePause, spawnBurst]);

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
    const songMs =
      audioRef.current.getSongTimeAtEventMs(e.timeStamp) + settingsRef.current.audioOffsetMs;
    engineRef.current.pressLane(lane, songMs);
  };

  const handlePointerUpOrCancel = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const lane = activePointersRef.current.get(e.pointerId);
    if (lane === undefined) return;
    activePointersRef.current.delete(e.pointerId);
    if (!audioRef.current || !engineRef.current) return;
    for (const otherLane of activePointersRef.current.values()) {
      if (otherLane === lane) return;
    }
    const songMs =
      audioRef.current.getSongTimeAtEventMs(e.timeStamp) + settingsRef.current.audioOffsetMs;
    engineRef.current.releaseLane(lane, songMs);
  };

  return (
    <div className="relative w-full h-full flex flex-col bg-[#060811] select-none overflow-hidden">
      {chart.backgroundUrl ? (
        <img
          src={chart.backgroundUrl}
          alt=""
          aria-hidden="true"
          width={430}
          height={764}
          className="absolute inset-0 w-full h-full object-cover opacity-20 pointer-events-none"
        />
      ) : null}

      {/* Top Compact HUD */}
      <div className="relative z-10 px-3 pt-[max(0.625rem,env(safe-area-inset-top))] pb-2 bg-gradient-to-b from-[#070912]/95 via-[#070912]/80 to-transparent">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 min-w-0">
            <button
              type="button"
              onClick={togglePause}
              aria-label="일시정지"
              className="w-8 h-8 rounded-lg bg-slate-900/90 border border-slate-700/80 flex items-center justify-center text-slate-200 hover:border-sky-400 focus-visible:ring-2 focus-visible:ring-sky-400 transition-colors shrink-0"
            >
              <Pause className="w-4 h-4" aria-hidden="true" />
            </button>
            <div className="min-w-0">
              <div className="flex items-center gap-1.5">
                <p className="text-xs font-bold text-white truncate">{chart.title}</p>
                {settings.autoPlay ? (
                  <span
                    translate="no"
                    className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded bg-amber-400/20 text-amber-300 text-[10px] font-bold shrink-0"
                  >
                    <Bot className="w-2.5 h-2.5" aria-hidden="true" /> AUTO
                  </span>
                ) : null}
              </div>
              <div className="flex items-center gap-2 mt-1">
                <div className="w-24 h-1.5 rounded-full bg-slate-800 overflow-hidden" aria-label="체력 게이지">
                  <div
                    ref={hpBarElRef}
                    className="h-full w-full origin-left transition-transform duration-100"
                    style={{ transform: "scaleX(1)", backgroundColor: "#38BDF8" }}
                  />
                </div>
                <span
                  ref={perfElRef}
                  translate="no"
                  className="text-[10px] font-mono text-slate-400 tabular-nums"
                >
                  60 FPS
                </span>
              </div>
            </div>
          </div>

          <div className="text-right tabular-nums shrink-0" translate="no">
            <p
              ref={scoreElRef}
              className="font-display text-lg font-bold tracking-tight text-white leading-none"
            >
              0000000
            </p>
            <p ref={accElRef} className="text-[11px] font-semibold text-sky-300 mt-0.5">
              100.00%
            </p>
          </div>
        </div>

        {/* Song Progress Hairline */}
        <div className="w-full h-0.5 bg-slate-800/80 rounded-full mt-2 overflow-hidden">
          <div
            ref={progressBarElRef}
            className="h-full w-full origin-left bg-gradient-to-r from-sky-400 to-rose-400"
            style={{ transform: "scaleX(0)" }}
          />
        </div>
      </div>

      {/* Main 4K Playfield Canvas */}
      <canvas
        ref={canvasRef}
        aria-label="4키 리듬게임 플레이 화면"
        onPointerDown={handlePointerDown}
        onPointerUp={handlePointerUpOrCancel}
        onPointerCancel={handlePointerUpOrCancel}
        className="relative z-10 flex-1 w-full touch-none cursor-pointer pb-[env(safe-area-inset-bottom)]"
      />

      {/* Pause Overlay */}
      {paused ? (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="pause-title"
          className="absolute inset-0 z-30 bg-[#070912]/88 backdrop-blur-sm flex flex-col items-center justify-center p-6 text-center overscroll-contain"
        >
          <p className="text-xs font-semibold text-sky-400 mb-1">일시정지</p>
          <h3 id="pause-title" className="text-xl font-extrabold text-white mb-1 text-balance">
            {chart.title}
          </h3>
          <p className="text-xs text-slate-400 mb-6 tabular-nums">
            {chart.version} · {chart.bpm} BPM
          </p>

          <div className="w-full max-w-[240px] space-y-2.5">
            <button
              type="button"
              onClick={togglePause}
              className="mania-chamfer w-full py-3 bg-sky-400 text-slate-950 font-extrabold text-sm flex items-center justify-center gap-2 hover:bg-sky-300 transition-colors"
            >
              <Play className="w-4 h-4 fill-current" aria-hidden="true" /> 계속 플레이
            </button>
            <button
              type="button"
              onClick={handleRestart}
              className="w-full py-2.5 rounded-lg bg-slate-800 border border-slate-700 text-white font-semibold text-sm flex items-center justify-center gap-2 hover:bg-slate-700 transition-colors"
            >
              <RotateCcw className="w-4 h-4" aria-hidden="true" /> 처음부터 다시
            </button>
            <button
              type="button"
              onClick={onExit}
              className="w-full py-2.5 rounded-lg bg-slate-900 border border-slate-800 text-slate-300 font-semibold text-sm flex items-center justify-center gap-2 hover:text-white transition-colors"
            >
              <ArrowLeft className="w-4 h-4" aria-hidden="true" /> 곡 선택으로
            </button>
          </div>

          <p className="text-[11px] text-slate-500 mt-5 flex items-center gap-1">
            <Sparkles className="w-3 h-3 text-sky-400" aria-hidden="true" /> 모바일 4레인 멀티터치 · PC{" "}
            <span translate="no">D F J K</span>
          </p>
        </div>
      ) : null}
    </div>
  );
}

function renderStage(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number,
  engine: ManiaEngine,
  songMs: number,
  settings: PlaySettings,
  startIdx: number,
  particles: HitParticle[],
  reducedMotion: boolean
): void {
  const theme = LANE_THEMES[settings.laneTheme];
  const laneW = w * 0.25;
  const hitRatio = settings.hitPositionPct / 100;
  const hitY = settings.upscroll ? h * (1 - hitRatio) : h * hitRatio;
  const dir = settings.upscroll ? -1 : 1;

  const pxPerMs = (settings.scrollSpeed / 22) * (h / 580);
  const noteHeight = Math.max(16, Math.min(24, h * 0.032));

  // BPM-synced ambient stage pulse
  const beatMs = 60000 / Math.max(40, engine.chart.bpm);
  const beatPhase = songMs > 0 ? ((songMs % beatMs) / beatMs) : 0;
  const beatPulse = reducedMotion ? 0 : Math.pow(1 - beatPhase, 3);

  // 1. Deep Subculture Playfield Background
  const bgGrad = ctx.createLinearGradient(0, 0, 0, h);
  bgGrad.addColorStop(0, "#060914");
  bgGrad.addColorStop(0.65, "#0A1023");
  bgGrad.addColorStop(1, "#111A38");
  ctx.fillStyle = bgGrad;
  ctx.fillRect(0, 0, w, h);

  // Subtle BPM-reactive radial aura near judgment line
  if (beatPulse > 0.02) {
    const aura = ctx.createRadialGradient(w * 0.5, hitY, 10, w * 0.5, hitY, w * 0.72);
    aura.addColorStop(0, `rgba(56, 189, 248, ${0.1 * beatPulse})`);
    aura.addColorStop(1, "rgba(0,0,0,0)");
    ctx.fillStyle = aura;
    ctx.fillRect(0, 0, w, h);
  }

  // 2. Lane Columns, Key Beams & Dividers
  for (let lane = 0; lane < 4; lane++) {
    const x = lane * laneW;
    const isInner = lane === 1 || lane === 2;
    const laneColor = isInner ? theme.inner : theme.outer;
    const laneState = engine.lanes[lane];

    ctx.fillStyle = isInner ? "rgba(255,255,255,0.022)" : "rgba(255,255,255,0.008)";
    ctx.fillRect(x, 0, laneW, h);

    if (laneState.pressed || laneState.flashAlpha > 0.02) {
      const intensity = laneState.pressed
        ? Math.max(0.36, laneState.flashAlpha * 0.55)
        : laneState.flashAlpha * 0.44;
      const beamH = h * 0.48;
      const beamTop = settings.upscroll ? hitY : hitY - beamH;
      const grad = ctx.createLinearGradient(
        0,
        hitY,
        0,
        settings.upscroll ? hitY + beamH : hitY - beamH
      );
      grad.addColorStop(0, hexWithAlpha(laneColor, intensity));
      grad.addColorStop(0.45, hexWithAlpha(laneColor, intensity * 0.3));
      grad.addColorStop(1, "rgba(0,0,0,0)");
      ctx.fillStyle = grad;
      ctx.fillRect(x + 1, beamTop, laneW - 2, beamH);
    }

    if (lane > 0) {
      ctx.strokeStyle = "rgba(148, 163, 184, 0.16)";
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(x, 0);
      ctx.lineTo(x, h);
      ctx.stroke();
    }
  }

  // 3. Beat Measure Lines
  const measureMs = beatMs * 4;
  const visibleMs = h / pxPerMs + 300;
  const firstMeasure = Math.max(0, Math.floor((songMs - 300) / measureMs)) * measureMs;
  ctx.strokeStyle = "rgba(148, 163, 184, 0.14)";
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

  // 4. Luminous Judgment Line (BPM-reactive glow)
  ctx.fillStyle = `rgba(252, 211, 77, ${0.15 + 0.12 * beatPulse})`;
  ctx.fillRect(0, hitY - 8, w, 16);
  ctx.fillStyle = "rgba(253, 224, 71, 0.96)";
  ctx.fillRect(0, hitY - 2, w, 4);

  // 5. Render 3-Layer Glossy Notes (Bar or Circle skin) & Hold Bodies
  const padX = Math.max(4, laneW * 0.075);
  const noteW = laneW - padX * 2;
  const circleR = Math.min(noteW * 0.44, Math.max(15, h * 0.031));
  const isCircle = settings.noteShape === "circle";
  const notes = engine.notes;
  const futureCutoff = songMs + visibleMs + 200;

  for (let i = startIdx; i < notes.length; i++) {
    const note = notes[i];
    if (note.time > futureCutoff) break;
    if (note.state === "completed") continue;
    if (note.state === "missed" && songMs - note.endTime > 260) continue;

    const headTime = note.state === "holding" ? Math.max(songMs, note.time) : note.time;
    const headY = hitY - dir * (headTime - songMs) * pxPerMs;
    const tailY = hitY - dir * (note.endTime - songMs) * pxPerMs;

    const minY = Math.min(headY, tailY);
    const maxY = Math.max(headY, tailY);
    if (maxY < -44 || minY > h + 44) continue;

    const x = note.lane * laneW + padX;
    const cx = note.lane * laneW + laneW * 0.5;
    const isInner = note.lane === 1 || note.lane === 2;
    const fill = isInner ? theme.inner : theme.outer;
    const holdFill = isInner ? theme.holdInner : theme.holdOuter;
    const alpha = note.state === "missed" ? 0.28 : 1;

    ctx.save();
    ctx.globalAlpha = alpha;

    if (note.isHold) {
      const bodyTop = Math.min(headY, tailY);
      const bodyH = Math.abs(headY - tailY);
      if (isCircle) {
        const bodyW = circleR * 1.18;
        ctx.fillStyle = holdFill;
        ctx.fillRect(cx - bodyW * 0.5, bodyTop, bodyW, bodyH);

        // Luminous animated energy spine inside circle LN
        ctx.fillStyle = hexWithAlpha(fill, 0.72 + 0.2 * beatPulse);
        ctx.fillRect(cx - bodyW * 0.16, bodyTop, bodyW * 0.32, bodyH);

        // Circular tail cap
        ctx.fillStyle = fill;
        ctx.beginPath();
        ctx.arc(cx, tailY, circleR * 0.62, 0, Math.PI * 2);
        ctx.fill();
        ctx.strokeStyle = "rgba(255, 255, 255, 0.75)";
        ctx.lineWidth = 1.8;
        ctx.stroke();
      } else {
        const bodyInset = noteW * 0.13;
        ctx.fillStyle = holdFill;
        ctx.fillRect(x + bodyInset, bodyTop, noteW - bodyInset * 2, bodyH);

        // Luminous animated energy core inside LN
        ctx.fillStyle = hexWithAlpha(fill, 0.72 + 0.2 * beatPulse);
        ctx.fillRect(x + noteW * 0.43, bodyTop, noteW * 0.14, bodyH);

        // Tail cap
        ctx.fillStyle = fill;
        roundRect(ctx, x + bodyInset * 0.45, tailY - 4.5, noteW - bodyInset * 0.9, 9, 3);
        ctx.fill();
      }
    }

    if (isCircle) {
      // Outer neon bloom aura
      ctx.fillStyle = hexWithAlpha(fill, 0.28);
      ctx.beginPath();
      ctx.arc(cx, headY, circleR + 4, 0, Math.PI * 2);
      ctx.fill();

      // Main vivid circle body
      ctx.fillStyle = fill;
      ctx.beginPath();
      ctx.arc(cx, headY, circleR, 0, Math.PI * 2);
      ctx.fill();

      // Inner subculture dark core ring for crisp rhythm readability
      ctx.fillStyle = "rgba(7, 10, 22, 0.48)";
      ctx.beginPath();
      ctx.arc(cx, headY, circleR * 0.56, 0, Math.PI * 2);
      ctx.fill();

      // Bright inner diamond/dot core
      ctx.fillStyle = "rgba(255, 255, 255, 0.92)";
      ctx.beginPath();
      ctx.arc(cx, headY, circleR * 0.22, 0, Math.PI * 2);
      ctx.fill();

      // Crisp white rim + glossy top arc highlight
      ctx.strokeStyle = "rgba(255, 255, 255, 0.88)";
      ctx.lineWidth = 2.2;
      ctx.beginPath();
      ctx.arc(cx, headY, circleR - 1, 0, Math.PI * 2);
      ctx.stroke();

      ctx.strokeStyle = "rgba(255, 255, 255, 0.65)";
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.arc(cx, headY, circleR * 0.76, -Math.PI * 0.82, -Math.PI * 0.18);
      ctx.stroke();
    } else {
      // Outer bloom halo
      ctx.fillStyle = hexWithAlpha(fill, 0.28);
      roundRect(ctx, x - 2, headY - noteHeight / 2 - 2, noteW + 4, noteHeight + 4, 6);
      ctx.fill();

      // Main note body
      ctx.fillStyle = fill;
      roundRect(ctx, x, headY - noteHeight / 2, noteW, noteHeight, 4);
      ctx.fill();

      // Crisp specular highlight bar
      ctx.fillStyle = "rgba(255, 255, 255, 0.65)";
      roundRect(ctx, x + 4, headY - noteHeight / 2 + 2.5, noteW - 8, 3.5, 2);
      ctx.fill();
    }

    ctx.restore();
  }

  // 6. Touch Key Receptors
  const padTop = settings.upscroll ? 0 : hitY + 6;
  const padHeight = settings.upscroll ? Math.max(44, hitY - 6) : Math.max(48, h - hitY - 6);

  for (let lane = 0; lane < 4; lane++) {
    const x = lane * laneW;
    const cx = x + laneW * 0.5;
    const isInner = lane === 1 || lane === 2;
    const accent = isInner ? theme.inner : theme.outer;
    const st = engine.lanes[lane];

    ctx.fillStyle = st.pressed ? hexWithAlpha(accent, 0.38) : "rgba(13, 18, 36, 0.9)";
    ctx.fillRect(x + 2, padTop, laneW - 4, padHeight);

    // Top lit receptor accent bar
    ctx.fillStyle = st.pressed ? "#FFFFFF" : hexWithAlpha(accent, 0.55);
    ctx.fillRect(x + 4, settings.upscroll ? padTop + padHeight - 4 : padTop + 1, laneW - 8, 3);

    ctx.strokeStyle = st.pressed ? accent : "rgba(148, 163, 184, 0.22)";
    ctx.lineWidth = st.pressed ? 2 : 1;
    ctx.strokeRect(x + 2.5, padTop + 0.5, laneW - 5, padHeight - 1);

    // Circle-skin target ring right on the judgment line
    if (isCircle) {
      ctx.save();
      ctx.fillStyle = st.pressed ? hexWithAlpha(accent, 0.35) : "rgba(7, 10, 22, 0.58)";
      ctx.beginPath();
      ctx.arc(cx, hitY, circleR, 0, Math.PI * 2);
      ctx.fill();

      ctx.strokeStyle = st.pressed ? "#FFFFFF" : hexWithAlpha(accent, 0.85);
      ctx.lineWidth = st.pressed ? 3 : 2.2;
      ctx.beginPath();
      ctx.arc(cx, hitY, circleR, 0, Math.PI * 2);
      ctx.stroke();
      ctx.restore();
    }

    if (!reducedMotion && st.flashAlpha > 0.04) {
      ctx.save();
      ctx.strokeStyle = hexWithAlpha(accent, st.flashAlpha * 0.95);
      ctx.lineWidth = 2.5;
      const r = (1 - st.flashAlpha) * 26 + 12;
      ctx.beginPath();
      if (isCircle) {
        ctx.arc(cx, hitY, circleR + (1 - st.flashAlpha) * 18, 0, Math.PI * 2);
      } else {
        ctx.ellipse(cx, hitY, r * 1.25, r * 0.48, 0, 0, Math.PI * 2);
      }
      ctx.stroke();
      ctx.restore();
    }

    ctx.fillStyle = st.pressed ? "#FFFFFF" : "rgba(148, 163, 184, 0.7)";
    ctx.font = '700 13px "Chakra Petch", Pretendard, system-ui, sans-serif';
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(KEY_LABELS[lane], cx, padTop + padHeight / 2);
  }

  // 7. Diamond Hit-Burst Particles
  if (!reducedMotion) {
    for (const p of particles) {
      if (!p.active) continue;
      const ratio = p.life / p.maxLife;
      ctx.save();
      ctx.globalAlpha = ratio;
      ctx.translate(p.x, p.y);
      ctx.rotate(Math.PI * 0.25);
      ctx.fillStyle = p.color;
      const sz = p.size * (0.5 + ratio * 0.6);
      ctx.fillRect(-sz * 0.5, -sz * 0.5, sz, sz);
      ctx.restore();
    }
  }

  // 8. Center Judgment & Combo Display
  const snap = engine.getSnapshot();
  const judgeAgeMs = songMs - snap.lastJudgmentTime;
  const centerY = settings.upscroll ? h * 0.56 : h * 0.42;

  if (snap.combo > 0) {
    const comboPop =
      !reducedMotion && judgeAgeMs >= 0 && judgeAgeMs < 110
        ? 1 + (1 - judgeAgeMs / 110) * 0.16
        : 1;
    ctx.save();
    ctx.translate(w / 2, centerY - 34);
    ctx.scale(comboPop, comboPop);
    ctx.font = '700 46px "Chakra Petch", Pretendard, system-ui, sans-serif';
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillStyle = "rgba(255, 255, 255, 0.96)";
    ctx.shadowColor = "rgba(56, 189, 248, 0.52)";
    ctx.shadowBlur = 16;
    ctx.fillText(String(snap.combo), 0, 0);
    ctx.restore();
  }

  if (snap.lastJudgment && judgeAgeMs >= 0 && judgeAgeMs < 460) {
    const alpha = Math.max(0, 1 - judgeAgeMs / 460);
    const scale = reducedMotion
      ? 1
      : judgeAgeMs < 85
        ? 0.85 + (judgeAgeMs / 85) * 0.24
        : 1.05 - Math.min(0.05, (judgeAgeMs - 85) / 1000);
    const color = JUDGE_COLORS[snap.lastJudgment];

    ctx.save();
    ctx.globalAlpha = alpha;
    ctx.translate(w / 2, centerY + 12);
    ctx.scale(scale, scale);
    ctx.font = '700 28px "Chakra Petch", Pretendard, system-ui, sans-serif';
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillStyle = color;
    ctx.shadowColor = color;
    ctx.shadowBlur = 14;
    ctx.fillText(snap.lastJudgment, 0, 0);

    if (snap.lastJudgment !== "MAX" && snap.lastJudgment !== "MISS") {
      ctx.shadowBlur = 0;
      ctx.font = '700 11px "Chakra Petch", Pretendard, system-ui, sans-serif';
      const isEarly = snap.lastDeltaMs < 0;
      ctx.fillStyle = isEarly ? "#38BDF8" : "#FB7185";
      ctx.fillText(
        isEarly ? `EARLY ${Math.round(snap.lastDeltaMs)}ms` : `LATE +${Math.round(snap.lastDeltaMs)}ms`,
        0,
        23
      );
    }
    ctx.restore();
  }

  // 9. Hit Error Bar
  if (settings.showHitError) {
    const barW = Math.min(206, w * 0.58);
    const barX = (w - barW) / 2;
    const barY = settings.upscroll ? hitY + 26 : hitY - 26;
    const maxSpanMs = 150;

    ctx.fillStyle = "rgba(15, 23, 42, 0.76)";
    roundRect(ctx, barX, barY - 3, barW, 6, 3);
    ctx.fill();

    const zone300W = (engine.windows.w300 / maxSpanMs) * (barW / 2);
    ctx.fillStyle = "rgba(56, 189, 248, 0.38)";
    ctx.fillRect(w / 2 - zone300W, barY - 2, zone300W * 2, 4);

    ctx.fillStyle = "#FDE047";
    ctx.fillRect(w / 2 - 1, barY - 6, 2, 12);

    for (const err of snap.hitErrors) {
      const clamped = Math.max(-maxSpanMs, Math.min(maxSpanMs, err.deltaMs));
      const tx = w / 2 + (clamped / maxSpanMs) * (barW / 2);
      ctx.fillStyle = JUDGE_COLORS[err.judgment];
      ctx.globalAlpha = 0.76;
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
