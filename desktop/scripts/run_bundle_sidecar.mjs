import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

const windows = process.platform === "win32";
const venv = fileURLToPath(new URL(windows ? "../../.venv/Scripts/python.exe" : "../../.venv/bin/python", import.meta.url));
const override = process.env.LINKREAD_PYTHON;
const candidates = override ? [[override]] : [
  ...(existsSync(venv) ? [[venv]] : []),
  ...(windows ? [["python"], ["py", "-3"], ["python3"]] : [["python3"], ["python"]]),
];

for (const [command, ...args] of candidates) {
  const probe = spawnSync(command, [...args, "-X", "utf8", "-c", "import sys; print(sys.executable)"], {
    encoding: "utf8",
    timeout: 10000,
  });
  const python = probe.stdout?.trim();
  if (probe.status !== 0 || !python || !existsSync(python)) continue;

  const script = fileURLToPath(new URL("bundle_sidecar.py", import.meta.url));
  const result = spawnSync(python, ["-X", "utf8", script], {
    env: { ...process.env, LINKREAD_PYTHON: python },
    stdio: "inherit",
  });
  if (result.error) console.error(result.error.message);
  process.exit(result.status ?? 1);
}

console.error("Python is unavailable. Prepare the repository .venv or set LINKREAD_PYTHON.");
process.exitCode = 1;
