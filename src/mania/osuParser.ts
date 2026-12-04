import type { ManiaChart, ManiaNote } from "./types";

interface ZipEntry {
  name: string;
  compressionMethod: number;
  compressedData: Uint8Array;
}

/**
 * Minimal ZIP reader for .osz archives (supports Stored method 0 & Deflate method 8 via Web DecompressionStream).
 */
async function extractZipEntries(buffer: ArrayBuffer): Promise<Map<string, Uint8Array>> {
  const bytes = new Uint8Array(buffer);
  const view = new DataView(buffer);

  // Locate End of Central Directory (EOCD) signature 0x06054b50
  let eocdOffset = -1;
  const searchStart = Math.max(0, bytes.length - 65557);
  for (let i = bytes.length - 22; i >= searchStart; i--) {
    if (view.getUint32(i, true) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) {
    throw new Error("올바른 .osz(ZIP) 파일이 아니에요.");
  }

  const cdEntries = view.getUint16(eocdOffset + 10, true);
  const cdOffset = view.getUint32(eocdOffset + 16, true);
  const decoder = new TextDecoder("utf-8");

  const entries: ZipEntry[] = [];
  let cursor = cdOffset;
  for (let idx = 0; idx < cdEntries; idx++) {
    if (cursor + 46 > bytes.length || view.getUint32(cursor, true) !== 0x02014b50) {
      break;
    }
    const compressionMethod = view.getUint16(cursor + 10, true);
    const compressedSize = view.getUint32(cursor + 20, true);
    const nameLen = view.getUint16(cursor + 28, true);
    const extraLen = view.getUint16(cursor + 30, true);
    const commentLen = view.getUint16(cursor + 32, true);
    const localHeaderOffset = view.getUint32(cursor + 42, true);

    const name = decoder.decode(bytes.subarray(cursor + 46, cursor + 46 + nameLen));
    cursor += 46 + nameLen + extraLen + commentLen;

    if (name.endsWith("/")) continue;
    if (localHeaderOffset + 30 > bytes.length) continue;

    const localNameLen = view.getUint16(localHeaderOffset + 26, true);
    const localExtraLen = view.getUint16(localHeaderOffset + 28, true);
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
    const compressedData = bytes.subarray(dataStart, dataStart + compressedSize);
    entries.push({ name, compressionMethod, compressedData });
  }

  const files = new Map<string, Uint8Array>();
  for (const entry of entries) {
    if (entry.compressionMethod === 0) {
      files.set(entry.name, entry.compressedData);
    } else if (entry.compressionMethod === 8 && typeof DecompressionStream !== "undefined") {
      try {
        const ds = new DecompressionStream("deflate-raw");
        const writer = ds.writable.getWriter();
        const rawCopy = new Uint8Array(entry.compressedData.byteLength);
        rawCopy.set(entry.compressedData);
        writer.write(rawCopy).catch(() => {});
        writer.close().catch(() => {});
        const outBuf = await new Response(ds.readable).arrayBuffer();
        files.set(entry.name, new Uint8Array(outBuf));
      } catch {
        // Skip corrupt entry
      }
    }
  }
  return files;
}

function estimateStars(notes: ManiaNote[], durationMs: number): number {
  if (notes.length === 0 || durationMs <= 0) return 1.0;
  const nps = notes.length / Math.max(1, durationMs / 1000);
  const holdRatio = notes.filter((n) => n.isHold).length / notes.length;
  const raw = 0.72 * Math.pow(nps, 0.85) + holdRatio * 0.45;
  return Math.max(1.0, Math.min(9.9, Math.round(raw * 10) / 10));
}

export function parseOsuText(
  text: string,
  options?: { id?: string; source?: "osu" | "osz"; audioUrl?: string; backgroundUrl?: string }
): { chart: ManiaChart; audioFilename: string; backgroundFilename: string } {
  const cleanText = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const lines = cleanText.replace(/\r\n/g, "\n").split("\n");
  let section = "";

  let mode = 3;
  let audioFilename = "";
  let backgroundFilename = "";
  let title = "Untitled Beatmap";
  let titleUnicode = "";
  let artist = "Unknown Artist";
  let artistUnicode = "";
  let creator = "Mapper";
  let version = "4K";
  let circleSize = 4;
  let od = 7.5;
  let hp = 7.0;
  let bpm = 140;
  let foundBpm = false;

  const notes: ManiaNote[] = [];
  let noteId = 1;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith("//")) continue;
    if (line.startsWith("[") && line.endsWith("]")) {
      section = line.slice(1, -1);
      continue;
    }

    if (section === "General" || section === "Metadata" || section === "Difficulty") {
      const colonIdx = line.indexOf(":");
      if (colonIdx === -1) continue;
      const key = line.slice(0, colonIdx).trim();
      const val = line.slice(colonIdx + 1).trim();

      if (section === "General") {
        if (key === "AudioFilename") audioFilename = val;
        if (key === "Mode") mode = Number.parseInt(val, 10) || 0;
      } else if (section === "Metadata") {
        if (key === "Title") title = val || title;
        if (key === "TitleUnicode") titleUnicode = val;
        if (key === "Artist") artist = val || artist;
        if (key === "ArtistUnicode") artistUnicode = val;
        if (key === "Creator") creator = val || creator;
        if (key === "Version") version = val || version;
      } else if (section === "Difficulty") {
        if (key === "CircleSize") circleSize = Number.parseFloat(val) || 4;
        if (key === "OverallDifficulty") od = Number.parseFloat(val) || 7.5;
        if (key === "HPDrainRate") hp = Number.parseFloat(val) || 7.0;
      }
    } else if (section === "Events") {
      // Background line format: 0,0,"bg.jpg",0,0
      if (!backgroundFilename && line.startsWith("0,0,")) {
        const match = line.match(/"([^"]+)"/);
        if (match) backgroundFilename = match[1];
      }
    } else if (section === "TimingPoints") {
      const parts = line.split(",");
      if (parts.length >= 2) {
        const beatLen = Number.parseFloat(parts[1]);
        const uninherited = parts.length >= 7 ? Number.parseInt(parts[6], 10) : 1;
        if (!foundBpm && beatLen > 0 && uninherited !== 0) {
          bpm = Math.round(60000 / beatLen);
          foundBpm = true;
        }
      }
    } else if (section === "HitObjects") {
      const parts = line.split(",");
      if (parts.length < 4) continue;
      const x = Number.parseFloat(parts[0]);
      const time = Math.round(Number.parseFloat(parts[2]));
      const type = Number.parseInt(parts[3], 10);
      if (Number.isNaN(x) || Number.isNaN(time)) continue;

      // Exact osu!mania 4K column mapping: floor(x * 4 / 512) clamped 0..3
      const lane = Math.max(0, Math.min(3, Math.floor((x * 4) / 512))) as 0 | 1 | 2 | 3;
      const isHold = (type & 128) !== 0;
      let endTime = time;
      if (isHold && parts.length >= 6) {
        const extra = parts[5].split(":");
        const parsedEnd = Math.round(Number.parseFloat(extra[0]));
        if (!Number.isNaN(parsedEnd) && parsedEnd > time + 30) {
          endTime = parsedEnd;
        }
      }

      notes.push({
        id: noteId++,
        lane,
        time,
        endTime,
        isHold: endTime > time,
      });
    }
  }

  notes.sort((a, b) => a.time - b.time || a.lane - b.lane);

  if (notes.length === 0) {
    throw new Error("채보에서 노트를 찾지 못했어요. 올바른 .osu 파일인지 확인해 주세요.");
  }

  const lastNoteEnd = notes.reduce((acc, n) => Math.max(acc, n.endTime), 0);
  const durationMs = lastNoteEnd + 2200;
  const convertedFromKeys = mode !== 3 || Math.round(circleSize) !== 4 ? Math.round(circleSize) : undefined;

  const chart: ManiaChart = {
    id: options?.id ?? `imported-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    title: titleUnicode || title,
    artist: artistUnicode || artist,
    creator,
    version,
    bpm: Math.max(40, Math.min(400, bpm)),
    od: Math.max(0, Math.min(10, od)),
    hp: Math.max(0, Math.min(10, hp)),
    stars: estimateStars(notes, lastNoteEnd),
    durationMs,
    notes,
    source: options?.source ?? "osu",
    convertedFromKeys,
    audioUrl: options?.audioUrl,
    backgroundUrl: options?.backgroundUrl,
    accentHex: "#38BDF8",
  };

  return { chart, audioFilename, backgroundFilename };
}

function guessMime(filename: string): string {
  const lower = filename.toLowerCase();
  if (lower.endsWith(".mp3")) return "audio/mpeg";
  if (lower.endsWith(".ogg")) return "audio/ogg";
  if (lower.endsWith(".wav")) return "audio/wav";
  if (lower.endsWith(".m4a")) return "audio/mp4";
  if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) return "image/jpeg";
  if (lower.endsWith(".png")) return "image/png";
  if (lower.endsWith(".webp")) return "image/webp";
  return "application/octet-stream";
}

function normalizeZipPath(p: string): string {
  return p.replace(/\\/g, "/").replace(/^\/+/, "").replace(/^\.\//, "").trim();
}

export async function parseImportedFiles(files: FileList | File[]): Promise<ManiaChart[]> {
  const fileArr = Array.from(files);
  const imported: ManiaChart[] = [];

  // Map every dropped loose audio file by lowercase filename so multi-.osu + multi-audio drops match per pattern
  const looseAudioByName = new Map<string, string>();
  let fallbackLooseAudioUrl: string | undefined;
  for (const f of fileArr) {
    if (/\.(mp3|ogg|wav|m4a|aac|flac)$/i.test(f.name)) {
      const url = URL.createObjectURL(f);
      const base = normalizeZipPath(f.name).split("/").pop()?.toLowerCase() ?? f.name.toLowerCase();
      if (!looseAudioByName.has(base)) {
        looseAudioByName.set(base, url);
      }
      if (!fallbackLooseAudioUrl) {
        fallbackLooseAudioUrl = url;
      }
    }
  }

  for (const file of fileArr) {
    const lower = file.name.toLowerCase();
    if (lower.endsWith(".osu")) {
      const text = await file.text();
      const parsed = parseOsuText(text, { source: "osu" });
      const wantedName = normalizeZipPath(parsed.audioFilename).split("/").pop()?.toLowerCase() ?? "";
      parsed.chart.audioUrl =
        (wantedName ? looseAudioByName.get(wantedName) : undefined) ??
        (looseAudioByName.size === 1 ? fallbackLooseAudioUrl : undefined);
      imported.push(parsed.chart);
    } else if (lower.endsWith(".osz") || lower.endsWith(".zip")) {
      const buf = await file.arrayBuffer();
      const entries = await extractZipEntries(buf);
      const decoder = new TextDecoder("utf-8");

      // Normalize all ZIP paths once for fast, accurate per-pattern asset resolution
      const normalizedEntries: Array<{ key: string; norm: string; lower: string; baseLower: string; data: Uint8Array }> = [];
      for (const [k, v] of entries.entries()) {
        const norm = normalizeZipPath(k);
        const lowerPath = norm.toLowerCase();
        const slashIdx = lowerPath.lastIndexOf("/");
        const baseLower = slashIdx >= 0 ? lowerPath.slice(slashIdx + 1) : lowerPath;
        normalizedEntries.push({ key: k, norm, lower: lowerPath, baseLower, data: v });
      }

      const resolveEntry = (targetName: string, osuDirLower: string) => {
        const cleanTarget = normalizeZipPath(targetName).toLowerCase();
        if (!cleanTarget) return undefined;

        // 1. Exact path relative to the .osu entry's own folder (prevents collisions in multi-song packs)
        if (osuDirLower) {
          const relCandidate = `${osuDirLower}/${cleanTarget}`;
          const relHit = normalizedEntries.find((e) => e.lower === relCandidate);
          if (relHit) return relHit;
        }

        // 2. Exact path from ZIP root
        const exactHit = normalizedEntries.find((e) => e.lower === cleanTarget);
        if (exactHit) return exactHit;

        // 3. Suffix match (e.g. AudioFilename has filename only inside a single subfolder)
        const targetBase = cleanTarget.includes("/")
          ? cleanTarget.slice(cleanTarget.lastIndexOf("/") + 1)
          : cleanTarget;
        if (osuDirLower) {
          const sameDirBase = normalizedEntries.find(
            (e) => e.lower.startsWith(`${osuDirLower}/`) && e.baseLower === targetBase
          );
          if (sameDirBase) return sameDirBase;
        }
        return normalizedEntries.find((e) => e.baseLower === targetBase);
      };

      const osuEntries = normalizedEntries.filter((e) => e.lower.endsWith(".osu"));
      if (osuEntries.length === 0) {
        throw new Error(".osz 압축 안에서 .osu 채보 파일을 찾지 못했어요.");
      }

      // Cache blob URLs by the RESOLVED archive entry path (never by bare asset name)
      const urlCache = new Map<string, string>();
      const getAssetUrl = (assetName: string, osuDirLower: string): string | undefined => {
        const hit = resolveEntry(assetName, osuDirLower);
        if (!hit) return undefined;
        if (urlCache.has(hit.lower)) return urlCache.get(hit.lower);
        const copy = new Uint8Array(hit.data.byteLength);
        copy.set(hit.data);
        const url = URL.createObjectURL(new Blob([copy], { type: guessMime(hit.norm) }));
        urlCache.set(hit.lower, url);
        return url;
      };

      for (const osuEntry of osuEntries) {
        try {
          const text = decoder.decode(osuEntry.data);
          const slashIdx = osuEntry.lower.lastIndexOf("/");
          const osuDirLower = slashIdx >= 0 ? osuEntry.lower.slice(0, slashIdx) : "";
          const firstPass = parseOsuText(text, { source: "osz" });
          const audioUrl = getAssetUrl(firstPass.audioFilename, osuDirLower);
          const backgroundUrl = getAssetUrl(firstPass.backgroundFilename, osuDirLower);
          firstPass.chart.id = `osz-${file.name}-${osuEntry.norm}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
          firstPass.chart.audioUrl = audioUrl;
          firstPass.chart.backgroundUrl = backgroundUrl;
          imported.push(firstPass.chart);
        } catch {
          // Skip malformed difficulty in pack
        }
      }
    }
  }

  // Prefer native 4K charts first, sorted by stars ascending
  imported.sort((a, b) => {
    const aNative = a.convertedFromKeys === undefined ? 0 : 1;
    const bNative = b.convertedFromKeys === undefined ? 0 : 1;
    if (aNative !== bNative) return aNative - bNative;
    return a.stars - b.stars;
  });

  if (imported.length === 0) {
    throw new Error(".osu 또는 .osz 파일을 선택해 주세요.");
  }
  return imported;
}
