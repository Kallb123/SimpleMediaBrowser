import { createAction, createSlice, PayloadAction } from '@reduxjs/toolkit';
import type { Action, UnknownAction } from '@reduxjs/toolkit';
import type { RootState } from './store';
import { audioPartFiles } from '@/scripts/libraryUtils';
import type { IMediaObject, dataSources } from '@/scripts/libraryUtils';
// Type-only, like the LibraryStore import below: personalLibrary imports types from this module.
import type { IPersonalVideo } from '@/scripts/personalLibrary';
// Type-only: LibraryStore imports types from this module, so a value import would be a cycle.
import type { PersistedLibrary } from '@/scripts/LibraryStore';
import { analysisKeysInLibrary, retainKeys } from '@/scripts/libraryAnalysis';
import type { IPlaybackCheck, LoudnessMap, PlaybackCheckMap, ProbeMap } from '@/scripts/libraryAnalysis';

/** User-supplied overrides for a media item (show, movie, or episode). */
export interface IMediaOverride {
  /** Display title shown in the UI (takes priority over the scanned/TMDB title). */
  title?: string;
  /** Sort key used to order the item (falls back to title override, then original name). */
  sortTitle?: string;
  /** TMDB numeric ID stored as a string after a TMDB rematch. */
  tmdbId?: string;
  /** TVDB numeric ID stored as a string after a TVDB rematch. */
  tvdbId?: string;
  /** Release year stored after a successful metadata match/rematch. */
  year?: number;
  /**
   * Local file URI for a manually selected poster image (browse locally or metadata rematch).
   * Persisted across rescans so user-chosen posters survive library rebuilds.
   */
  poster?: string;
  /**
   * When true, this item is hidden from all library views.
   * No data is deleted; clearing this override restores the item.
   */
  hidden?: boolean;
  /**
   * Forces a specific metadata provider for this item, overriding both the library-level
   * and global data-source settings.
   */
  metadataSourceOverride?: dataSources;
  /**
   * Volume change for this item in dB (≤ 0), instead of the one the loudness planner works out
   * (`scripts/LoudnessPlanner.ts`, plan §8.3), set from the edit screen's volume slider.
   */
  gainDbOverride?: number;
}

export interface IMediaLibrary {
    [show: string] : IMediaShow;
}

export interface IMediaShow {
    ids: {
        tvdb: string | null;
        imdb: string | null;
        tmdb: string | null;
    }
    title: string;
    year: number;
    poster: string;
    seasons: { [season: string] : IMediaSeason; };
    /**
     * Raw folder / filename names that were merged under this canonical show
     * entry via name normalization (e.g. "Bluey (2018)" merged into "Bluey").
     * Populated during scanning; useful for debugging and the edit screen.
     */
    rawNames?: string[];
    /**
     * The metadata provider that was configured on the source folder when this
     * show was scanned.  Used by MetadataService to pick the right provider
     * without needing a per-item override.  Absent means use the global setting.
     */
    metadataSource?: dataSources;
    /** The `IMediaSource.uri` of the source folder this show was scanned from. */
    sourceUri?: string;
    /**
     * Set when this show's source could not be read during the most recent
     * scan (e.g. its storage device is disconnected) and it was carried
     * forward from the previous scan instead of being dropped. The UI hides
     * shows with this flag rather than deleting their metadata.
     */
    unavailable?: boolean;
}

export interface IMediaSeason {
    ids: {
        tvdb: string | null;
        imdb: string | null;
        tmdb: string | null;
    }
    seasonNumber: number;
    episodes: { [episode: string] : IMediaObject; };
}

/** A single audio file that forms part of an audiobook. */
export interface IAudiobookFile {
    /** SAF content:// URI used to open the file in an external player. */
    path: string;
    /** Decoded URI (human-readable), used as a stable key. */
    parsedPath: string;
    /** Filename including extension. */
    filename: string;
}

/**
 * A single audiobook.  An audiobook is a folder (or a single audio file) that
 * groups one or more audio files (mp3 / m4a / m4b …).  Multiple files within
 * the same folder are treated as parts of one audiobook.
 */
export interface IMediaAudiobook {
    ids: {
        /** iTunes / Apple Books collection ID once matched. */
        itunes: string | null;
    }
    /** Display title (folder name, or provider title once matched). */
    title: string;
    /** Title parsed from the local folder/filename during scanning. */
    scannedTitle?: string;
    /** Author / narrator, populated from the metadata provider when available. */
    author?: string;
    /**
     * Stable key that groups the audio files of this audiobook.  Derived from the
     * relative folder path during scanning.  Used as the Redux/list key and as the
     * override namespace (`audiobook:<folderKey>`).
     */
    folderKey: string;
    /** Primary file URI used when the audiobook is opened directly (first part). */
    path: string;
    /** All audio files that make up this audiobook, ordered naturally by filename. */
    files: IAudiobookFile[];
    /** Local file URI for the downloaded cover art (empty string when none). */
    poster: string;
    /**
     * Timestamp (`Date.now()`) of the last time any part of this audiobook was
     * opened in an external player.  Absent means never opened.
     */
    lastOpened?: number;
    /**
     * Timestamp (`Date.now()`) of the first time this audiobook was discovered
     * by a scan.  Set once and carried forward on every subsequent rescan.
     */
    firstDetected?: number;
    /** The `IMediaSource.uri` of the source folder this audiobook was scanned from. */
    sourceUri?: string;
    /**
     * Set when this audiobook's source could not be read during the most
     * recent scan (e.g. its storage device is disconnected) and it was
     * carried forward from the previous scan instead of being dropped. The
     * UI hides audiobooks with this flag rather than deleting their metadata.
     */
    unavailable?: boolean;
}

