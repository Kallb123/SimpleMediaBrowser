import { clampSeek, nextEpisode, preferredTrack, resolveVideoRequest, sameTrack, scrubTime, trackLabel, trackLabels, unsupportedVideoTrack } from '../VideoPlayback';
import type { IMediaObject } from '../libraryUtils';
import type { IPersonalVideo } from '../personalLibrary';
import type { LibraryState } from '@/store/libraryReducer';

const file = (name: string, extra: Partial<IMediaObject> = {}): IMediaObject => ({
  ids: { tvdb: null, imdb: null, tmdb: null },
  episodeNumber: 0,
  title: name,
  filename: `${name}.mkv`,
  path: `content://tree/${name}.mkv`,
  parsedPath: `tree/${name}.mkv`,
  isDirectory: false,
  poster: '',
  ...extra,
} as IMediaObject);

const episode = (name: string, episodeNumber: number, extra: Partial<IMediaObject> = {}) =>
  file(name, { episodeNumber, ...extra });

const makeLibrary = (
  overrides: LibraryState['mediaOverrides'] = {},
): Pick<LibraryState, 'mediaLibrary' | 'movies' | 'mediaOverrides'> => ({
  movies: [file('Heat', { title: 'Heat' })],
  mediaLibrary: {
    Bluey: {
      ids: { tvdb: null, imdb: null, tmdb: null },
      title: 'Bluey',
      year: 2018,
      poster: '',
      seasons: {
        '2': {
          ids: { tvdb: null, imdb: null, tmdb: null },
          seasonNumber: 2,
          episodes: {
            '1': episode('bluey-s02e01', 1, { title: 'scanned', resolvedTitle: 'Dance Mode' }),
            '2': episode('bluey-special', 0, { title: 'Special' }),
          },
        },
      },
    },
  },
  mediaOverrides: overrides,
});

describe('resolveVideoRequest', () => {
  it('finds a movie by its library key', () => {
    expect(resolveVideoRequest(makeLibrary(), 'tree/Heat.mkv', '0')).toEqual({
      path: 'content://tree/Heat.mkv',
      parsedPath: 'tree/Heat.mkv',
      itemKey: 'movie:tree/Heat.mkv',
      filename: 'Heat.mkv',
      title: 'Heat',
      startAt: 0,
    });
  });

  it('lets a title override win for a movie', () => {
    const library = makeLibrary({ 'movie:tree/Heat.mkv': { title: 'Heat (1995)' } });
    expect(resolveVideoRequest(library, 'tree/Heat.mkv', '0')?.title).toBe('Heat (1995)');
  });

  it('finds an episode and labels it like the flat browse view', () => {
    expect(resolveVideoRequest(makeLibrary(), 'tree/bluey-s02e01.mkv', '12.5')).toEqual({
      path: 'content://tree/bluey-s02e01.mkv',
      parsedPath: 'tree/bluey-s02e01.mkv',
      itemKey: 'episode:tree/bluey-s02e01.mkv',
      filename: 'bluey-s02e01.mkv',
      title: 'Bluey S02E01 - Dance Mode',
      startAt: 12.5,
    });
  });

  it('applies show and episode overrides to the label', () => {
    const library = makeLibrary({
      'show:Bluey': { title: 'Bluey!' },
      'episode:tree/bluey-s02e01.mkv': { title: 'Renamed' },
    });
    expect(resolveVideoRequest(library, 'tree/bluey-s02e01.mkv', '0')?.title).toBe('Bluey! S02E01 - Renamed');
  });

  it('uses no prefix for an episode without a number', () => {
    expect(resolveVideoRequest(makeLibrary(), 'tree/bluey-special.mkv', '0')?.title).toBe('Special');
  });

  it('returns null for a file the library does not have', () => {
    expect(resolveVideoRequest(makeLibrary(), 'tree/missing.mkv', '0')).toBeNull();
  });

  it('returns null without a library key', () => {
    expect(resolveVideoRequest(makeLibrary(), undefined, '0')).toBeNull();
    expect(resolveVideoRequest(makeLibrary(), '', '0')).toBeNull();
  });

  describe('startAt', () => {
    const startFor = (startAt: string | undefined) =>
      resolveVideoRequest(makeLibrary(), 'tree/Heat.mkv', startAt)?.startAt;

    it('parses a number', () => {
      expect(startFor('90')).toBe(90);
      expect(startFor('1423.75')).toBe(1423.75);
    });

    it('falls back to 0 for garbage, negatives and a missing value', () => {
      expect(startFor('abc')).toBe(0);
      expect(startFor('Infinity')).toBe(0);
      expect(startFor('NaN')).toBe(0);
      expect(startFor('-5')).toBe(0);
      expect(startFor(undefined)).toBe(0);
    });
  });
});

