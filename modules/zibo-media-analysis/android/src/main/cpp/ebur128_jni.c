/*
 * JNI shim over libebur128 for expo.modules.zibomediaanalysis.Ebur128Jni.
 * A handle is an ebur128_state* stored in a jlong; 0 means "none".
 */
#include <jni.h>
#include <math.h>
#include <stdint.h>
#include <stdlib.h>

#include "ebur128.h"

#define JNI_FN(name) Java_expo_modules_zibomediaanalysis_Ebur128Jni_##name

/*
 * Integrated + loudness range + sample peak, plus true peak when asked for. True peak runs a 4x
 * oversampling filter over every sample and is most of the meter's CPU time (about 80 % in a host
 * benchmark), and the plan only needs it for boost (M8), so it is optional.
 */
#define ZIBO_MODE (EBUR128_MODE_I | EBUR128_MODE_LRA | EBUR128_MODE_SAMPLE_PEAK)

JNIEXPORT jlong JNICALL JNI_FN(create)(JNIEnv* env, jobject thiz, jint channels, jint sample_rate, jboolean true_peak) {
  (void) env;
  (void) thiz;
  if (channels <= 0 || sample_rate <= 0) return 0;
  int mode = ZIBO_MODE | (true_peak ? EBUR128_MODE_TRUE_PEAK : 0);
  ebur128_state* st = ebur128_init((unsigned int) channels, (unsigned long) sample_rate, mode);
  if (!st) return 0;

  /*
   * libebur128's default map for >= 6 channels is L, R, C, unused (LFE), Ls, Rs, then unused.
   * That matches Android's 5.1 order (FL FR FC LFE BL BR). For 7.1 (FL FR FC LFE BL BR SL SR)
   * the two side channels must also count as surrounds (BS.1770 weights them +1.5 dB) instead
   * of being ignored. Other layouts (e.g. 6.1) keep the default and are only approximate.
   */
  if (channels == 8) {
    ebur128_set_channel(st, 6, EBUR128_Mp090);
    ebur128_set_channel(st, 7, EBUR128_Mm090);
  }
  return (jlong) (intptr_t) st;
}

JNIEXPORT void JNICALL JNI_FN(destroy)(JNIEnv* env, jobject thiz, jlong handle) {
  (void) env;
  (void) thiz;
  ebur128_state* st = (ebur128_state*) (intptr_t) handle;
  if (st) ebur128_destroy(&st);
}

JNIEXPORT jint JNICALL JNI_FN(addFramesFloat)(JNIEnv* env, jobject thiz, jlong handle, jfloatArray samples, jint frames) {
  (void) thiz;
  ebur128_state* st = (ebur128_state*) (intptr_t) handle;
  if (!st || frames < 0) return -1;
  if (frames == 0) return 0;
  if ((*env)->GetArrayLength(env, samples) < (jsize) ((jlong) frames * (jlong) st->channels)) return -2;
  jfloat* data = (*env)->GetFloatArrayElements(env, samples, NULL);
  if (!data) return -3;
  int rc = ebur128_add_frames_float(st, (const float*) data, (size_t) frames);
  /* JNI_ABORT: the array was only read, skip the copy back. */
  (*env)->ReleaseFloatArrayElements(env, samples, data, JNI_ABORT);
  return rc;
}

JNIEXPORT jdouble JNICALL JNI_FN(loudnessGlobal)(JNIEnv* env, jobject thiz, jlong handle) {
  (void) env;
  (void) thiz;
  ebur128_state* st = (ebur128_state*) (intptr_t) handle;
  double out = NAN;
  if (!st || ebur128_loudness_global(st, &out) != EBUR128_SUCCESS) return NAN;
  return out;
}

JNIEXPORT jdouble JNICALL JNI_FN(loudnessRange)(JNIEnv* env, jobject thiz, jlong handle) {
  (void) env;
  (void) thiz;
  ebur128_state* st = (ebur128_state*) (intptr_t) handle;
  double out = NAN;
  if (!st || ebur128_loudness_range(st, &out) != EBUR128_SUCCESS) return NAN;
  return out;
}

/* Copies the Java handle array into a malloc'd ebur128_state* array. Caller frees. */
static ebur128_state** copy_states(JNIEnv* env, jlongArray handles, size_t* count) {
  jsize n = (*env)->GetArrayLength(env, handles);
  *count = (size_t) n;
  if (n <= 0) return NULL;
  ebur128_state** states = (ebur128_state**) malloc(sizeof(ebur128_state*) * (size_t) n);
  if (!states) return NULL;
  jlong* raw = (*env)->GetLongArrayElements(env, handles, NULL);
  if (!raw) {
    free(states);
    return NULL;
  }
  for (jsize i = 0; i < n; i++) {
    states[i] = (ebur128_state*) (intptr_t) raw[i];
    if (!states[i]) {
      (*env)->ReleaseLongArrayElements(env, handles, raw, JNI_ABORT);
      free(states);
      return NULL;
    }
  }
  (*env)->ReleaseLongArrayElements(env, handles, raw, JNI_ABORT);
  return states;
}

JNIEXPORT jdouble JNICALL JNI_FN(loudnessGlobalMultiple)(JNIEnv* env, jobject thiz, jlongArray handles) {
  (void) thiz;
  size_t n = 0;
  ebur128_state** states = copy_states(env, handles, &n);
  if (!states) return NAN;
  double out = NAN;
  int rc = ebur128_loudness_global_multiple(states, n, &out);
  free(states);
  return rc == EBUR128_SUCCESS ? out : NAN;
}

JNIEXPORT jdouble JNICALL JNI_FN(loudnessRangeMultiple)(JNIEnv* env, jobject thiz, jlongArray handles) {
  (void) thiz;
  size_t n = 0;
  ebur128_state** states = copy_states(env, handles, &n);
  if (!states) return NAN;
  double out = NAN;
  int rc = ebur128_loudness_range_multiple(states, n, &out);
  free(states);
  return rc == EBUR128_SUCCESS ? out : NAN;
}

JNIEXPORT jdouble JNICALL JNI_FN(truePeak)(JNIEnv* env, jobject thiz, jlong handle, jint channel) {
  (void) env;
  (void) thiz;
  ebur128_state* st = (ebur128_state*) (intptr_t) handle;
  double out = NAN;
  if (!st || channel < 0 || ebur128_true_peak(st, (unsigned int) channel, &out) != EBUR128_SUCCESS) return NAN;
  return out;
}

JNIEXPORT jdouble JNICALL JNI_FN(samplePeak)(JNIEnv* env, jobject thiz, jlong handle, jint channel) {
  (void) env;
  (void) thiz;
  ebur128_state* st = (ebur128_state*) (intptr_t) handle;
  double out = NAN;
  if (!st || channel < 0 || ebur128_sample_peak(st, (unsigned int) channel, &out) != EBUR128_SUCCESS) return NAN;
  return out;
}
