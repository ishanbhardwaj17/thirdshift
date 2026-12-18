import { spawn, type ChildProcess } from "node:child_process";
import path from "node:path";

function resolveWindowsTaskkillPath(): string {
  const systemRoot = process.env.SystemRoot ?? "C:\\Windows";
  return path.join(systemRoot, "System32", "taskkill.exe");
}

export function terminateChildProcessTree(child: ChildProcess): void {
  if (child.exitCode !== null || child.killed) {
    return;
  }

  if (process.platform === "win32" && child.pid !== undefined) {
    try {
      const killer = spawn(resolveWindowsTaskkillPath(), ["/pid", String(child.pid), "/T", "/F"], {
        stdio: "ignore",
        shell: false,
        windowsHide: true,
      });
      killer.on("error", () => {
        child.kill();
      });
      return;
    } catch {
      child.kill();
      return;
    }
  }

  child.kill("SIGTERM");
}
