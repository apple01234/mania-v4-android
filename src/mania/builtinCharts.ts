import type { ManiaChart, ManiaNote } from "./types";

interface PatternSpec {
  beat: number;
  lanes: (0 | 1 | 2 | 3)[];
  holdBeats?: number;
}

function compilePatternChart(
  meta: Omit<ManiaChart, "notes" | "durationMs">,
  patterns: PatternSpec[],
  leadInMs = 2000
): ManiaChart {
  const beatMs = 60000 / meta.bpm;
  let id = 1;
  const notes: ManiaNote[] = [];

  for (const p of patterns) {
    const time = Math.round(leadInMs + p.beat * beatMs);
    const holdMs = p.holdBeats ? Math.round(p.holdBeats * beatMs) : 0;
    const endTime = holdMs > 40 ? time + holdMs : time;
    for (const lane of p.lanes) {
      notes.push({
        id: id++,
        lane,
        time,
        endTime,
        isHold: endTime > time,
      });
    }
  }

  notes.sort((a, b) => a.time - b.time || a.lane - b.lane);
  const lastEnd = notes.reduce((m, n) => Math.max(m, n.endTime), leadInMs);
  return {
    ...meta,
    notes,
    durationMs: lastEnd + 2200,
  };
}

function buildNeonPulse(): ManiaChart {
  const p: PatternSpec[] = [];
  // Intro: 0..16 beats (4 bars) - gentle stairs + holds
  const introStairs: (0 | 1 | 2 | 3)[] = [0, 1, 2, 3, 2, 1, 0, 1, 3, 2, 1, 0, 1, 2, 3, 2];
  introStairs.forEach((lane, i) => {
    p.push({ beat: i * 1.0, lanes: [lane], holdBeats: i % 4 === 3 ? 0.75 : undefined });
  });

  // Verse A: 16..48 beats - 8th-note rhythmic bounce + light doubles
  for (let bar = 0; bar < 8; bar++) {
    const base = 16 + bar * 4;
    const seq: (0 | 1 | 2 | 3)[] =
      bar % 2 === 0 ? [0, 2, 1, 3, 2, 1, 0, 3] : [3, 1, 2, 0, 1, 2, 3, 0];
    p.push({ beat: base + 0.0, lanes: [seq[0]] });
    p.push({ beat: base + 0.5, lanes: [seq[1]] });
    p.push({ beat: base + 1.0, lanes: [seq[2], seq[3]] });
    p.push({ beat: base + 2.0, lanes: [seq[4]], holdBeats: 0.75 });
    p.push({ beat: base + 3.0, lanes: [seq[5]] });
    p.push({ beat: base + 3.5, lanes: [seq[6]] });
  }

  // Chorus: 48..80 beats - crisp 4K stairs, holds + chord anchors
  for (let bar = 0; bar < 8; bar++) {
    const base = 48 + bar * 4;
    const rev = bar % 2 === 1;
    const l = (n: 0 | 1 | 2 | 3): 0 | 1 | 2 | 3 => (rev ? ((3 - n) as 0 | 1 | 2 | 3) : n);
    p.push({ beat: base + 0.0, lanes: [l(0), l(3)] });
    p.push({ beat: base + 0.5, lanes: [l(1)] });
    p.push({ beat: base + 1.0, lanes: [l(2)] });
    p.push({ beat: base + 1.5, lanes: [l(3)] });
    p.push({ beat: base + 2.0, lanes: [l(0)], holdBeats: 1.0 });
    p.push({ beat: base + 2.5, lanes: [l(2)] });
    p.push({ beat: base + 3.0, lanes: [l(1), l(3)] });
    p.push({ beat: base + 3.5, lanes: [l(2)] });
  }

  // Finale chord hold
  p.push({ beat: 80, lanes: [0, 3], holdBeats: 2.0 });
  p.push({ beat: 82.5, lanes: [1, 2], holdBeats: 1.5 });

  return compilePatternChart(
    {
      id: "builtin-neon-pulse",
      title: "Neon Pulse 4K",
      artist: "V4 Synthworks",
      creator: "MANIA-V4",
      version: "Normal 4K",
      bpm: 132,
      od: 7.0,
      hp: 6.5,
      stars: 2.4,
      source: "builtin",
      accentHex: "#38BDF8",
      synthSeed: 1,
      synthScale: [60, 63, 65, 67, 70, 72, 75, 79], // C minor pentatonic + 9th
    },
    p
  );
}

