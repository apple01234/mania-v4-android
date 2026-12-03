import type { ManiaChart } from "./types";

function midiToFreq(midi: number): number {
  return 440 * Math.pow(2, (midi - 69) / 12);
}

export class ManiaAudioEngine {
  private ctx: AudioContext | null = null;
  private bgmGain: GainNode | null = null;
  private sfxGain: GainNode | null = null;
  private activeBufferSource: AudioBufferSourceNode | null = null;
  private decodedCache = new Map<string, AudioBuffer>();

  private startCtxTime = 0;
  private pausedSongMs = 0;
  private isPlaying = false;
  private isPaused = false;
  private synthSchedulerId: number | null = null;
  private nextSynthStep = 0;
  private currentChart: ManiaChart | null = null;

  public ensureContext(): AudioContext {
    if (!this.ctx) {
      const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      this.ctx = new AudioCtx({ latencyHint: "interactive" });
      this.bgmGain = this.ctx.createGain();
      this.sfxGain = this.ctx.createGain();
      this.bgmGain.gain.value = 0.7;
      this.sfxGain.gain.value = 0.65;
      this.bgmGain.connect(this.ctx.destination);
      this.sfxGain.connect(this.ctx.destination);
    }
    if (this.ctx.state === "suspended") {
      this.ctx.resume().catch(() => {});
    }
    return this.ctx;
  }

  public setVolumes(bgm: number, sfx: number): void {
    if (this.bgmGain) this.bgmGain.gain.value = Math.max(0, Math.min(1, bgm));
    if (this.sfxGain) this.sfxGain.gain.value = Math.max(0, Math.min(1, sfx));
  }