/**
 * Where the in-app player left off in an audiobook (see `scripts/AudiobookPlayer.ts`).
 * Keyed by the audiobook's `folderKey` in `LibraryState.listenProgress`.
 */
export interface IListenProgress {
  /** `parsedPath` of the part being listened to (an `IAudiobookFile.parsedPath`). */
  partPath: string;
  /** Position within that part, in seconds. */
  position: number;
  /** Length of that part in seconds, once the player has loaded it (0 when unknown). */
  duration: number;
  /** Timestamp (`Date.now()`) the progress was recorded; the later one wins on import. */
  updatedAt: number;
}

/**
 * Where the in-app video player left off in a movie or episode (see `scripts/VideoProgressTracker.ts`).
 * Keyed by the file's `parsedPath` in `LibraryState.watchProgress`.
 */
export interface IWatchProgress {
  /** Position in seconds. */
  position: number;
  /** Length of the video in seconds, once known (0 when unknown). */
  duration: number;
  /** Timestamp (`Date.now()`) the progress was recorded; the later one wins on import. */
  updatedAt: number;
}

/**
 * Payload for a single episode entry streamed to Redux during scanning.
 * Exported so FileScanner can build typed batch arrays without importing
 * a separate type module.
 */
export interface MergeEpisodePayload {
  /** Normalized (canonical) show name used as the Redux library key. */
  showName: string;
  /**
   * Raw folder / filename name before year-suffix normalization.
   * E.g. "Bluey (2018)" when showName is "Bluey".
   * Equal to showName when no normalization was applied.
   */
  rawShowName: string;
  /** Year extracted from the raw show name/folder suffix (0 if not present). */
  folderYear: number;
  /** Local poster URI for the show folder (empty string when not yet found). */
  folderPoster: string;
  seasonKey: string;
  seasonNumber: number;
  episodeKey: string;
  episode: IMediaObject;
  /**
   * Metadata provider configured on the source folder that produced this episode.
   * Stamped on the show entry so MetadataService can pick the right provider.
   * Absent means use the global setting.
   */
  metadataSource?: dataSources;
}

export type contentTypes = 'tv' | 'movie' | 'audiobook' | 'personal';
export type { dataSources };
export type viewTypes = 'flat' | 'show' | 'show+season' | 'show/season';
export type viewOrientations = 'poster' | 'banner';

// Define a type for the slice state
export interface LibraryState {
  mediaLibrary: IMediaLibrary;
  movies: IMediaObject[];
  audiobooks: IMediaAudiobook[];
  /** Videos from Personal sources (see `scripts/personalLibrary.ts`); never shown in the Library (home) section. */
  personal: IPersonalVideo[];
  /** Cached image URI of a Personal folder (`folder.jpg` etc.), keyed by `personalFolderKey` ('' = a source root). */
  personalFolderPosters: { [folderKey: string]: string };
  thumbnails: { [path: string]: string };
  /**
   * User-supplied overrides keyed by a namespaced string:
   *   "show:<showName>"      – for a TV show folder
   *   "movie:<path>"         – for a movie file
   *   "episode:<path>"       – for an episode file
   *   "audiobook:<folderKey>" – for an audiobook
   *   "personal:<parsedPath>" – for a Personal video
   */
  mediaOverrides: { [key: string]: IMediaOverride };
  /**
   * Files the user has watched / listened to: file `parsedPath` (the decoded SAF URI, the
   * same identity `episode:`/`movie:` override keys use) → timestamp (`Date.now()`) it was
   * marked. Lives beside `mediaOverrides`, not on the scanned objects, so it survives
   * rescans (which rebuild those) and a source being temporarily unavailable. Entries
   * for files that no longer exist are harmless and kept.
   */
  watched: { [key: string]: number };
  /**
   * In-app audiobook resume points: audiobook `folderKey` → where listening stopped. Like
   * `watched`, it sits beside the scanned objects so rescans don't lose it. An entry is
   * removed when the last part finishes, so the next play starts from the beginning.
   */
  listenProgress: { [folderKey: string]: IListenProgress };
  /**
   * In-app video resume points: file `parsedPath` → where watching stopped. Like `watched`,
   * it sits beside the scanned objects so rescans don't lose it. An entry is removed once
   * the video counts as watched, so the next play starts from the beginning.
   */
  watchProgress: { [parsedPath: string]: IWatchProgress };
  /**
   * Length in seconds of a media file (video, or audiobook part): file `parsedPath` → duration.
   * Like `watched`, it sits beside the scanned objects so rescans don't lose it; entries for
   * files that no longer exist are harmless. Unlike `watchProgress` it is kept once watched.
   */
  fileDurations: { [parsedPath: string]: number };
  /**
   * Library analysis facts per file (`parsedPath`, see `scripts/libraryAnalysis.ts`). Beside the
   * scanned objects so rescans keep them; a scan drops the entries of files no longer in the library.
   */
  probes: ProbeMap;
  /** This device's playback verdicts per file (`parsedPath`). Never exported; dropped on a device change. */
  playbackChecks: PlaybackCheckMap;
  /** Loudness per playable item, keyed like `mediaOverrides` (M5). */
  loudness: LoudnessMap;
}

// Define the initial state using that type
const initialState: LibraryState = {
  mediaLibrary: {},
  movies: [],
  audiobooks: [],
  personal: [],
  personalFolderPosters: {},
  thumbnails: {},
  mediaOverrides: {},
  watched: {},
  listenProgress: {},
  watchProgress: {},
  fileDurations: {},
  probes: {},
  playbackChecks: {},
  loudness: {},
}

