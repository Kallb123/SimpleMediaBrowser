cmake_minimum_required(VERSION 3.18.1)
project(zibo_ebur128 C)

set(CMAKE_C_STANDARD 99)
set(CMAKE_C_STANDARD_REQUIRED ON)
# GNU extensions (the default) keep M_PI visible in math.h.
set(CMAKE_C_EXTENSIONS ON)

# Vendored libebur128 v1.2.6 (MIT) plus a small JNI shim. The vendored queue/sys/queue.h
# provides <sys/queue.h> for ebur128.c in case the NDK sysroot's copy is missing or different.
add_library(zibo_ebur128 SHARED
  libebur128/ebur128.c
  ebur128_jni.c
)

target_include_directories(zibo_ebur128 PRIVATE
  libebur128
  libebur128/queue
)

# -O3 even for debug variants: realtimeFactor is one of the spike's measurements, and an
# unoptimised K-weighting filter would make meter B look slower than it is.
target_compile_options(zibo_ebur128 PRIVATE -O3 -fno-math-errno)

# 16 KB page size support (Android 15+ devices; required for Play uploads targeting API 35+).
target_link_options(zibo_ebur128 PRIVATE -Wl,-z,max-page-size=16384)

target_link_libraries(zibo_ebur128 m log)
