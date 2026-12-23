import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { safePath, audit, execAsync, textResult } from "../lib/guard.mjs";
import { registerMedia, guessKind, guessMime } from "../lib/mediaStore.mjs";

const TMP_DIR = process.env.TMPDIR || os.tmpdir() || "/data/data/com.termux/files/usr/tmp";
const MAX_BATCH_MEDIA = 20;
const BATCH_CONCURRENCY = 4;

function parseFps(rateStr) {
  if (!rateStr || rateStr === "0/0") return null;
  const [n, d] = String(rateStr).split("/").map(Number);
  if (!d) return Number.isFinite(n) ? Number(n.toFixed(3)) : null;
  return Number((n / d).toFixed(3));
}

async function probeMedia(filePath) {
  const res = await execAsync(
    "ffprobe",
    ["-v", "quiet", "-print_format", "json", "-show_format", "-show_streams", filePath],
    { timeout: 15000 }
  );
  if (!res.ok || !res.stdout) return null;
  try {
    const data = JSON.parse(res.stdout);
    const v = (data.streams || []).find((s) => s.codec_type === "video");
    const a = (data.streams || []).find((s) => s.codec_type === "audio");
    const fmt = data.format || {};
    return {
      duration_sec: fmt.duration ? Number(Number(fmt.duration).toFixed(3)) : null,
      bitrate_kbps: fmt.bit_rate ? Math.round(Number(fmt.bit_rate) / 1000) : null,
      video: v
        ? {
            codec: v.codec_name,
            width: v.width,
            height: v.height,
            fps: parseFps(v.avg_frame_rate || v.r_frame_rate),
            pix_fmt: v.pix_fmt
          }
        : null,
      audio: a
        ? {
            codec: a.codec_name,
            sample_rate_hz: a.sample_rate ? Number(a.sample_rate) : null,
            channels: a.channels || null,
            bitrate_kbps: a.bit_rate
              ? Math.round(Number(a.bit_rate) / 1000)
              : fmt.bit_rate
                ? Math.round(Number(fmt.bit_rate) / 1000)
                : null
          }
        : null
    };
  } catch {
    return null;
  }
}

async function generatePreviewJpeg({ filePath, kind, mode, timestampSec, maxWidth, probe }) {
  const outPath = path.join(TMP_DIR, `termux_preview_${crypto.randomBytes(8).toString("hex")}.jpg`);
  try {
    let args = null;
    if (kind === "image") {
      args = [
        "-y", "-v", "error", "-i", filePath,
        "-frames:v", "1",
        "-vf", `scale=w='min(${maxWidth},iw)':h='min(${maxWidth},ih)':force_original_aspect_ratio=decrease`,
        "-q:v", "4",
        outPath
      ];
    } else if (kind === "video") {
      const dur = probe?.duration_sec || 0;
      if (mode === "frame" || dur <= 0.6) {
        const ts = Number.isFinite(timestampSec)
          ? Math.max(0, Math.min(dur > 0 ? Math.max(0, dur - 0.05) : timestampSec, timestampSec))
          : (dur > 0 ? Number((dur * 0.5).toFixed(2)) : 0);
        args = [
          "-y", "-v", "error", "-ss", String(ts), "-i", filePath,
          "-frames:v", "1",
          "-vf", `scale='min(${maxWidth},iw)':-2`,
          "-q:v", "4",
          outPath
        ];
      } else {
        const count = 9;
        const vw = probe?.video?.width || 1080;
        const vh = probe?.video?.height || 1080;
        const isPortrait = vh > vw;
        const tileFilter = isPortrait
          ? `scale=-2:${Math.min(360, Math.round(maxWidth / 2.6))}`
          : `scale=${Math.min(360, Math.round(maxWidth / 3))}:-2`;

        args = ["-y", "-v", "error"];
        const filterParts = [];
        const concatInputs = [];
        for (let i = 0; i < count; i++) {
          const frac = 0.05 + (0.9 * i) / (count - 1);
          const ts = Math.max(0, Number((dur * frac).toFixed(2)));
          args.push("-ss", String(ts), "-t", "0.5", "-i", filePath);
          filterParts.push(`[${i}:v]trim=end_frame=1,setpts=PTS-STARTPTS,${tileFilter},setsar=1[v${i}]`);
          concatInputs.push(`[v${i}]`);
        }
        filterParts.push(
          `${concatInputs.join("")}concat=n=${count}:v=1:a=0,tile=3x3:padding=6:margin=6:color=0x0b0f17[out]`
        );
        args.push(
          "-filter_complex", filterParts.join(";"),
          "-map", "[out]",
          "-frames:v", "1",
          "-q:v", "4",
          outPath
        );
      }
    } else if (kind === "audio") {
      args = [
        "-y", "-v", "error", "-i", filePath,
        "-filter_complex", `showwavespic=s=${Math.min(1024, maxWidth)}x260:colors=0x38bdf8|0x818cf8`,
        "-frames:v", "1",
        "-q:v", "4",
        outPath
      ];
    }

    if (!args) return null;
    const res = await execAsync("ffmpeg", args, { timeout: 45000 });
    if (!res.ok || !fs.existsSync(outPath)) {
      return { error: res.stderr || "ffmpeg not installed or preview failed (streaming links still work)" };
    }
    const buf = fs.readFileSync(outPath);
    return { mimeType: "image/jpeg", bytes: buf.length, base64: buf.toString("base64") };
  } finally {
    try { if (fs.existsSync(outPath)) fs.unlinkSync(outPath); } catch {}
  }
}

