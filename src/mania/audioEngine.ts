import type { ManiaChart } from "./types";

function midiToFreq(midi: number): number {
  return 440 * Math.pow(2, (midi - 69) / 12);
}

const MAX_DECODED_CACHE = 6;

/**
 * Low-latency Web Audio Engine:
 * - Pre-rendered PCM hitsound AudioBuffers (default OFF / 0%)
 * - AudioContext outputLatency-aware song clock with event timestamp interpolation
 * - Built-in 120 BPM Audio Sync Calibration Metronome
 * - LRU decoded buffer cache (max 6 songs)
 */
export class ManiaAudioEngine {
  private ctx: AudioContext | null = null;
  private bgmGain: GainNode | null = null;
  private sfxGain: GainNode | null = null;
  private activeBufferSource: AudioBufferSourceNode | null = null;
  private decodedCache = new Map<string, AudioBuffer>();

  private hitBufOuter: AudioBuffer | null = null;
  private hitBufInner: AudioBuffer | null = null;
  private hitBufRelease: AudioBuffer | null = null;
  private metroBuf: AudioBuffer | null = null;

  private startCtxTime = 0;
  private pausedSongMs = 0;
  private isPlaying = false;
  private isPaused = false;
  private playToken = 0;
  private disposed = false;
  private synthSchedulerId: number | null = null;
  private nextSynthStep = 0;
  private currentChart: ManiaChart | null = null;

  // Calibration metronome state (120 BPM = 500ms interval)
  private calSchedulerId: number | null = null;
  private calStartCtxTime = 0;
  private calNextBeat = 0;
  private isCalibrating = false;

  public ensureContext(): AudioContext {
    if (!this.ctx) {
      const AudioCtx =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      this.ctx = new AudioCtx({ latencyHint: "interactive" });
      this.bgmGain = this.ctx.createGain();
      this.sfxGain = this.ctx.createGain();
      this.bgmGain.gain.value = 0.8;
      this.sfxGain.gain.value = 0; // Default OFF (0%)
      this.bgmGain.connect(this.ctx.destination);
      this.sfxGain.connect(this.ctx.destination);
      this.buildHitsoundBuffers(this.ctx);
    }
    if (this.ctx.state === "suspended") {
      this.ctx.resume().catch(() => {});
    }
    return this.ctx;
  }

  private buildHitsoundBuffers(ctx: AudioContext): void {
    const sr = ctx.sampleRate;
    const makeCrispHit = (freqHz: number, durSec: number, noiseAmt: number): AudioBuffer => {
      const len = Math.floor(sr * durSec);
      const buf = ctx.createBuffer(1, len, sr);
      const data = buf.getChannelData(0);
      let phase = 0;
      for (let i = 0; i < len; i++) {
        const t = i / sr;
        const env = Math.exp(-t * 62);
        const clickEnv = Math.exp(-t * 300);
        const instFreq = freqHz * (0.38 + 0.62 * Math.exp(-t * 50));
        phase += (2 * Math.PI * instFreq) / sr;
        const tonal = Math.sin(phase) * 0.65 + Math.sin(phase * 2.0) * 0.2;
        const noise = (Math.random() * 2 - 1) * noiseAmt * clickEnv;
        data[i] = Math.max(-1, Math.min(1, (tonal * env + noise) * 0.72));
      }
      return buf;
    };

    this.hitBufOuter = makeCrispHit(980, 0.048, 0.36);
    this.hitBufInner = makeCrispHit(1180, 0.048, 0.4);
    this.hitBufRelease = makeCrispHit(780, 0.036, 0.1);
    this.metroBuf = makeCrispHit(1480, 0.042, 0.22);
  }

  public setVolumes(bgm: number, sfx: number): void {
    if (this.bgmGain) this.bgmGain.gain.value = Math.max(0, Math.min(1, bgm));
    if (this.sfxGain) this.sfxGain.gain.value = Math.max(0, Math.min(1, sfx));
  }

  private putDecodedCache(url: string, buffer: AudioBuffer): void {
    if (this.decodedCache.has(url)) {
      this.decodedCache.delete(url);
    }
    this.decodedCache.set(url, buffer);
    while (this.decodedCache.size > MAX_DECODED_CACHE) {
      const oldest = this.decodedCache.keys().next().value;
      if (oldest) this.decodedCache.delete(oldest);
      else break;
    }
  }