  public async startChart(chart: ManiaChart, bgmVolume: number, sfxVolume: number): Promise<void> {
    this.stop();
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
          const arr = await resp.arrayBuffer();
          buffer = await ctx.decodeAudioData(arr);
          this.decodedCache.set(chart.audioUrl, buffer);
        }
        const src = ctx.createBufferSource();
        src.buffer = buffer;
        src.connect(this.bgmGain!);
        this.startCtxTime = ctx.currentTime + 0.08;
        src.start(this.startCtxTime, 0);
        this.activeBufferSource = src;
        this.isPlaying = true;
        return;
      } catch {
        // Fallback to synth clock if audio decode fails
      }
    }

    // Built-in or audio-less .osu: run precision Web Audio procedural synth BGM
    this.startCtxTime = ctx.currentTime + 0.08;
    this.isPlaying = true;
    this.nextSynthStep = 0;
    this.startSynthScheduler();
  }

  public getSongTimeMs(): number {
    if (!this.ctx) return 0;
    if (this.isPaused) return this.pausedSongMs;
    if (!this.isPlaying) return 0;
    return (this.ctx.currentTime - this.startCtxTime) * 1000;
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

    const stepSec = 60 / this.currentChart.bpm / 4; // 16th step
    const leadInSec = 2.0;
    this.nextSynthStep = Math.max(0, Math.ceil((offsetSec - leadInSec) / stepSec));
    this.startSynthScheduler();
  }

  public stop(): void {
    this.isPlaying = false;
    this.isPaused = false;
    this.stopSynthScheduler();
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

  public playHitSound(lane: number, isRelease = false): void {
    if (!this.ctx || !this.sfxGain || this.sfxGain.gain.value <= 0.001) return;
    const now = this.ctx.currentTime;

    const osc = this.ctx.createOscillator();
    const gain = this.ctx.createGain();
    osc.type = isRelease ? "sine" : "triangle";

    const baseFreq = isRelease ? 760 + lane * 45 : 1120 + (lane === 1 || lane === 2 ? 140 : 0);
    osc.frequency.setValueAtTime(baseFreq, now);
    osc.frequency.exponentialRampToValueAtTime(isRelease ? 480 : 210, now + 0.042);

    gain.gain.setValueAtTime(isRelease ? 0.16 : 0.28, now);
    gain.gain.exponentialRampToValueAtTime(0.001, now + 0.045);

    osc.connect(gain);
    gain.connect(this.sfxGain);
    osc.start(now);
    osc.stop(now + 0.048);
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

    const stepSec = 60 / chart.bpm / 4; // 16th-note grid
    const leadInSec = 2.0;
    const totalSteps = Math.ceil((chart.durationMs / 1000 - leadInSec) / stepSec);
    const scale = chart.synthScale ?? [60, 63, 65, 67, 70, 72, 75, 79];
    const seed = chart.synthSeed ?? 1;

    const tick = () => {
      if (!this.ctx || !this.bgmGain || !this.isPlaying || this.isPaused) return;
      const horizon = this.ctx.currentTime + 0.18;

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
    this.synthSchedulerId = window.setInterval(tick, 35);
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

    // 1. Punchy 4-on-the-floor Kick
    if (inBar % 4 === 0 || (seed === 3 && inBar === 14)) {
      const osc = this.ctx.createOscillator();
      const g = this.ctx.createGain();
      osc.type = "sine";
      osc.frequency.setValueAtTime(145, time);
      osc.frequency.exponentialRampToValueAtTime(42, time + 0.11);
      g.gain.setValueAtTime(0.42, time);
      g.gain.exponentialRampToValueAtTime(0.001, time + 0.14);
      osc.connect(g);
      g.connect(this.bgmGain);
      osc.start(time);
      osc.stop(time + 0.15);
    }

    // 2. Crisp Clap / Snare on beats 2 & 4
    if (inBar === 4 || inBar === 12) {
      const osc = this.ctx.createOscillator();
      const g = this.ctx.createGain();
      osc.type = "square";
      osc.frequency.setValueAtTime(240, time);
      osc.frequency.exponentialRampToValueAtTime(95, time + 0.08);
      g.gain.setValueAtTime(0.14, time);
      g.gain.exponentialRampToValueAtTime(0.001, time + 0.09);
      osc.connect(g);
      g.connect(this.bgmGain);
      osc.start(time);
      osc.stop(time + 0.095);
    }

    // 3. Offbeat Hi-hat
    if (inBar % 2 === 1) {
      const osc = this.ctx.createOscillator();
      const g = this.ctx.createGain();
      osc.type = "triangle";
      osc.frequency.setValueAtTime(6400 + (inBar % 4) * 500, time);
      g.gain.setValueAtTime(0.04, time);
      g.gain.exponentialRampToValueAtTime(0.001, time + 0.03);
      osc.connect(g);
      g.connect(this.bgmGain);
      osc.start(time);
      osc.stop(time + 0.035);
    }

    // 4. Driving Synth Bassline (root progression every bar)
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
      filter.frequency.setValueAtTime(750, time);
      filter.frequency.exponentialRampToValueAtTime(220, time + stepSec * 1.8);
      g.gain.setValueAtTime(0.16, time);
      g.gain.exponentialRampToValueAtTime(0.001, time + stepSec * 1.9);
      osc.connect(filter);
      filter.connect(g);
      g.connect(this.bgmGain);
      osc.start(time);
      osc.stop(time + stepSec * 1.95);
    }

    // 5. Subculture Lead Arpeggio / Melody
    const pattern =
      seed === 1
        ? [0, 2, 4, 5, 4, 2, 3, 1]
        : seed === 2
          ? [0, 4, 5, 7, 5, 3, 4, 2]
          : [0, 5, 7, 4, 6, 7, 5, 3];
    if (inBar % 2 === 0 || (seed >= 2 && inBar % 4 === 3)) {
      const noteIdx = (pattern[Math.floor(inBar / 2) % pattern.length] + (bar % 4)) % scale.length;
      const midi = scale[noteIdx] + (bar >= 8 ? 12 : 0);
      const osc = this.ctx.createOscillator();
      const g = this.ctx.createGain();
      osc.type = seed === 3 ? "sawtooth" : "triangle";
      osc.frequency.setValueAtTime(midiToFreq(midi), time);
      g.gain.setValueAtTime(0.11, time);
      g.gain.exponentialRampToValueAtTime(0.001, time + stepSec * 1.65);
      osc.connect(g);
      g.connect(this.bgmGain);
      osc.start(time);
      osc.stop(time + stepSec * 1.7);
    }
  }
}
