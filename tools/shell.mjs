import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import {
  BRIDGE_DIR, LOGS_DIR, safePath, assertShellEnabled, assertSafeCmd,
  assertNotProtectedSession, audit, execAsync, runBash, textResult
} from "../lib/guard.mjs";

const JOB_ID_RE = /^job_[a-z0-9_]+$/;
const RUNNERS_FILE = path.join(BRIDGE_DIR, "runners.json");
const RUNNERS_EXAMPLE = path.join(BRIDGE_DIR, "runners.example.json");
const DISPATCH_SCRIPT = 'log="$1"; exitf="$2"; shift 2; "$@" >"$log" 2>&1; printf "%s\\n" "$?" >"$exitf"';

const CHECK_BINS = [
  "node", "npm", "git", "gh", "python3", "tmux", "cloudflared",
  "curl", "ffmpeg", "ffprobe", "termux-battery-status", "termux-open-url"
];

function loadRunners() {
  const file = fs.existsSync(RUNNERS_FILE) ? RUNNERS_FILE : RUNNERS_EXAMPLE;
  if (!fs.existsSync(file)) return { bash: "bash", node: "node", npm: "npm", python3: "python3", git: "git" };
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

export const shellTools = [
  {
    name: "run_cmd",
    description: "Run a guarded synchronous bash command in Termux (max 120s timeout).",
    inputSchema: {
      type: "object",
      properties: {
        command: { type: "string", description: "Bash command or pipeline to run" },
        workdir: { type: "string", description: "Working directory (default ~)" },
        timeout_sec: { type: "integer", description: "Timeout in seconds (1-120, default 30)" }
      },
      required: ["command"]
    },
    handler: async ({ command, workdir = "~", timeout_sec = 30 }) => {
      assertShellEnabled();
      if (typeof command !== "string" || !command.trim()) {
        throw new Error("command must be a non-empty string");
      }
      assertSafeCmd(command);
      const cwd = safePath(workdir);
      const ms = Math.max(1, Math.min(120, Number(timeout_sec) || 30)) * 1000;
      audit("run_cmd", { cwd, command });
      const res = await runBash(command, { cwd, timeout: ms });
      return textResult(res, !res.ok);
    }
  },
  {
    name: "check_env",
    description: "Check installed Termux binaries, Node/OS info, job runners, and free disk space.",
    inputSchema: { type: "object", properties: {} },
    handler: async () => {
      const bins = {};
      await Promise.all(
        CHECK_BINS.map(async (b) => {
          const r = await execAsync("which", [b], { timeout: 5000 });
          bins[b] = r.ok ? r.stdout.trim() : null;
        })
      );
      const dfTarget = process.env.HOME && fs.existsSync(process.env.HOME) ? process.env.HOME : "/";
      const df = await execAsync("df", ["-h", dfTarget], { timeout: 5000 });
      return textResult({
        bridge: "termux-bridge",
        version: "1.0.0",
        node: process.version,
        platform: `${os.platform()}/${os.arch()}`,
        shell_enabled: !["1", "true", "yes"].includes(String(process.env.DISABLE_SHELL || "").trim().toLowerCase()),
        bins,
        runners: Object.keys(loadRunners()),
        disk: df.stdout.trim()
      });
    }
  },
  {
    name: "dispatch_job",
    description: "Launch a long-running command (dev server, build, script) in a detached tmux background job.",
    inputSchema: {
      type: "object",
      properties: {
        runner: { type: "string", description: "Runner key from runners.json (e.g. bash, node, npm, python3, git, gh, ffmpeg)" },
        args: { type: "array", items: { type: "string" }, description: "CLI arguments for the runner" },
        workdir: { type: "string", description: "Working directory (default ~)" },
        name: { type: "string", description: "Optional short alphanumeric label (e.g. inkdrop)" }
      },
      required: ["runner", "args"]
    },
    handler: async ({ runner, args, workdir = "~", name = "" }) => {
      assertShellEnabled();
      if (!Array.isArray(args)) throw new Error("args must be an array of strings");
      const safeArgs = args.map((a) => String(a));
      const runners = loadRunners();
      const bin = runners[runner];
      if (!bin) throw new Error(`Unknown runner '${runner}'. Allowed: ${Object.keys(runners).join(", ")}`);
      if (runner === "bash" || runner === "sh") assertSafeCmd(safeArgs.join(" "));
      const cwd = safePath(workdir);
      fs.mkdirSync(LOGS_DIR, { recursive: true });
      const slug = String(name || "").toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 12);
      const jobId = `job_${slug ? slug + "_" : ""}${Date.now().toString(36)}_${crypto.randomBytes(2).toString("hex")}`;
      const logFile = path.join(LOGS_DIR, `${jobId}.log`);
      const exitFile = path.join(LOGS_DIR, `${jobId}.exit`);
      const res = await execAsync(
        "tmux",
        ["new-session", "-d", "-s", jobId, "-c", cwd, "bash", "-lc", DISPATCH_SCRIPT, "_", logFile, exitFile, bin, ...safeArgs],
        { timeout: 10000 }
      );
      if (!res.ok) return textResult({ error: res.stderr || "Failed to start tmux job" }, true);
      audit("dispatch_job", { jobId, runner, args: safeArgs, cwd });
      return textResult({ job_id: jobId, runner, workdir: cwd, log_file: logFile });
    }
  },
  {
    name: "list_jobs",
    description: "List active background tmux jobs (job_*) and recent job logs.",
    inputSchema: { type: "object", properties: {} },
    handler: async () => {
      const sess = await execAsync("tmux", ["list-sessions", "-F", "#{session_name}"], { timeout: 5000 });
      const active = sess.ok ? sess.stdout.split("\n").filter((s) => s.startsWith("job_")) : [];
      let recent = [];
      if (fs.existsSync(LOGS_DIR)) {
        recent = fs.readdirSync(LOGS_DIR)
          .filter((f) => f.endsWith(".log"))
          .map((f) => f.replace(/\.log$/, ""))
          .sort()
          .slice(-15);
      }
      return textResult({ active_jobs: active, recent_jobs: recent });
    }
  },
  {
    name: "check_job",
    description: "Check status, exit code, and log tail for a dispatched background job.",
    inputSchema: {
      type: "object",
      properties: {
        job_id: { type: "string" },
        lines: { type: "integer", description: "Tail lines (1-200, default 80)" }
      },
      required: ["job_id"]
    },
    handler: async ({ job_id, lines = 80 }) => {
      if (typeof job_id !== "string" || !JOB_ID_RE.test(job_id)) {
        throw new Error("Invalid job_id format (expected job_<id>)");
      }
      const alive = (await execAsync("tmux", ["has-session", "-t", job_id], { timeout: 5000 })).ok;
      const logFile = path.join(LOGS_DIR, `${job_id}.log`);
      const exitFile = path.join(LOGS_DIR, `${job_id}.exit`);
      const exit_code = fs.existsSync(exitFile) ? Number(fs.readFileSync(exitFile, "utf8").trim()) : null;
      let tail = "";
      if (fs.existsSync(logFile)) {
        const all = fs.readFileSync(logFile, "utf8").split("\n");
        tail = all.slice(-Math.max(1, Math.min(200, Number(lines) || 80))).join("\n");
      }
      return textResult({ job_id, status: alive ? "running" : "finished", exit_code, tail });
    }
  },
  {
    name: "kill_job",
    description: "Stop a running tmux job (refuses protected mcp-server and mcp-tunnel sessions).",
    inputSchema: {
      type: "object",
      properties: { job_id: { type: "string" } },
      required: ["job_id"]
    },
    handler: async ({ job_id }) => {
      await assertNotProtectedSession(job_id);
      const res = await execAsync("tmux", ["kill-session", "-t", String(job_id)], { timeout: 5000 });
      audit("kill_job", { job_id, ok: res.ok });
      return textResult({ ok: res.ok, job_id, stderr: res.stderr }, !res.ok);
    }
  }
];
