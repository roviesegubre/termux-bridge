import {
  PROTECTED_TMUX, assertShellEnabled, assertSafeCmd, assertNotProtectedSession,
  audit, execAsync, textResult
} from "../lib/guard.mjs";

export const tmuxTools = [
  {
    name: "tmux_list",
    description: "List all tmux sessions, windows, and panes in Termux.",
    inputSchema: { type: "object", properties: {} },
    handler: async () => {
      const fmt = "#{session_name}|#{window_index}|#{window_name}|#{pane_index}|#{pane_current_command}|#{pane_current_path}";
      const res = await execAsync("tmux", ["list-panes", "-a", "-F", fmt], { timeout: 5000 });
      if (!res.ok) return textResult({ error: res.stderr || "No tmux server running" }, true);
      const panes = res.stdout.trim().split("\n").filter(Boolean).map((line) => {
        const [session, win_idx, win_name, pane_idx, cmd, cwd] = line.split("|");
        return {
          target: `${session}:${win_idx}.${pane_idx}`,
          session, win_name, cmd, cwd,
          protected: PROTECTED_TMUX.has(session)
        };
      });
      return textResult({ count: panes.length, panes });
    }
  },
  {
    name: "tmux_read",
    description: "Capture recent terminal output from a tmux pane (protected bridge sessions excluded).",
    inputSchema: {
      type: "object",
      properties: {
        target: { type: "string", description: "Session or target (e.g. dev:0.0)" },
        lines: { type: "integer", description: "Lines to capture (1-300, default 80)" }
      },
      required: ["target"]
    },
    handler: async ({ target, lines = 80 }) => {
      await assertNotProtectedSession(target);
      const n = Math.max(1, Math.min(300, Number(lines) || 80));
      const res = await execAsync("tmux", ["capture-pane", "-p", "-t", String(target), "-S", `-${n}`], { timeout: 5000 });
      if (!res.ok) return textResult({ error: res.stderr }, true);
      return textResult({ target, output: res.stdout });
    }
  },
  {
    name: "tmux_send",
    description: "Send literal text and/or control keys (e.g. C-c, Enter) to a tmux pane.",
    inputSchema: {
      type: "object",
      properties: {
        target: { type: "string", description: "Target session/window/pane" },
        text: { type: "string", description: "Literal text to type" },
        enter: { type: "boolean", description: "Press Enter after text (default true)" },
        keys: { type: "array", items: { type: "string" }, description: "Special keys like C-c, Enter, Up" }
      },
      required: ["target"]
    },
    handler: async ({ target, text = "", enter = true, keys = [] }) => {
      assertShellEnabled();
      await assertNotProtectedSession(target);
      const safeKeys = Array.isArray(keys) ? keys.map((k) => String(k)) : [];
      if (text) {
        const strText = String(text);
        assertSafeCmd(strText);
        const r = await execAsync("tmux", ["send-keys", "-t", String(target), "-l", strText], { timeout: 5000 });
        if (!r.ok) return textResult({ error: r.stderr }, true);
        if (enter) await execAsync("tmux", ["send-keys", "-t", String(target), "Enter"], { timeout: 5000 });
      }
      for (const k of safeKeys) {
        const r = await execAsync("tmux", ["send-keys", "-t", String(target), k], { timeout: 5000 });
        if (!r.ok) return textResult({ error: r.stderr, key: k }, true);
      }
      audit("tmux_send", { target, text, enter, keys: safeKeys });
      return textResult({ ok: true, target, sent_text: Boolean(text), keys: safeKeys });
    }
  }
];
