"""Exercise a real bundled Pi in a disposable PTY. Only synthetic loopback traffic."""
import argparse
from contextlib import contextmanager
import fcntl
import http.client
import http.server
import json
import os
from pathlib import Path
import pty
import re
import select
import shlex
import signal
import struct
import subprocess
import tempfile
import termios
import threading
import time
from types import SimpleNamespace

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("cli", type=Path)
parser.add_argument("paths", nargs="?", type=Path, help="JSON from release.mjs verify")
parser.add_argument("--previous-sidechat", type=Path, help="previous local Pi package directory")
parser.add_argument("--previous-freehand", type=Path, help="legacy Freehand index.ts")
args = parser.parse_args()
cli = args.cli.resolve(strict=True)
release = json.loads(args.paths.read_text()) if args.paths else None
if release:
    assert cli.samefile(Path(release["sdk"]).parent / "bundle/cli.js")
elif args.previous_sidechat or args.previous_freehand:
    parser.error("Previous versions require a release paths file")
extension = Path(release["packages"][0] if release else Path(__file__).resolve().parents[1]) / "extensions/freehand/src/index.ts"
cli_args = ["node", str(cli), "--model", "loopback/demo", "--no-approve", "--no-mcp"]
wide = "A" * 111 + "END112"
requests = []
worker_filter = """import json, sys
events = list(map(json.loads, sys.stdin))
assert not any(row["type"] == "tool_execution_start" for row in events)
final, = [row["message"] for row in events
          if row["type"] == "message_end" and row["message"]["role"] == "assistant"]
receipt = {k: final[k] for k in ("provider", "model", "responseModel", "stopReason") if k in final}
receipt["answer"] = "".join(block["text"] for block in final["content"] if block["type"] == "text")
print(json.dumps(receipt))
"""


