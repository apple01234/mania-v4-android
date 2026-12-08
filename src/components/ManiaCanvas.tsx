import { useEffect, useRef, useState, useCallback } from "react";
import { Pause, Play, RotateCcw, ArrowLeft } from "lucide-react";
import { ManiaAudioEngine } from "../mania/audioEngine";
import { ManiaEngine } from "../mania/engine";
import {
  LANE_THEMES,
  type JudgmentKind,
  type ManiaChart,
  type PlayResult,
  type PlaySettings,
} from "../mania/types";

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

const MAX_PARTICLES = 72;

const KEY_TO_LANE: Record<string, 0 | 1 | 2 | 3> = {
  KeyD: 0,
  KeyF: 1,
  KeyJ: 2,
  KeyK: 3,
  KeyS: 0,
  KeyL: 3,
  KeyZ: 0,
  KeyX: 1,
  Period: 2,
  Slash: 3,
  ArrowLeft: 0,
  ArrowDown: 1,
  ArrowUp: 2,
  ArrowRight: 3,
};

const JUDGE_COLORS: Record<JudgmentKind, string> = {
  MAX: "#F8FAFC",
  "300": "#FACC15",
  "200": "#34D399",
  "100": "#60A5FA",
  "50": "#A78BFA",
  MISS: "#F43F5E",
};

const KEY_LABELS = ["D", "F", "J", "K"] as const;

function rgbaStr(rgb: readonly [number, number, number], alpha: number): string {
  return `rgba(${rgb[0]},${rgb[1]},${rgb[2]},${alpha})`;
}

