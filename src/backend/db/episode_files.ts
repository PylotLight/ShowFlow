import { and, eq, desc, sql, inArray } from 'drizzle-orm';
import * as schema from './schema';
import type { DatabaseManager } from './index';
import { releaseTitlesMatch } from '../core/release_meta';

export interface EpisodeFileRow {
  id: number;
  show_id: string;
  season_number: number;
  episode_number: number;
  file_path: string;
  original_name: string;
  file_size: number | null;
  source_kind: string;
  /** 'import' | 'scan' | 'sync' — see schema.episodeFiles.origin. */
  origin: string;
  release_title: string | null;
  indexer_name: string | null;
  publish_date: string | null;
  imported_at: string | null;
  is_current: number;
  container: string | null;
  video_width: number | null;
  video_height: number | null;
  video_codec: string | null;
  video_fps: number | null;
  hdr: number | null;
  hdr_format: string | null;
  audio_codec: string | null;
  audio_channels: number | null;
  audio_tracks: string | null;
  audio_languages: string | null;
  subtitle_tracks: string | null;
  subtitle_languages: string | null;
  duration_seconds: number | null;
  bitrate_kbps: number | null;
  release_tags: string | null;
  probed_at: string | null;
}

/** Media probe output folded into DB column shape (see schema.episodeFiles). */
export type FileMediaColumns = {
  container: string | null;
  video_width: number | null;
  video_height: number | null;
  video_codec: string | null;
  video_fps: number | null;
  hdr: number | null;
  hdr_format: string | null;
  audio_codec: string | null;
  audio_channels: number | null;
  audio_tracks: string | null;
  audio_languages: string | null;
  subtitle_tracks: string | null;
  subtitle_languages: string | null;
  duration_seconds: number | null;
  bitrate_kbps: number | null;
  release_tags: string | null;
};

export type EpisodeFileOrigin = 'import' | 'scan' | 'sync';

export type RecordEpisodeFileInput = {
  showId: string;
  season: number;
  episode: number;
  filePath: string;
  originalName?: string;
  fileSize?: number | null;
  sourceKind?: 'release' | 'import';
  /** What is recording the row (default 'import'). Only 'import' rows are
   *  real pipeline imports and appear in Activity > History; the library
   *  scanner, duplicate cleanup and legacy backfill pass 'scan', the Sonarr
   *  library mirror passes 'sync'. */
  origin?: EpisodeFileOrigin;
  releaseTitle?: string | null;
  indexerName?: string | null;
  publishDate?: string | null;
  /** Probed media info (from media_probe.ts) attached at record time when
   *  available. Also usable as a plain "store these media columns" input. */
  media?: Partial<FileMediaColumns> | null;
};

/**
 * Backfill for upgrades: rows the DB already had file_path on before the
 * episode_files table existed (or where records were lost). Creates one
 * provenance row per episode that has a file on disk but no current
 * episode_files row, tagged as a plain 'import' (we can't reconstruct the
 * original release for legacy data). Idempotent - only fills gaps.
 */
