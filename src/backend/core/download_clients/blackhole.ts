import { watch, readFileSync, statSync } from 'node:fs';
import { mkdir, unlink, stat, readdir } from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { Oracle } from '../../parser/oracle';
import { sanitizeTitle } from '../../shared/sanitize_title';
import type { ParsedFilename } from '../../parser/index';
import { FilenameParser } from '../../parser/index';
import { parseMovieFilename, findMovieShow, type MovieShowHit } from '../movie_match';
import { db } from '../../db';
import type { ProviderType } from '../../providers/factory';
import type { Episode } from '../types';
import { debugLog, DEBUG } from '../debug';
import { maybeForcedGc } from '../memory_guard';
import { qualityEngine } from '../quality_engine';
import { resolveShowProfileId } from '../cutoff';

const UPGRADES_OFF = 'upgrades are off in this quality profile';
import { probeMediaFile, mediaFromStoredRow, foldProbeToColumns } from '../media_probe';
import { releaseTitlesMatch } from '../release_meta';
import type { ProbeMediaForComparison } from '../media_probe';
import type { Config } from '../../db';
import type { DownloadClient } from './types';
import { isSampleFile } from '../sample_filter';
import { FileReplacement } from './safe_replace';
import { markReleaseFailed } from '../release_failures';
import { extractSubtitleTracks, assessEnglishSubtitles, MAX_SUBTITLE_REJECTIONS_PER_EPISODE, NO_ENGLISH_SUBTITLES_REASON_PREFIX } from '../subtitle_tracks';
import { recordImportReason, getImportReason, clearImportReason, clearAllImportReasons, pruneImportReasons, type ManualImportReasonCode } from '../manual_import_reasons';
import { explainWatchEntry, upgradeReason, cutoffStatus, splitReplaceKept, type WatchEntryExplanation } from '../manual_import_explain';
import type { UpgradeExplanation } from '../quality_engine';

/**
 * Suffixes that mark a file as an in-progress download artifact — ours
 * (`*.part` staging) or any external downloader's (aria2, qBittorrent, …).
 * The watch-folder importer must NEVER touch these: a stalled download looks
 * "size-stable" to waitForStableFile, so without this guard the mover steals
 * partial files mid-download (ripping the target out from under the writer
 * and dropping truncated garbage into the library). Skipped, never deleted.
 */
const INCOMPLETE_SUFFIXES = ['.part', '.tmp', '.partial', '.aria2', '.!qb', '.bc!', '.crdownload'];

/**
 * Torrent/magnet handoff artifacts. When no downloading client (TorBox) is
 * running, an indexer grab "succeeds" by writing the release's magnet link
 * into the blackhole output folder as `{infoHash}.magnet` — which defaults
 * to the very folder this importer watches. Nothing in ShowFlow turns these
 * into media; they exist for an external download client to consume. The
 * importer must never hash, resolve, hold, or list them as importable.
 */
const TORRENT_ARTIFACT_SUFFIXES = ['.torrent', '.magnet'];

/**
 * Content hash for duplicate detection.
 *
 * Full-file SHA-256 was the most expensive thing the importer did on a film
 * drop: a 50GB remux means 50GB of disk → page cache → hasher, minutes of
 * I/O and real memory pressure in a limited pod, all to answer "have I seen
 * this file before?". Sonarr/Radarr solved this with a *partial* hash: file
 * size plus sampled slices. A collision needs identical size AND identical
 * head/middle/tail bytes — for media that means the same file.
 *
 * Files at or under HASH_FULL_LIMIT keep the historical whole-file digest
 * byte-for-byte, so every `processed_files` row written before this existed
 * still dedupes. Only large drops move to the sampled scheme, and the
 * `size:` prefix domain-separates those values from any legacy hash.
 */
export const HASH_CHUNK = 4 * 1024 * 1024; // 4MiB read slice
export const HASH_FULL_LIMIT = 512 * 1024 * 1024; // ≤512MB: whole file
const HASH_SAMPLE_COUNT = 3; // head / middle / tail

export async function hashFileForDedupe(filePath: string): Promise<string> {
  const file = Bun.file(filePath);
  const size = file.size;
  const hasher = new Bun.CryptoHasher('sha256');

  // Regions to read, as [start, end) pairs.
  const regions: Array<[number, number]> = [];
  if (size <= HASH_FULL_LIMIT) {
    regions.push([0, size]);
  } else {
    // Size first: it domains-separates a sampled digest from any historical
    // whole-file hash and makes each slice's position part of the identity.
    hasher.update(`size:${size}:`);
    const window = Math.max(1, Math.min(HASH_CHUNK, Math.floor(size / HASH_SAMPLE_COUNT)));
    const starts = [0, Math.floor((size - window) / 2), size - window];
    for (let i = 0; i < HASH_SAMPLE_COUNT; i++) regions.push([starts[i]!, starts[i]! + window]);
  }

  // Fixed-size slices bound peak memory to one chunk regardless of file
  // size — never rely on the runtime's own stream chunking here.
  for (const [from, to] of regions) {
    for (let off = from; off < to; off += HASH_CHUNK) {
      const end = Math.min(off + HASH_CHUNK, to);
      const buf = await file.slice(off, end).arrayBuffer();
      hasher.update(new Uint8Array(buf));
    }
  }
  return hasher.digest('hex');
}

export function isIncompleteDownloadFile(filename: string): boolean {
  const base = path.basename(filename).toLowerCase();
  return INCOMPLETE_SUFFIXES.some((s) => base.endsWith(s));
}

export function isTorrentArtifact(filename: string): boolean {
  const base = path.basename(filename).toLowerCase();
  return TORRENT_ARTIFACT_SUFFIXES.some((s) => base.endsWith(s));
}

/** An error that is the environment's fault (disk, permissions, DB), not the release's. */
/** A persisted manual-import hold. size/mtimeMs absent = legacy path-only hold. */
interface ManualHold {
  path: string;
  size?: number;
  mtimeMs?: number;
}

export interface WatchFolderListEntry {
  filename: string;
  fullPath: string;
  show?: string;
  showId?: string;
  kind?: 'movie' | 'episode';
  season?: number;
  episodes?: number[];
  existingFile?: string;
  resolved: boolean;
  held?: boolean;
  error?: string;
}

export type WatchFolderFile = WatchFolderListEntry & Partial<WatchEntryExplanation>;

function infraError(message: string): Error {
  return Object.assign(new Error(message), { infra: true });
}

export class BlackholeClient implements DownloadClient {
  name = 'Blackhole';
  private oracle = new Oracle();

  private processingQueue: Set<string> = new Set();
  private pendingQueue: string[] = [];
  private pendingSet: Set<string> = new Set();
  private queueWorkerRunning = false;

  private watchHandle: any = null;
  private watchFolder: string | null = null;

  /**
   * Point this client at the configured watch folder without attaching the
   * OS watcher or running the scan queue. Manual Import operations depend
   * only on the folder path, so they must keep working even when the
   * download watcher process is stopped/crashed — this lets SystemManager
   * build a lightweight standalone client for those ops.
   */
  attachFolderForManualOps(): boolean {
    const folder = this.config.downloadClient?.blackhole?.watchFolder;
    if (!folder?.trim()) return false;
    this.watchFolder = folder.trim();
    return true;
  }

  /** Read-only diagnostic helpers that work inside a shell-less (distroless)
   *  container: the app process reads its own cgroup/proc files. */
  private static readCgroupMemory(): string {
    // cgroup v2: /sys/fs/cgroup/memory.current & memory.max
    try {
      const cur = Number(readFileSync('/sys/fs/cgroup/memory.current', 'utf8'));
      const max = Number(readFileSync('/sys/fs/cgroup/memory.max', 'utf8'));
      return `${(cur / 1048576).toFixed(0)}/${(max / 1048576).toFixed(0)}MB`;
    } catch {
      try {
        // cgroup v1
        const cur = Number(readFileSync('/sys/fs/cgroup/memory/memory.usage_in_bytes', 'utf8'));
        const max = Number(readFileSync('/sys/fs/cgroup/memory/memory.limit_in_bytes', 'utf8'));
        return `${(cur / 1048576).toFixed(0)}/${(max / 1048576).toFixed(0)}MB`;
      } catch {
        return 'n/a';
      }
    }
  }

  private static readVmRss(): string {
    try {
      const status = readFileSync('/proc/self/status', 'utf8');
      return status.match(/VmRSS:\s+(\d+\s+\w+)/)?.[1] ?? 'n/a';
    } catch {
      return 'n/a';
    }
  }

  private static mem(label: string): void {
    if (!DEBUG) return;
    const u = process.memoryUsage();
    const tag = `[${process.pid}] mem(${label}) rss=${(u.rss / 1048576).toFixed(0)}MB heap=${(u.heapUsed / 1048576).toFixed(0)}MB ext=${(u.external / 1048576).toFixed(0)}MB ab=${(u.arrayBuffers / 1048576).toFixed(0)}MB cgroup=${this.readCgroupMemory()} vmrss=${this.readVmRss()}`;
    console.log(tag);
  }

  private static readonly SAFETY_RESCAN_INTERVAL_MS = 3 * 60 * 1000;
  private safetyRescanHandle: ReturnType<typeof setInterval> | null = null;

  private static readonly IGNORED_FILENAMES = new Set([
    '.DS_Store',
    'Thumbs.db',
    'desktop.ini',
    '.localized',
  ]);

