import { safePath, audit, execAsync, textResult } from "../lib/guard.mjs";

const SAFE_BRANCH_RE = /^[a-zA-Z0-9._/-]+$/;

export const gitTools = [
  {
    name: "git_status",
    description: "Inspect branch, dirty files, remote URL, and recent commits in a local Git repo.",
    inputSchema: {
      type: "object",
      properties: {
        repo_path: { type: "string", description: "Path to the cloned Git repository (e.g. ~/inkdrop)" }
      },
      required: ["repo_path"]
    },
    handler: async ({ repo_path }) => {
      const cwd = safePath(repo_path);
      const [branch, status, log, remote] = await Promise.all([
        execAsync("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd, timeout: 10000 }),
        execAsync("git", ["status", "--short", "--branch"], { cwd, timeout: 10000 }),
        execAsync("git", ["log", "-n", "5", "--oneline"], { cwd, timeout: 10000 }),
        execAsync("git", ["remote", "get-url", "origin"], { cwd, timeout: 10000 })
      ]);
      if (!branch.ok) {
        return textResult({ error: branch.stderr || "Not a git repository", repo_path: cwd }, true);
      }
      return textResult({
        repo_path: cwd,
        branch: branch.stdout.trim(),
        origin: remote.ok ? remote.stdout.trim() : null,
        status: status.stdout.trim(),
        recent_commits: log.stdout.trim().split("\n").filter(Boolean)
      });
    }
  },
  {
    name: "git_sync",
    description: "Safely fetch and fast-forward pull (--ff-only) a local Git repo, optionally switching branch.",
    inputSchema: {
      type: "object",
      properties: {
        repo_path: { type: "string", description: "Path to the cloned Git repository (e.g. ~/inkdrop)" },
        branch: { type: "string", description: "Optional branch to checkout before pulling" }
      },
      required: ["repo_path"]
    },
    handler: async ({ repo_path, branch }) => {
      const cwd = safePath(repo_path);
      const fetchRes = await execAsync("git", ["fetch", "--prune", "origin"], { cwd, timeout: 30000 });
      if (!fetchRes.ok) {
        return textResult({ error: fetchRes.stderr || "git fetch failed", repo_path: cwd }, true);
      }

      if (branch) {
        const cleanBranch = String(branch).trim();
        if (!SAFE_BRANCH_RE.test(cleanBranch) || cleanBranch.startsWith("-")) {
          throw new Error(`Invalid branch name: ${cleanBranch}`);
        }
        const co = await execAsync("git", ["checkout", cleanBranch], { cwd, timeout: 15000 });
        if (!co.ok) return textResult({ error: co.stderr || "git checkout failed", branch: cleanBranch }, true);
      }

      const pullRes = await execAsync("git", ["pull", "--ff-only"], { cwd, timeout: 30000 });
      const head = await execAsync("git", ["log", "-n", "1", "--oneline"], { cwd, timeout: 5000 });
      audit("git_sync", { cwd, branch: branch || null, ok: pullRes.ok });
      return textResult(
        {
          ok: pullRes.ok,
          repo_path: cwd,
          head: head.ok ? head.stdout.trim() : null,
          stdout: pullRes.stdout.trim(),
          stderr: pullRes.stderr.trim()
        },
        !pullRes.ok
      );
    }
  }
];