describe('unsupportedVideoTrack', () => {
  const track = (isSupported: boolean | undefined, mimeType: string | null = 'video/hevc') =>
    ({ isSupported, mimeType }) as Parameters<typeof unsupportedVideoTrack>[0][number];

  it('is not a problem without any tracks', () => {
    expect(unsupportedVideoTrack([])).toBeNull();
  });

  it('is not a problem when one track is supported', () => {
    expect(unsupportedVideoTrack([track(false), track(true, 'video/avc')])).toBeNull();
  });

  it('returns the first mime type when every track is unsupported', () => {
    expect(unsupportedVideoTrack([track(false, 'video/hevc'), track(false, 'video/mpeg2')])).toBe('video/hevc');
  });

  it('falls back to "unknown" without a mime type', () => {
    expect(unsupportedVideoTrack([track(false, null)])).toBe('unknown');
  });

  it('treats an undefined isSupported (not Android) as supported', () => {
    expect(unsupportedVideoTrack([track(undefined)])).toBeNull();
    expect(unsupportedVideoTrack([track(false), track(undefined)])).toBeNull();
  });
});

describe('preferredTrack', () => {
  const track = (language: string, extra: { id?: string; label?: string; name?: string } = {}) => ({ language, label: language, ...extra });

  it('finds the track with the remembered language', () => {
    const tracks = [track('en'), track('fr'), track('de')];
    expect(preferredTrack(tracks, 'fr')).toBe(tracks[1]);
  });

  it('compares case-insensitively', () => {
    const tracks = [track('en'), track('FR')];
    expect(preferredTrack(tracks, 'fr')).toBe(tracks[1]);
    expect(preferredTrack(tracks, 'EN')).toBe(tracks[0]);
  });

  it('returns the first of several tracks in the same language', () => {
    const tracks = [track('en', { id: 'a' }), track('en', { id: 'b' })];
    expect(preferredTrack(tracks, 'en')).toBe(tracks[0]);
  });

  it('prefers an exact code over a regional variant', () => {
    const tracks = [track('en-GB'), track('en')];
    expect(preferredTrack(tracks, 'en')).toBe(tracks[1]);
  });

  it('falls back to the primary subtag in either direction', () => {
    const tracks = [track('de'), track('en-GB')];
    expect(preferredTrack(tracks, 'en')).toBe(tracks[1]);
    expect(preferredTrack(tracks, 'en_US')).toBe(tracks[1]);
    expect(preferredTrack([track('en')], 'en-GB')).not.toBeNull();
  });

  it('returns null when nothing matches or there is nothing to match', () => {
    expect(preferredTrack([track('en')], 'ja')).toBeNull();
    expect(preferredTrack([], 'en')).toBeNull();
    expect(preferredTrack([track('en')], '')).toBeNull();
    expect(preferredTrack([track('')], 'en')).toBeNull();
  });
});

describe('sameTrack', () => {
  it('compares by id when both have one', () => {
    expect(sameTrack({ id: '1', language: 'en', label: 'English' }, { id: '1', language: 'fr', label: 'x' })).toBe(true);
    expect(sameTrack({ id: '1', language: 'en', label: 'English' }, { id: '2', language: 'en', label: 'English' })).toBe(false);
  });

  it('compares language, label and name without ids', () => {
    expect(sameTrack({ language: 'en', label: 'English', name: 'SDH' }, { language: 'en', label: 'English', name: 'SDH' })).toBe(true);
    expect(sameTrack({ language: 'en', label: 'English', name: 'SDH' }, { language: 'en', label: 'English' })).toBe(false);
  });

  it('never matches a missing track', () => {
    expect(sameTrack(null, null)).toBe(false);
    expect(sameTrack({ language: 'en', label: 'English' }, null)).toBe(false);
  });
});

describe('trackLabel', () => {
  it('prefers the label, then the name, then the language', () => {
    expect(trackLabel({ label: 'English', name: 'eng-1', language: 'en' })).toBe('English');
    expect(trackLabel({ label: '', name: 'Commentary', language: 'en' })).toBe('Commentary');
    expect(trackLabel({ label: ' ', language: 'en' })).toBe('en');
  });

  it('falls back to "Unknown" when the track says nothing about itself', () => {
    expect(trackLabel({ label: '', language: '' })).toBe('Unknown');
  });
});

describe('trackLabels', () => {
  it('leaves distinct labels alone', () => {
    expect(trackLabels([
      { label: 'English', language: 'en' },
      { label: 'French', language: 'fr' },
    ])).toEqual(['English', 'French']);
  });

  it('appends the name to tracks that would read the same', () => {
    expect(trackLabels([
      { label: 'English', name: 'Stereo', language: 'en' },
      { label: 'English', name: 'Commentary', language: 'en' },
      { label: 'French', name: 'Stereo', language: 'fr' },
    ])).toEqual(['English - Stereo', 'English - Commentary', 'French']);
  });

  it('numbers tracks that stay identical', () => {
    expect(trackLabels([
      { label: 'English', language: 'en' },
      { label: 'English', language: 'en' },
      { label: 'English', name: 'English', language: 'en' },
    ])).toEqual(['English 1', 'English 2', 'English 3']);
  });
});

