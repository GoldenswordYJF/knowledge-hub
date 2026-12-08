#!/usr/bin/env python3
"""解析 /ai/chat 的 SSE：压成一行可断言的指标。用法：curl -sN ... | probe-chat-parse.py"""
import json
import sys

ev = None
chars = 0
cards = 0
answer = []
first_card = ""
verified = ""
degraded = ""
no_answer = ""
model = ""
sid = ""
for line in sys.stdin:
    line = line.rstrip("\n")
    if line.startswith("event:"):
        ev = line[6:].strip()
        continue
    if not line.startswith("data:"):
        continue
    try:
        d = json.loads(line[5:].strip())
    except Exception:
        continue
    if ev == "meta":
        sid = str(d.get("sessionId") or "")[:8]
        model = str(d.get("model") or "")
        no_answer = "1" if d.get("noAnswer") else "0"
        deg = d.get("degraded")
        degraded = str(deg) if deg else ""
    elif ev == "delta":
        t = str(d.get("text") or "")
        chars += len(t)
        answer.append(t)
    elif ev == "citations":
        items = d.get("items") or []
        cards = len(items)
        first_card = str((items[0].get("title") if items else "") or "")[:24]
    elif ev == "done":
        verified = "1" if d.get("verified") else "0"
        deg = d.get("degraded")
        if deg:
            degraded = str(deg)
    elif ev == "error":
        degraded = "ERR:" + str(d.get("code") or d.get("message") or "")[:40]

print(
    "chars=%d cards=%d verified=%s noAnswer=%s degraded=%s model=%s sid=%s first=%s answer=%s"
    % (
        chars,
        cards,
        verified or "-",
        no_answer or "-",
        degraded or "-",
        model or "-",
        sid,
        first_card,
        "".join(answer).replace("\n", " ")[:300],
    )
)