  constructor(private config: Config) { }

  private isIgnoredFile(filename: string): boolean {
    const base = path.basename(filename);
    if (BlackholeClient.IGNORED_FILENAMES.has(base)) return true;
    if (base.startsWith('.')) return true;
    // Release samples share the main file's tags and episode number, so
    // letting one through means it "upgrades" over the real episode.
    if (isSampleFile(base)) return true;
    return false;
  }

  // ---- Manual-import holds ----------------------------------------------
  //
  // When auto-processing a watch-folder file fails for a reason that needs
  // human attention (metadata couldn't be resolved, no root-folder profiles
  // configured, no root folder for the show, not an upgrade, collision ...),
  // the file is left in place for the Manual Import page. Without tracking
  // that, the 3-minute safety rescan keeps re-queuing the same file and
  // re-logging the identical error on every pass.
  //
  // Held files are skipped by scan/watch events until the user force-imports
  // them (success clears the hold) or clears it via a watch-folder rescan.
  // The set is persisted so a pod restart doesn't spam the same errors once.
  //
  // Each hold is keyed by path + size + mtime: when a different file lands
  // under the same name (a re-download, a replaced release) the hold no
  // longer matches, is dropped, and the new file is evaluated from scratch.
  // Legacy entries (bare path strings) stay sticky by path alone.
  private static readonly MANUAL_HOLDS_KEY = 'blackhole.manual_holds';

  private readManualHolds(): ManualHold[] {
    const raw = db.getSetting(BlackholeClient.MANUAL_HOLDS_KEY);
    if (!raw) return [];
    try {
      const arr = typeof raw === 'string' ? JSON.parse(raw) : raw;
      if (!Array.isArray(arr)) return [];
      const out: ManualHold[] = [];
      for (const h of arr) {
        if (typeof h === 'string') out.push({ path: h });
        else if (h && typeof h === 'object' && typeof h.path === 'string') {
          out.push({
            path: h.path,
            size: typeof h.size === 'number' ? h.size : undefined,
            mtimeMs: typeof h.mtimeMs === 'number' ? h.mtimeMs : undefined,
          });
        }
      }
      return out;
    } catch {
      return [];
    }
  }

  private writeManualHolds(holds: ManualHold[]) {
    if (holds.length === 0) db.removeSetting(BlackholeClient.MANUAL_HOLDS_KEY);
    else db.setSetting(BlackholeClient.MANUAL_HOLDS_KEY, holds);
  }

  private static fileSignature(fullPath: string): { size: number; mtimeMs: number } | null {
    try {
      const st = statSync(fullPath);
      return { size: st.size, mtimeMs: Math.floor(st.mtimeMs) };
    } catch {
      return null;
    }
  }

  /**
   * True when `fullPath` is held and the file on disk is still the one that
   * was held. A hold whose size/mtime no longer match is released here so
   * the changed file gets re-evaluated.
   */
  isHeldForManual(fullPath: string): boolean {
    const hold = this.readManualHolds().find(h => h.path === fullPath);
    if (!hold) return false;
    if (hold.size == null || hold.mtimeMs == null) return true;
    const sig = BlackholeClient.fileSignature(fullPath);
    // File gone: nothing to re-evaluate; the listing prunes it.
    if (!sig) return true;
    if (sig.size === hold.size && sig.mtimeMs === hold.mtimeMs) return true;
    debugLog('Manual-import hold no longer matches the file on disk (size/mtime changed); re-evaluating', { fullPath, hold, now: sig });
    this.releaseManualHold(fullPath);
    return false;
  }

  holdForManual(fullPath: string) {
    const sig = BlackholeClient.fileSignature(fullPath);
    const holds = this.readManualHolds().filter(h => h.path !== fullPath);
    holds.push({ path: fullPath, ...(sig ?? {}) });
    this.writeManualHolds(holds);
    debugLog('Held watch-folder file for manual import', { fullPath, ...(sig ?? {}) });
  }

  /**
   * Whether `hash` was already imported *into this show*. Deduping by content
   * hash alone made a mis-import permanent: the same release landed in the
   * wrong show (e.g. a revival matched the original series), and every later
   * attempt to put it in the right show was skipped as a duplicate, so the
   * episode stayed missing and auto-grab re-downloaded it forever.
   *
   * A processed row with no recorded destination is still treated as a
   * duplicate (it predates destination tracking, so there is nothing to
   * compare).
   */
  private isDuplicateForShow(hash: string, rootFolder: string): boolean {
    const previous = db.getProcessedFile(hash);
    if (!previous) return false;
    if (!previous.final_path) return true;
    const rel = path.relative(rootFolder, previous.final_path);
    return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
  }

  /** Sticky duplicate skip: the hold stops the 3-minute rescan re-hashing it. */
  private declineDuplicate(fullPath: string, filename: string): false {
    console.log(`[${this.name}] Skipping duplicate: ${filename}`);
    db.logEvent({ type: 'skip', entityType: 'file', message: `Skipped duplicate: ${filename}` });
    this.declineReason(fullPath, 'DUPLICATE', 'This exact file (same content hash) was already imported into this show, so it was skipped. Delete it, or Force Import to import it again.');
    this.holdForManual(fullPath);
    return false;
  }

  releaseManualHold(fullPath: string) {
    clearImportReason(fullPath);
    const holds = this.readManualHolds();
    if (holds.some(h => h.path === fullPath)) {
      this.writeManualHolds(holds.filter(h => h.path !== fullPath));
      debugLog('Released manual-import hold (file imported or removed)', { fullPath });
    }
  }

  clearManualHolds(): number {
    const count = this.readManualHolds().length;
    clearAllImportReasons();
    db.removeSetting(BlackholeClient.MANUAL_HOLDS_KEY);
    return count;
  }

