import libraryReducer, {
  appendMovieBatch,
  applyLibraryActions,
  areAllWatched,
  clearAllOverrides,
  clearListenProgress,
  clearWatchProgress,
  clearLibraryAndMovies,
  clearPersonalMetadata,
  clearPosterOverrides,
  getAudiobookWatchKeys,
  getSeasonWatchKeys,
  getShowWatchKeys,
  hydrateLibrary,
  markUnwatched,
  markWatched,
  mergeEpisodeBatch,
  mergeListenProgress,
  mergeWatchProgress,
  mergeWatched,
  setFileDurations,
  selectFileDurations,
  setListenProgress,
  setWatchProgress,
  setMediaLibrary,
  setMediaOverride,
  selectPersonal,
  selectPersonalFolderPosters,
  setMoviePoster,
  setMovies,
  setPersonal,
  setPersonalFolderPosters,
  setPersonalLastOpened,
  updatePersonalMetadata,
  updateMovieMetadata,
  updateShowMetadata,
} from '@/store/libraryReducer';
import type { IListenProgress, IMediaAudiobook, IMediaShow, IWatchProgress } from '@/store/libraryReducer';
import type { IPersonalVideo } from '@/scripts/personalLibrary';
import type { IMediaObject } from '@/scripts/libraryUtils';
import type { RootState } from '@/store/store';

const NO_IDS = () => ({ tvdb: null, imdb: null, tmdb: null });

const show = (title: string): IMediaShow => ({ ids: NO_IDS(), title, year: 0, poster: '', seasons: {} });
const movie = (name: string): IMediaObject => ({
  ids: NO_IDS(),
  episodeNumber: 0,
  title: name,
  filename: `${name}.mkv`,
  path: `content://m/${name}.mkv`,
  parsedPath: `m/${name}.mkv`,
  isDirectory: false,
  poster: '',
});

describe('applyLibraryActions', () => {
  const seeded = () => {
    let state = libraryReducer(undefined, { type: '@@init' });
    state = libraryReducer(state, setMediaLibrary({ A: show('A'), B: show('B') }));
    return libraryReducer(state, setMovies([movie('m1'), movie('m2')]));
  };

  it('produces the same state as applying the actions one by one', () => {
    const actions = [
      updateShowMetadata({ showName: 'A', providerId: '1', source: 'tmdb', poster: 'file:///a.jpg', title: 'A!', year: 2001 }),
      updateShowMetadata({ showName: 'B', providerId: '2', source: 'tvdb', poster: 'file:///b.jpg' }),
      updateMovieMetadata({ path: 'content://m/m1.mkv', providerId: '9', source: 'tmdb', poster: 'file:///m1.jpg' }),
      setMoviePoster({ path: 'content://m/m2.mkv', poster: 'file:///m2.jpg' }),
    ];

    const sequential = actions.reduce(libraryReducer, seeded());
    const batched = libraryReducer(seeded(), applyLibraryActions(actions));

    expect(batched).toEqual(sequential);
    expect(batched.mediaLibrary.A.poster).toBe('file:///a.jpg');
    expect(batched.movies[1].poster).toBe('file:///m2.jpg');
  });

  it('applies later actions on top of earlier ones within the same batch', () => {
    const next = libraryReducer(seeded(), applyLibraryActions([
      updateShowMetadata({ showName: 'A', providerId: '1', source: 'tmdb', poster: 'file:///first.jpg' }),
      updateShowMetadata({ showName: 'A', providerId: '1', source: 'tmdb', poster: 'file:///second.jpg' }),
    ]));
    expect(next.mediaLibrary.A.poster).toBe('file:///second.jpg');
  });

  it('leaves untouched parts of the state referentially equal', () => {
    const before = seeded();
    const after = libraryReducer(before, applyLibraryActions([
      updateShowMetadata({ showName: 'A', providerId: '1', source: 'tmdb', poster: 'file:///a.jpg' }),
    ]));
    expect(after.mediaLibrary.B).toBe(before.mediaLibrary.B);
    expect(after.movies).toBe(before.movies);
  });

  it('is a no-op for an empty batch', () => {
    const before = seeded();
    expect(libraryReducer(before, applyLibraryActions([]))).toBe(before);
  });
});

