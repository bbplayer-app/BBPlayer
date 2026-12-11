#!/usr/bin/env bash
# 用 out/train/progress.json 训练；额外参数原样传给 train_ranker.py
set -euo pipefail
cd "$(dirname "$0")"
exec uv run --quiet --no-project --with lightgbm --with numpy --with scikit-learn \
  python train_ranker.py --progress out/train/progress.json --out out/train "$@"
