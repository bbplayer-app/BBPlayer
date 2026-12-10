// Signalsmith Stretch 的薄 JNI 封装：混音器里上一首变速不变调用。
// 数据都是交错浮点；内部按声道拆开，缓冲预先分配，处理时不再分配内存。
#include <jni.h>

#include <algorithm>
#include <vector>

#include "signalsmith-stretch/signalsmith-stretch.h"

namespace {

struct Stretcher {
    signalsmith::stretch::SignalsmithStretch<float> stretch;
    int channels;
    std::vector<std::vector<float>> in;
    std::vector<std::vector<float>> out;

    Stretcher(int channels, int sampleRate) : channels(channels), in(channels), out(channels) {
        stretch.presetCheaper(channels, static_cast<float>(sampleRate), true);
    }

    void ensure(std::vector<std::vector<float>> &buffers, int frames) {
        if (static_cast<int>(buffers[0].size()) < frames) {
            for (auto &b : buffers) b.resize(frames);
        }
    }

    void deinterleave(const float *src, int frames) {
        ensure(in, frames);
        for (int c = 0; c < channels; ++c) {
            float *dst = in[c].data();
            for (int i = 0; i < frames; ++i) dst[i] = src[i * channels + c];
        }
    }
};

Stretcher *from(jlong handle) { return reinterpret_cast<Stretcher *>(handle); }

}  // namespace

extern "C" JNIEXPORT jlong JNICALL
Java_expo_modules_orpheus_mixer_TimeStretch_nativeCreate(JNIEnv *, jclass, jint channels, jint sampleRate, jint maxFrames) {
    auto *s = new Stretcher(channels, sampleRate);
    int seek = s->stretch.inputLatency() + 2 * s->stretch.outputLatency();
    s->ensure(s->in, std::max<int>(maxFrames, seek));
    s->ensure(s->out, maxFrames);
    return reinterpret_cast<jlong>(s);
}

extern "C" JNIEXPORT void JNICALL
Java_expo_modules_orpheus_mixer_TimeStretch_nativeRelease(JNIEnv *, jclass, jlong handle) {
    delete from(handle);
}

extern "C" JNIEXPORT jint JNICALL
Java_expo_modules_orpheus_mixer_TimeStretch_nativeInputLatency(JNIEnv *, jclass, jlong handle) {
    return from(handle)->stretch.inputLatency();
}

extern "C" JNIEXPORT jint JNICALL
Java_expo_modules_orpheus_mixer_TimeStretch_nativeOutputLatency(JNIEnv *, jclass, jlong handle) {
    return from(handle)->stretch.outputLatency();
}

// 从 [input] 开头的 [frames] 帧开始：之后 process 出的第一帧就对应 input 第 0 帧（倍率由 frames 推出）
extern "C" JNIEXPORT void JNICALL
Java_expo_modules_orpheus_mixer_TimeStretch_nativeOutputSeek(JNIEnv *env, jclass, jlong handle, jfloatArray input, jint frames) {
    auto *s = from(handle);
    auto *src = static_cast<float *>(env->GetPrimitiveArrayCritical(input, nullptr));
    s->deinterleave(src, frames);
    env->ReleasePrimitiveArrayCritical(input, src, JNI_ABORT);
    s->stretch.outputSeek(s->in, frames);
}

extern "C" JNIEXPORT void JNICALL
Java_expo_modules_orpheus_mixer_TimeStretch_nativeProcess(
    JNIEnv *env, jclass, jlong handle, jfloatArray input, jint inFrames, jfloatArray output, jint outFrames) {
    auto *s = from(handle);
    auto *src = static_cast<float *>(env->GetPrimitiveArrayCritical(input, nullptr));
    s->deinterleave(src, inFrames);
    env->ReleasePrimitiveArrayCritical(input, src, JNI_ABORT);
    s->ensure(s->out, outFrames);
    s->stretch.process(s->in, inFrames, s->out, outFrames);
    auto *dst = static_cast<float *>(env->GetPrimitiveArrayCritical(output, nullptr));
    const int channels = s->channels;
    for (int c = 0; c < channels; ++c) {
        const float *o = s->out[c].data();
        for (int i = 0; i < outFrames; ++i) dst[i * channels + c] = o[i];
    }
    env->ReleasePrimitiveArrayCritical(output, dst, 0);
}
