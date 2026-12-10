import { BUILTIN_TERMS } from './quality_terms';

/**
 * Embedded subtitle-track extraction + the "does this file have English subs?"
 * judgement used by the anime auto-import gate (see download_clients/blackhole.ts).
 *
 * Why a hand-rolled parser: mediabunny (our probe library) explicitly does not
 * support reading subtitle tracks — its demuxers only surface video/audio
 * (its MKV demuxer drops TrackType 17 entries entirely). There is also no
 * ffprobe in the distroless production image. The subtitle languages we need
 * live in the Matroska `Tracks` header element, near the very start of the
 * file, so a small EBML walker that reads element headers (random-access
 * slices, stopping at the first Cluster) is enough — no full-file scan.
 *
 * Scope: Matroska/WebM (EBML) only, which is what anime releases overwhelmingly
 * are. Anything else (MP4 text tracks, TS/PGS, …) returns null = "unknown",
 * and unknown always passes the gate: we only reject on positive evidence
 * that the file's subtitle tracks are all non-English.
 */

export interface SubtitleTrackInfo {
  /** Matroska TrackNumber, when present. */
  number: number | null;
  /**
   * Normalized language: BCP47 primary subtag ("en") when LanguageBCP47 is
   * present, else TrackLanguage lowercased ("eng"). Null when neither is
   * present or the value is undetermined/invalid — per the user's policy an
   * untagged track does NOT count as English.
   */
  language: string | null;
  /** Container track name/title, when present. */
  name: string | null;
  /** Matroska CodecID, e.g. "S_TEXT/ASS". */
  codec: string | null;
  forced: boolean;
}

/** Subtitle rejections per episode before immediate re-search stops. */
export const MAX_SUBTITLE_REJECTIONS_PER_EPISODE = 3;

/** Prefix of the blocklist/failure reason written for a subtitle rejection. */
export const NO_ENGLISH_SUBTITLES_REASON_PREFIX = 'no English subtitles';

// ---- EBML constants (element IDs) -------------------------------------------

const ID_EBML = 0x1a45dfa3;
const ID_SEGMENT = 0x18538067;
const ID_TRACKS = 0x1654ae6b;
const ID_TRACK_ENTRY = 0xae;
const ID_TRACK_NUMBER = 0xd7;
const ID_TRACK_TYPE = 0x83;
const ID_TRACK_LANGUAGE = 0x22b59c;
const ID_LANGUAGE_BCP47 = 0x22b59d;
const ID_NAME = 0x536e;
const ID_CODEC_ID = 0x86;
const ID_FLAG_ENABLED = 0xb9;
const ID_FLAG_FORCED = 0x55aa;
const ID_CLUSTER = 0x1f43b675;

const TRACK_TYPE_SUBTITLE = 17;

/** Stop scanning for the Tracks element past this many bytes into the file. */
const MAX_HEADER_SCAN_BYTES = 64 * 1024 * 1024;

export type ReadAt = (offset: number, length: number) => Promise<Uint8Array>;

interface EbmlElement {
  id: number;
  /** Payload size, or null for an unknown-size element. */
  size: number | null;
  dataStart: number;
  /** First byte after the payload (dataStart + size), or null when unknown. */
  end: number | null;
}

function vintLength(firstByte: number): number {
  if (firstByte & 0x80) return 1;
  if (firstByte & 0x40) return 2;
  if (firstByte & 0x20) return 3;
  if (firstByte & 0x10) return 4;
  if (firstByte & 0x08) return 5;
  if (firstByte & 0x04) return 6;
  if (firstByte & 0x02) return 7;
  if (firstByte & 0x01) return 8;
  return 0; // 0x00 is never a valid vint start
}

/**
 * Read one EBML element header at `offset`. Returns null at EOF / on a
 * truncated or invalid header. `limit` bounds where the header may extend.
 */
async function readElement(readAt: ReadAt, offset: number, limit: number): Promise<EbmlElement | null> {
  if (offset >= limit) return null;
  const head = await readAt(offset, Math.min(12, limit - offset));
  if (head.length < 1) return null;
  const idLen = vintLength(head[0]!);
  if (idLen === 0 || idLen > 4 || head.length < idLen + 1) return null;

  let id = 0;
  for (let i = 0; i < idLen; i++) id = id * 256 + head[i]!;

  const sizeLen = vintLength(head[idLen]!);
  if (sizeLen === 0 || head.length < idLen + sizeLen) return null;

  // Size value excludes the marker bit; all-ones means unknown size.
  let size = 0n;
  let allOnes = true;
  for (let i = 0; i < sizeLen; i++) {
    const byte = i === 0 ? head[idLen]! & (0xff >> sizeLen) : head[idLen + i]!;
    if (byte !== 0xff) allOnes = false;
    size = size * 256n + BigInt(byte);
  }
  const dataStart = offset + idLen + sizeLen;
  if (allOnes) return { id, size: null, dataStart, end: null };
  if (size > BigInt(Number.MAX_SAFE_INTEGER)) return null;
  const sizeNum = Number(size);
  return { id, size: sizeNum, dataStart, end: dataStart + sizeNum };
}

