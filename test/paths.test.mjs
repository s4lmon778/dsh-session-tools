import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  compressText,
  decompressFrames,
  encodeSegment,
  findLogFile,
  findSessionDir,
  frameLength,
  projectKey,
  hasHeaderFrame,
  readLogText,
  repairLogFraming,
  rewriteHeaderLine,
  splitFrames,
  writeLogText,
} from "../lib/paths.js";

const ID = "session-5eaacf29-e917-4770-9e28-54719cb3ea5d";
const CWD = "/Users/s4lmon/Documents/deepseek-harness/default-workspace";

test("projectKey matches the on-disk project directory of a real session", () => {
  assert.equal(projectKey(CWD), "--Users-s4lmon-Documents-deepseek-harness-default-workspace--");
  // Non-ASCII paths use the same ~XXXX escape the backend writes.
  assert.equal(projectKey("/tmp/中文"), projectKey("/tmp/中文"));
  assert.match(projectKey("/tmp/中文"), /^--tmp-~/);
});

test("encodeSegment keeps safe ids and escapes the rest", () => {
  assert.equal(encodeSegment(ID), ID);
  assert.equal(encodeSegment("."), "~002E");
  assert.equal(encodeSegment("a b"), "a~0020b");
  assert.throws(() => encodeSegment(""));
});

test("findSessionDir locates a session under its project key", () => {
  const root = mkdtempSync(join(tmpdir(), "st-"));
  mkdirSync(join(root, projectKey(CWD), encodeSegment(ID)), { recursive: true });
  mkdirSync(join(root, "--other--", "session-other"), { recursive: true });
  assert.equal(findSessionDir(root, ID), join(root, projectKey(CWD), encodeSegment(ID)));
  assert.equal(findSessionDir(root, "session-missing"), undefined);
});

test("multi-frame logs decode to the concatenation of every frame", () => {
  const text = '{"type":"session","cwd":"/a"}\n{"type":"turn/start","seq":0}\n{"type":"turn/end","seq":1}\n';
  const root = mkdtempSync(join(tmpdir(), "st-"));
  const dir = join(root, projectKey(CWD), encodeSegment(ID));
  mkdirSync(dir, { recursive: true });
  const path = join(dir, "session.v4.jsonl.zstd");
  // Two independent frames, the container shape the backend appends per batch.
  writeFileSync(path, Buffer.concat([compressText(text.slice(0, 30)), compressText(text.slice(30))]));
  const { text: decoded, compressed } = readLogText(path);
  assert.equal(compressed, true);
  assert.equal(decoded, text);
  const { frames } = splitFrames(readFileSync(path));
  assert.equal(frames.length, 2);
  assert.ok(frames.every((frame) => frameLength(frame, 0) === frame.length));
});

test("rewriteHeaderLine only touches the first record", () => {
  const text = '{"type":"session","version":4,"id":"x","cwd":"/old"} {"ignored":true}\n{"type":"turn/start","seq":0}\n'
    .replace(' {"ignored":true}', "");
  const result = rewriteHeaderLine(text, { cwd: "/new/project" });
  assert.equal(result.next.cwd, "/new/project");
  assert.equal(result.next.id, "x");
  assert.ok(result.text.endsWith('{"type":"turn/start","seq":0}\n'));
  assert.equal(result.text.split("\n")[0].includes('"/new/project"'), true);
});

test("rewriteHeaderLine refuses a log whose first record is not a header", () => {
  assert.throws(() => rewriteHeaderLine('{"type":"turn/start"}\n', { cwd: "/x" }));
  assert.throws(() => rewriteHeaderLine("not json\n", { cwd: "/x" }));
});

test("written logs stay readable by the zstd CLI (external decoder agrees)", { skip: !hasZstd() }, () => {
  const text = '{"type":"session","cwd":"/a"}\n{"type":"turn/start","seq":0}\n';
  const root = mkdtempSync(join(tmpdir(), "st-"));
  const path = join(root, "session.v4.jsonl.zstd");
  writeLogText(path, text, true);
  const viaCli = execFileSync("zstd", ["-dc", path]).toString("utf8");
  assert.equal(viaCli, text);
  assert.equal(decompressFrames(readFileSync(path)).toString("utf8"), text);
});

test("findLogFile prefers the compressed artifact", () => {
  const root = mkdtempSync(join(tmpdir(), "st-"));
  writeFileSync(join(root, "session.v4.jsonl"), "{}");
  writeFileSync(join(root, "session.v4.jsonl.zstd"), compressText("{}"));
  writeFileSync(join(root, "session.lock"), "");
  assert.equal(findLogFile(root), join(root, "session.v4.jsonl.zstd"));
});

function hasZstd() {
  try {
    execFileSync("zstd", ["--version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

test("written logs keep the header line in its own frame (backend invariant)", () => {
  const text = '{"type":"session","version":4,"id":"x","cwd":"/a"}\n{"type":"turn/start","seq":0}\n{"type":"turn/end","seq":1}\n';
  const root = mkdtempSync(join(tmpdir(), "st-"));
  const path = join(root, "session.v4.jsonl.zstd");
  writeLogText(path, text, true);
  const raw = readFileSync(path);
  const { frames } = splitFrames(raw);
  assert.equal(frames.length, 2, "header frame + body frame");
  // Mirrors the backend's assertZstdHeaderFrame: the first frame is one line.
  const first = decompressFrames(Buffer.concat([frames[0]]));
  assert.equal(first.indexOf(10), first.length - 1);
  assert.equal(first.toString("utf8"), text.split("\n")[0] + "\n");
  assert.equal(decompressFrames(raw).toString("utf8"), text);
});

test("repairLogFraming re-frames a single-frame log without losing bytes", () => {
  const text = '{"type":"session","version":4,"id":"x","cwd":"/a"}\n{"type":"turn/start","seq":0}\n';
  const root = mkdtempSync(join(tmpdir(), "st-"));
  const path = join(root, "session.v4.jsonl.zstd");
  writeFileSync(path, compressText(text)); // legacy/broken shape: one frame with everything
  assert.equal(hasHeaderFrame(readFileSync(path)), false);
  assert.equal(repairLogFraming(path), "repaired");
  assert.equal(hasHeaderFrame(readFileSync(path)), true);
  assert.equal(decompressFrames(readFileSync(path)).toString("utf8"), text);
  assert.equal(repairLogFraming(path), "ok", "repair is idempotent");
});