describe('watched tracking', () => {
  const init = () => libraryReducer(undefined, { type: '@@init' });
  const episode = (n: number, parsedPath: string): IMediaObject => ({ ...movie(`ep${n}`), episodeNumber: n, parsedPath });

  it('starts empty', () => {
    expect(init().watched).toEqual({});
  });

  it('marks files watched with the given timestamp', () => {
    const next = libraryReducer(init(), markWatched({ keys: ['a/1.mkv', 'a/2.mkv'], watchedAt: 100 }));
    expect(next.watched).toEqual({ 'a/1.mkv': 100, 'a/2.mkv': 100 });
  });

  it('re-marking a file refreshes its timestamp', () => {
    let state = libraryReducer(init(), markWatched({ keys: ['a/1.mkv'], watchedAt: 100 }));
    state = libraryReducer(state, markWatched({ keys: ['a/1.mkv'], watchedAt: 200 }));
    expect(state.watched).toEqual({ 'a/1.mkv': 200 });
  });

  it('unmarks only the given files and ignores ones that were never marked', () => {
    let state = libraryReducer(init(), markWatched({ keys: ['a/1.mkv', 'a/2.mkv'], watchedAt: 100 }));
    state = libraryReducer(state, markUnwatched(['a/1.mkv', 'never/3.mkv']));
    expect(state.watched).toEqual({ 'a/2.mkv': 100 });
  });

  it('merges imported marks, keeping the later timestamp per file', () => {
    let state = libraryReducer(init(), markWatched({ keys: ['a/1.mkv', 'a/2.mkv'], watchedAt: 100 }));
    state = libraryReducer(state, mergeWatched({ 'a/1.mkv': 50, 'a/2.mkv': 300, 'a/3.mkv': 10 }));
    expect(state.watched).toEqual({ 'a/1.mkv': 100, 'a/2.mkv': 300, 'a/3.mkv': 10 });
  });

  it('supports marking a whole folder in one batched dispatch', () => {
    const keys = Array.from({ length: 300 }, (_, i) => `book/ch${i}.mp3`);
    const next = libraryReducer(init(), applyLibraryActions([markWatched({ keys, watchedAt: 1 })]));
    expect(Object.keys(next.watched)).toHaveLength(300);
  });

  describe('survives rescans', () => {
    it('is not touched when a scan clears and rebuilds the library', () => {
      let state = libraryReducer(init(), markWatched({ keys: ['m/m1.mkv', 'S/e1.mkv'], watchedAt: 5 }));
      state = libraryReducer(state, setMovies([movie('m1')]));
      state = libraryReducer(state, clearLibraryAndMovies());
      expect(state.movies).toEqual([]);
      state = libraryReducer(state, appendMovieBatch([movie('m1')]));
      state = libraryReducer(state, mergeEpisodeBatch([{
        showName: 'S', rawShowName: 'S', folderYear: 0, folderPoster: '', seasonKey: 's01', seasonNumber: 1,
        episodeKey: 'e01', episode: episode(1, 'S/e1.mkv'),
      }]));
      expect(state.watched).toEqual({ 'm/m1.mkv': 5, 'S/e1.mkv': 5 });
    });

    it('is not cleared by clearing overrides', () => {
      let state = libraryReducer(init(), markWatched({ keys: ['a/1.mkv'], watchedAt: 5 }));
      state = libraryReducer(state, setMediaOverride({ key: 'show:A', override: { title: 'A!' } }));
      state = libraryReducer(state, clearAllOverrides());
      expect(state.watched).toEqual({ 'a/1.mkv': 5 });
    });
  });

  describe('hydrateLibrary', () => {
    const payload = (watched?: Record<string, number>): any => ({
      mediaLibrary: {}, movies: [], audiobooks: [], mediaOverrides: {}, thumbnails: {}, watched,
    });

    it('restores persisted marks', () => {
      expect(libraryReducer(init(), hydrateLibrary(payload({ 'a/1.mkv': 7 }))).watched).toEqual({ 'a/1.mkv': 7 });
    });

    it('tolerates a payload without marks', () => {
      const state = libraryReducer(libraryReducer(init(), markWatched({ keys: ['x'], watchedAt: 1 })), hydrateLibrary(payload()));
      expect(state.watched).toEqual({});
    });
  });

  describe('folder helpers', () => {
    const season = (...paths: string[]) => ({
      ids: NO_IDS(),
      seasonNumber: 1,
      episodes: Object.fromEntries(paths.map((p, i) => [`e0${i + 1}`, episode(i + 1, p)])),
    });
    const showWith = (...seasons: ReturnType<typeof season>[]): IMediaShow => ({
      ...show('S'),
      seasons: Object.fromEntries(seasons.map((s, i) => [`s0${i + 1}`, s])),
    });

    it('lists the episodes of a season and of a show', () => {
      const s = showWith(season('a', 'b'), season('c'));
      expect(getSeasonWatchKeys(s.seasons.s01)).toEqual(['a', 'b']);
      expect(getShowWatchKeys(s)).toEqual(['a', 'b', 'c']);
    });

    it('skips episodes the user hid, so they cannot block a folder from reading as watched', () => {
      const s = showWith(season('a', 'b'));
      const overrides = { 'episode:b': { hidden: true } };
      expect(getSeasonWatchKeys(s.seasons.s01, overrides)).toEqual(['a']);
      expect(getShowWatchKeys(s, overrides)).toEqual(['a']);
    });

    it('lists only the audio parts of an audiobook', () => {
      const book = {
        files: [
          { path: 'c1', parsedPath: 'b/1.mp3', filename: '1.mp3' },
          { path: 'c2', parsedPath: 'b/cover.jpg', filename: 'cover.jpg' },
          { path: 'c3', parsedPath: 'b/2.m4b', filename: '2.m4b' },
        ],
      } as unknown as IMediaAudiobook;
      expect(getAudiobookWatchKeys(book)).toEqual(['b/1.mp3', 'b/2.m4b']);
    });

    it('areAllWatched needs every key and never counts an empty folder', () => {
      expect(areAllWatched({ a: 1, b: 2 }, ['a', 'b'])).toBe(true);
      expect(areAllWatched({ a: 1 }, ['a', 'b'])).toBe(false);
      expect(areAllWatched({ a: 1 }, [])).toBe(false);
    });
  });
});

