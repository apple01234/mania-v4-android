import type {
  HitErrorSample,
  JudgmentCounts,
  JudgmentKind,
  ManiaChart,
  ManiaNote,
  PlayResult,
} from "./types";

export interface RuntimeNote extends ManiaNote {
  state: "pending" | "holding" | "completed" | "missed";
}

export interface HitWindows {
  max: number;
  w300: number;
  w200: number;
  w100: number;
  w50: number;
  miss: number;
}

export interface LaneFeedback {
  pressed: boolean;
  flashAlpha: number; // 0..1 hit flare
  lastJudgment: JudgmentKind | null;
}

export interface EngineSnapshot {
  score: number;
  accuracy: number;
  combo: number;
  maxCombo: number;
  hp: number; // 0..100
  counts: JudgmentCounts;
  lastJudgment: JudgmentKind | null;
  lastJudgmentTime: number;
  lastDeltaMs: number;
  hitErrors: HitErrorSample[];
  finished: boolean;
  failed: boolean;
}

/**
 * Exact osu!mania OD judgment windows (milliseconds).
 * Matches native-android/core/mania_engine.cpp 1:1.
 */
export function computeHitWindows(od: number): HitWindows {
  const clamped = Math.max(0, Math.min(10, od));
  return {
    max: 16.5,
    w300: 64 - 3 * clamped,
    w200: 97 - 3 * clamped,
    w100: 127 - 3 * clamped,
    w50: 151 - 3 * clamped,
    miss: 188 - 3 * clamped,
  };
}

export function classifyDelta(absDeltaMs: number, w: HitWindows): JudgmentKind {
  if (absDeltaMs <= w.max) return "MAX";
  if (absDeltaMs <= w.w300) return "300";
  if (absDeltaMs <= w.w200) return "200";
  if (absDeltaMs <= w.w100) return "100";
  if (absDeltaMs <= w.w50) return "50";
  return "MISS";
}

const WEIGHT_TABLE: Record<JudgmentKind, number> = {
  MAX: 300,
  "300": 300,
  "200": 200,
  "100": 100,
  "50": 50,
  MISS: 0,
};

const SCORE_VALUE_TABLE: Record<JudgmentKind, number> = {
  MAX: 320,
  "300": 300,
  "200": 200,
  "100": 100,
  "50": 50,
  MISS: 0,
};

const HP_DELTA_TABLE: Record<JudgmentKind, number> = {
  MAX: 2.2,
  "300": 1.6,
  "200": 0.6,
  "100": -1.8,
  "50": -4.5,
  MISS: -8.5,
};

export class ManiaEngine {
  public readonly chart: ManiaChart;
  public readonly windows: HitWindows;
  public readonly notes: RuntimeNote[];
  public readonly lanes: [LaneFeedback, LaneFeedback, LaneFeedback, LaneFeedback];

  private counts: JudgmentCounts = { MAX: 0, "300": 0, "200": 0, "100": 0, "50": 0, MISS: 0 };
  private totalJudgementsExpected: number;
  private weightedScoreSum = 0;
  private combo = 0;
  private maxCombo = 0;
  private hp = 100;
  private lastJudgment: JudgmentKind | null = null;
  private lastJudgmentTime = -10000;
  private lastDeltaMs = 0;
  private hitErrors: HitErrorSample[] = [];
  private finished = false;
  private failed = false;
  private autoPlay: boolean;
  private noFail: boolean;
  private onHitAudio?: (lane: number, isRelease: boolean) => void;

  constructor(
    chart: ManiaChart,
    options: {
      autoPlay: boolean;
      noFail: boolean;
      onHitAudio?: (lane: number, isRelease: boolean) => void;
    }
  ) {
    this.chart = chart;
    this.windows = computeHitWindows(chart.od);
    this.autoPlay = options.autoPlay;
    this.noFail = options.noFail;
    this.onHitAudio = options.onHitAudio;

    this.notes = chart.notes.map((n) => ({
      ...n,
      state: "pending",
    }));

    // Tap = 1 judgment, Hold (LN) = 2 judgments (head + tail)
    this.totalJudgementsExpected = Math.max(
      1,
      this.notes.reduce((sum, n) => sum + (n.isHold ? 2 : 1), 0)
    );

    this.lanes = [
      { pressed: false, flashAlpha: 0, lastJudgment: null },
      { pressed: false, flashAlpha: 0, lastJudgment: null },
      { pressed: false, flashAlpha: 0, lastJudgment: null },
      { pressed: false, flashAlpha: 0, lastJudgment: null },
    ];
  }

