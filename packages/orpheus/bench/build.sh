#!/usr/bin/env bash
# 编译评测台：手机上的纯 Kotlin 分析 / 规划 / 混音代码 + 电脑版的 Signalsmith 动态库
set -euo pipefail
cd "$(dirname "$0")"
SRC=../android/src/main/java/expo/modules/orpheus
DEPS=.deps
BUILD=build
mkdir -p "$DEPS" "$BUILD"

fetch() { # 名字 URL sha256（和 android/src/main/cpp/CMakeLists.txt 里固定的版本一致）
  local dir="$DEPS/$1"
  [ -d "$dir" ] && return
  curl -fsSL "$2" -o "$DEPS/$1.tar.gz"
  echo "$3  $DEPS/$1.tar.gz" | shasum -a 256 -c - >/dev/null
  mkdir -p "$dir" && tar -xzf "$DEPS/$1.tar.gz" -C "$dir" --strip-components 1
  rm "$DEPS/$1.tar.gz"
}
fetch linear https://github.com/Signalsmith-Audio/linear/archive/7bb1c8f36794d6980080ce817c91f8da8fe56a66.tar.gz \
  07dfbe843844f6f15b732e6f7e53c9fcfc9f224b2581e4fc572b7ef922037034
fetch stretch https://github.com/Signalsmith-Audio/signalsmith-stretch/archive/88061fd4eda56a2353c5d65c74aa3f4ccf76f9da.tar.gz \
  4dc468e46f208415ca66567cacfd8fb22b01d321fcdb4c2452278fee2426b09d

JH=${JAVA_HOME:-$(mise where java@17)}
if [ ../android/src/main/cpp/orpheus_stretch.cpp -nt "$BUILD/liborpheus_stretch.dylib" ]; then
  clang++ -std=c++17 -O3 -shared -fPIC -I"$JH/include" -I"$JH/include/darwin" \
    -I"$DEPS/linear/include" -I"$DEPS/stretch/include" \
    ../android/src/main/cpp/orpheus_stretch.cpp -o "$BUILD/liborpheus_stretch.dylib"
fi

mise exec kotlin@2.1 java@17 -- kotlinc -nowarn -jvm-target 17 -d "$BUILD/bench.jar" \
  src/androidx/media3/common/util/UnstableApi.kt src/bench/Bench.kt \
  "$SRC"/service/{AnalysisCodec,AudioFrontend,BeatTracker,FeatureSchema,KeyDetector,SegmentAnalysis,TransitionFeatureResolver,TransitionPlanner,VocalDetector}.kt \
  "$SRC"/mixer/{MixDsp,StreamResampler,TimeStretch}.kt "$SRC"/util/Volume.kt
echo "built $BUILD/bench.jar"
