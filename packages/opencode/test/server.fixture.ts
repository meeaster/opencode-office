import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { LifecycleProject } from "../../../test/e2e/lifecycle-project.fixture.ts";
import { launchUnit } from "../../../test/e2e/lifecycle-project.fixture.ts";

export const unit = "office-studio-pkg-opencode.server.service";
export async function serverOrigin() {
  const socket = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const origin = socket.url.origin;
  await socket.stop(true);
  return origin;
}

export function installServer(f: LifecycleProject, origin: string, upgrade = false) {
  const program = join(f.home, ".opencode/bin/opencode");
  writeServer(program, origin, upgrade);
  return { program, ...launchUnit(f, unit) };
}

export function writeServer(program: string, origin: string, upgrade: boolean) {
  writeFileSync(program, `#!/usr/bin/python3
import json, os, sys, time
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
version = "2.3.1"
home = Path.home()
if sys.argv[1:] == ["--version"]:
    print(version)
    sys.exit()
if sys.argv[1:] == ["upgrade"]:
    assert not os.getenv("NO_PROXY") and not os.getenv("PROVIDER_FIXTURE")
    assert os.getenv("OPENCODE_DISABLE_AUTOUPDATE") == "1"
    with (home / "updates").open("a") as log: print("opencode upgrade", file=log)
    (home / "entered").touch()
    while (home / "hold").exists(): time.sleep(.05)
    if (home / "fail").exists(): sys.exit(5)
    if (home / "next").exists():
        binary = Path(__file__)
        tmp = binary.with_suffix(".new")
        tmp.write_text(binary.read_text().replace('version = "' + version + '"', 'version = "' + (home / "next").read_text() + '"'))
        tmp.chmod(0o755)
        st = binary.stat()
        os.utime(tmp, ns=(st.st_atime_ns, st.st_mtime_ns))
        tmp.replace(binary)
    sys.exit()
state = Path(os.environ["XDG_STATE_HOME"]) / "opencode/service.json"
if sys.argv[1:] == ["service", "stop"]:
    pid = json.loads(state.read_text())["pid"]
    assert pid == int(os.environ["FIXTURE_INCUMBENT"])
    assert state != home / "opencode/service.json"
    os.kill(pid, 15)
    sys.exit()
assert sys.argv[1:4] == ["serve", "--service", "--hostname"]
${upgrade ? "" : 'assert os.environ["CHECK_TOKEN"] == "verified"\nassert os.environ["CHECK_SECRET"] == "fixture-value"'}
state.parent.mkdir(exist_ok=True, parents=True)
class Handler(BaseHTTPRequestHandler):
    def do_GET(self):
        if self.headers.get("Authorization") != "Basic b3BlbmNvZGU6Zml4dHVyZQ==":
            self.send_error(403)
            return
        self.send_response(200)
        self.end_headers()
        if self.path == "/api/info": data = {"pid": os.getpid(), "version": version}
        elif self.path == "/api/agent": data = {"data": [{"id": "build"}]}
        elif self.path == "/api/plugin":
            data = {"data": [{"id": name, "source": {"type": "local", "path": str(Path.cwd() / ".opencode/plugins" / name)}, "state": {"status": "active"}} for name in ["office", "references", "opencode"]]}
        else: data = {"data": []}
        self.wfile.write(json.dumps(data).encode())
server = HTTPServer((sys.argv[4], int(sys.argv[6])), Handler)
state.write_text(json.dumps({"url": "${origin}", "password": "fixture", "pid": os.getpid()}))
print("ready", flush=True)
server.serve_forever()
`, { mode: 0o755 });
}
