import { getAccessToken, getApiBase } from "@/lib/api";

export type DownloadShot = {
  id: string;
  captured_at: string;
  deviceLabel?: string;
};

export type DownloadProgress = {
  done: number;
  total: number;
  /** Default files; server streaming reports bytes received. */
  unit?: "files" | "bytes";
};

const LARGE_EXPORT_CONFIRM = 2000;
/** Prefer server ZIP once exports get large — avoids tens of thousands of image GETs. */
const SERVER_EXPORT_THRESHOLD = 40;

export function shouldConfirmLargeExport(count: number): boolean {
  return count > LARGE_EXPORT_CONFIRM;
}

function pad2(n: number) {
  return String(n).padStart(2, "0");
}

function stampFromIso(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "unknown";
  return (
    `${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}_` +
    `${pad2(d.getHours())}${pad2(d.getMinutes())}${pad2(d.getSeconds())}`
  );
}

function extFromContentType(ct: string | null): string {
  if (!ct) return "jpg";
  if (ct.includes("png")) return "png";
  if (ct.includes("webp")) return "webp";
  if (ct.includes("jpeg") || ct.includes("jpg")) return "jpg";
  return "jpg";
}

function sanitize(part: string): string {
  return part.replace(/[<>:"/\\|?*\x00-\x1f]+/g, "_").replace(/\s+/g, "_");
}

export function shotFileName(shot: DownloadShot): string {
  const device = sanitize(shot.deviceLabel || "device");
  const stamp = stampFromIso(shot.captured_at);
  const shortId = shot.id.replace(/-/g, "").slice(0, 8);
  return `${device}_${stamp}_${shortId}`;
}

export function zipFileName(parts: {
  deviceLabel?: string;
  dayKey: string;
  label: string;
}): string {
  const device = sanitize(parts.deviceLabel || "all");
  const label = sanitize(parts.label);
  return `cu-activity_${device}_${parts.dayKey}_${label}.zip`;
}

function triggerDownload(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.rel = "noopener";
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

async function fetchShotBlob(
  shotId: string,
  signal?: AbortSignal,
): Promise<{ blob: Blob; ext: string }> {
  const token = getAccessToken();
  const res = await fetch(`${getApiBase()}/screenshots/${shotId}/image`, {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
    signal,
  });
  if (!res.ok) {
    throw new Error(`Failed to fetch screenshot ${shotId.slice(0, 8)}`);
  }
  const blob = await res.blob();
  return { blob, ext: extFromContentType(res.headers.get("content-type")) };
}

/** Download one screenshot as a file. */
export async function downloadSingleShot(
  shot: DownloadShot,
  signal?: AbortSignal,
): Promise<void> {
  const { blob, ext } = await fetchShotBlob(shot.id, signal);
  triggerDownload(blob, `${shotFileName(shot)}.${ext}`);
}

/**
 * Minimal ZIP (STORE only). Fine for JPEG/PNG which are already compressed.
 * Avoids a jszip dependency.
 */
async function buildStoreZip(
  files: { name: string; data: Uint8Array }[],
): Promise<Blob> {
  const enc = new TextEncoder();
  const localParts: Uint8Array[] = [];
  const centralParts: Uint8Array[] = [];
  let offset = 0;

  const u16 = (n: number) => {
    const b = new Uint8Array(2);
    new DataView(b.buffer).setUint16(0, n, true);
    return b;
  };
  const u32 = (n: number) => {
    const b = new Uint8Array(4);
    new DataView(b.buffer).setUint32(0, n >>> 0, true);
    return b;
  };

  // CRC-32
  const crcTable = (() => {
    const table = new Uint32Array(256);
    for (let i = 0; i < 256; i++) {
      let c = i;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      table[i] = c >>> 0;
    }
    return table;
  })();
  const crc32 = (data: Uint8Array) => {
    let c = 0xffffffff;
    for (let i = 0; i < data.length; i++) {
      c = crcTable[(c ^ data[i]) & 0xff] ^ (c >>> 8);
    }
    return (c ^ 0xffffffff) >>> 0;
  };

  for (const file of files) {
    const nameBytes = enc.encode(file.name);
    const crc = crc32(file.data);
    const size = file.data.length;

    const localHeader = concatBytes([
      u32(0x04034b50),
      u16(20),
      u16(0),
      u16(0), // STORE
      u16(0),
      u16(0),
      u32(crc),
      u32(size),
      u32(size),
      u16(nameBytes.length),
      u16(0),
      nameBytes,
      file.data,
    ]);
    localParts.push(localHeader);

    const central = concatBytes([
      u32(0x02014b50),
      u16(20),
      u16(20),
      u16(0),
      u16(0),
      u16(0),
      u16(0),
      u32(crc),
      u32(size),
      u32(size),
      u16(nameBytes.length),
      u16(0),
      u16(0),
      u16(0),
      u16(0),
      u32(0),
      u32(offset),
      nameBytes,
    ]);
    centralParts.push(central);
    offset += localHeader.length;
  }

  const centralDir = concatBytes(centralParts);
  const end = concatBytes([
    u32(0x06054b50),
    u16(0),
    u16(0),
    u16(files.length),
    u16(files.length),
    u32(centralDir.length),
    u32(offset),
    u16(0),
  ]);

  const bytes = concatBytes([...localParts, centralDir, end]);
  // ArrayBuffer.prototype.slice always returns ArrayBuffer at runtime; cast for DOM BlobPart typings
  // that currently treat buffer views as ArrayBuffer | SharedArrayBuffer.
  const zipBuffer = bytes.buffer.slice(
    bytes.byteOffset,
    bytes.byteOffset + bytes.byteLength,
  ) as ArrayBuffer;
  return new Blob([zipBuffer], {
    type: "application/zip",
  });
}

function concatBytes(parts: Uint8Array[]): Uint8Array {
  let len = 0;
  for (const p of parts) len += p.length;
  const out = new Uint8Array(len);
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

async function saveResponseStream(
  res: Response,
  filename: string,
  opts?: {
    signal?: AbortSignal;
    onProgress?: (p: DownloadProgress) => void;
    estimatedBytes?: number;
  },
): Promise<void> {
  if (!res.body) {
    const blob = await res.blob();
    triggerDownload(blob, filename);
    return;
  }

  const w = window as Window & {
    showSaveFilePicker?: (options?: {
      suggestedName?: string;
      types?: { description: string; accept: Record<string, string[]> }[];
    }) => Promise<FileSystemFileHandle>;
  };

  // Chromium: stream straight to disk (needed for multi‑GB day exports).
  if (typeof w.showSaveFilePicker === "function") {
    const handle = await w.showSaveFilePicker({
      suggestedName: filename,
      types: [
        {
          description: "ZIP archive",
          accept: { "application/zip": [".zip"] },
        },
      ],
    });
    const writable = await handle.createWritable();
    const reader = res.body.getReader();
    let received = 0;
    const total = Math.max(1, opts?.estimatedBytes ?? 0);
    try {
      while (true) {
        if (opts?.signal?.aborted) {
          await reader.cancel();
          throw new DOMException("Aborted", "AbortError");
        }
        const { done, value } = await reader.read();
        if (done) break;
        await writable.write(value);
        received += value.byteLength;
        opts?.onProgress?.({
          done: received,
          total: opts?.estimatedBytes ? total : Math.max(received, 1),
          unit: "bytes",
        });
      }
      await writable.close();
    } catch (e) {
      try {
        await writable.abort();
      } catch {
        /* ignore */
      }
      throw e;
    }
    return;
  }

  // Safari/Firefox fallback: buffer in memory (OK for smaller ZIPs).
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let received = 0;
  const total = Math.max(1, opts?.estimatedBytes ?? 0);
  while (true) {
    if (opts?.signal?.aborted) {
      await reader.cancel();
      throw new DOMException("Aborted", "AbortError");
    }
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    received += value.byteLength;
    opts?.onProgress?.({
      done: received,
      total: opts?.estimatedBytes ? total : Math.max(received, 1),
      unit: "bytes",
    });
  }
  const merged = new Uint8Array(received);
  let o = 0;
  for (const c of chunks) {
    merged.set(c, o);
    o += c.length;
  }
  const zipBuffer = merged.buffer.slice(
    merged.byteOffset,
    merged.byteOffset + merged.byteLength,
  ) as ArrayBuffer;
  triggerDownload(new Blob([zipBuffer], { type: "application/zip" }), filename);
}

/**
 * Server-side ZIP stream — one request, reads files from VPS disk.
 * Use for large day/hour exports.
 */
export async function downloadShotsZipServer(
  shotIds: string[],
  zipName: string,
  opts?: {
    onProgress?: (p: DownloadProgress) => void;
    signal?: AbortSignal;
    estimatedBytes?: number;
  },
): Promise<void> {
  if (!shotIds.length) throw new Error("No frames to download");
  const filename = zipName.endsWith(".zip") ? zipName : `${zipName}.zip`;
  opts?.onProgress?.({ done: 0, total: Math.max(1, opts.estimatedBytes ?? 1), unit: "bytes" });

  const token = getAccessToken();
  const res = await fetch(`${getApiBase()}/screenshots/export.zip`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify({
      screenshot_ids: shotIds,
      filename,
    }),
    signal: opts?.signal,
  });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(text || res.statusText || "Export failed");
  }
  await saveResponseStream(res, filename, opts);
}

/**
 * Fetch many screenshots and pack into a ZIP.
 * Large sets automatically use the server export endpoint.
 */
export async function downloadShotsZip(
  shots: DownloadShot[],
  zipName: string,
  opts?: {
    onProgress?: (p: DownloadProgress) => void;
    signal?: AbortSignal;
    concurrency?: number;
    estimatedBytes?: number;
    forceClient?: boolean;
  },
): Promise<void> {
  if (!shots.length) throw new Error("No frames to download");

  if (!opts?.forceClient && shots.length >= SERVER_EXPORT_THRESHOLD) {
    await downloadShotsZipServer(
      shots.map((s) => s.id),
      zipName,
      {
        signal: opts?.signal,
        onProgress: opts?.onProgress,
        estimatedBytes: opts?.estimatedBytes,
      },
    );
    return;
  }

  const ordered = [...shots].sort((a, b) =>
    a.captured_at < b.captured_at ? -1 : 1,
  );
  const concurrency = Math.max(1, Math.min(opts?.concurrency ?? 8, 16));
  const results: { name: string; data: Uint8Array }[] = new Array(
    ordered.length,
  );
  const usedNames = new Set<string>();
  let done = 0;

  async function fetchOne(index: number) {
    if (opts?.signal?.aborted) throw new DOMException("Aborted", "AbortError");
    const shot = ordered[index];
    const { blob, ext } = await fetchShotBlob(shot.id, opts?.signal);
    let base = `${shotFileName(shot)}.${ext}`;
    if (usedNames.has(base)) {
      base = `${shotFileName(shot)}_${shot.id.slice(0, 6)}.${ext}`;
    }
    usedNames.add(base);
    const buf = new Uint8Array(await blob.arrayBuffer());
    results[index] = { name: base, data: buf };
    done += 1;
    opts?.onProgress?.({ done, total: ordered.length, unit: "files" });
  }

  let next = 0;
  async function worker() {
    while (next < ordered.length) {
      const i = next;
      next += 1;
      await fetchOne(i);
    }
  }
  await Promise.all(
    Array.from({ length: Math.min(concurrency, ordered.length) }, () =>
      worker(),
    ),
  );

  if (opts?.signal?.aborted) throw new DOMException("Aborted", "AbortError");

  const zipBlob = await buildStoreZip(results);
  triggerDownload(
    zipBlob,
    zipName.endsWith(".zip") ? zipName : `${zipName}.zip`,
  );
}