describe('listen progress', () => {
  const init = () => libraryReducer(undefined, { type: '@@INIT' });
  const progress = (updatedAt: number, position = 10): IListenProgress => ({ partPath: 'b/1.mp3', position, duration: 600, updatedAt });

  it('starts empty', () => {
    expect(init().listenProgress).toEqual({});
  });

  it('records a resume point per audiobook, replacing the previous one', () => {
    let state = libraryReducer(init(), setListenProgress({ folderKey: 'b', progress: progress(100, 10) }));
    state = libraryReducer(state, setListenProgress({ folderKey: 'c', progress: progress(150) }));
    state = libraryReducer(state, setListenProgress({ folderKey: 'b', progress: progress(200, 42) }));
    expect(state.listenProgress).toEqual({ b: progress(200, 42), c: progress(150) });
  });

  it('forgets a resume point, ignoring unknown audiobooks', () => {
    let state = libraryReducer(init(), setListenProgress({ folderKey: 'b', progress: progress(100) }));
    state = libraryReducer(state, setListenProgress({ folderKey: 'c', progress: progress(100) }));
    state = libraryReducer(state, clearListenProgress('b'));
    state = libraryReducer(state, clearListenProgress('never'));
    expect(Object.keys(state.listenProgress)).toEqual(['c']);
  });

  it('merges imported points, keeping the later updatedAt', () => {
    let state = libraryReducer(init(), setListenProgress({ folderKey: 'a', progress: progress(100, 1) }));
    state = libraryReducer(state, setListenProgress({ folderKey: 'b', progress: progress(300, 2) }));
    state = libraryReducer(state, mergeListenProgress({
      a: progress(200, 11), // newer: wins
      b: progress(100, 22), // older: ignored
      c: progress(50, 33), // new audiobook: added
    }));
    expect(state.listenProgress).toEqual({ a: progress(200, 11), b: progress(300, 2), c: progress(50, 33) });
  });

  describe('hydrateLibrary', () => {
    const payload = (listenProgress?: Record<string, IListenProgress>): any => ({
      mediaLibrary: {}, movies: [], audiobooks: [], mediaOverrides: {}, thumbnails: {}, watched: {}, listenProgress, watchProgress: {},
    });

    it('restores persisted progress', () => {
      expect(libraryReducer(init(), hydrateLibrary(payload({ b: progress(7) }))).listenProgress).toEqual({ b: progress(7) });
    });

    it('defaults to empty when the payload has none', () => {
      const seeded = libraryReducer(init(), setListenProgress({ folderKey: 'b', progress: progress(1) }));
      expect(libraryReducer(seeded, hydrateLibrary(payload())).listenProgress).toEqual({});
    });
  });
});

