package expo.modules.zibomediaanalysis

import android.content.Context
import android.net.Uri
import android.provider.DocumentsContract
import android.provider.OpenableColumns
import androidx.media3.common.C
import androidx.media3.common.MediaItem
import androidx.media3.exoplayer.MetadataRetriever
import androidx.media3.exoplayer.source.TrackGroupArray
import androidx.media3.exoplayer.source.UnrecognizedInputFormatException
import androidx.media3.datasource.DataSourceException
import java.io.FileNotFoundException
import java.io.IOException
import java.util.concurrent.ExecutionException
import java.util.concurrent.Future
import java.util.concurrent.TimeUnit
import java.util.concurrent.TimeoutException

/** Raised by [MediaProbe.retrieve]; [kind] is one of the `ProbeError` strings of index.ts. */
internal class ProbeFailure(val kind: String, message: String, cause: Throwable?) : Exception(message, cause)

/**
 * `probe(uri)`: container, duration and tracks.
 *
 * Why Media3's `MetadataRetriever` rather than `MediaMetadataRetriever` or `MediaExtractor`: it
 * builds the same `DefaultMediaSourceFactory` pipeline (same data sources, same
 * `DefaultExtractorsFactory`, same track grouping) that ExoPlayer uses when expo-video plays the
 * file. A file this probe cannot read is a file the player cannot read, and the `Format` objects
 * it returns are the very ones the renderers later judge.
 */
internal class MediaProbe(private val context: Context, private val cancel: CancelToken) {

  class Retrieved(val tracks: List<IndexedFormat>, val durationUs: Long)

  fun probe(uri: String): Map<String, Any?> {
    val start = System.nanoTime()
    return try {
      val r = retrieve(uri)
      val tracks = r.tracks.map { TrackFacts.toMap(it) }
      val container = r.tracks.firstNotNullOfOrNull { it.format.containerMimeType } ?: guessContainer(uri)
      val m = LinkedHashMap<String, Any?>()
      m["ok"] = true
      container?.let { m["container"] = it }
      if (r.durationUs != C.TIME_UNSET) m["durationSeconds"] = r.durationUs / 1_000_000.0
      m["tracks"] = tracks
      putStat(m, uri)
      m["wallMs"] = elapsedMs(start)
      m
    } catch (e: AnalysisCancelledException) {
      throw e
    } catch (e: ProbeFailure) {
      logW("probe failed (${e.kind}): ${e.message}")
      val m = LinkedHashMap<String, Any?>()
      m["ok"] = false
      m["error"] = e.kind
      m["errorMessage"] = e.message
      guessContainer(uri)?.let { m["container"] = it }
      m["tracks"] = emptyList<Any>()
      putStat(m, uri)
      m["wallMs"] = elapsedMs(start)
      m
    }
  }

  /**
   * Runs the retrieval and returns the flattened formats (group-major, see [TrackFacts.flatten]).
   * Throws [ProbeFailure] for every expected failure and [AnalysisCancelledException] on cancel.
   */
  fun retrieve(uri: String, timeoutMs: Long = PROBE_TIMEOUT_MS): Retrieved {
    val retriever = MetadataRetriever.Builder(context, MediaItem.fromUri(uri)).build()
    try {
      // Both futures share one preparation; the second `retrieve*` call does not re-read the file.
      val tracksFuture = retriever.retrieveTrackGroups()
      val durationFuture = retriever.retrieveDurationUs()
      val deadline = System.nanoTime() + timeoutMs * 1_000_000L

      val groups: TrackGroupArray = try {
        await(tracksFuture, deadline)
      } catch (e: TimeoutException) {
        throw ProbeFailure("timeout", "Probe timed out after ${timeoutMs / 1000} s", e)
      } catch (e: ExecutionException) {
        throw classify(e.cause ?: e)
      }

      val tracks = TrackFacts.flatten(groups)
      if (tracks.isEmpty()) {
        throw ProbeFailure("unsupported-container", "No tracks found in the file", null)
      }

      // Duration is a nicety: a failure here must not fail an otherwise good probe.
      val durationUs = try {
        await(durationFuture, deadline) ?: C.TIME_UNSET
      } catch (e: TimeoutException) {
        C.TIME_UNSET
      } catch (e: ExecutionException) {
        C.TIME_UNSET
      }
      return Retrieved(tracks, durationUs)
    } finally {
      retriever.close()
    }
  }

  /** `Future.get` in short slices so a JS `cancel()` is honoured within ~200 ms. */
  private fun <T> await(future: Future<T>, deadlineNs: Long): T {
    while (true) {
      cancel.throwIfCancelled()
      val remainingMs = (deadlineNs - System.nanoTime()) / 1_000_000L
      if (remainingMs <= 0) throw TimeoutException()
      try {
        return future.get(minOf(remainingMs, 200L), TimeUnit.MILLISECONDS)
      } catch (e: TimeoutException) {
        // Not due yet: loop and re-check cancel and the deadline.
      } catch (e: InterruptedException) {
        Thread.currentThread().interrupt()
        throw AnalysisCancelledException()
      }
    }
  }

