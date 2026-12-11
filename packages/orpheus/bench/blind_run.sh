#!/usr/bin/env bash
# 多进程分片生成盲测样本，合并到一个目录；默认 3 个 worker、5s + 过渡 + 5s。
# 用法：./blind_run.sh [workers] [pairs] [pre] [post] [out]
set -euo pipefail
cd "$(dirname "$0")"

WORKERS=${1:-3}
PAIRS=${2:-630}
PRE=${3:-5}
POST=${4:-5}
OUT=${5:-out/blind-full}

case "$OUT" in
  out/blind|out/blind/) echo "拒绝覆盖正在打标的 $OUT，请换一个输出目录" >&2; exit 1 ;;
esac

rm -rf "$OUT"
mkdir -p "$OUT"
echo "workers=$WORKERS pairs=$PAIRS clip=${PRE}s+${POST}s out=$OUT"

pids=()
for i in $(seq 0 $((WORKERS - 1))); do
  mkdir -p "$OUT/slice$i"
  nice -n 15 ./run.sh --blind --blind-out "$OUT/slice$i" \
    --blind-pairs "$PAIRS" --blind-candidates 3 \
    --blind-pre "$PRE" --blind-post "$POST" --blind-slice "$i/$WORKERS" \
    > "$OUT/slice$i.log" 2>&1 &
  pids+=($!)
done

status=0
for pid in "${pids[@]}"; do wait "$pid" || status=1; done
if [ "$status" -ne 0 ]; then
  echo "有分片失败，日志在 $OUT/slice*.log" >&2
  exit 1
fi
python3 merge_blind.py "$OUT"
