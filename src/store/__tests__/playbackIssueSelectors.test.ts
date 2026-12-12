import { configureStore } from '@reduxjs/toolkit';
import { issuesForFiles, selectLibraryIssueSummary } from '@/store/playbackIssueSelectors';
import type { IMediaProbe } from '@/scripts/libraryAnalysis';
import type { IMediaObject } from '@/scripts/libraryUtils';
import libraryReducer, { setAudiobooks, setMovies, setPlaybackChecks, setProbes } from '@/store/libraryReducer';
import type { IMediaAudiobook } from '@/store/libraryReducer';
import scanReducer from '@/store/scanReducer';
import settingsReducer, { setLibraryAnalysis, setLibraryAnalysisDevice } from '@/store/settingsReducer';
import type { RootState } from '@/store/store';

const makeStore = () => configureStore({
  reducer: { libraryReducer, settingsReducer, scanReducer },
  middleware: (getDefault) => getDefault({ serializableCheck: false, immutableCheck: false }),
});

const movie = (name: string, extra: Partial<IMediaObject> = {}): IMediaObject => ({
  ids: { tvdb: null, imdb: null, tmdb: null }, episodeNumber: 0, title: name, filename: `${name}.mkv`,
  path: `content://${name}.mkv`, parsedPath: `${name}.mkv`, isDirectory: false, poster: '', ...extra,
});
const video = (audio: string): IMediaProbe => ({
  fingerprint: '1', probedAt: 1,
  tracks: [
    { index: 0, kind: 'video', kindIndex: 0, mimeType: 'video/avc', isDefault: true, isForced: false },
    { index: 1, kind: 'audio', kindIndex: 0, mimeType: audio, isDefault: true, isForced: false },
    { index: 2, kind: 'subtitle', kindIndex: 0, mimeType: 'application/x-subrip', isDefault: false, isForced: false },
  ],
});
const audio = (mime: string): IMediaProbe => ({ fingerprint: '1', probedAt: 1, tracks: [{ index: 0, kind: 'audio', kindIndex: 0, mimeType: mime, isDefault: true, isForced: false }] });

describe('library issue summary', () => {
  it('lists errors then warnings by section, rolls up audiobooks and counts codecs', () => {
    const store = makeStore();
    store.dispatch(setLibraryAnalysis({ compatibility: true }));
    store.dispatch(setLibraryAnalysisDevice({ profileHash: 'dev', hdrTypes: [] }));
    store.dispatch(setMovies([movie('fine'), movie('silent'), movie('subs', { sidecarSubtitles: ['subs.en.srt'] }), movie('new')]));
    const book = {
      ids: { itunes: null }, title: 'Book', folderKey: 'bk', path: 'content://bk', poster: '',
      files: [1, 2].map((n) => ({ filename: `${n}.mp3`, path: `content://bk/${n}.mp3`, parsedPath: `bk/${n}.mp3` })),
    } as IMediaAudiobook;
    store.dispatch(setAudiobooks([book]));
    store.dispatch(setProbes({
      'fine.mkv': video('audio/ac3'), 'silent.mkv': video('audio/vnd.dts'), 'subs.mkv': video('audio/ac3'),
      'bk/1.mp3': audio('audio/mpeg'), 'bk/2.mp3': audio('audio/x-ms-wma'),
    }));
    const handled = { 0: 'handled', 1: 'handled', 2: 'handled' } as const;
    store.dispatch(setPlaybackChecks({
      'fine.mkv': { deviceProfile: 'dev', checkedAt: 1, support: handled },
      'silent.mkv': { deviceProfile: 'dev', checkedAt: 1, support: { ...handled, 1: 'unsupported-subtype' } },
      'subs.mkv': { deviceProfile: 'dev', checkedAt: 1, support: handled },
      'bk/1.mp3': { deviceProfile: 'dev', checkedAt: 1, support: { 0: 'handled' } },
      'bk/2.mp3': { deviceProfile: 'dev', checkedAt: 1, support: { 0: 'unsupported-type' } },
    }));

    const summary = selectLibraryIssueSummary(store.getState() as RootState);
    expect(summary.entries.map((e) => [e.key, e.severity])).toEqual([
      ['silent.mkv', 'error'],
      ['audiobook:bk', 'error'],
      ['subs.mkv', 'warning'],
    ]);
    expect(summary.entries[1].file.parsedPath).toBe('bk/2.mp3');
    expect(summary.counts).toEqual({ error: 2, warning: 1, info: 0 });
    expect([summary.probed, summary.checked, summary.total]).toEqual([5, 5, 6]);
    expect(summary.codecs).toEqual([
      { kind: 'video', name: 'H.264', files: 3 },
      { kind: 'audio', name: 'Dolby Digital (AC-3)', files: 2 },
      { kind: 'audio', name: 'audio/x-ms-wma', files: 1 },
      { kind: 'audio', name: 'DTS', files: 1 },
      { kind: 'audio', name: 'MP3', files: 1 },
    ]);
    expect(issuesForFiles(store.getState() as RootState, ['bk/1.mp3', 'bk/2.mp3']).issues).toEqual(['no-audio-decoder']);
  });
});
