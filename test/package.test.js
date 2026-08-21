import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFile, stat } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

test("package exposes both terminal bins and no runtime dependencies", async () => {
  const pkg = JSON.parse(await readFile(resolve(root, "package.json"), "utf8"));
  assert.equal(pkg.name, "@spmos/local-proxy");
  assert.equal(pkg.bin.spm, "bin/spm.js");
  assert.equal(pkg.bin["spm-local-proxy"], "bin/spm.js");
  assert.equal(pkg.dependencies, undefined);
  assert.match(pkg.engines.node, />=22/);
});

test("bin displays blue SPM ASCII art and documents downstream model ownership", () => {
  const output = execFileSync(process.execPath, [resolve(root, "bin/spm.js"), "--help"], {
    cwd: root,
    encoding: "utf8",
  });
  assert.match(output, /\u001b\[38;2;65;145;255m/);
  assert.match(output, /██████╗/);
  assert.match(output, /never selects or rewrites a model/i);
});

test("bin source is executable in the publishable tree", async () => {
  const mode = (await stat(resolve(root, "bin/spm.js"))).mode & 0o777;
  assert.ok(mode === 0o755 || mode === 0o775, `unexpected bin mode ${mode.toString(8)}`);
});
