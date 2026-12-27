import json
import os
from pathlib import Path
import sys

action, *args = sys.argv[1:]
draft = Path("transcript.json")
rows = json.loads(draft.read_text())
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
        identifiers = {
            c["id"] for row in rows if row["role"] == "assistant"
            for c in row["content"] if c["type"] == "toolCall"
            and c["arguments"].get("command") == "python3 -I fixture.py effect"
        }
        assert len(identifiers) == 1
        matches = [i for i, row in enumerate(rows) if row["role"] == "toolResult"
                   and row["toolCallId"] in identifiers]
        i, = matches
    else:
        i = int(args[0])
    row = rows[i]
    rows.pop(i)
    tmp = draft.with_suffix(".tmp")
    tmp.write_text(json.dumps(rows))
    os.replace(tmp, draft)
    with open("edits.jsonl", "a") as f:
        f.write(json.dumps({"action": action, "rowIndex": i, "role": row["role"], "toolCallId": row.get("toolCallId")}) + "\n")
    print("Edited the selected draft row.")
else:
    raise SystemExit("Unknown fixture action")