async function readUint(readAt: ReadAt, el: EbmlElement): Promise<number | null> {
  if (el.size == null || el.size === 0 || el.size > 8) return null;
  const bytes = await readAt(el.dataStart, el.size);
  if (bytes.length < el.size) return null;
  let v = 0;
  for (const b of bytes) v = v * 256 + b;
  return v;
}

async function readString(readAt: ReadAt, el: EbmlElement): Promise<string | null> {
  if (el.size == null || el.size === 0 || el.size > 4096) return null;
  const bytes = await readAt(el.dataStart, el.size);
  if (bytes.length < el.size) return null;
  const s = new TextDecoder('utf-8').decode(bytes).replace(/\0.*$/, '').trim();
  return s || null;
}

function normalizeLanguage(raw: string | null, isBcp47: boolean): string | null {
  if (!raw) return null;
  const v = raw.trim().toLowerCase();
  if (!v || v === 'und' || v === 'unknown' || v === 'undef') return null;
  // BCP47 primary subtag ("en-US" -> "en"); TrackLanguage is already a code.
  const primary = isBcp47 ? v.split(/[-_]/)[0]! : v;
  return /^[a-z]{2,3}$/.test(primary) ? primary : null;
}

async function parseTrackEntry(readAt: ReadAt, entry: EbmlElement, limit: number): Promise<SubtitleTrackInfo | null> {
  let number: number | null = null;
  let type: number | null = null;
  let language: string | null = null;
  let name: string | null = null;
  let codec: string | null = null;
  let forced = false;
  let enabled = true;

  const entryEnd = entry.end ?? limit;
  let pos = entry.dataStart;
  // Bounded by the entry end (or the scan limit for unknown-size entries,
  // where we also stop at the next TrackEntry).
  while (pos < entryEnd) {
    const child = await readElement(readAt, pos, entryEnd);
    if (!child) break;
    if (child.id === ID_TRACK_ENTRY) break; // unknown-size entry: next sibling
    switch (child.id) {
      case ID_TRACK_NUMBER: number = await readUint(readAt, child); break;
      case ID_TRACK_TYPE: type = await readUint(readAt, child); break;
      case ID_TRACK_LANGUAGE: language = normalizeLanguage(await readString(readAt, child), false) ?? language; break;
      case ID_LANGUAGE_BCP47: language = normalizeLanguage(await readString(readAt, child), true) ?? language; break;
      case ID_NAME: name = await readString(readAt, child); break;
      case ID_CODEC_ID: codec = await readString(readAt, child); break;
      case ID_FLAG_FORCED: forced = (await readUint(readAt, child)) === 1; break;
      case ID_FLAG_ENABLED: enabled = (await readUint(readAt, child)) !== 0; break;
      default: break;
    }
    if (child.end == null) break; // unknown-size child: cannot reliably continue
    pos = child.end;
  }

  if (type !== TRACK_TYPE_SUBTITLE || !enabled) return null;
  return { number, language, name, codec, forced };
}

async function parseTracks(readAt: ReadAt, tracks: EbmlElement, fileSize: number): Promise<SubtitleTrackInfo[]> {
  const end = tracks.end ?? fileSize;
  const out: SubtitleTrackInfo[] = [];
  let pos = tracks.dataStart;
  while (pos < end) {
    const entry = await readElement(readAt, pos, end);
    if (!entry) break;
    if (entry.id !== ID_TRACK_ENTRY) {
      if (entry.end == null) break;
      pos = entry.end;
      continue;
    }
    const info = await parseTrackEntry(readAt, entry, end);
    if (info) out.push(info);
    if (entry.end == null) break;
    pos = entry.end;
  }
  return out;
}

/**
 * Walk an EBML file's segment-level elements to the Tracks element and return
 * its subtitle tracks. Returns null when the file has no Tracks element before
 * the first Cluster (or the structure can't be read) — "unknown", distinct
 * from an empty list ("Matroska with no subtitle tracks at all").
 */