  public async startChart(chart: ManiaChart, bgmVolume: number, sfxVolume: number): Promise<void> {
    this.stop();
    if (this.disposed) return;
    const token = ++this.playToken;
    const ctx = this.ensureContext();
    this.setVolumes(bgmVolume, sfxVolume);
    this.currentChart = chart;
    this.pausedSongMs = 0;
    this.isPaused = false;

    if (chart.audioUrl) {
      try {
        let buffer = this.decodedCache.get(chart.audioUrl);
        if (!buffer) {
          const resp = await fetch(chart.audioUrl);
          if (this.disposed || token !== this.playToken) return;
          const arr = await resp.arrayBuffer();
          if (this.disposed || token !== this.playToken) return;
          buffer = await ctx.decodeAudioData(arr);
          if (this.disposed || token !== this.playToken) return;
          this.putDecodedCache(chart.audioUrl, buffer);
        }
        if (this.disposed || token !== this.playToken) return;
        const src = ctx.createBufferSource();
        src.buffer = buffer;
        src.connect(this.bgmGain!);
        this.startCtxTime = ctx.currentTime + 0.06;
        src.start(this.startCtxTime, 0);
        this.activeBufferSource = src;
        this.isPlaying = true;
        return;
      } catch {
        if (this.disposed || token !== this.playToken) return;
      }
    }

    if (this.disposed || token !== this.playToken) return;
    this.startCtxTime = ctx.currentTime + 0.06;
    this.isPlaying = true;
    this.nextSynthStep = 0;
    this.startSynthScheduler();
  }

  public startCalibration(): void {
    this.stop();
    const ctx = this.ensureContext();
    this.isCalibrating = true;
    this.calStartCtxTime = ctx.currentTime + 0.1;
    this.calNextBeat = 0;

    const tick = () => {
      if (!this.ctx || !this.bgmGain || !this.isCalibrating || !this.metroBuf) return;
      const horizon = this.ctx.currentTime + 0.18;
      while (true) {
        const beatTime = this.calStartCtxTime + this.calNextBeat * 0.5;
        if (beatTime > horizon) break;
        if (beatTime >= this.ctx.currentTime - 0.02) {
          const src = this.ctx.createBufferSource();
          src.buffer = this.metroBuf;
          src.connect(this.bgmGain);
          src.start(beatTime);
        }
        this.calNextBeat++;
      }
    };

    tick();
    this.calSchedulerId = window.setInterval(tick, 25);
  }

  public stopCalibration(): void {
    this.isCalibrating = false;
    if (this.calSchedulerId !== null) {
      window.clearInterval(this.calSchedulerId);
      this.calSchedulerId = null;
    }
  }

  /** Returns beat phase [0..1) during calibration for visual pulse */
  public getCalibrationPhase(): number {
    if (!this.ctx || !this.isCalibrating) return 0;
    const elapsedMs = (this.ctx.currentTime - this.calStartCtxTime) * 1000;
    if (elapsedMs < 0) return 0;
    return (elapsedMs % 500) / 500;
  }

  /** Returns tap error in ms relative to nearest 500ms beat (+ late, - early) */
  public measureCalibrationTapMs(eventTimeStamp: number): number | null {
    if (!this.ctx || !this.isCalibrating) return null;
    let elapsedMs = (this.ctx.currentTime - this.calStartCtxTime) * 1000;
    if (Number.isFinite(eventTimeStamp) && eventTimeStamp > 0) {
      const age = performance.now() - eventTimeStamp;
      if (age >= 0 && age <= 45) {
        elapsedMs -= age;
      }
    }
    const nearest = Math.round(elapsedMs / 500) * 500;
    const delta = elapsedMs - nearest;
    if (Math.abs(delta) > 220) return null;
    return delta;
  }

  public getSongTimeMs(): number {
    if (!this.ctx) return 0;
    if (this.isPaused) return this.pausedSongMs;
    if (!this.isPlaying) return 0;
    return (this.ctx.currentTime - this.startCtxTime) * 1000;
  }

  public getSongTimeAtEventMs(eventTimeStamp: number): number {
    const nowSong = this.getSongTimeMs();
    const nowPerf = performance.now();
    if (!Number.isFinite(eventTimeStamp) || eventTimeStamp <= 0) return nowSong;
    const ageMs = nowPerf - eventTimeStamp;
    if (ageMs >= 0 && ageMs <= 45) {
      return nowSong - ageMs;
    }
    return nowSong;
  }

  public getOutputLatencyMs(): number {
    if (!this.ctx) return 0;
    const base = this.ctx.baseLatency ?? 0;
    const out = (this.ctx as AudioContext & { outputLatency?: number }).outputLatency ?? 0;
    return Math.round((base + out) * 1000);
  }

