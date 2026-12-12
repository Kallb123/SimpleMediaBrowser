#!/usr/bin/env node
/**
 * Desktop reference for the Analysis lab (docs/library-analysis-m0.md).
 *
 *   node scripts/analysis-reference.mjs <folder> [--out reference.json] [--no-sampled]
 *
 * For each media file in <folder> (top level and one level of subfolders) this runs ffprobe for a
 * compact stream summary and ffmpeg's ebur128 filter on the default audio stream, once over the
 * whole track and (unless --no-sampled) once over the sampling windows the app uses. The JSON it
 * writes is read by `parseReference` in src/scripts/analysisLab.ts; keep the two in step.
 *
 * Needs Node >= 20 and ffmpeg + ffprobe on PATH. No npm dependencies.
 */
import { spawnSync } from 'node:child_process';
import { readdirSync, statSync, writeFileSync } from 'node:fs';
import { basename, extname, join, resolve } from 'node:path';

const VIDEO_EXTS = ['mkv', 'mp4', 'm4v', 'webm', 'avi', 'mov', 'ts', 'm2ts', 'wmv'];
const AUDIO_EXTS = ['mp3', 'm4a', 'm4b', 'aac', 'flac', 'ogg', 'opus', 'wav'];
const MEDIA_EXTS = new Set([...VIDEO_EXTS, ...AUDIO_EXTS]);

const log = (...args) => console.error(...args);

function usage(code) {
    log('Usage: node scripts/analysis-reference.mjs <folder> [--out reference.json] [--no-sampled]');
    process.exit(code);
}

function parseArgs(argv) {
    const opts = { folder: null, out: 'reference.json', sampled: true };
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        if (a === '--out') opts.out = argv[++i] ?? usage(2);
        else if (a === '--no-sampled') opts.sampled = false;
        else if (a === '-h' || a === '--help') usage(0);
        else if (a.startsWith('--')) { log(`Unknown option ${a}`); usage(2); }
        else if (opts.folder === null) opts.folder = a;
        else usage(2);
    }
    if (!opts.folder) usage(2);
    return opts;
}

/** Same windows as `sampleWindows` in src/scripts/loudnessPlan.ts (n=12, 15 s, 5 % to 95 %). */
function sampleWindows(durationSeconds, n = 12, windowSeconds = 15, from = 0.05, to = 0.95) {
    if (!Number.isFinite(durationSeconds) || durationSeconds <= 0) return [];
    if (n < 1 || windowSeconds <= 0) return [];
    if (durationSeconds < n * windowSeconds) return [];
    const start = from * durationSeconds;
    const end = to * durationSeconds;
    const span = end - start - windowSeconds;
    if (span < 0) return [];
    const step = n > 1 ? span / (n - 1) : 0;
    const windows = [];
    for (let i = 0; i < n; i++) windows.push({ startSeconds: start + i * step, durationSeconds: windowSeconds });
    return windows;
}