export function backfillEpisodeFiles(self: DatabaseManager) {
  const episodes = self.db.query(`
    SELECT e.show_id, e.season_number, e.episode_number, e.file_path
    FROM episodes e
    WHERE e.file_path IS NOT NULL AND e.file_path != ''
  `).all() as { show_id: string; season_number: number; episode_number: number; file_path: string }[];

  let filled = 0;
  for (const ep of episodes) {
    const existing = self.drizz
      .select({ id: schema.episodeFiles.id })
      .from(schema.episodeFiles)
      .where(and(
        eq(schema.episodeFiles.show_id, ep.show_id),
        eq(schema.episodeFiles.season_number, ep.season_number),
        eq(schema.episodeFiles.episode_number, ep.episode_number),
        eq(schema.episodeFiles.is_current, 1),
      ))
      .get();
    if (existing) continue;

    // Try to attach provenance from a matching historical grab.
    type GrabRow = { release_title: string | null; indexer_name: string | null; publish_date: string | null };
    let grab: GrabRow | null = null;
    const grabRow = self.db.query(`
      SELECT release_title, indexer_name, publish_date
      FROM grabbed_releases
      WHERE show_id = ? AND season_number = ? AND episode_number = ?
      ORDER BY id DESC LIMIT 1
    `).get(ep.show_id, ep.season_number, ep.episode_number) as GrabRow | undefined;
    grab = grabRow ?? null;

    recordEpisodeFile(self, {
      showId: ep.show_id,
      season: ep.season_number,
      episode: ep.episode_number,
      filePath: ep.file_path,
      originalName: ep.file_path.split(/[\\/]/).pop() ?? ep.file_path,
      sourceKind: grab ? 'release' : 'import',
      releaseTitle: grab?.release_title ?? null,
      indexerName: grab?.indexer_name ?? null,
      publishDate: grab?.publish_date ?? null,
      origin: 'scan',
    });
    filled++;
  }
  return filled;
}

/**
 * Records that `filePath` is now the on-disk file for the given episode.
 * Marks any previous live row for (show, season, episode) as superseded and
 * inserts the new one as is_current=1, so the table keeps upgrade history.
 * A single import of a pack that maps to N episodes calls this N times.
 */
export function recordEpisodeFile(self: DatabaseManager, input: RecordEpisodeFileInput) {
  // A new file is a fresh start for cutoff upgrades: forget the misses (and
  // any give-up) counted against the file it replaces.
  try { self.resetUpgradeSearch(input.showId, input.season, input.episode); } catch {}
  self.drizz
    .update(schema.episodeFiles)
    .set({ is_current: 0 })
    .where(and(
      eq(schema.episodeFiles.show_id, input.showId),
      eq(schema.episodeFiles.season_number, input.season),
      eq(schema.episodeFiles.episode_number, input.episode),
      sql`${schema.episodeFiles.is_current} = 1`,
    ))
    .run();

  const m = input.media ?? null;
  return self.drizz
    .insert(schema.episodeFiles)
    .values({
      show_id: input.showId,
      season_number: input.season,
      episode_number: input.episode,
      file_path: input.filePath,
      original_name: input.originalName ?? input.filePath.split(/[\\/]/).pop() ?? input.filePath,
      file_size: input.fileSize ?? null,
      source_kind: input.sourceKind ?? 'import',
      origin: input.origin ?? 'import',
      release_title: input.releaseTitle ?? null,
      indexer_name: input.indexerName ?? null,
      publish_date: input.publishDate ?? null,
      is_current: 1,
      container: m?.container ?? null,
      video_width: m?.video_width ?? null,
      video_height: m?.video_height ?? null,
      video_codec: m?.video_codec ?? null,
      video_fps: m?.video_fps ?? null,
      hdr: m?.hdr ?? null,
      hdr_format: m?.hdr_format ?? null,
      audio_codec: m?.audio_codec ?? null,
      audio_channels: m?.audio_channels ?? null,
      audio_tracks: m?.audio_tracks ?? null,
      audio_languages: m?.audio_languages ?? null,
      subtitle_tracks: m?.subtitle_tracks ?? null,
      subtitle_languages: m?.subtitle_languages ?? null,
      duration_seconds: m?.duration_seconds ?? null,
      bitrate_kbps: m?.bitrate_kbps ?? null,
      release_tags: m?.release_tags ?? null,
      probed_at: m ? sql`(datetime('now'))` : null,
    })
    .run();
}

/**
 * Update the probed media columns on an existing episode_files row (used for
 * backfill / re-probe when the file was recorded before probing existed, or
 * when a re-scan finds the file changed). No-op when rowId is null.
 */
