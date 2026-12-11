import { Directory, File, Paths } from "expo-file-system";
import { StorageAccessFramework } from "expo-file-system/legacy";
import { createVideoPlayer } from "expo-video";
import type { VideoThumbnail } from "expo-video";
import { ImageManipulator, SaveFormat } from "expo-image-manipulator";
import { librarySink } from "@/scripts/librarySink";
import { pruneLibraryAnalysis, setFileDurations, setMediaLibrary, setMovies, setAudiobooks, setPersonal, setPersonalFolderPosters, mergeEpisodeBatch, appendMovieBatch, updateShowPoster, setMoviePoster } from "@/store/libraryReducer";
import type { IMediaLibrary, IMediaAudiobook, IAudiobookFile, MergeEpisodePayload } from "@/store/libraryReducer";
import { setIsScanning } from "@/store/scanReducer";
import type { IMediaSource } from "@/store/settingsReducer";
import { scanProgressDispatcher } from "@/scripts/scanProgressDispatcher";
import { logger } from "@/scripts/Logger";
import { thumbnailCache } from "@/scripts/thumbnailCache";
import { MetadataService } from "@/scripts/MetadataService";
import { AUDIO_EXTENSIONS, NON_DIRECTORY_EXTENSIONS, audioPartFiles, VIDEO_EXTENSIONS, episodeKeyFor, isMediaFile, normalizeShowName, parseFilename, parseFromPath, sidecarSubtitleNames, unnumberedEpisodeKey } from "@/scripts/libraryUtils";
import type { IMediaObject, ParsedMetadata, dataSources } from "@/scripts/libraryUtils";
import { extractYoutubeId, matchPersonalSidecars, parseYtDlpInfoJson, personalFolderKey, personalTitleFromFilename } from "@/scripts/personalLibrary";
import type { IPersonalVideo } from "@/scripts/personalLibrary";
import type { SmbJsonData } from "@/scripts/SmbTypes";
import { SMB_THUMB_REGEX } from "@/scripts/SmbTypes";

/** Persistent directory where generated thumbnail JPEG files are stored. */
const THUMBNAILS_DIR = new Directory(Paths.document, 'smb_thumbnails');

/** JSON index file that maps video-file paths to their thumbnail file URIs. */
const THUMBNAIL_INDEX_FILE = new File(THUMBNAILS_DIR, 'index.json');

/** Maps video-file path → local thumbnail file URI (persisted across restarts). */
type ThumbnailIndex = Record<string, string>;

/** 16 hex characters from two independent 32-bit hashes (DJB2xor and FNV-1a) of `value`. */
function pathHash(value: string): string {
    let h1 = 5381;
    let h2 = 0x811c9dc5;
    for (let i = 0; i < value.length; i++) {
        const c = value.charCodeAt(i);
        h1 = (((h1 << 5) + h1) ^ c) | 0;   // DJB2xor variant
        h2 = ((h2 ^ c) * 0x01000193) | 0;   // FNV-1a 32-bit variant
    }
    return Math.abs(h1).toString(16).padStart(8, '0') +
           Math.abs(h2).toString(16).padStart(8, '0');
}

/**
 * Returns a short, stable filename for the thumbnail corresponding to `videoPath`.
 *
 * Uses two independent DJB2-family hash passes over the full path to give a
 * 128-bit-equivalent name (two independent 32-bit values) so the probability
 * of any collision in even a very large library is negligible.  The sanitised
 * filename component is appended as a final disambiguator for human readability.
 */
function thumbnailFilename(videoPath: string): string {
    const segment = pathHash(videoPath);
    const filename = videoPath.substring(videoPath.lastIndexOf('/') + 1);
    const safe = filename.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 40);
    return `thumb_${segment}_${safe}.jpg`;
}

/**
 * Reads the on-disk thumbnail index and pre-populates {@link thumbnailCache}
 * with string URIs for files that already have a persisted thumbnail.
 * Returns the parsed index (or an empty object on any error).
 */
function loadThumbnailIndex(): ThumbnailIndex {
    try {
        if (!THUMBNAIL_INDEX_FILE.exists) return {};
        const json = THUMBNAIL_INDEX_FILE.textSync();
        const index: ThumbnailIndex = JSON.parse(json);
        let count = 0;
        for (const [videoPath, thumbUri] of Object.entries(index)) {
            thumbnailCache.set(videoPath, thumbUri);
            count++;
        }
        logger.log('FileScanner', `Loaded ${count} thumbnail(s) from disk cache`);
        return index;
    } catch (e) {
        logger.warn('FileScanner', 'Failed to load thumbnail index from disk', e);
        return {};
    }
}

/**
 * Persists the given thumbnail index to disk so it can be reloaded next session.
 * Safe to call with an empty object (clears the index file).
 */
function saveThumbnailIndex(index: ThumbnailIndex): void {
    try {
        if (!THUMBNAILS_DIR.exists) {
            THUMBNAILS_DIR.create({ intermediates: true, idempotent: true });
        }
        THUMBNAIL_INDEX_FILE.write(JSON.stringify(index));
    } catch (e) {
        logger.warn('FileScanner', 'Failed to save thumbnail index to disk', e);
    }
}


/** Maximum folder depth to recurse into during a scan. Protects against infinite symlink loops. */
const MAX_SCAN_DEPTH = 8;

/** Local directory where poster images are persisted for offline use. */
const POSTERS_DIR = new Directory(Paths.document, 'smb_posters');

/**
 * Local directory where episode thumbnail images found alongside media files
 * (smb_thumb_*.jpg) are copied during scanning for offline access.
 */
const SMB_THUMBNAILS_FS_DIR = new Directory(Paths.document, 'smb_thumbnails_fs');

// ─── Concurrency helpers ─────────────────────────────────────────────────────

/**
 * Maximum number of SAF readDirectoryAsync calls that may be in-flight
 * simultaneously.  Limiting this prevents overwhelming slower storage
 * (e.g. USB OTG drives) while still providing meaningful parallelism.
 */
const MAX_CONCURRENT_DIR_READS = 8;

/**
 * Maximum number of thumbnail generation tasks that run concurrently.
 * Thumbnail decoding is CPU-intensive; capping it keeps weaker devices
 * responsive during a scan.
 */
const MAX_CONCURRENT_THUMBNAILS = 3;

/**
 * Dispatch a scan-progress update to Redux after this many media files have
 * been discovered, to avoid flooding the Redux store with single-file events.
 */
const PROGRESS_DISPATCH_INTERVAL = 10;

/** Dispatch discovered file lengths to Redux in groups of this many, rather than one per file. */
const DURATION_BATCH_SIZE = 20;

/** A file that has not reported its length by then is skipped (it is retried on the next scan). */
const DURATION_PROBE_TIMEOUT_MS = 10_000;

/** Lightweight promise-based semaphore used to cap concurrency. */
class Semaphore {
    private available: number;
    private readonly queue: (() => void)[] = [];

    constructor(limit: number) {
        this.available = limit;
    }

    acquire(): Promise<void> {
        if (this.available > 0) {
            this.available--;
            return Promise.resolve();
        }
        return new Promise<void>((resolve) => this.queue.push(resolve));
    }

    release(): void {
        const next = this.queue.shift();
        if (next) {
            next();
        } else {
            this.available++;
        }
    }
}

/**
 * Well-known filenames that represent a folder/series/movie poster image.
 * Checked case-insensitively during directory scanning.
 */
const POSTER_FILENAMES = new Set([
    'folder.jpg', 'folder.jpeg',
    'poster.jpg', 'poster.jpeg',
    'cover.jpg',  'cover.jpeg',
    'show.jpg',   'show.jpeg',
    'movie.jpg',  'movie.jpeg',
]);

/**
 * Extra sidecar extensions found next to yt-dlp downloads that are never directories (the
 * rest — images, `.json`, subtitles, audio — are already in `NON_DIRECTORY_EXTENSIONS`).
 */
const PERSONAL_NON_DIRECTORY_EXTENSIONS = new Set(['.description', '.part', '.ytdl']);

/**
 * Copy a poster image (which may be a SAF content:// URI) into the app's
 * persistent smb_posters directory.  Returns the local file:// URI.
 * If the destination already exists it is returned immediately.
 */
async function copyLocalPoster(sourceUri: string, key: string): Promise<string> {
    if (!POSTERS_DIR.exists) {
        POSTERS_DIR.create({ intermediates: true, idempotent: true });
    }
    const safeName = key.replace(/[^a-zA-Z0-9_-]/g, '_');
    const localFile = new File(POSTERS_DIR, `${safeName}_local.jpg`);
    if (localFile.exists) {
        return localFile.uri;
    }
    try {
        const sourceFile = new File(sourceUri);
        sourceFile.copy(localFile);
    } catch {
        // copyAsync may not work with all SAF content:// URIs; fall back to base64 read/write.
        const base64 = await StorageAccessFramework.readAsStringAsync(sourceUri, {
            encoding: 'base64',
        });
        localFile.write(base64, { encoding: 'base64' });
    }
    return localFile.uri;
}


/** A file collected during recursive scanning, carrying its relative path parts. */
interface IScannedFile extends IMediaObject {
    /** Path segments relative to the root scan directory (does not include filename). */
    relativePathParts: string[];
}

/**
 * Mutable state shared across all concurrent `recursiveCollect` calls for a
 * single `collectAllMediaFiles` invocation.  Holds the stream batch buffers and
 * auxiliary tracking maps needed to dispatch progressive Redux updates.
 */
