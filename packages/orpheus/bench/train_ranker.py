#!/usr/bin/env python3
"""用盲测标注训练 AutoMix 的 LightGBM pairwise ranker。

标注语义（和 blind/index.html 一致）：
  label =  1  -> record.left 更好，1 个 group，行权重 1.0
  label = -1  -> record.right 更好，1 个 group，行权重 1.0
  label =  0, verdict = tie       -> 左胜/右胜各 1 个 group，行权重 0.3
  label =  0, verdict = both_bad  -> 不进训练，写 both_bad_review.jsonl

旧数据没有 verdict 时按 label 推断：0 当 tie，±1 当对应一侧。

评估用 leave-one-track-out（LOLO）：验证折是“包含这首歌的所有 pair”，训练折是
“完全不包含这首歌的 pair”，避免同一首歌的 embedding / 切点泄漏到验证集。
Pairwise accuracy 只统计明确胜负，tie 组不参与。

运行：
  uv run --with lightgbm --with numpy --with scikit-learn python train_ranker.py \
    --pairs out/blind-full/pairs.jsonl --progress progress.json --out out/train
"""

from __future__ import annotations

import argparse
import json
import math
import os
import sys
from collections import Counter
from dataclasses import dataclass

import numpy as np

FEATURE_VERSION = 1
FEATURE_COUNT = 36
TIE_WEIGHT = 0.3


def fail(msg: str) -> None:
    sys.exit(f"错误：{msg}")


def load_schema(path: str) -> dict:
    if not os.path.exists(path):
        fail(f"找不到 feature_schema.json：{path}")
    with open(path, encoding="utf-8") as f:
        schema = json.load(f)
    if "feature_version" not in schema or "feature_count" not in schema:
        fail(f"{path} 缺少 feature_version / feature_count")
    names = schema.get("names") or []
    if names and len(names) != int(schema["feature_count"]):
        fail(f"{path} names 长度 {len(names)} 和 feature_count {schema['feature_count']} 不一致")
    return schema


def load_pairs(path: str, version: int, count: int) -> dict[str, dict]:
    pairs = {}
    with open(path, encoding="utf-8") as f:
        for line in f:
            line = line.strip()
            if not line:
                continue
            rec = json.loads(line)
            if rec.get("feature_version") != version:
                fail(f"{rec.get('pair_id')} feature_version={rec.get('feature_version')}")
            if rec.get("feature_count") != count:
                fail(f"{rec.get('pair_id')} feature_count={rec.get('feature_count')}")
            for side in ("left", "right"):
                if len(rec[side]["features"]) != count:
                    fail(f"{rec['pair_id']} {side} 只有 {len(rec[side]['features'])} 维")
            pairs[rec["pair_id"]] = rec
    return pairs


def load_votes(path: str) -> dict[str, dict]:
    with open(path, encoding="utf-8") as f:
        data = json.load(f)
    votes = data.get("votes", data)
    if not isinstance(votes, dict):
        fail("progress 文件里没有 votes 字典")
    return votes


def verdict_of(vote: dict) -> str:
    """label 是唯一事实来源；verdict 只保留 tie / both_bad 的区分。"""
    if vote["label"] == 1:
        return "left"
    if vote["label"] == -1:
        return "right"
    return "both_bad" if vote.get("verdict") == "both_bad" else "tie"


def vector(rec: dict, side: str) -> np.ndarray:
    xs = rec[side]["features"]
    if len(xs) != FEATURE_COUNT:
        fail(f"{rec['pair_id']} {side} 特征维度 {len(xs)} != {FEATURE_COUNT}")
    return np.array([math.nan if x is None else float(x) for x in xs], dtype=np.float64)


@dataclass
class Group:
    rows: np.ndarray  # (2, 36)，第 0 行是胜者
    weight: float
    kind: str  # clear / tie
    pair_id: str
    track_a: str
    track_b: str


