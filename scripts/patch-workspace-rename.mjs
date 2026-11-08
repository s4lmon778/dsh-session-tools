#!/usr/bin/env node
/**
 * Apply (or re-apply) the Workspace rename-dialog patch by hand.
 *
 *   node scripts/patch-workspace-rename.mjs            # patch the installed bundle
 *   node scripts/patch-workspace-rename.mjs --dry-run  # print the result, touch nothing
 *   DSH_WORKSPACE_CLIENT=/path/to/client.js node scripts/patch-workspace-rename.mjs
 */
import { patchWorkspaceRename } from "../lib/workspace-rename-patch.js";

const dryRun = process.argv.includes("--dry-run");
const result = patchWorkspaceRename({ dryRun });

if (!result.ok) {
  console.error(`patch failed (${result.status}): ${result.error ?? ""}`);
  process.exit(1);
}

if (result.status === "already") {
  console.log(`already patched: ${result.path}`);
} else if (result.status === "dry-run") {
  new Function(result.source);
  console.log(`dry run ok: ${result.path} (${result.source.length} chars, syntax valid)`);
} else {
  console.log(`patched: ${result.path} — restart the Harness to serve it`);
}
