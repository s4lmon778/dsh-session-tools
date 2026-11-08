/**
 * Session-log path helpers for dsh-session-tools.
 *
 * The JSONL persistence backend keys a session directory by
 * `<root>/<projectKey(header.cwd)>/<encodeSegment(sessionId)>` and stores the
 * log as a concatenation of Zstandard frames. Nothing here depends on the Host
 * object graph, so every function is unit-testable on a fixture directory.
 */
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { zstdCompressSync, zstdDecompressSync } from "node:zlib";

/** Zstandard frame magic (0xFD2FB528) as a little-endian uint32. */
const ZSTD_MAGIC = 0xfd2fb528;

/** Filesystem-safe encoding of one path segment (same alphabet as the backend). */
export function encodeSegment(raw) {
  const value = String(raw);
  if (value.length === 0) throw new Error("cannot encode an empty path segment");
  if (value === ".") return "~002E";
  if (value === "..") return "~002E~002E";
  let out = "";
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    const ch = String.fromCharCode(code);
    if (ch !== "~" && /^[A-Za-z0-9._-]$/.test(ch)) out += ch;
    else out += "~" + code.toString(16).toUpperCase().padStart(4, "0");
  }
  return out;
}

/** Readable project directory key for one session cwd (same rules as the backend). */
export function projectKey(cwd) {
  const value = String(cwd);
  if (value.length === 0) throw new Error("cannot encode an empty project path");
  let readable = "";
  let separatorRun = false;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    const ch = String.fromCharCode(code);
    if (ch === "/" || ch === "\\" || ch === ":") {
      if (!separatorRun) readable += "-";
      separatorRun = true;
    } else if (ch !== "~" && /^[A-Za-z0-9._-]$/.test(ch)) {
      readable += ch;
      separatorRun = false;
    } else {
      readable += "~" + code.toString(16).toUpperCase().padStart(4, "0");
      separatorRun = false;
    }
  }
  return `--${readable.replace(/^-+/, "") || "root"}--`.slice(0, 255);
}

/** Byte length of the Zstandard frame that starts at `start`, or -1 when unreadable. */
export function frameLength(buffer, start) {
  if (start + 5 > buffer.length) return -1;
  if (buffer.readUInt32LE(start) !== ZSTD_MAGIC) return -1;
  let pos = start + 4;
  const descriptor = buffer[pos];
  pos += 1;
  const contentSizeFlag = descriptor >> 6;
  const singleSegment = (descriptor >> 5) & 1;
  const checksumFlag = (descriptor >> 2) & 1;
  const dictionaryFlag = descriptor & 3;
  if (!singleSegment) pos += 1;
  pos += [0, 1, 2, 4][dictionaryFlag];
  pos += [singleSegment ? 1 : 0, 2, 4, 8][contentSizeFlag];
  for (;;) {
    if (pos + 3 > buffer.length) return -1;
    const header = buffer[pos] | (buffer[pos + 1] << 8) | (buffer[pos + 2] << 16);
    pos += 3;
    const last = header & 1;
    const blockType = (header >> 1) & 3;
    const blockSize = header >>> 3;
    pos += blockType === 1 ? 1 : blockSize;
    if (pos > buffer.length) return -1;
    if (last) break;
  }
  if (checksumFlag) pos += 4;
  return pos - start;
}

/** Split a concatenated-frame container into frame slices. */
export function splitFrames(buffer) {
  const frames = [];
  let offset = 0;
  while (offset < buffer.length) {
    const length = frameLength(buffer, offset);
    if (length <= 0) break;
    frames.push(buffer.subarray(offset, offset + length));
    offset += length;
  }
  return { frames, rest: buffer.subarray(offset) };
}

/** Decode a whole log container: one frame, or many appended frames. */
export function decompressFrames(buffer) {
  const { frames } = splitFrames(buffer);
  if (frames.length === 0) throw new Error("session log holds no readable Zstandard frame");
  const parts = frames.map((frame) => zstdDecompressSync(frame));
  return Buffer.concat(parts);
}

/** Re-encode arbitrary text as one frame (used for fixtures and side artifacts). */
export function compressText(text) {
  return zstdCompressSync(Buffer.from(text, "utf8"));
}

