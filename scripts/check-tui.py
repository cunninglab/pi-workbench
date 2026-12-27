"""Exercise a real bundled Pi in a disposable PTY. Only synthetic loopback traffic."""
import fcntl
import http.server
import json
import os
from pathlib import Path
import pty
import select
import signal
import struct
import subprocess
import sys
import tempfile
import termios
import threading
import time

cli = Path(sys.argv[1]).resolve(strict=True)
release = json.loads(Path(sys.argv[2]).read_text()) if len(sys.argv) > 2 else None
extension = Path(release["packages"][0] if release else Path(__file__).resolve().parents[1]) / "extensions/freehand/src/index.ts"
requests = []


class Provider(http.server.BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        requests.append(body)
        print(json.dumps(body), flush=True)
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()
        event = {"id": "chatcmpl-probe", "object": "chat.completion.chunk", "model": "demo",
                 "created": 1, "choices": [{"index": 0, "delta": {
                     "role": "assistant", "content": "REPLY" + str(len(requests))}, "finish_reason": "stop"}]}
        if len(requests) == 3 and "Approved Bash command:" in str(body):
            command = body["messages"][-1]["content"].split("Approved Bash command:\n")[-1]
            event["choices"][0] = {"index": 0, "delta": {"role": "assistant", "tool_calls": [{
                "index": 0, "id": "approve", "type": "function",
                "function": {"name": "bash", "arguments": json.dumps({"command": command})},
            }]}, "finish_reason": "tool_calls"}
        self.wfile.write(f"data: {json.dumps(event)}\n\ndata: [DONE]\n\n".encode())


def exercise(root, server):
    agent = root / "agent"
    agent.mkdir()
    config = {"packages": release["packages"][:1]} if release else {"extensions": [str(extension)]}
    (agent / "settings.json").write_text(json.dumps(config))
    (agent / "models.json").write_text(json.dumps({"providers": {"loopback": {
        "baseUrl": f"http://127.0.0.1:{server.server_port}/v1", "api": "openai-completions",
        "apiKey": "offline-test", "models": [{"id": "demo"}]}}}))
    env = dict(PATH=os.environ["PATH"], HOME=str(root), TERM="xterm-256color", PI_OFFLINE="1",
               PI_CODING_AGENT_DIR=str(agent), SHE_PI_RUNTIME_DIR=str(root), SHE_PI_TRACE="0")
    args = ["node", str(cli), "--model", "loopback/demo", "--no-approve", "--no-mcp"]
    master, slave = pty.openpty()
    fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", 40, 120, 0, 0))
    child = subprocess.Popen(args, cwd=root, env=env, stdin=slave, stdout=slave, stderr=slave, start_new_session=True)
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

    def send(text):
        screen.clear()
        os.write(master, text.encode() + b"\r")

    def sockets():
        return list((root / "live").glob("*.sock"))

    try:
        wait(lambda: sockets() and b"demo" in screen)
        old = sockets()[0]
        send("DISCARD")
        wait(lambda: b"REPLY1" in screen)
        draft = root / "sessions" / old.stem / "transcript.json"
        draft.write_text('[{"role":"user","content":"EDITED","timestamp":1}]')
        inode = old.stat().st_ino
        send("/reload")
        wait(lambda: old.exists() and old.stat().st_ino != inode)
        send("RESUMED")
        wait(lambda: b"REPLY2" in screen)
        assert "DISCARD" not in str(requests[1]) and "EDITED" in str(requests[1])
        assert "REPLY1" in str(requests[1])
        draft.write_text(json.dumps([
            {"role": "user", "content": "KEPT"},
            {"role": "assistant", "content": [{"type": "toolCall", "name": "bash",
              "id": "WITHHELD", "arguments": {"command": "false"}}]},
        ]))
        send("QUEUED")
        wait(lambda: b"REPLY4" in screen)
        assert "Freehand repair" in str(requests[2])
        assert all(token not in str(requests[2]) for token in ("WITHHELD", "EDITED", "KEPT", "QUEUED"))
        assert all(token in str(requests[3]) for token in ("KEPT", "QUEUED", "REPLY2"))
        assert all(token not in str(requests[3]) for token in ("WITHHELD", "EDITED", ".repair-"))
        send("/new")
        if os.getenv("SHE_PI_TEST_SWITCH_RACE") == "1":
            wait(lambda: not old.exists())
        else:
            wait(lambda: sockets() and old not in sockets() and b"New session started" in screen)
        send("FRESH")
        wait(lambda: b"REPLY5" in screen or b"Freehand rejected input" in screen or len(requests) >= 5)
        if b"Freehand rejected input" in screen:
            assert len(requests) == 4
            wait(lambda: b"New session started" in screen)
            send("FRESH")
        wait(lambda: b"REPLY5" in screen)
        assert "FRESH" in str(requests[4])
        assert all(token not in str(requests[4]) for token in ("KEPT", "EDITED", "DISCARD", "QUEUED", "REPLY2"))
        os.write(master, b"\x04")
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
    # Force explicit loading with discovery disabled.
    subprocess.run([*args, "--no-extensions", "-e", str(extension), "-p", "PRINT"],
                   cwd=root, env=env, capture_output=True, timeout=20, check=True)
    assert len(requests) == 6
    for body in requests:
        assert [tool["function"]["name"] for tool in body["tools"]] == ["bash"]
        assert "transcript.json" in body["messages"][0]["content"]


with tempfile.TemporaryDirectory(prefix="tui-", dir="/tmp") as tmp:
    with http.server.ThreadingHTTPServer(("127.0.0.1", 0), Provider) as loopback:
        threading.Thread(target=loopback.serve_forever, daemon=True).start()
        try:
            exercise(Path(tmp), loopback)
        finally:
            loopback.shutdown()
