import libraryReducer, {
  clearLibraryAnalysis,
  hydrateLibrary,
  pruneLibraryAnalysis,
  retainPlaybackChecksFor,
  selectLoudnessForKey,
  selectPlaybackCheck,
  selectProbe,
  setAudiobooks,
  setLoudnessEntries,
  setMediaLibrary,
  setMovies,
  setPersonal,
  setPlaybackChecks,
  setProbes,
} from '@/store/libraryReducer';
import type { IMediaAudiobook, IMediaShow } from '@/store/libraryReducer';
import type { IMediaObject } from '@/scripts/libraryUtils';
import type { IPersonalVideo } from '@/scripts/personalLibrary';
import type { ILoudnessEntry, IMediaProbe, IPlaybackCheck } from '@/scripts/libraryAnalysis';
import type { RootState } from '@/store/store';

const init = () => libraryReducer(undefined, { type: '@@INIT' });
type State = ReturnType<typeof init>;
const root = (state: State) => ({ libraryReducer: state }) as unknown as RootState;

const probe = (fingerprint = '10:1', probedAt = 1): IMediaProbe => ({
  fingerprint,
  probedAt,
  tracks: [{ index: 0, kind: 'video', kindIndex: 0, mimeType: 'video/avc', isDefault: true, isForced: false }],
});
const check = (deviceProfile = 'dev-a'): IPlaybackCheck => ({ deviceProfile, checkedAt: 1, support: { 0: 'handled' } });
const loud = (lufs = -23): ILoudnessEntry => ({ lufs, peakDbfs: -1, spreadLu: 0.5, mode: 'sampled', track: 0, fingerprint: '10:1', measuredAt: 1 });
const media = (parsedPath: string, extra: Partial<IMediaObject> = {}): IMediaObject => ({
  ids: { tvdb: null, imdb: null, tmdb: null }, episodeNumber: 1, title: parsedPath, filename: parsedPath, path: `content://${parsedPath}`,
  parsedPath, isDirectory: false, poster: '', ...extra,
});