export function updateEpisodeFileMedia(self: DatabaseManager, rowId: number, media: Partial<FileMediaColumns>) {
  return self.drizz
    .update(schema.episodeFiles)
    .set({
      ...(media.container !== undefined ? { container: media.container } : {}),
      ...(media.video_width !== undefined ? { video_width: media.video_width } : {}),
      ...(media.video_height !== undefined ? { video_height: media.video_height } : {}),
      ...(media.video_codec !== undefined ? { video_codec: media.video_codec } : {}),
      ...(media.video_fps !== undefined ? { video_fps: media.video_fps } : {}),
      ...(media.hdr !== undefined ? { hdr: media.hdr } : {}),
      ...(media.hdr_format !== undefined ? { hdr_format: media.hdr_format } : {}),
      ...(media.audio_codec !== undefined ? { audio_codec: media.audio_codec } : {}),
      ...(media.audio_channels !== undefined ? { audio_channels: media.audio_channels } : {}),
      ...(media.audio_tracks !== undefined ? { audio_tracks: media.audio_tracks } : {}),
      ...(media.audio_languages !== undefined ? { audio_languages: media.audio_languages } : {}),
      ...(media.subtitle_tracks !== undefined ? { subtitle_tracks: media.subtitle_tracks } : {}),
      ...(media.subtitle_languages !== undefined ? { subtitle_languages: media.subtitle_languages } : {}),
      ...(media.duration_seconds !== undefined ? { duration_seconds: media.duration_seconds } : {}),
      ...(media.bitrate_kbps !== undefined ? { bitrate_kbps: media.bitrate_kbps } : {}),
      ...(media.release_tags !== undefined ? { release_tags: media.release_tags } : {}),
      probed_at: sql`(datetime('now'))`,
    })
    .where(eq(schema.episodeFiles.id, rowId))
    .run();
}

/**
 * Refresh an existing live row in place when a re-scan finds the SAME file
 * (same path, same or previously-unknown size): stamps the size and, when a
 * probe was run, the media columns. Never inserts a row, so imported_at and
 * the History feed are untouched — a rescan is not an import.
 */
export function refreshEpisodeFileInPlace(
  self: DatabaseManager,
  rowId: number,
  input: { fileSize: number | null; media?: Partial<FileMediaColumns> | null; probed?: boolean },
) {
  if (input.media) updateEpisodeFileMedia(self, rowId, input.media);
  self.drizz
    .update(schema.episodeFiles)
    .set({
      file_size: input.fileSize,
      // A probe that ran but read nothing still counts as attempted, so the
      // next scan doesn't re-probe the same unreadable file forever.
      ...(input.probed && !input.media ? { probed_at: sql`(datetime('now'))` } : {}),
    })
    .where(eq(schema.episodeFiles.id, rowId))
    .run();
}

/**
 * Update the on-disk path of an episode_files row (used when a file is
 * renamed/moved in place by organize). The original_name is preserved - that
 * is the *release* name, which should not change just because the file was
 * relocated.
 */
export function updateEpisodeFileRowPath(self: DatabaseManager, rowId: number, filePath: string) {
  return self.drizz
    .update(schema.episodeFiles)
    .set({ file_path: filePath })
    .where(eq(schema.episodeFiles.id, rowId))
    .run();
}

/**
 * Rows on disk that have never been probed (media columns null) but carry a
 * file path - the backfill target after the probe feature ships. Ordered by
 * show so the backfill can be chunked per show if needed.
 */
export function listUnprobedEpisodeFiles(self: DatabaseManager): EpisodeFileRow[] {
  return self.drizz
    .select()
    .from(schema.episodeFiles)
    .where(and(
      eq(schema.episodeFiles.is_current, 1),
      sql`${schema.episodeFiles.container} IS NULL`,
    ))
    .orderBy(desc(schema.episodeFiles.id))
    .all() as EpisodeFileRow[];
}

/**
 * Live rows whose subtitle tracks were never extracted (subtitle columns
 * null) — the boot backfill target for the subtitle feature. The backfill
 * writes '[]' for files with nothing extractable (non-Matroska), so this
 * only ever lists rows not yet checked.
 */