def build_groups(pairs: dict[str, dict], votes: dict[str, dict]):
    groups: list[Group] = []
    review: list[dict] = []
    missing = []
    for pair_id, vote in votes.items():
        rec = pairs.get(pair_id)
        if rec is None:
            missing.append(pair_id)
            continue
        left, right = vector(rec, "left"), vector(rec, "right")
        verdict = verdict_of(vote)
        if verdict == "both_bad":
            review.append({"vote": vote, "pair": rec})
            continue
        if verdict == "left":
            groups.append(Group(np.vstack([left, right]), 1.0, "clear", pair_id, rec["track_a_id"], rec["track_b_id"]))
        elif verdict == "right":
            groups.append(Group(np.vstack([right, left]), 1.0, "clear", pair_id, rec["track_a_id"], rec["track_b_id"]))
        else:
            groups.append(Group(np.vstack([left, right]), TIE_WEIGHT, "tie", pair_id, rec["track_a_id"], rec["track_b_id"]))
            groups.append(Group(np.vstack([right, left]), TIE_WEIGHT, "tie", pair_id, rec["track_a_id"], rec["track_b_id"]))
    return groups, review, missing


def stack(groups: list[Group]):
    x = np.vstack([g.rows for g in groups])
    y = np.tile(np.array([1, 0]), len(groups))
    sizes = np.full(len(groups), 2, dtype=np.int32)
    weights = np.repeat([g.weight for g in groups], 2).astype(np.float64)
    return x, y, sizes, weights


def lolo_tracks(groups: list[Group]):
    tracks = sorted({g.track_a for g in groups} | {g.track_b for g in groups})
    for track in tracks:
        val = [i for i, g in enumerate(groups) if g.track_a == track or g.track_b == track]
        train = [i for i, g in enumerate(groups) if g.track_a != track and g.track_b != track]
        if val and train:
            yield track, train, val


def ranker(seed: int):
    from lightgbm import LGBMRanker

    return LGBMRanker(
        objective="lambdarank",
        n_estimators=80,
        learning_rate=0.05,
        max_depth=3,
        num_leaves=6,
        min_child_samples=20,
        colsample_bytree=0.7,
        subsample=0.8,
        subsample_freq=1,
        reg_lambda=5.0,
        reg_alpha=0.5,
        random_state=seed,
        n_jobs=2,
        verbose=-1,
    )


def pairwise_accuracy(scores: np.ndarray, groups: list[Group], index: list[int]) -> tuple[int, int]:
    """明确胜负 group：第 0 行应比第 1 行分高。"""
    correct = total = 0
    pos = 0
    for gi in index:
        g = groups[gi]
        s = scores[pos:pos + 2]
        pos += 2
        if g.kind != "clear":
            continue
        total += 1
        if s[0] > s[1]:
            correct += 1
        elif s[0] == s[1]:
            correct += 0.5
    return correct, total


def cv_lightgbm(groups: list[Group], seed: int):
    total_correct = 0.0
    total_n = 0
    per_fold = []
    for track, train, val in lolo_tracks(groups):
        x, y, size, w = stack([groups[i] for i in train])
        xv, _, _, _ = stack([groups[i] for i in val])
        model = ranker(seed)
        model.fit(x, y, group=size, sample_weight=w)
        correct, n = pairwise_accuracy(model.predict(xv), groups, val)
        total_correct += correct
        total_n += n
        per_fold.append((track, correct, n))
    return total_correct / total_n if total_n else math.nan, total_n, per_fold