  public pressLane(lane: 0 | 1 | 2 | 3, songTimeMs: number): void {
    if (this.finished || this.failed) return;
    this.lanes[lane].pressed = true;
    if (this.autoPlay) return;

    // Find earliest pending note in this lane within miss window
    let target: RuntimeNote | null = null;
    for (const note of this.notes) {
      if (note.lane !== lane || note.state !== "pending") continue;
      const delta = songTimeMs - note.time;
      if (delta < -this.windows.miss) break;
      if (Math.abs(delta) <= this.windows.miss) {
        target = note;
        break;
      }
    }

    if (!target) return;

    const delta = songTimeMs - target.time;
    const judge = classifyDelta(Math.abs(delta), this.windows);

    if (judge === "MISS") {
      target.state = "missed";
      this.recordJudgment("MISS", delta, songTimeMs, lane);
      if (target.isHold) {
        // Missed LN head also drops tail
        this.recordJudgment("MISS", delta, songTimeMs, lane);
      }
      return;
    }

    this.onHitAudio?.(lane, false);
    this.recordJudgment(judge, delta, songTimeMs, lane);
    if (target.isHold) {
      target.state = "holding";
    } else {
      target.state = "completed";
    }
  }

  public releaseLane(lane: 0 | 1 | 2 | 3, songTimeMs: number): void {
    this.lanes[lane].pressed = false;
    if (this.finished || this.failed || this.autoPlay) return;

    // Check active LN in this lane
    for (const note of this.notes) {
      if (note.lane === lane && note.state === "holding") {
        const delta = songTimeMs - note.endTime;
        // osu!mania applies 1.5x leniency to LN tail release
        const absScaled = Math.abs(delta) / 1.5;
        const judge = classifyDelta(absScaled, this.windows);
        note.state = judge === "MISS" ? "missed" : "completed";
        if (judge !== "MISS") {
          this.onHitAudio?.(lane, true);
        }
        this.recordJudgment(judge, delta, songTimeMs, lane);
        break;
      }
    }
  }

  public update(songTimeMs: number, dtSec: number): void {
    // Decay lane flash smoothly
    for (let i = 0; i < 4; i++) {
      this.lanes[i].flashAlpha = Math.max(0, this.lanes[i].flashAlpha - dtSec * 5.2);
    }

    if (this.finished || this.failed) return;

    if (this.autoPlay) {
      // Reset auto-pressed indicators each frame before checking active holds/taps
      for (let i = 0; i < 4; i++) this.lanes[i].pressed = false;

      for (const note of this.notes) {
        if (note.state === "pending" && songTimeMs >= note.time) {
          this.onHitAudio?.(note.lane, false);
          this.recordJudgment("MAX", 0, songTimeMs, note.lane);
          if (note.isHold) {
            note.state = "holding";
            this.lanes[note.lane].pressed = true;
          } else {
            note.state = "completed";
            this.lanes[note.lane].pressed = true;
          }
        } else if (note.state === "holding") {
          if (songTimeMs >= note.endTime) {
            note.state = "completed";
            this.onHitAudio?.(note.lane, true);
            this.recordJudgment("MAX", 0, songTimeMs, note.lane);
          } else {
            this.lanes[note.lane].pressed = true;
            this.lanes[note.lane].flashAlpha = 0.75;
          }
        }
      }
    } else {
      for (const note of this.notes) {
        if (note.state === "pending" && songTimeMs - note.time > this.windows.miss) {
          note.state = "missed";
          this.recordJudgment("MISS", this.windows.miss, songTimeMs, note.lane);
          if (note.isHold) {
            this.recordJudgment("MISS", this.windows.miss, songTimeMs, note.lane);
          }
        } else if (note.state === "holding") {
          // Keep visual glow alive while holding
          this.lanes[note.lane].flashAlpha = Math.max(this.lanes[note.lane].flashAlpha, 0.55);
          // Overheld past tail window
          if (songTimeMs - note.endTime > this.windows.miss * 1.5) {
            note.state = "completed";
            this.recordJudgment("100", this.windows.w100, songTimeMs, note.lane);
          }
        }
      }
    }

    // Check song finish
    if (songTimeMs >= this.chart.durationMs) {
      this.finished = true;
    }
  }

