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

function buildWarmup(): ManiaChart {
  const p: PatternSpec[] = [];
  const introStairs: (0 | 1 | 2 | 3)[] = [0, 1, 2, 3, 2, 1, 0, 1, 3, 2, 1, 0, 1, 2, 3, 2];
  introStairs.forEach((lane, i) => {
    p.push({ beat: i * 1.0, lanes: [lane], holdBeats: i % 4 === 3 ? 0.75 : undefined });
  });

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

  p.push({ beat: 80, lanes: [0, 3], holdBeats: 2.0 });
  p.push({ beat: 82.5, lanes: [1, 2], holdBeats: 1.5 });

  return compilePatternChart(
    {
      id: "builtin-4k-warmup",
      title: "4K Warmup",
      artist: "4K Practice Pack",
      creator: "Practice",
      version: "Normal 4K",
      bpm: 132,
      od: 7.0,
      hp: 6.5,
      stars: 2.4,
      source: "builtin",
      accentHex: "#22D3EE",
      synthSeed: 1,
      synthScale: [60, 63, 65, 67, 70, 72, 75, 79],
    },
    p
  );
}

function buildJumpstreamDrill(): ManiaChart {
  const p: PatternSpec[] = [];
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

  for (let bar = 0; bar < 8; bar++) {
    const b = 16 + bar * 4;
    const stair: (0 | 1 | 2 | 3)[] = bar % 2 === 0 ? [0, 1, 2, 3, 2, 1, 0, 2] : [3, 2, 1, 0, 1, 2, 3, 1];
    for (let i = 0; i < 8; i++) {
      p.push({ beat: b + i * 0.5, lanes: [stair[i]] });
    }
    if (bar % 2 === 1) {
      p.push({ beat: b + 3.25, lanes: [2] });
      p.push({ beat: b + 3.75, lanes: [0] });
    }
  }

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
      id: "builtin-jumpstream-drill",
      title: "Jumpstream Drill",
      artist: "4K Practice Pack",
      creator: "Practice",
      version: "Hard 4K",
      bpm: 164,
      od: 8.0,
      hp: 7.5,
      stars: 4.2,
      source: "builtin",
      accentHex: "#3B82F6",
      synthSeed: 2,
      synthScale: [62, 65, 67, 69, 72, 74, 77, 81],
    },
    p
  );
}

function buildChordjackStudy(): ManiaChart {
  const p: PatternSpec[] = [];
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
      if (step === 0 || step === 8) {
        const pair = ((seq[step] + 2) % 4) as 0 | 1 | 2 | 3;
        p.push({ beat, lanes: [seq[step], pair] });
      } else if (step % 2 === 0 || bar % 2 === 1) {
        p.push({ beat, lanes: [seq[step]] });
      }
    }
  }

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
      id: "builtin-chordjack-study",
      title: "Chordjack Study",
      artist: "4K Practice Pack",
      creator: "Practice",
      version: "Insane 4K",
      bpm: 196,
      od: 8.5,
      hp: 8.0,
      stars: 5.9,
      source: "builtin",
      accentHex: "#F59E0B",
      synthSeed: 3,
      synthScale: [64, 67, 69, 71, 74, 76, 79, 83],
    },
    p
  );
}

export const BUILTIN_CHARTS: ManiaChart[] = [
  buildWarmup(),
  buildJumpstreamDrill(),
  buildChordjackStudy(),
];