function buildMidnightStarfall(): ManiaChart {
  const p: PatternSpec[] = [];
  // Intro: 0..16 beats - syncopated holds & taps
  for (let bar = 0; bar < 4; bar++) {
    const b = bar * 4;
    const left = (bar % 2 === 0 ? 0 : 3) as 0 | 3;
    const inner = (bar % 2 === 0 ? 1 : 2) as 1 | 2;
    p.push({ beat: b + 0.0, lanes: [left], holdBeats: 1.5 });
    p.push({ beat: b + 0.5, lanes: [inner] });
    p.push({ beat: b + 1.0, lanes: [(3 - inner) as 1 | 2] });
    p.push({ beat: b + 2.0, lanes: [(3 - left) as 0 | 3, inner] });
    p.push({ beat: b + 2.5, lanes: [(3 - inner) as 1 | 2] });
    p.push({ beat: b + 3.0, lanes: [left] });
    p.push({ beat: b + 3.5, lanes: [inner] });
  }

  // Build-up: 16..48 beats - 8th/16th trills & staircases
  for (let bar = 0; bar < 8; bar++) {
    const b = 16 + bar * 4;
    const stair: (0 | 1 | 2 | 3)[] = bar % 2 === 0 ? [0, 1, 2, 3, 2, 1, 0, 2] : [3, 2, 1, 0, 1, 2, 3, 1];
    for (let i = 0; i < 8; i++) {
      p.push({ beat: b + i * 0.5, lanes: [stair[i]] });
    }
    if (bar % 2 === 1) {
      // 16th burst at end of bar
      p.push({ beat: b + 3.25, lanes: [2] });
      p.push({ beat: b + 3.75, lanes: [0] });
    }
  }

  // Drop: 48..96 beats - energetic subculture trance streams + jumps + LN
  for (let bar = 0; bar < 12; bar++) {
    const b = 48 + bar * 4;
    const alt = bar % 2 === 1;
    const m = (l: 0 | 1 | 2 | 3): 0 | 1 | 2 | 3 => (alt ? ((3 - l) as 0 | 1 | 2 | 3) : l);
    p.push({ beat: b + 0.0, lanes: [m(0), m(2)] });
    p.push({ beat: b + 0.25, lanes: [m(1)] });
    p.push({ beat: b + 0.5, lanes: [m(3)] });
    p.push({ beat: b + 0.75, lanes: [m(2)] });
    p.push({ beat: b + 1.0, lanes: [m(0), m(3)] });
    p.push({ beat: b + 1.5, lanes: [m(1)], holdBeats: 0.75 });
    p.push({ beat: b + 2.0, lanes: [m(3)] });
    p.push({ beat: b + 2.5, lanes: [m(2)] });
    p.push({ beat: b + 2.75, lanes: [m(1)] });
    p.push({ beat: b + 3.0, lanes: [m(0), m(2)] });
    p.push({ beat: b + 3.5, lanes: [m(1), m(3)] });
  }

  p.push({ beat: 96, lanes: [0, 1, 2, 3], holdBeats: 2.0 });

  return compilePatternChart(
    {
      id: "builtin-midnight-starfall",
      title: "Midnight Starfall",
      artist: "Kurogane feat. Lumina",
      creator: "MANIA-V4",
      version: "Hard 4K",
      bpm: 164,
      od: 8.0,
      hp: 7.5,
      stars: 4.2,
      source: "builtin",
      accentHex: "#FB7185",
      synthSeed: 2,
      synthScale: [62, 65, 67, 69, 72, 74, 77, 81], // D minor bright
    },
    p
  );
}