export const settingsSlice = createSlice({
  name: 'settings',
  // `createSlice` will infer the state type from the `initialState` argument
  initialState,
  reducers: {
    // Use the PayloadAction type to declare the contents of `action.payload`
    /**
     * Replaces the persisted parts of the library with what was loaded from the
     * SQLite library store at startup (see `libraryPersistence.ts`).
     */
    hydrateLibrary: (state, action: PayloadAction<PersistedLibrary>) => {
      state.mediaLibrary = action.payload.mediaLibrary;
      state.movies = action.payload.movies;
      state.audiobooks = action.payload.audiobooks;
      state.personal = action.payload.personal ?? [];
      state.personalFolderPosters = action.payload.personalFolderPosters ?? {};
      state.mediaOverrides = action.payload.mediaOverrides;
      state.thumbnails = action.payload.thumbnails;
      state.watched = action.payload.watched ?? {};
      state.listenProgress = action.payload.listenProgress ?? {};
      state.watchProgress = action.payload.watchProgress ?? {};
      state.fileDurations = action.payload.fileDurations ?? {};
      state.probes = action.payload.probes ?? {};
      state.playbackChecks = action.payload.playbackChecks ?? {};
      state.loudness = action.payload.loudness ?? {};
    },
    setMediaLibrary: (state, action: PayloadAction<IMediaLibrary>) => {
      state.mediaLibrary = action.payload;
    },
    setMovies: (state, action: PayloadAction<IMediaObject[]>) => {
      state.movies = action.payload;
    },
    setAudiobooks: (state, action: PayloadAction<IMediaAudiobook[]>) => {
      state.audiobooks = action.payload;
    },
    setPersonal: (state, action: PayloadAction<IPersonalVideo[]>) => {
      state.personal = action.payload;
    },
    setPersonalFolderPosters: (state, action: PayloadAction<{ [folderKey: string]: string }>) => {
      state.personalFolderPosters = action.payload;
    },
    /** Updates a Personal video's looked-up metadata by file path; only the fields provided are set. */
    updatePersonalMetadata: (state, action: PayloadAction<{
      path: string;
      resolvedTitle?: string;
      channel?: string;
      poster?: string;
    }>) => {
      const video = state.personal.find((v) => v.path === action.payload.path);
      if (!video) return;
      if (action.payload.resolvedTitle !== undefined) video.resolvedTitle = action.payload.resolvedTitle;
      if (action.payload.channel !== undefined) video.channel = action.payload.channel;
      if (action.payload.poster !== undefined) video.poster = action.payload.poster;
    },
    /**
     * Appends a batch of audiobooks, deduplicating by folderKey so re-scanning
     * an overlapping source is safe.
     */
    appendAudiobookBatch: (state, action: PayloadAction<IMediaAudiobook[]>) => {
      const existingKeys = new Set(state.audiobooks.map((a) => a.folderKey));
      for (const audiobook of action.payload) {
        if (!existingKeys.has(audiobook.folderKey)) {
          state.audiobooks.push(audiobook);
          existingKeys.add(audiobook.folderKey);
        }
      }
    },
    /** Updates the cover-art poster URI for a single audiobook by its folder key. */
    setAudiobookPoster: (state, action: PayloadAction<{ folderKey: string; poster: string }>) => {
      const audiobook = state.audiobooks.find((a) => a.folderKey === action.payload.folderKey);
      if (audiobook) audiobook.poster = action.payload.poster;
    },
    /** Updates audiobook metadata (provider ID, title, author, cover) after a match. */
    updateAudiobookMetadata: (state, action: PayloadAction<{
      folderKey: string;
      itunesId?: string;
      title?: string;
      author?: string;
      /** When omitted the existing poster is left unchanged. */
      poster?: string;
    }>) => {
      const audiobook = state.audiobooks.find((a) => a.folderKey === action.payload.folderKey);
      if (audiobook) {
        if (action.payload.itunesId !== undefined) audiobook.ids.itunes = action.payload.itunesId || null;
        if (action.payload.title) audiobook.title = action.payload.title;
        if (action.payload.author) audiobook.author = action.payload.author;
        if (action.payload.poster !== undefined) audiobook.poster = action.payload.poster;
      }
    },
    clearAudiobookMetadata: (state, action: PayloadAction<string>) => {
      const audiobook = state.audiobooks.find((a) => a.folderKey === action.payload);
      if (!audiobook) return;
      audiobook.poster = '';
    },
    setThumbnail: (state, action: PayloadAction<{ path: string; uri: string }>) => {
      state.thumbnails[action.payload.path] = action.payload.uri;
    },
    clearThumbnails: (state) => {
      state.thumbnails = {};
    },
    updateShowMetadata: (state, action: PayloadAction<{
      showName: string;
      /** The provider-specific ID string (written to ids.tmdb or ids.tvdb based on source). */
      providerId?: string;
      /**
       * @deprecated Use `providerId` instead. Retained for backward compatibility.
       * When both are provided, `providerId` takes precedence.
       */
      tmdbId?: string;
      /** Which provider resolved this metadata. Defaults to 'tmdb' for backward compatibility. */
      source?: dataSources;
      /** When omitted the existing poster is left unchanged. */
      poster?: string;
      title?: string;
      year?: number;
    }>) => {
      const show = state.mediaLibrary[action.payload.showName];
      if (show) {
        const source = action.payload.source ?? 'tmdb';
        const rawId = action.payload.providerId ?? action.payload.tmdbId;
        const id = rawId === undefined || rawId === '' ? null : rawId;
        if (source === 'tvdb') {
          show.ids.tvdb = id;
          show.ids.tmdb = null;
        } else {
          show.ids.tmdb = id;
          show.ids.tvdb = null;
        }
        if (action.payload.poster !== undefined) show.poster = action.payload.poster;
        if (action.payload.title) show.title = action.payload.title;
        if (action.payload.year) show.year = action.payload.year;
      } else {
        console.warn(`[libraryReducer] updateShowMetadata: show "${action.payload.showName}" not found`);
      }
    },
    updateMovieMetadata: (state, action: PayloadAction<{
      path: string;
      /** The provider-specific ID string (written to ids.tmdb or ids.tvdb based on source). */
      providerId?: string;
      /**
       * @deprecated Use `providerId` instead. Retained for backward compatibility.
       * When both are provided, `providerId` takes precedence.
       */
      tmdbId?: string;
      /** Which provider resolved this metadata. Defaults to 'tmdb' for backward compatibility. */
      source?: dataSources;
      /** When omitted the existing poster is left unchanged. */
      poster?: string;
    }>) => {
      const movie = state.movies.find((m) => m.path === action.payload.path);
      if (movie) {
        const source = action.payload.source ?? 'tmdb';
        const rawId = action.payload.providerId ?? action.payload.tmdbId;
        const id = rawId === undefined || rawId === '' ? null : rawId;
        if (source === 'tvdb') {
          movie.ids.tvdb = id;
          movie.ids.tmdb = null;
        } else {
          movie.ids.tmdb = id;
          movie.ids.tvdb = null;
        }
        if (action.payload.poster !== undefined) movie.poster = action.payload.poster;
      }
    },
    setMediaOverride: (state, action: PayloadAction<{ key: string; override: IMediaOverride }>) => {
      const existingOverride = state.mediaOverrides[action.payload.key] ?? {};
      const mergedOverride: IMediaOverride = {
        ...existingOverride,
        ...action.payload.override,
      };
      if ('tmdbId' in action.payload.override && action.payload.override.tmdbId !== undefined) {
        mergedOverride.tvdbId = undefined;
      } else if ('tvdbId' in action.payload.override && action.payload.override.tvdbId !== undefined) {
        mergedOverride.tmdbId = undefined;
      }
      state.mediaOverrides[action.payload.key] = mergedOverride;
    },
    clearMediaOverride: (state, action: PayloadAction<string>) => {
      delete state.mediaOverrides[action.payload];
    },
    /** Marks files (by `parsedPath`) as watched/listened at `watchedAt`; re-marking refreshes the timestamp. */
    markWatched: (state, action: PayloadAction<{ keys: string[]; watchedAt: number }>) => {
      for (const key of action.payload.keys) state.watched[key] = action.payload.watchedAt;
    },
    /** Clears the watched mark of files (by `parsedPath`); keys that were never marked are ignored. */
    markUnwatched: (state, action: PayloadAction<string[]>) => {
      for (const key of action.payload) delete state.watched[key];
    },
    /** Folds imported watched marks into the current ones, keeping the later timestamp per file. */
    mergeWatched: (state, action: PayloadAction<{ [key: string]: number }>) => {
      for (const [key, at] of Object.entries(action.payload)) {
        const existing = state.watched[key];
        if (existing === undefined || at > existing) state.watched[key] = at;
      }
    },
    /** Records where in-app listening of an audiobook stopped (replaces any previous point). */
    setListenProgress: (state, action: PayloadAction<{ folderKey: string; progress: IListenProgress }>) => {
      state.listenProgress[action.payload.folderKey] = action.payload.progress;
    },
    /** Forgets an audiobook's resume point (finished, or reset by the user). */
    clearListenProgress: (state, action: PayloadAction<string>) => {
      delete state.listenProgress[action.payload];
    },
    /** Folds imported resume points into the current ones, keeping the later `updatedAt` per audiobook. */
    mergeListenProgress: (state, action: PayloadAction<{ [folderKey: string]: IListenProgress }>) => {
      for (const [key, progress] of Object.entries(action.payload)) {
        const existing = state.listenProgress[key];
        if (existing === undefined || progress.updatedAt > existing.updatedAt) state.listenProgress[key] = progress;
      }
    },
    /** Records where in-app watching of a movie or episode stopped (replaces any previous point). */
    setWatchProgress: (state, action: PayloadAction<{ key: string; progress: IWatchProgress }>) => {
      state.watchProgress[action.payload.key] = action.payload.progress;
    },
    /** Forgets a video's resume point (watched, or reset by the user). */
    clearWatchProgress: (state, action: PayloadAction<string>) => {
      delete state.watchProgress[action.payload];
    },
    /** Folds imported resume points into the current ones, keeping the later `updatedAt` per video. */
    mergeWatchProgress: (state, action: PayloadAction<{ [key: string]: IWatchProgress }>) => {
      for (const [key, progress] of Object.entries(action.payload)) {
        const existing = state.watchProgress[key];
        if (existing === undefined || progress.updatedAt > existing.updatedAt) state.watchProgress[key] = progress;
      }
    },
    /** Merges known file lengths (seconds) in; invalid values are ignored and unchanged ones don't touch the state. */
    setFileDurations: (state, action: PayloadAction<{ [parsedPath: string]: number }>) => {
      for (const [key, seconds] of Object.entries(action.payload)) {
        if (!Number.isFinite(seconds) || seconds <= 0) continue;
        if (state.fileDurations[key] !== seconds) state.fileDurations[key] = seconds;
      }
    },
    /**
     * Stores probe results (batched). A probe whose fingerprint differs from the stored one means the
     * file changed, so that file's playback check is dropped too (it judged the old tracks).
     */
    setProbes: (state, action: PayloadAction<ProbeMap>) => {
      for (const [key, probe] of Object.entries(action.payload)) {
        const previous = state.probes[key];
        if (previous && previous.fingerprint !== probe.fingerprint) delete state.playbackChecks[key];
        state.probes[key] = probe;
      }
    },
    /** Stores playback checks (batched). */
    setPlaybackChecks: (state, action: PayloadAction<PlaybackCheckMap>) => {
      Object.assign(state.playbackChecks, action.payload);
    },
    /** Stores loudness measurements (batched). */
    setLoudnessEntries: (state, action: PayloadAction<LoudnessMap>) => {
      Object.assign(state.loudness, action.payload);
    },
    /** "Re-check everything": forgets this device's verdicts so the next run makes them again. */
    clearPlaybackChecks: (state) => {
      state.playbackChecks = {};
    },
    /** Drops the playback checks made under any other device profile (a new device, an OS update). */
    retainPlaybackChecksFor: (state, action: PayloadAction<string>) => {
      state.playbackChecks = retainKeys(state.playbackChecks, (_key, check: IPlaybackCheck) => check.deviceProfile === action.payload);
    },
    /**
     * Drops analysis data of files and items no longer in the library. FileScanner dispatches it
     * after a completed scan, once the new library is in place; items carried forward as
     * `unavailable` are still in it, so their data is kept. Untouched maps keep their identity.
     */
    pruneLibraryAnalysis: (state) => {
      const { filePaths, itemKeys } = analysisKeysInLibrary(state);
      state.probes = retainKeys(state.probes, (key) => filePaths.has(key));
      state.playbackChecks = retainKeys(state.playbackChecks, (key) => filePaths.has(key));
      state.loudness = retainKeys(state.loudness, (key) => itemKeys.has(key));
    },
    /**
     * Folds imported analysis facts in, keeping the newer entry per key (`probedAt` /
     * `measuredAt`). Playback checks are never imported: they belong to the device that made them.
     */
    mergeImportedAnalysis: (state, action: PayloadAction<{ probes?: ProbeMap; loudness?: LoudnessMap }>) => {
      for (const [key, probe] of Object.entries(action.payload.probes ?? {})) {
        const existing = state.probes[key];
        if (existing && existing.probedAt >= probe.probedAt) continue;
        if (existing && existing.fingerprint !== probe.fingerprint) delete state.playbackChecks[key];
        state.probes[key] = probe;
      }
      for (const [key, entry] of Object.entries(action.payload.loudness ?? {})) {
        const existing = state.loudness[key];
        if (!existing || entry.measuredAt > existing.measuredAt) state.loudness[key] = entry;
      }
    },
    /** "Clear analysis data": forgets every probe, check and measurement. */
    clearLibraryAnalysis: (state) => {
      state.probes = {};
      state.playbackChecks = {};
      state.loudness = {};
    },
    clearShowMetadata: (state, action: PayloadAction<string>) => {
      const show = state.mediaLibrary[action.payload];
      if (!show) return;
      show.poster = '';
      for (const season of Object.values(show.seasons) as IMediaSeason[]) {
        for (const ep of Object.values(season.episodes) as IMediaObject[]) {
          ep.resolvedTitle = undefined;
          ep.resolvedThumbnail = undefined;
        }
      }
    },
    clearMovieMetadata: (state, action: PayloadAction<string>) => {
      const movie = state.movies.find((m) => m.path === action.payload);
      if (!movie) return;
      movie.poster = '';
    },
    /** Drops a Personal video's looked-up title, channel and poster; the next scan restores sidecar data. */
    clearPersonalMetadata: (state, action: PayloadAction<string>) => {
      const video = state.personal.find((v) => v.path === action.payload);
      if (!video) return;
      video.resolvedTitle = undefined;
      video.channel = undefined;
      video.poster = '';
    },
    clearEpisodeMetadata: (state, action: PayloadAction<string>) => {
      for (const show of Object.values(state.mediaLibrary) as IMediaShow[]) {
        for (const season of Object.values(show.seasons) as IMediaSeason[]) {
          const episode = Object.values(season.episodes as { [key: string]: IMediaObject }).find((ep) => ep.path === action.payload);
          if (episode) {
            episode.resolvedTitle = undefined;
            episode.resolvedThumbnail = undefined;
            return;
          }
        }
      }
    },
    /** Records when an episode was last opened in an external player, keyed by its file path. */
    setEpisodeLastOpened: (state, action: PayloadAction<{ path: string; lastOpened: number }>) => {
      for (const show of Object.values(state.mediaLibrary) as IMediaShow[]) {
        for (const season of Object.values(show.seasons) as IMediaSeason[]) {
          const episode = Object.values(season.episodes as { [key: string]: IMediaObject }).find((ep) => ep.path === action.payload.path);
          if (episode) {
            episode.lastOpened = action.payload.lastOpened;
            return;
          }
        }
      }
    },
    /** Records when a movie was last opened in an external player, keyed by its file path. */
    setMovieLastOpened: (state, action: PayloadAction<{ path: string; lastOpened: number }>) => {
      const movie = state.movies.find((m) => m.path === action.payload.path);
      if (movie) movie.lastOpened = action.payload.lastOpened;
    },
    /** Records when a Personal video was last opened, keyed by its file path. */
    setPersonalLastOpened: (state, action: PayloadAction<{ path: string; lastOpened: number }>) => {
      const video = state.personal.find((v) => v.path === action.payload.path);
      if (video) video.lastOpened = action.payload.lastOpened;
    },
    /** Records when an audiobook (any of its parts) was last opened in an external player. */
    setAudiobookLastOpened: (state, action: PayloadAction<{ folderKey: string; lastOpened: number }>) => {
      const audiobook = state.audiobooks.find((a) => a.folderKey === action.payload.folderKey);
      if (audiobook) audiobook.lastOpened = action.payload.lastOpened;
    },
    /**
     * Clears the TV library, movie list, audiobooks and Personal videos.  Dispatched at the start
     * of each scan so stale data is not shown before streaming results arrive.
     */
    clearLibraryAndMovies: (state) => {
      state.mediaLibrary = {};
      state.movies = [];
      state.audiobooks = [];
      state.personal = [];
      state.personalFolderPosters = {};
    },
    /**
     * Incrementally upserts a batch of TV episodes into the library.
     * Creates show and season scaffolding as needed; skips duplicate episode keys.
     * Used to stream discovered episodes to the UI during scanning.
     */
    mergeEpisodeBatch: (state, action: PayloadAction<MergeEpisodePayload[]>) => {
      for (const { showName, rawShowName, folderYear, folderPoster, seasonKey, seasonNumber, episodeKey, episode, metadataSource } of action.payload) {
        if (!state.mediaLibrary[showName]) {
          state.mediaLibrary[showName] = {
            ids: { tvdb: null, imdb: null, tmdb: null },
            title: showName,
            year: folderYear,
            poster: folderPoster,
            seasons: {},
            rawNames: rawShowName !== showName ? [rawShowName] : [],
            metadataSource,
          };
        } else {
          if (folderPoster && !state.mediaLibrary[showName].poster) {
            // Back-fill poster for a show that was created without one
            state.mediaLibrary[showName].poster = folderPoster;
          }
          if (folderYear > 0 && !state.mediaLibrary[showName].year) {
            // Back-fill year extracted from folder name
            state.mediaLibrary[showName].year = folderYear;
          }
          // Track raw names that were merged under this canonical key
          if (rawShowName !== showName) {
            if (!state.mediaLibrary[showName].rawNames) {
              state.mediaLibrary[showName].rawNames = [rawShowName];
            } else if (!state.mediaLibrary[showName].rawNames!.includes(rawShowName)) {
              state.mediaLibrary[showName].rawNames!.push(rawShowName);
            }
          }
        }
        if (!state.mediaLibrary[showName].seasons[seasonKey]) {
          state.mediaLibrary[showName].seasons[seasonKey] = {
            ids: { tvdb: null, imdb: null, tmdb: null },
            seasonNumber,
            episodes: {},
          };
        }
        if (!state.mediaLibrary[showName].seasons[seasonKey].episodes[episodeKey]) {
          state.mediaLibrary[showName].seasons[seasonKey].episodes[episodeKey] = episode;
        }
      }
    },
    /**
     * Appends a batch of movies to the movie list.
     * Deduplicates by path so re-scanning a source that overlaps another is safe.
     */
    appendMovieBatch: (state, action: PayloadAction<IMediaObject[]>) => {
      const existingPaths = new Set(state.movies.map((m) => m.path));
      for (const movie of action.payload) {
        if (!existingPaths.has(movie.path)) {
          state.movies.push(movie);
          existingPaths.add(movie.path);
        }
      }
    },
    /** Updates the poster URI for a show (e.g. when a local poster file is found during scanning). */
    updateShowPoster: (state, action: PayloadAction<{ showName: string; poster: string }>) => {
      const show = state.mediaLibrary[action.payload.showName];
      if (show) show.poster = action.payload.poster;
    },
    /** Updates the poster URI for a single movie by its file path. */
    setMoviePoster: (state, action: PayloadAction<{ path: string; poster: string }>) => {
      const movie = state.movies.find((m) => m.path === action.payload.path);
      if (movie) movie.poster = action.payload.poster;
    },
    /**
     * Merges one or more duplicate show entries into a single canonical entry.
     * All seasons and episodes from the removed entries are folded into `keepKey`;
     * existing episodes at the same key are not overwritten.  Called after TMDB
     * enrichment detects that multiple library keys share the same TMDB ID.
     */
    mergeDuplicateShows: (state, action: PayloadAction<{ keepKey: string; removeKeys: string[] }>) => {
      const { keepKey, removeKeys } = action.payload;
      const keepShow = state.mediaLibrary[keepKey];
      if (!keepShow) return;
      for (const removeKey of removeKeys) {
        const removeShow = state.mediaLibrary[removeKey];
        if (!removeShow) continue;
        // Merge seasons and episodes
        for (const [seasonKey, season] of Object.entries(removeShow.seasons) as [string, IMediaSeason][]) {
          if (!keepShow.seasons[seasonKey]) {
            keepShow.seasons[seasonKey] = season;
          } else {
            for (const [epKey, ep] of Object.entries(season.episodes)) {
              if (!keepShow.seasons[seasonKey].episodes[epKey]) {
                keepShow.seasons[seasonKey].episodes[epKey] = ep;
              }
            }
          }
        }
        // Accumulate raw names for provenance tracking
        if (!keepShow.rawNames) keepShow.rawNames = [];
        const existingRaw = new Set(keepShow.rawNames);
        for (const n of (removeShow.rawNames && removeShow.rawNames.length > 0 ? removeShow.rawNames : [removeKey])) {
          if (!existingRaw.has(n)) {
            keepShow.rawNames.push(n);
            existingRaw.add(n);
          }
        }
        // Use the removed show's poster if the keep show has none
        if (!keepShow.poster && removeShow.poster) {
          keepShow.poster = removeShow.poster;
        }
        delete state.mediaLibrary[removeKey];
      }
    },
    /**
     * Clears all user-supplied overrides (title, sortTitle, tmdbId, year, poster)
     * for every show, movie, and episode. Does not touch library data or disk files.
     */
    clearAllOverrides: (state) => {
      state.mediaOverrides = {};
    },
    /**
     * Clears provider-sourced episode metadata (title and thumbnail) for every
     * episode in every season of the specified show. Called before re-enriching a show
     * after a manual rematch so stale data from the old match does not persist.
     */
    clearShowEpisodeMetadata: (state, action: PayloadAction<string>) => {
      const show = state.mediaLibrary[action.payload];
      if (!show) return;
      for (const season of Object.values(show.seasons) as IMediaSeason[]) {
        for (const ep of Object.values(season.episodes) as IMediaObject[]) {
          ep.resolvedTitle = undefined;
          ep.resolvedThumbnail = undefined;
        }
      }
    },
    /**
     * Clears all cached poster data:
     * - Removes the `poster` field from every entry in `mediaOverrides`.
     * - Resets the poster URI to an empty string for every show, movie, audiobook and Personal video
     *   (and drops the Personal folder posters).
     * - Clears provider-sourced episode thumbnails from every episode.
     * Call this after deleting the smb_posters and smb_thumbnails_tmdb directories from disk.
     */
    clearPosterOverrides: (state) => {
      for (const key of Object.keys(state.mediaOverrides)) {
        delete state.mediaOverrides[key].poster;
      }
      for (const show of Object.values(state.mediaLibrary) as IMediaShow[]) {
        show.poster = '';
        for (const season of Object.values(show.seasons) as IMediaSeason[]) {
          for (const ep of Object.values(season.episodes) as IMediaObject[]) {
            ep.resolvedThumbnail = undefined;
          }
        }
      }
      for (const movie of state.movies) {
        movie.poster = '';
      }
      for (const audiobook of state.audiobooks) {
        audiobook.poster = '';
      }
      for (const video of state.personal) {
        video.poster = '';
      }
      state.personalFolderPosters = {};
    },
    /**
     * Batch-updates episode metadata (title and/or thumbnail) for all
     * episodes in one season fetched from the provider season endpoint.
     * This is dispatched once per season after a single API call, avoiding
     * the need for individual per-episode API calls.
     */
    updateSeasonEpisodeMetadata: (
      state,
      action: PayloadAction<{
        showName: string;
        seasonKey: string;
        episodeUpdates: { [episodeKey: string]: { resolvedTitle?: string; resolvedThumbnail?: string } };
      }>,
    ) => {
      const { showName, seasonKey, episodeUpdates } = action.payload;
      const season = state.mediaLibrary[showName]?.seasons[seasonKey];
      if (!season) return;
      for (const [epKey, update] of Object.entries(episodeUpdates)) {
        const ep = season.episodes[epKey];
        if (!ep) continue;
        if (update.resolvedTitle !== undefined) ep.resolvedTitle = update.resolvedTitle;
        if (update.resolvedThumbnail !== undefined) ep.resolvedThumbnail = update.resolvedThumbnail;
      }
    },
    /**
     * Clears all cached TVDB poster and episode thumbnail data:
     * - Resets the poster URI to empty for shows whose metadata source is 'tvdb'.
     * - Clears provider-sourced episode thumbnails from every episode for TVDB-sourced shows.
     * Call this after deleting the smb_posters_tvdb and smb_thumbnails_tvdb directories from disk.
     */
    clearTvdbPosterOverrides: (state) => {
      for (const show of Object.values(state.mediaLibrary) as IMediaShow[]) {
        if (show.metadataSource === 'tvdb') {
          show.poster = '';
          for (const season of Object.values(show.seasons) as IMediaSeason[]) {
            for (const ep of Object.values(season.episodes) as IMediaObject[]) {
              ep.resolvedThumbnail = undefined;
            }
          }
        }
      }
    },
  },
})