def cv_logistic(groups: list[Group]):
    from sklearn.impute import SimpleImputer
    from sklearn.linear_model import LogisticRegression
    from sklearn.pipeline import make_pipeline
    from sklearn.preprocessing import StandardScaler

    def make():
        return make_pipeline(
            SimpleImputer(strategy="median", add_indicator=True, keep_empty_features=True),
            StandardScaler(),
            LogisticRegression(C=0.1, max_iter=2000, random_state=7),
        )

    total_correct = 0.0
    total_n = 0
    coefs = []
    for track, train, val in lolo_tracks(groups):
        clear = [i for i in train if groups[i].kind == "clear"]
        if len(clear) < 20:
            continue
        d = np.vstack([groups[i].rows[0] - groups[i].rows[1] for i in clear])
        # 每个 pair 同时给正反两个方向，等价于 Bradley-Terry 的成对 logistic loss
        x = np.vstack([d, -d])
        y = np.concatenate([np.ones(len(clear)), np.zeros(len(clear))])
        model = make().fit(x, y)
        coefs.append(model[-1].coef_[0][:FEATURE_COUNT])
        clear_val = [i for i in val if groups[i].kind == "clear"]
        if not clear_val:
            continue
        d = np.vstack([groups[i].rows[0] - groups[i].rows[1] for i in clear_val])
        p = model.predict_proba(d)[:, 1]
        total_correct += float((p > 0.5).sum() + 0.5 * (p == 0.5).sum())
        total_n += len(clear_val)
    mean_coef = np.mean(coefs, axis=0) if coefs else np.zeros(FEATURE_COUNT)
    return (total_correct / total_n if total_n else math.nan), total_n, mean_coef


def flatten_tree(tree: dict):
    """>=0 的 child 是内部节点编号，-1 是叶子。"""
    nodes: list[dict] = []

    def walk(node: dict) -> int:
        idx = len(nodes)
        nodes.append({})
        if "leaf_value" in node and "split_feature" not in node:
            nodes[idx] = {"leaf": float(node["leaf_value"])}
        else:
            nodes[idx] = {
                "feature": int(node["split_feature"]),
                "threshold": float(node["threshold"]),
                "default_left": bool(node.get("default_left", True)),
                "left": walk(node["left_child"]),
                "right": walk(node["right_child"]),
            }
        return idx

    walk(tree)
    n = len(nodes)
    return {
        "split_feature": [(-1 if "leaf" in nd else nd["feature"]) for nd in nodes],
        "threshold": [(0.0 if "leaf" in nd else nd["threshold"]) for nd in nodes],
        "default_left": [(True if "leaf" in nd else nd["default_left"]) for nd in nodes],
        "left_child": [(-1 if "leaf" in nd else nd["left"]) for nd in nodes],
        "right_child": [(-1 if "leaf" in nd else nd["right"]) for nd in nodes],
        "leaf_value": [(nd["leaf"] if "leaf" in nd else 0.0) for nd in nodes],
    }


def export_model(model, path: str, schema: dict) -> dict:
    trees = [flatten_tree(t["tree_structure"]) for t in model.booster_.dump_model()["tree_info"]]
    payload = {
        "feature_version": FEATURE_VERSION,
        "feature_count": FEATURE_COUNT,
        "feature_names": schema.get("names", []),
        "objective": "lambdarank",
        "trees": trees,
    }
    with open(path, "w", encoding="utf-8") as f:
        json.dump(payload, f, separators=(",", ":"))
    return payload