const personalVideo = (name: string, folderPath: string[] = [], extra: Partial<IPersonalVideo> = {}): IPersonalVideo => ({
  ...file(name),
  parsedPath: [...folderPath, `${name}.mp4`].join('/'),
  path: `content://p/${[...folderPath, name].join('/')}.mp4`,
  filename: `${name}.mp4`,
  folderPath,
  ...extra,
});

describe('resolveVideoRequest (Personal)', () => {
  const personal = [
    personalVideo('Lesson 1', ['Art'], { resolvedTitle: 'Watercolour basics' }),
    personalVideo('Lesson 2', ['Art']),
  ];

  it('finds a Personal video by its library key and uses its resolved title', () => {
    expect(resolveVideoRequest({ ...makeLibrary(), personal }, 'Art/Lesson 1.mp4', '30')).toEqual({
      path: 'content://p/Art/Lesson 1.mp4',
      parsedPath: 'Art/Lesson 1.mp4',
      itemKey: 'personal:Art/Lesson 1.mp4',
      filename: 'Lesson 1.mp4',
      title: 'Watercolour basics',
      startAt: 30,
    });
  });

  it('lets a personal: title override win', () => {
    const library = { ...makeLibrary({ 'personal:Art/Lesson 2.mp4': { title: 'Sketching' } }), personal };
    expect(resolveVideoRequest(library, 'Art/Lesson 2.mp4', '0')?.title).toBe('Sketching');
  });

  it('is still null for an unknown key, and works when the library has no personal list', () => {
    expect(resolveVideoRequest({ ...makeLibrary(), personal }, 'Art/missing.mp4', '0')).toBeNull();
    expect(resolveVideoRequest(makeLibrary(), 'Art/Lesson 1.mp4', '0')).toBeNull();
  });
});

describe('nextEpisode (Personal)', () => {
  const lessons = [
    personalVideo('Lesson 1', ['Art']),
    personalVideo('Lesson 10', ['Art']),
    personalVideo('Lesson 2', ['Art']),
    personalVideo('Other', ['Home']),
  ];
  const library = (overrides: LibraryState['mediaOverrides'] = {}, personal = lessons) =>
    ({ ...makeLibrary(overrides), personal });

  it('returns the next video of the folder in natural order, flagged as Personal', () => {
    expect(nextEpisode(library(), 'Art/Lesson 1.mp4')).toEqual({
      path: 'content://p/Art/Lesson 2.mp4',
      parsedPath: 'Art/Lesson 2.mp4',
      title: 'Lesson 2',
      isPersonal: true,
    });
    expect(nextEpisode(library(), 'Art/Lesson 2.mp4')?.parsedPath).toBe('Art/Lesson 10.mp4');
  });

  it('is null for the last video of its folder', () => {
    expect(nextEpisode(library(), 'Art/Lesson 10.mp4')).toBeNull();
    expect(nextEpisode(library(), 'Home/Other.mp4')).toBeNull();
  });

  it('skips hidden and unavailable videos', () => {
    const hidden = library({ 'personal:Art/Lesson 2.mp4': { hidden: true } });
    expect(nextEpisode(hidden, 'Art/Lesson 1.mp4')?.parsedPath).toBe('Art/Lesson 10.mp4');
    const gone = library({}, lessons.map((v) => (v.filename === 'Lesson 2.mp4' ? { ...v, unavailable: true } : v)));
    expect(nextEpisode(gone, 'Art/Lesson 1.mp4')?.parsedPath).toBe('Art/Lesson 10.mp4');
  });

  it('does not set isPersonal for an episode', () => {
    expect(nextEpisode({ ...library(), mediaLibrary: makeLibrary().mediaLibrary }, 'tree/bluey-s02e01.mkv')?.isPersonal).toBeUndefined();
  });
});

