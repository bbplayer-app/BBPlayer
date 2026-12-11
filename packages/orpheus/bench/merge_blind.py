#!/usr/bin/env python3
"""合并 blind_run.sh 各分片输出：audio、pairs.jsonl、pairs.js、页面和 schema。"""

import json
import os
import shutil
import sys
from glob import glob


def main(out: str) -> None:
    slices = sorted(glob(os.path.join(out, "slice*")))
    rows = {}
    for d in slices:
        path = os.path.join(d, "pairs.jsonl")
        if not os.path.exists(path):
            continue
        with open(path, encoding="utf-8") as f:
            for line in f:
                line = line.strip()
                if line:
                    record = json.loads(line)
                    rows[record["pair_id"]] = record
    if not rows:
        sys.exit("没有可合并的记录")

    audio = os.path.join(out, "audio")
    os.makedirs(audio, exist_ok=True)
    moved = 0
    for d in slices:
        src_dir = os.path.join(d, "audio")
        if not os.path.isdir(src_dir):
            continue
        for name in os.listdir(src_dir):
            src = os.path.join(src_dir, name)
            dst = os.path.join(audio, name)
            if os.path.exists(dst):
                os.remove(src)
            else:
                shutil.move(src, dst)
                moved += 1

    ordered = [rows[k] for k in sorted(rows)]
    with open(os.path.join(out, "pairs.jsonl"), "w", encoding="utf-8") as f:
        for record in ordered:
            f.write(json.dumps(record, ensure_ascii=False, separators=(",", ":")) + "\n")
    with open(os.path.join(out, "pairs.js"), "w", encoding="utf-8") as f:
        f.write("window.PAIRS = " + json.dumps(ordered, ensure_ascii=False, indent=2) + ";\n")

    schema = os.path.join(slices[0], "feature_schema.json") if slices else ""
    if schema and os.path.exists(schema):
        shutil.copyfile(schema, os.path.join(out, "feature_schema.json"))
    here = os.path.dirname(os.path.abspath(__file__))
    page = os.path.join(here, "blind", "index.html")
    if os.path.exists(page):
        shutil.copyfile(page, os.path.join(out, "index.html"))

    pairs = {(r["track_a_id"], r["track_b_id"]) for r in ordered}
    size = sum(os.path.getsize(os.path.join(audio, n)) for n in os.listdir(audio))
    print(f"合并完成：{len(ordered)} 组对比，{len(pairs)} 对歌，{moved} 个新音频，{size / 1e6:.0f} MB")
    print(f"页面：{os.path.abspath(os.path.join(out, 'index.html'))}")


if __name__ == "__main__":
    main(sys.argv[1] if len(sys.argv) > 1 else "out/blind-full")
