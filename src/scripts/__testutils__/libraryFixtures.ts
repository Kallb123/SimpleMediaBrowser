import type { PersistedLibrary } from '@/scripts/LibraryStore';

// Test-only fixtures shared by the LibraryStore suites.

export const show = (title: string, extra: object = {}): any => ({
  ids: { tvdb: null, imdb: null, tmdb: null },
  title,
  year: 2020,
  poster: '',
  seasons: { '1': { episodes: { '1': { path: `content://x/${title}/1.mkv` } } } },
  ...extra,
});

export const makeLibrary = (): PersistedLibrary => ({
  mediaLibrary: {
    'Bluey': show('Bluey'),
    'AC/DC: Live': show('AC/DC: Live'),
    'Amélie 日本語': show('Amélie 日本語'),
    'Party 🎉🍿': show('Party 🎉🍿'),
  },
  movies: [{ name: 'Movie A', path: 'content://m/a.mkv' } as any],
  audiobooks: [{ title: 'Book', folderKey: 'book', path: 'p', files: [], poster: '' } as any],
  personal: [{ title: 'Clip', filename: 'Clip [dQw4w9WgXcQ].mp4', path: 'content://p/Clip.mp4', folderPath: ['Art'], youtubeId: 'dQw4w9WgXcQ' } as any],
  personalFolderPosters: { Art: 'file:///posters/art.jpg' },
  mediaOverrides: { 'show:Bluey': { title: 'Bluey!' } },
  thumbnails: { 'content://m/a.mkv': 'file:///t/a.jpg' },
  watched: { 'm/a.mkv': 1700000000000 },
  listenProgress: { book: { partPath: 'book/1.mp3', position: 12.5, duration: 600, updatedAt: 1700000000000 } },
  fileDurations: { 'm/a.mkv': 5400 },
  watchProgress: { 'm/a.mkv': { position: 300, duration: 5400, updatedAt: 1700000000000 } },
  probes: {
    'm/a.mkv': {
      fingerprint: '1048576:1700000000000',
      probedAt: 1700000000000,
      container: 'video/x-matroska',
      durationSeconds: 5400,
      tracks: [
        { index: 0, kind: 'video', kindIndex: 0, mimeType: 'video/avc', isDefault: true, isForced: false, width: 1920, height: 1080 },
        { index: 1, kind: 'audio', kindIndex: 0, mimeType: 'audio/ac3', isDefault: true, isForced: false, channels: 6, language: 'en' },
      ],
    },
  },
  playbackChecks: { 'm/a.mkv': { deviceProfile: 'abc123', checkedAt: 1700000000000, support: { 0: 'handled', 1: 'unsupported-subtype' } } },
  loudness: {
    'movie:m/a.mkv': { lufs: -23.4, peakDbfs: -1.2, spreadLu: 1.1, mode: 'sampled', track: 0, fingerprint: '1048576:1700000000000', measuredAt: 1700000000000 },
  },
});

/** Minimal stand-in for a Redux store holding a PersistedLibrary. */
export function makeSource(initial: PersistedLibrary) {
  let state = initial;
  const listeners = new Set<() => void>();
  return {
    getState: () => state,
    subscribe: (l: () => void) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    set(next: PersistedLibrary) {
      state = next;
      listeners.forEach(l => l());
    },
    get state() {
      return state;
    },
  };
}