export const { hydrateLibrary, setMediaLibrary, setMovies, setAudiobooks, setPersonal, setPersonalFolderPosters, updatePersonalMetadata, clearPersonalMetadata, setPersonalLastOpened, appendAudiobookBatch, setAudiobookPoster, updateAudiobookMetadata, clearAudiobookMetadata, setThumbnail, clearThumbnails, updateShowMetadata, updateMovieMetadata, setMediaOverride, clearMediaOverride, markWatched, markUnwatched, mergeWatched, setListenProgress, clearListenProgress, mergeListenProgress, setWatchProgress, clearWatchProgress, mergeWatchProgress, setFileDurations, setProbes, setPlaybackChecks, setLoudnessEntries, retainPlaybackChecksFor, clearPlaybackChecks, pruneLibraryAnalysis, mergeImportedAnalysis, clearLibraryAnalysis, clearShowMetadata, clearMovieMetadata, clearEpisodeMetadata, setEpisodeLastOpened, setMovieLastOpened, setAudiobookLastOpened, clearLibraryAndMovies, mergeEpisodeBatch, appendMovieBatch, updateShowPoster, setMoviePoster, mergeDuplicateShows, clearPosterOverrides, clearTvdbPosterOverrides, clearAllOverrides, updateSeasonEpisodeMetadata, clearShowEpisodeMetadata } = settingsSlice.actions;