  public pause(): void {
    if (!this.isPlaying || this.isPaused) return;
    this.pausedSongMs = this.getSongTimeMs();
    this.isPaused = true;
    this.stopSynthScheduler();
    if (this.activeBufferSource) {
      try {
        this.activeBufferSource.stop();
      } catch {
        // already stopped
      }
      this.activeBufferSource = null;
    }
  }

  public resume(): void {
    if (!this.isPlaying || !this.isPaused || !this.ctx || !this.currentChart) return;
    if (this.ctx.state === "suspended") {
      this.ctx.resume().catch(() => {});
    }
    const offsetSec = Math.max(0, this.pausedSongMs / 1000);
    this.startCtxTime = this.ctx.currentTime - offsetSec;
    this.isPaused = false;

    if (this.currentChart.audioUrl) {
      const buf = this.decodedCache.get(this.currentChart.audioUrl);
      if (buf && offsetSec < buf.duration) {
        const src = this.ctx.createBufferSource();
        src.buffer = buf;
        src.connect(this.bgmGain!);
        src.start(this.ctx.currentTime, offsetSec);
        this.activeBufferSource = src;
        return;
      }
    }

    const stepSec = 60 / this.currentChart.bpm / 4;
    const leadInSec = 2.0;
    this.nextSynthStep = Math.max(0, Math.ceil((offsetSec - leadInSec) / stepSec));
    this.startSynthScheduler();
  }

  public stop(): void {
    this.playToken++;
    this.isPlaying = false;
    this.isPaused = false;
    this.stopSynthScheduler();
    this.stopCalibration();
    if (this.activeBufferSource) {
      try {
        this.activeBufferSource.stop();
      } catch {
        // ignore
      }
      this.activeBufferSource.disconnect();
      this.activeBufferSource = null;
    }
  }

  public dispose(): void {
    this.disposed = true;
    this.stop();
    if (this.ctx && this.ctx.state !== "closed") {
      this.ctx.close().catch(() => {});
    }
    this.ctx = null;
    this.bgmGain = null;
    this.sfxGain = null;
  }

  public playHitSound(lane: number, isRelease = false): void {
    if (!this.ctx || !this.sfxGain || this.sfxGain.gain.value <= 0.001) return;
    const buf = isRelease
      ? this.hitBufRelease
      : lane === 1 || lane === 2
        ? this.hitBufInner
        : this.hitBufOuter;
    if (!buf) return;
    const src = this.ctx.createBufferSource();
    src.buffer = buf;
    src.connect(this.sfxGain);
    src.start(0);
  }

  private stopSynthScheduler(): void {
    if (this.synthSchedulerId !== null) {
      window.clearInterval(this.synthSchedulerId);
      this.synthSchedulerId = null;
    }
  }

  private startSynthScheduler(): void {
    this.stopSynthScheduler();
    const chart = this.currentChart;
    if (!chart || !this.ctx || !this.bgmGain) return;

    const stepSec = 60 / chart.bpm / 4;
    const leadInSec = 2.0;
    const totalSteps = Math.ceil((chart.durationMs / 1000 - leadInSec) / stepSec);
    const scale = chart.synthScale ?? [60, 63, 65, 67, 70, 72, 75, 79];
    const seed = chart.synthSeed ?? 1;

    const tick = () => {
      if (!this.ctx || !this.bgmGain || !this.isPlaying || this.isPaused) return;
      const horizon = this.ctx.currentTime + 0.16;

      while (this.nextSynthStep <= totalSteps) {
        const eventTime = this.startCtxTime + leadInSec + this.nextSynthStep * stepSec;
        if (eventTime > horizon) break;
        if (eventTime >= this.ctx.currentTime - 0.02) {
          this.scheduleSynthStep(eventTime, this.nextSynthStep, stepSec, scale, seed);
        }
        this.nextSynthStep++;
      }
    };

    tick();
    this.synthSchedulerId = window.setInterval(tick, 30);
  }

