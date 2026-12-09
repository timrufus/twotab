// End-to-end check of the unpacked extension in a real Brave (or another Chromium) build.
// Uses a throwaway profile, a local HTTP server for the test sites and the DevTools protocol.
// Usage: node scripts/e2e-brave.mjs [path-to-browser-binary]
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const DEFAULT_BROWSER = "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser";
const browserPath = process.argv[2] ?? process.env.TWOTAB_BROWSER ?? DEFAULT_BROWSER;
const extensionDir = fileURLToPath(new URL("../extension/", import.meta.url));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const SITE = {
  github: "http://github.test/twotab",
  yt1: "http://youtube.test/watch?v=1",
  wiki: "http://wikipedia.test/wiki/Tab",
  yt2: "http://youtube.test/watch?v=2",
  yt3: "http://youtube.test/watch?v=3",
};

// --- Local sites: every *.test host resolves to this server. ---
const server = createServer((req, res) => {
  const title = `${req.headers.host}${req.url}`.replace(/[<&]/g, "");
  res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
  res.end(`<!doctype html><title>${title}</title><p>${title}</p>`);
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const sitePort = server.address().port;

// --- Minimal DevTools protocol client over the built-in WebSocket. ---
class Cdp {
  constructor(url) {
    this.nextId = 1;
    this.pending = new Map();
    this.socket = new WebSocket(url);
    this.socket.onmessage = ({ data }) => {
      const message = JSON.parse(data);
      const waiter = this.pending.get(message.id);
      if (!waiter) return;
      this.pending.delete(message.id);
      if (message.error) waiter.reject(new Error(message.error.message));
      else waiter.resolve(message.result);
    };
    this.opened = new Promise((resolve, reject) => {
      this.socket.onopen = resolve;
      this.socket.onerror = reject;
    });
  }

  send(method, params = {}, sessionId) {
    const id = this.nextId++;
    this.socket.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    return new Promise((resolve, reject) => this.pending.set(id, { resolve, reject }));
  }

  close() {
    this.socket.close();
  }
}

class Browser {
  static async launch(profileDir) {
    const args = [
      `--user-data-dir=${profileDir}`,
      "--no-first-run",
      "--no-default-browser-check",
      "--remote-debugging-port=0",
      `--host-resolver-rules=MAP *.test 127.0.0.1:${sitePort}`,
      "--disable-features=DisableLoadExtensionCommandLineSwitch,HttpsUpgrades,BraveHttpsByDefault",
      `--load-extension=${extensionDir}`,
      "about:blank",
    ];
    const portFile = path.join(profileDir, "DevToolsActivePort");
    await rm(portFile, { force: true });
    const child = spawn(browserPath, args, { stdio: "ignore" });
    let port;
    for (let attempt = 0; attempt < 100 && !port; attempt++) {
      await sleep(200);
      port = (await readFile(portFile, "utf8").catch(() => ""))?.split("\n")[0];
    }
    assert(port, "Browser did not open a DevTools port");
    let info;
    for (let attempt = 0; attempt < 50 && !info; attempt++) {
      info = await fetch(`http://127.0.0.1:${port}/json/version`).then((r) => r.json(), () => null);
      if (!info) await sleep(200);
    }
    assert(info, `DevTools endpoint on port ${port} did not answer`);
    const { webSocketDebuggerUrl, Browser: version } = info;
    const cdp = new Cdp(webSocketDebuggerUrl);
    await cdp.opened;
    const browser = new Browser(child, cdp, version);
    browser.profileDir = profileDir;
    browser.extensionId = await browser.findExtension();
    browser.control = await browser.openPage(browser.extensionUrl("archive/index.html"), { newWindow: true });
    return browser;
  }

  constructor(child, cdp, version) {
    Object.assign(this, { child, cdp, version });
  }

  extensionUrl(file) {
    return `chrome-extension://${this.extensionId}/${file}`;
  }

  async findExtension() {
    for (let attempt = 0; attempt < 50; attempt++) {
      const { targetInfos } = await this.cdp.send("Target.getTargets");
      const worker = targetInfos.find((t) => t.type === "service_worker" && t.url.startsWith("chrome-extension://")
        && t.url.endsWith("/background/service-worker.js"));
      if (worker) return new URL(worker.url).host;
      await sleep(200);
    }
    throw new Error("Extension service worker did not start: unpacked loading may be disabled in this build");
  }

  async openPage(url, { newWindow = false } = {}) {
    const { targetId } = await this.cdp.send("Target.createTarget", { url, newWindow });
    return this.attach(targetId);
  }

  async attach(targetId, timeout) {
    const { sessionId } = await this.cdp.send("Target.attachToTarget", { targetId, flatten: true });
    const page = new Page(this.cdp, sessionId, targetId);
    await page.waitFor("document.readyState === 'complete' && typeof chrome?.runtime?.id === 'string'", timeout);
    return page;
  }

  // Runs an async function body in the control page, where chrome.* extension APIs are available.
  ext(body, arg) {
    return this.control.run(body, arg);
  }

  async close() {
    await this.cdp.send("Browser.close").catch(() => {});
    this.cdp.close();
    await new Promise((resolve) => {
      if (this.child.exitCode !== null) resolve();
      else this.child.once("exit", resolve);
    });
  }
}

class Page {
  constructor(cdp, sessionId, targetId) {
    Object.assign(this, { cdp, sessionId, targetId });
  }

  async run(body, arg) {
    const expression = `(async (arg) => { ${body} })(${JSON.stringify(arg ?? null)})`;
    const { result, exceptionDetails } = await this.cdp.send("Runtime.evaluate", {
      expression, awaitPromise: true, returnByValue: true,
    }, this.sessionId);
    if (exceptionDetails) {
      throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
    }
    return result.value;
  }

  async waitFor(condition, timeout = 15000) {
    const started = Date.now();
    while (Date.now() - started < timeout) {
      const ok = await this.run(`return Boolean(${condition});`).catch(() => false);
      if (ok) return;
      await sleep(100);
    }
    throw new Error(`Timed out waiting for: ${condition}`);
  }
}

// --- Helpers evaluated inside the extension. ---
const H = `
  const messages = await import(chrome.runtime.getURL("shared/messages.js"));
  const urls = await import(chrome.runtime.getURL("shared/urls.js"));
  const controller = await import(chrome.runtime.getURL("archive/controller.js"));
  const collections = async () => (await controller.loadArchive(chrome)).collections;
  const windowTabs = async (windowId) => (await chrome.tabs.query({ windowId }))
    .sort((a, b) => a.index - b.index)
    .map((t) => ({ url: t.url || t.pendingUrl, active: t.active, pinned: t.pinned }));
  const settle = async (windowId) => {
    for (let i = 0; i < 150; i++) {
      const tabs = await chrome.tabs.query(windowId ? { windowId } : {});
      if (tabs.every((t) => t.status === "complete" && !t.pendingUrl)) return;
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error("Tabs did not finish loading");
  };
`;

const results = [];
async function check(name, fn) {
  const started = performance.now();
  try {
    const note = await fn();
    results.push({ name, ok: true, note });
    console.log(`ok   ${name}${note ? ` — ${note}` : ""} (${Math.round(performance.now() - started)} ms)`);
  } catch (error) {
    results.push({ name, ok: false, note: error.message });
    console.log(`FAIL ${name} — ${error.stack ?? error.message}`);
  }
}

// Window A: GitHub, YouTube #1 (active, GitHub pinned), Wikipedia, YouTube #2. Window B: YouTube #3.
async function setupWindows(browser, { pinGithub = false } = {}) {
  return browser.ext(`${H}
    const a = await chrome.windows.create({ url: [arg.github, arg.yt1, arg.wiki, arg.yt2], focused: true });
    const b = await chrome.windows.create({ url: arg.yt3, focused: false });
    await settle(a.id); await settle(b.id);
    const tabs = await chrome.tabs.query({ windowId: a.id });
    const yt1 = tabs.find((t) => t.url === arg.yt1);
    if (arg.pinGithub) await chrome.tabs.update(tabs.find((t) => t.url === arg.github).id, { pinned: true });
    await chrome.tabs.update(yt1.id, { active: true });
    return { a: a.id, b: b.id, source: { windowId: a.id, tabId: yt1.id, hostname: urls.getHostname(yt1.url) } };
  `, { ...SITE, pinGithub });
}

async function sendTabs(browser, source, mode) {
  return browser.ext(`${H}
    const response = await chrome.runtime.sendMessage(messages.createRequest(messages.Command.ARCHIVE_TABS, arg.source, arg.mode));
    for (let i = 0; i < 50; i++) {
      const tabs = await chrome.tabs.query({ windowId: arg.source.windowId });
      if (tabs.every((t) => t.status === "complete")) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    return response;
  `, { source, mode });
}

const windowState = (browser, windows) => browser.ext(`${H}
  return { a: await windowTabs(arg.a), b: await windowTabs(arg.b), newest: (await collections())[0] };
`, windows);

const closeWindows = (browser, windows) => browser.ext(`
  for (const id of [arg.a, arg.b]) await chrome.windows.remove(id).catch(() => {});
`, windows);

const urlsOf = (items) => items.map((i) => i.url);

// --- Run ---
const profiles = [];
const newProfile = async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "twotab-e2e-"));
  profiles.push(dir);
  return dir;
};