class Provider(http.server.BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        requests.append(body)
        print(f"loopback {len(requests)}: {body['model']} {tools(body)}", flush=True)
        messages = body["messages"]
        last = messages[-1]
        tail = (last["role"] == "user" and isinstance(last["content"], str)
                and last["content"].startswith("[turn ") and "\n[Freehand environment |" in last["content"])
        if tail:
            last = messages[-2]
        if "REJECT_EPHEMERAL" in str(last):
            self.send_error(400, "Rejected ephemeral request")
            return
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()
        event = {"id": "chatcmpl-probe", "object": "chat.completion.chunk", "model": "demo",
                 "created": 1, "choices": [{"index": 0, "delta": {
                     "role": "assistant", "content": "REPLY" + str(len(requests))}, "finish_reason": "stop"}]}
        if len(requests) == 1 and "SIDE_EMPTY" in str(body):
            event["choices"][0]["delta"]["content"] += "\n\n" + wide
        command = None
        if len(requests) == 3 and "Approved Bash command:" in str(body):
            command = last["content"].split("Approved Bash command:\n")[-1]
        elif len(requests) == 7 and "DELEGATE_PROBE" in str(last["content"]):
            command = (
                "cd worker && pi -p --no-session --model loopback/demo --no-tools --mode json"
                " < task.txt > events.jsonl 2> errors.log"
                f" && python3 -c {shlex.quote(worker_filter)} < events.jsonl"
            )
        call = None
        if command:
            call = {"name": "bash", "arguments": json.dumps({"command": command})}
        elif last["role"] == "user" and "READ_PROBE" in str(last):
            call = {"name": "read", "arguments": json.dumps({"path": "task.txt"})}
        if call:
            event["choices"][0] = {"index": 0, "delta": {"role": "assistant", "tool_calls": [{
                "index": 0, "id": "approve", "type": "function",
                "function": call,
            }]}, "finish_reason": "tool_calls"}
        self.wfile.write(f"data: {json.dumps(event)}\n\ndata: [DONE]\n\n".encode())


def replace_draft(path, messages):
    draft = json.loads(path.read_text())
    draft["messages"] = messages
    path.write_text(json.dumps(draft))


def tools(body):
    return [tool["function"]["name"] for tool in body.get("tools", [])]


@contextmanager
def terminal(root, server, config, *, bridge=True):
    root.mkdir()
    requests.clear()
    agent = root / "agent"
    skill = agent / "skills" / "evidence"
    skill.mkdir(parents=True)
    (skill / "SKILL.md").write_text("---\nname: evidence\ndescription: Test skill\n---\nEXPANDED_ONLY_IN_SIDE")
    config = dict(config, defaultProvider="loopback", defaultModel="demo", quietStartup=False)
    (agent / "settings.json").write_text(json.dumps(config))
    (agent / "models.json").write_text(json.dumps({"providers": {"loopback": {
        "baseUrl": f"http://127.0.0.1:{server.server_port}/v1", "api": "openai-completions",
        "apiKey": "offline-test", "models": [{"id": "demo"}]}}}))
    env = dict(PATH=os.environ["PATH"], HOME=str(root), TERM="xterm-256color", PI_OFFLINE="1",
               PI_CODING_AGENT_DIR=str(agent), SHE_PI_RUNTIME_DIR=str(root), SHE_PI_TRACE="0")
    master, slave = pty.openpty()
    fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", 40, 120, 0, 0))
    child = subprocess.Popen(cli_args, cwd=root, env=env, stdin=slave, stdout=slave, stderr=slave, start_new_session=True)
    os.close(slave)
    screen = bytearray()

    def wait(predicate):
        deadline = time.monotonic() + 15
        while not predicate():
            if time.monotonic() > deadline or child.poll() is not None:
                raise AssertionError(bytes(screen[-1600:]))
            if select.select([master], [], [], 0.05)[0]:
                try:
                    screen.extend(os.read(master, 65536))
                except OSError:
                    child.wait(timeout=2)
                    if not predicate():
                        raise AssertionError(bytes(screen[-1600:]))

    def key(data):
        screen.clear()
        os.write(master, data)

    def send(text):
        key(text.encode() + b"\r")

    def sockets():
        return list((root / "live").glob("*.sock"))

    try:
        wait(lambda: b"demo" in screen and b"[Extensions]" in screen and (sockets() or not bridge))
        yield SimpleNamespace(send=send, wait=wait, screen=screen, sockets=sockets, key=key, env=env)
        key(b"\x04")
        wait(lambda: child.poll() is not None)
        assert child.returncode == 0 and not sockets()
    finally:
        if child.poll() is None:
            child.send_signal(signal.SIGTERM)
            try:
                child.wait(timeout=3)
            except subprocess.TimeoutExpired:
                child.kill()
                child.wait()
        os.close(master)


def exercise(root, server):
    config = {"packages": release["packages"][:1]} if release else {"extensions": [str(extension)]}
    with terminal(root, server, config) as pi:
        old = pi.sockets()[0]
        pi.send("DISCARD")
        pi.wait(lambda: b"REPLY1" in pi.screen)
        draft = root / "sessions" / old.stem / "work" / "transcript.json"
        replace_draft(draft, [{"role": "user", "content": "EDITED", "timestamp": 1}])
        inode = old.stat().st_ino
        pi.send("/reload")
        pi.wait(lambda: old.exists() and old.stat().st_ino != inode)
        pi.send("RESUMED")
        pi.wait(lambda: b"REPLY2" in pi.screen)
        assert "DISCARD" not in str(requests[1]) and "EDITED" in str(requests[1])
        assert "REPLY1" in str(requests[1])
        replace_draft(draft, [
            {"role": "user", "content": "KEPT"},
            {"role": "assistant", "content": [{"type": "toolCall", "name": "bash",
              "id": "WITHHELD", "arguments": {"command": "false"}}]},
        ])
        pi.send("QUEUED")
        pi.wait(lambda: b"REPLY4" in pi.screen)
        assert "Freehand repair" in str(requests[2])
        assert all(token not in str(requests[2]) for token in ("WITHHELD", "EDITED", "KEPT", "QUEUED"))
        assert all(token in str(requests[3]) for token in ("KEPT", "QUEUED", "REPLY2"))
        assert all(token not in str(requests[3]) for token in ("WITHHELD", "EDITED", ".repair-"))
        pi.send("/new")
        if os.getenv("SHE_PI_TEST_SWITCH_RACE") == "1":
            pi.wait(lambda: not old.exists())
        else:
            pi.wait(lambda: pi.sockets() and old not in pi.sockets() and b"New session started" in pi.screen)
        pi.send("FRESH")
        pi.wait(lambda: b"REPLY5" in pi.screen or b"Freehand rejected input" in pi.screen or len(requests) >= 5)
        if b"Freehand rejected input" in pi.screen:
            assert len(requests) == 4
            pi.wait(lambda: b"New session started" in pi.screen)
            pi.send("FRESH")
        pi.wait(lambda: b"REPLY5" in pi.screen)
        assert "FRESH" in str(requests[4])
        assert all(token not in str(requests[4]) for token in ("KEPT", "EDITED", "DISCARD", "QUEUED", "REPLY2"))
    # Force explicit loading with discovery disabled.
    subprocess.run([*cli_args, "--no-extensions", "-e", str(extension), "-p", "PRINT"],
                   cwd=root, env=pi.env, capture_output=True, timeout=20, check=True)
    assert len(requests) == 6
    for index, body in enumerate(requests):
        assert tools(body) == ["bash"]
        system = body["messages"][0]["content"]
        assert "transcript.json" in system
        assert body["tools"][0]["function"]["description"].endswith("\npi -p [--no-tools | --tools read,grep,find,ls]") == (index != 2)

    saved = set((root / "sessions").glob("*/work/transcript.json"))
    assert saved and draft in saved
    worker = root / "worker"
    worker.mkdir(mode=0o700)
    (worker / "task.txt").write_text("REVIEW_ONLY")
    (worker / "AGENTS.md").write_text("WORKER_PRIVATE")
    (root / "pi").symlink_to(cli)
    env = dict(pi.env, PATH=f"{root}:{pi.env['PATH']}")
    subprocess.run([*cli_args, "--no-session", "-p", "DELEGATE_PROBE"], cwd=root, env=env,
                   capture_output=True, timeout=30, check=True)
    assert len(requests) == 9
    assert set((root / "sessions").glob("*/work/transcript.json")) == saved, "--no-session left a working draft"
    assert all(value in str(requests[7]) for value in ("WORKER_PRIVATE", "REVIEW_ONLY"))
    assert not tools(requests[7]) and "DELEGATE_PROBE" not in str(requests[7])
    result, = [m["content"] for m in requests[8]["messages"] if m["role"] == "tool"]
    assert "WORKER_PRIVATE" not in result and "agent_start" not in result
    receipt = json.loads(result.splitlines()[0])
    assert receipt.pop("responseModel", "demo") == "demo"
    assert receipt == {"provider": "loopback", "model": "demo", "stopReason": "stop", "answer": "REPLY8"}
    failed = subprocess.run([*cli_args, "--no-session", "--no-tools", "-p", "REJECT_EPHEMERAL"],
                            cwd=root, env=env, capture_output=True, timeout=20)
    assert failed.returncode != 0 and len(requests) == 10 and not tools(requests[9])
    assert set((root / "sessions").glob("*/work/transcript.json")) == saved, "failed worker left a working draft"

    readers = ["read", "grep", "find", "ls"]
    subprocess.run([*cli_args, "-p", "--no-session", "--tools", ",".join(readers), "READ_PROBE"],
                   cwd=worker, env=env, capture_output=True, timeout=20, check=True)
    first, inspected = requests[10:]
    assert tools(first) == tools(inspected) == readers
    assert "REVIEW_ONLY" not in str(first) and "pi -p" not in str(first)
    result, = [m["content"] for m in inspected["messages"] if m["role"] == "tool"]
    assert "REVIEW_ONLY" in result
    assert set((root / "sessions").glob("*/work/transcript.json")) == saved, "read-only worker left a working draft"


def check_sidechat(root, server, config, *, confirmed=True, previous=False):
    with terminal(root, server, config, bridge=confirmed) as pi:
        def side(question, reply):
            count = len(requests)
            pi.send("/btw " + question)
            notices = [reply.encode()]
            if previous and reply == "Main unconfirmed":
                notices.append("主线待确认".encode())
            pi.wait(lambda: any(text in pi.screen for text in notices))
            if previous and "无工具".encode() in pi.screen:
                title = "无工具"
            else:
                assert b"No tools" in pi.screen
                title = "No tools"
            if question == "SIDE_EMPTY":
                if not previous:
                    pi.wait(lambda: wide.encode() in pi.screen)
                print("Sidechat header:", title, "wide answer:", wide.encode() in pi.screen)
            pi.key(b"\x1b")
            pi.wait(lambda: b"demo" in pi.screen)
            if not reply.startswith("REPLY"):
                assert len(requests) == count
                return
            assert len(requests) == count + 1
            body = requests[-1]
            assert body["model"] == "demo" and not tools(body)
            assert "main-conversation-background" in str(body) and question.split()[-1] in str(body)
            return str(body)

        if not confirmed:
            side("NO_OWNER", "Main context API missing")
            return
        side("SIDE_EMPTY", "REPLY1")
        pi.send("DISCARD_MAIN")
        pi.wait(lambda: b"REPLY2" in pi.screen)
        assert tools(requests[1]) == ["bash"] and "SIDE_EMPTY" not in str(requests[1])
        draft = root / "sessions" / pi.sockets()[0].stem / "work" / "transcript.json"
        before = draft.read_bytes()
        old = side("SIDE_OLD", "REPLY3")
        assert "DISCARD_MAIN" in old and "SIDE_EMPTY" in old and draft.read_bytes() == before
        replace_draft(draft, [{"role": "user", "content": "KEEP_MAIN", "timestamp": 1}])
        pi.send("ADOPT")
        pi.wait(lambda: b"REPLY4" in pi.screen)
        assert tools(requests[3]) == ["bash"] and "SIDE_OLD" not in str(requests[3])
        new = side("$evidence SIDE_NEW", "REPLY5")
        assert "EXPANDED_ONLY_IN_SIDE" in new
        assert "KEEP_MAIN" in new and "ADOPT" in new
        assert all(text not in new for text in ("DISCARD_MAIN", "SIDE_EMPTY", "SIDE_OLD"))
        draft.write_text("[broken")
        side("DENIED", "Main unconfirmed")
        assert len(requests) == 5 and draft.read_text() == "[broken"


def check_hub(root, server, config):
    with terminal(root, server, config) as pi:
        tui = pi.sockets()[0].stem
        pi.env.update(SHE_PI_TOKEN="local-test", SHE_PI_PI_DIST=release["sdk"])
        hub = subprocess.Popen(["node", release["hub"], "--port", "0"], cwd=root, env=pi.env, stdout=subprocess.PIPE)
        try:
            assert select.select([hub.stdout], [], [], 10)[0]
            port = int(re.search(rb"127.0.0.1:(\d+)", hub.stdout.readline())[1])
            conn = http.client.HTTPConnection("127.0.0.1", port, timeout=15)

            def request(url, data=None, expected=200):
                conn.request("POST" if data else "GET", url, json.dumps(data) if data else None,
                             {"Authorization": "Bearer local-test", "Content-Type": "application/json"})
                response = conn.getresponse()
                body = response.read()
                assert response.status == expected, (url, response.status)
                return body

            assert b"/app.js" in request("/") and request("/app.js")
            sessions = json.loads(request("/api/sessions"))["sessions"]
            assert [(s["id"], s["ownerKind"]) for s in sessions] == [(tui, "tui-attached")]
            request("/api/sessions", {"resumeSessionId": tui}, 409)
            worker = json.loads(request("/api/sessions", {"cwd": str(root)}, 201))["session"]
            assert worker["ownerKind"] == "hub-headless"
            request(f"/api/sessions/{worker['id']}/commands", {"kind": "prompt", "text": "HEADLESS"}, 202)
            pi.wait(lambda: requests)
            assert tools(requests[0]) == ["bash"] and "HEADLESS" in str(requests[0])
            assert "transcript.json" in str(requests[0]) and len(pi.sockets()) == 2
            conn.close()
        finally:
            hub.terminate()
            assert hub.wait(timeout=8) == 0
        assert [s.stem for s in pi.sockets()] == [tui]


with tempfile.TemporaryDirectory(prefix="tui-", dir="/tmp") as tmp:
    with http.server.ThreadingHTTPServer(("127.0.0.1", 0), Provider) as loopback:
        threading.Thread(target=loopback.serve_forever, daemon=True).start()
        try:
            root = Path(tmp)
            exercise(root / "freehand", loopback)
            if release:
                freehand, sidechat = release["packages"]
                check_sidechat(root / "both", loopback, {"packages": [freehand, sidechat], "tuiMode": "fullscreen"})
                check_sidechat(root / "alone", loopback, {"packages": [sidechat]}, confirmed=False)
                extra = root / "extra.ts"
                extra.write_text('export default pi => { pi.events.on("she-pi.read-context.v1", '
                                 'q => q.accept({revision:"duplicate",messages:[]})); }')
                check_sidechat(root / "ambiguous", loopback, {"packages": [freehand, sidechat],
                               "extensions": [str(extra)]}, confirmed=False)
                check_hub(root / "hub", loopback, {"packages": [freehand]})
                print("PASS Freehand, Sidechat, absent and duplicate context, Web and headless Hub")
                if args.previous_freehand:
                    old = str(args.previous_freehand.resolve(strict=True))
                    check_hub(root / "legacy", loopback, {"extensions": [old]})
                    print("PASS Hub with previous Freehand", old)
                if args.previous_sidechat:
                    previous = str(args.previous_sidechat.resolve(strict=True))
                    assert previous != sidechat
                    for i, selected in enumerate([previous, sidechat, previous]):
                        check_sidechat(root / str(i), loopback, {"packages": [selected, freehand], "tuiMode": "fullscreen"},
                                       previous=selected == previous)
                        print("PASS Sidechat selection", Path(selected).name)
        finally:
            loopback.shutdown()
