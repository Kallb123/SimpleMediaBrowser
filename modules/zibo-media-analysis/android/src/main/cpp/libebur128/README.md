# Vendored libebur128

Unmodified copy of the EBU R128 / ITU-R BS.1770-4 loudness library, used by meter B of the
`zibo-media-analysis` spike (`../ebur128_jni.c` wraps it for JNI).

- Upstream: https://github.com/jiixyj/libebur128
- Version: v1.2.6
- Commit: `67b33abe1558160ed76ada1322329b0e9e058b02`
- Licence: MIT (see `COPYING`; copyright (c) 2011 Jan Kokemueller)

Files, fetched from raw.githubusercontent.com at that commit:

| Here | Upstream path |
|---|---|
| `ebur128.c` | `ebur128/ebur128.c` |
| `ebur128.h` | `ebur128/ebur128.h` |
| `queue/sys/queue.h` | `ebur128/queue/sys/queue.h` (BSD queue macros, included as `<sys/queue.h>`) |
| `COPYING` | `COPYING` |

To update: replace the files from a newer tag and adjust the commit above.
