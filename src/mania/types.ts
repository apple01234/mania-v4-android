export type JudgmentKind = "MAX" | "300" | "200" | "100" | "50" | "MISS";

export type LaneColorTheme = "subculture" | "classic" | "arcade";

export type NoteShape = "bar" | "circle";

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
  scrollSpeed: number; // 12..36 (higher = faster notes)
  audioOffsetMs: number; // -150..+150
  upscroll: boolean;
  hitPositionPct: number; // 78..90 (% from top in downscroll)
  hitsoundEnabled: boolean;
  bgmVolume: number; // 0..1
  hitsoundVolume: number; // 0..1
  laneTheme: LaneColorTheme;
  noteShape: NoteShape;
  showHitError: boolean;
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
  scrollSpeed: 22,
  audioOffsetMs: 0,
  upscroll: false,
  hitPositionPct: 83,
  hitsoundEnabled: true,
  bgmVolume: 0.72,
  hitsoundVolume: 0.65,
  laneTheme: "subculture",
  noteShape: "circle",
  showHitError: true,
  autoPlay: false,
  noFail: true,
};

export const LANE_THEMES: Record<
  LaneColorTheme,
  {
    label: string;
    outer: string;
    outerGlow: string;
    inner: string;
    innerGlow: string;
    holdOuter: string;
    holdInner: string;
  }
> = {
  subculture: {
    label: "네온 로즈",
    outer: "#38BDF8",
    outerGlow: "rgba(56, 189, 248, 0.55)",
    inner: "#FB7185",
    innerGlow: "rgba(251, 113, 133, 0.55)",
    holdOuter: "rgba(56, 189, 248, 0.35)",
    holdInner: "rgba(251, 113, 133, 0.35)",
  },
  classic: {
    label: "클래식 4K",
    outer: "#F8FAFC",
    outerGlow: "rgba(248, 250, 252, 0.45)",
    inner: "#38BDF8",
    innerGlow: "rgba(56, 189, 248, 0.55)",
    holdOuter: "rgba(226, 232, 240, 0.32)",
    holdInner: "rgba(56, 189, 248, 0.36)",
  },
  arcade: {
    label: "아케이드 골드",
    outer: "#FBBF24",
    outerGlow: "rgba(251, 191, 36, 0.55)",
    inner: "#A78BFA",
    innerGlow: "rgba(167, 139, 250, 0.55)",
    holdOuter: "rgba(251, 191, 36, 0.34)",
    holdInner: "rgba(167, 139, 250, 0.35)",
  },
};