  private scheduleSynthStep(
    time: number,
    step: number,
    stepSec: number,
    scale: number[],
    seed: number
  ): void {
    if (!this.ctx || !this.bgmGain) return;
    const inBar = step % 16;
    const bar = Math.floor(step / 16);

    if (inBar % 4 === 0 || (seed === 3 && inBar === 14)) {
      const osc = this.ctx.createOscillator();
      const g = this.ctx.createGain();
      osc.type = "sine";
      osc.frequency.setValueAtTime(165, time);
      osc.frequency.exponentialRampToValueAtTime(40, time + 0.11);
      g.gain.setValueAtTime(0.46, time);
      g.gain.exponentialRampToValueAtTime(0.001, time + 0.15);
      osc.connect(g);
      g.connect(this.bgmGain);
      osc.start(time);
      osc.stop(time + 0.16);
    }

    if (inBar === 4 || inBar === 12) {
      const osc = this.ctx.createOscillator();
      const g = this.ctx.createGain();
      osc.type = "square";
      osc.frequency.setValueAtTime(260, time);
      osc.frequency.exponentialRampToValueAtTime(88, time + 0.085);
      g.gain.setValueAtTime(0.15, time);
      g.gain.exponentialRampToValueAtTime(0.001, time + 0.095);
      osc.connect(g);
      g.connect(this.bgmGain);
      osc.start(time);
      osc.stop(time + 0.1);
    }

    if (inBar % 2 === 1) {
      const osc = this.ctx.createOscillator();
      const g = this.ctx.createGain();
      osc.type = "triangle";
      osc.frequency.setValueAtTime(6800 + (inBar % 4) * 520, time);
      g.gain.setValueAtTime(0.045, time);
      g.gain.exponentialRampToValueAtTime(0.001, time + 0.03);
      osc.connect(g);
      g.connect(this.bgmGain);
      osc.start(time);
      osc.stop(time + 0.035);
    }

    if (inBar % 2 === 0) {
      const chordOffsets = [0, 3, 5, 4];
      const rootIdx = chordOffsets[bar % chordOffsets.length];
      const midi = scale[rootIdx % scale.length] - 24;
      const osc = this.ctx.createOscillator();
      const filter = this.ctx.createBiquadFilter();
      const g = this.ctx.createGain();
      osc.type = "sawtooth";
      osc.frequency.setValueAtTime(midiToFreq(midi), time);
      filter.type = "lowpass";
      filter.Q.value = 3.2;
      filter.frequency.setValueAtTime(920, time);
      filter.frequency.exponentialRampToValueAtTime(210, time + stepSec * 1.8);
      g.gain.setValueAtTime(0.17, time);
      g.gain.exponentialRampToValueAtTime(0.001, time + stepSec * 1.9);
      osc.connect(filter);
      filter.connect(g);
      g.connect(this.bgmGain);
      osc.start(time);
      osc.stop(time + stepSec * 1.95);
    }

    const pattern =
      seed === 1
        ? [0, 2, 4, 5, 4, 2, 3, 1]
        : seed === 2
          ? [0, 4, 5, 7, 5, 3, 4, 2]
          : [0, 5, 7, 4, 6, 7, 5, 3];
    if (inBar % 2 === 0 || (seed >= 2 && inBar % 4 === 3)) {
      const noteIdx =
        (pattern[Math.floor(inBar / 2) % pattern.length] + (bar % 4)) % scale.length;
      const midi = scale[noteIdx] + (bar >= 8 ? 12 : 0);
      const baseFreq = midiToFreq(midi);
      for (const detune of [-7, 7]) {
        const osc = this.ctx.createOscillator();
        const g = this.ctx.createGain();
        osc.type = seed === 3 ? "sawtooth" : "triangle";
        osc.frequency.setValueAtTime(baseFreq, time);
        osc.detune.setValueAtTime(detune, time);
        g.gain.setValueAtTime(0.062, time);
        g.gain.exponentialRampToValueAtTime(0.001, time + stepSec * 1.7);
        osc.connect(g);
        g.connect(this.bgmGain);
        osc.start(time);
        osc.stop(time + stepSec * 1.75);
      }
    }

    if (inBar === 0) {
      const chordOffsets = [0, 3, 5, 4];
      const rootIdx = chordOffsets[bar % chordOffsets.length];
      for (const interval of [0, 2, 4]) {
        const midi = scale[(rootIdx + interval) % scale.length] - 12;
        const osc = this.ctx.createOscillator();
        const g = this.ctx.createGain();
        osc.type = "sine";
        osc.frequency.setValueAtTime(midiToFreq(midi), time);
        g.gain.setValueAtTime(0.001, time);
        g.gain.linearRampToValueAtTime(0.042, time + stepSec * 2);
        g.gain.exponentialRampToValueAtTime(0.001, time + stepSec * 15);
        osc.connect(g);
        g.connect(this.bgmGain);
        osc.start(time);
        osc.stop(time + stepSec * 15.5);
      }
    }
  }
}