  private recordJudgment(
    judge: JudgmentKind,
    deltaMs: number,
    songTimeMs: number,
    lane: 0 | 1 | 2 | 3
  ): void {
    this.counts[judge]++;
    this.weightedScoreSum += SCORE_VALUE_TABLE[judge];

    if (judge === "MISS") {
      this.combo = 0;
    } else {
      this.combo++;
      if (this.combo > this.maxCombo) this.maxCombo = this.combo;
      this.lanes[lane].flashAlpha = 1.0;
    }
    this.lanes[lane].lastJudgment = judge;

    this.hp = Math.max(0, Math.min(100, this.hp + HP_DELTA_TABLE[judge]));
    if (this.hp <= 0 && !this.noFail && !this.autoPlay) {
      this.failed = true;
    }

    this.lastJudgment = judge;
    this.lastJudgmentTime = songTimeMs;
    this.lastDeltaMs = deltaMs;

    if (judge !== "MISS") {
      this.hitErrors.push({ deltaMs, judgment: judge, timestamp: songTimeMs });
      if (this.hitErrors.length > 28) {
        this.hitErrors.shift();
      }
    }
  }

  public getAccuracy(): number {
    const judged =
      this.counts.MAX +
      this.counts["300"] +
      this.counts["200"] +
      this.counts["100"] +
      this.counts["50"] +
      this.counts.MISS;
    if (judged === 0) return 100;
    const sum =
      this.counts.MAX * WEIGHT_TABLE.MAX +
      this.counts["300"] * WEIGHT_TABLE["300"] +
      this.counts["200"] * WEIGHT_TABLE["200"] +
      this.counts["100"] * WEIGHT_TABLE["100"] +
      this.counts["50"] * WEIGHT_TABLE["50"];
    return (sum / (judged * 300)) * 100;
  }

  public getScore(): number {
    const maxPossible = this.totalJudgementsExpected * 320;
    return Math.round((this.weightedScoreSum / maxPossible) * 1_000_000);
  }

  public getSnapshot(): EngineSnapshot {
    return {
      score: this.getScore(),
      accuracy: this.getAccuracy(),
      combo: this.combo,
      maxCombo: this.maxCombo,
      hp: this.hp,
      counts: { ...this.counts },
      lastJudgment: this.lastJudgment,
      lastJudgmentTime: this.lastJudgmentTime,
      lastDeltaMs: this.lastDeltaMs,
      hitErrors: this.hitErrors,
      finished: this.finished,
      failed: this.failed,
    };
  }

  public buildResult(): PlayResult {
    const acc = this.getAccuracy();
    let grade: PlayResult["grade"] = "D";
    if (acc === 100 && this.counts.MISS === 0) grade = "SS";
    else if (acc >= 95 && this.counts.MISS === 0) grade = "S";
    else if (acc >= 90) grade = "A";
    else if (acc >= 80) grade = "B";
    else if (acc >= 70) grade = "C";

    const meanOffsetMs =
      this.hitErrors.length > 0
        ? Math.round(
            (this.hitErrors.reduce((s, e) => s + e.deltaMs, 0) / this.hitErrors.length) * 10
          ) / 10
        : 0;

    return {
      chartId: this.chart.id,
      chartTitle: this.chart.title,
      version: this.chart.version,
      score: this.getScore(),
      accuracy: Math.round(acc * 100) / 100,
      maxCombo: this.maxCombo,
      counts: { ...this.counts },
      grade,
      fullCombo: this.counts.MISS === 0 && !this.failed,
      failed: this.failed,
      autoPlay: this.autoPlay,
      meanOffsetMs,
      playedAt: new Date().toISOString(),
    };
  }
}