function run(cmd, args) {
    const r = spawnSync(cmd, args, { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
    if (r.error) {
        if (r.error.code === 'ENOENT') {
            log(`"${cmd}" was not found. Install FFmpeg (it provides ffmpeg and ffprobe) and make sure both are on your PATH.`);
            process.exit(1);
        }
        throw r.error;
    }
    return r;
}

function listMedia(folder) {
    const out = [];
    const scan = (dir, depth) => {
        let entries;
        try { entries = readdirSync(dir).sort(); } catch (e) { log(`Cannot read ${dir}: ${e.message}`); return; }
        for (const name of entries) {
            const p = join(dir, name);
            let st;
            try { st = statSync(p); } catch { continue; }
            if (st.isDirectory()) { if (depth < 1) scan(p, depth + 1); }
            else if (MEDIA_EXTS.has(extname(name).slice(1).toLowerCase())) out.push(p);
        }
    };
    scan(folder, 0);
    return out;
}

const num = (v) => {
    const n = typeof v === 'string' ? Number.parseFloat(v) : v;
    return typeof n === 'number' && Number.isFinite(n) ? n : null;
};

function probeFile(path) {
    const r = run('ffprobe', ['-v', 'error', '-show_streams', '-show_format', '-of', 'json', path]);
    if (r.status !== 0) throw new Error(`ffprobe failed: ${r.stderr.trim().split('\n').pop()}`);
    const j = JSON.parse(r.stdout);
    const streams = (j.streams ?? []).map((s) => ({
        index: s.index,
        codec_type: s.codec_type ?? 'unknown',
        codec_name: s.codec_name ?? null,
        profile: s.profile ?? null,
        channels: num(s.channels),
        sample_rate: num(s.sample_rate),
        width: num(s.width),
        height: num(s.height),
        r_frame_rate: s.r_frame_rate ?? null,
        color_transfer: s.color_transfer ?? null,
        language: s.tags?.language ?? null,
        default: s.disposition?.default === 1,
    }));
    const duration = num(j.format?.duration) ?? num((j.streams ?? []).find((s) => num(s.duration) !== null)?.duration);
    return { format_name: j.format?.format_name ?? null, duration, streams };
}

/** Ordinal among audio streams of the default-disposition audio stream, else the first. null without audio. */
function pickAudioOrdinal(streams) {
    const audio = streams.filter((s) => s.codec_type === 'audio');
    if (audio.length === 0) return null;
    const def = audio.findIndex((s) => s.default);
    return def >= 0 ? def : 0;
}

/** Reads I / LRA / true peak from the "Summary:" block ebur128 prints to stderr. */
function parseSummary(stderr) {
    const at = stderr.lastIndexOf('Summary:');
    if (at < 0) return null;
    const block = stderr.slice(at);
    const grab = (re) => {
        const m = block.match(re);
        if (!m) return null;
        return Number.isFinite(Number(m[1])) ? Number(m[1]) : null; // "-inf" becomes null
    };
    return {
        integratedLufs: grab(/I:\s+(-?[\d.]+|-?inf)\s+LUFS/),
        loudnessRangeLu: grab(/LRA:\s+(-?[\d.]+|-?inf)\s+LU\b/),
        truePeakDbtp: grab(/Peak:\s+(-?[\d.]+|-?inf)\s+dBFS/),
    };
}

function measureFull(path, ordinal) {
    const r = run('ffmpeg', [
        '-hide_banner', '-nostats', '-i', path, '-map', `0:a:${ordinal}`,
        '-af', 'ebur128=peak=true:framelog=quiet', '-f', 'null', '-',
    ]);
    if (r.status !== 0) throw new Error(`ffmpeg ebur128 failed: ${r.stderr.trim().split('\n').pop()}`);
    const s = parseSummary(r.stderr);
    if (!s) throw new Error('ffmpeg printed no ebur128 summary');
    return s;
}

function measureSampled(path, ordinal, windows) {
    const n = windows.length;
    const split = `[0:a:${ordinal}]asplit=${n}${windows.map((_, i) => `[s${i}]`).join('')}`;
    const trims = windows.map((w, i) =>
        `[s${i}]atrim=start=${w.startSeconds.toFixed(3)}:duration=${w.durationSeconds.toFixed(3)},asetpts=PTS-STARTPTS[w${i}]`);
    const concat = `${windows.map((_, i) => `[w${i}]`).join('')}concat=n=${n}:v=0:a=1,ebur128=peak=true:framelog=quiet[out]`;
    const graph = [split, ...trims, concat].join(';');
    const r = run('ffmpeg', ['-hide_banner', '-nostats', '-i', path, '-filter_complex', graph, '-map', '[out]', '-f', 'null', '-']);
    if (r.status !== 0) throw new Error(`ffmpeg sampled ebur128 failed: ${r.stderr.trim().split('\n').pop()}`);
    const s = parseSummary(r.stderr);
    if (!s) throw new Error('ffmpeg printed no ebur128 summary (sampled)');
    return s.integratedLufs;
}

function main() {
    const opts = parseArgs(process.argv.slice(2));
    const folder = resolve(opts.folder);
    const ver = run('ffmpeg', ['-version']);
    run('ffprobe', ['-version']);
    const ffmpegVersion = ver.stdout.split('\n')[0]?.trim() ?? null;

    const paths = listMedia(folder);
    if (paths.length === 0) { log(`No media files found in ${folder}`); process.exit(1); }
    log(`${ffmpegVersion}\n${paths.length} files in ${folder}`);

    const files = {};
    let failures = 0;
    paths.forEach((p, i) => {
        const name = basename(p);
        log(`[${i + 1}/${paths.length}] ${name}`);
        if (Object.hasOwn(files, name)) { log(`  skipped: another file named ${name} was already measured`); return; }
        try {
            const ffprobe = probeFile(p);
            const ordinal = pickAudioOrdinal(ffprobe.streams);
            const entry = {
                durationSeconds: ffprobe.duration,
                audioOrdinal: ordinal,
                integratedLufs: null,
                loudnessRangeLu: null,
                truePeakDbtp: null,
                sampledIntegratedLufs: null,
                windows: [],
                ffprobe,
            };
            if (ordinal === null) {
                log('  no audio stream');
            } else {
                const full = measureFull(p, ordinal);
                entry.integratedLufs = full.integratedLufs;
                entry.loudnessRangeLu = full.loudnessRangeLu;
                entry.truePeakDbtp = full.truePeakDbtp;
                // No windows (short track): "sampled" is the full measurement, as in the app.
                entry.sampledIntegratedLufs = full.integratedLufs;
                if (opts.sampled) {
                    entry.windows = sampleWindows(ffprobe.duration ?? 0);
                    if (entry.windows.length > 0) entry.sampledIntegratedLufs = measureSampled(p, ordinal, entry.windows);
                }
                log(`  full ${entry.integratedLufs} LUFS · sampled ${entry.sampledIntegratedLufs} LUFS`);
            }
            files[name] = entry;
        } catch (e) {
            failures++;
            log(`  FAILED: ${e.message}`);
        }
    });

    const reference = { schemaVersion: 1, generatedAt: new Date().toISOString(), ffmpegVersion, files };
    writeFileSync(opts.out, JSON.stringify(reference, null, 2) + '\n');
    log(`Wrote ${Object.keys(files).length} files to ${opts.out}${failures ? ` (${failures} failed)` : ''}`);
}

main();
