import { AppRegistry } from 'react-native';
import { BACKGROUND_TASK_KEY } from '@modules/zibo-media-analysis';
import { store } from '@/store/store';
import { setLibrarySink } from '@/scripts/librarySink';
import { LibraryAnalysisService } from '@/scripts/LibraryAnalysisService';

// Hands the real store to the scanning/enrichment services, which depend only on the
// narrow `LibrarySink` interface instead of importing the store themselves.
// Imported for its side effect by the root layout, so it runs once at startup,
// before any screen can trigger a scan or enrichment.
setLibrarySink(store);

// Library analysis pauses while a scan runs and starts once a scan finishes (plan §3.3), so it
// follows `isScanning` here rather than FileScanner knowing about it.
let wasScanning = store.getState().scanReducer.isScanning;
store.subscribe(() => {
  const scanning = store.getState().scanReducer.isScanning;
  if (scanning === wasScanning) return;
  wasScanning = scanning;
  LibraryAnalysisService.getInstance().onScanningChanged(scanning);
});

// While a run holds the device with the screen off, the native side starts this headless task so
// React Native keeps JS timers (library autosave, retries) running with the activity paused. It
// ends when the run lets go.
AppRegistry.registerHeadlessTask(BACKGROUND_TASK_KEY, () => () => LibraryAnalysisService.getInstance().whileHoldingDevice());

// And once shortly after startup, for when no startup rescan is configured: by then the library
// has loaded. A run with analysis off, or with nothing left to do, ends at once.
LibraryAnalysisService.getInstance().schedule(30_000);