async function runBounded(items, limit, fn) {
  const results = new Array(items.length);
  let nextIdx = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (nextIdx < items.length) {
      const idx = nextIdx++;
      results[idx] = await fn(items[idx], idx);
    }
  });
  await Promise.all(workers);
  return results;
}

async function previewSingleFile({ inputPath, mode, timestampSec, clampedW, resolvedTtlSec, origin, allowInline }) {
  const target = safePath(inputPath);
  const st = fs.statSync(target);
  if (!st.isFile()) throw new Error(`Not a regular file: ${target}`);

  const kind = guessKind(target);
  const mime = guessMime(target);
  const probe = kind !== "other" ? await probeMedia(target) : null;
  const entry = registerMedia(target, { kind, mime, ttlSec: resolvedTtlSec });

  const viewUrl = origin ? `${origin}/view/${entry.id}` : `/view/${entry.id}`;
  const streamUrl = origin ? `${origin}/stream/${entry.id}` : `/stream/${entry.id}`;
  const downloadUrl = `${streamUrl}?download=1`;

  let preview = null;
  let previewError = null;
  let skipReason = null;
  if (mode === "link_only") {
    skipReason = "link_only requested";
  } else if (!allowInline) {
    skipReason = "batch max_inline limit reached (links remain active)";
  } else if (kind === "image" || kind === "video" || kind === "audio") {
    const res = await generatePreviewJpeg({ filePath: target, kind, mode, timestampSec, maxWidth: clampedW, probe });
    if (res?.base64) preview = res;
    else if (res?.error) previewError = res.error;
  } else {
    skipReason = "unsupported kind";
  }

  const summary = {
    ok: true,
    name: entry.name,
    path: target,
    kind,
    mime,
    size_bytes: st.size,
    preview_mode: mode,
    inline_preview: preview
      ? { included: true, mime_type: preview.mimeType, bytes: preview.bytes }
      : { included: false, reason: previewError || skipReason || "unsupported kind" },
    links: {
      player_url: viewUrl,
      stream_url: streamUrl,
      download_url: downloadUrl,
      ttl_minutes: Math.round((entry.expiresAt - entry.createdAt) / 60000),
      expires_at: new Date(entry.expiresAt).toISOString()
    },
    probe
  };

  return { summary, preview, id: entry.id, target, kind, bytes: st.size };
}