interface StreamState {
    /** Whether this source scans TV shows, movies, or audiobooks. */
    sourceType: 'tv' | 'movie' | 'audiobook';
    /** Buffered TV episode payloads waiting to be dispatched as a batch. */
    episodeBatch: MergeEpisodePayload[];
    /** Buffered movie objects (with their folder key) waiting to be dispatched. */
    movieBatch: { movie: IMediaObject; folderKey: string }[];
    /**
     * Tracks which movie paths have already been flushed to Redux, keyed by
     * folder key.  Used to dispatch `setMoviePoster` updates when a poster
     * image is discovered after its movie files have already been dispatched.
     */
    moviePathsByFolder: Map<string, string[]>;
    /**
     * Metadata provider configured on the source folder being scanned.
     * Stamped on new show entries so MetadataService can pick the correct provider.
     */
    metadataSource?: dataSources;
    /**
     * smb.json data keyed by raw folder name (relativePathParts[0]).
     * Populated when an smb.json file is found during recursive collection.
     */
    smbData: Map<string, SmbJsonData>;
    /**
     * Episode thumbnails exported by ImportExportService and found during
     * scanning.  Keyed by folderKey → `${seasonKey}:${episodeKey}` →
     * local file:// URI inside smb_thumbnails_fs/.
     */
    smbThumbnails: Map<string, Map<string, string>>;
    /**
     * Whether the source root directory itself could be read this scan.
     * Starts `true`; set `false` in `recursiveCollect` if the depth-0
     * `readDirectoryAsync` call fails (e.g. the storage device backing this
     * source is disconnected). Read by `scanAllSources` to decide whether
     * previously-scanned items from this source should be carried forward
     * as `unavailable` rather than dropped.
     */
    rootAccessible: boolean;
}


export class FileScanner {

    static myInstance: FileScanner | null = null;

    _userID = "";

    /** Set to true by {@link cancelScan} to request an early abort of the active scan. */
    private _cancelRequested = false;

    /**
     * @returns {FileScanner}
     */
    static getInstance(): FileScanner {
        if (this.myInstance == null) {
            this.myInstance = new FileScanner();
        }

        return this.myInstance;
    }

    /**
     * Requests cancellation of the currently-running scan.
     * The scan will stop at the next cancellation checkpoint; the Redux store
     * will be left in whatever partial state has been written so far and
     * `isScanning` will be reset to `false`.
     */
    cancelScan(): void {
        logger.log('FileScanner', 'cancelScan() called – requesting scan abort');
        this._cancelRequested = true;
    }