  /**
   * Maps an extraction failure to a `ProbeError`, walking the whole cause chain because Media3
   * wraps the underlying exception (e.g. `ContentDataSourceException(FileNotFoundException)`).
   * "Not recognised as media" wins over "could not open": a container sniff failure is only
   * reached after the file was read successfully.
   */
  private fun classify(error: Throwable): ProbeFailure {
    val chain = generateSequence(error) { it.cause }.take(16).toList()
    val kind = when {
      chain.any { it is UnrecognizedInputFormatException } -> "unsupported-container"
      chain.any { it is SecurityException || it is FileNotFoundException || it is DataSourceException } -> "unreadable"
      // Any other I/O failure while opening or reading (but not a malformed-container
      // ParserException, which is a media problem, not an access problem).
      chain.any { it is IOException && it !is androidx.media3.common.ParserException } -> "unreadable"
      else -> "other"
    }
    return ProbeFailure(kind, error.rootMessage(), error)
  }

  private fun putStat(m: MutableMap<String, Any?>, uri: String) {
    val stat = stat(uri)
    stat["sizeBytes"]?.let { m["sizeBytes"] = it }
    stat["lastModifiedMs"]?.let { m["lastModifiedMs"] = it }
  }

  /**
   * `fileStat(uri)`: size and last-modified time, the parts of the stored fingerprint (plan §9).
   * One provider query for a content:// URI (`OpenableColumns.SIZE`, plus the SAF document's
   * `COLUMN_LAST_MODIFIED` when the provider has it); `java.io.File` for file://. Either value is
   * left out when unknown. Never throws: a file that can't be queried simply has no stat.
   */
  fun stat(uri: String): Map<String, Any?> {
    val m = LinkedHashMap<String, Any?>()
    val parsed = Uri.parse(uri)
    try {
      when (parsed.scheme) {
        "content" -> context.contentResolver.query(parsed, null, null, null, null)?.use { c ->
          if (c.moveToFirst()) {
            val sizeIdx = c.getColumnIndex(OpenableColumns.SIZE)
            if (sizeIdx >= 0 && !c.isNull(sizeIdx)) m["sizeBytes"] = c.getLong(sizeIdx).toDouble()
            val modIdx = c.getColumnIndex(DocumentsContract.Document.COLUMN_LAST_MODIFIED)
            if (modIdx >= 0 && !c.isNull(modIdx)) {
              val mod = c.getLong(modIdx)
              if (mod > 0) m["lastModifiedMs"] = mod.toDouble()
            }
          }
        }
        "file", null -> {
          val f = java.io.File(parsed.path ?: uri)
          if (f.exists()) {
            m["sizeBytes"] = f.length().toDouble()
            if (f.lastModified() > 0) m["lastModifiedMs"] = f.lastModified().toDouble()
          }
        }
      }
    } catch (e: Exception) {
      logW("stat failed for a file", e)
    }
    return m
  }

  /** Extension-based container guess for when no track carries `containerMimeType`. */
  private fun guessContainer(uri: String): String? {
    val name = displayName(uri) ?: return null
    val ext = name.substringAfterLast('.', "").lowercase()
    return when (ext) {
      "mkv" -> "video/x-matroska"
      "mka" -> "audio/x-matroska"
      "webm" -> "video/webm"
      "mp4", "m4v" -> "video/mp4"
      "m4a", "m4b" -> "audio/mp4"
      "mov" -> "video/quicktime"
      "avi" -> "video/x-msvideo"
      "ts", "m2ts", "mts" -> "video/mp2t"
      "mpg", "mpeg" -> "video/mpeg"
      "mp3" -> "audio/mpeg"
      "flac" -> "audio/flac"
      "ogg", "oga", "opus" -> "audio/ogg"
      "wav" -> "audio/wav"
      "aac" -> "audio/aac"
      else -> null
    }
  }

  /** File name for a content:// or file:// URI: the provider's display name, else the last path segment. */
  private fun displayName(uri: String): String? {
    val parsed = Uri.parse(uri)
    if (parsed.scheme == "content") {
      try {
        context.contentResolver.query(parsed, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)?.use { c ->
          if (c.moveToFirst()) {
            val idx = c.getColumnIndex(OpenableColumns.DISPLAY_NAME)
            if (idx >= 0) return c.getString(idx)
          }
        }
      } catch (e: Exception) {
        // fall through to the path segment
      }
    }
    return parsed.lastPathSegment
  }

  companion object {
    /** The plan's probe budget: a stuck network share must not hang the lab. */
    const val PROBE_TIMEOUT_MS = 20_000L
  }
}
