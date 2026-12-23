import fs from "node:fs";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import {
  HOME, BRIDGE_DIR, BRIDGE_DIR_REAL, ALLOWED_ROOTS_REAL,
  safePath, audit, clip, textResult
} from "../lib/guard.mjs";

const MAX_READ_BYTES = 2 * 1024 * 1024; // 2 MB cap per fs_read / fs_patch call

const PROTECTED_DIRS = new Set([
  HOME,
  "/sdcard",
  "/storage/emulated/0",
  BRIDGE_DIR,
  BRIDGE_DIR_REAL,
  ...ALLOWED_ROOTS_REAL
]);

function readTextRange(filePath, fileSize, startLine, endLine) {
  return new Promise((resolve, reject) => {
    const s = Math.max(1, Math.trunc(Number(startLine) || 1));
    const e = Math.min(s + 2000, Math.max(s, Math.trunc(Number(endLine) || 200)));
    const decoder = new StringDecoder("utf8");
    const rs = fs.createReadStream(filePath, { highWaterMark: 64 * 1024 });

    let bytesRead = 0;
    let carry = "";
    let lineNo = 0;
    const selected = [];
    let isBinary = false;
    let hitByteCap = false;
    let stoppedEarly = false;
    let settled = false;

    function pushLine(line) {
      lineNo += 1;
      if (lineNo >= s && lineNo <= e) {
        selected.push(line);
      }
    }

    function finish() {
      if (settled) return;
      settled = true;
      if (isBinary) {
        return resolve({
          ok: false,
          error: "Refused to read binary file with fs_read; use preview_media or shell tools."
        });
      }
      if (!stoppedEarly && !hitByteCap) {
        const tail = carry + decoder.end();
        pushLine(tail);
      }
      if (hitByteCap && selected.length === 0) {
        return resolve({
          ok: false,
          error: `File exceeds ${MAX_READ_BYTES} byte read cap before start_line ${s}`
        });
      }
      const actualEnd = selected.length > 0 ? s + selected.length - 1 : Math.min(e, lineNo);
      resolve({
        ok: true,
        total_lines: stoppedEarly || hitByteCap ? null : lineNo,
        truncated_by_size: hitByteCap || undefined,
        start_line: s,
        end_line: actualEnd,
        content: clip(selected.join("\n"))
      });
    }

    rs.on("data", (chunk) => {
      if (bytesRead === 0 && chunk.includes(0)) {
        isBinary = true;
        rs.destroy();
        return;
      }
      bytesRead += chunk.length;
      const text = carry + decoder.write(chunk);
      const parts = text.split("\n");
      carry = parts.pop() ?? "";
      for (const line of parts) {
        pushLine(line);
      }

      if (fileSize > MAX_READ_BYTES && lineNo >= e) {
        stoppedEarly = true;
        rs.destroy();
        return;
      }
      if (bytesRead >= MAX_READ_BYTES) {
        hitByteCap = true;
        rs.destroy();
      }
    });

    rs.on("close", finish);
    rs.on("end", finish);
    rs.on("error", (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

export const fsTools = [
  {
    name: "fs_list",
    description: "List files and folders in a Termux (~) or /sdcard directory.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Directory path (default ~)" },
        show_hidden: { type: "boolean", description: "Include dotfiles" },
        max_entries: { type: "integer", description: "Max entries (default 200)" }
      }
    },
    handler: async ({ path: dir = "~", show_hidden = false, max_entries = 200 }) => {
      const target = safePath(dir);
      const limit = Math.max(1, Math.min(Number(max_entries) || 200, 500));
      const entries = fs.readdirSync(target, { withFileTypes: true })
        .filter((e) => show_hidden || !e.name.startsWith("."))
        .slice(0, limit)
        .map((e) => {
          const full = path.join(target, e.name);
          let size = 0, mtime = "";
          try {
            const st = fs.lstatSync(full);
            size = st.size;
            mtime = st.mtime.toISOString();
          } catch {}
          const type = e.isDirectory() ? "dir" : e.isSymbolicLink() ? "link" : "file";
          return { name: e.name, type, size, mtime };
        });
      return textResult({ path: target, count: entries.length, entries });
    }
  },
  {
    name: "fs_read",
    description: "Read a text file with optional 1-based line range (blocks secret files like .env and .token).",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string" },
        start_line: { type: "integer", description: "1-based start line (default 1)" },
        end_line: { type: "integer", description: "1-based end line (default 200)" }
      },
      required: ["path"]
    },
    handler: async ({ path: file, start_line = 1, end_line = 200 }) => {
      const target = safePath(file);
      const st = fs.statSync(target);
      if (!st.isFile()) return textResult({ error: `Not a regular file: ${target}` }, true);
      const res = await readTextRange(target, st.size, start_line, end_line);
      if (!res.ok) return textResult({ error: res.error, path: target, size_bytes: st.size }, true);
      return textResult({
        path: target,
        total_lines: res.total_lines,
        ...(res.truncated_by_size ? { truncated_by_size: true } : {}),
        start_line: res.start_line,
        end_line: res.end_line,
        content: res.content
      });
    }
  },
  {
    name: "fs_write",
    description: "Create, overwrite, or append to a file (auto-creates parent folders).",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string" },
        content: { type: "string" },
        append: { type: "boolean", description: "Append instead of overwrite" }
      },
      required: ["path", "content"]
    },
    handler: async ({ path: file, content, append = false }) => {
      const target = safePath(file);
      const text = String(content ?? "");
      fs.mkdirSync(path.dirname(target), { recursive: true });
      if (append) fs.appendFileSync(target, text, "utf8");
      else fs.writeFileSync(target, text, "utf8");
      audit("fs_write", { target, append, bytes: Buffer.byteLength(text) });
      return textResult({ ok: true, path: target, append, bytes: Buffer.byteLength(text) });
    }
  },
  {
    name: "fs_patch",
    description: "Targeted find-and-replace edit on an existing file.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string" },
        find: { type: "string" },
        replace: { type: "string" },
        replace_all: { type: "boolean" }
      },
      required: ["path", "find", "replace"]
    },
    handler: async ({ path: file, find, replace, replace_all = false }) => {
      const target = safePath(file);
      const st = fs.statSync(target);
      if (!st.isFile()) return textResult({ error: `Not a regular file: ${target}` }, true);
      if (st.size > MAX_READ_BYTES) {
        return textResult({ error: `File exceeds ${MAX_READ_BYTES} byte fs_patch limit`, path: target }, true);
      }
      if (!find) return textResult({ error: "find must be a non-empty string", path: target }, true);
      const raw = fs.readFileSync(target, "utf8");
      const count = raw.split(find).length - 1;
      if (count === 0) return textResult({ error: "Pattern not found", path: target }, true);
      if (count > 1 && !replace_all) {
        return textResult({ error: `Found ${count} matches; add context or set replace_all: true` }, true);
      }
      const next = replace_all ? raw.split(find).join(replace) : raw.replace(find, () => replace);
      fs.writeFileSync(target, next, "utf8");
      audit("fs_patch", { target, replacements: replace_all ? count : 1 });
      return textResult({ ok: true, path: target, replacements: replace_all ? count : 1 });
    }
  },
  {
    name: "fs_manage",
    description: "Run mkdir, mv, cp, or rm within allowed Termux/sdcard roots.",
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["mkdir", "mv", "cp", "rm"] },
        path: { type: "string" },
        dest: { type: "string", description: "Destination path for mv/cp" },
        recursive: { type: "boolean", description: "Required for non-empty dir rm or cp" }
      },
      required: ["action", "path"]
    },
    handler: async ({ action, path: p, dest, recursive = false }) => {
      const src = safePath(p);
      if (action === "mkdir") {
        fs.mkdirSync(src, { recursive: true });
      } else if (action === "mv") {
        if (!dest) throw new Error("dest is required for mv");
        if (PROTECTED_DIRS.has(src)) throw new Error(`Refused to move protected dir: ${src}`);
        const dst = safePath(dest);
        fs.mkdirSync(path.dirname(dst), { recursive: true });
        fs.renameSync(src, dst);
      } else if (action === "cp") {
        if (!dest) throw new Error("dest is required for cp");
        const dst = safePath(dest);
        fs.mkdirSync(path.dirname(dst), { recursive: true });
        fs.cpSync(src, dst, { recursive });
      } else if (action === "rm") {
        if (PROTECTED_DIRS.has(src)) throw new Error(`Refused to remove protected dir: ${src}`);
        fs.rmSync(src, { recursive, force: false });
      }
      audit("fs_manage", { action, src, dest, recursive });
      return textResult({ ok: true, action, path: src, dest });
    }
  }
];