// Other code such as selectors can use the imported `RootState` type
export const selectMediaLibrary = (state: RootState) => state.libraryReducer.mediaLibrary;
export const selectMovies = (state: RootState) => state.libraryReducer.movies;
export const selectAudiobooks = (state: RootState) => state.libraryReducer.audiobooks ?? [];
export const selectPersonal = (state: RootState) => state.libraryReducer.personal ?? [];
export const selectPersonalFolderPosters = (state: RootState) => state.libraryReducer.personalFolderPosters ?? {};
export const selectThumbnails = (state: RootState) => state.libraryReducer.thumbnails;
export const selectMediaOverrides = (state: RootState) => state.libraryReducer.mediaOverrides;
export const selectWatched = (state: RootState) => state.libraryReducer.watched;
export const selectListenProgress = (state: RootState) => state.libraryReducer.listenProgress;
export const selectFileDurations = (state: RootState) => state.libraryReducer.fileDurations;
export const selectWatchProgress = (state: RootState) => state.libraryReducer.watchProgress;
export const selectProbes = (state: RootState) => state.libraryReducer.probes ?? {};
export const selectPlaybackChecks = (state: RootState) => state.libraryReducer.playbackChecks ?? {};
export const selectLoudness = (state: RootState) => state.libraryReducer.loudness ?? {};
/** Stored facts for one file (`parsedPath`). */
export const selectProbe = (state: RootState, parsedPath: string) => selectProbes(state)[parsedPath];
/** This device's verdicts for one file, or undefined when there are none or they were made under another profile. */
export const selectPlaybackCheck = (state: RootState, parsedPath: string, deviceProfile: string) => {
  const check = selectPlaybackChecks(state)[parsedPath];
  return check && check.deviceProfile === deviceProfile ? check : undefined;
};
/** Loudness of one item, keyed like `mediaOverrides` (`movie:<parsedPath>`, `audiobook:<folderKey>`, ...). */
export const selectLoudnessForKey = (state: RootState, itemKey: string) => selectLoudness(state)[itemKey];

