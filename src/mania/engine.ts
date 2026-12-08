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
  pressAnim: number; // 0..1 smooth receptor compression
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
  meanOffsetMs: number;
  offsetSampleCount: number;
  earlyCount: number;
  lateCount: number;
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
  private totalOffsetMs = 0;
  private offsetSampleCount = 0;
  private earlyCount = 0;
  private lateCount = 0;
  private hitErrors: HitErrorSample[] = [];
  private firstActiveIdx = 0;
  private finished = false;
  private failed = false;
  private autoPlay: boolean;
  private noFail: boolean;
  private onHitAudio?: (lane: number, isRelease: boolean) => void;

  // Reusable snapshot object to eliminate per-frame GC allocations
  private snapshotCache: EngineSnapshot;

  constructor(
    chart: ManiaChart,
    options: {
      autoPlay: boolean;
      noFail: boolean;
      mirrorMode?: boolean;
      onHitAudio?: (lane: number, isRelease: boolean) => void;
    }
  ) {
    this.chart = chart;
    this.windows = computeHitWindows(chart.od);
    this.autoPlay = options.autoPlay;
    this.noFail = options.noFail;
    this.onHitAudio = options.onHitAudio;
    const mirror = Boolean(options.mirrorMode);

    this.notes = chart.notes.map((n) => {
      const safeTime = Math.max(0, n.time);
      const safeEnd = Math.max(safeTime, n.endTime);
      return {
        ...n,
        lane: mirror ? ((3 - n.lane) as 0 | 1 | 2 | 3) : n.lane,
        time: safeTime,
        endTime: safeEnd,
        isHold: safeEnd > safeTime,
        state: "pending" as const,
      };
    });

    if (mirror) {
      this.notes.sort((a, b) => a.time - b.time || a.lane - b.lane);
    }

    this.totalJudgementsExpected = Math.max(
      1,
      this.notes.reduce((sum, n) => sum + (n.isHold ? 2 : 1), 0)
    );

    this.lanes = [
      { pressed: false, flashAlpha: 0, pressAnim: 0, lastJudgment: null },
      { pressed: false, flashAlpha: 0, pressAnim: 0, lastJudgment: null },
      { pressed: false, flashAlpha: 0, pressAnim: 0, lastJudgment: null },
      { pressed: false, flashAlpha: 0, pressAnim: 0, lastJudgment: null },
    ];

    this.snapshotCache = {
      score: 0,
      accuracy: 100,
      combo: 0,
      maxCombo: 0,
      hp: 100,
      counts: this.counts,
      lastJudgment: null,
      lastJudgmentTime: -10000,
      lastDeltaMs: 0,
      meanOffsetMs: 0,
      offsetSampleCount: 0,
      earlyCount: 0,
      lateCount: 0,
      hitErrors: this.hitErrors,
      finished: false,
      failed: false,
    };
  }

  public getFirstActiveIndex(): number {
    return this.firstActiveIdx;
  }

  public pressLane(lane: 0 | 1 | 2 | 3, songTimeMs: number): void {
    if (this.finished || this.failed) return;
    this.lanes[lane].pressed = true;
    this.lanes[lane].pressAnim = 1;
    if (this.autoPlay) return;

    let target: RuntimeNote | null = null;
    for (let i = this.firstActiveIdx; i < this.notes.length; i++) {
      const note = this.notes[i];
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
        this.recordJudgment("MISS", delta, songTimeMs, lane);
      }
      return;
    }

    this.onHitAudio?.(lane, false);
    this.recordJudgment(judge, delta, songTimeMs, lane);
    target.state = target.isHold ? "holding" : "completed";
  }

  public releaseLane(lane: 0 | 1 | 2 | 3, songTimeMs: number): void {
    this.lanes[lane].pressed = false;
    if (this.finished || this.failed || this.autoPlay) return;

    for (let i = this.firstActiveIdx; i < this.notes.length; i++) {
      const note = this.notes[i];
      if (note.lane === lane && note.state === "holding") {
        const delta = songTimeMs - note.endTime;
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
    for (let i = 0; i < 4; i++) {
      const l = this.lanes[i];
      l.flashAlpha = Math.max(0, l.flashAlpha - dtSec * 5.8);
      l.pressAnim = l.pressed
        ? Math.min(1, l.pressAnim + dtSec * 18)
        : Math.max(0, l.pressAnim - dtSec * 14);
      if (this.autoPlay) l.pressed = false;
    }

    if (this.finished || this.failed) return;

    for (let i = this.firstActiveIdx; i < this.notes.length; i++) {
      const note = this.notes[i];
      if (note.state === "completed") continue;
      if (note.state === "pending" && note.time > songTimeMs + 320) break;

      if (this.autoPlay) {
        if (note.state === "pending" && songTimeMs >= note.time) {
          this.onHitAudio?.(note.lane, false);
          this.recordJudgment("MAX", 0, songTimeMs, note.lane);
          note.state = note.isHold ? "holding" : "completed";
          this.lanes[note.lane].pressed = true;
          this.lanes[note.lane].pressAnim = 1;
        } else if (note.state === "holding") {
          if (songTimeMs >= note.endTime) {
            note.state = "completed";
            this.onHitAudio?.(note.lane, true);
            this.recordJudgment("MAX", 0, songTimeMs, note.lane);
          } else {
            this.lanes[note.lane].pressed = true;
            this.lanes[note.lane].pressAnim = 1;
            this.lanes[note.lane].flashAlpha = 0.65;
          }
        }
      } else {
        if (note.state === "pending" && songTimeMs - note.time > this.windows.miss) {
          note.state = "missed";
          this.recordJudgment("MISS", this.windows.miss, songTimeMs, note.lane);
          if (note.isHold) {
            this.recordJudgment("MISS", this.windows.miss, songTimeMs, note.lane);
          }
        } else if (note.state === "holding") {
          this.lanes[note.lane].flashAlpha = Math.max(this.lanes[note.lane].flashAlpha, 0.5);
          if (songTimeMs - note.endTime > this.windows.miss * 1.5) {
            note.state = "completed";
            this.recordJudgment("100", this.windows.w100, songTimeMs, note.lane);
          }
        }
      }
    }

    while (this.firstActiveIdx < this.notes.length) {
      const n = this.notes[this.firstActiveIdx];
      if (n.state === "completed" || (n.state === "missed" && songTimeMs - n.endTime > 260)) {
        this.firstActiveIdx++;
      } else {
        break;
      }
    }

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
      this.totalOffsetMs += deltaMs;
      this.offsetSampleCount++;
      if (judge !== "MAX") {
        if (deltaMs < 0) this.earlyCount++;
        else if (deltaMs > 0) this.lateCount++;
      }
      this.hitErrors.push({ deltaMs, judgment: judge, timestamp: songTimeMs });
      if (this.hitErrors.length > 32) {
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

  public getMeanOffsetMs(): number {
    if (this.offsetSampleCount === 0) return 0;
    return Math.round((this.totalOffsetMs / this.offsetSampleCount) * 10) / 10;
  }

  public getSnapshot(): EngineSnapshot {
    const s = this.snapshotCache;
    s.score = this.getScore();
    s.accuracy = this.getAccuracy();
    s.combo = this.combo;
    s.maxCombo = this.maxCombo;
    s.hp = this.hp;
    s.lastJudgment = this.lastJudgment;
    s.lastJudgmentTime = this.lastJudgmentTime;
    s.lastDeltaMs = this.lastDeltaMs;
    s.meanOffsetMs = this.getMeanOffsetMs();
    s.offsetSampleCount = this.offsetSampleCount;
    s.earlyCount = this.earlyCount;
    s.lateCount = this.lateCount;
    s.finished = this.finished;
    s.failed = this.failed;
    return s;
  }

  public buildResult(): PlayResult {
    const acc = this.getAccuracy();
    let grade: PlayResult["grade"] = "D";
    if (acc === 100 && this.counts.MISS === 0) grade = "SS";
    else if (acc >= 95 && this.counts.MISS === 0) grade = "S";
    else if (acc >= 90) grade = "A";
    else if (acc >= 80) grade = "B";
    else if (acc >= 70) grade = "C";

    return {
      chartId: this.chart.id,
      chartTitle: this.chart.title,
      version: this.chart.version,
      score: this.getScore(),
      accuracy: Math.round(acc * 100) / 100,
      maxCombo: this.maxCombo,
      counts: { ...this.counts },
      earlyCount: this.earlyCount,
      lateCount: this.lateCount,
      grade,
      fullCombo: this.counts.MISS === 0 && !this.failed,
      failed: this.failed,
      autoPlay: this.autoPlay,
      meanOffsetMs: this.getMeanOffsetMs(),
      playedAt: new Date().toISOString(),
    };
  }
}