export default function ManiaCanvas({ chart, settings, onFinish, onExit }: ManiaCanvasProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const audioRef = useRef<ManiaAudioEngine | null>(null);
  const engineRef = useRef<ManiaEngine | null>(null);
  const settingsRef = useRef(settings);
  const activePointersRef = useRef<Map<number, 0 | 1 | 2 | 3>>(new Map());
  const pressedKeysRef = useRef<Set<string>>(new Set());
  const laneKeyCountsRef = useRef<[number, number, number, number]>([0, 0, 0, 0]);
  const finishedReportedRef = useRef(false);
  const sizeRef = useRef({ w: 0, h: 0, dpr: 1 });
  const reducedMotionRef = useRef(false);
  const resumeTimerRef = useRef<number | null>(null);

  const particlesRef = useRef<HitParticle[]>(
    Array.from({ length: MAX_PARTICLES }, () => ({
      active: false,
      x: 0,
      y: 0,
      vx: 0,
      vy: 0,
      life: 0,
      maxLife: 0.22,
      size: 3,
      color: "#FFFFFF",
    }))
  );
  const particleCursorRef = useRef(0);

  const scoreElRef = useRef<HTMLParagraphElement | null>(null);
  const accElRef = useRef<HTMLParagraphElement | null>(null);
  const perfElRef = useRef<HTMLSpanElement | null>(null);
  const hpBarElRef = useRef<HTMLDivElement | null>(null);
  const progressBarElRef = useRef<HTMLDivElement | null>(null);

  const [paused, setPaused] = useState(false);
  const [countdown, setCountdown] = useState<number>(0);
  const pausedRef = useRef(false);
  const [runKey, setRunKey] = useState(0);

  const isLaneStillHeld = useCallback((lane: 0 | 1 | 2 | 3): boolean => {
    if (laneKeyCountsRef.current[lane] > 0) return true;
    for (const l of activePointersRef.current.values()) {
      if (l === lane) return true;
    }
    return false;
  }, []);

  const getEffectiveOffsetMs = useCallback((audio: ManiaAudioEngine, s: PlaySettings): number => {
    const latComp = s.autoLatencyComp ? -audio.getOutputLatencyMs() : 0;
    return s.audioOffsetMs + latComp;
  }, []);

  const spawnBurst = useCallback((lane: number, color: string) => {
    const s = settingsRef.current;
    if (reducedMotionRef.current || !s.effectsEnabled) return;
    const { w, h } = sizeRef.current;
    if (w <= 0 || h <= 0) return;
    const laneW = w * 0.25;
    const cx = lane * laneW + laneW * 0.5;
    const hitRatio = s.hitPositionPct / 100;
    const cy = s.upscroll ? h * (1 - hitRatio) : h * hitRatio;
    const pool = particlesRef.current;

    for (let i = 0; i < 6; i++) {
      const p = pool[particleCursorRef.current];
      particleCursorRef.current = (particleCursorRef.current + 1) % MAX_PARTICLES;
      const angle = (Math.PI * 2 * i) / 6 + (Math.random() - 0.5) * 0.4;
      const speed = 75 + Math.random() * 110;
      p.active = true;
      p.x = cx + (Math.random() - 0.5) * laneW * 0.24;
      p.y = cy;
      p.vx = Math.cos(angle) * speed * 0.85;
      p.vy = Math.sin(angle) * speed - (s.upscroll ? -32 : 38);
      p.maxLife = 0.16 + Math.random() * 0.1;
      p.life = p.maxLife;
      p.size = 2.2 + Math.random() * 1.8;
      p.color = i % 2 === 0 ? "#FFFFFF" : color;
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
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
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

  const clearResumeTimer = useCallback(() => {
    if (resumeTimerRef.current !== null) {
      window.clearInterval(resumeTimerRef.current);
      resumeTimerRef.current = null;
    }
  }, []);

  const pauseNow = useCallback(() => {
    clearResumeTimer();
    setCountdown(0);
    if (pausedRef.current) return;
    pausedRef.current = true;
    setPaused(true);
    activePointersRef.current.clear();
    pressedKeysRef.current.clear();
    laneKeyCountsRef.current = [0, 0, 0, 0];
    audioRef.current?.pause();
  }, [clearResumeTimer]);

  const resumeWithCountdown = useCallback(() => {
    if (!pausedRef.current) return;
    clearResumeTimer();
    setPaused(false);
    let step = 3;
    setCountdown(step);
    resumeTimerRef.current = window.setInterval(() => {
      step -= 1;
      if (step <= 0) {
        clearResumeTimer();
        setCountdown(0);
        pausedRef.current = false;
        audioRef.current?.resume();
      } else {
        setCountdown(step);
      }
    }, 450);
  }, [clearResumeTimer]);

  const togglePause = useCallback(() => {
    if (pausedRef.current) {
      resumeWithCountdown();
    } else {
      pauseNow();
    }
  }, [pauseNow, resumeWithCountdown]);

  const handleRestart = useCallback(() => {
    clearResumeTimer();
    setCountdown(0);
    pausedRef.current = false;
    setPaused(false);
    setRunKey((k) => k + 1);
  }, [clearResumeTimer]);

  useEffect(() => {
    finishedReportedRef.current = false;
    pausedRef.current = false;
    setPaused(false);
    setCountdown(0);
    activePointersRef.current.clear();
    pressedKeysRef.current.clear();
    laneKeyCountsRef.current = [0, 0, 0, 0];
    for (const p of particlesRef.current) p.active = false;

    const audio = new ManiaAudioEngine();
    audioRef.current = audio;

    const engine = new ManiaEngine(chart, {
      autoPlay: settingsRef.current.autoPlay,
      noFail: settingsRef.current.noFail,
      mirrorMode: settingsRef.current.mirrorMode,
      onHitAudio: (lane, isRelease) => {
        if (settingsRef.current.hitsoundEnabled && settingsRef.current.hitsoundVolume > 0) {
          audio.playHitSound(lane, isRelease);
        }
        const t = LANE_THEMES[settingsRef.current.laneTheme];
        const col = lane === 1 || lane === 2 ? t.inner : t.outer;
        spawnBurst(lane, isRelease ? "#FFFFFF" : col);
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
      if (e.code === "KeyR" && !e.ctrlKey && !e.metaKey && !e.altKey) {
        e.preventDefault();
        handleRestart();
        return;
      }
      if (pausedRef.current) return;
      const lane = KEY_TO_LANE[e.code];
      if (lane === undefined || e.repeat || pressedKeysRef.current.has(e.code)) return;
      e.preventDefault();
      pressedKeysRef.current.add(e.code);
      laneKeyCountsRef.current[lane]++;
      if (laneKeyCountsRef.current[lane] === 1) {
        const songMs =
          audio.getSongTimeAtEventMs(e.timeStamp) + getEffectiveOffsetMs(audio, settingsRef.current);
        engine.pressLane(lane, songMs);
      }
    };

    const onKeyUp = (e: KeyboardEvent) => {
      const lane = KEY_TO_LANE[e.code];
      if (lane === undefined) return;
      if (!pressedKeysRef.current.delete(e.code)) return;
      laneKeyCountsRef.current[lane] = Math.max(0, laneKeyCountsRef.current[lane] - 1);
      if (pausedRef.current) return;
      if (!isLaneStillHeld(lane)) {
        const songMs =
          audio.getSongTimeAtEventMs(e.timeStamp) + getEffectiveOffsetMs(audio, settingsRef.current);
        engine.releaseLane(lane, songMs);
      }
    };

    const onVisibilityChange = () => {
      if (document.hidden && !pausedRef.current) {
        pauseNow();
      }
    };

    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("keyup", onKeyUp);
    document.addEventListener("visibilitychange", onVisibilityChange);

    let rafId = 0;
    let lastPerf = performance.now();
    let lastScore = -1;
    let lastAccStr = "";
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
      const songMs = audio.getSongTimeMs() + getEffectiveOffsetMs(audio, s);

      if (!pausedRef.current) {
        engine.update(songMs, dtSec);
        if (s.effectsEnabled) {
          for (const p of particlesRef.current) {
            if (!p.active) continue;
            p.life -= dtSec;
            if (p.life <= 0) {
              p.active = false;
              continue;
            }
            p.x += p.vx * dtSec;
            p.y += p.vy * dtSec;
            p.vy += 260 * dtSec;
          }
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
          snap.hp > 50 ? "#D4D8E0" : snap.hp > 25 ? "#F59E0B" : "#F43F5E";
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
            engine.getFirstActiveIndex(),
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
      clearResumeTimer();
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("keyup", onKeyUp);
      document.removeEventListener("visibilitychange", onVisibilityChange);
      audio.dispose();
    };
  }, [chart, runKey, onFinish, togglePause, handleRestart, pauseNow, clearResumeTimer, spawnBurst, isLaneStillHeld, getEffectiveOffsetMs]);

  const laneFromClientX = (clientX: number): 0 | 1 | 2 | 3 => {
    const el = canvasRef.current;
    if (!el) return 0;
    const rect = el.getBoundingClientRect();
    const rel = (clientX - rect.left) / Math.max(1, rect.width);
    return Math.max(0, Math.min(3, Math.floor(rel * 4))) as 0 | 1 | 2 | 3;
  };

  const handlePointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (pausedRef.current || !audioRef.current || !engineRef.current) return;
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // ignore on synthetic events
    }
    const lane = laneFromClientX(e.clientX);
    activePointersRef.current.set(e.pointerId, lane);
    const songMs =
      audioRef.current.getSongTimeAtEventMs(e.timeStamp) +
      getEffectiveOffsetMs(audioRef.current, settingsRef.current);
    engineRef.current.pressLane(lane, songMs);
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (!settingsRef.current.slideInput || pausedRef.current || !audioRef.current || !engineRef.current) {
      return;
    }
    const prevLane = activePointersRef.current.get(e.pointerId);
    if (prevLane === undefined) return;
    const nextLane = laneFromClientX(e.clientX);
    if (nextLane === prevLane) return;

    activePointersRef.current.set(e.pointerId, nextLane);
    const songMs =
      audioRef.current.getSongTimeAtEventMs(e.timeStamp) +
      getEffectiveOffsetMs(audioRef.current, settingsRef.current);
    if (!isLaneStillHeld(prevLane)) {
      engineRef.current.releaseLane(prevLane, songMs);
    }
    engineRef.current.pressLane(nextLane, songMs);
  };

  const handlePointerUpOrCancel = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const lane = activePointersRef.current.get(e.pointerId);
    if (lane === undefined) return;
    activePointersRef.current.delete(e.pointerId);
    if (!audioRef.current || !engineRef.current) return;
    if (isLaneStillHeld(lane)) return;
    const songMs =
      audioRef.current.getSongTimeAtEventMs(e.timeStamp) +
      getEffectiveOffsetMs(audioRef.current, settingsRef.current);
    engineRef.current.releaseLane(lane, songMs);
  };

  return (
    <div className="relative w-full h-full flex flex-col bg-[#06070A] select-none overflow-hidden">
      {chart.backgroundUrl ? (
        <img
          src={chart.backgroundUrl}
          alt=""
          aria-hidden="true"
          width={430}
          height={764}
          className="absolute inset-0 w-full h-full object-cover opacity-15 pointer-events-none"
        />
      ) : null}

      {/* Top Matte HUD */}
      <div className="relative z-10 px-3 pt-[max(0.625rem,env(safe-area-inset-top))] pb-2 bg-[#090B0F]/95 border-b border-zinc-800/80">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 min-w-0">
            <button
              type="button"
              onClick={togglePause}
              aria-label="일시정지"
              className="w-8 h-8 rounded-md bg-zinc-900 border border-zinc-700/80 flex items-center justify-center text-zinc-200 hover:border-zinc-500 transition-colors shrink-0"
            >
              <Pause className="w-4 h-4" aria-hidden="true" />
            </button>
            <div className="min-w-0">
              <div className="flex items-center gap-1.5">
                <p className="text-xs font-semibold text-zinc-100 truncate">{chart.title}</p>
                {settings.autoPlay ? (
                  <span
                    translate="no"
                    className="px-1.5 py-0.5 rounded bg-zinc-800 border border-zinc-700 text-zinc-300 text-[10px] font-semibold shrink-0"
                  >
                    AUTO
                  </span>
                ) : null}
                {settings.mirrorMode ? (
                  <span
                    translate="no"
                    className="px-1.5 py-0.5 rounded bg-zinc-800 border border-zinc-700 text-zinc-300 text-[10px] font-semibold shrink-0"
                  >
                    MR
                  </span>
                ) : null}
              </div>
              <div className="flex items-center gap-2 mt-1">
                <div className="w-24 h-1.5 rounded-full bg-zinc-800 overflow-hidden" aria-label="체력">
                  <div
                    ref={hpBarElRef}
                    className="h-full w-full origin-left transition-transform duration-100"
                    style={{ transform: "scaleX(1)", backgroundColor: "#D4D8E0" }}
                  />
                </div>
                <span
                  ref={perfElRef}
                  translate="no"
                  className="text-[10px] font-mono text-zinc-500 tabular-nums"
                >
                  60 FPS
                </span>
              </div>
            </div>
          </div>

          <div className="text-right tabular-nums shrink-0" translate="no">
            <p
              ref={scoreElRef}
              className="font-mono text-base font-bold tracking-tight text-zinc-100 leading-none"
            >
              0000000
            </p>
            <p ref={accElRef} className="text-[11px] font-mono font-medium text-zinc-400 mt-0.5">
              100.00%
            </p>
          </div>
        </div>

        {/* Song Progress Hairline */}
        <div className="w-full h-0.5 bg-zinc-800 rounded-full mt-2 overflow-hidden">
          <div
            ref={progressBarElRef}
            className="h-full w-full origin-left bg-zinc-200"
            style={{ transform: "scaleX(0)" }}
          />
        </div>
      </div>

      {/* Main 4K Playfield Canvas */}
      <canvas
        ref={canvasRef}
        aria-label="4키 리듬게임 플레이 화면"
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUpOrCancel}
        onPointerCancel={handlePointerUpOrCancel}
        className="relative z-10 flex-1 w-full touch-none cursor-pointer pb-[env(safe-area-inset-bottom)]"
      />

      {/* Resume Countdown */}
      {countdown > 0 ? (
        <div className="absolute inset-0 z-20 pointer-events-none flex items-center justify-center bg-black/45">
          <span className="font-mono text-6xl font-bold text-white tabular-nums">{countdown}</span>
        </div>
      ) : null}

      {/* Pause Overlay */}
      {paused ? (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="pause-title"
          className="absolute inset-0 z-30 bg-[#06070A]/90 backdrop-blur-xs flex flex-col items-center justify-center p-6 text-center overscroll-contain"
        >
          <p className="text-xs font-medium text-zinc-400 mb-1">일시정지</p>
          <h3 id="pause-title" className="text-lg font-bold text-white mb-1 text-balance">
            {chart.title}
          </h3>
          <p className="text-xs text-zinc-500 mb-6 tabular-nums">
            {chart.version} · {chart.bpm} BPM
          </p>

          <div className="w-full max-w-[230px] space-y-2">
            <button
              type="button"
              onClick={resumeWithCountdown}
              className="w-full py-2.5 rounded-lg bg-zinc-100 text-zinc-950 font-bold text-sm flex items-center justify-center gap-2 hover:bg-white transition-colors"
            >
              <Play className="w-4 h-4 fill-current" aria-hidden="true" /> 계속하기
            </button>
            <button
              type="button"
              onClick={handleRestart}
              className="w-full py-2.5 rounded-lg bg-zinc-900 border border-zinc-700 text-zinc-100 font-semibold text-sm flex items-center justify-center gap-2 hover:bg-zinc-800 transition-colors"
            >
              <RotateCcw className="w-4 h-4" aria-hidden="true" /> 다시 시작 (R)
            </button>
            <button
              type="button"
              onClick={onExit}
              className="w-full py-2.5 rounded-lg bg-zinc-950 border border-zinc-800 text-zinc-400 font-semibold text-sm flex items-center justify-center gap-2 hover:text-zinc-100 transition-colors"
            >
              <ArrowLeft className="w-4 h-4" aria-hidden="true" /> 곡 선택
            </button>
          </div>

          <p className="text-[11px] text-zinc-500 mt-5">
            터치 4레인 동시 입력 · 키보드 <span translate="no">D F J K</span>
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
  const scaleMul = (settings.noteScalePct || 96) / 100;
  const noteHeight = Math.max(14, Math.min(24, h * 0.028 * scaleMul));
  const padX = Math.max(3, laneW * (0.08 + (1 - scaleMul) * 0.12));
  const noteW = Math.max(14, laneW - padX * 2);
  const circleR = Math.min(laneW * 0.43, Math.max(14, h * 0.03)) * scaleMul;
  const isCircle = settings.noteShape === "circle" || settings.noteShape === "flat_circle";
  const isFlatCircle = settings.noteShape === "flat_circle";

  // 1. Matte Pitch-Dark Playfield (Zero per-frame gradient allocations, zero AI neon glow)
  ctx.fillStyle = "#06070A";
  ctx.fillRect(0, 0, w, h);

  // 2. Lane Columns, Subtle Key Beams & Hairline Dividers
  for (let lane = 0; lane < 4; lane++) {
    const x = lane * laneW;
    const isInner = lane === 1 || lane === 2;
    const laneRgb = isInner ? theme.innerRgb : theme.outerRgb;
    const laneState = engine.lanes[lane];

    ctx.fillStyle = isInner ? "rgba(255,255,255,0.018)" : "rgba(255,255,255,0.004)";
    ctx.fillRect(x, 0, laneW, h);

    if (laneState.pressed || laneState.flashAlpha > 0.02) {
      const intensity = laneState.pressed
        ? Math.max(0.18, laneState.flashAlpha * 0.26)
        : laneState.flashAlpha * 0.2;
      const beamH = h * 0.34;
      const beamTop = settings.upscroll ? hitY : hitY - beamH;
      ctx.fillStyle = rgbaStr(laneRgb, intensity * 0.55);
      ctx.fillRect(x + 1, beamTop, laneW - 2, beamH);
      ctx.fillStyle = rgbaStr(laneRgb, intensity);
      const lowH = beamH * 0.35;
      ctx.fillRect(x + 1, settings.upscroll ? hitY : hitY - lowH, laneW - 2, lowH);
    }

    if (lane > 0) {
      ctx.fillStyle = "rgba(161, 168, 182, 0.14)";
      ctx.fillRect(x - 0.5, 0, 1, h);
    }
  }

  // 3. Subtle Measure Lines
  const beatMs = 60000 / Math.max(40, engine.chart.bpm);
  const measureMs = beatMs * 4;
  const visibleMs = h / pxPerMs + 300;
  const firstMeasure = Math.max(0, Math.floor((songMs - 300) / measureMs)) * measureMs;
  ctx.fillStyle = "rgba(161, 168, 182, 0.12)";
  for (let t = firstMeasure; t < songMs + visibleMs; t += measureMs) {
    const y = hitY - dir * (t - songMs) * pxPerMs;
    if (y >= 0 && y <= h) {
      ctx.fillRect(0, y, w, 1);
    }
  }

  // 4. Crisp 2px Judgment Line
  ctx.fillStyle = isCircle ? "rgba(236, 240, 246, 0.30)" : "rgba(236, 240, 246, 0.88)";
  ctx.fillRect(0, hitY - 1, w, 2);

  // 5. Render Notes (Redesigned Pro Circle / Flat Circle / Bar) & Hold Bodies
  const notes = engine.notes;
  const futureCutoff = songMs + visibleMs + 200;

  for (let i = startIdx; i < notes.length; i++) {
    const note = notes[i];
    if (note.time > futureCutoff) break;
    if (note.state === "completed") continue;
    if (note.state === "missed" && songMs - note.endTime > 240) continue;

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
    const rgb = isInner ? theme.innerRgb : theme.outerRgb;
    const holdFill = isInner ? theme.holdInner : theme.holdOuter;
    const isMissed = note.state === "missed";

    if (isMissed) ctx.globalAlpha = 0.25;

    if (note.isHold) {
      const bodyTop = Math.min(headY, tailY);
      const bodyH = Math.abs(headY - tailY);
      if (isCircle) {
        const bodyW = circleR * 1.24;
        ctx.fillStyle = holdFill;
        ctx.fillRect(cx - bodyW * 0.5, bodyTop, bodyW, bodyH);
        ctx.fillStyle = rgbaStr(rgb, 0.72);
        ctx.fillRect(cx - bodyW * 0.5, bodyTop, 2, bodyH);
        ctx.fillRect(cx + bodyW * 0.5 - 2, bodyTop, 2, bodyH);

        ctx.fillStyle = rgbaStr(rgb, 0.85);
        ctx.beginPath();
        ctx.arc(cx, tailY, bodyW * 0.5, 0, Math.PI * 2);
        ctx.fill();
      } else {
        const bodyInset = noteW * 0.12;
        ctx.fillStyle = holdFill;
        ctx.fillRect(x + bodyInset, bodyTop, noteW - bodyInset * 2, bodyH);
        ctx.fillStyle = rgbaStr(rgb, 0.72);
        ctx.fillRect(x + bodyInset, bodyTop, 2, bodyH);
        ctx.fillRect(x + noteW - bodyInset - 2, bodyTop, 2, bodyH);

        ctx.fillStyle = fill;
        ctx.fillRect(x + bodyInset * 0.8, tailY - 3, noteW - bodyInset * 1.6, 6);
      }
    }

    if (isCircle) {
      // Crisp dark outer separator ring (prevents visual bleed in dense 16th jacks)
      ctx.fillStyle = "#050608";
      ctx.beginPath();
      ctx.arc(cx, headY, circleR + 1.8, 0, Math.PI * 2);
      ctx.fill();

      // Main clean high-contrast circle disc
      ctx.fillStyle = fill;
      ctx.beginPath();
      ctx.arc(cx, headY, circleR, 0, Math.PI * 2);
      ctx.fill();

      if (!isFlatCircle) {
        // Pro Circle: subtle recessed inner ring + crisp white outer rim (no bullseye dot)
        ctx.strokeStyle = "rgba(8, 10, 14, 0.34)";
        ctx.lineWidth = Math.max(1.8, circleR * 0.13);
        ctx.beginPath();
        ctx.arc(cx, headY, circleR * 0.62, 0, Math.PI * 2);
        ctx.stroke();

        ctx.strokeStyle = "rgba(255, 255, 255, 0.82)";
        ctx.lineWidth = 1.8;
        ctx.beginPath();
        ctx.arc(cx, headY, circleR - 1, 0, Math.PI * 2);
        ctx.stroke();
      } else {
        // Flat Minimal Circle: subtle inner rim highlight
        ctx.strokeStyle = "rgba(255, 255, 255, 0.35)";
        ctx.lineWidth = 1.5;
        ctx.beginPath();
        ctx.arc(cx, headY, circleR * 0.78, 0, Math.PI * 2);
        ctx.stroke();
      }
    } else {
      // Clean Pro Bar Note
      ctx.fillStyle = "#050608";
      ctx.fillRect(x - 1, headY - noteHeight / 2 - 1, noteW + 2, noteHeight + 2);
      ctx.fillStyle = fill;
      roundRect(ctx, x, headY - noteHeight / 2, noteW, noteHeight, 3);
      ctx.fill();
      ctx.fillStyle = "rgba(255, 255, 255, 0.45)";
      ctx.fillRect(x + 3, headY - noteHeight / 2 + 1.5, noteW - 6, 2);
    }

    if (isMissed) ctx.globalAlpha = 1;
  }

  // 6. Matte Touch Key Receptors
  const padTop = settings.upscroll ? 0 : hitY + 4;
  const padHeight = settings.upscroll ? Math.max(40, hitY - 4) : Math.max(44, h - hitY - 4);

  for (let lane = 0; lane < 4; lane++) {
    const x = lane * laneW;
    const cx = x + laneW * 0.5;
    const isInner = lane === 1 || lane === 2;
    const accentRgb = isInner ? theme.innerRgb : theme.outerRgb;
    const st = engine.lanes[lane];

    ctx.fillStyle = st.pressed ? rgbaStr(accentRgb, 0.22) : "#0B0D12";
    ctx.fillRect(x + 1.5, padTop, laneW - 3, padHeight);

    ctx.fillStyle = st.pressed ? "#FFFFFF" : rgbaStr(accentRgb, 0.4);
    ctx.fillRect(x + 3, settings.upscroll ? padTop + padHeight - 3 : padTop + 1, laneW - 6, 2);

    if (isCircle) {
      const rPress = circleR * (1 - st.pressAnim * 0.1);
      ctx.fillStyle = st.pressed ? rgbaStr(accentRgb, 0.26) : "rgba(6, 7, 10, 0.80)";
      ctx.beginPath();
      ctx.arc(cx, hitY, rPress, 0, Math.PI * 2);
      ctx.fill();

      ctx.strokeStyle = st.pressed ? "#FFFFFF" : "rgba(203, 213, 225, 0.55)";
      ctx.lineWidth = st.pressed ? 2.5 : 2;
      ctx.beginPath();
      ctx.arc(cx, hitY, rPress, 0, Math.PI * 2);
      ctx.stroke();
    }

    if (!reducedMotion && settings.effectsEnabled && st.flashAlpha > 0.06) {
      ctx.strokeStyle = rgbaStr(accentRgb, st.flashAlpha * 0.55);
      ctx.lineWidth = 2;
      ctx.beginPath();
      if (isCircle) {
        ctx.arc(cx, hitY, circleR + (1 - st.flashAlpha) * 12, 0, Math.PI * 2);
      } else {
        ctx.rect(x + 3, hitY - 4, laneW - 6, 8);
      }
      ctx.stroke();
    }

    ctx.fillStyle = st.pressed ? "#FFFFFF" : "rgba(148, 163, 184, 0.55)";
    ctx.font = '600 12px "JetBrains Mono", ui-monospace, monospace';
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(KEY_LABELS[lane], cx, padTop + padHeight / 2);
  }

  // 7. Minimal Hit Sparks
  if (!reducedMotion && settings.effectsEnabled) {
    for (const p of particles) {
      if (!p.active) continue;
      const ratio = p.life / p.maxLife;
      ctx.globalAlpha = ratio * 0.85;
      ctx.fillStyle = p.color;
      const sz = p.size * (0.45 + ratio * 0.55);
      ctx.fillRect(p.x - sz, p.y - sz, sz * 2, sz * 2);
    }
    ctx.globalAlpha = 1;
  }

  // 8. TOP-ALIGNED Hit Error Bar, Combo & Judgment (almost at the very top of playfield!)
  const snap = engine.getSnapshot();
  const judgeAgeMs = songMs - snap.lastJudgmentTime;
  const topAnchorY = settings.upscroll
    ? h * (1 - (settings.judgePositionPct || 15) / 100) - 24
    : Math.max(24, h * ((settings.judgePositionPct || 15) / 100) - 36);

  if (settings.showHitError) {
    const barW = Math.min(200, w * 0.56);
    const barX = (w - barW) / 2;
    const barY = topAnchorY;
    const maxSpanMs = 150;

    ctx.fillStyle = "rgba(12, 14, 18, 0.86)";
    ctx.fillRect(barX, barY - 2.5, barW, 5);

    const z200 = (engine.windows.w200 / maxSpanMs) * (barW / 2);
    const z300 = (engine.windows.w300 / maxSpanMs) * (barW / 2);
    const zMax = (engine.windows.max / maxSpanMs) * (barW / 2);
    ctx.fillStyle = "rgba(52, 211, 153, 0.24)";
    ctx.fillRect(w / 2 - z200, barY - 1.5, z200 * 2, 3);
    ctx.fillStyle = "rgba(250, 204, 21, 0.36)";
    ctx.fillRect(w / 2 - z300, barY - 2, z300 * 2, 4);
    ctx.fillStyle = "rgba(248, 250, 252, 0.5)";
    ctx.fillRect(w / 2 - zMax, barY - 2, zMax * 2, 4);

    ctx.fillStyle = "#FFFFFF";
    ctx.fillRect(w / 2 - 1, barY - 6, 2, 12);

    for (const err of snap.hitErrors) {
      const clamped = Math.max(-maxSpanMs, Math.min(maxSpanMs, err.deltaMs));
      const tx = w / 2 + (clamped / maxSpanMs) * (barW / 2);
      ctx.fillStyle = JUDGE_COLORS[err.judgment];
      ctx.globalAlpha = 0.78;
      ctx.fillRect(tx - 1, barY - 5, 2, 10);
    }
    ctx.globalAlpha = 1;

    // Mean Offset Triangle Marker above bar
    if (snap.offsetSampleCount > 0) {
      const clampedMean = Math.max(-maxSpanMs, Math.min(maxSpanMs, snap.meanOffsetMs));
      const mx = w / 2 + (clampedMean / maxSpanMs) * (barW / 2);
      ctx.fillStyle = "#F8FAFC";
      ctx.beginPath();
      ctx.moveTo(mx, barY - 4);
      ctx.lineTo(mx - 4.5, barY - 10);
      ctx.lineTo(mx + 4.5, barY - 10);
      ctx.closePath();
      ctx.fill();
    }
  }

  const comboY = topAnchorY + 30;
  const judgeY = topAnchorY + 60;

  if (snap.combo > 0) {
    const comboPop =
      !reducedMotion && judgeAgeMs >= 0 && judgeAgeMs < 90
        ? 1 + (1 - judgeAgeMs / 90) * 0.12
        : 1;
    ctx.save();
    ctx.translate(w / 2, comboY);
    ctx.scale(comboPop, comboPop);
    ctx.font = '700 34px "JetBrains Mono", ui-monospace, monospace';
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillStyle = "rgba(255, 255, 255, 0.96)";
    ctx.fillText(String(snap.combo), 0, 0);
    ctx.restore();
  }

  if (snap.lastJudgment && judgeAgeMs >= 0 && judgeAgeMs < 400) {
    const alpha = Math.max(0, 1 - judgeAgeMs / 400);
    const scale = reducedMotion
      ? 1
      : judgeAgeMs < 70
        ? 0.9 + (judgeAgeMs / 70) * 0.14
        : 1;
    const color = JUDGE_COLORS[snap.lastJudgment];

    ctx.save();
    ctx.globalAlpha = alpha;
    ctx.translate(w / 2, judgeY);
    ctx.scale(scale, scale);
    ctx.font = '700 22px "JetBrains Mono", ui-monospace, monospace';
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillStyle = color;
    ctx.fillText(snap.lastJudgment, 0, 0);

    if (snap.lastJudgment !== "MAX" && snap.lastJudgment !== "MISS") {
      ctx.font = '600 10px "JetBrains Mono", ui-monospace, monospace';
      const isEarly = snap.lastDeltaMs < 0;
      ctx.fillStyle = isEarly ? "#60A5FA" : "#FB7185";
      ctx.fillText(
        isEarly ? `FAST ${Math.round(snap.lastDeltaMs)}ms` : `SLOW +${Math.round(snap.lastDeltaMs)}ms`,
        0,
        18
      );
    }
    ctx.restore();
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