function buildOverdrive200(): ManiaChart {
  const p: PatternSpec[] = [];
  // Intro: 0..16 beats - chordjack wake-up
  for (let bar = 0; bar < 4; bar++) {
    const b = bar * 4;
    p.push({ beat: b + 0.0, lanes: [0, 3] });
    p.push({ beat: b + 0.5, lanes: [1, 2] });
    p.push({ beat: b + 1.0, lanes: [0, 2] });
    p.push({ beat: b + 1.5, lanes: [1, 3] });
    p.push({ beat: b + 2.0, lanes: [0], holdBeats: 0.75 });
    p.push({ beat: b + 2.25, lanes: [2] });
    p.push({ beat: b + 2.5, lanes: [3] });
    p.push({ beat: b + 3.0, lanes: [1, 2] });
    p.push({ beat: b + 3.5, lanes: [0, 3] });
  }

  // High-speed 16th streams: 16..64 beats
  const streamOrders: (0 | 1 | 2 | 3)[][] = [
    [0, 1, 2, 3, 2, 1, 0, 1, 2, 3, 1, 2, 0, 3, 2, 1],
    [3, 2, 1, 0, 1, 2, 3, 2, 1, 0, 2, 1, 3, 0, 1, 2],
    [0, 2, 1, 3, 0, 2, 3, 1, 2, 0, 3, 1, 2, 3, 1, 0],
    [1, 3, 2, 0, 3, 1, 2, 0, 1, 2, 3, 0, 2, 1, 3, 0],
  ];

  for (let bar = 0; bar < 12; bar++) {
    const b = 16 + bar * 4;
    const seq = streamOrders[bar % streamOrders.length];
    for (let step = 0; step < 16; step++) {
      const beat = b + step * 0.25;
      // Add occasional jumps on downbeats
      if (step === 0 || step === 8) {
        const pair = ((seq[step] + 2) % 4) as 0 | 1 | 2 | 3;
        p.push({ beat, lanes: [seq[step], pair] });
      } else if (step % 2 === 0 || bar % 2 === 1) {
        p.push({ beat, lanes: [seq[step]] });
      }
    }
  }

  // Climax LN + Jack section: 64..104 beats
  for (let bar = 0; bar < 10; bar++) {
    const b = 64 + bar * 4;
    const rev = bar % 2 === 1;
    const m = (l: 0 | 1 | 2 | 3): 0 | 1 | 2 | 3 => (rev ? ((3 - l) as 0 | 1 | 2 | 3) : l);
    p.push({ beat: b + 0.0, lanes: [m(0), m(1)] });
    p.push({ beat: b + 0.5, lanes: [m(2), m(3)] });
    p.push({ beat: b + 1.0, lanes: [m(0)], holdBeats: 1.0 });
    p.push({ beat: b + 1.25, lanes: [m(2)] });
    p.push({ beat: b + 1.5, lanes: [m(3)] });
    p.push({ beat: b + 1.75, lanes: [m(1)] });
    p.push({ beat: b + 2.0, lanes: [m(1), m(3)] });
    p.push({ beat: b + 2.5, lanes: [m(0), m(2)] });
    p.push({ beat: b + 2.75, lanes: [m(3)] });
    p.push({ beat: b + 3.0, lanes: [m(0), m(3)] });
    p.push({ beat: b + 3.5, lanes: [m(1), m(2)] });
  }

  p.push({ beat: 104, lanes: [0, 1, 2, 3], holdBeats: 2.0 });

  return compilePatternChart(
    {
      id: "builtin-overdrive-200",
      title: "OVERDRIVE // 200",
      artist: "Aether Core",
      creator: "MANIA-V4",
      version: "Insane 4K",
      bpm: 196,
      od: 8.5,
      hp: 8.0,
      stars: 5.9,
      source: "builtin",
      accentHex: "#FBBF24",
      synthSeed: 3,
      synthScale: [64, 67, 69, 71, 74, 76, 79, 83], // E minor hyper
    },
    p
  );
}

export const BUILTIN_CHARTS: ManiaChart[] = [
  buildNeonPulse(),
  buildMidnightStarfall(),
  buildOverdrive200(),
];