describe('nextEpisode', () => {
  const ids = { tvdb: null, imdb: null, tmdb: null };
  const season = (seasonNumber: number, episodes: IMediaObject[]) => ({
    ids,
    seasonNumber,
    episodes: Object.fromEntries(episodes.map((ep, i) => [String(i), ep])),
  });
  const makeShows = (overrides: LibraryState['mediaOverrides'] = {}): Pick<LibraryState, 'mediaLibrary' | 'mediaOverrides'> => ({
    mediaLibrary: {
      Bluey: {
        ids,
        title: 'Bluey',
        year: 2018,
        poster: '',
        seasons: {
          // Out of order on purpose: both seasons and episodes are sorted before use.
          '2': season(2, [episode('s02e02', 2, { title: 'Two' }), episode('s02e01', 1, { title: 'One' })]),
          '1': season(1, [episode('s01e01', 1, { title: 'Pilot' }), episode('s01e02', 2, { title: 'Second' })]),
        },
      },
      Solo: {
        ids,
        title: 'Solo',
        year: 2020,
        poster: '',
        seasons: { '1': season(1, [episode('solo-s01e01', 1, { title: 'Only' })]) },
      },
    },
    mediaOverrides: overrides,
  } as Pick<LibraryState, 'mediaLibrary' | 'mediaOverrides'>);

  it('returns the next episode of the season with the label the player shows', () => {
    expect(nextEpisode(makeShows(), 'tree/s01e01.mkv')).toEqual({
      path: 'content://tree/s01e02.mkv',
      parsedPath: 'tree/s01e02.mkv',
      title: 'Bluey S01E02 - Second',
    });
  });

  it('crosses into the first episode of the next season', () => {
    expect(nextEpisode(makeShows(), 'tree/s01e02.mkv')?.parsedPath).toBe('tree/s02e01.mkv');
  });

  it('returns null for the last episode of the show', () => {
    expect(nextEpisode(makeShows(), 'tree/s02e02.mkv')).toBeNull();
    expect(nextEpisode(makeShows(), 'tree/solo-s01e01.mkv')).toBeNull();
  });

  it('returns null for a movie, an unknown key or no key', () => {
    const library = { ...makeShows(), movies: [] };
    expect(nextEpisode(library, 'tree/Heat.mkv')).toBeNull();
    expect(nextEpisode(library, 'tree/missing.mkv')).toBeNull();
    expect(nextEpisode(library, undefined)).toBeNull();
  });

  it('skips hidden episodes, including across a season boundary', () => {
    const library = makeShows({
      'episode:tree/s01e02.mkv': { hidden: true },
      'episode:tree/s02e01.mkv': { hidden: true },
    });
    expect(nextEpisode(library, 'tree/s01e01.mkv')?.parsedPath).toBe('tree/s02e02.mkv');
  });

  it('is null when every later episode is hidden', () => {
    const library = makeShows({ 'episode:tree/s02e02.mkv': { hidden: true } });
    expect(nextEpisode(library, 'tree/s02e01.mkv')).toBeNull();
  });

  it('still finds the next one from an episode that is itself hidden', () => {
    const library = makeShows({ 'episode:tree/s01e01.mkv': { hidden: true } });
    expect(nextEpisode(library, 'tree/s01e01.mkv')?.parsedPath).toBe('tree/s01e02.mkv');
  });

  it('orders by sortTitle override when one is set', () => {
    // s01e01 is sorted last by its override, so s01e02 now comes first and s01e01 ends the season.
    const library = makeShows({ 'episode:tree/s01e01.mkv': { sortTitle: 'zzz' } });
    expect(nextEpisode(library, 'tree/s01e02.mkv')?.parsedPath).toBe('tree/s01e01.mkv');
    expect(nextEpisode(library, 'tree/s01e01.mkv')?.parsedPath).toBe('tree/s02e01.mkv');
  });

  it('applies title overrides to the label', () => {
    const library = makeShows({ 'show:Bluey': { title: 'Bluey!' }, 'episode:tree/s01e02.mkv': { title: 'Renamed' } });
    expect(nextEpisode(library, 'tree/s01e01.mkv')?.title).toBe('Bluey! S01E02 - Renamed');
  });
});

describe('clampSeek', () => {
  it('keeps a time inside the video', () => {
    expect(clampSeek(42, 100)).toBe(42);
  });
  it('clamps to the start and the end', () => {
    expect(clampSeek(-5, 100)).toBe(0);
    expect(clampSeek(130, 100)).toBe(100);
  });
  it('is 0 while the duration is unknown', () => {
    expect(clampSeek(42, 0)).toBe(0);
    expect(clampSeek(42, NaN)).toBe(0);
    expect(clampSeek(NaN, 100)).toBe(0);
  });
});

describe('scrubTime', () => {
  it('maps a position on the track to a time', () => {
    expect(scrubTime(150, 300, 600)).toBe(300);
    expect(scrubTime(0, 300, 600)).toBe(0);
    expect(scrubTime(300, 300, 600)).toBe(600);
  });
  it('clamps a touch past either end of the track', () => {
    expect(scrubTime(-20, 300, 600)).toBe(0);
    expect(scrubTime(400, 300, 600)).toBe(600);
  });
  it('is 0 before the track has been laid out', () => {
    expect(scrubTime(150, 0, 600)).toBe(0);
  });
});
