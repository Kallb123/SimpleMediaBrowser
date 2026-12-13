import { createSelector, createSlice, PayloadAction } from '@reduxjs/toolkit'
import { ALL_BEDTIME_DAYS, DEFAULT_BEDTIME_SLOT } from '@/utils/bedtime'
import type { RootState } from './store'
import { recordStageTimings } from '@/scripts/libraryAnalysis'
import type { AnalysisStage, AnalysisTimings } from '@/scripts/libraryAnalysis'
import { DEFAULT_NORMALISATION } from '@/scripts/LoudnessPlanner'
import type { LoudnessCategory, NormalisationOptions, TargetSettings } from '@/scripts/LoudnessPlanner'

/** A bedtime window that repeats on the given weekdays (0 = Sunday … 6 = Saturday, JS getDay order). */
export interface BedtimeSlot {
  /** Sorted ascending, unique, each 0..6. A window that crosses midnight belongs to the day it starts on. */
  days: number[]
  /** "HH:MM" local time at which the window starts. */
  start: string
  /** "HH:MM" local time at which the window ends; earlier than `start` means it runs overnight into the next day. */
  end: string
}
export type contentTypes = 'tv' | 'movie' | 'audiobook' | 'personal';
export type dataSources = 'tmdb' | 'tvdb';
export type viewTypes = 'flat' | 'show' | 'show+season' | 'show/season';
export type viewOrientations = 'poster' | 'list';
export type defaultPages = 'home' | 'tv' | 'movies' | 'audiobooks' | 'personal';
/** How the Personal library is browsed: mirroring the on-disk folder tree, or as one flat list of videos. */
export type personalLayouts = 'folders' | 'flat';
export type appColorSchemes = 'light' | 'dark' | 'system';
/** How audiobooks are played: in the app's own player (with resume) or handed to an external app. */
export type audiobookPlayers = 'inapp' | 'external';
/** How movies and episodes are played: in the app's own player (with resume) or handed to an external app. */
export type videoPlayers = 'inapp' | 'external';
/**
 * Temporary experiment switch for issue 244. 'legacy' keeps focused inputs clear of the keyboard with
 * `useKeyboardAwareScroll` + `KeyboardAvoidingView`; 'library' uses react-native-keyboard-controller's
 * `KeyboardAwareScrollView` instead.
 */
export type keyboardHandlingModes = 'legacy' | 'library';
/**
 * What the in-app video player does when an episode reaches its end credits: nothing, offer the
 * next episode ("Up next" card), or offer it and start it automatically after a countdown.
 */
export type videoAutoPlayNextModes = 'off' | 'prompt' | 'countdown';
export type sortOrders = 'alphabetical' | 'reverseAlphabetical' | 'lastOpened' | 'reverseLastOpened' | 'recentlyAdded';

export interface IMediaSource {
  uri: string;
  contentType: contentTypes;
  /**
   * Metadata provider to use for this library folder.
   * When absent the global `dataSource` setting is used.
   */
  metadataSource?: dataSources;
}