    /** Scan all configured sources and update the Redux store with merged results. */
    async scanAllSources(sources: IMediaSource[]) {
        logger.log('FileScanner', `scanAllSources called with ${sources.length} source(s)`);
        sources.forEach((s, i) => logger.log('FileScanner', `  Source[${i}]: type=${s.contentType} uri=${s.uri}`));
        this._cancelRequested = false;
        librarySink.dispatch(setIsScanning(true));
        scanProgressDispatcher.immediate({ phase: 'collecting', filesFound: 0, thumbnailsDone: 0, thumbnailsTotal: 0, metadataDone: 0, metadataTotal: 0 });
        try {
        const tvSources = sources.filter((s) => s.contentType === 'tv');
        const movieSources = sources.filter((s) => s.contentType === 'movie');
        logger.log('FileScanner', `TV sources: ${tvSources.length}, Movie sources: ${movieSources.length}`);

        // Create per-scan semaphores so that two overlapping scans (e.g. triggered
        // by a settings change while a previous scan is still running) each have
        // their own independent concurrency budget rather than sharing a single
        // module-level pool.
        const dirSemaphore = new Semaphore(MAX_CONCURRENT_DIR_READS);
        const thumbSemaphore = new Semaphore(MAX_CONCURRENT_THUMBNAILS);
        // Shared progress counter threaded through all collectAllMediaFiles calls
        // so that TV and movie sources contribute to the same running total.
        // currentSourceIndex (1-based) and sourcesTotal are also tracked here so
        // the throttled dispatches inside recursiveCollect can include them.
        const sourceIndexByUri = new Map(sources.map((s, i) => [s.uri, i + 1]));
        const collectProgress = {
            filesFound: 0,
            currentSourceIndex: 1,
            sourcesTotal: sources.length,
        };

        // Collect TV files from all TV sources and merge into one library
        const allTvFiles: IScannedFile[] = [];
        const tvPosterMap = new Map<string, string>();
        const allTvSmbData = new Map<string, SmbJsonData>();
        const allTvSmbThumbnails = new Map<string, Map<string, string>>();
        // Sources whose root directory could not be read this scan (e.g. a
        // disconnected storage device). Used below to carry forward previously
        // scanned items from these sources as `unavailable` instead of dropping them.
        const failedTvSourceUris = new Set<string>();
        for (const src of tvSources) {
            if (this._cancelRequested) {
                logger.log('FileScanner', 'Scan cancelled before TV source');
                return;
            }
            collectProgress.currentSourceIndex = sourceIndexByUri.get(src.uri) ?? 1;
            logger.log('FileScanner', `Scanning TV source (${collectProgress.currentSourceIndex}/${collectProgress.sourcesTotal}): ${src.uri}`);
            const { files, posterMap, smbData, smbThumbnails, rootAccessible } = await this.collectAllMediaFiles(src.uri, dirSemaphore, collectProgress, 'tv', src.metadataSource);
            logger.log('FileScanner', `  Found ${files.length} TV file(s) in source`);
            if (!rootAccessible) {
                logger.warn('FileScanner', `TV source unreachable, will preserve its previously scanned items as unavailable: ${src.uri}`);
                failedTvSourceUris.add(src.uri);
            }
            allTvFiles.push(...files);
            posterMap.forEach((uri, key) => { if (!tvPosterMap.has(key)) tvPosterMap.set(key, uri); });
            smbData.forEach((v, k) => { if (!allTvSmbData.has(k)) allTvSmbData.set(k, v); });
            smbThumbnails.forEach((v, k) => { if (!allTvSmbThumbnails.has(k)) allTvSmbThumbnails.set(k, v); });
        }

        if (this._cancelRequested) {
            logger.log('FileScanner', 'Scan cancelled after TV collection');
            return;
        }

        const mergedLibrary = this.buildLibrary(allTvFiles, tvPosterMap, allTvSmbData, allTvSmbThumbnails);
        logger.log('FileScanner', `Built TV library with ${Object.keys(mergedLibrary).length} show(s) from ${allTvFiles.length} file(s)`);

        // Collect movie files from all movie sources
        const allMovieFiles: IScannedFile[] = [];
        const moviePosterMap = new Map<string, string>();
        const allMovieSmbData = new Map<string, SmbJsonData>();
        const failedMovieSourceUris = new Set<string>();
        for (const src of movieSources) {
            if (this._cancelRequested) {
                logger.log('FileScanner', 'Scan cancelled before movie source');
                return;
            }
            collectProgress.currentSourceIndex = sourceIndexByUri.get(src.uri) ?? 1;
            logger.log('FileScanner', `Scanning Movie source (${collectProgress.currentSourceIndex}/${collectProgress.sourcesTotal}): ${src.uri}`);
            const { files, posterMap, smbData, rootAccessible } = await this.collectAllMediaFiles(src.uri, dirSemaphore, collectProgress, 'movie', src.metadataSource);
            logger.log('FileScanner', `  Found ${files.length} movie file(s) in source`);
            if (!rootAccessible) {
                logger.warn('FileScanner', `Movie source unreachable, will preserve its previously scanned items as unavailable: ${src.uri}`);
                failedMovieSourceUris.add(src.uri);
            }
            allMovieFiles.push(...files);
            posterMap.forEach((uri, key) => { if (!moviePosterMap.has(key)) moviePosterMap.set(key, uri); });
            smbData.forEach((v, k) => { if (!allMovieSmbData.has(k)) allMovieSmbData.set(k, v); });
        }

        if (this._cancelRequested) {
            logger.log('FileScanner', 'Scan cancelled after movie collection');
            return;
        }

        const movies = this.buildMovieList(allMovieFiles, moviePosterMap, allMovieSmbData);
        logger.log('FileScanner', `Built movie list with ${movies.length} movie(s)`);

        // Collect audiobook files from all audiobook sources
        const audiobookSources = sources.filter((s) => s.contentType === 'audiobook');
        logger.log('FileScanner', `Audiobook sources: ${audiobookSources.length}`);
        const allAudiobookFiles: IScannedFile[] = [];
        const audiobookPosterMap = new Map<string, string>();
        const failedAudiobookSourceUris = new Set<string>();
        for (const src of audiobookSources) {
            if (this._cancelRequested) {
                logger.log('FileScanner', 'Scan cancelled before audiobook source');
                return;
            }
            collectProgress.currentSourceIndex = sourceIndexByUri.get(src.uri) ?? 1;
            logger.log('FileScanner', `Scanning Audiobook source (${collectProgress.currentSourceIndex}/${collectProgress.sourcesTotal}): ${src.uri}`);
            const { files, posterMap, rootAccessible } = await this.collectAllMediaFiles(src.uri, dirSemaphore, collectProgress, 'audiobook');
            logger.log('FileScanner', `  Found ${files.length} audiobook file(s) in source`);
            if (!rootAccessible) {
                logger.warn('FileScanner', `Audiobook source unreachable, will preserve its previously scanned items as unavailable: ${src.uri}`);
                failedAudiobookSourceUris.add(src.uri);
            }
            allAudiobookFiles.push(...files);
            posterMap.forEach((uri, key) => { if (!audiobookPosterMap.has(key)) audiobookPosterMap.set(key, uri); });
        }

        if (this._cancelRequested) {
            logger.log('FileScanner', 'Scan cancelled after audiobook collection');
            return;
        }

        const audiobooks = this.buildAudiobookList(allAudiobookFiles, audiobookPosterMap);
        logger.log('FileScanner', `Built audiobook list with ${audiobooks.length} audiobook(s)`);

        // Collect Personal videos (with their sidecars) from all personal sources
        const personalSources = sources.filter((s) => s.contentType === 'personal');
        logger.log('FileScanner', `Personal sources: ${personalSources.length}`);
        const personal: IPersonalVideo[] = [];
        const personalFolderPosterMap = new Map<string, string>();
        const failedPersonalSourceUris = new Set<string>();
        const seenPersonalPaths = new Set<string>();
        for (const src of personalSources) {
            if (this._cancelRequested) {
                logger.log('FileScanner', 'Scan cancelled before personal source');
                return;
            }
            collectProgress.currentSourceIndex = sourceIndexByUri.get(src.uri) ?? 1;
            logger.log('FileScanner', `Scanning Personal source (${collectProgress.currentSourceIndex}/${collectProgress.sourcesTotal}): ${src.uri}`);
            const { videos, folderPosters, rootAccessible } = await this.collectPersonalVideos(src.uri, dirSemaphore, collectProgress);
            logger.log('FileScanner', `  Found ${videos.length} personal video(s) in source`);
            if (!rootAccessible) {
                logger.warn('FileScanner', `Personal source unreachable, will preserve its previously scanned items as unavailable: ${src.uri}`);
                failedPersonalSourceUris.add(src.uri);
            }
            for (const video of videos) {
                if (seenPersonalPaths.has(video.path)) continue;
                seenPersonalPaths.add(video.path);
                personal.push(video);
            }
            folderPosters.forEach((uri, key) => { if (!personalFolderPosterMap.has(key)) personalFolderPosterMap.set(key, uri); });
        }

        if (this._cancelRequested) {
            logger.log('FileScanner', 'Scan cancelled after personal collection');
            return;
        }
        logger.log('FileScanner', `Built personal list with ${personal.length} video(s)`);
        // Videos found by this scan (excludes the unavailable ones carried forward below);
        // these are the ones that can get frame thumbnails.
        const scannedPersonal = [...personal];

        // Build a combined scan list for diagnostic purposes
        const allScanUris: string[] = [
            ...allTvFiles.map((f) => f.path),
            ...allMovieFiles.map((f) => f.path),
            ...allAudiobookFiles.map((f) => f.path),
            ...personal.map((v) => v.path),
        ];

        // Carry over previously-fetched provider poster URIs and IDs into the freshly-built
        // library so that posters remain visible during the upcoming enrichment phase.
        // Without this, dispatching setMediaLibrary with a new library (which has no provider
        // data) causes all posters to vanish from the UI until enrichment re-downloads them.
        const prevLibrary = librarySink.getState().libraryReducer.mediaLibrary;
        for (const [showName, show] of Object.entries(mergedLibrary)) {
            const prev = prevLibrary[showName];
            if (!prev) continue;
            try {
                if (prev.ids.tmdb) {
                    // Always restore the TMDB ID so deduplication and the edit screen
                    // continue to work correctly without requiring a full re-enrichment.
                    show.ids.tmdb = prev.ids.tmdb;
                }
                if (prev.ids.tvdb) {
                    // Restore the TVDB ID symmetrically so TVDB episode enrichment works
                    // on subsequent scans without re-fetching the show search result.
                    show.ids.tvdb = prev.ids.tvdb;
                }
                if (prev.poster) {
                    try {
                        if (new File(prev.poster).exists) {
                            // Only restore the poster when the new scan did not find a
                            // local folder image (folder.jpg / poster.jpg etc.) for this show.
                            if (!show.poster) {
                                show.poster = prev.poster;
                            }
                        }
                    } catch {
                        // Ignore file-existence errors; the poster will be re-fetched during enrichment.
                    }
                }
                // Carry over episode-level TMDB metadata (names + stills) so they
                // survive rescans without requiring a full re-enrichment from the API.
                for (const [seasonKey, season] of Object.entries(show.seasons)) {
                    const prevSeason = prev.seasons[seasonKey];
                    if (!prevSeason) continue;
                    for (const [epKey, ep] of Object.entries(season.episodes)) {
                        const prevEp = prevSeason.episodes[epKey];
                        if (!prevEp) continue;
                        if (prevEp.resolvedTitle) ep.resolvedTitle = prevEp.resolvedTitle;
                        // Preserve the original detection timestamp across rescans instead of
                        // the fresh Date.now() stamped when this episode was just rebuilt.
                        if (prevEp.firstDetected) ep.firstDetected = prevEp.firstDetected;
                        if (prevEp.resolvedThumbnail) {
                            try {
                                if (new File(prevEp.resolvedThumbnail).exists) {
                                    ep.resolvedThumbnail = prevEp.resolvedThumbnail;
                                }
                            } catch {
                                // ignore; thumbnail will be re-fetched during enrichment
                            }
                        }
                    }
                }
            } catch {
                // Ignore errors; metadata will be re-fetched during enrichment.
            }
        }
        const prevMovies = librarySink.getState().libraryReducer.movies;
        const prevMovieByPath = new Map(prevMovies.map((m) => [m.path, m]));
        for (const movie of movies) {
            const prev = prevMovieByPath.get(movie.path);
            if (!prev) continue;
            try {
                // Always carry over provider IDs so enrichment can skip re-searching
                // and episode enrichment continues to work on subsequent scans.
                if (prev.ids.tmdb) movie.ids.tmdb = prev.ids.tmdb;
                if (prev.ids.tvdb) movie.ids.tvdb = prev.ids.tvdb;
                // Preserve the original detection timestamp across rescans.
                if (prev.firstDetected) movie.firstDetected = prev.firstDetected;
                // Only restore the poster URI when the cached file still exists on disk.
                const posterPath = prev.poster;
                if (posterPath && !movie.poster) {
                    if (new File(posterPath).exists) {
                        movie.poster = posterPath;
                    }
                }
            } catch {
                // Ignore file-existence errors; the poster will be re-fetched during enrichment.
            }
        }

        // Carry over previously-fetched cover art and provider IDs for audiobooks so the
        // cover stays visible during the upcoming enrichment phase and matched IDs persist.
        const prevAudiobooks = librarySink.getState().libraryReducer.audiobooks ?? [];
        const prevAudiobookByKey = new Map(prevAudiobooks.map((a) => [a.folderKey, a]));
        for (const audiobook of audiobooks) {
            const prev = prevAudiobookByKey.get(audiobook.folderKey);
            if (!prev) continue;
            try {
                if (prev.ids.itunes) audiobook.ids.itunes = prev.ids.itunes;
                if (prev.author && !audiobook.author) audiobook.author = prev.author;
                // Preserve the original detection timestamp across rescans.
                if (prev.firstDetected) audiobook.firstDetected = prev.firstDetected;
                // Only restore the cover URI when the new scan did not find a local cover
                // image and the cached file still exists on disk.
                if (prev.poster && !audiobook.poster && new File(prev.poster).exists) {
                    audiobook.poster = prev.poster;
                }
            } catch {
                // Ignore file-existence errors; the cover will be re-fetched during enrichment.
            }
        }

        // Carry over looked-up Personal metadata (online title/channel, downloaded thumbnail) so
        // it stays visible and isn't re-fetched. Sidecar data found by this scan wins; the
        // poster is only restored when the cached file still exists on disk.
        const prevPersonal = librarySink.getState().libraryReducer.personal ?? [];
        const prevPersonalByPath = new Map(prevPersonal.map((v) => [v.path, v]));
        for (const video of personal) {
            const prev = prevPersonalByPath.get(video.path);
            if (!prev) continue;
            try {
                if (prev.firstDetected) video.firstDetected = prev.firstDetected;
                if (prev.lastOpened !== undefined) video.lastOpened = prev.lastOpened;
                if (!video.resolvedTitle && prev.resolvedTitle) video.resolvedTitle = prev.resolvedTitle;
                if (!video.channel && prev.channel) video.channel = prev.channel;
                if (!video.description && prev.description) video.description = prev.description;
                if (!video.uploadDate && prev.uploadDate) video.uploadDate = prev.uploadDate;
                if (!video.youtubeId && prev.youtubeId) video.youtubeId = prev.youtubeId;
                if (prev.poster && !video.poster && new File(prev.poster).exists) {
                    video.poster = prev.poster;
                }
            } catch {
                // Ignore file-existence errors; the thumbnail will be re-fetched during enrichment.
            }
        }

        // Preserve shows/movies/audiobooks from sources that failed to enumerate this
        // scan (e.g. a disconnected storage device) instead of letting the dispatches
        // below wipe them out just because they're absent from this scan's fresh build.
        // An item is only restored when its originating source is known to have failed;
        // items scanned before `sourceUri` existed fall back to "restore only if every
        // source of that content type failed", since that is the only case where we can
        // be sure a missing legacy item wasn't simply deleted from a still-reachable source.
        if (failedTvSourceUris.size > 0) {
            const allTvSourcesFailed = failedTvSourceUris.size === tvSources.length;
            for (const [showName, prevShow] of Object.entries(prevLibrary)) {
                if (mergedLibrary[showName]) continue;
                const belongsToFailedSource = prevShow.sourceUri ? failedTvSourceUris.has(prevShow.sourceUri) : allTvSourcesFailed;
                if (belongsToFailedSource) {
                    mergedLibrary[showName] = { ...prevShow, unavailable: true };
                }
            }
        }
        if (failedMovieSourceUris.size > 0) {
            const allMovieSourcesFailed = failedMovieSourceUris.size === movieSources.length;
            const moviePaths = new Set(movies.map((m) => m.path));
            for (const prevMovie of prevMovies) {
                if (moviePaths.has(prevMovie.path)) continue;
                const belongsToFailedSource = prevMovie.sourceUri ? failedMovieSourceUris.has(prevMovie.sourceUri) : allMovieSourcesFailed;
                if (belongsToFailedSource) {
                    movies.push({ ...prevMovie, unavailable: true });
                }
            }
        }
        if (failedAudiobookSourceUris.size > 0) {
            const allAudiobookSourcesFailed = failedAudiobookSourceUris.size === audiobookSources.length;
            const audiobookKeys = new Set(audiobooks.map((a) => a.folderKey));
            for (const prevAudiobook of prevAudiobooks) {
                if (audiobookKeys.has(prevAudiobook.folderKey)) continue;
                const belongsToFailedSource = prevAudiobook.sourceUri ? failedAudiobookSourceUris.has(prevAudiobook.sourceUri) : allAudiobookSourcesFailed;
                if (belongsToFailedSource) {
                    audiobooks.push({ ...prevAudiobook, unavailable: true });
                }
            }
        }

        if (failedPersonalSourceUris.size > 0) {
            const allPersonalSourcesFailed = failedPersonalSourceUris.size === personalSources.length;
            const personalPaths = new Set(personal.map((v) => v.path));
            // Folders (and their ancestors) of the carried-forward videos keep their folder poster.
            const carriedFolderKeys = new Set<string>();
            for (const prevVideo of prevPersonal) {
                if (personalPaths.has(prevVideo.path)) continue;
                const belongsToFailedSource = prevVideo.sourceUri ? failedPersonalSourceUris.has(prevVideo.sourceUri) : allPersonalSourcesFailed;
                if (belongsToFailedSource) {
                    personal.push({ ...prevVideo, unavailable: true });
                    for (let depth = 0; depth <= prevVideo.folderPath.length; depth++) {
                        carriedFolderKeys.add(personalFolderKey(prevVideo.folderPath.slice(0, depth)));
                    }
                }
            }
            const prevFolderPosters = librarySink.getState().libraryReducer.personalFolderPosters ?? {};
            for (const [key, uri] of Object.entries(prevFolderPosters)) {
                if (carriedFolderKeys.has(key) && !personalFolderPosterMap.has(key)) personalFolderPosterMap.set(key, uri);
            }
        }

        // Dispatch a final "collecting done" progress update with the exact total before
        // dispatching the library data, so the UI can show the correct file count.
        scanProgressDispatcher.immediate({ phase: 'collecting', filesFound: allScanUris.length, thumbnailsDone: 0, thumbnailsTotal: 0, metadataDone: 0, metadataTotal: 0 });
        librarySink.dispatch(setMediaLibrary(mergedLibrary));
        librarySink.dispatch(setMovies(movies));
        librarySink.dispatch(setAudiobooks(audiobooks));
        librarySink.dispatch(setPersonal(personal));
        librarySink.dispatch(setPersonalFolderPosters(Object.fromEntries(personalFolderPosterMap)));
        // Library analysis data is keyed by file / item beside the scanned objects, so it survives
        // the rebuild above; only what belongs to files no longer in the library is dropped
        // (unavailable items carried forward above count as still there). A changed file keeps its
        // probe until analysis sees the new fingerprint and re-probes it.
        librarySink.dispatch(pruneLibraryAnalysis());
        logger.log('FileScanner', `Scan complete. Total media files dispatched: ${allScanUris.length}`);

        // Enrich library with metadata posters if any provider key is configured.
        // Awaited so that isScanning stays true (and progress is visible) for the
        // full duration of enrichment; setIsScanning(false) fires in the finally block.
        const settings = librarySink.getState().settingsReducer;
        const enablePosterFetching = settings.enablePosterFetching ?? true;
        const hasAnyProviderKey = !!(settings.tmdbApiKey || settings.tvdbApiKey);
        // Audiobook cover art comes from the keyless iTunes Search API, so enrichment
        // is worth running whenever poster fetching is on and any audiobooks exist,
        // even without a TMDB/TVDB key. Likewise Personal videos with a YouTube id get their
        // title/channel/thumbnail from keyless YouTube endpoints.
        const hasAudiobooks = audiobooks.length > 0;
        const hasPersonalYoutube = personal.some((v) => v.youtubeId);
        if (!this._cancelRequested && enablePosterFetching && (hasAnyProviderKey || hasAudiobooks || hasPersonalYoutube)) {
            logger.log('FileScanner', 'Starting metadata enrichment');
            const currentLibrary = librarySink.getState().libraryReducer.mediaLibrary;
            const currentMovies = librarySink.getState().libraryReducer.movies;
            const currentAudiobooks = librarySink.getState().libraryReducer.audiobooks;
            const currentPersonal = librarySink.getState().libraryReducer.personal ?? [];
            try {
                await MetadataService.getInstance().enrichAll(currentLibrary, currentMovies, currentAudiobooks, () => this._cancelRequested, currentPersonal);
            } catch (e) {
                logger.error('FileScanner', 'Metadata enrichment failed', e);
            }
        } else if (this._cancelRequested) {
            logger.log('FileScanner', 'Scan cancelled before metadata enrichment');
        } else if (!enablePosterFetching) {
            logger.log('FileScanner', 'Poster fetching disabled in settings – skipping metadata enrichment');
        } else {
            logger.log('FileScanner', 'No provider API key configured – skipping metadata enrichment');
        }

        // Generate thumbnails for all scanned media files concurrently (skip already-cached paths).
        // This now runs after the poster/metadata stage so poster updates are applied first.
        const allMediaFiles: IMediaObject[] = [
            ...allTvFiles.map(({ relativePathParts, ...obj }) => obj),
            ...allMovieFiles.map(({ relativePathParts, ...obj }) => obj),
            ...scannedPersonal,
        ];
        const enableThumbnailGeneration = librarySink.getState().settingsReducer.enableThumbnailGeneration ?? false;
        if (!this._cancelRequested && enableThumbnailGeneration) {
            // Load the on-disk thumbnail index and pre-populate the cache with persistent URIs.
            // This must run before filtering uncached files so already-persisted thumbnails
            // are treated as cached and skipped.
            const diskIndex = loadThumbnailIndex();
            const uncached = allMediaFiles.filter((m) => !thumbnailCache.has(m.path));
            logger.log('FileScanner', `Generating thumbnails for ${uncached.length} uncached file(s) (${allMediaFiles.length - uncached.length} already cached)`);
            if (uncached.length > 0) {
                await this.generateThumbnailsFor(uncached, diskIndex, thumbSemaphore, allMediaFiles.length);
                // Persist the updated index (existing entries + any newly generated ones).
                saveThumbnailIndex(diskIndex);
            } else {
                logger.log('FileScanner', 'All thumbnails already cached – skipping thumbnail generation');
            }
        } else {
            logger.log('FileScanner', 'Thumbnail generation disabled in settings – skipping thumbnail generation step');
        }

        // Read the length of every video / audiobook part that has none recorded yet, for the duration pills.
        // Not gated by the thumbnail setting: it only parses the container header, no frames are decoded.
        if (!this._cancelRequested) {
            const known = librarySink.getState().libraryReducer.fileDurations ?? {};
            const candidates: { path: string; parsedPath: string }[] = [
                ...allMediaFiles,
                ...audiobooks.flatMap((book) => audioPartFiles(book.files)),
            ];
            const seen = new Set<string>();
            const unknown = candidates.filter((f) => {
                if (known[f.parsedPath] || seen.has(f.parsedPath)) return false;
                seen.add(f.parsedPath);
                return true;
            });
            if (unknown.length > 0) {
                await this.readDurationsFor(unknown, thumbSemaphore, allScanUris.length);
            } else {
                logger.log('FileScanner', 'All file lengths already known – skipping duration step');
            }
        }
        } catch (e) {
            logger.error('FileScanner', `scanAllSources threw an error`, e);
            throw e;
        } finally {
            // Drop any pending trailing tick so it can't land after the reset below.
            scanProgressDispatcher.cancel();
            librarySink.dispatch(setIsScanning(false));
        }
    }