export async function readMatroskaSubtitleTracks(readAt: ReadAt, fileSize: number): Promise<SubtitleTrackInfo[] | null> {
  const scanLimit = Math.min(fileSize, MAX_HEADER_SCAN_BYTES);
  try {
    const ebml = await readElement(readAt, 0, scanLimit);
    if (!ebml || ebml.id !== ID_EBML || ebml.end == null) return null;

    // Find the Segment, skipping any level-1 elements before it (Void, CRC…).
    let pos = ebml.end;
    let segment: EbmlElement | null = null;
    while (pos < scanLimit) {
      const el = await readElement(readAt, pos, scanLimit);
      if (!el) return null;
      if (el.id === ID_SEGMENT) { segment = el; break; }
      if (el.end == null) return null;
      pos = el.end;
    }
    if (!segment) return null;

    const segEnd = segment.end ?? scanLimit;
    pos = segment.dataStart;
    while (pos < segEnd && pos <= scanLimit) {
      const el = await readElement(readAt, pos, Math.min(segEnd, fileSize));
      if (!el) return null;
      if (el.id === ID_TRACKS) return await parseTracks(readAt, el, fileSize);
      if (el.id === ID_CLUSTER) return null; // Tracks must precede clusters
      if (el.end == null) return null; // unknown-size non-Segment element: can't skip
      pos = el.end;
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Extract embedded subtitle tracks from a media file on disk. Matroska/WebM
 * only: other containers (and unreadable files) return null ("unknown").
 * Never throws.
 */
export async function extractSubtitleTracks(filePath: string): Promise<SubtitleTrackInfo[] | null> {
  try {
    const file = Bun.file(filePath);
    const size = file.size;
    if (!size) return null;
    // EBML magic: the first element ID is always 1A 45 DF A3. One tiny read
    // keeps non-MKV files (the common case outside anime) off the walker.
    const magic = new Uint8Array(await file.slice(0, 4).arrayBuffer());
    if (magic.length < 4 || magic[0] !== 0x1a || magic[1] !== 0x45 || magic[2] !== 0xdf || magic[3] !== 0xa3) return null;
    return await readMatroskaSubtitleTracks(
      async (offset, length) => new Uint8Array(await file.slice(offset, Math.min(offset + length, size)).arrayBuffer()),
      size,
    );
  } catch {
    return null;
  }
}

// ---- English judgement --------------------------------------------------------

// Standalone "English"/"eng"/"en" in a track name ("English SDH", "[EN]").
const ENGLISH_NAME_RE = /(?:^|[^a-z0-9])(?:english|eng|en)(?:[^a-z0-9]|$)/i;

export function isEnglishSubtitleTrack(track: SubtitleTrackInfo): boolean {
  if (track.language === 'en' || track.language === 'eng') return true;
  return !!track.name && ENGLISH_NAME_RE.test(track.name);
}

const HARDSUB_TERM = BUILTIN_TERMS.find(t => t.id === 'hardsub');

/** True when the release name itself claims burned-in subs (hardsub/HC). */
export function hasHardsubTag(title: string): boolean {
  return !!HARDSUB_TERM?.match.test(title);
}

export type EnglishSubtitleStatus = 'english' | 'no-english' | 'unknown';

export interface EnglishSubtitleAssessment {
  status: EnglishSubtitleStatus;
  /** Distinct subtitle-track languages found ('und' for untagged). */
  languages: string[];
  englishTrack: boolean;
  hardsub: boolean;
}

/**
 * Judge a file's subtitle tracks against the gate policy:
 *  - tracks unreadable (non-Matroska etc.) -> 'unknown' (never reject)
 *  - any English subtitle track -> 'english'
 *  - release name claims hardsubs -> 'english' (burned in; nothing to probe)
 *  - otherwise (foreign/untagged tracks only, or no tracks at all) -> 'no-english'
 * English *audio* deliberately does not count: anime auto-imports here are
 * expected to carry English subs.
 */
export function assessEnglishSubtitles(tracks: SubtitleTrackInfo[] | null, releaseTitle: string): EnglishSubtitleAssessment {
  const hardsub = hasHardsubTag(releaseTitle);
  if (tracks == null) return { status: 'unknown', languages: [], englishTrack: false, hardsub };
  const languages = [...new Set(tracks.map(t => t.language ?? 'und'))];
  const englishTrack = tracks.some(isEnglishSubtitleTrack);
  if (englishTrack || hardsub) return { status: 'english', languages, englishTrack, hardsub };
  return { status: 'no-english', languages, englishTrack, hardsub };
}