// Define a type for the slice state
interface SettingsState {
  settingsPassword: string | null
  mediaSources: IMediaSource[]
  dataSource: dataSources
  viewType: viewTypes
  viewScale: number
  viewOrientation: viewOrientations
  tmdbApiKey: string | null
  tvdbApiKey: string | null
  tvdbPin: string | null
  defaultPage: defaultPages
  enablePosterFetching: boolean
  enableThumbnailGeneration: boolean
  rescanOnStartup: boolean
  fetchEpisodeNames: boolean
  fetchEpisodeThumbnails: boolean
  appColorScheme: appColorSchemes
  sortOrder: sortOrders
  bedtimeEnabled: boolean
  /** When bedtime mode applies: each slot is a start/end window that repeats on some weekdays. */
  bedtimeSlots: BedtimeSlot[]
  /** Pre-#257 single window ("HH:MM"); only read as a migration fallback when `bedtimeSlots` is missing. */
  bedtimeStart?: string
  bedtimeEnd?: string
  /** Content types that stay accessible while bedtime mode is in effect. */
  bedtimeAllowedTypes: contentTypes[]
  videoPlayer: videoPlayers
  audiobookPlayer: audiobookPlayers
  keyboardHandling: keyboardHandlingModes
  /** In-app audiobook playback speed (1 = normal). */
  audiobookPlaybackRate: number
  /** Seconds the in-app audiobook player steps back when resuming after a pause; 0 = off. */
  audiobookRewindSeconds: number
  /**
   * Preferred subtitle language for the in-app video player: null = never chosen (keep the
   * player's default), 'off' = subtitles turned off, otherwise a language code from the track.
   */
  videoSubtitleLanguage: string | null
  /** Preferred audio language for the in-app video player; null = never chosen (keep the default). */
  videoAudioLanguage: string | null
  /** Show the resume progress bar on movie / episode tiles and rows. */
  videoShowProgressBar: boolean
  /** Offer the subtitle / audio track picker (and apply the remembered languages) in the in-app video player. */
  videoTrackPickerEnabled: boolean
  /** Offer a playback speed control in the in-app video player (off = always normal speed). */
  videoSpeedControlEnabled: boolean
  videoExternalAppButtonEnabled: boolean
  /** In-app video playback speed (1 = normal), remembered across videos. */
  videoPlaybackRate: number
  videoAutoPlayNext: videoAutoPlayNextModes
  /** Show a sort-order dropdown in the drawer (sidebar) for quick switching. */
  showSidebarSort: boolean
  personalLayout: personalLayouts
  /**
   * Library analysis parts (docs/library-analysis-plan.md §3.5). Analysis runs while at least one
   * is on; there is no master switch. Normalisation is stored but has no measuring stage until M5.
   */
  libraryAnalysis: LibraryAnalysisSettings
  /** This device's measured cost per analysis stage, for the time estimate (§3.4). Null until something ran. */
  libraryAnalysisTimings: AnalysisTimings | null
  /** This device's profile hash and display HDR types, as the analysis service last read them (issue checks). */
  libraryAnalysisDevice: LibraryAnalysisDevice | null
  /** How the loudness targets are chosen (plan §7.2); null until changed from the defaults (`auto` for both). */
  loudnessTargets: LoudnessTargets | null
  /** Show the players' "Full volume" button (escapes normalisation for what is playing). Off by default. */
  fullVolumeButtonEnabled: boolean
  /**
   * Keep analysis runs going with the screen off (plan M8): a foreground service with a progress
   * notification holds the device instead of keeping the screen on. On by default.
   */
  libraryAnalysisScreenOff: boolean
}

export type LoudnessTargets = Record<LoudnessCategory, TargetSettings>

export interface LibraryAnalysisDevice {
  profileHash: string
  hdrTypes: string[]
}

export interface LibraryAnalysisSettings {
  compatibility: boolean
  normalisation: boolean
}

// Define the initial state using that type
const initialState: SettingsState = {
  settingsPassword: null,
  mediaSources: [],
  dataSource: 'tmdb',
  viewType: 'show/season',
  viewScale: 5,
  viewOrientation: 'poster',
  tmdbApiKey: null,
  tvdbApiKey: null,
  tvdbPin: null,
  defaultPage: 'home',
  enablePosterFetching: true,
  enableThumbnailGeneration: false,
  rescanOnStartup: true,
  fetchEpisodeNames: true,
  fetchEpisodeThumbnails: true,
  appColorScheme: 'system',
  sortOrder: 'alphabetical',
  bedtimeEnabled: false,
  bedtimeSlots: [{ ...DEFAULT_BEDTIME_SLOT, days: [...ALL_BEDTIME_DAYS] }],
  bedtimeAllowedTypes: ['audiobook'],
  videoPlayer: 'inapp',
  audiobookPlayer: 'inapp',
  keyboardHandling: 'legacy',
  audiobookPlaybackRate: 1,
  audiobookRewindSeconds: 10,
  videoSubtitleLanguage: null,
  videoAudioLanguage: null,
  videoShowProgressBar: true,
  videoTrackPickerEnabled: true,
  videoSpeedControlEnabled: true,
  videoExternalAppButtonEnabled: true,
  videoPlaybackRate: 1,
  videoAutoPlayNext: 'prompt',
  showSidebarSort: false,
  personalLayout: 'folders',
  libraryAnalysis: { compatibility: false, normalisation: false },
  libraryAnalysisTimings: null,
  libraryAnalysisDevice: null,
  loudnessTargets: null,
  fullVolumeButtonEnabled: false,
  libraryAnalysisScreenOff: true,
}