/**
 * Re-encode a whole log the way the backend expects it on disk:
 * **frame 1 is exactly the header line**, every following byte rides in the
 * next frame.
 *
 * The backend's `readGenerationHeader` decompresses the first frame alone and
 * requires it to be a single line (`assertZstdHeaderFrame`: the only newline is
 * the last byte). A log whose first frame holds the entire body is treated as
 * corrupt and silently dropped from `listArtifacts`, i.e. the Session vanishes
 * from every list while its registry membership still stands.
 */
export function encodeLog(text) {
  const newline = text.indexOf("\n");
  if (newline < 0) throw new Error("session log holds no header line");
  const header = Buffer.from(text.slice(0, newline + 1), "utf8");
  const rest = Buffer.from(text.slice(newline + 1), "utf8");
  const frames = [zstdCompressSync(header)];
  if (rest.length > 0) frames.push(zstdCompressSync(rest));
  return Buffer.concat(frames);
}

/** Session root: the backend's own `root` when reachable, else the DSH home default. */
export function sessionRoot(ctx) {
  const persistence = ctx?.get?.("sessionPersistence");
  const root = persistence?.root;
  if (typeof root === "string" && root.length > 0) return resolve(root);
  const home = process.env.DSH_HOME || join(homedir(), ".dsh");
  return join(home, "sessions");
}

/** Absolute path of the directory that owns one session. */
export function findSessionDir(root, sessionId) {
  const name = encodeSegment(sessionId);
  if (!existsSync(root)) return undefined;
  const direct = join(root, "_no-cwd", name);
  if (existsSync(direct)) return direct;
  const entries = readdirSync(root, { withFileTypes: true }).filter((entry) => entry.isDirectory());
  for (const entry of entries) {
    const candidate = join(root, entry.name, name);
    if (existsSync(candidate)) return candidate;
  }
  return undefined;
}

/** The log artifact of one session directory (current format generation, plain or zstd). */
export function findLogFile(dir) {
  if (!dir || !existsSync(dir)) return undefined;
  const candidates = readdirSync(dir)
    .filter((name) => /^session\.v\d+\.jsonl(\.zstd)?$/.test(name))
    .sort();
  if (candidates.length === 0) return undefined;
  const zstd = candidates.find((name) => name.endsWith(".zstd"));
  return join(dir, zstd ?? candidates[candidates.length - 1]);
}

/** Read a log artifact as UTF-8 text regardless of its physical encoding. */
export function readLogText(path) {
  const raw = readFileSync(path);
  const compressed = path.endsWith(".zstd");
  const text = compressed ? decompressFrames(raw).toString("utf8") : raw.toString("utf8");
  return { text, compressed };
}

/** Write a log artifact back, preserving its physical encoding and header framing. */
export function writeLogText(path, text, compressed) {
  writeFileSync(path, compressed ? encodeLog(text) : Buffer.from(text, "utf8"));
}

/** Whether the first frame of a compressed log is exactly one header line. */
export function hasHeaderFrame(buffer) {
  const { frames } = splitFrames(buffer);
  if (frames.length === 0) return false;
  let first;
  try {
    first = zstdDecompressSync(frames[0]);
  } catch {
    return false;
  }
  return first.length > 0 && first.indexOf(10) === first.length - 1;
}

/**
 * Re-frame an existing log whose first frame swallowed the body (the shape this
 * module used before the framing fix). Healthy logs are left untouched.
 * @returns "repaired" | "ok" | "missing"
 */
export function repairLogFraming(path) {
  if (!existsSync(path)) return "missing";
  const raw = readFileSync(path);
  if (!path.endsWith(".zstd")) return "ok";
  if (hasHeaderFrame(raw)) return "ok";
  const text = decompressFrames(raw).toString("utf8");
  writeFileSync(path, encodeLog(text));
  return "repaired";
}

/**
 * Rewrite the first line of a log (the session header) with `patch`.
 * @returns the new full text plus the parsed header before/after.
 */
export function rewriteHeaderLine(text, patch) {
  const newline = text.indexOf("\n");
  if (newline < 0) throw new Error("session log holds no header line");
  const head = text.slice(0, newline);
  let header;
  try {
    header = JSON.parse(head);
  } catch {
    throw new Error("session log header is not JSON");
  }
  if (!header || header.type !== "session") throw new Error("first log record is not a session header");
  const next = { ...header, ...patch };
  return { text: JSON.stringify(next) + text.slice(newline), header, next };
}

/** Whether a path is a directory. */
export function isDirectory(path) {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}