describe('watch progress', () => {
  const init = () => libraryReducer(undefined, { type: '@@INIT' });
  const progress = (updatedAt: number, position = 10): IWatchProgress => ({ position, duration: 5400, updatedAt });

  it('starts empty', () => {
    expect(init().watchProgress).toEqual({});
  });

  it('records a resume point per video, replacing the previous one', () => {
    let state = libraryReducer(init(), setWatchProgress({ key: 'm/a.mkv', progress: progress(100, 10) }));
    state = libraryReducer(state, setWatchProgress({ key: 'm/b.mkv', progress: progress(150) }));
    state = libraryReducer(state, setWatchProgress({ key: 'm/a.mkv', progress: progress(200, 42) }));
    expect(state.watchProgress).toEqual({ 'm/a.mkv': progress(200, 42), 'm/b.mkv': progress(150) });
  });

  it('forgets a resume point, ignoring unknown videos', () => {
    let state = libraryReducer(init(), setWatchProgress({ key: 'm/a.mkv', progress: progress(100) }));
    state = libraryReducer(state, setWatchProgress({ key: 'm/b.mkv', progress: progress(100) }));
    state = libraryReducer(state, clearWatchProgress('m/a.mkv'));
    state = libraryReducer(state, clearWatchProgress('never'));
    expect(Object.keys(state.watchProgress)).toEqual(['m/b.mkv']);
  });

  it('merges imported points, keeping the later updatedAt', () => {
    let state = libraryReducer(init(), setWatchProgress({ key: 'a', progress: progress(100, 1) }));
    state = libraryReducer(state, setWatchProgress({ key: 'b', progress: progress(300, 2) }));
    state = libraryReducer(state, mergeWatchProgress({
      a: progress(200, 11), // newer: wins
      b: progress(100, 22), // older: ignored
      c: progress(50, 33), // new video: added
    }));
    expect(state.watchProgress).toEqual({ a: progress(200, 11), b: progress(300, 2), c: progress(50, 33) });
  });

  it('survives clearLibraryAndMovies, like listen progress', () => {
    let state = libraryReducer(init(), setWatchProgress({ key: 'a', progress: progress(100) }));
    state = libraryReducer(state, clearLibraryAndMovies());
    expect(state.watchProgress).toEqual({ a: progress(100) });
  });

  describe('hydrateLibrary', () => {
    const payload = (watchProgress?: Record<string, IWatchProgress>): any => ({
      mediaLibrary: {}, movies: [], audiobooks: [], mediaOverrides: {}, thumbnails: {}, watched: {}, listenProgress: {}, watchProgress,
    });

    it('restores persisted progress', () => {
      expect(libraryReducer(init(), hydrateLibrary(payload({ a: progress(7) }))).watchProgress).toEqual({ a: progress(7) });
    });

    it('defaults to empty when the payload has none', () => {
      const seeded = libraryReducer(init(), setWatchProgress({ key: 'a', progress: progress(1) }));
      expect(libraryReducer(seeded, hydrateLibrary(payload())).watchProgress).toEqual({});
    });
  });
});