export const mediaTools = [
  {
    name: "preview_media",
    description:
      "Preview one or multiple image, video, audio, or PDF files from Termux/sdcard. Returns expiring HTTPS viewer/download URLs, plus optional inline thumbnail/contact-sheet when ffmpeg is installed.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Single file path inside Termux (~) or /sdcard" },
        paths: {
          type: "array",
          items: { type: "string" },
          maxItems: MAX_BATCH_MEDIA,
          description: "Batch of up to 20 file paths to preview in one call"
        },
        mode: {
          type: "string",
          enum: ["auto", "contact_sheet", "frame", "link_only"],
          description: "Preview mode: auto (default), contact_sheet, frame, or link_only"
        },
        timestamp_sec: { type: "number", description: "Timestamp in seconds when mode is 'frame'" },
        max_width: { type: "integer", description: "Max preview width in px (320-1600, default 1024)" },
        max_inline: { type: "integer", description: "Max inline images in batch mode (0-8, default 4)" },
        ttl_minutes: { type: "number", description: "Preview link lifetime in minutes (1-120, default 30)" }
      }
    },
    handler: async (
      { path: inputPath, paths: inputPaths, mode = "auto", timestamp_sec, max_width = 1024, max_inline = 4, ttl_minutes, ttl_sec },
      ctx = {}
    ) => {
      const clampedW = Math.max(320, Math.min(1600, Number(max_width) || 1024));
      const resolvedTtlSec =
        ttl_minutes !== undefined && ttl_minutes !== null
          ? Math.round(Number(ttl_minutes) * 60)
          : ttl_sec !== undefined && ttl_sec !== null
            ? Math.round(Number(ttl_sec))
            : 1800;
      const origin = ctx.origin || "";

      if (Array.isArray(inputPaths)) {
        const cleaned = inputPaths.map((p) => (typeof p === "string" ? p.trim() : "")).filter(Boolean);
        if (cleaned.length === 0) return textResult({ error: "Provide a non-empty 'paths' array or a single 'path'." }, true);
        if (cleaned.length > MAX_BATCH_MEDIA) {
          return textResult({ error: `Too many paths (${cleaned.length}); max is ${MAX_BATCH_MEDIA} per call.` }, true);
        }
        const inlineLimit = Math.max(0, Math.min(8, Number.isFinite(Number(max_inline)) ? Number(max_inline) : 4));
        const results = await runBounded(cleaned, BATCH_CONCURRENCY, async (rawPath, idx) => {
          try {
            return await previewSingleFile({
              inputPath: rawPath,
              mode,
              timestampSec: timestamp_sec,
              clampedW,
              resolvedTtlSec,
              origin,
              allowInline: mode !== "link_only" && idx < inlineLimit
            });
          } catch (err) {
            return { summary: { ok: false, path: rawPath, error: err.message || String(err) }, preview: null };
          }
        });
        const items = results.map((r) => r.summary);
        const succeeded = items.filter((i) => i.ok).length;
        const failed = items.length - succeeded;
        audit("preview_media_batch", { count: items.length, succeeded, failed, mode });
        const content = [{ type: "text", text: JSON.stringify({ ok: succeeded > 0, batch: true, count: items.length, succeeded, failed, preview_mode: mode, items }, null, 2) }];
        for (const r of results) {
          if (r.preview?.base64) content.push({ type: "image", data: r.preview.base64, mimeType: r.preview.mimeType });
        }
        return { content, isError: succeeded === 0 };
      }

      if (!inputPath || typeof inputPath !== "string" || !inputPath.trim()) {
        return textResult({ error: "Provide 'path' (string) or 'paths' (array of strings)." }, true);
      }
      try {
        const res = await previewSingleFile({
          inputPath: inputPath.trim(),
          mode,
          timestampSec: timestamp_sec,
          clampedW,
          resolvedTtlSec,
          origin,
          allowInline: mode !== "link_only"
        });
        audit("preview_media", { target: res.target, kind: res.kind, mode, id: res.id, bytes: res.bytes });
        const content = [{ type: "text", text: JSON.stringify(res.summary, null, 2) }];
        if (res.preview?.base64) content.push({ type: "image", data: res.preview.base64, mimeType: res.preview.mimeType });
        return { content, isError: false };
      } catch (err) {
        return textResult({ error: err.message || String(err) }, true);
      }
    }
  }
];