// Stable fallback for persisted state that predates bedtime mode, so selectors don't
// return a fresh array (and force re-renders) on every call.
const DEFAULT_BEDTIME_ALLOWED_TYPES: contentTypes[] = ['audiobook'];

export const settingsSlice = createSlice({
  name: 'settings',
  // `createSlice` will infer the state type from the `initialState` argument
  initialState,
  reducers: {
    // Use the PayloadAction type to declare the contents of `action.payload`
    addMediaSource: (state, action: PayloadAction<IMediaSource>) => {
      state.mediaSources.push(action.payload);
    },
    removeMediaSource: (state, action: PayloadAction<string>) => {
      state.mediaSources = state.mediaSources.filter((s) => s.uri !== action.payload);
    },
    updateMediaSourceMetadata: (state, action: PayloadAction<{ uri: string; metadataSource: dataSources | undefined }>) => {
      const source = state.mediaSources.find((s) => s.uri === action.payload.uri);
      if (source) {
        source.metadataSource = action.payload.metadataSource;
      }
    },
    setPassword: (state, action: PayloadAction<string | null>) => {
      state.settingsPassword = action.payload;
    },
    setDataSource: (state, action: PayloadAction<dataSources>) => {
      state.dataSource = action.payload;
    },
    setMediaStructure: (state, action: PayloadAction<viewTypes>) => {
      state.viewType = action.payload;
    },
    setViewOrientation: (state, action: PayloadAction<viewOrientations>) => {
      state.viewOrientation = action.payload;
    },
    setViewScale: (state, action: PayloadAction<number>) => {
      state.viewScale = action.payload;
    },
    setTmdbApiKey: (state, action: PayloadAction<string | null>) => {
      state.tmdbApiKey = action.payload;
    },
    setTvdbApiKey: (state, action: PayloadAction<string | null>) => {
      state.tvdbApiKey = action.payload;
    },
    setTvdbPin: (state, action: PayloadAction<string | null>) => {
      state.tvdbPin = action.payload;
    },
    setDefaultPage: (state, action: PayloadAction<defaultPages>) => {
      state.defaultPage = action.payload;
    },
    setEnablePosterFetching: (state, action: PayloadAction<boolean>) => {
      state.enablePosterFetching = action.payload;
    },
    setEnableThumbnailGeneration: (state, action: PayloadAction<boolean>) => {
      state.enableThumbnailGeneration = action.payload;
    },
    setRescanOnStartup: (state, action: PayloadAction<boolean>) => {
      state.rescanOnStartup = action.payload;
    },
    setFetchEpisodeNames: (state, action: PayloadAction<boolean>) => {
      state.fetchEpisodeNames = action.payload;
    },
    setFetchEpisodeThumbnails: (state, action: PayloadAction<boolean>) => {
      state.fetchEpisodeThumbnails = action.payload;
    },
    setAppColorScheme: (state, action: PayloadAction<appColorSchemes>) => {
      state.appColorScheme = action.payload;
    },
    setSortOrder: (state, action: PayloadAction<sortOrders>) => {
      state.sortOrder = action.payload;
    },
    setBedtimeEnabled: (state, action: PayloadAction<boolean>) => {
      state.bedtimeEnabled = action.payload;
    },
    setBedtimeSlots: (state, action: PayloadAction<BedtimeSlot[]>) => {
      state.bedtimeSlots = action.payload;
      delete state.bedtimeStart;
      delete state.bedtimeEnd;
    },
    setBedtimeAllowedTypes: (state, action: PayloadAction<contentTypes[]>) => {
      state.bedtimeAllowedTypes = action.payload;
    },
    setVideoPlayer: (state, action: PayloadAction<videoPlayers>) => {
      state.videoPlayer = action.payload;
    },
    setAudiobookPlayer: (state, action: PayloadAction<audiobookPlayers>) => {
      state.audiobookPlayer = action.payload;
    },
    setKeyboardHandling: (state, action: PayloadAction<keyboardHandlingModes>) => {
      state.keyboardHandling = action.payload;
    },
    setAudiobookPlaybackRate: (state, action: PayloadAction<number>) => {
      if (!Number.isFinite(action.payload)) return;
      state.audiobookPlaybackRate = Math.min(2, Math.max(0.5, action.payload));
    },
    setAudiobookRewindSeconds: (state, action: PayloadAction<number>) => {
      if (!Number.isFinite(action.payload)) return;
      state.audiobookRewindSeconds = Math.min(300, Math.max(0, Math.round(action.payload)));
    },
    setVideoSubtitleLanguage: (state, action: PayloadAction<string | null>) => {
      state.videoSubtitleLanguage = action.payload;
    },
    setVideoAudioLanguage: (state, action: PayloadAction<string | null>) => {
      state.videoAudioLanguage = action.payload;
    },
    setVideoShowProgressBar: (state, action: PayloadAction<boolean>) => {
      state.videoShowProgressBar = action.payload;
    },
    setVideoTrackPickerEnabled: (state, action: PayloadAction<boolean>) => {
      state.videoTrackPickerEnabled = action.payload;
    },
    setVideoSpeedControlEnabled: (state, action: PayloadAction<boolean>) => {
      state.videoSpeedControlEnabled = action.payload;
    },
    setVideoExternalAppButtonEnabled: (state, action: PayloadAction<boolean>) => {
      state.videoExternalAppButtonEnabled = action.payload;
    },
    setVideoPlaybackRate: (state, action: PayloadAction<number>) => {
      if (!Number.isFinite(action.payload)) return;
      state.videoPlaybackRate = Math.min(2, Math.max(0.5, action.payload));
    },
    setVideoAutoPlayNext: (state, action: PayloadAction<videoAutoPlayNextModes>) => {
      state.videoAutoPlayNext = action.payload;
    },
    setShowSidebarSort: (state, action: PayloadAction<boolean>) => {
      state.showSidebarSort = action.payload;
    },
    setPersonalLayout: (state, action: PayloadAction<personalLayouts>) => {
      state.personalLayout = action.payload;
    },
    /** Turns library analysis parts on or off; fields left out keep their value. */
    setLibraryAnalysis: (state, action: PayloadAction<Partial<LibraryAnalysisSettings>>) => {
      const current = state.libraryAnalysis ?? DEFAULT_LIBRARY_ANALYSIS;
      state.libraryAnalysis = { ...current, ...action.payload };
    },
    /** Folds measured per-item stage times (wall ms) into this device's averages. */
    recordLibraryAnalysisTimings: (state, action: PayloadAction<{ deviceProfile: string; samples: { stage: AnalysisStage; ms: number }[] }>) => {
      state.libraryAnalysisTimings = recordStageTimings(state.libraryAnalysisTimings, action.payload.deviceProfile, action.payload.samples);
    },
    setLibraryAnalysisDevice: (state, action: PayloadAction<LibraryAnalysisDevice>) => {
      state.libraryAnalysisDevice = action.payload;
    },
    setFullVolumeButtonEnabled: (state, action: PayloadAction<boolean>) => {
      state.fullVolumeButtonEnabled = action.payload;
    },
    setLibraryAnalysisScreenOff: (state, action: PayloadAction<boolean>) => {
      state.libraryAnalysisScreenOff = action.payload;
    },
    /** Changes how one loudness target is chosen; fields left out keep their value. */
    setLoudnessTarget: (state, action: PayloadAction<{ category: LoudnessCategory; settings: Partial<TargetSettings> }>) => {
      const current = state.loudnessTargets ?? { video: DEFAULT_NORMALISATION.video, audiobook: DEFAULT_NORMALISATION.audiobook };
      const { category, settings } = action.payload;
      state.loudnessTargets = { ...current, [category]: { ...current[category], ...settings } };
    },
  },
})

