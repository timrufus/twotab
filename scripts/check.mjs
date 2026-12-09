import assert from "node:assert/strict";
import { readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const extensionRoot = path.join(root, "extension");

async function walk(directory) {
  const entries = await readdir(directory, { withFileTypes: true });
  const groups = await Promise.all(entries.map(async (entry) => {
    const filename = path.join(directory, entry.name);
    return entry.isDirectory() ? walk(filename) : [filename];
  }));
  return groups.flat();
}

async function assertExtensionFile(reference, from = extensionRoot) {
  assert.equal(typeof reference, "string", "Missing extension file reference");
  assert(reference.length > 0 && !/^[a-z]+:|^[/\\]/i.test(reference), `Non-local reference: ${reference}`);
  const filename = path.resolve(from, reference);
  const relative = path.relative(extensionRoot, filename);
  assert(relative && !relative.startsWith("..") && !path.isAbsolute(relative), `Reference outside extension/: ${reference}`);
  assert((await stat(filename)).isFile(), `Not a file: ${reference}`);
  return filename;
}

try {
  const manifest = JSON.parse(await readFile(path.join(extensionRoot, "manifest.json"), "utf8"));
  const pkg = JSON.parse(await readFile(path.join(root, "package.json"), "utf8"));
  assert.equal(manifest.manifest_version, 3);
  assert.equal(manifest.version, pkg.version, "Package and manifest versions must match");
  assert.match(manifest.version, /^\d+\.\d+\.\d+$/);
  assert(manifest.name && manifest.description, "Manifest needs a name and description");
  assert.equal(manifest.background?.type, "module");
  assert.equal(manifest.incognito, "not_allowed");
  assert.deepEqual([...manifest.permissions].sort(), ["alarms", "favicon", "offscreen", "storage", "tabs"]);
  assert.deepEqual(manifest.optional_permissions, ["downloads"]);
  assert.equal(manifest.host_permissions?.length ?? 0, 0, "Host permissions are not required");
  assert.equal(manifest.content_scripts?.length ?? 0, 0, "Content scripts are not required");
  await assertExtensionFile(manifest.background.service_worker);
  await assertExtensionFile(manifest.action?.default_popup);
  await assertExtensionFile("archive/index.html");
  await assertExtensionFile("offscreen/backup.html");
  for (const reference of Object.values(manifest.icons ?? {})) await assertExtensionFile(reference);

  const files = (await Promise.all(["extension", "scripts", "tests"].map((directory) => walk(path.join(root, directory))))).flat();
  let checkedScripts = 0;
  for (const filename of files) {
    if (/\.m?js$/.test(filename)) {
      const result = spawnSync(process.execPath, ["--check", filename], { encoding: "utf8" });
      assert.equal(result.status, 0, result.stderr || result.error?.message || `Invalid JavaScript: ${filename}`);
      checkedScripts++;
    }
    if (!filename.startsWith(extensionRoot + path.sep)) continue;
    const source = await readFile(filename, "utf8");
    if (filename.endsWith(".html")) {
      assert(!/\son\w+\s*=/i.test(source), `Inline event handler in ${filename}`);
      for (const match of source.matchAll(/<(?:script|link|img)\b[^>]*\b(?:src|href)=["']([^"']+)["'][^>]*>/gi)) {
        await assertExtensionFile(match[1], path.dirname(filename));
      }
      for (const match of source.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)) {
        assert(!match[1].trim(), `Inline script in ${filename}`);
      }
    }
    if (filename.endsWith(".css")) {
      for (const match of source.matchAll(/url\(\s*["']?([^\s"')]+)["']?\s*\)/gi)) {
        await assertExtensionFile(match[1], path.dirname(filename));
      }
    }
    if (filename.endsWith(".js")) {
      for (const match of source.matchAll(/\bimport\s+(?:[^;]*?\s+from\s+)?["']([^"']+)["']/g)) {
        await assertExtensionFile(match[1], path.dirname(filename));
      }
    }
  }
  console.log(`OK: manifest, local file references, HTML scripts and ${checkedScripts} JavaScript files.`);
} catch (error) {
  console.error(`Check failed: ${error.message}`);
  process.exitCode = 1;
}