export function listEpisodeFilesMissingSubtitles(self: DatabaseManager): EpisodeFileRow[] {
  return self.drizz
    .select()
    .from(schema.episodeFiles)
    .where(and(
      eq(schema.episodeFiles.is_current, 1),
      sql`${schema.episodeFiles.subtitle_tracks} IS NULL`,
    ))
    .orderBy(desc(schema.episodeFiles.id))
    .all() as EpisodeFileRow[];
}

/**
 * Live rows that carry a file name but haven't had their filename-derived
 * metadata (HDR format / release tags) extracted yet — the cheap, disk-free
 * backfill target. Includes rows an earlier probe already filled but that
 * predate the release-metadata feature.
 */
export function listEpisodeFilesMissingReleaseMeta(self: DatabaseManager): EpisodeFileRow[] {
  return self.drizz
    .select()
    .from(schema.episodeFiles)
    .where(and(
      eq(schema.episodeFiles.is_current, 1),
      sql`${schema.episodeFiles.hdr_format} IS NULL`,
      sql`${schema.episodeFiles.release_tags} IS NULL`,
    ))
    .orderBy(desc(schema.episodeFiles.id))
    .all() as EpisodeFileRow[];
}

/**
 * One-time reconciliation of the provenance bug where the most recent grab for
 * a show (possibly an unrelated release) was stamped onto whatever file landed
 * on disk — e.g. a FraMeSToR REMUX grab shown as the origin of a DirtyHippie
 * RIFE re-encode of the same movie. For each live row we clear the grabbed
 * release/indexer/publish provenance when the stored original file name doesn't
 * actually match the recorded release title, leaving only honest filename-based
 * info. Returns the number of rows corrected. Idempotent: matched rows are left
 * untouched so it's safe to re-run.
 */
export function reconcileMismatchedProvenance(self: DatabaseManager): number {
  const rows = self.drizz
    .select({
      id: schema.episodeFiles.id,
      original_name: schema.episodeFiles.original_name,
      file_path: schema.episodeFiles.file_path,
      release_title: schema.episodeFiles.release_title,
    })
    .from(schema.episodeFiles)
    .where(and(
      eq(schema.episodeFiles.is_current, 1),
      sql`${schema.episodeFiles.release_title} IS NOT NULL`,
    ))
    .all() as { id: number; original_name: string | null; file_path: string; release_title: string | null }[];

  let cleared = 0;
  for (const row of rows) {
    if (!row.release_title) continue;
    const landedName = row.original_name || (row.file_path.split(/[\\/]/).pop() ?? row.file_path);
    if (releaseTitlesMatch(row.release_title, landedName)) continue;
    self.drizz
      .update(schema.episodeFiles)
      .set({ source_kind: 'import', release_title: null, indexer_name: null, publish_date: null })
      .where(eq(schema.episodeFiles.id, row.id))
      .run();
    cleared++;
  }
  return cleared;
}

/**
 * Retention for the upgrade-history design (issues-tracking #28): superseded
 * (is_current=0) rows accumulate one per episode per scan when scans aren't
 * idempotent — production reached 3.2M dead rows vs 2k live ones. Keeps the
 * single most recent superseded row per episode (last-upgrade history) and
 * deletes the rest. Returns the number of rows removed.
 */
export function pruneSupersededEpisodeFiles(self: DatabaseManager): number {
  const result = self.db.query(`
    DELETE FROM episode_files
    WHERE is_current = 0 AND id NOT IN (
      SELECT MAX(id) FROM episode_files
      WHERE is_current = 0
      GROUP BY show_id, season_number, episode_number
    )
  `).run() as unknown as { changes: number };
  return result.changes ?? 0;
}

/** The live file for one episode, if any. */
export function getCurrentEpisodeFile(
  self: DatabaseManager,
  showId: string,
  season: number,
  episode: number,
): EpisodeFileRow | null {
  const row = self.drizz
    .select()
    .from(schema.episodeFiles)
    .where(and(
      eq(schema.episodeFiles.show_id, showId),
      eq(schema.episodeFiles.season_number, season),
      eq(schema.episodeFiles.episode_number, episode),
      eq(schema.episodeFiles.is_current, 1),
    ))
    .get();
  return (row as EpisodeFileRow | undefined) ?? null;
}

