import { test, expect, describe } from "bun:test";
import {
  readMatroskaSubtitleTracks,
  assessEnglishSubtitles,
  hasHardsubTag,
  isEnglishSubtitleTrack,
  type SubtitleTrackInfo,
  type ReadAt,
} from "./subtitle_tracks";

// ---- synthetic EBML builder ---------------------------------------------------

const ID = {
  ebml: [0x1a, 0x45, 0xdf, 0xa3],
  segment: [0x18, 0x53, 0x80, 0x67],
  tracks: [0x16, 0x54, 0xae, 0x6b],
  trackEntry: [0xae],
  trackNumber: [0xd7],
  trackType: [0x83],
  trackLanguage: [0x22, 0xb5, 0x9c],
  languageBcp47: [0x22, 0xb5, 0x9d],
  name: [0x53, 0x6e],
  codecId: [0x86],
  flagForced: [0x55, 0xaa],
  flagEnabled: [0xb9],
  cluster: [0x1f, 0x43, 0xb6, 0x75],
  void: [0xec],
};

function sizeBytes(size: number): number[] {
  for (let len = 1; len <= 8; len++) {
    const max = 2 ** (7 * len) - 2;
    if (size <= max) {
      const out = new Array(len).fill(0);
      let v = size;
      for (let i = len - 1; i >= 0; i--) { out[i] = v & 0xff; v >>= 8; }
      out[0] |= 0x80 >> (len - 1);
      return out;
    }
  }
  throw new Error("size too large");
}

const el = (id: number[], payload: number[] = []) => [...id, ...sizeBytes(payload.length), ...payload];
const elUnknownSize = (id: number[], payload: number[] = []) => [...id, 0xff, ...payload];
const uintEl = (id: number[], v: number) => el(id, v === 0 ? [0] : [...new Array(Math.ceil(Math.log2(v + 1) / 8)).fill(0).map((_, i, a) => (v >> (8 * (a.length - 1 - i))) & 0xff)]);
const strEl = (id: number[], s: string) => el(id, [...new TextEncoder().encode(s)]);

function trackEntry(parts: number[][]): number[] {
  return el(ID.trackEntry, parts.flat());
}

function subtitleEntry(number: number, language?: string, name?: string, extra: number[][] = []): number[] {
  return trackEntry([
    uintEl(ID.trackNumber, number),
    uintEl(ID.trackType, 17),
    ...(language ? [strEl(ID.trackLanguage, language)] : []),
    ...(name ? [strEl(ID.name, name)] : []),
    strEl(ID.codecId, "S_TEXT/ASS"),
    ...extra,
  ]);
}

function mkv(segmentPayload: number[], segmentSize: (p: number[]) => number[] = (p) => el(ID.segment, p)): Uint8Array {
  const ebml = el(ID.ebml, [0x42, 0x86, 0x81, 0x01]);
  const segment = segmentSize(segmentPayload);
  return new Uint8Array([...ebml, ...segment]);
}

const reader = (buf: Uint8Array): ReadAt => async (off, len) => buf.subarray(off, off + len);

const tracksEl = (entries: number[][]) => el(ID.tracks, entries.flat());

// ---- parser -------------------------------------------------------------------