def predict_flat(payload: dict, x: np.ndarray) -> float:
    score = 0.0
    for tree in payload["trees"]:
        node = 0
        while tree["left_child"][node] >= 0:
            f = tree["split_feature"][node]
            v = x[f]
            go_left = tree["default_left"][node] if math.isnan(v) else v <= tree["threshold"][node]
            node = tree["left_child"][node] if go_left else tree["right_child"][node]
        score += tree["leaf_value"][node]
    return score


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--pairs", default="out/blind-full/pairs.jsonl")
    ap.add_argument("--progress", required=True)
    ap.add_argument("--out", default="out/train")
    ap.add_argument("--schema", default="out/blind-full/feature_schema.json")
    ap.add_argument("--seed", type=int, default=7)
    ap.add_argument("--dry-run", action="store_true")
    args = ap.parse_args()

    global FEATURE_VERSION, FEATURE_COUNT
    schema = load_schema(args.schema)
    FEATURE_VERSION = int(schema["feature_version"])
    FEATURE_COUNT = int(schema["feature_count"])
    pairs = load_pairs(args.pairs, FEATURE_VERSION, FEATURE_COUNT)
    votes = load_votes(args.progress)
    groups, review, missing = build_groups(pairs, votes)
    if missing:
        print(f"警告：{len(missing)} 条标注找不到 pair_id，已跳过：{missing[:3]}")
    if not groups:
        fail("没有可训练的标注")

    os.makedirs(args.out, exist_ok=True)
    with open(os.path.join(args.out, "labels.jsonl"), "w", encoding="utf-8") as f:
        for pair_id, vote in votes.items():
            rec = pairs.get(pair_id)
            if rec is None:
                continue
            f.write(json.dumps({
                "pair_id": pair_id,
                "label": vote["label"],
                "verdict": verdict_of(vote),
                "left_cand_id": rec["left"]["cand_id"],
                "right_cand_id": rec["right"]["cand_id"],
                "track_a_id": rec["track_a_id"],
                "track_b_id": rec["track_b_id"],
            }, ensure_ascii=False) + "\n")
    with open(os.path.join(args.out, "both_bad_review.jsonl"), "w", encoding="utf-8") as f:
        for item in review:
            rec = item["pair"]
            f.write(json.dumps({
                "pair_id": rec["pair_id"],
                "label": item["vote"]["label"],
                "verdict": "both_bad",
                "track_a_id": rec["track_a_id"],
                "track_b_id": rec["track_b_id"],
                "left": {"cand_id": rec["left"]["cand_id"], "plan": rec["left"].get("plan"), "features": rec["left"]["features"]},
                "right": {"cand_id": rec["right"]["cand_id"], "plan": rec["right"].get("plan"), "features": rec["right"]["features"]},
            }, ensure_ascii=False) + "\n")

    counts = Counter(verdict_of(v) for v in votes.values())
    clear_groups = sum(1 for g in groups if g.kind == "clear")
    tie_groups = sum(1 for g in groups if g.kind == "tie")
    effective = clear_groups + tie_groups * TIE_WEIGHT
    print(f"标注 {len(votes)}：明确 {counts['left'] + counts['right']}，tie {counts['tie']}，both_bad {counts['both_bad']}")
    print(f"query groups {len(groups)}（clear {clear_groups} / tie {tie_groups}），有效权重 {effective:.1f}")
    tracks = sorted({g.track_a for g in groups} | {g.track_b for g in groups})
    song_pairs = {(g.track_a, g.track_b) for g in groups}
    print(f"歌对 {len(song_pairs)}，曲目 {len(tracks)}；LOLO 折数 {sum(1 for _ in lolo_tracks(groups))}")

    x_all, _, _, _ = stack(groups)
    names = schema.get("names") or [f"f{i}" for i in range(FEATURE_COUNT)]
    all_nan = [names[i] for i in range(FEATURE_COUNT) if np.isnan(x_all[:, i]).all()]
    partial_nan = [
        (names[i], float(np.isnan(x_all[:, i]).mean()))
        for i in range(FEATURE_COUNT)
        if 0 < np.isnan(x_all[:, i]).mean() < 1
    ]
    print(f"全 NaN 特征 {len(all_nan)}：{', '.join(all_nan) if all_nan else '-'}")
    if partial_nan:
        print("部分缺失：" + ", ".join(f"{n} {r * 100:.0f}%" for n, r in partial_nan[:12]))

    mode_pairs = Counter()
    for pair_id in votes:
        rec = pairs.get(pair_id)
        if rec:
            mode_pairs[tuple(sorted((rec["left"]["plan"]["mode"], rec["right"]["plan"]["mode"])))] += 1
    print("模式组合：" + "，".join(f"{a}/{b} {n}" for (a, b), n in mode_pairs.most_common(8)))
    if review:
        print("都烂用例：" + "，".join(item["pair"]["pair_id"] for item in review))

    if args.dry_run:
        return

    print("跑 LR baseline ...")
    lr_acc, lr_n, coef = cv_logistic(groups)
    print(f"  LR LOLO pairwise accuracy {lr_acc * 100:.1f}%（n={lr_n}）")

    print("跑 LightGBM LOLO ...")
    gbm_acc, gbm_n, per_fold = cv_lightgbm(groups, args.seed)
    print(f"  LightGBM LOLO pairwise accuracy {gbm_acc * 100:.1f}%（n={gbm_n}）")

    print("训练全量模型 ...")
    x, y, size, w = stack(groups)
    final = ranker(args.seed)
    final.fit(x, y, group=size, sample_weight=w)
    payload = export_model(final, os.path.join(args.out, "model.json"), schema)

    # 50 条 golden cases：优先挑含 NaN 的、覆盖不同 verdict
    order = sorted(
        range(len(groups)),
        key=lambda i: (-int(np.isnan(groups[i].rows).any()), groups[i].kind, groups[i].pair_id),
    )
    picked = order[:25] if len(order) >= 25 else order
    golden = []
    for gi in picked:
        g = groups[gi]
        for row in g.rows:
            golden.append({
                "pair_id": g.pair_id,
                "kind": g.kind,
                "features": [None if math.isnan(v) else float(v) for v in row],
                "expected_score": float(final.predict(row.reshape(1, -1))[0]),
            })
    with open(os.path.join(args.out, "golden_cases.json"), "w", encoding="utf-8") as f:
        json.dump(golden, f, ensure_ascii=False, indent=2)

    max_diff = 0.0
    for case in golden:
        xv = np.array([math.nan if v is None else v for v in case["features"]], dtype=np.float64)
        max_diff = max(max_diff, abs(predict_flat(payload, xv) - case["expected_score"]))
    print(f"  扁平树 scorer vs LightGBM 最大误差 {max_diff:.3e}")

    importances = final.booster_.feature_importance(importance_type="gain")
    names = schema.get("names") or [f"f{i}" for i in range(FEATURE_COUNT)]
    top = sorted(zip(names, importances), key=lambda x: -x[1])[:15]
    all_nan = [names[i] for i in range(FEATURE_COUNT) if np.isnan(x[:, i]).all()]
    metrics = {
        "votes": len(votes),
        "counts": dict(counts),
        "groups": len(groups),
        "clear_groups": clear_groups,
        "tie_groups": tie_groups,
        "effective_weight": effective,
        "lr_lolo_accuracy": lr_acc,
        "gbm_lolo_accuracy": gbm_acc,
        "gbm_lolo_n": gbm_n,
        "golden_max_abs_diff": max_diff,
        "feature_importance_gain": [{"name": n, "gain": float(g)} for n, g in top],
        "all_nan_features": all_nan,
        "lr_top_coef": [
            {"name": names[i], "coef": float(coef[i])}
            for i in np.argsort(-np.abs(coef))[:15]
        ],
        "model_bytes": os.path.getsize(os.path.join(args.out, "model.json")),
        "trees": len(payload["trees"]),
    }
    with open(os.path.join(args.out, "metrics.json"), "w", encoding="utf-8") as f:
        json.dump(metrics, f, ensure_ascii=False, indent=2)

    print("\nTop gain:")
    for name, gain in top[:10]:
        print(f"  {name:28s} {gain:.1f}")
    print("LR 方向（前 10）:")
    for i in np.argsort(-np.abs(coef))[:10]:
        print(f"  {names[i]:28s} {coef[i]:+.3f}")
    print(f"\n模型 {metrics['model_bytes'] / 1024:.1f} KB，{metrics['trees']} 棵树；结果在 {args.out}")


if __name__ == "__main__":
    main()