/** True when `keys` is non-empty and every key is marked watched (an empty folder is never "all watched"). */
export function areAllWatched(watched: { [key: string]: number }, keys: readonly string[]): boolean {
  return keys.length > 0 && keys.every((key) => watched[key] !== undefined);
}

/** Watch keys (file `parsedPath`s) of a season's episodes, skipping episodes the user hid. */
export function getSeasonWatchKeys(season: IMediaSeason, overrides: { [key: string]: IMediaOverride } = {}): string[] {
  return (Object.values(season.episodes) as IMediaObject[])
    .filter((ep) => !overrides[`episode:${ep.parsedPath}`]?.hidden)
    .map((ep) => ep.parsedPath);
}

/** Watch keys of every episode across all of a show's seasons, skipping hidden episodes. */
export function getShowWatchKeys(show: IMediaShow, overrides: { [key: string]: IMediaOverride } = {}): string[] {
  return (Object.values(show.seasons) as IMediaSeason[]).flatMap((season) => getSeasonWatchKeys(season, overrides));
}

/** Watch keys of an audiobook's audio parts (stray non-audio entries are not parts). */
export function getAudiobookWatchKeys(audiobook: IMediaAudiobook): string[] {
  return audioPartFiles(audiobook.files).map((file) => file.parsedPath);
}