export const { addMediaSource, removeMediaSource, updateMediaSourceMetadata, setPassword, setDataSource, setMediaStructure, setViewOrientation, setViewScale, setTmdbApiKey, setTvdbApiKey, setTvdbPin, setDefaultPage, setEnablePosterFetching, setEnableThumbnailGeneration, setRescanOnStartup, setFetchEpisodeNames, setFetchEpisodeThumbnails, setAppColorScheme, setSortOrder, setBedtimeEnabled, setBedtimeSlots, setBedtimeAllowedTypes, setVideoPlayer, setAudiobookPlayer, setKeyboardHandling, setAudiobookPlaybackRate, setAudiobookRewindSeconds, setVideoSubtitleLanguage, setVideoAudioLanguage, setVideoShowProgressBar, setVideoTrackPickerEnabled, setVideoSpeedControlEnabled, setVideoExternalAppButtonEnabled, setVideoPlaybackRate, setVideoAutoPlayNext, setShowSidebarSort, setPersonalLayout, setLibraryAnalysis, recordLibraryAnalysisTimings, setLibraryAnalysisDevice, setLoudnessTarget, setFullVolumeButtonEnabled, setLibraryAnalysisScreenOff } = settingsSlice.actions;

// Other code such as selectors can use the imported `RootState` type
export const selectMediaSources = (state: RootState) => state.settingsReducer.mediaSources ?? [];
export const selectPassword = (state: RootState) => state.settingsReducer.settingsPassword ?? null;
export const selectDataSource = (state: RootState) => state.settingsReducer.dataSource ?? 'tmdb';
export const selectMediaStructure = (state: RootState) => state.settingsReducer.viewType ?? 'show/season';
export const selectViewOrientation = (state: RootState): viewOrientations => {
  const v = state.settingsReducer.viewOrientation;
  // Coerce legacy 'banner' value (persisted before the Poster/List change) to 'poster'.
  return (v === 'poster' || v === 'list') ? v : 'poster';
};
export const selectViewScale = (state: RootState) => state.settingsReducer.viewScale ?? 5;
export const selectTmdbApiKey = (state: RootState) => state.settingsReducer.tmdbApiKey ?? null;
export const selectTvdbApiKey = (state: RootState) => state.settingsReducer.tvdbApiKey ?? null;
export const selectTvdbPin = (state: RootState) => state.settingsReducer.tvdbPin ?? null;
export const selectDefaultPage = (state: RootState) => state.settingsReducer.defaultPage ?? 'home';
export const selectEnablePosterFetching = (state: RootState) => state.settingsReducer.enablePosterFetching ?? true;
export const selectEnableThumbnailGeneration = (state: RootState) => state.settingsReducer.enableThumbnailGeneration ?? false;
export const selectRescanOnStartup = (state: RootState) => state.settingsReducer.rescanOnStartup ?? true;
export const selectFetchEpisodeNames = (state: RootState) => state.settingsReducer.fetchEpisodeNames ?? true;
export const selectFetchEpisodeThumbnails = (state: RootState) => state.settingsReducer.fetchEpisodeThumbnails ?? true;
export const selectAppColorScheme = (state: RootState): appColorSchemes =>
  (state.settingsReducer.appColorScheme ?? 'system') as appColorSchemes;