    /**
     * Generates and persists a thumbnail for each of the given media files, honouring
     * `thumbSemaphore` for concurrency and dispatching `thumbnails`-phase progress as
     * each file completes.  `diskIndex` is mutated in place with any newly persisted
     * URIs; the caller is responsible for writing it back via {@link saveThumbnailIndex}.
     *
     * @param files      Media files to generate thumbnails for (already filtered by the caller).
     * @param diskIndex  Thumbnail index to record newly persisted URIs in.
     * @param thumbSemaphore Concurrency limiter shared with the calling operation.
     * @param filesFound Value to report as `filesFound` in the progress banner.
     */
    private async generateThumbnailsFor(
        files: { path: string; filename: string }[],
        diskIndex: ThumbnailIndex,
        thumbSemaphore: Semaphore,
        filesFound: number,
    ): Promise<void> {
        let thumbSuccess = 0;
        let thumbFail = 0;
        let thumbCompleted = 0;
        const thumbTotal = files.length;
        // Announce the thumbnail phase so the UI can show a progress bar. Callers only
        // invoke this with at least one file, so thumbnailsTotal is always > 0 here.
        scanProgressDispatcher.immediate({ phase: 'thumbnails', filesFound, thumbnailsDone: 0, thumbnailsTotal: thumbTotal, metadataDone: 0, metadataTotal: 0 });
        await Promise.allSettled(
            files.map(async (media) => {
                // Skip cancelled items before acquiring the semaphore so we
                // don't needlessly hold a concurrency slot.
                if (this._cancelRequested) return;
                // Throttle concurrency so weaker devices are not overwhelmed.
                await thumbSemaphore.acquire();
                try {
                    if (this._cancelRequested) {
                        return;
                    }
                    const thumbnail = await this.generateThumbnail(media.path);
                    if (!thumbnail) {
                        throw new Error('No thumbnail returned by expo-video');
                    }
                    // Attempt to persist the thumbnail to disk so it survives restarts.
                    const diskUri = await this.persistThumbnail(media.path, thumbnail);
                    if (diskUri) {
                        thumbnailCache.set(media.path, diskUri);
                        diskIndex[media.path] = diskUri;
                    } else {
                        // Disk-persist failed; keep the VideoThumbnail for this session only.
                        thumbnailCache.set(media.path, thumbnail);
                    }
                    thumbSuccess++;
                } catch (e) {
                    thumbFail++;
                    logger.warn('FileScanner', `Thumbnail failed for ${media.filename}`, e);
                } finally {
                    thumbSemaphore.release();
                    thumbCompleted++;
                    scanProgressDispatcher.throttled({
                        phase: 'thumbnails',
                        filesFound,
                        thumbnailsDone: thumbCompleted,
                        thumbnailsTotal: thumbTotal,
                        metadataDone: 0,
                        metadataTotal: 0,
                    });
                }
            }),
        );
        // Make sure the last throttled tick (the true final count) reaches the UI.
        scanProgressDispatcher.flush();
        logger.log('FileScanner', `Thumbnail generation done: ${thumbSuccess} succeeded, ${thumbFail} failed`);
    }

    /**
     * Reads the length of each file (see {@link probeDuration}) and records it in `fileDurations`,
     * dispatching in batches and reporting `durations`-phase progress. Callers pass at least one file.
     */
    private async readDurationsFor(
        files: { path: string; parsedPath: string }[],
        semaphore: Semaphore,
        filesFound: number,
    ): Promise<void> {
        const total = files.length;
        let completed = 0;
        let found = 0;
        let batch: { [parsedPath: string]: number } = {};
        let batchSize = 0;
        const flushBatch = () => {
            if (batchSize === 0) return;
            librarySink.dispatch(setFileDurations(batch));
            batch = {};
            batchSize = 0;
        };
        const report = (progress: 'immediate' | 'throttled') => scanProgressDispatcher[progress]({
            phase: 'durations',
            filesFound,
            thumbnailsDone: 0,
            thumbnailsTotal: 0,
            metadataDone: 0,
            metadataTotal: 0,
            durationsDone: completed,
            durationsTotal: total,
        });
        report('immediate');
        await Promise.allSettled(
            files.map(async (file) => {
                if (this._cancelRequested) return;
                await semaphore.acquire();
                try {
                    if (this._cancelRequested) return;
                    const seconds = await this.probeDuration(file.path);
                    if (seconds !== null) {
                        batch[file.parsedPath] = seconds;
                        batchSize++;
                        found++;
                        if (batchSize >= DURATION_BATCH_SIZE) flushBatch();
                    }
                } catch (e) {
                    logger.warn('FileScanner', `Could not read the length of ${file.parsedPath}`, e);
                } finally {
                    semaphore.release();
                    completed++;
                    report('throttled');
                }
            }),
        );
        flushBatch();
        scanProgressDispatcher.flush();
        logger.log('FileScanner', `Duration probe done: ${found} of ${total} file length(s) read`);
    }

