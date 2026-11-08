#!/usr/bin/env node
/**
 * Re-frame session logs whose first Zstandard frame is not exactly the header
 * line. The backend decompresses that first frame alone (`assertZstdHeaderFrame`)
 * and treats anything else as a corrupt artifact, which drops the Session from
 * every list while its registry membership still stands — the "moved session
 * vanished" failure mode.
 *
 *   node scripts/repair-session-logs.mjs            # repair the current DSH home
 *   DSH_HOME=/path/to/home node scripts/repair-session-logs.mjs
 *   node scripts/repair-session-logs.mjs --dry-run  # report only
 */
import { readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { hasHeaderFrame, repairLogFraming } from "../lib/paths.js";
import { readFileSync } from "node:fs";

const dryRun = process.argv.includes("--dry-run");
const home = process.env.DSH_HOME || join(homedir(), ".dsh");
const root = join(home, "sessions");

let scanned = 0;
const broken = [];
for (const project of readdirSync(root, { withFileTypes: true })) {
  if (!project.isDirectory()) continue;
  for (const entry of readdirSync(join(root, project.name), { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const dir = join(root, project.name, entry.name);
    const log = readdirSync(dir).find((name) => name.endsWith(".jsonl.zstd"));
    if (log === undefined) continue;
    scanned += 1;
    const path = join(dir, log);
    if (hasHeaderFrame(readFileSync(path))) continue;
    broken.push(entry.name);
    if (!dryRun) repairLogFraming(path);
  }
}

console.log(`scanned ${scanned} logs under ${root}`);
if (broken.length === 0) {
  console.log("all header frames are well-formed");
} else {
  console.log(`${dryRun ? "needs repair" : "repaired"}: ${broken.join(", ")}`);
}
