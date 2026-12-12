"""评测台的节拍模型：和手机同一个 beat_this tflite 文件，从标准输入读梅尔谱、往标准输出写概率。

协议（小端）：int32 有效帧数 + N×128 float32；回 N float32 拍点概率 + N float32 小节第一拍概率。
"""
import sys

import numpy as np
from ai_edge_litert.interpreter import Interpreter

import os
FRAMES, MEL = int(os.environ.get("BEAT_FRAMES", "750")), 128

it = Interpreter(model_path=sys.argv[1], num_threads=4)
it.allocate_tensors()
inp = it.get_input_details()[0]
outs = it.get_output_details()
beat_out = next(d for d in outs if "output_0" in d["name"])
down_out = next(d for d in outs if "output_1" in d["name"])
rd, wr = sys.stdin.buffer, sys.stdout.buffer


def read_exact(n):
    buf = bytearray()
    while len(buf) < n:
        chunk = rd.read(n - len(buf))
        if not chunk:
            return None
        buf += chunk
    return bytes(buf)


while True:
    head = read_exact(4)
    if head is None:
        break
    body = read_exact(FRAMES * MEL * 4)
    if body is None:
        break
    x = np.frombuffer(body, "<f4").reshape(1, FRAMES, MEL)
    it.set_tensor(inp["index"], x)
    it.invoke()
    sig = lambda d: (1 / (1 + np.exp(-it.get_tensor(d["index"]).reshape(-1)[:FRAMES]))).astype("<f4")
    wr.write(sig(beat_out).tobytes() + sig(down_out).tobytes())
    wr.flush()