describe("readMatroskaSubtitleTracks", () => {
  test("returns subtitle tracks with languages, names and forced flags", async () => {
    const buf = mkv([
      ...el(ID.void, [1, 2, 3]),
      ...tracksEl([
        trackEntry([uintEl(ID.trackNumber, 1), uintEl(ID.trackType, 1)]), // video
        subtitleEntry(4, "eng", "English"),
        subtitleEntry(5, "rus", "Russian", [uintEl(ID.flagForced, 1)]),
        subtitleEntry(6), // untagged
        subtitleEntry(7, "jpn", "Disabled", [uintEl(ID.flagEnabled, 0)]),
      ]),
      ...el(ID.cluster, [9, 9]),
    ]);
    const subs = await readMatroskaSubtitleTracks(reader(buf), buf.length);
    expect(subs).toEqual([
      { number: 4, language: "eng", name: "English", codec: "S_TEXT/ASS", forced: false },
      { number: 5, language: "rus", name: "Russian", codec: "S_TEXT/ASS", forced: true },
      { number: 6, language: null, name: null, codec: "S_TEXT/ASS", forced: false },
    ]);
  });

  test("LanguageBCP47 primary subtag wins over TrackLanguage", async () => {
    const buf = mkv([
      ...tracksEl([trackEntry([
        uintEl(ID.trackType, 17),
        strEl(ID.trackLanguage, "und"),
        strEl(ID.languageBcp47, "en-US"),
      ])]),
    ]);
    const subs = await readMatroskaSubtitleTracks(reader(buf), buf.length);
    expect(subs?.[0]?.language).toBe("en");
  });

  test("unknown-size Segment still finds Tracks", async () => {
    const payload = [...tracksEl([subtitleEntry(2, "eng")])];
    const buf = mkv(payload, (p) => elUnknownSize(ID.segment, p));
    const subs = await readMatroskaSubtitleTracks(reader(buf), buf.length);
    expect(subs).toHaveLength(1);
    expect(subs?.[0]?.language).toBe("eng");
  });

  test("Cluster before Tracks, garbage files and empty Tracks", async () => {
    const clusterFirst = mkv([...el(ID.cluster, [1]), ...tracksEl([subtitleEntry(1, "eng")])]);
    expect(await readMatroskaSubtitleTracks(reader(clusterFirst), clusterFirst.length)).toBeNull();

    const garbage = new TextEncoder().encode("this is not an mkv file at all");
    expect(await readMatroskaSubtitleTracks(reader(garbage), garbage.length)).toBeNull();

    const noTracks = mkv([...el(ID.void, [1])]);
    expect(await readMatroskaSubtitleTracks(reader(noTracks), noTracks.length)).toBeNull();

    const emptyTracks = mkv([...tracksEl([])]);
    expect(await readMatroskaSubtitleTracks(reader(emptyTracks), emptyTracks.length)).toEqual([]);
  });
});

// ---- English judgement --------------------------------------------------------

const track = (over: Partial<SubtitleTrackInfo> = {}): SubtitleTrackInfo =>
  ({ number: 1, language: null, name: null, codec: "S_TEXT/ASS", forced: false, ...over });

describe("assessEnglishSubtitles", () => {
  test("English by language code or by track name", () => {
    expect(isEnglishSubtitleTrack(track({ language: "eng" }))).toBe(true);
    expect(isEnglishSubtitleTrack(track({ language: "en" }))).toBe(true);
    expect(isEnglishSubtitleTrack(track({ name: "English SDH" }))).toBe(true);
    expect(isEnglishSubtitleTrack(track({ name: "[EN] Signs" }))).toBe(true);
    expect(isEnglishSubtitleTrack(track({ language: "rus", name: "Russian" }))).toBe(false);
    expect(isEnglishSubtitleTrack(track({ name: "Signs and Songs" }))).toBe(false);

    expect(assessEnglishSubtitles([track({ language: "jpn" }), track({ language: "eng" })], "Show - 01").status).toBe("english");
  });

  test("foreign-only, untagged-only and no tracks all fail", () => {
    expect(assessEnglishSubtitles([track({ language: "rus" })], "Show - 01").status).toBe("no-english");
    expect(assessEnglishSubtitles([track({ language: null })], "Show - 01").status).toBe("no-english");
    const none = assessEnglishSubtitles([], "Show - 01");
    expect(none.status).toBe("no-english");
    expect(none.languages).toEqual([]);
    expect(assessEnglishSubtitles([track({ language: "rus" }), track({ language: "jpn" })], "Show - 01").languages)
      .toEqual(["rus", "jpn"]);
  });

  test("hardsubbed titles pass even with no subtitle tracks", () => {
    expect(hasHardsubTag("[Group] Show - 01 [HC][1080p]")).toBe(true);
    expect(hasHardsubTag("Show.S01E01.Hardsub.1080p")).toBe(true);
    expect(hasHardsubTag("[Group] Show - 01 (1080p)")).toBe(false);
    expect(assessEnglishSubtitles([], "[Group] Show - 01 [HC]").status).toBe("english");
    expect(assessEnglishSubtitles([track({ language: "rus" })], "[Group] Show - 01 Hardsubs").status).toBe("english");
  });

  test("unreadable tracks are unknown, never a rejection", () => {
    expect(assessEnglishSubtitles(null, "Show - 01").status).toBe("unknown");
  });
});
