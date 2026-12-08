export type JudgmentKind = "MAX" | "300" | "200" | "100" | "50" | "MISS";

export type LaneColorTheme = "mono" | "blue" | "amber" | "mint";

export type NoteShape = "circle" | "flat_circle" | "bar";

export interface ManiaNote {
  id: number;
  lane: 0 | 1 | 2 | 3;
  time: number; // ms
  endTime: number; // ms; equals time for tap notes, > time for LN
  isHold: boolean;
}

export interface SynthNoteEvent {
  beat: number;
  midi: number;
  durationBeats: number;
  track: "lead" | "bass" | "arp";
}

export interface ManiaChart {
  id: string;
  title: string;
  artist: string;
  creator: string;
  version: string; // Difficulty name
  bpm: number;
  od: number; // Overall Difficulty (0..10)
  hp: number; // HP Drain (0..10)
  stars: number;
  durationMs: number;
  notes: ManiaNote[];
  source: "builtin" | "osu" | "osz";
  convertedFromKeys?: number;
  audioUrl?: string;
  backgroundUrl?: string;
  accentHex: string;
  synthSeed?: number;
  synthScale?: number[];
}

export interface PlaySettings {
  scrollSpeed: number; // 12..40
  audioOffsetMs: number; // -300..+300
  upscroll: boolean;
  hitPositionPct: number; // 70..90 (% from top in downscroll)
  judgePositionPct: number; // 12..45 (% from top; default 15% near very top)
  noteScalePct: number; // 80..115
  hitsoundEnabled: boolean;
  bgmVolume: number; // 0..1
  hitsoundVolume: number; // 0..1 (default 0)
  laneTheme: LaneColorTheme;
  noteShape: NoteShape;
  showHitError: boolean;
  mirrorMode: boolean;
  effectsEnabled: boolean;
  slideInput: boolean;
  autoLatencyComp: boolean;
  autoPlay: boolean;
  noFail: boolean;
}

export interface JudgmentCounts {
  MAX: number;
  "300": number;
  "200": number;
  "100": number;
  "50": number;
  MISS: number;
}

export interface HitErrorSample {
  deltaMs: number; // negative = early, positive = late
  judgment: JudgmentKind;
  timestamp: number;
}

export interface PlayResult {
  chartId: string;
  chartTitle: string;
  version: string;
  score: number;
  accuracy: number;
  maxCombo: number;
  counts: JudgmentCounts;
  earlyCount: number;
  lateCount: number;
  grade: "SS" | "S" | "A" | "B" | "C" | "D";
  fullCombo: boolean;
  failed: boolean;
  autoPlay: boolean;
  meanOffsetMs: number;
  playedAt: string;
}

export interface BestRecord {
  chartId: string;
  score: number;
  accuracy: number;
  maxCombo: number;
  grade: PlayResult["grade"];
  fullCombo: boolean;
  updatedAt: string;
}

export const DEFAULT_SETTINGS: PlaySettings = {
  scrollSpeed: 24,
  audioOffsetMs: 0,
  upscroll: false,
  hitPositionPct: 84,
  judgePositionPct: 15,
  noteScalePct: 96,
  hitsoundEnabled: false,
  bgmVolume: 0.8,
  hitsoundVolume: 0,
  laneTheme: "mono",
  noteShape: "circle",
  showHitError: true,
  mirrorMode: false,
  effectsEnabled: true,
  slideInput: false,
  autoLatencyComp: false,
  autoPlay: false,
  noFail: true,
};

export interface ThemeSpec {
  label: string;
  outer: string;
  outerRgb: readonly [number, number, number];
  inner: string;
  innerRgb: readonly [number, number, number];
  holdOuter: string;
  holdInner: string;
}

export const LANE_THEMES: Record<LaneColorTheme, ThemeSpec> = {
  mono: {
    label: "모노 크롬",
    outer: "#F4F5F7",
    outerRgb: [244, 245, 247],
    inner: "#22D3EE",
    innerRgb: [34, 211, 238],
    holdOuter: "rgba(244, 245, 247, 0.26)",
    holdInner: "rgba(34, 211, 238, 0.28)",
  },
  blue: {
    label: "스튜디오 블루",
    outer: "#F1F5F9",
    outerRgb: [241, 245, 249],
    inner: "#3B82F6",
    innerRgb: [59, 130, 246],
    holdOuter: "rgba(241, 245, 249, 0.26)",
    holdInner: "rgba(59, 130, 246, 0.30)",
  },
  amber: {
    label: "다크 앰버",
    outer: "#E5E7EB",
    outerRgb: [229, 231, 235],
    inner: "#F59E0B",
    innerRgb: [245, 158, 11],
    holdOuter: "rgba(229, 231, 235, 0.25)",
    holdInner: "rgba(245, 158, 11, 0.28)",
  },
  mint: {
    label: "파스텔 민트",
    outer: "#F1F5F9",
    outerRgb: [241, 245, 249],
    inner: "#34D399",
    innerRgb: [52, 211, 153],
    holdOuter: "rgba(241, 245, 249, 0.25)",
    holdInner: "rgba(52, 211, 153, 0.28)",
  },
};