/** All files ever recorded for a show, newest live row first. */
export function listEpisodeFilesByShow(self: DatabaseManager, showId: string): EpisodeFileRow[] {
  return self.drizz
    .select()
    .from(schema.episodeFiles)
    .where(eq(schema.episodeFiles.show_id, showId))
    .orderBy(
      desc(schema.episodeFiles.is_current),
      desc(schema.episodeFiles.imported_at),
      desc(schema.episodeFiles.id),
    )
    .all() as EpisodeFileRow[];
}

/** The live files across a set of episodes, keyed by `season:episode`. */
export function getCurrentEpisodeFilesByShow(self: DatabaseManager, showId: string): Map<string, EpisodeFileRow> {
  const rows = self.drizz
    .select()
    .from(schema.episodeFiles)
    .where(and(
      eq(schema.episodeFiles.show_id, showId),
      eq(schema.episodeFiles.is_current, 1),
    ))
    .all() as EpisodeFileRow[];
  const map = new Map<string, EpisodeFileRow>();
  for (const row of rows) map.set(`${row.season_number}:${row.episode_number}`, row);
  return map;
}

/**
 * Live files for several shows in one query, keyed showId -> "S:E" -> row
 * (same inner shape as getCurrentEpisodeFilesByShow). Used by /api/calendar
 * instead of one query per show on the agenda.
 */
export function getCurrentEpisodeFilesForShows(self: DatabaseManager, showIds: string[]): Map<string, Map<string, EpisodeFileRow>> {
  const out = new Map<string, Map<string, EpisodeFileRow>>();
  const unique = [...new Set(showIds)];
  // Chunk to stay well under SQLite's bound-parameter limit on huge libraries.
  for (let i = 0; i < unique.length; i += 500) {
    const chunk = unique.slice(i, i + 500);
    const rows = self.drizz
      .select()
      .from(schema.episodeFiles)
      .where(and(
        inArray(schema.episodeFiles.show_id, chunk),
        eq(schema.episodeFiles.is_current, 1),
      ))
      .all() as EpisodeFileRow[];
    for (const row of rows) {
      let m = out.get(row.show_id);
      if (!m) out.set(row.show_id, m = new Map());
      m.set(`${row.season_number}:${row.episode_number}`, row);
    }
  }
  return out;
}

/** All live files across every show (used by the scanner/episode APIs). */
export function listAllCurrentEpisodeFiles(self: DatabaseManager): EpisodeFileRow[] {
  return self.drizz
    .select()
    .from(schema.episodeFiles)
    .where(eq(schema.episodeFiles.is_current, 1))
    .all() as EpisodeFileRow[];
}

// ---- Movies --------------------------------------------------------------
//
// Films live in the same table keyed on the (0, 0) sentinel: no episodes
// table row exists for a movie, so season/episode-scoped queries never
// touch these rows, while prune/idempotency/media/probe handling is
// reused untouched. No migration needed (columns are already nullable-
// friendly and there is no CHECK constraint).

/** Sentinel S/E key for movie rows in episode_files. */
export const MOVIE_SEASON = 0;
export const MOVIE_EPISODE = 0;

/** The live file for a movie show, if any. */
export function getMovieFile(self: DatabaseManager, showId: string): EpisodeFileRow | null {
  return getCurrentEpisodeFile(self, showId, MOVIE_SEASON, MOVIE_EPISODE);
}

export type RecordMovieFileInput = Omit<RecordEpisodeFileInput, 'showId' | 'season' | 'episode'> & {
  showId: string;
};

/** Records a movie's on-disk file (supersedes the previous live row). */
export function recordMovieFile(self: DatabaseManager, input: RecordMovieFileInput) {
  return recordEpisodeFile(self, {
    ...input,
    season: MOVIE_SEASON,
    episode: MOVIE_EPISODE,
  });
}