export const selectSortOrder = (state: RootState): sortOrders =>
  (state.settingsReducer.sortOrder ?? 'alphabetical') as sortOrders;
export const selectVideoPlayer = (state: RootState): videoPlayers => state.settingsReducer.videoPlayer ?? 'inapp';
export const selectAudiobookPlayer = (state: RootState): audiobookPlayers => state.settingsReducer.audiobookPlayer ?? 'inapp';
// Anything but 'library' (missing, or a stale/corrupt persisted value) means the existing behaviour.
export const selectKeyboardHandling = (state: RootState): keyboardHandlingModes =>
  state.settingsReducer.keyboardHandling === 'library' ? 'library' : 'legacy';
export const selectAudiobookPlaybackRate = (state: RootState): number => state.settingsReducer.audiobookPlaybackRate ?? 1;
export const selectAudiobookRewindSeconds = (state: RootState): number => state.settingsReducer.audiobookRewindSeconds ?? 10;
export const selectVideoSubtitleLanguage = (state: RootState): string | null => state.settingsReducer.videoSubtitleLanguage ?? null;
export const selectVideoAudioLanguage = (state: RootState): string | null => state.settingsReducer.videoAudioLanguage ?? null;
export const selectVideoShowProgressBar = (state: RootState): boolean => state.settingsReducer.videoShowProgressBar ?? true;
export const selectVideoTrackPickerEnabled = (state: RootState): boolean => state.settingsReducer.videoTrackPickerEnabled ?? true;
export const selectVideoSpeedControlEnabled = (state: RootState): boolean => state.settingsReducer.videoSpeedControlEnabled ?? true;
export const selectVideoExternalAppButtonEnabled = (state: RootState): boolean => state.settingsReducer.videoExternalAppButtonEnabled ?? true;
export const selectVideoPlaybackRate = (state: RootState): number => state.settingsReducer.videoPlaybackRate ?? 1;
// A missing or stale/corrupt persisted value means the default ('prompt').
export const selectVideoAutoPlayNext = (state: RootState): videoAutoPlayNextModes => {
  const mode = state.settingsReducer.videoAutoPlayNext;
  return mode === 'off' || mode === 'countdown' ? mode : 'prompt';
};
export const selectShowSidebarSort = (state: RootState): boolean => state.settingsReducer.showSidebarSort ?? false;
// Anything but 'flat' (missing, or a stale/corrupt persisted value) means the default ('folders').
export const selectPersonalLayout = (state: RootState): personalLayouts =>
  state.settingsReducer.personalLayout === 'flat' ? 'flat' : 'folders';