/** Latest `lastOpened` timestamp among a season's episodes, or undefined if none were ever opened. */
export function getSeasonLastOpened(season: IMediaSeason): number | undefined {
  let latest: number | undefined;
  for (const ep of Object.values(season.episodes) as IMediaObject[]) {
    if (ep.lastOpened !== undefined && (latest === undefined || ep.lastOpened > latest)) {
      latest = ep.lastOpened;
    }
  }
  return latest;
}

/** Latest `lastOpened` timestamp inherited from any episode across all of a show's seasons. */
export function getShowLastOpened(show: IMediaShow): number | undefined {
  let latest: number | undefined;
  for (const season of Object.values(show.seasons) as IMediaSeason[]) {
    const seasonLatest = getSeasonLastOpened(season);
    if (seasonLatest !== undefined && (latest === undefined || seasonLatest > latest)) {
      latest = seasonLatest;
    }
  }
  return latest;
}

/** Latest `firstDetected` timestamp among a season's episodes, inherited by the season. */
export function getSeasonFirstDetected(season: IMediaSeason): number | undefined {
  let latest: number | undefined;
  for (const ep of Object.values(season.episodes) as IMediaObject[]) {
    if (ep.firstDetected !== undefined && (latest === undefined || ep.firstDetected > latest)) {
      latest = ep.firstDetected;
    }
  }
  return latest;
}

/** Latest `firstDetected` timestamp inherited from any episode across all of a show's seasons. */
export function getShowFirstDetected(show: IMediaShow): number | undefined {
  let latest: number | undefined;
  for (const season of Object.values(show.seasons) as IMediaSeason[]) {
    const seasonLatest = getSeasonFirstDetected(season);
    if (seasonLatest !== undefined && (latest === undefined || seasonLatest > latest)) {
      latest = seasonLatest;
    }
  }
  return latest;
}

/**
 * Applies several library actions as ONE dispatch, so store subscribers (library autosave,
 * every mounted browse screen) are notified once for the whole batch instead of once per
 * action. Used by MetadataService to coalesce its per-item metadata updates during enrichment.
 */
export const applyLibraryActions = createAction<UnknownAction[]>('settings/applyLibraryActions');

export default function libraryReducer(state: LibraryState | undefined, action: Action): LibraryState {
  if (applyLibraryActions.match(action)) {
    return action.payload.reduce<LibraryState>((acc, a) => settingsSlice.reducer(acc, a), state ?? settingsSlice.getInitialState());
  }
  return settingsSlice.reducer(state, action);
}