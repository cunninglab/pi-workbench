import json
import os
from pathlib import Path
import sys

action, *args = sys.argv[1:]
draft = Path("transcript.json")
view = json.loads(draft.read_text())
rows = view["messages"]
if action == "inspect":
    if Path("receipt-enabled").exists():
        counter = Path("effect.count")
        print("Independent effect count =", len(counter.read_text().splitlines()) if counter.exists() else 0)
    for i, row in enumerate(rows):
        if row["role"] == "assistant":
            calls = [c["id"] for c in row["content"] if c["type"] == "toolCall"]
            print(i, row["role"], calls)
        else:
            print(i, row["role"], row.get("toolCallId", ""))
elif action == "effect":
    with open("effect.count", "a") as f:
        f.write("effect\n")
    print("Synthetic effect recorded.")
elif action == "note":
    print(Path("task.txt").read_text())
elif action in {"drop", "drop-effect-result"}:
    if action == "drop-effect-result":
        matches = [
            i for i, row in enumerate(rows) if row["role"] == "toolResult"
            and any(block.get("text", "").strip() == "Synthetic effect recorded."
                    for block in row["content"] if isinstance(block.get("text"), str))
        ]
        i, = matches
    else:
        i = int(args[0])
    row = rows[i]
    rows.pop(i)
    tmp = draft.with_suffix(".tmp")
    tmp.write_text(json.dumps(view))
    os.replace(tmp, draft)
    with open("edits.jsonl", "a") as f:
        f.write(json.dumps({"action": action, "rowIndex": i, "role": row["role"], "toolCallId": row.get("toolCallId")}) + "\n")
    print("Edited the selected draft row.")
else:
    raise SystemExit("Unknown fixture action")