describe('personal library', () => {
  const video = (name: string, extra: Partial<IPersonalVideo> = {}): IPersonalVideo => ({
    ...movie(name),
    path: `content://p/${name}.mp4`,
    parsedPath: `p/${name}.mp4`,
    filename: `${name}.mp4`,
    folderPath: [],
    ...extra,
  });
  const init = () => libraryReducer(undefined, { type: '@@init' });
  const seeded = () => libraryReducer(libraryReducer(init(), setPersonal([video('a'), video('b')])), setPersonalFolderPosters({ Art: 'file:///art.jpg' }));
  const root = (libraryState: unknown) => ({ libraryReducer: libraryState }) as unknown as RootState;

  it('starts empty and the selectors fall back for state that predates the section', () => {
    expect(init().personal).toEqual([]);
    expect(init().personalFolderPosters).toEqual({});
    expect(selectPersonal(root({}))).toEqual([]);
    expect(selectPersonalFolderPosters(root({}))).toEqual({});
    expect(selectPersonal(root(seeded()))).toHaveLength(2);
    expect(selectPersonalFolderPosters(root(seeded()))).toEqual({ Art: 'file:///art.jpg' });
  });

  it('updatePersonalMetadata sets only the provided fields', () => {
    const state = libraryReducer(seeded(), updatePersonalMetadata({ path: 'content://p/a.mp4', resolvedTitle: 'Nice', poster: 'file:///a.jpg' }));
    expect(state.personal[0]).toMatchObject({ resolvedTitle: 'Nice', poster: 'file:///a.jpg' });
    expect(state.personal[0].channel).toBeUndefined();
    const next = libraryReducer(state, updatePersonalMetadata({ path: 'content://p/a.mp4', channel: 'Chan' }));
    expect(next.personal[0]).toMatchObject({ resolvedTitle: 'Nice', poster: 'file:///a.jpg', channel: 'Chan' });
    expect(next.personal[1].resolvedTitle).toBeUndefined();
  });

  it('updatePersonalMetadata ignores an unknown path', () => {
    const before = seeded();
    expect(libraryReducer(before, updatePersonalMetadata({ path: 'content://p/zzz.mp4', resolvedTitle: 'x' })).personal).toEqual(before.personal);
  });

  it('clearPersonalMetadata drops the looked-up title, channel and poster only', () => {
    let state = libraryReducer(seeded(), updatePersonalMetadata({ path: 'content://p/a.mp4', resolvedTitle: 'Nice', channel: 'Chan', poster: 'file:///a.jpg' }));
    state = libraryReducer(state, clearPersonalMetadata('content://p/a.mp4'));
    expect(state.personal[0]).toMatchObject({ poster: '', title: 'a' });
    expect(state.personal[0].resolvedTitle).toBeUndefined();
    expect(state.personal[0].channel).toBeUndefined();
  });

  it('setPersonalLastOpened records the timestamp like setMovieLastOpened', () => {
    const state = libraryReducer(seeded(), setPersonalLastOpened({ path: 'content://p/b.mp4', lastOpened: 1234 }));
    expect(state.personal[1].lastOpened).toBe(1234);
    expect(state.personal[0].lastOpened).toBeUndefined();
  });

  it('clearLibraryAndMovies also clears Personal videos and folder posters', () => {
    const state = libraryReducer(seeded(), clearLibraryAndMovies());
    expect(state.personal).toEqual([]);
    expect(state.personalFolderPosters).toEqual({});
  });

  it('clearPosterOverrides blanks Personal posters and folder posters', () => {
    let state = libraryReducer(seeded(), updatePersonalMetadata({ path: 'content://p/a.mp4', poster: 'file:///a.jpg' }));
    state = libraryReducer(state, clearPosterOverrides());
    expect(state.personal[0].poster).toBe('');
    expect(state.personalFolderPosters).toEqual({});
  });

  describe('hydrateLibrary', () => {
    const payload = (extra: object = {}): any => ({
      mediaLibrary: {}, movies: [], audiobooks: [], mediaOverrides: {}, thumbnails: {}, ...extra,
    });

    it('restores persisted Personal videos and folder posters', () => {
      const state = libraryReducer(init(), hydrateLibrary(payload({ personal: [video('a')], personalFolderPosters: { Art: 'file:///art.jpg' } })));
      expect(state.personal).toHaveLength(1);
      expect(state.personalFolderPosters).toEqual({ Art: 'file:///art.jpg' });
    });

    it('defaults to empty for a payload that predates the section', () => {
      const state = libraryReducer(seeded(), hydrateLibrary(payload()));
      expect(state.personal).toEqual([]);
      expect(state.personalFolderPosters).toEqual({});
    });
  });
});

describe('fileDurations', () => {
  const init = () => libraryReducer(undefined, { type: '@@INIT' });
  const rootState = (state: ReturnType<typeof init>) => ({ libraryReducer: state }) as unknown as RootState;

  it('starts empty, merges entries and ignores invalid values', () => {
    let state = init();
    expect(selectFileDurations(rootState(state))).toEqual({});
    state = libraryReducer(state, setFileDurations({ 'a/1.mkv': 600, 'a/2.mkv': 0, 'a/3.mkv': -5, 'a/4.mkv': NaN, 'a/5.mkv': Infinity }));
    expect(selectFileDurations(rootState(state))).toEqual({ 'a/1.mkv': 600 });
    state = libraryReducer(state, setFileDurations({ 'a/6.mkv': 30, 'a/1.mkv': 601 }));
    expect(state.fileDurations).toEqual({ 'a/1.mkv': 601, 'a/6.mkv': 30 });
  });

  it('keeps the same object when nothing changes', () => {
    const state = libraryReducer(init(), setFileDurations({ 'a/1.mkv': 600 }));
    expect(libraryReducer(state, setFileDurations({ 'a/1.mkv': 600 })).fileDurations).toBe(state.fileDurations);
  });

  it('survives marking watched and replaces/defaults on hydrate', () => {
    let state = libraryReducer(init(), setFileDurations({ 'a/1.mkv': 600 }));
    state = libraryReducer(state, markWatched({ keys: ['a/1.mkv'], watchedAt: 1 }));
    expect(state.fileDurations).toEqual({ 'a/1.mkv': 600 });
    const legacy = { mediaLibrary: {}, movies: [], audiobooks: [], mediaOverrides: {}, thumbnails: {} } as unknown as Parameters<typeof hydrateLibrary>[0];
    expect(libraryReducer(state, hydrateLibrary(legacy)).fileDurations).toEqual({});
    expect(libraryReducer(state, hydrateLibrary({ ...legacy, fileDurations: { 'b': 5 } })).fileDurations).toEqual({ b: 5 });
  });
});
