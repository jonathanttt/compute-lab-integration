import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

// Read local hardware only. Never serialize child output, interface names,
// addresses, device IDs, file paths, credentials, or machine/user identifiers.
const integer = value => /^\d+$/.test(value) && Number.isSafeInteger(Number(value));
const positive = n => Number.isFinite(n) && n > 0;
const modelName = s => typeof s === "string" &&
  /^[A-Za-z0-9][A-Za-z0-9 .()_+-]{0,94}$/.test(s) &&
  !/(?:\d+\.){3}\d+|[a-f\d]{16,}/i.test(s) ? s : null;

function parseCards(text) {
  const cards = [];
  for (const line of text.split(/\r?\n/)) {
    const fields = line.split(",").map(v => v.trim());
    if (fields.length !== 3) continue;
    const [name, free, total] = fields;
    if (!integer(free) || !integer(total) || Number(total) < 1 ||
        Number(free) > Number(total)) continue;
    cards.push({ gpuName: modelName(name), freeMiB: Number(free), totalMiB: Number(total) });
  }
  // A request is assigned to one GPU. Two cards do not make a larger card.
  return cards.sort((a,b) => b.freeMiB - a.freeMiB || b.totalMiB - a.totalMiB);
}

export function summarize({ smi, displays = [], speedsMbps = [], platform = process.platform }) {
  const bad = displays.find(d => d.code === 43) ??
    displays.find(d => Number.isInteger(d.code) && d.code > 0);
  const gpu = smi.status === 0 ? parseCards(smi.stdout ?? "")[0] : null;
  let issue = null;
  if (!["linux", "win32"].includes(platform)) issue = "UNSUPPORTED_PLATFORM";
  else if (bad) issue = "WINDOWS_CODE_" + bad.code;
  else if (smi.error?.code === "ENOENT") issue = "NVIDIA_SMI_MISSING";
  else if (smi.error?.code === "ETIMEDOUT") issue = "NVIDIA_SMI_TIMEOUT";
  else if (smi.status === 4) issue = "NVIDIA_SMI_PERMISSION";
  else if (smi.status !== 0) issue = "NVIDIA_SMI_FAILED";
  else if (!gpu) issue = "VRAM_UNKNOWN";
  const speeds = speedsMbps.filter(positive);
  return {
    schema: "compute-lab.host.v1",
    capturedAt: new Date().toISOString(),
    ready: issue === null,
    gpuName: issue ? modelName(bad?.name ?? displays[0]?.name) : gpu.gpuName,
    freeMiB: issue ? null : gpu.freeMiB,
    totalMiB: issue ? null : gpu.totalMiB,
    // Highest reported local physical link speed, never a path measurement.
    linkMbps: speeds.length ? Math.max(...speeds) : null,
    issue,
  };
}

function command(program, args) {
  return spawnSync(program, args, {
    encoding: "utf8", timeout: 10000, windowsHide: true, shell: false,
    stdio: ["ignore", "pipe", "ignore"],
  });
}

function windowsInfo() {
  const script = `
    $ProgressPreference = 'SilentlyContinue'
    $ErrorActionPreference = 'Stop'
    $cards = @()
    $links = @()
    try {
      $cards = @(Get-CimInstance -ClassName Win32_VideoController |
        Where-Object { $_.Name -match 'NVIDIA' -or $_.AdapterCompatibility -match 'NVIDIA' } |
        ForEach-Object { @{ name = $_.Name; code = $_.ConfigManagerErrorCode } })
    } catch {}
    try {
      $links = @(Get-NetAdapter -Physical |
        Where-Object { $_.Status -eq 'Up' -and $_.Speed -gt 0 } |
        ForEach-Object { $_.Speed / 1000000 })
    } catch {}
    @{ displays=$cards; speedsMbps=$links } | ConvertTo-Json -Depth 4 -Compress
  `;
  const shell = join(process.env.SystemRoot ?? "C:\\Windows", "System32",
    "WindowsPowerShell", "v1.0", "powershell.exe");
  const proc = command(shell, ["-NoProfile", "-NonInteractive", "-Command", script]);
  try {
    const parsed = JSON.parse(proc.stdout);
    if (Array.isArray(parsed.displays) && Array.isArray(parsed.speedsMbps)) return parsed;
  } catch {}
  return {};
}

function linuxInfo() {
  const speedsMbps = [];
  try {
    for (const name of readdirSync("/sys/class/net")) {
      const dir = join("/sys/class/net", name);
      const read = key => readFileSync(join(dir, key), "utf8").trim();
      try {
        if (existsSync(join(dir, "device")) && read("operstate") === "up")
          speedsMbps.push(Number(read("speed")));
      } catch {} // Some adapters do not expose link speed.
    }
  } catch {}
  return { speedsMbps };
}

export function preflight() {
  const win = process.platform === "win32";
  const smi = command(win ? "nvidia-smi.exe" : "nvidia-smi", [
    "--query-gpu=name,memory.free,memory.total", "--format=csv,noheader,nounits"
  ]);
  const info = win ? windowsInfo() : process.platform === "linux" ? linuxInfo() : {};
  return summarize({ smi, ...info });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  if (args.length && (args.length !== 2 || args[0] !== "--out" || !/\.json$/i.test(args[1]))) {
    console.error("Usage: node preflight.mjs [--out new-file.json]");
    process.exitCode = 1;
  } else {
    const json = JSON.stringify(preflight(), null, 2) + "\n";
    if (!args.length) process.stdout.write(json);
    else {
      try { writeFileSync(args[1], json, { flag: "wx", encoding: "utf8" }); }
      catch (error) {
        console.error(error.code === "EEXIST" ? "OUTPUT_EXISTS" : "OUTPUT_WRITE_FAILED");
        process.exitCode = 1;
      }
    }
  }
}
