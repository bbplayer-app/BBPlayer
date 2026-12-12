#!/usr/bin/env bash
# 跑评测台，参数见 src/bench/Bench.kt 的 main（--case A1,B --no-audio --no-model --out 目录 --golden 目录）
set -euo pipefail
cd "$(dirname "$0")"
exec mise exec kotlin@2.1 java@17 -- kotlin -J-Xmx4g -J-Djava.library.path=build -J-Dbench.dir=. -cp build/bench.jar bench.BenchKt "$@"