export const selectBedtimeEnabled = (state: RootState) => state.settingsReducer.bedtimeEnabled ?? false;
// Persisted state that predates per-day slots (#257) only has bedtimeStart/bedtimeEnd; it
// becomes a single every-day slot. Memoised so the fallback keeps one reference per input.
export const selectBedtimeSlots: (state: RootState) => BedtimeSlot[] = createSelector(
  [
    (state: RootState) => state.settingsReducer.bedtimeSlots,
    (state: RootState) => state.settingsReducer.bedtimeStart,
    (state: RootState) => state.settingsReducer.bedtimeEnd,
  ],
  (slots, legacyStart, legacyEnd): BedtimeSlot[] =>
    slots ?? [{ days: [...ALL_BEDTIME_DAYS], start: legacyStart ?? DEFAULT_BEDTIME_SLOT.start, end: legacyEnd ?? DEFAULT_BEDTIME_SLOT.end }],
);
export const selectBedtimeAllowedTypes = (state: RootState) =>
  state.settingsReducer.bedtimeAllowedTypes ?? DEFAULT_BEDTIME_ALLOWED_TYPES;

export default settingsSlice.reducer
const DEFAULT_LIBRARY_ANALYSIS: LibraryAnalysisSettings = Object.freeze({ compatibility: false, normalisation: false });
/** The library analysis parts (both off when the persisted state predates them). */
export const selectLibraryAnalysis = (state: RootState): LibraryAnalysisSettings =>
  state.settingsReducer.libraryAnalysis ?? DEFAULT_LIBRARY_ANALYSIS;
/** True while at least one library analysis part is on. */
export const selectLibraryAnalysisEnabled = (state: RootState): boolean => {
  const parts = selectLibraryAnalysis(state);
  return parts.compatibility || parts.normalisation;
};
export const selectLibraryAnalysisTimings = (state: RootState): AnalysisTimings | null => state.settingsReducer.libraryAnalysisTimings ?? null;
export const selectLibraryAnalysisDevice = (state: RootState): LibraryAnalysisDevice | null => state.settingsReducer.libraryAnalysisDevice ?? null;
export const selectFullVolumeButtonEnabled = (state: Pick<RootState, 'settingsReducer'>): boolean => state.settingsReducer.fullVolumeButtonEnabled ?? false;
/** Whether analysis runs keep going with the screen off (on when the persisted state predates the setting). */
export const selectLibraryAnalysisScreenOff = (state: Pick<RootState, 'settingsReducer'>): boolean => state.settingsReducer.libraryAnalysisScreenOff ?? true;
/** The loudness planner's options: the target settings (defaults when never changed) and the 20 dB cut limit. */
export const selectNormalisationOptions = createSelector(
  [(state: Pick<RootState, 'settingsReducer'>) => state.settingsReducer.loudnessTargets],
  (targets): NormalisationOptions => (targets ? { ...DEFAULT_NORMALISATION, ...targets } : DEFAULT_NORMALISATION),
);
