#!/usr/bin/env python3
"""把 v1 盲测 pairs.jsonl 迁移成 v2 特征，不重新渲染音频。

v2 变化：
  - mode 拆成 6 个 one-hot：BEAT_MIX / ECHO_OUT / FADE_THEN_CUT / CROSSFADE / HARD_CUT / FADE_IN
  - 去掉与 is_beat_mix 完全共线的 has_bass_swap
  - 其余特征保持语义，索引整体平移

用法：
  python migrate_features_v2.py --pairs out/blind-full/pairs.jsonl --out out/blind-v2
"""

import argparse
import json
import os

MODES = ["BEAT_MIX", "ECHO_OUT", "FADE_THEN_CUT", "CROSSFADE", "HARD_CUT", "FADE_IN"]

NAMES = [
    "is_beat_mix", "is_echo_out", "is_fade_then_cut", "is_crossfade", "is_hard_cut", "is_fade_in",
    "overlap_sec", "overlap_beats", "stretch_ratio_abs", "is_octave_folded", "cut_outro_sec", "cut_intro_sec",
    "win_vocal_overlap_sec", "win_vocal_a_mean", "win_vocal_b_mean", "win_loud_jump_abs_db", "win_energy_bump_db",
    "grid_align_err_ms", "is_phrase_aligned", "bpm_mean", "bpm_diff_pct", "beat_conf_min", "bar_match",
    "camelot_dist", "key_conf_min", "a_tail_fade_sec", "b_head_is_sharp", "a_perc", "b_perc",
    "macro_loud_diff_abs_db", "effnet_cosine_sim", "tag_weighted_jaccard", "genre_elec_min", "genre_rock_max",
    "genre_ballad_max", "a_block_ms", "b_block_ms",
]


def migrate(side: dict) -> list:
    old = side["features"]
    if len(old) != 36:
        raise ValueError(f"{side['cand_id']} 不是 36 维")
    new = [0.0] * 37
    mode = side["plan"]["mode"]
    for i, name in enumerate(MODES):
        new[i] = 1.0 if mode == name else 0.0
    new[6:12] = [old[4], old[5], old[6], old[7], old[8], old[9]]
    # old[10] = has_bass_swap，删除
    new[12:37] = old[11:36]
    return new


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--pairs", default="out/blind-full/pairs.jsonl")
    ap.add_argument("--out", default="out/blind-v2")
    args = ap.parse_args()
    os.makedirs(args.out, exist_ok=True)

    rows = []
    with open(args.pairs, encoding="utf-8") as f:
        for line in f:
            rec = json.loads(line)
            for side in ("left", "right"):
                rec[side]["features"] = migrate(rec[side])
            rec["feature_version"] = 2
            rec["feature_count"] = 37
            rows.append(rec)
    with open(os.path.join(args.out, "pairs.jsonl"), "w", encoding="utf-8") as f:
        for rec in rows:
            f.write(json.dumps(rec, ensure_ascii=False, separators=(",", ":")) + "\n")
    with open(os.path.join(args.out, "feature_schema.json"), "w", encoding="utf-8") as f:
        json.dump({"feature_version": 2, "feature_count": 37, "names": NAMES}, f, ensure_ascii=False, indent=2)

    modes = {}
    for rec in rows:
        for side in ("left", "right"):
            m = rec[side]["plan"]["mode"]
            modes[m] = modes.get(m, 0) + 1
    print(f"迁移 {len(rows)} 条对比到 {args.out}；模式分布 {modes}")


if __name__ == "__main__":
    main()