  async start() {
    const folder = this.config.downloadClient?.blackhole?.watchFolder;

    if (!folder) {
      console.log(`[${this.name}] No watch folder configured. Skipping.`);
      return;
    }

    this.watchFolder = folder;

    console.log(`[${this.name}] Watching folder: ${folder}`);
    if (this.config.dryRun) {
      console.log(`[${this.name}] Dry-run mode: files will be resolved but NOT moved.`);
    }

    await this.scanExistingFiles(folder);

    try {
      this.watchHandle = watch(folder, (eventType, filename) => {
        if (eventType === 'rename' && filename) {
          this.enqueue(folder, filename);
        }
      });
      // An unhandled 'error' event on the FSWatcher is fatal to the process
      // (e.g. when the watch folder is unmounted or loses write access
      // mid-run, macOS fires an async 'error'). Surface it as a logged event
      // instead of letting Bun die.
      this.watchHandle.on('error', (err: Error) => {
        const message = err?.message ?? String(err);
        console.error(`[${this.name}] Watch error on "${folder}": ${message}`);
        db.logEvent({
          type: 'error',
          entityType: 'system',
          message: `Watch folder "${folder}" became unavailable: ${message}`,
        });
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.error(`[${this.name}] Failed to watch watch folder "${folder}": ${message}`);
      db.logEvent({
        type: 'error',
        entityType: 'system',
        message: `Watch folder "${folder}" is missing or not writable: ${message}`,
      });
    }

    this.safetyRescanHandle = setInterval(() => {
      if (this.watchFolder) {
        this.scanExistingFiles(this.watchFolder, { silent: true }).catch(() => {});
      }
    }, BlackholeClient.SAFETY_RESCAN_INTERVAL_MS);
  }

  async stop() {
    if (this.watchHandle) {
      this.watchHandle.close();
      this.watchHandle = null;
    }
    if (this.safetyRescanHandle) {
      clearInterval(this.safetyRescanHandle);
      this.safetyRescanHandle = null;
    }
    this.watchFolder = null;
  }

  async scanExistingFiles(folder: string, opts: { silent?: boolean } = {}) {
    try {
      if (!opts.silent) {
        console.log(`[${this.name}] Scanning existing files in: ${folder}`);
        db.logEvent({ type: 'scan', entityType: 'system', message: `Starting scan of watch folder: ${folder}` });
      }

      const files = await readdir(folder);
      let queuedCount = 0;
      let skippedCount = 0;

      for (const filename of files) {
        if (this.isIgnoredFile(filename)) {
          skippedCount++;
          continue;
        }

        const fullPath = path.join(folder, filename);
        if (this.pendingSet.has(fullPath) || this.processingQueue.has(fullPath)) {
          continue;
        }

        if (this.isHeldForManual(fullPath)) {
          skippedCount++;
          continue;
        }

        if (isTorrentArtifact(filename)) {
          skippedCount++;
          continue;
        }

        this.enqueue(folder, filename);
        queuedCount++;
      }

      if (!opts.silent || queuedCount > 0) {
        console.log(`[${this.name}] Scan complete. Queued ${queuedCount} file(s), skipped ${skippedCount}.`);
        db.logEvent({
          type: 'scan',
          entityType: 'system',
          message: `Watch folder scan complete: ${queuedCount} queued, ${skippedCount} skipped`
        });
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error(`[${this.name}] Error scanning existing files:`, error);
      db.logEvent({ type: 'error', entityType: 'system', message: `Watch folder scan failed: ${message}` });
    }
  }

  private enqueue(folder: string, filename: string) {
    const fullPath = path.join(folder, filename);

    // In-progress download artifact — leave it alone (see helper above).
    if (isIncompleteDownloadFile(filename)) {
      debugLog(`Skipping in-progress download artifact: ${filename}`);
      return;
    }

    // Torrent/magnet handoff artifact — not media, nothing here downloads it.
    if (isTorrentArtifact(filename)) {
      debugLog(`Skipping torrent/magnet handoff artifact: ${filename}`);
      return;
    }

    if (this.pendingSet.has(fullPath) || this.processingQueue.has(fullPath)) {
      return;
    }

    if (this.isHeldForManual(fullPath)) {
      return;
    }

    this.pendingSet.add(fullPath);
    this.pendingQueue.push(filename);

    void this.runQueue(folder);
  }

  private async runQueue(folder: string) {
    if (this.queueWorkerRunning) return;
    this.queueWorkerRunning = true;

    try {
      while (this.pendingQueue.length > 0) {
        const filename = this.pendingQueue.shift()!;
        const fullPath = path.join(folder, filename);
        this.pendingSet.delete(fullPath);

        BlackholeClient.mem('before handle: ' + filename.slice(0, 40));
        await this.handleFile(folder, filename);
        BlackholeClient.mem('after handle: ' + filename.slice(0, 40));
        maybeForcedGc();
      }
    } finally {
      this.queueWorkerRunning = false;
    }
  }

  getWatchFolder(): string | null {
    return this.watchFolder;
  }

  /** Record why the importer left `fullPath` in the watch folder (shown on Manual Import). */
  private declineReason(fullPath: string, code: ManualImportReasonCode, message: string, extra: { incomingScore?: number; existingScore?: number; existingFilename?: string } = {}) {
    let size: number | null = null;
    try { size = Bun.file(fullPath).size; } catch {}
    recordImportReason(fullPath, { code, message, size, ...extra });
  }

  /** Record a not-an-upgrade style decline with both scores. */
  private declineUpgrade(fullPath: string, expl: UpgradeExplanation, profileId: string, existingFilename: string, extraNote = '') {
    const u = upgradeReason(expl, expl.verdict === 'upgrades_off' ? null : cutoffStatus(profileId, expl.existing), existingFilename);
    this.declineReason(fullPath, u.code, u.detail + extraNote, {
      incomingScore: expl.newcomer.totalScore,
      existingScore: expl.existing.totalScore,
      existingFilename,
    });
  }

  getProcessingFiles(): string[] {
    const active = Array.from(this.processingQueue).map(p => path.basename(p));
    return [...active, ...this.pendingQueue];
  }

  /** Resolve one watch-folder filename against the library (no provider calls). */
  private async resolveListEntry(filename: string, fullPath: string): Promise<WatchFolderListEntry> {
    const entry: WatchFolderListEntry = { filename, fullPath, resolved: false, held: this.isHeldForManual(fullPath) };

    // Movie first: the oracle is episode-only, so a film filename either
    // 404s through every provider or (worse) grabs a same-titled series'
    // episode list and reports a bogus S/E. A movie match resolves
    // instantly against the library with no network round-trip.
    const movieHit = this.matchMovieFile(filename);
    if (movieHit) {
      entry.kind = 'movie';
      entry.show = movieHit.showTitle;
      entry.showId = movieHit.showId;
      entry.resolved = true;
      const movieFile = db.getMovieFile(movieHit.showId);
      if (movieFile?.file_path) entry.existingFile = path.basename(movieFile.file_path);
      return entry;
    }

    try {
      const result = await this.oracle.resolveForList(
        filename,
        this.config.defaultProvider as any,
        this.config as any,
      );
      maybeForcedGc();
      BlackholeClient.mem('manual list resolve ' + filename.slice(0, 40));
      if (result) {
        entry.kind = 'episode';
        entry.show = result.show.title;
        // The UI feeds showId straight into /api/shows/:id/seasons and
        // into the force-import grab hint, both of which key on the
        // internal library id — the oracle's Show.id is the *provider*
        // id, so translate it here or every picker silently 404s.
        const existingShow = db.getShowByProvider(result.show.provider, result.show.id);
        entry.showId = existingShow?.id ?? result.show.id;
        entry.season = result.season;
        entry.episodes = result.episodes;
        entry.resolved = true;

        if (existingShow && entry.season != null && entry.episodes?.length) {
          const existingEp = db.getEpisode(existingShow.id, entry.season, entry.episodes[0]!);
          if (existingEp?.file_path) {
            entry.existingFile = path.basename(existingEp.file_path);
          }
        }
      } else {
        const diag = this.oracle.getDiagnostics();
        // A filename that looks like a film but didn't match the library
        // needs a different hint than "add the show" — the user usually
        // HAS the title and just hasn't added the movie entry yet.
        const film = parseMovieFilename(filename);
        if (film && !diag.parsed?.episodes?.length && diag.parsed?.season == null) {
          entry.error = `No library movie for "${film.title}${film.year ? ` (${film.year})` : ''}" — add the film, or Match Show to pick one`;
        } else if (!diag.parsed?.show) {
          entry.error = "Could not parse show name or episode numbers from filename";
        } else {
          entry.error = `Could not match "${diag.parsed.show}" against existing library shows`;
        }
      }
    } catch (e) {
      entry.error = e instanceof Error ? e.message : String(e);
    }

    return entry;
  }

  async listWatchFolderFiles(): Promise<WatchFolderFile[]> {
    const folder = this.watchFolder;
    if (!folder) return [];

    const results: WatchFolderFile[] = [];

    try {
      const files = await readdir(folder);
      for (const filename of files) {
        if (this.isIgnoredFile(filename)) continue;
        if (isTorrentArtifact(filename)) continue;
        const fullPath = path.join(folder, filename);
        results.push(await this.resolveListEntry(filename, fullPath));
      }
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      console.error(`[${this.name}] Error listing watch folder:`, message);
    }

    // Why each file is still here + incoming vs existing comparison. One
    // probe budget per listing keeps a big folder from stalling the endpoint;
    // probes are cached by path/size/mtime so the next listing is cheap.
    const budget = { left: 25 };
    for (const entry of results) {
      try {
        Object.assign(entry, await explainWatchEntry(entry, budget));
      } catch (e) {
        debugLog('Manual import explain failed', { filename: entry.filename, error: e instanceof Error ? e.message : String(e) });
      }
    }
    pruneImportReasons(new Set(results.map((r) => r.fullPath)));

    return results;
  }

  /**
   * Re-evaluate ONE watch-folder file with an explicit Manual Import match
   * (library show and/or season/episode override). This is what Match Show
   * calls so the row immediately reflects any existing library file and the
   * current upgrade verdict instead of the stale UNMATCHED reason recorded
   * before the user picked the show.
   */
  async inspectWatchFile(
    filename: string,
    overrides: { showId?: string; season?: number; episodes?: number[] } = {},
  ): Promise<WatchFolderFile | null> {
    const folder = this.watchFolder;
    if (!folder || !filename || filename !== path.basename(filename)) return null;
    if (this.isIgnoredFile(filename)) return null;
    const fullPath = path.join(folder, filename);
    try {
      const st = await stat(fullPath);
      if (!st.isFile()) return null;
    } catch {
      return null;
    }

    const hasEpisodeOverride = overrides.season != null || (overrides.episodes?.length ?? 0) > 0;
    const hasOverride = Boolean(overrides.showId) || hasEpisodeOverride;
    let entry: WatchFolderListEntry;

    if (overrides.showId) {
      const show = db.getShow(overrides.showId);
      if (!show) return null;
      const isMovie = (show.series_type ?? 'standard') === 'movie';
      entry = {
        filename,
        fullPath,
        kind: isMovie ? 'movie' : 'episode',
        show: show.title,
        showId: show.id,
        resolved: true,
        held: this.isHeldForManual(fullPath),
      };
      if (isMovie) {
        const movieFile = db.getMovieFile(show.id);
        if (movieFile?.file_path) entry.existingFile = path.basename(movieFile.file_path);
      } else {
        const parsed = new FilenameParser().parse(filename);
        const season = overrides.season ?? parsed?.season;
        const episodes = overrides.episodes?.length ? overrides.episodes : (parsed?.episodes ?? []);
        if (season != null) entry.season = season;
        if (episodes.length > 0) entry.episodes = episodes;
        if (season != null && episodes.length > 0) {
          const existingEp = db.getEpisode(show.id, season, episodes[0]!);
          if (existingEp?.file_path) entry.existingFile = path.basename(existingEp.file_path);
        }
      }
    } else {
      entry = await this.resolveListEntry(filename, fullPath);
      if (entry.resolved && entry.kind !== 'movie' && hasEpisodeOverride) {
        if (overrides.season != null) entry.season = overrides.season;
        if (overrides.episodes?.length) entry.episodes = overrides.episodes;
        delete entry.existingFile;
        if (entry.showId && entry.season != null && entry.episodes?.length) {
          const existingEp = db.getEpisode(entry.showId, entry.season, entry.episodes[0]!);
          if (existingEp?.file_path) entry.existingFile = path.basename(existingEp.file_path);
        }
      }
    }

    try {
      Object.assign(
        entry,
        await explainWatchEntry(entry, { left: 25 }, { ignoreRecordedReason: hasOverride }),
      );
    } catch (e) {
      debugLog('Manual import explain failed', { filename, error: e instanceof Error ? e.message : String(e) });
    }
    return entry;
  }

  async countWatchFolderFiles(): Promise<number> {
    const folder = this.watchFolder;
    if (!folder) return 0;
    try {
      const files = await readdir(folder);
      return files.filter(f => !this.isIgnoredFile(f) && !isIncompleteDownloadFile(f) && !isTorrentArtifact(f)).length;
    } catch {
      return 0;
    }
  }

  async deleteFile(filename: string): Promise<{ ok: boolean; message: string }> {
    const folder = this.watchFolder;
    if (!folder) {
      return { ok: false, message: 'Watch folder is not configured.' };
    }
    const fullPath = path.join(folder, filename);
    try {
      await unlink(fullPath);
      this.releaseManualHold(fullPath);
      console.log(`[${this.name}] Deleted ${filename} from watch folder.`);
      db.logEvent({ type: 'delete', entityType: 'file', message: `Deleted ${filename} from watch folder` });
      return { ok: true, message: `Deleted "${filename}"` };
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      return { ok: false, message: `Failed to delete "${filename}": ${message}` };
    }
  }

  async forceImport(
    filename: string,
    showId?: string,
    overrides?: { season?: number; episodes?: number[] },
  ): Promise<{ ok: boolean; message: string }> {
    const folder = this.watchFolder;
    if (!folder) {
      return { ok: false, message: 'Watch folder is not configured.' };
    }

    const fullPath = path.join(folder, filename);
    try {
      await stat(fullPath);
    } catch {
      return { ok: false, message: `File "${filename}" no longer exists in the watch folder.` };
    }

    if (isTorrentArtifact(filename)) {
      return { ok: false, message: `"${filename}" is a torrent/magnet handoff artifact, not a media file. Remove it or let your download client pick it up.` };
    }

    try {
      const imported = await this.handleFile(folder, filename, { force: true, showId, overrides });
      if (!imported) {
        // handleFile declined without throwing: never report that as success.
        let size: number | null = null;
        try { size = Bun.file(fullPath).size; } catch {}
        const why = getImportReason(fullPath, size)?.message ?? 'the file was not moved into the library';
        return { ok: false, message: `Failed to import "${filename}": ${why}` };
      }
      return { ok: true, message: `Imported "${filename}"` };
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      return { ok: false, message: `Failed to import "${filename}": ${message}` };
    }
  }

  /**
   * Library movie match for a watch-folder filename (#33). Returns a hit
   * only when the name carries NO real season/episode markers (episode files
   * must keep flowing to the oracle) and parses to a title matching a
   * library movie show.
   *
   * "Real" excludes the case that made bare film drops fail: the parser reads
   * the release YEAR (Thor.2011… → absoluteNumbers [2011]) as an absolute
   * episode number. A year-shaped 4-digit number that equals the movie's own
   * parsed year is not an episode marker, so we still take the movie path.
   */
  private matchMovieFile(filename: string): MovieShowHit | null {
    const parsed = new FilenameParser().parse(filename);
    const movie = parseMovieFilename(filename);
    if (parsed && (parsed.season !== undefined || (parsed.episodes?.length ?? 0) > 0)) {
      return null;
    }
    const abs = parsed?.absoluteNumbers ?? [];
    if (abs.length > 0) {
      // Absolute numbers that are NOT just the film's release year mean a
      // genuine absolute-numbered episode (anime) — leave it to the oracle.
      const onlyYear = abs.length === 1 && movie?.year != null && abs[0] === movie.year;
      if (!onlyYear) return null;
    }
    if (!movie) return null;
    return findMovieShow(movie.title, movie.year);
  }

  /**
   * Full movie import: upgrade-gated move into `Title (Year)/Title (Year).ext`
   * under the show's root, provenance on the (0,0) sentinel, pipeline event.
   * Mirrors the episode tail below without the seasons/episodes machinery.
   */
  private async importMovieFile(
    filename: string,
    fullPath: string,
    hash: string,
    hit: MovieShowHit,
    opts?: { force?: boolean; showId?: string; overrides?: { season?: number; episodes?: number[] } },
  ): Promise<boolean> {
    const showId = hit.showId;
    const show = db.getShow(showId);
    if (!show) {
      debugLog(`Movie import: show ${showId} vanished, holding ${filename}`);
      this.declineReason(fullPath, 'UNMATCHED', `The matched movie (${showId}) no longer exists in the library. Use Match Show to pick one.`);
      if (opts?.force) throw new Error(`Movie show ${showId} no longer exists in the library.`);
      this.holdForManual(fullPath);
      return false;
    }
    db.logPipelineEvent({
      showId, stage: 'IMPORTING', eventType: 'import_started',
      message: `Processing "${filename}" for movie "${show.title}"`,
      releaseTitle: filename,
    });

    const rootFolder = db.getShowRootFolder(showId);
    if (!rootFolder) {
      const message = `No root folder configured for movie "${show.title}". File ${filename} skipped.`;
      console.error(`[${this.name}] ${message}`);
      db.logEvent({ type: 'error', entityType: 'file', message });
      db.logPipelineEvent({ showId, stage: 'FAILED', eventType: 'import_failed', message, releaseTitle: filename });
      this.declineReason(fullPath, 'NO_ROOT_FOLDER', `No root folder is configured for movie "${show.title}". Assign a show profile with a root folder.`);
      if (opts?.force) throw new Error(message);
      this.holdForManual(fullPath);
      return false;
    }

    const base = sanitizeTitle(`${show.title}${show.year ? ` (${show.year})` : ''}`);
    const ext = path.extname(filename) || '.mkv';
    const finalPath = path.join(rootFolder, base, `${base}${ext}`);

    if (!opts?.force) {
      if (this.isDuplicateForShow(hash, rootFolder)) return this.declineDuplicate(fullPath, filename);
      if (db.isProcessed(hash)) {
        console.log(`[${this.name}] Importing ${filename} for "${show.title}": the same content was imported into a different show before.`);
      }
    }

    if (this.config.dryRun) {
      console.log(`[${this.name}] [dry-run] Would move ${filename} -> ${finalPath}`);
      db.logEvent({ type: 'dryrun', entityType: 'file', message: `[dry-run] Would import ${filename} for movie "${show.title}"` });
      if (opts?.force) throw new Error(`Dry-run mode is on: would import to ${finalPath}, nothing was moved.`);
      return false;
    }

    // Old file(s) are only retired AFTER the new one is safely in place and
    // the DB points at it (see safe_replace.ts) — never deleted up front.
    const replacePaths: string[] = [];
    const existing = db.getMovieFile(showId);
    if (existing) {
      const existingFilename = path.basename(existing.file_path);
      const profileId = resolveShowProfileId(db, show) || 'standard';
      if (opts?.force) {
        console.log(`[${this.name}] Force-importing ${filename} (skipping upgrade check over ${existingFilename}).`);
        replacePaths.push(existing.file_path);
      } else {
        let existingProbe: ProbeMediaForComparison | null = null;
        if (existing.container) {
          existingProbe = mediaFromStoredRow(existing);
        } else if (existing.file_path && (await Bun.file(existing.file_path).exists())) {
          existingProbe = await probeMediaFile(existing.file_path);
        }
        let incomingProbe: ProbeMediaForComparison | null = null;
        if (await Bun.file(fullPath).exists()) incomingProbe = await probeMediaFile(fullPath, { skipComputeDuration: true });
        const grab = db.findMostRecentGrabForShow(showId, 30);
        const incomingTitle = grab && releaseTitlesMatch(grab.release_title ?? '', filename) ? grab.release_title : null;
        const expl = qualityEngine.explainUpgrade(existingProbe, existingFilename, filename, profileId, existing.release_title || existing.original_name, { probe: incomingProbe, releaseName: incomingTitle });
        if (!expl.isUpgrade) {
          this.declineUpgrade(fullPath, expl, profileId, existingFilename);
          console.log(`[${this.name}] New file ${filename} is not an upgrade over ${existingFilename}. Skipping. File remains in watch folder for manual review.`);
          db.logEvent({ type: 'skip', entityType: 'file', message: `${filename} is not an upgrade over existing ${existingFilename}. Skipping.` });
          db.logPipelineEvent({
            showId, stage: 'GRABBED', eventType: 'import_skipped', reasonCode: 'NOT_AN_UPGRADE',
            message: qualityEngine.upgradesAllowed(profileId)
              ? `"${filename}" is not an upgrade over existing "${existingFilename}"`
              : `"${filename}" not imported over existing "${existingFilename}": ${UPGRADES_OFF}`,
            releaseTitle: filename,
          });
          this.holdForManual(fullPath);
          return false;
        }
        console.log(`[${this.name}] New file ${filename} is an upgrade over ${existingFilename}. Replacing.`);
        db.logEvent({ type: 'upgrade', entityType: 'file', message: `Upgrading ${existingFilename} to ${filename} for movie "${show.title}"` });
        replacePaths.push(existing.file_path);
      }
    }

    try {
      await mkdir(path.dirname(finalPath), { recursive: true });
    } catch (mkdirErr: any) {
      const code = mkdirErr?.code ? ` (${mkdirErr.code})` : '';
      throw infraError(`Could not create destination directory ${path.dirname(finalPath)}${code}.`);
    }
    let replacement: FileReplacement | null;
    try {
      replacement = await this.beginReplace(fullPath, finalPath, replacePaths);
    } catch (moveErr: any) {
      throw infraError(`Failed to move ${fullPath} -> ${finalPath}: ${moveErr instanceof Error ? moveErr.message : moveErr}. Existing file left in place.`);
    }
    if (replacement === null) {
      const message = `Destination already exists for movie "${show.title}" (${finalPath}). Nothing imported.`;
      console.warn(`[${this.name}] ${message}`);
      this.declineReason(fullPath, 'COLLISION', `A file already exists at the destination (${finalPath}) and the collision setting is "skip". Force Import, or change On collision in settings.`);
      if (opts?.force) throw new Error(message);
      this.holdForManual(fullPath);
      return false;
    }
    const movedTo = replacement.finalPath;

    // Everything between placing the file and committing the DB rows is
    // rolled back on ANY failure (probe, stat, DB), so a partial import never
    // leaves the old library file stranded as a hidden backup.
    let grab: ReturnType<typeof db.findMostRecentGrabForShow> = null;
    let attributable = false;
    try {
      const mediaProbe = await probeMediaFile(movedTo);
      let fileSize: number | null = null;
      try { fileSize = (await stat(movedTo)).size; } catch {}
      grab = db.findMostRecentGrabForShow(showId, 30);
      // Only credit the grab as this file's provenance when the landed release
      // name actually matches it. Otherwise the most recent grab for the show
      // (possibly an unrelated release) would be mis-stamped onto whatever file
      // landed — e.g. a FraMeSToR REMUX grab shown over a DirtyHippie RIFE file.
      attributable = !!grab && releaseTitlesMatch(grab.release_title ?? '', filename);
      db.db.transaction(() => {
        db.logProcessedFile(hash, fullPath, movedTo);
        db.recordMovieFile({
          showId,
          filePath: movedTo,
          originalName: filename,
          fileSize,
          sourceKind: attributable ? 'release' : 'import',
          releaseTitle: attributable ? grab!.release_title : null,
          indexerName: attributable ? grab!.indexer_name : null,
          publishDate: attributable ? grab!.publish_date : null,
          media: foldProbeToColumns(mediaProbe, filename),
        });
      })();
    } catch (dbErr) {
      await replacement.rollback();
      throw infraError(`Import of movie "${show.title}" failed after placing the file; restored the previous file: ${dbErr instanceof Error ? dbErr.message : dbErr}`);
    }
    await replacement.finalize();
    if (attributable) {
      try { db.markGrabStatus(grab!.id, 'imported'); } catch {}
    }
    this.releaseManualHold(fullPath);

    console.log(`[${this.name}] Moved ${filename} -> ${movedTo} (movie "${show.title}")`);
    db.logEvent({
      type: 'grab', entityType: 'episode', entityId: showId,
      message: `Imported ${filename} for movie "${show.title}"`,
      metadata: { movedTo, replaced: replacement.replacedPaths },
    });
    db.logPipelineEvent({
      showId, stage: 'AVAILABLE', eventType: 'import_completed',
      message: `Imported "${filename}" for movie "${show.title}"`,
      releaseTitle: filename,
      metadata: { filePath: movedTo },
    });
    return true;
  }

  /**
   * Process one watch-folder file. Resolves true only when the file was
   * actually moved into the library and recorded. In force mode (Manual
   * Import) every failure is thrown so the caller reports the real error
   * instead of "Imported".
   */
  private async handleFile(
    folder: string,
    filename: string,
    opts?: {
      force?: boolean;
      showId?: string;
      overrides?: { season?: number; episodes?: number[] };
    },
  ): Promise<boolean> {
    const fullPath = path.join(folder, filename);

    if (this.isIgnoredFile(filename)) {
      debugLog(`Ignoring junk file: ${filename}`);
      try {
        await unlink(fullPath);
      } catch {
      }
      return false;
    }

    // In-progress download artifact: skip WITHOUT deleting — the writer
    // still owns it. (Placed after the junk branch, before queue tracking.)
    if (!opts?.force && isIncompleteDownloadFile(filename)) {
      debugLog(`Skipping in-progress download artifact: ${filename}`);
      return false;
    }

    // Torrent/magnet handoff artifact: never import, never delete — an
    // external download client (or the user) owns it. Unconditional: even a
    // force-import must not move a .magnet into the library as "media".
    if (isTorrentArtifact(filename)) {
      debugLog(`Skipping torrent/magnet handoff artifact: ${filename}`);
      if (opts?.force) throw new Error('This is a torrent/magnet handoff artifact, not a media file.');
      return false;
    }

    try {
      await stat(fullPath);
    } catch {
      debugLog('Ignoring rename event for a file that no longer exists (likely our own move-out, or an external delete)', { filename, fullPath });
      if (opts?.force) throw new Error('The file no longer exists in the watch folder.');
      return false;
    }

    if (this.processingQueue.has(fullPath)) {
      if (opts?.force) throw new Error('The file is already being imported; check again in a moment.');
      return false;
    }
    this.processingQueue.add(fullPath);

    // Set once the file is resolved to a show/episodes, so a failure after
    // that point can be pinned on the grab that produced it.
    let failCtx: { showId: string; episodes: Array<{ season: number; episode: number }> } | null = null;
    try {
      const stable = await this.waitForStableFile(fullPath);
      if (!stable) {
        db.logEvent({ type: 'error', entityType: 'file', message: `File ${filename} failed to stabilize for processing` });
        this.declineReason(fullPath, 'IMPORT_ERROR', 'The file kept changing size for 5 minutes, so it was treated as still downloading and skipped.');
        if (opts?.force) throw new Error('The file kept changing size for 5 minutes (still downloading?).');
        return false;
      }

      console.log(`[${this.name}] Processing file: ${filename}`);
      debugLog('Processing file', { filename, fullPath });

      const hash = await this.hashFile(fullPath);
      BlackholeClient.mem('after hash ' + filename.slice(0, 30));
      maybeForcedGc();
      if (opts?.force && db.isProcessed(hash)) {
        // The processed_files row is only rewritten (upsert) inside the
        // import transaction, so a failed force import keeps the old dedupe
        // record instead of losing it up front.
        console.log(`[${this.name}] Force-importing ${filename} (overriding duplicate check).`);
      }
      // A non-forced duplicate is judged later, once the destination show is
      // known: the same bytes imported into a *different* show are not a
      // duplicate (that is how a mis-import gets corrected).

      // ---- Movie fast-path (#33) -------------------------------------
      // The oracle is episode-only: a film filename resolves to nothing and
      // would burn a full provider round-trip (and its 404 spam) before
      // landing in holdForManual. When the filename carries no
      // season/episode markers, try the library movie matcher FIRST and
      // import the film; anything unmatched falls through to the normal
      // episode path below.
      if (opts?.showId) {
        // Manual import with an explicit pick: honour it. A movie show gets
        // the film importer (no S/E machinery); series picks continue on the
        // oracle path so season/episode overrides keep working.
        const picked = db.getShow(opts.showId);
        if (picked && (picked.series_type ?? 'standard') === 'movie') {
          return await this.importMovieFile(filename, fullPath, hash, {
            showId: picked.id,
            showTitle: picked.title,
            showYear: picked.year ?? null,
          }, opts);
        }
      } else {
        const movieHit = this.matchMovieFile(filename);
        if (movieHit) {
          return await this.importMovieFile(filename, fullPath, hash, movieHit, opts);
        }
      }

      const result = await this.oracle.resolveWithGrabHint(
        filename,
        this.config.defaultProvider as ProviderType,
        this.config,
        opts?.showId,
      );
      BlackholeClient.mem('after oracle ' + filename.slice(0, 30));
      maybeForcedGc();

      debugLog('Oracle resolve result', { filename, result });
      if (!result) {
        const diagnostics = this.oracle.getDiagnostics();
        const parsed = diagnostics.parsed;

        const matchedAttempt = diagnostics.providerAttempts.find(a => a.matchedTitle);

        let errorMessage = '';
        if (matchedAttempt) {
          errorMessage = `Found show "${matchedAttempt.matchedTitle}" on ${matchedAttempt.provider}, but could not resolve the requested episode.`;
        } else if (parsed?.show) {
          errorMessage = `Could not find show "${parsed.show}" on any configured provider.`;
        } else {
          errorMessage = `Could not parse show name from filename "${filename}" and no grab hint matched.`;
        }

        console.error(`[${this.name}] Could not resolve metadata for ${filename}`);
        console.error(`[${this.name}] Reason: ${errorMessage}`);
        console.error(`[${this.name}] Parsed filename:`, parsed ?? '(parsing failed - no show/season/episode extracted)');

        if (parsed?.show) {
          for (const attempt of diagnostics.providerAttempts) {
            if (attempt.matchedTitle) {
              const errs = attempt.episodeErrors.length > 0
                ? attempt.episodeErrors.join('; ')
                : '(no episode data returned)';
              console.error(`[${this.name}]   ${attempt.provider}: matched "${attempt.matchedTitle}" but episode lookup failed - ${errs}`);
            } else if (attempt.candidateCount === 0) {
              console.error(`[${this.name}]   ${attempt.provider}: no results for "${attempt.strategies.join('", "')}"`);
            } else {
              const names = attempt.candidates.map(c => c.title).join(', ');
              console.error(`[${this.name}]   ${attempt.provider}: ${attempt.candidateCount} result(s), none matched confidently. Closest: ${names}`);
            }
          }
        }

        console.error(`[${this.name}] Parse details:`, {
          filename,
          folder,
          provider: this.config.defaultProvider,
          timestamp: new Date().toISOString()
        });

    if (!matchedAttempt && parsed?.show) {
      const bestAttempt = diagnostics.providerAttempts.find(a => a.candidateCount > 0);
      if (bestAttempt) {
        const similarShows = bestAttempt.candidates.slice(0, 3).map(s => s.title).join(', ');
        errorMessage += ` Closest matches on ${bestAttempt.provider}: ${similarShows}.`;
      } else {
        errorMessage += ` No matching shows found on tmdb, tvdb, or anilist.`;
      }
    }

    // The movie fast-path already ran and found no library film by that
    // title — say so, because "search the TV providers for Thor" is a dead
    // end for a file that is obviously a movie drop.
    if (!opts?.showId) {
      const film = parseMovieFilename(filename);
      const noEpisodeMarkers = parsed?.season == null && !(parsed?.episodes?.length ?? 0);
      if (film && noEpisodeMarkers && !findMovieShow(film.title, film.year)) {
        errorMessage += ` "${film.title}${film.year ? ` (${film.year})` : ''}" looks like a movie: add it to the library first, or force-import it onto a movie entry.`;
      }
    }

    const fullMessage = `Metadata resolution failed for ${filename}: ${errorMessage}`;

    db.logEvent({
      type: 'error',
      entityType: 'file',
      message: fullMessage,
    });

    // Force-import: throw (re-thrown by the catch below) so forceImport
    // returns the real error instead of "Imported".
    this.declineReason(fullPath, !parsed?.show && !matchedAttempt ? 'PARSE_FAILED' : 'UNMATCHED', errorMessage);
    if (opts?.force) {
      throw new Error(errorMessage);
    }
    this.holdForManual(fullPath);
    return false;
      }

    const { show, episodes } = result;

    // ---- Manual season/episode override --------------------------------
    // let users override the parsed season/episode numbers when automatic
    // resolution picked the wrong ones or when the metadata provider lookup
    // failed but the user knows the correct mapping.
    if (opts?.overrides) {
      const parsedData = result.parsed as ParsedFilename | undefined;

      const season = opts.overrides.season ??
        parsedData?.season ??
        episodes[0]?.season;

      const episodeNumbers = opts.overrides.episodes && opts.overrides.episodes.length > 0
        ? opts.overrides.episodes
        : episodes.map(e => e.episode);

      // Rebuild the episode list with user overrides
      const overriddenEpisodes: Episode[] = episodeNumbers.map(num => {
        // preserve the original episode data when possible
        const existing = episodes.find(e => e.episode === num);
        return {
          ...existing,
          season: season ?? 1,
          episode: num,
          title: existing?.title ?? `Episode ${num}`,
          // clear file_path so it doesn't collide with any existing ep record
          file_path: undefined,
        } as Episode;
      });

      // Rebuild proposed path with the overridden season/episode numbers so
      // the file lands in the right folder/name.
      const overriddenProposedPath = this.oracle.buildProposedPath(
        show,
        overriddenEpisodes,
        filename,
        this.config as unknown as Record<string, unknown>,
      );

      debugLog('Manual import season/episode overrides applied', {
        filename,
        originalEpisodes: episodes.map(e => `S${e.season}E${e.episode}`),
        overriddenEpisodes: overriddenEpisodes.map(e => `S${e.season}E${e.episode}`),
      });

      episodes.splice(0, episodes.length, ...overriddenEpisodes);
      result.proposedPath = overriddenProposedPath;
    }

    debugLog('Show resolved successfully', {
        filename,
        showTitle: show.title,
        provider: show.provider,
        showId: show.id
      });

      let existingShow = db.getShowByProvider(show.provider, show.id);
      let showId: string;

      if (existingShow) {
        showId = existingShow.id;
      } else {
        const showProfiles = db.listShowProfiles();

        if (showProfiles.length === 0) {
          const message =
            `No show root-folder profiles are configured; cannot import ` +
            `"${show.title}".`;

          console.error(`[${this.name}] ${message}`);
          db.logEvent({
            type: 'error',
            entityType: 'file',
            message,
          });
          this.declineReason(fullPath, 'NO_PROFILE', `"${show.title}" isn't in the library and no show root-folder profiles are configured, so there's nowhere to put it. Create a show profile in settings.`);
          if (opts?.force) throw new Error(message);
          this.holdForManual(fullPath);
          return false;
        }

        const configuredDefault = db.getSetting('defaultShowProfileId');
        let showProfileId =
          typeof configuredDefault === 'string' && configuredDefault.trim()
            ? configuredDefault
            : showProfiles[0]?.id;

        if (!showProfileId) {
          const message =
            `No root-folder profile selected for "${show.title}". ` +
            `Configure a default profile or create at least one show profile.`;

          console.error(`[${this.name}] ${message}`);
          db.logEvent({ type: 'error', entityType: 'file', message });
          this.declineReason(fullPath, 'NO_PROFILE', message);
          if (opts?.force) throw new Error(message);
          this.holdForManual(fullPath);
          return false;
        }

        showId = crypto.randomUUID();

        db.saveShow({
          uuid: showId,
          providerId: show.id,
          type: show.provider,
          title: show.title,
          originalTitle: show.originalTitle,
          romanizedTitle: show.romanizedTitle,
          year: show.year,
          profile: 'standard',
          showProfileId,
          metadata: show.metadata,
          config: {},
        });
      }

      failCtx = { showId, episodes: episodes.map(e => ({ season: e.season, episode: e.episode })) };
      for (const ep of episodes) {
        db.logPipelineEvent({
          showId, seasonNumber: ep.season, episodeNumber: ep.episode,
          stage: 'IMPORTING', eventType: 'import_started',
          message: `Processing "${filename}" for ${show.title}`,
          releaseTitle: filename,
        });
      }

      const rootFolder = db.getShowRootFolder(showId);
      if (!rootFolder) {
        console.error(`[${this.name}] No root folder configured for ${show.title}. Make sure a profile with a root folder is assigned. Skipping.`);
        db.logEvent({
          type: 'error',
          entityType: 'file',
          message: `No root folder configured for ${show.title}. File ${filename} skipped.`
        });
        for (const ep of episodes) {
          db.logPipelineEvent({
            showId, seasonNumber: ep.season, episodeNumber: ep.episode,
            stage: 'FAILED', eventType: 'import_failed',
            message: `No root folder configured for ${show.title}`,
            releaseTitle: filename,
          });
        }
        this.declineReason(fullPath, 'NO_ROOT_FOLDER', `No root folder is configured for "${show.title}". Assign a show profile with a root folder.`);
        if (opts?.force) throw new Error(`No root folder configured for ${show.title}.`);
        this.holdForManual(fullPath);
        return false;
      }
      const finalPath = path.join(rootFolder, result.proposedPath);

      if (!opts?.force) {
        if (this.isDuplicateForShow(hash, rootFolder)) return this.declineDuplicate(fullPath, filename);
        if (db.isProcessed(hash)) {
          console.log(`[${this.name}] Importing ${filename} for "${show.title}": the same content was imported into a different show before.`);
        }
      }

      if (this.config.dryRun) {
        console.log(`[${this.name}] [dry-run] Would move ${filename} -> ${finalPath}`);
        db.logEvent({ type: 'dryrun', entityType: 'file', message: `[dry-run] Would import ${filename} for ${show.title}` });
        if (opts?.force) throw new Error(`Dry-run mode is on: would import to ${finalPath}, nothing was moved.`);
        return false;
      }

      // ---- English-subtitle gate (anime auto-imports only) ----------------
      // Judges the downloaded file's embedded subtitle tracks before it can
      // replace/import anything: no English subs -> held for Manual Import,
      // grab blocklisted, episode re-searches (cap permitting). Force
      // imports (Manual Import) bypass it.
      if (!opts?.force && !(await this.passesEnglishSubtitleGate(fullPath, filename, failCtx))) {
        return false;
      }

      // ---- Upgrade check across EVERY covered episode --------------------
      // A multi-episode file (S01E01E02) used to be compared only against
      // E01's existing file, so a worse file could replace a better E02. Now
      // the new file must beat (per the profile's upgrade rule) every
      // distinct file currently stored for any episode it covers.
      const plan = await this.planEpisodeReplacement(showId, episodes, filename, !!opts?.force, fullPath);
      if (plan.notUpgrade) {
        const { ep: blockEp, existingFilename, via } = plan.notUpgrade;
        this.declineUpgrade(
          fullPath, plan.notUpgrade.expl, plan.notUpgrade.profileId, existingFilename,
          episodes.length > 1 ? ` (Blocked by S${String(blockEp.season).padStart(2, '0')}E${String(blockEp.episode).padStart(2, '0')}: a multi-episode file must beat every episode it covers.)` : '',
        );
        console.log(`[${this.name}] New file ${filename} is not an upgrade over ${existingFilename}${via ? ` (${via})` : ''}. Skipping. File remains in watch folder for manual review.`);
        db.logEvent({
          type: 'skip',
          entityType: 'file',
          message: `${filename} is not an upgrade over existing ${existingFilename}. Skipping.`
        });
        for (const ep of episodes) {
          db.logPipelineEvent({
            showId, seasonNumber: ep.season, episodeNumber: ep.episode,
            stage: 'GRABBED', eventType: 'import_skipped', reasonCode: 'NOT_AN_UPGRADE',
            message: via === UPGRADES_OFF
              ? `"${filename}" not imported over existing "${existingFilename}": ${UPGRADES_OFF}`
              : ep === blockEp || episodes.length === 1
              ? `"${filename}" is not an upgrade over existing "${existingFilename}"`
              : `"${filename}" is not an upgrade over existing "${existingFilename}" (S${String(blockEp.season).padStart(2, '0')}E${String(blockEp.episode).padStart(2, '0')})`,
            releaseTitle: filename,
          });
        }
        this.holdForManual(fullPath);
        return false;
      }
      if (plan.existingNames.length > 0) {
        const names = plan.existingNames.join(', ');
        if (opts?.force) {
          // The 'manual-import' history event is logged only after the
          // import commits (below), never up front.
          console.log(`[${this.name}] Force-importing ${filename} (skipping upgrade check over ${names}).`);
        } else {
          console.log(`[${this.name}] New file ${filename} is an upgrade over ${names}. Replacing.`);
          db.logEvent({ type: 'upgrade', entityType: 'file', message: `Upgrading ${names} to ${filename} for ${show.title}` });
        }
      }
      for (const kept of plan.kept) {
        console.warn(`[${this.name}] Keeping ${kept}: it also holds episodes outside ${filename}.`);
      }

      try {
        await mkdir(path.dirname(finalPath), { recursive: true });
      } catch (mkdirErr: any) {
        const code = mkdirErr?.code ? ` (${mkdirErr.code})` : '';
        throw infraError(
          `Could not create destination directory ${path.dirname(finalPath)}${code}. ` +
          `Check that the media folder is writable by the ShowFlow user (chmod/chown on the hostPath).`,
        );
      }

      // Stage -> back up old -> place (safe_replace.ts). The old file(s) are
      // only deleted once the DB points at the new one.
      let replacement: FileReplacement | null;
      try {
        replacement = await this.beginReplace(fullPath, finalPath, plan.replace);
      } catch (moveErr: any) {
        const code = moveErr?.code ? ` (${moveErr.code})` : '';
        throw infraError(
          `Failed to move ${fullPath} -> ${finalPath}${code}: ${moveErr instanceof Error ? moveErr.message : moveErr}. ` +
          `Existing file left in place. ` +
          `If this is a k8s hostPath, make sure the destination mount allows writes by the container uid/gid (e.g. fsGroup).`,
        );
      }
      if (replacement === null) {
        // Destination already exists and onCollision=skip — the file stays in
        // the watch folder. Hold it for manual import so the rescan doesn't
        // keep re-queuing and re-logging the same mistake.
        this.declineReason(fullPath, 'COLLISION', `A file already exists at the destination (${finalPath}) and the collision setting is "skip". Force Import, or change On collision in settings.`);
        if (opts?.force) throw new Error(`Destination already exists (${finalPath}) and On collision is "skip". Nothing imported.`);
        this.holdForManual(fullPath);
        return false;
      }
      const movedTo = replacement.finalPath;
      BlackholeClient.mem('after move ' + filename.slice(0, 30));
      maybeForcedGc();
      const importedGrabIds = new Set<number>();

      // From here until the DB commit, ANY failure (probe, stat, DB) rolls
      // the files back: old library file(s) restored, incoming file back in
      // the watch folder, no episode_files rows, no import events.
      try {

        // Record on-disk provenance for each episode this file maps to: which
        // release it came from (grabbed) vs. a direct drop without a grab.
        // Attach the matching grab's release title/indexer/publish date so the
        // show detail page and dashboard can show exactly what's stored.
        // Probing the moved file once gives us its real resolution/codec/bitrate
        // for the media badges + upgrade decisions later.
        const mediaProbe = await probeMediaFile(movedTo);
        const mediaCols = foldProbeToColumns(mediaProbe, filename);
        let fileSize: number | null = null;
        try { fileSize = (await stat(movedTo)).size; } catch {}

        // All DB writes for this import in one transaction: either every
        // covered episode points at the new file, or (on error) none do and
        // the files are rolled back to how they were.
        db.db.transaction(() => {
          db.logProcessedFile(hash, fullPath, movedTo);
          const firstEpisode = episodes[0];
          if (firstEpisode) {
            const seasonFolderFormat = this.config.seasonFolderFormat || 'Season {season}';
            const seasonName = seasonFolderFormat
              .replace('{season:02}', String(firstEpisode.season).padStart(2, '0'))
              .replace('{season}', String(firstEpisode.season));
            db.saveSeason(showId, firstEpisode.season, seasonName);
          }
          for (const ep of episodes) {
            db.saveEpisode({
              showId,
              seasonNumber: ep.season,
              episodeNumber: ep.episode,
              absoluteNumber: ep.absoluteNumber,
              title: ep.title,
              filePath: movedTo,
              // First sighting of this episode via an import (not a sync):
              // follow the show's monitor-new-episodes setting.
              autoTrackNew: true,
            });
          }
          for (const ep of episodes) {
            const grab = db.findGrabbedReleaseForShowEpisode(showId, ep.season, ep.episode, 30);
            const attributable = !!grab && releaseTitlesMatch(grab.release_title ?? '', filename);
            if (attributable) importedGrabIds.add(grab!.id);
            db.recordEpisodeFile({
              showId,
              season: ep.season,
              episode: ep.episode,
              filePath: movedTo,
              originalName: filename,
              fileSize,
              sourceKind: attributable ? 'release' : 'import',
              releaseTitle: attributable ? grab!.release_title : null,
              indexerName: attributable ? grab!.indexer_name : null,
              publishDate: attributable ? grab!.publish_date : null,
              media: mediaCols,
            });
          }
        })();
      } catch (dbErr) {
        await replacement.rollback();
        throw infraError(`Import failed after placing the file; restored the previous file(s): ${dbErr instanceof Error ? dbErr.message : dbErr}`);
      }
      await replacement.finalize();
      for (const id of importedGrabIds) {
        try { db.markGrabStatus(id, 'imported'); } catch {}
      }

      // Import succeeded: the file is no longer in the watch folder, so drop
      // any manual-import hold keyed to its source path.
      this.releaseManualHold(fullPath);

      if (opts?.force && plan.existingNames.length > 0) {
        db.logEvent({ type: 'manual-import', entityType: 'file', message: `Force-imported ${filename} over ${plan.existingNames.join(', ')} for ${show.title}` });
      }
      console.log(`[${this.name}] Moved ${filename} -> ${movedTo}`);
      debugLog('File moved successfully', { filename, movedTo });
      db.logEvent({
        type: 'grab',
        entityType: 'episode',
        entityId: showId,
        message: `Imported ${filename} for ${show.title}`,
        metadata: {
          movedTo,
          replaced: replacement.replacedPaths,
          episodes: episodes.map((e) => ({ season: e.season, episode: e.episode })),
        },
      });

      for (const ep of episodes) {
        db.logPipelineEvent({
          showId, seasonNumber: ep.season, episodeNumber: ep.episode,
          stage: 'AVAILABLE', eventType: 'import_completed',
          message: `Imported "${filename}" for ${show.title}`,
          releaseTitle: filename,
          metadata: { filePath: movedTo },
        });
      }
      return true;
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      console.error(`[${this.name}] Error processing ${filename}:`, e);
      db.logEvent({ type: 'error', entityType: 'file', message: `Error processing ${filename}: ${message}` });
      this.declineReason(fullPath, 'IMPORT_ERROR', `Import failed: ${message}`);
      // A release-caused import failure fails (and blocklists) the grab so
      // the episode is re-searched right away. Infrastructure errors (disk
      // permissions, a full volume, DB) are not the release's fault: the file
      // stays in the watch folder for a retry and the grab is left alone.
      if (failCtx && !(e as any)?.infra) {
        this.failAttributedGrabs(failCtx, filename, `import failed: ${message}`);
      }
      // Manual force import: surface the real error to the API/UI. The
      // background loop keeps swallowing (the file stays for a retry).
      if (opts?.force) throw e;
      return false;
    } finally {
      this.processingQueue.delete(fullPath);
    }
  }

  private async waitForStableFile(
    filePath: string,
    requiredStableChecks = 3,
    intervalMs = 500,
    maxWaitMs = 5 * 60 * 1000
  ): Promise<boolean> {
    let lastSize = -1;
    let stableCount = 0;
    const start = Date.now();

    while (stableCount < requiredStableChecks) {
      if (Date.now() - start > maxWaitMs) {
        console.warn(`[${this.name}] Gave up waiting for ${filePath} to stabilize`);
        return false;
      }

      try {
        const { size } = await stat(filePath);
        if (size === lastSize) {
          stableCount++;
        } else {
          stableCount = 0;
          lastSize = size;
        }
      } catch {
        stableCount = 0;
      }

      await new Promise((r) => setTimeout(r, intervalMs));
    }

    return true;
  }

  private async hashFile(filePath: string): Promise<string> {
    BlackholeClient.mem('hash start');
    const hash = await hashFileForDedupe(filePath);
    BlackholeClient.mem('hash end');
    return hash;
  }

  /** Safe move/replace into the library (see safe_replace.ts). */
  private beginReplace(src: string, dest: string, replace: string[]): Promise<FileReplacement | null> {
    return FileReplacement.begin({
      src,
      dest,
      replace,
      onCollision: this.config.onCollision ?? 'skip',
      copyFallback: (from, to) => this.copyFileChunked(from, to),
      log: (msg) => console.warn(`[${this.name}] ${msg}`),
    });
  }

  /**
   * Decide what an incoming file for `episodes` replaces. Every DISTINCT
   * file currently stored for any covered episode is compared; one that the
   * new file does not beat blocks the import (notUpgrade). Old files whose
   * episodes are all covered by the new file are retired (replace); a file
   * that also holds an episode outside the new file is kept on disk (kept)
   * so that episode doesn't lose its file.
   */
  private async planEpisodeReplacement(
    showId: string,
    episodes: Array<{ season: number; episode: number }>,
    filename: string,
    force: boolean,
    fullPath?: string,
  ): Promise<{
    notUpgrade?: { ep: { season: number; episode: number }; existingFilename: string; via: string; expl: UpgradeExplanation; profileId: string };
    replace: string[];
    kept: string[];
    existingNames: string[];
  }> {
    const showRow = db.getShow(showId);
    // Same resolution as the grabber + cutoff search: library type's profile first.
    const profileId = (showRow ? resolveShowProfileId(db, showRow) : '') || 'standard';
    const covered = new Set(episodes.map(e => `${e.season}:${e.episode}`));
    const byPath = new Map<string, { ep: { season: number; episode: number }; row: ReturnType<typeof db.getCurrentEpisodeFile> }>();
    for (const ep of episodes) {
      const existingEp = db.getEpisode(showId, ep.season, ep.episode);
      if (!existingEp?.file_path || byPath.has(existingEp.file_path)) continue;
      byPath.set(existingEp.file_path, { ep, row: db.getCurrentEpisodeFile(showId, ep.season, ep.episode) });
    }

    if (!force) {
      // Judge the arriving file on the same evidence as the existing one:
      // its probe (the on-disk name can be a tagless library-style name) and
      // the original release title of a matching grab.
      let incomingProbe: ProbeMediaForComparison | null = null;
      if (fullPath && await Bun.file(fullPath).exists()) incomingProbe = await probeMediaFile(fullPath, { skipComputeDuration: true });
      let incomingTitle: string | null = null;
      for (const { ep } of byPath.values()) {
        const grab = db.findGrabbedReleaseForShowEpisode(showId, ep.season, ep.episode, 30);
        if (grab && releaseTitlesMatch(grab.release_title ?? '', filename)) { incomingTitle = grab.release_title; break; }
      }
      for (const [filePath, { ep, row }] of byPath) {
        const existingFilename = path.basename(filePath);
        // Use the stored file's PROBED media when we have it (resolution,
        // bitrate, codec...) so a renamed/cleaned 2160p file on disk is
        // never "upgraded" by an arriving 1080p. Fall back to a fresh on
        // disk probe (orphan case), then to the raw filename.
        let existingProbe: ProbeMediaForComparison | null = null;
        let via = '';
        if (row?.container) {
          existingProbe = mediaFromStoredRow(row);
          via = 'probed';
        } else if (await Bun.file(filePath).exists()) {
          existingProbe = await probeMediaFile(filePath);
          if (existingProbe) via = 'probed-on-disk';
        }
        const expl = qualityEngine.explainUpgrade(existingProbe, existingFilename, filename, profileId, row?.release_title || row?.original_name, { probe: incomingProbe, releaseName: incomingTitle });
        if (!expl.isUpgrade) {
          // Upgrades off in the profile = imports never replace (shouldUpgrade* return false).
          if (!expl.upgradesAllowed) via = UPGRADES_OFF;
          return {
            notUpgrade: { ep, existingFilename, via: via === UPGRADES_OFF ? via : via ? `${via} ${existingProbe?.video?.height ?? ''}p` : '', expl, profileId },
            replace: [], kept: [], existingNames: [],
          };
        }
      }
    }

    const { replace, kept } = splitReplaceKept(showId, covered, [...byPath.keys()]);
    return { replace, kept, existingNames: [...byPath.keys()].map(p => path.basename(p)) };
  }

  /** Fail + blocklist the grab(s) whose release produced `filename`. */
  private failAttributedGrabs(
    ctx: { showId: string; episodes: Array<{ season: number; episode: number }> },
    filename: string,
    reason: string,
    opts: { research?: boolean } = {},
  ) {
    try {
      const ids = new Set<number>();
      const lookups = ctx.episodes.length > 0
        ? ctx.episodes.map(e => db.findGrabbedReleaseForShowEpisode(ctx.showId, e.season, e.episode, 30))
        : [db.findMostRecentGrabForShow(ctx.showId, 30)];
      for (const g of lookups) {
        if (g && releaseTitlesMatch(g.release_title ?? '', filename)) ids.add(g.id);
      }
      for (const id of ids) markReleaseFailed({ grabId: id, reason, source: 'import', research: opts.research });
      return ids.size;
    } catch (err) {
      console.warn(`[${this.name}] Could not mark grab failed for ${filename}:`, err);
      return 0;
    }
  }

  /**
   * English-subtitle gate for anime auto-imports. The release title rarely
   * says which subtitles a file carries, so this judges the downloaded file
   * itself (embedded Matroska tracks; see subtitle_tracks.ts): a file with
   * subtitle tracks but no English one — or none at all, unless the name
   * claims hardsubs — is NOT imported. It stays in the watch folder, held
   * for Manual Import with the reason recorded, its grab is failed +
   * blocklisted for the episode, and (until the per-episode rejection cap)
   * the episode re-searches for the next release. Force imports bypass the
   * gate entirely — Manual Import is the override. Unreadable properties
   * (non-Matroska containers) pass: no evidence, no rejection. Returns true
   * when the import may continue.
   */
  private async passesEnglishSubtitleGate(
    fullPath: string,
    filename: string,
    failCtx: { showId: string; episodes: Array<{ season: number; episode: number }> },
  ): Promise<boolean> {
    try {
      const showRow = db.getShow(failCtx.showId);
      const seriesType = showRow?.series_type ?? (showRow?.provider_type === 'anilist' ? 'anime' : 'standard');
      if (seriesType !== 'anime' && seriesType !== 'absolute') return true;

      const assessment = assessEnglishSubtitles(await extractSubtitleTracks(fullPath), filename);
      if (assessment.status !== 'no-english') return true;

      const found = assessment.languages.length ? assessment.languages.join(', ') : 'none';
      const detail = `${NO_ENGLISH_SUBTITLES_REASON_PREFIX} (found: ${found})`;
      const priorRejections = Math.max(0, ...failCtx.episodes.map(ep => db.countBlocklistRejections({
        showId: failCtx.showId, season: ep.season, episode: ep.episode,
        reasonPrefix: `import: ${NO_ENGLISH_SUBTITLES_REASON_PREFIX}`,
      })));
      const research = priorRejections + 1 < MAX_SUBTITLE_REJECTIONS_PER_EPISODE;
      const capNote = research ? '' : ` Auto-retry limit reached (${MAX_SUBTITLE_REJECTIONS_PER_EPISODE} subtitle rejections for this episode) — the episode needs attention.`;
      // Fail + blocklist the grab that produced this file (when there is one)
      // so the next search picks a different release instead of this one.
      const failedGrabs = this.failAttributedGrabs(failCtx, filename, detail, { research });
      const grabNote = failedGrabs > 0
        ? ` The release was blocklisted for this episode${research ? ' and the episode will be re-searched for a different release' : ''}.`
        : ' Force-import it from Manual Import if it is acceptable, or delete it and let the episode search again.';
      const message = `Held "${filename}" for manual import instead of importing: ${detail}.${capNote}${grabNote}`;

      console.warn(`[${this.name}] ${message}`);
      db.logEvent({ type: 'skip', entityType: 'file', message });
      for (const ep of failCtx.episodes) {
        db.logPipelineEvent({
          showId: failCtx.showId, seasonNumber: ep.season, episodeNumber: ep.episode,
          stage: 'FAILED', eventType: 'import_failed', reasonCode: 'NO_ENGLISH_SUBTITLES',
          message, releaseTitle: filename,
          metadata: { subtitleLanguages: assessment.languages, research },
        });
      }
      this.declineReason(fullPath, 'NO_ENGLISH_SUBTITLES', message);
      this.holdForManual(fullPath);
      return false;
    } catch (err) {
      // The gate must never break an import: on any unexpected failure, let
      // the file through (fail open) and say so in the log.
      console.warn(`[${this.name}] English-subtitle gate error for ${filename} (importing anyway):`, err);
      return true;
    }
  }

  /** Bounded-memory userspace copy (16MiB slices) for filesystems where
   *  copy_file_range(2) is unavailable. Peak RSS stays ~16MiB per file. */
  private async copyFileChunked(src: string, dest: string): Promise<void> {
    const srcFile = Bun.file(src);
    const copyChunk = 16 * 1024 * 1024; // 16MiB
    const { createWriteStream } = await import('node:fs');
    const ws = createWriteStream(dest, { flags: 'w' });
    try {
      for (let off = 0; off < srcFile.size; off += copyChunk) {
        const end = Math.min(off + copyChunk, srcFile.size);
        const buf = await srcFile.slice(off, end).arrayBuffer();
        const chunk = new Uint8Array(buf);
        if (!ws.write(chunk)) {
          await new Promise<void>((res, rej) => {
            ws.once('drain', res);
            ws.once('error', rej);
          });
        }
      }
      await new Promise<void>((res, rej) => {
        ws.end();
        ws.once('finish', res);
        ws.once('error', rej);
      });
    } catch (e) {
      ws.destroy();
      throw e;
    }
  }
}
