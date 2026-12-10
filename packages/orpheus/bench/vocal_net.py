"""评测台的人声模型：和手机同一个 vocal_effnet tflite 文件，从标准输入读梅尔谱、往标准输出写概率。

协议（小端）：128×96 float32；回 1 个 float32 人声概率。
"""
import sys

import numpy as np
from ai_edge_litert.interpreter import Interpreter

FRAMES, MEL = 128, 96

it = Interpreter(model_path=sys.argv[1], num_threads=4)
it.allocate_tensors()
inp = it.get_input_details()[0]
out = it.get_output_details()[0]
rd, wr = sys.stdin.buffer, sys.stdout.buffer
n = FRAMES * MEL * 4

while True:
    body = rd.read(n)
    while body and len(body) < n:
        more = rd.read(n - len(body))
        if not more:
            break
        body += more
    if not body or len(body) < n:
        break
    x = np.frombuffer(body, "<f4").reshape(inp["shape"])
    it.set_tensor(inp["index"], x.astype(inp["dtype"]))
    it.invoke()
    p = it.get_tensor(out["index"]).reshape(-1)
    wr.write(np.array([p[-1]], "<f4").tobytes())
    wr.flush()