    /**
     * Opens the file in a muted, never-played player and resolves with its length in seconds once the
     * source has loaded, or `null` when it fails to load or does not within {@link DURATION_PROBE_TIMEOUT_MS}.
     */
    private async probeDuration(uri: string): Promise<number | null> {
        const player = createVideoPlayer(uri);
        const subscriptions: { remove(): void }[] = [];
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
            try { player.muted = true; } catch { /* not essential */ }
            return await new Promise<number | null>((resolve) => {
                const valid = (d: unknown): d is number => typeof d === 'number' && Number.isFinite(d) && d > 0;
                timer = setTimeout(() => resolve(null), DURATION_PROBE_TIMEOUT_MS);
                subscriptions.push(
                    player.addListener('sourceLoad', ({ duration }) => resolve(valid(duration) ? duration : null)),
                    player.addListener('statusChange', ({ status }) => { if (status === 'error') resolve(null); }),
                );
                // The source may have loaded before the listeners were attached.
                if (valid(player.duration)) resolve(player.duration);
            });
        } finally {
            if (timer) clearTimeout(timer);
            for (const subscription of subscriptions) subscription.remove();
            const releasable = player as unknown as {
                release?: () => void;
                destroy?: () => void;
            };
            releasable.release?.();
            releasable.destroy?.();
        }
    }

    /**
     * Force-regenerates video thumbnails for a specific set of media files, discarding any
     * cached thumbnail first so the normal "already cached" skip does not apply.
     *
     * Unlike the scan-time pass this deliberately ignores the `enableThumbnailGeneration`
     * setting: it only runs in response to an explicit user request for these files.
     * Progress is reported through the same scan banner, so {@link cancelScan} aborts it.
     */
    async regenerateThumbnailsFor(files: { path: string; filename: string }[]): Promise<void> {
        logger.log('FileScanner', `regenerateThumbnailsFor: ${files.length} file(s) requested`);
        if (files.length === 0) return;
        this._cancelRequested = false;
        librarySink.dispatch(setIsScanning(true));
        try {
            const diskIndex = loadThumbnailIndex();
            // Drop the cached entry and delete the persisted JPEG for each file, otherwise
            // persistThumbnail() would short-circuit on the existing file and we'd re-cache
            // the very thumbnail the user asked to replace.
            for (const media of files) {
                thumbnailCache.delete(media.path);
                const existingUri = diskIndex[media.path];
                delete diskIndex[media.path];
                const candidates = [existingUri, new File(THUMBNAILS_DIR, thumbnailFilename(media.path)).uri];
                for (const uri of candidates) {
                    if (!uri) continue;
                    try {
                        const file = new File(uri);
                        if (file.exists) file.delete();
                    } catch (e) {
                        logger.warn('FileScanner', `Failed to delete stale thumbnail ${uri}`, e);
                    }
                }
            }
            await this.generateThumbnailsFor(files, diskIndex, new Semaphore(MAX_CONCURRENT_THUMBNAILS), files.length);
            saveThumbnailIndex(diskIndex);
        } catch (e) {
            logger.error('FileScanner', 'regenerateThumbnailsFor threw an error', e);
            throw e;
        } finally {
            // Drop any pending trailing tick so it can't land after the reset below.
            scanProgressDispatcher.cancel();
            librarySink.dispatch(setIsScanning(false));
        }
    }

    /**
     * Force-refetches provider metadata for a specific set of shows, movies and Personal videos.
     *
     * The caller is expected to have already cleared the cached poster/still state for
     * these items (MetadataService skips anything that still has a cached poster on disk).
     * Progress is reported through the same scan banner, so {@link cancelScan} aborts it.
     */
    async refetchMetadataFor(showNames: string[], moviePaths: string[], personalPaths: string[] = []): Promise<void> {
        logger.log('FileScanner', `refetchMetadataFor: ${showNames.length} show(s), ${moviePaths.length} movie(s), ${personalPaths.length} personal video(s)`);
        if (showNames.length === 0 && moviePaths.length === 0 && personalPaths.length === 0) return;
        this._cancelRequested = false;
        librarySink.dispatch(setIsScanning(true));
        try {
            await MetadataService.getInstance().enrichSelection(showNames, moviePaths, () => this._cancelRequested, personalPaths);
        } catch (e) {
            logger.error('FileScanner', 'refetchMetadataFor threw an error', e);
            throw e;
        } finally {
            // Drop any pending trailing tick so it can't land after the reset below.
            scanProgressDispatcher.cancel();
            librarySink.dispatch(setIsScanning(false));
        }
    }

    async scanFolder(directory: string) {
        logger.log('FileScanner', `scanFolder: ${directory}`);
        const contents = await StorageAccessFramework.readDirectoryAsync(directory);

                const allContents: IMediaObject[] = contents.map((entryUri: string) => {
                        const uri = decodeURIComponent(entryUri);
                        const filename = uri.substring(uri.lastIndexOf('/') + 1);
                        const dotIdx = filename.lastIndexOf('.');
                        const ext = dotIdx !== -1 ? filename.substring(dotIdx).toLowerCase() : '';

                        // SAF entry metadata is unreliable; infer obvious file types by extension.
                        const isDirectory = !isMediaFile(filename) && !NON_DIRECTORY_EXTENSIONS.has(ext);

                        return {
                                ids: { tvdb: null, imdb: null, tmdb: null },
                                title: '',
                                episodeNumber: 0,
                                filename,
                                path: entryUri,
                                parsedPath: uri,
                                isDirectory,
                                poster: '',
                        };
                });
    
        const filtered = allContents.filter((c) => {
          if (c.filename.charAt(0) === '.') return null;
          return c;
        });

        logger.log('FileScanner', `scanFolder filtered to ${filtered.length} item(s)`);

        // Recursively collect all media files and build the library
        const { files: allMediaFiles, posterMap, smbData, smbThumbnails } = await this.collectAllMediaFiles(
            directory,
            new Semaphore(MAX_CONCURRENT_DIR_READS),
            { filesFound: 0, currentSourceIndex: 1, sourcesTotal: 1 },
            'tv',
            undefined,
        );
        const library = this.buildLibrary(allMediaFiles, posterMap, smbData, smbThumbnails);
        librarySink.dispatch(setMediaLibrary(library));

        return filtered;
    }

    // ─── Recursive collection ────────────────────────────────────────────────

    private async collectAllMediaFiles(
        rootDirectory: string,
        dirSemaphore: Semaphore,
        progress: { filesFound: number; currentSourceIndex: number; sourcesTotal: number },
        sourceType: 'tv' | 'movie' | 'audiobook' = 'tv',
        metadataSource?: dataSources,
    ): Promise<{ files: IScannedFile[]; posterMap: Map<string, string>; smbData: Map<string, SmbJsonData>; smbThumbnails: Map<string, Map<string, string>>; rootAccessible: boolean }> {
        const result: IScannedFile[] = [];
        const posterMap = new Map<string, string>();
        const streamState: StreamState = {
            sourceType,
            episodeBatch: [],
            movieBatch: [],
            moviePathsByFolder: new Map(),
            metadataSource,
            smbData: new Map(),
            smbThumbnails: new Map(),
            rootAccessible: true,
        };
        await this.recursiveCollect(rootDirectory, [], result, posterMap, 0, dirSemaphore, progress, streamState);
        // Stamp the source-level metadata provider and originating source URI on every
        // collected file so buildLibrary/buildMovieList/buildAudiobookList can propagate
        // them to show/movie/audiobook entries.
        for (const f of result) {
            if (metadataSource) f.metadataSource = metadataSource;
            f.sourceUri = rootDirectory;
        }
        // Flush any remaining buffered items that did not reach the batch threshold
        this.flushStreamBatch(streamState, posterMap);
        return { files: result, posterMap, smbData: streamState.smbData, smbThumbnails: streamState.smbThumbnails, rootAccessible: streamState.rootAccessible };
    }

    private async recursiveCollect(
        directory: string,
        relativePathParts: string[],
        result: IScannedFile[],
        posterMap: Map<string, string>,
        depth: number,
        dirSemaphore: Semaphore,
        progress: { filesFound: number; currentSourceIndex: number; sourcesTotal: number },
        streamState: StreamState,
    ): Promise<void> {
        if (depth > MAX_SCAN_DEPTH) {
            logger.warn('FileScanner', `Max scan depth (${MAX_SCAN_DEPTH}) reached at: ${directory}`);
            return;
        }

        if (this._cancelRequested) {
            return;
        }

        let contents: string[];
        await dirSemaphore.acquire();
        try {
            contents = await StorageAccessFramework.readDirectoryAsync(directory);
        } catch (e) {
            logger.warn('FileScanner', `Cannot read directory (depth=${depth}): ${directory}`, e);
            if (depth === 0) {
                // The source root itself is unreadable (e.g. the storage device is
                // disconnected) rather than some deeper subfolder having been removed.
                streamState.rootAccessible = false;
            }
            return; // Directory not accessible
        } finally {
            dirSemaphore.release();
        }
        logger.log('FileScanner', `Scanning dir (depth=${depth}, ${contents.length} entries): ${decodeURIComponent(directory).split('/').slice(-2).join('/')}`);

        // Subdirectories to recurse into, collected during the synchronous pass
        // over this directory's entries so that we can fan them out in parallel
        // after processing all files at the current level.
        const subdirs: { uri: string; pathParts: string[] }[] = [];
        // Every filename in this folder, for matching subtitle files to the videos beside them.
        // Audiobook sources have no use for it.
        const siblingNames = streamState.sourceType === 'audiobook'
            ? []
            : contents.map((entry) => {
                const decoded = decodeURIComponent(entry);
                return decoded.substring(decoded.lastIndexOf('/') + 1);
            });

        for (let i = 0; i < contents.length; i++) {
            const resolvedUri = contents[i];
            const uri = decodeURIComponent(resolvedUri);
            const filename = uri.substring(uri.lastIndexOf('/') + 1);

            if (filename.charAt(0) === '.') continue; // Skip hidden entries

            if (isMediaFile(filename, streamState.sourceType)) {
                const file: IScannedFile = {
                    ids: { tvdb: null, imdb: null, tmdb: null },
                    title: '',
                    episodeNumber: 0,
                    filename,
                    path: resolvedUri,
                    parsedPath: uri,
                    isDirectory: false,
                    relativePathParts,
                    poster: '',
                };
                const subtitles = sidecarSubtitleNames(filename, siblingNames);
                if (subtitles.length > 0) file.sidecarSubtitles = subtitles;
                result.push(file);
                // Add to the streaming batch so the UI can show this item
                // before the full collection pass completes.
                this.addToStreamBatch(file, posterMap, streamState);
                // Dispatch throttled progress update so the UI reflects files discovered
                // so far.  Updates are batched every PROGRESS_DISPATCH_INTERVAL files to
                // avoid excessive Redux churn; the final precise total is dispatched in
                // scanAllSources once all sources have been collected.
                progress.filesFound++;
                if (progress.filesFound % PROGRESS_DISPATCH_INTERVAL === 0) {
                    scanProgressDispatcher.throttled({
                        phase: 'collecting',
                        filesFound: progress.filesFound,
                        thumbnailsDone: 0,
                        thumbnailsTotal: 0,
                        metadataDone: 0,
                        metadataTotal: 0,
                        currentSourceIndex: progress.sourcesTotal > 1 ? progress.currentSourceIndex : undefined,
                        sourcesTotal: progress.sourcesTotal > 1 ? progress.sourcesTotal : undefined,
                    });
                    // Flush the stream batch so the UI shows newly discovered items.
                    this.flushStreamBatch(streamState, posterMap);
                }
            } else {
                const dotIdx = filename.lastIndexOf('.');
                const ext = dotIdx !== -1 ? filename.substring(dotIdx).toLowerCase() : '';

                // Detect well-known poster image filenames (folder.jpg, poster.jpg, etc.)
                // and copy them to persistent local storage so they survive without the
                // original storage permission.  Only record the first poster found per folder.
                if (relativePathParts.length >= 1 && POSTER_FILENAMES.has(filename.toLowerCase())) {
                    // Audiobooks are grouped by their full relative folder path so that
                    // nested "Author/Book" layouts don't collapse into one entry; TV and
                    // movies key posters off the top-level folder.
                    const folderKey = streamState.sourceType === 'audiobook'
                        ? relativePathParts.join('/')
                        : relativePathParts[0];
                    if (!posterMap.has(folderKey)) {
                        try {
                            const localUri = await copyLocalPoster(resolvedUri, folderKey);
                            posterMap.set(folderKey, localUri);
                            // Immediately update already-dispatched Redux entries with the poster.
                            if (streamState.sourceType === 'tv') {
                                // The library key uses the normalized show name, not the raw folder name.
                                const normalizedKey = normalizeShowName(folderKey).name;
                                librarySink.dispatch(updateShowPoster({ showName: normalizedKey, poster: localUri }));
                            } else if (streamState.sourceType === 'audiobook') {
                                // Audiobooks are built and dispatched after collection, so the
                                // poster is applied via buildAudiobookList from posterMap; no
                                // live dispatch is required here.
                            } else {
                                // Update any movies already flushed to Redux for this folder.
                                for (const path of streamState.moviePathsByFolder.get(folderKey) ?? []) {
                                    librarySink.dispatch(setMoviePoster({ path, poster: localUri }));
                                }
                                // Back-fill the poster for buffered movies not yet dispatched.
                                for (let i = 0; i < streamState.movieBatch.length; i++) {
                                    if (streamState.movieBatch[i].folderKey === folderKey) {
                                        streamState.movieBatch[i] = {
                                            ...streamState.movieBatch[i],
                                            movie: { ...streamState.movieBatch[i].movie, poster: localUri },
                                        };
                                    }
                                }
                            }
                            logger.log('FileScanner', `Local poster found for "${folderKey}": ${filename}`);
                        } catch (e) {
                            logger.warn('FileScanner', `Failed to copy local poster for "${folderKey}"`, e);
                        }
                    }
                    continue;
                }

                // Skip files with known non-directory extensions (subtitles,
                // images, metadata side-cars, etc.) to avoid the overhead of
                // an always-failing readDirectoryAsync call for each one.
                // We check for smb.json and smb_thumb_* before this guard.
                if (relativePathParts.length >= 1 && ext === '.json' && filename.toLowerCase() === 'smb.json') {
                    const folderKey = relativePathParts[0];
                    if (!streamState.smbData.has(folderKey)) {
                        try {
                            const jsonText = await StorageAccessFramework.readAsStringAsync(resolvedUri);
                            const parsed = JSON.parse(jsonText) as SmbJsonData;
                            if (parsed && typeof parsed === 'object' && parsed.smbVersion === 1) {
                                streamState.smbData.set(folderKey, parsed);
                                logger.log('FileScanner', `Found smb.json for "${folderKey}"`);
                            }
                        } catch (e) {
                            logger.warn('FileScanner', `Failed to read smb.json in "${folderKey}"`, e);
                        }
                    }
                    continue;
                }

                // Detect smb_thumb_s01e01.jpg files written by the filesystem export.
                if (relativePathParts.length >= 1 && ext === '.jpg') {
                    const thumbMatch = filename.toLowerCase().match(SMB_THUMB_REGEX);
                    if (thumbMatch) {
                        const folderKey = relativePathParts[0];
                        const seasonKey = thumbMatch[1];
                        const episodeKey = thumbMatch[2];
                        const thumbMapKey = `${seasonKey}:${episodeKey}`;
                        if (!streamState.smbThumbnails.has(folderKey)) {
                            streamState.smbThumbnails.set(folderKey, new Map());
                        }
                        const folderThumbMap = streamState.smbThumbnails.get(folderKey)!;
                        if (!folderThumbMap.has(thumbMapKey)) {
                            try {
                                // Always attempt idempotent creation to avoid a race between
                                // an exists-check and a create in concurrent async scan loops.
                                SMB_THUMBNAILS_FS_DIR.create({ intermediates: true, idempotent: true });
                                const safeName = `${folderKey.replace(/[^a-zA-Z0-9_-]/g, '_')}_${seasonKey}${episodeKey}.jpg`;
                                const localFile = new File(SMB_THUMBNAILS_FS_DIR, safeName);
                                if (!localFile.exists) {
                                    const base64 = await StorageAccessFramework.readAsStringAsync(resolvedUri, { encoding: 'base64' });
                                    localFile.write(base64, { encoding: 'base64' });
                                }
                                folderThumbMap.set(thumbMapKey, localFile.uri);
                                logger.log('FileScanner', `Found smb_thumb for "${folderKey}" ${seasonKey}${episodeKey}`);
                            } catch (e) {
                                logger.warn('FileScanner', `Failed to copy smb_thumb for "${folderKey}" ${seasonKey}${episodeKey}`, e);
                            }
                        }
                        continue;
                    }
                }

                if (NON_DIRECTORY_EXTENSIONS.has(ext)) continue;

                // Collect as a potential subdirectory to recurse into in parallel.
                subdirs.push({ uri: resolvedUri, pathParts: [...relativePathParts, filename] });
            }
        }

        // Fan out all subdirectory reads in parallel.  This is the primary
        // performance optimisation: instead of recursing serially (O(dirs) sequential
        // awaits) we recurse into all siblings simultaneously, bounded by
        // dirSemaphore so we never overwhelm slower storage.
        await Promise.allSettled(
            subdirs.map(({ uri, pathParts }) =>
                this.recursiveCollect(uri, pathParts, result, posterMap, depth + 1, dirSemaphore, progress, streamState),
            ),
        );
    }

    // ─── Personal collection ─────────────────────────────────────────────────

    /**
     * Walks one Personal source and builds its videos directly (rather than via the TV/movie
     * streaming path): video files only, each with the sidecars found beside it — an image
     * (`<base>.jpg` / `<base>-thumb.jpg`), a yt-dlp `<base>.info.json`, and a YouTube id from
     * the filename — plus the folder posters (`folder.jpg` etc.) keyed by `personalFolderKey`.
     * `rootAccessible` is false when the source root itself could not be read.
     */
    private async collectPersonalVideos(
        rootDirectory: string,
        dirSemaphore: Semaphore,
        progress: { filesFound: number; currentSourceIndex: number; sourcesTotal: number },
    ): Promise<{ videos: IPersonalVideo[]; folderPosters: Map<string, string>; rootAccessible: boolean }> {
        const state = { rootDirectory, videos: [] as IPersonalVideo[], folderPosters: new Map<string, string>(), rootAccessible: true };
        await this.recursiveCollectPersonal(rootDirectory, [], 0, dirSemaphore, progress, state);
        return { videos: state.videos, folderPosters: state.folderPosters, rootAccessible: state.rootAccessible };
    }

    private async recursiveCollectPersonal(
        directory: string,
        folderPath: string[],
        depth: number,
        dirSemaphore: Semaphore,
        progress: { filesFound: number; currentSourceIndex: number; sourcesTotal: number },
        state: { rootDirectory: string; videos: IPersonalVideo[]; folderPosters: Map<string, string>; rootAccessible: boolean },
    ): Promise<void> {
        if (depth > MAX_SCAN_DEPTH) {
            logger.warn('FileScanner', `Max scan depth (${MAX_SCAN_DEPTH}) reached at: ${directory}`);
            return;
        }
        if (this._cancelRequested) return;

        let contents: string[];
        await dirSemaphore.acquire();
        try {
            contents = await StorageAccessFramework.readDirectoryAsync(directory);
        } catch (e) {
            logger.warn('FileScanner', `Cannot read directory (depth=${depth}): ${directory}`, e);
            if (depth === 0) state.rootAccessible = false;
            return;
        } finally {
            dirSemaphore.release();
        }
        logger.log('FileScanner', `Scanning personal dir (depth=${depth}, ${contents.length} entries): ${decodeURIComponent(directory).split('/').slice(-2).join('/')}`);

        const entries = contents
            .map((resolvedUri) => {
                const uri = decodeURIComponent(resolvedUri);
                return { resolvedUri, uri, name: uri.substring(uri.lastIndexOf('/') + 1) };
            })
            .filter((entry) => entry.name.charAt(0) !== '.');
        const siblingNames = entries.map((entry) => entry.name);
        const uriByName = new Map(entries.map((entry) => [entry.name, entry.resolvedUri]));
        const folderKey = personalFolderKey(folderPath);
        const subdirs: { uri: string; name: string }[] = [];

        for (const { resolvedUri, uri, name } of entries) {
            if (this._cancelRequested) return;
            const dotIdx = name.lastIndexOf('.');
            const ext = dotIdx !== -1 ? name.substring(dotIdx).toLowerCase() : '';

            if (VIDEO_EXTENSIONS.has(ext)) {
                const title = personalTitleFromFilename(name);
                const video: IPersonalVideo = {
                    ids: { tvdb: null, imdb: null, tmdb: null },
                    title,
                    scannedTitle: title,
                    episodeNumber: 0,
                    filename: name,
                    path: resolvedUri,
                    parsedPath: uri,
                    isDirectory: false,
                    poster: '',
                    folderPath,
                    sourceUri: state.rootDirectory,
                    firstDetected: Date.now(),
                };
                const youtubeId = extractYoutubeId(name);
                if (youtubeId) video.youtubeId = youtubeId;
                const subtitles = sidecarSubtitleNames(name, siblingNames);
                if (subtitles.length > 0) video.sidecarSubtitles = subtitles;
                await this.applyPersonalSidecars(video, siblingNames, uriByName);
                state.videos.push(video);

                progress.filesFound++;
                if (progress.filesFound % PROGRESS_DISPATCH_INTERVAL === 0) {
                    scanProgressDispatcher.throttled({
                        phase: 'collecting',
                        filesFound: progress.filesFound,
                        thumbnailsDone: 0,
                        thumbnailsTotal: 0,
                        metadataDone: 0,
                        metadataTotal: 0,
                        currentSourceIndex: progress.sourcesTotal > 1 ? progress.currentSourceIndex : undefined,
                        sourcesTotal: progress.sourcesTotal > 1 ? progress.sourcesTotal : undefined,
                    });
                }
                continue;
            }

            // A folder image (folder.jpg, poster.jpg, ...) becomes the folder tile's image;
            // only the first one found per folder key is used.
            if (POSTER_FILENAMES.has(name.toLowerCase())) {
                if (!state.folderPosters.has(folderKey)) {
                    try {
                        state.folderPosters.set(folderKey, await copyLocalPoster(resolvedUri, `personal_folder_${pathHash(folderKey)}`));
                        logger.log('FileScanner', `Local poster found for personal folder "${folderKey || '/'}": ${name}`);
                    } catch (e) {
                        logger.warn('FileScanner', `Failed to copy local poster for personal folder "${folderKey || '/'}"`, e);
                    }
                }
                continue;
            }

            // Audio, images, info.json, smb.json, smb_thumb_*, subtitles... are never directories.
            if (NON_DIRECTORY_EXTENSIONS.has(ext) || AUDIO_EXTENSIONS.has(ext) || PERSONAL_NON_DIRECTORY_EXTENSIONS.has(ext)) continue;

            subdirs.push({ uri: resolvedUri, name });
        }

        await Promise.allSettled(
            subdirs.map(({ uri, name }) =>
                this.recursiveCollectPersonal(uri, [...folderPath, name], depth + 1, dirSemaphore, progress, state),
            ),
        );
    }

    /**
     * Fills `video` from the sidecars beside it: the yt-dlp `.info.json` (title, channel,
     * description, upload date and, for YouTube downloads, the video id) and an image copied
     * into persistent storage as its poster. A failure in either is logged and skipped.
     */
    private async applyPersonalSidecars(video: IPersonalVideo, siblingNames: string[], uriByName: Map<string, string>): Promise<void> {
        const { image, infoJson } = matchPersonalSidecars(video.filename, siblingNames);

        const infoUri = infoJson ? uriByName.get(infoJson) : undefined;
        if (infoUri) {
            try {
                const info = parseYtDlpInfoJson(await StorageAccessFramework.readAsStringAsync(infoUri));
                if (info) {
                    if (info.title) video.resolvedTitle = info.title;
                    if (info.channel) video.channel = info.channel;
                    if (info.description) video.description = info.description;
                    if (info.uploadDate) video.uploadDate = info.uploadDate;
                    // The extractor's id is more reliable than one guessed from the filename.
                    if (info.isYoutube && info.id) video.youtubeId = info.id;
                } else {
                    logger.warn('FileScanner', `Ignoring unparseable info.json for "${video.filename}"`);
                }
            } catch (e) {
                logger.warn('FileScanner', `Failed to read info.json for "${video.filename}"`, e);
            }
        }

        const imageUri = image ? uriByName.get(image) : undefined;
        if (imageUri) {
            try {
                video.poster = await copyLocalPoster(imageUri, `personal_${pathHash(video.parsedPath)}`);
            } catch (e) {
                logger.warn('FileScanner', `Failed to copy sidecar image for "${video.filename}"`, e);
            }
        }
    }

    /**
     * Parses a scanned file and adds it to the appropriate streaming batch
     * (episode or movie) based on the current source type.
     */
    private addToStreamBatch(file: IScannedFile, posterMap: Map<string, string>, streamState: StreamState): void {
        const { relativePathParts } = file;
        const folderKey = relativePathParts[0] ?? '';

        // Audiobooks are grouped by folder and dispatched in one pass after
        // collection (see buildAudiobookList), so nothing is streamed here.
        if (streamState.sourceType === 'audiobook') {
            return;
        }

        if (streamState.sourceType === 'tv') {
            const metadata = this.parseMediaFile(file);
            if (!metadata) return;
            const { showName, rawShowName, showYear, season, episode, title } = metadata;
            const folderPoster = folderKey ? (posterMap.get(folderKey) ?? '') : '';
            const seasonKey = `s${String(season).padStart(2, '0')}`;
            const episodeKey = episodeKeyFor(episode);
            const { relativePathParts: _, ...mediaObj } = file;
            streamState.episodeBatch.push({
                showName,
                rawShowName,
                folderYear: showYear,
                folderPoster,
                seasonKey,
                seasonNumber: season,
                episodeKey,
                episode: { ...mediaObj, title: title || file.filename, scannedTitle: title || file.filename, episodeNumber: episode },
                metadataSource: streamState.metadataSource,
            });
        } else {
            // Movie: derive title the same way buildMovieList does
            const filenameTitle = file.filename.replace(/\.[^.]+$/, '').replace(/[\._-]+/g, ' ').trim();
            const title = relativePathParts.length === 1
                ? relativePathParts[0].replace(/[\._-]+/g, ' ').trim()
                : filenameTitle;
            const folderPoster = folderKey ? (posterMap.get(folderKey) ?? '') : '';
            const { relativePathParts: _, ...mediaObj } = file;
            streamState.movieBatch.push({
                movie: { ...mediaObj, title, poster: folderPoster },
                folderKey,
            });
        }
    }

    /**
     * Dispatches all buffered episodes and movies to Redux, then clears the
     * batch arrays.  Also updates `moviePathsByFolder` with newly dispatched
     * movie paths so future poster updates can find them.
     *
     * Uses the latest `posterMap` when building movie objects so that a poster
     * discovered in the same directory but listed after the movie file is
     * included in the dispatched payload.
     */
    private flushStreamBatch(streamState: StreamState, posterMap: Map<string, string>): void {
        if (streamState.episodeBatch.length > 0) {
            librarySink.dispatch(mergeEpisodeBatch([...streamState.episodeBatch]));
            streamState.episodeBatch.length = 0;
        }
        if (streamState.movieBatch.length > 0) {
            // Apply latest poster from posterMap in case the poster file was
            // discovered in the same for-loop pass but after the movie file.
            const movies = streamState.movieBatch.map(({ movie, folderKey }) => {
                const latestPoster = posterMap.get(folderKey);
                return latestPoster ? { ...movie, poster: latestPoster } : movie;
            });
            librarySink.dispatch(appendMovieBatch(movies));
            // Register these paths so future poster-copy events can update them.
            for (const { movie, folderKey } of streamState.movieBatch) {
                const paths = streamState.moviePathsByFolder.get(folderKey);
                if (paths) {
                    paths.push(movie.path);
                } else {
                    streamState.moviePathsByFolder.set(folderKey, [movie.path]);
                }
            }
            streamState.movieBatch.length = 0;
        }
    }

    private async generateThumbnail(videoUri: string): Promise<VideoThumbnail | null> {
        const player = createVideoPlayer(videoUri);
        try {
            const thumbnails = await player.generateThumbnailsAsync(11, { maxWidth: 640 });
            return thumbnails[0] ?? null;
        } finally {
            const releasable = player as unknown as {
                release?: () => void;
                destroy?: () => void;
            };
            releasable.release?.();
            releasable.destroy?.();
        }
    }

    /**
     * Saves a generated `VideoThumbnail` to the persistent `smb_thumbnails/`
     * directory as a JPEG file.
     *
     * @returns The local `file://` URI of the saved thumbnail, or `null` if
     *          saving failed (the caller should fall back to the in-memory
     *          `VideoThumbnail` for the current session only).
     */
    private async persistThumbnail(videoPath: string, thumbnail: VideoThumbnail): Promise<string | null> {
        try {
            if (!THUMBNAILS_DIR.exists) {
                THUMBNAILS_DIR.create({ intermediates: true, idempotent: true });
            }
            const destFile = new File(THUMBNAILS_DIR, thumbnailFilename(videoPath));
            if (destFile.exists) {
                // Already on disk (e.g. written by a previous in-session call).
                return destFile.uri;
            }
            // Render the native image to a temporary JPEG in the system cache dir.
            const context = ImageManipulator.manipulate(thumbnail);
            const imageRef = await context.renderAsync();
            const result = await imageRef.saveAsync({ format: SaveFormat.JPEG, compress: 0.85 });
            // Copy from the (evictable) cache dir to our persistent document dir.
            const tempFile = new File(result.uri);
            tempFile.copy(destFile);
            // Clean up the temporary file now that it has been copied.
            try { tempFile.delete(); } catch { /* ignore – the OS will evict it eventually */ }
            return destFile.uri;
        } catch (e) {
            logger.warn('FileScanner', `Failed to persist thumbnail to disk for ${videoPath}`, e);
            return null;
        }
    }

    // ─── Movie list building ─────────────────────────────────────────────────

    buildMovieList(files: IScannedFile[], posterMap?: Map<string, string>, smbData?: Map<string, SmbJsonData>): IMediaObject[] {
        return files.map((file) => {
            // Destructure out relativePathParts so it is not included in the stored IMediaObject
            const { relativePathParts, ...mediaObj } = file;
            const filenameTitle = file.filename.replace(/\.[^.]+$/, '').replace(/[\._-]+/g, ' ').trim();
            // When the movie file sits inside exactly one folder (common pattern:
            // "Movie Name (2023)/movie.mkv"), the folder name is typically the
            // canonical movie title, so prefer it over the filename.  For files
            // nested more than one level deep (e.g. extras/trailers inside a
            // movie folder) the filename is more specific and accurate.
            const title = relativePathParts.length === 1
                ? relativePathParts[0].replace(/[\._-]+/g, ' ').trim()
                : filenameTitle;
            // Apply folder poster if detected during scan.
            const poster = relativePathParts.length > 0
                ? (posterMap?.get(relativePathParts[0]) ?? '')
                : '';
            const movie: IMediaObject = { ...mediaObj, title, poster, firstDetected: Date.now() };
            // Apply IDs from smb.json when present and not already set.
            // These IDs will be overwritten by API-fetched IDs on the next enrichment.
            if (smbData && relativePathParts.length > 0) {
                const folderKey = relativePathParts[0];
                const smb = smbData.get(folderKey);
                if (smb && smb.type === 'movie' && smb.ids) {
                    if (!movie.ids.tmdb && smb.ids.tmdb) movie.ids.tmdb = smb.ids.tmdb;
                    if (!movie.ids.tvdb && smb.ids.tvdb) movie.ids.tvdb = smb.ids.tvdb;
                    if (!movie.ids.imdb && smb.ids.imdb) movie.ids.imdb = smb.ids.imdb;
                }
            }
            return movie;
        });
    }

    // ─── Audiobook list building ─────────────────────────────────────────────

    /**
     * Groups scanned audio files into audiobooks.  All audio files that live in
     * the same folder are treated as parts of a single audiobook (so a folder of
     * "Part 1.mp3, Part 2.mp3" becomes one entry).  Audio files sitting directly
     * in the source root (no enclosing folder) each become their own audiobook.
     *
     * The grouping key is the file's relative folder path; the display title is
     * derived from the last folder segment (or the filename for root-level files).
     */
    buildAudiobookList(files: IScannedFile[], posterMap?: Map<string, string>): IMediaAudiobook[] {
        // Preserve first-seen folder order for stable output.
        const order: string[] = [];
        const groups = new Map<string, IScannedFile[]>();

        for (const file of files) {
            const folderPath = file.relativePathParts.join('/');
            // Root-level files (no folder) are grouped per-file using the filename base.
            const filenameBase = file.filename.replace(/\.[^.]+$/, '');
            const groupKey = folderPath !== '' ? folderPath : `::${filenameBase}`;
            let group = groups.get(groupKey);
            if (!group) {
                group = [];
                groups.set(groupKey, group);
                order.push(groupKey);
            }
            group.push(file);
        }

        const audiobooks: IMediaAudiobook[] = [];
        for (const groupKey of order) {
            const group = groups.get(groupKey)!;
            // Order the parts naturally so multi-part audiobooks play in sequence.
            group.sort((a, b) => a.filename.localeCompare(b.filename, undefined, { numeric: true, sensitivity: 'base' }));

            const first = group[0];
            const folderPath = first.relativePathParts.join('/');
            // Title: last folder segment for folder-grouped books, else the filename base.
            const lastSegment = first.relativePathParts.length > 0
                ? first.relativePathParts[first.relativePathParts.length - 1]
                : first.filename.replace(/\.[^.]+$/, '');
            const title = lastSegment.replace(/[\._]+/g, ' ').trim() || first.filename;

            const audiobookFiles: IAudiobookFile[] = group.map((f) => ({
                path: f.path,
                parsedPath: f.parsedPath,
                filename: f.filename,
            }));

            audiobooks.push({
                ids: { itunes: null },
                title,
                scannedTitle: title,
                folderKey: groupKey,
                path: first.path,
                files: audiobookFiles,
                poster: (folderPath !== '' ? posterMap?.get(folderPath) : undefined) ?? '',
                firstDetected: Date.now(),
                sourceUri: first.sourceUri,
            });
        }

        return audiobooks;
    }

    // ─── Library building ────────────────────────────────────────────────────

    buildLibrary(files: IScannedFile[], posterMap?: Map<string, string>, smbData?: Map<string, SmbJsonData>, smbThumbnails?: Map<string, Map<string, string>>): IMediaLibrary {
        const library: IMediaLibrary = {};

        for (const file of files) {
            const metadata = this.parseMediaFile(file);
            if (!metadata) continue;

            const { showName, rawShowName, showYear, season, episode, title } = metadata;

            if (!library[showName]) {
                // Use the raw folder name (relativePathParts[0]) to look up any local
                // poster image found during the scan, since folder names may differ
                // from the parsed show name extracted from the episode filename.
                const folderKey = file.relativePathParts[0];
                const folderPoster = (folderKey && posterMap?.get(folderKey)) ?? '';
                library[showName] = {
                    ids: { tvdb: null, imdb: null, tmdb: null },
                    title: showName,
                    year: showYear,
                    poster: folderPoster,
                    seasons: {},
                    rawNames: rawShowName !== showName ? [rawShowName] : [],
                    metadataSource: file.metadataSource,
                    sourceUri: file.sourceUri,
                };
                // Apply IDs and metadata source from smb.json when present.
                // These are overwritten by API-fetched IDs during enrichment.
                if (smbData && folderKey) {
                    const smb = smbData.get(folderKey);
                    if (smb && smb.type === 'show' && smb.ids) {
                        if (!library[showName].ids.tmdb && smb.ids.tmdb) library[showName].ids.tmdb = smb.ids.tmdb;
                        if (!library[showName].ids.tvdb && smb.ids.tvdb) library[showName].ids.tvdb = smb.ids.tvdb;
                        if (!library[showName].ids.imdb && smb.ids.imdb) library[showName].ids.imdb = smb.ids.imdb;
                        if (!library[showName].metadataSource && smb.metadataSource) {
                            library[showName].metadataSource = smb.metadataSource;
                        }
                    }
                }
            } else {
                // Back-fill year if not yet recorded for this canonical show
                if (showYear > 0 && !library[showName].year) {
                    library[showName].year = showYear;
                }
                // Track raw folder/filename names that were merged under this key
                if (rawShowName !== showName) {
                    if (!library[showName].rawNames) library[showName].rawNames = [];
                    if (!library[showName].rawNames!.includes(rawShowName)) {
                        library[showName].rawNames!.push(rawShowName);
                    }
                }
            }

            const seasonKey = `s${String(season).padStart(2, '0')}`;
            if (!library[showName].seasons[seasonKey]) {
                library[showName].seasons[seasonKey] = {
                    ids: { tvdb: null, imdb: null, tmdb: null },
                    seasonNumber: season,
                    episodes: {},
                };
            }

            const episodes = library[showName].seasons[seasonKey].episodes;
            let episodeKey = episodeKeyFor(episode);
            if (episode === 0 && episodes[episodeKey] && episodes[episodeKey].parsedPath !== file.parsedPath) {
                // Several files with no episode number in one season: the first keeps "e00" (so a
                // genuine E00 still matches smb.json / smb_thumb_ entries), the rest get a
                // filename-derived key, plus "-2", "-3"... if two share a name in different
                // subfolders.  The same file seen twice (overlapping sources) is still skipped.
                const baseKey = unnumberedEpisodeKey(file.filename);
                episodeKey = baseKey;
                for (let n = 2; episodes[episodeKey] && episodes[episodeKey].parsedPath !== file.parsedPath; n++) {
                    episodeKey = `${baseKey}-${n}`;
                }
            }
            // Avoid overwriting an existing entry with the same key
            if (!episodes[episodeKey]) {
                // Strip the internal relativePathParts field before storing
                const { relativePathParts, ...mediaObj } = file;
                const resolvedTitle = title || file.filename;
                const ep: IMediaObject = {
                    ...mediaObj,
                    title: resolvedTitle,
                    scannedTitle: resolvedTitle,
                    episodeNumber: episode,
                    firstDetected: Date.now(),
                };
                // Apply episode title from smb.json when not derived from filename.
                const folderKey = relativePathParts[0];
                if (smbData && folderKey) {
                    const smb = smbData.get(folderKey);
                    if (smb && smb.type === 'show' && smb.seasons) {
                        const smbEp = smb.seasons[seasonKey]?.episodes[episodeKey];
                        if (smbEp?.title && !ep.resolvedTitle) ep.resolvedTitle = smbEp.title;
                    }
                }
                // Apply episode thumbnail from smb_thumb files found during scan.
                if (smbThumbnails && folderKey) {
                    const thumbMap = smbThumbnails.get(folderKey);
                    const thumbUri = thumbMap?.get(`${seasonKey}:${episodeKey}`);
                    if (thumbUri && !ep.resolvedThumbnail) ep.resolvedThumbnail = thumbUri;
                }
                episodes[episodeKey] = ep;
            }
        }

        return library;
    }

    private parseMediaFile(file: IScannedFile): ParsedMetadata | null {
        // Filename-based parsing takes priority (e.g. ShowName.S01E05.mkv)
        const fromFilename = parseFilename(file.filename);
        if (fromFilename) return fromFilename;

        // Fall back to inferring from the directory structure
        return parseFromPath(file.filename, file.relativePathParts);
    }

    // ─── Utilities ───────────────────────────────────────────────────────────

    getUserID() {
        return this._userID;
    }

    setUserID(id: string) {
        this._userID = id;
    }
}