let browser;
try {
  const profile = await newProfile();
  browser = await Browser.launch(profile);
  const archiveUrl = browser.extensionUrl("archive/index.html");
  console.log(`Browser: ${browser.version}; extension ${browser.extensionId}`);

  await check("opening the archive page creates no records", async () => {
    const count = await browser.ext(`${H} return (await collections()).length;`);
    assert.equal(count, 0);
  });

  await check("incognito access is not allowed", async () => {
    assert.equal(await browser.ext(`return await chrome.extension.isAllowedIncognitoAccess();`), false);
  });

  const sent = {};
  await check("send all: whole window A archived, archive shown, window B untouched", async () => {
    const windows = await setupWindows(browser, { pinGithub: true });
    const response = await sendTabs(browser, windows.source, "all");
    assert(response.ok, JSON.stringify(response));
    const state = await windowState(browser, windows);
    assert.deepEqual(urlsOf(state.newest.items), [SITE.github, SITE.yt1, SITE.wiki, SITE.yt2]);
    assert.deepEqual(state.newest.items.map((i) => i.pinned), [true, false, false, false]);
    assert.deepEqual(state.a.map((t) => t.url), [archiveUrl]);
    assert.deepEqual(state.b.map((t) => t.url), [SITE.yt3]);
    sent.all = state.newest.id;
    await closeWindows(browser, windows);
  });

  await check("send only this: only YouTube #1 archived, siblings and window B untouched", async () => {
    const windows = await setupWindows(browser);
    const response = await sendTabs(browser, windows.source, "current");
    assert(response.ok, JSON.stringify(response));
    const state = await windowState(browser, windows);
    assert.deepEqual(urlsOf(state.newest.items), [SITE.yt1]);
    assert.deepEqual(state.a.map((t) => t.url), [SITE.github, SITE.wiki, SITE.yt2, archiveUrl]);
    assert.equal(state.a.find((t) => t.url === archiveUrl).active, true);
    assert.deepEqual(state.b.map((t) => t.url), [SITE.yt3]);
    await closeWindows(browser, windows);
  });

  await check("send all except this: YouTube #1 stays active", async () => {
    const windows = await setupWindows(browser);
    const response = await sendTabs(browser, windows.source, "except-current");
    assert(response.ok, JSON.stringify(response));
    const state = await windowState(browser, windows);
    assert.deepEqual(urlsOf(state.newest.items), [SITE.github, SITE.wiki, SITE.yt2]);
    assert.deepEqual(state.a, [{ url: SITE.yt1, active: true, pinned: false }]);
    assert.deepEqual(state.b.map((t) => t.url), [SITE.yt3]);
    await closeWindows(browser, windows);
  });

  await check("send same domain: only YouTube tabs of window A, archive active", async () => {
    const windows = await setupWindows(browser);
    const response = await sendTabs(browser, windows.source, "same-domain");
    assert(response.ok, JSON.stringify(response));
    const state = await windowState(browser, windows);
    assert.deepEqual(urlsOf(state.newest.items), [SITE.yt1, SITE.yt2]);
    assert.deepEqual(state.a.map((t) => t.url), [SITE.github, SITE.wiki, archiveUrl]);
    assert.equal(state.a.find((t) => t.url === archiveUrl).active, true);
    assert.deepEqual(state.b.map((t) => t.url), [SITE.yt3]);
    await closeWindows(browser, windows);
  });

  await check("domain command is cancelled when the source tab changed domain", async () => {
    const windows = await setupWindows(browser);
    await browser.ext(`${H} await chrome.tabs.update(arg.tabId, { url: arg.url }); await settle();`,
      { tabId: windows.source.tabId, url: "http://example.test/" });
    const before = await browser.ext(`${H} return (await collections()).length;`);
    const response = await sendTabs(browser, windows.source, "same-domain");
    assert.equal(response.ok, false);
    const state = await windowState(browser, windows);
    assert.equal(state.a.length, 4);
    assert.equal(await browser.ext(`${H} return (await collections()).length;`), before);
    await closeWindows(browser, windows);
    return response.error.message;
  });

  await check("a new window with no suitable tabs creates no collection", async () => {
    const result = await browser.ext(`${H}
      const w = await chrome.windows.create({ url: "about:blank" });
      const [tab] = await chrome.tabs.query({ windowId: w.id });
      const before = (await collections()).length;
      const source = { windowId: w.id, tabId: tab.id, hostname: null };
      const response = await chrome.runtime.sendMessage(messages.createRequest(messages.Command.ARCHIVE_TABS, source, "all"));
      const after = (await collections()).length;
      await chrome.windows.remove(w.id);
      return { response, before, after };
    `);
    assert.equal(result.after, result.before);
    return result.response.ok ? JSON.stringify(result.response.data) : result.response.error.message;
  });

  await browser.close();

  browser = await Browser.launch(profile);
  await check("collections survive a browser restart; restoring returns pinned state", async () => {
    const result = await browser.ext(`${H}
      const list = await collections();
      const restored = await controller.restore(chrome, arg.id);
      const current = await chrome.tabs.getCurrent();
      await settle(current.windowId);
      return { count: list.length, restored, tabs: await windowTabs(current.windowId) };
    `, { id: sent.all });
    assert.equal(result.count, 3);
    const opened = result.tabs.filter((t) => t.url !== archiveUrl);
    assert.deepEqual(opened.map((t) => t.url), [SITE.github, SITE.yt1, SITE.wiki, SITE.yt2]);
    assert.deepEqual(opened.map((t) => t.pinned), [true, false, false, false]);
    assert.equal(result.tabs.find((t) => t.url === archiveUrl).active, true, "Archive stays active");
    await browser.ext(`${H}
      const current = await chrome.tabs.getCurrent();
      const others = (await chrome.tabs.query({ windowId: current.windowId })).filter((t) => t.id !== current.id);
      await chrome.tabs.remove(others.map((t) => t.id));
    `);
  });

  await check("a second 'open collection' while the first runs is rejected", async () => {
    const result = await browser.ext(`${H}
      const settled = await Promise.allSettled([controller.restore(chrome, arg.id), controller.restore(chrome, arg.id)]);
      const current = await chrome.tabs.getCurrent();
      const others = (await chrome.tabs.query({ windowId: current.windowId })).filter((t) => t.id !== current.id);
      await settle(current.windowId);
      await chrome.tabs.remove(others.map((t) => t.id));
      return { statuses: settled.map((s) => s.status), opened: others.length, reason: settled[1].reason?.message };
    `, { id: sent.all });
    assert.deepEqual(result.statuses, ["fulfilled", "rejected"]);
    assert.equal(result.opened, 4);
    return result.reason;
  });

  await check("two archive pages delete different links of one collection at once", async () => {
    const second = await browser.openPage(archiveUrl);
    const ids = await browser.ext(`${H} return (await collections()).find((c) => c.id === arg).items.map((i) => i.id);`, sent.all);
    await Promise.all([
      browser.ext(`${H} await controller.deleteEntry(chrome, arg.c, arg.i);`, { c: sent.all, i: ids[0] }),
      second.run(`${H} await controller.deleteEntry(chrome, arg.c, arg.i);`, { c: sent.all, i: ids[2] }),
    ]);
    const left = await browser.ext(`${H} return (await collections()).find((c) => c.id === arg).items.map((i) => i.id);`, sent.all);
    assert.deepEqual(left, [ids[1], ids[3]]);
    // Both pages re-render from storage changes.
    await second.waitFor(`document.querySelectorAll('[data-collection-id="${sent.all}"] li.link').length === 2`);
    await browser.cdp.send("Target.closeTarget", { targetId: second.targetId });
  });

  let backupText;
  await check("export, import into a clean profile, repeated import adds nothing", async () => {
    const backup = await browser.ext(`${H} return await controller.exportArchive(chrome);`);
    backupText = JSON.stringify(backup);
    await browser.close();
    browser = await Browser.launch(await newProfile());
    const first = await browser.ext(`${H} return await controller.importBackup(chrome, arg, crypto.randomUUID());`, backupText);
    const again = await browser.ext(`${H} return await controller.importBackup(chrome, arg, crypto.randomUUID());`, backupText);
    const exported = await browser.ext(`${H} return await controller.exportArchive(chrome);`);
    assert.deepEqual(exported.collections, backup.collections);
    return `first ${JSON.stringify(first)}; repeat ${JSON.stringify(again)}`;
  });

  await check("OneTab text import", async () => {
    const text = `${SITE.github} | GitHub\n${SITE.wiki} | Wiki\n\n${SITE.yt3} | YouTube`;
    const before = await browser.ext(`${H} return (await collections()).length;`);
    await browser.ext(`${H} return await controller.importOneTab(chrome, arg, crypto.randomUUID());`, text);
    const list = await browser.ext(`${H} return await collections();`);
    assert.equal(list.length, before + 2);
    assert.deepEqual(urlsOf(list[0].items), [SITE.github, SITE.wiki]);
  });

  // chrome.runtime.reload() of a command-line-loaded extension is unreliable under automation in
  // Brave 158, so an update is modelled as a restart that loads the same directory into the same
  // profile. The "Reload" button on brave://extensions remains a manual check.
  await check("loading the same extension directory again keeps the archive", async () => {
    const before = await browser.ext(`${H} return (await collections()).map((c) => c.id);`);
    const { profileDir, extensionId } = browser;
    await browser.close();
    browser = await Browser.launch(profileDir);
    assert.equal(browser.extensionId, extensionId);
    const after = await browser.ext(`${H} return (await collections()).map((c) => c.id);`);
    assert.deepEqual(after, before);
    const exported = await browser.ext(`${H} return (await controller.exportArchive(chrome)).collections.length;`);
    assert.equal(exported, before.length, "Worker answers after the update");
  });

  await check("archive with 10 000 links: load, scroll, delete, export, import", async () => {
    const big = {
      format: "twotab-archive",
      schemaVersion: 1,
      exportedAt: new Date().toISOString(),
      collections: Array.from({ length: 100 }, (_, c) => ({
        id: `big-${c}`,
        createdAt: Date.UTC(2026, 0, 1, 0, c),
        items: Array.from({ length: 100 }, (_, i) => ({
          id: `big-${c}-${i}`,
          title: `Page ${c}-${i} with a sufficiently long title for testing`,
          url: `https://site${c % 37}.test/path/${c}/${i}?q=${"x".repeat(40)}`,
          pinned: i === 0,
        })),
      })),
    };
    const fresh = await newProfile();
    await browser.close();
    browser = await Browser.launch(fresh);
    const t0 = performance.now();
    await browser.ext(`${H} return await controller.importBackup(chrome, arg, crypto.randomUUID());`, JSON.stringify(big));
    const importMs = Math.round(performance.now() - t0);
    const usage = await browser.ext(`${H} return await controller.storageUsage(chrome);`);

    const loadStart = performance.now();
    const page = await browser.openPage(browser.extensionUrl("archive/index.html"));
    await page.waitFor("document.querySelectorAll('li.link').length === 10000", 60000);
    const loadMs = Math.round(performance.now() - loadStart);

    const scroll = await page.run(`
      const gaps = [];
      let last = performance.now();
      const step = document.documentElement.scrollHeight / 20;
      for (let i = 1; i <= 20; i++) {
        window.scrollTo(0, step * i);
        await new Promise((r) => requestAnimationFrame(r));
        const now = performance.now(); gaps.push(now - last); last = now;
      }
      return Math.round(Math.max(...gaps));
    `);

    const deleteStart = performance.now();
    await page.run(`${H} await controller.deleteEntry(chrome, "big-50", "big-50-5");`);
    await page.waitFor("document.querySelectorAll('li.link').length === 9999", 60000);
    const deleteMs = Math.round(performance.now() - deleteStart);

    const exportStart = performance.now();
    const exported = await page.run(`${H} return (await controller.exportArchive(chrome)).collections.reduce((n, c) => n + c.items.length, 0);`);
    const exportMs = Math.round(performance.now() - exportStart);
    assert.equal(exported, 9999);

    assert(loadMs < 10000, `Archive page took ${loadMs} ms`);
    assert(scroll < 1000, `Scroll frame took ${scroll} ms`);
    return `import ${importMs} ms, page load ${loadMs} ms, worst scroll frame ${scroll} ms, `
      + `delete+re-render ${deleteMs} ms, export ${exportMs} ms, storage ${Math.round(usage.used / 1024)} KiB`;
  });
} finally {
  await browser?.close().catch(() => {});
  server.close();
  for (const dir of profiles) await rm(dir, { recursive: true, force: true }).catch(() => {});
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
process.exitCode = failed.length ? 1 : 0;