describe('library analysis state', () => {
  it('starts empty and defaults on a hydrate payload that predates it', () => {
    const state = init();
    expect([state.probes, state.playbackChecks, state.loudness]).toEqual([{}, {}, {}]);
    const legacy = { mediaLibrary: {}, movies: [], audiobooks: [], mediaOverrides: {}, thumbnails: {} } as unknown as Parameters<typeof hydrateLibrary>[0];
    const seeded = libraryReducer(libraryReducer(state, setProbes({ a: probe() })), hydrateLibrary(legacy));
    expect(seeded.probes).toEqual({});
    expect(libraryReducer(state, hydrateLibrary({ ...legacy, probes: { a: probe() } })).probes).toEqual({ a: probe() });
  });

  it('stores batches, and a probe with a new fingerprint drops that file\'s check only', () => {
    let state = libraryReducer(init(), setProbes({ a: probe(), b: probe() }));
    state = libraryReducer(state, setPlaybackChecks({ a: check(), b: check() }));
    state = libraryReducer(state, setProbes({ a: probe('10:1', 2), b: probe('20:2', 2) }));
    expect(state.playbackChecks).toEqual({ a: check() });
    expect(state.probes.b.fingerprint).toBe('20:2');
  });

  it('selects one entry; a check made under another device profile reads as none', () => {
    let state = libraryReducer(init(), setProbes({ a: probe() }));
    state = libraryReducer(state, setPlaybackChecks({ a: check('dev-a') }));
    state = libraryReducer(state, setLoudnessEntries({ 'movie:a': loud() }));
    expect(selectProbe(root(state), 'a')).toEqual(probe());
    expect(selectPlaybackCheck(root(state), 'a', 'dev-a')).toEqual(check('dev-a'));
    expect(selectPlaybackCheck(root(state), 'a', 'dev-b')).toBeUndefined();
    expect(selectLoudnessForKey(root(state), 'movie:a')).toEqual(loud());
  });

  it('drops checks of other device profiles, keeping the map when none differ', () => {
    let state = libraryReducer(init(), setPlaybackChecks({ a: check('dev-a'), b: check('dev-b') }));
    const kept = state.playbackChecks;
    expect(libraryReducer(state, retainPlaybackChecksFor('dev-a')).playbackChecks).toEqual({ a: check('dev-a') });
    state = libraryReducer(init(), setPlaybackChecks({ a: check('dev-a') }));
    expect(libraryReducer(state, retainPlaybackChecksFor('dev-a')).playbackChecks).toBe(state.playbackChecks);
    expect(kept).toEqual({ a: check('dev-a'), b: check('dev-b') });
  });

  it('prunes data of files and items no longer in the library, keeping unavailable ones', () => {
    const show: IMediaShow = {
      ids: { tvdb: null, imdb: null, tmdb: null }, title: 'Show', year: 0, poster: '',
      seasons: { s01: { episodes: { e01: media('tv/s1e1.mkv') } } },
    } as unknown as IMediaShow;
    const book = {
      ids: { itunes: null }, title: 'Book', folderKey: 'books/b', path: 'p', poster: '',
      files: [{ path: 'p1', parsedPath: 'books/b/1.mp3', filename: '1.mp3' }, { path: 'c', parsedPath: 'books/b/cover.jpg', filename: 'cover.jpg' }],
    } as unknown as IMediaAudiobook;
    let state = init();
    state = libraryReducer(state, setMediaLibrary({ Show: show }));
    state = libraryReducer(state, setMovies([media('m/a.mkv'), media('m/gone-but-unplugged.mkv', { unavailable: true })]));
    state = libraryReducer(state, setAudiobooks([book]));
    state = libraryReducer(state, setPersonal([{ ...media('p/clip.mp4'), folderPath: [] } as IPersonalVideo]));
    const live = ['tv/s1e1.mkv', 'm/a.mkv', 'm/gone-but-unplugged.mkv', 'books/b/1.mp3', 'p/clip.mp4'];
    const probes = Object.fromEntries([...live, 'm/deleted.mkv', 'books/b/cover.jpg'].map((k) => [k, probe()]));
    state = libraryReducer(state, setProbes(probes));
    state = libraryReducer(state, setPlaybackChecks({ 'm/a.mkv': check(), 'm/deleted.mkv': check() }));
    state = libraryReducer(state, setLoudnessEntries({
      'movie:m/a.mkv': loud(), 'episode:tv/s1e1.mkv': loud(), 'audiobook:books/b': loud(), 'personal:p/clip.mp4': loud(),
      'movie:m/deleted.mkv': loud(), 'audiobook:books/gone': loud(),
    }));

    const pruned = libraryReducer(state, pruneLibraryAnalysis());
    expect(Object.keys(pruned.probes).sort()).toEqual([...live].sort());
    expect(Object.keys(pruned.playbackChecks)).toEqual(['m/a.mkv']);
    expect(Object.keys(pruned.loudness).sort()).toEqual(['audiobook:books/b', 'episode:tv/s1e1.mkv', 'movie:m/a.mkv', 'personal:p/clip.mp4']);

    // Nothing left to drop: the maps keep their identity (no autosave write).
    const again = libraryReducer(pruned, pruneLibraryAnalysis());
    expect(again.probes).toBe(pruned.probes);
    expect(again.playbackChecks).toBe(pruned.playbackChecks);
    expect(again.loudness).toBe(pruned.loudness);
  });

  it('clears everything', () => {
    let state = libraryReducer(init(), setProbes({ a: probe() }));
    state = libraryReducer(state, setPlaybackChecks({ a: check() }));
    state = libraryReducer(state, setLoudnessEntries({ 'movie:a': loud() }));
    state = libraryReducer(state, clearLibraryAnalysis());
    expect([state.probes, state.playbackChecks, state.loudness]).toEqual([{}, {}, {}]);
  });
});
