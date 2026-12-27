// node --test src/hidden.test.ts
// Hidden mode: the tool's Chrome works off screen so it never takes the keyboard from the
// person at the Mac. These pin the rules that don't need a Chrome: when it is on, how
// Chrome is started for it, that a sign-in keeps the window up, and that every new hidden
// page is exactly the one that was asked for.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { platform, tmpdir } from "node:os";
import { join } from "node:path";

const DIR = mkdtempSync(join(tmpdir(), "pe-hidden-"));
process.env.POSTER_APP_DIR = DIR;
delete process.env.POSTER_HIDDEN;
delete process.env.POSTER_ACCOUNT;
const { hiddenMode, hiddenPid, appBundleOf, startedForHidden, KEEP_RUNNING_FLAGS, isShowing, newHiddenPage, openPage, raise, signInOver } = await import("./hidden.ts");
const { chromeProfileName } = await import("./chrome.ts");
const { pageFor } = await import("./browser.ts");
const mac = platform() === "darwin";

test("hidden mode can be on for one set of accounts and off for the others", () => {
  mkdirSync(join(DIR, "accounts", "robot"), { recursive: true });
  writeFileSync(join(DIR, "accounts", "robot", "hidden"), "");
  const ask = (account: string, appDir = DIR) => spawnSync(process.execPath, ["-e", `import(${JSON.stringify(new URL("./hidden.ts", import.meta.url).href)}).then((m) => console.log(m.hiddenMode()))`],
    { encoding: "utf8", env: { ...process.env, POSTER_APP_DIR: appDir, POSTER_ACCOUNT: account } }).stdout.trim();
  assert.equal(ask("robot"), String(mac));
  assert.equal(ask("someone-else"), "false");
  assert.equal(ask("robot", DIR + "/"), String(mac)); // the app folder written with a slash at the end is the same folder
  assert.equal(ask("someone-else", DIR + "/"), "false");
  // The app and the server are one program for every set: they ask per Chrome folder.
  assert.equal(hiddenMode(), false);
  assert.equal(hiddenMode(join(DIR, "accounts", "robot", "chrome-profile")), mac);
  assert.equal(hiddenMode(join(DIR, "accounts", "robot", "profiles", "a-phone")), mac); // the set's phones too
  assert.equal(hiddenMode(join(DIR, "accounts", "someone-else", "chrome-profile")), false);
  assert.equal(hiddenMode(join(DIR, "profiles", "a-phone")), false);
  assert.equal(hiddenMode(join(tmpdir(), "not-the-app-folder", "chrome-profile")), false);
  rmSync(join(DIR, "accounts"), { recursive: true });
});

test("a set can name the Chrome profile it posts from; anything that is not a plain name is ignored", () => {
  const dir = join(DIR, "chrome-profile");
  assert.equal(chromeProfileName(dir), null);
  writeFileSync(join(DIR, "chrome-profile-name"), "Default\n");
  assert.equal(chromeProfileName(dir), "Default");
  writeFileSync(join(DIR, "chrome-profile-name"), "Profile 1");
  assert.equal(chromeProfileName(dir), "Profile 1");
  for (const bad of ["--headless", "../x", "a --b=c\nd", ""]) {
    writeFileSync(join(DIR, "chrome-profile-name"), bad);
    assert.equal(chromeProfileName(dir), null, bad);
  }
  // One name per Chrome folder: a set's name never reaches a phone, nor one phone's another.
  writeFileSync(join(DIR, "chrome-profile-name"), "Default");
  mkdirSync(join(DIR, "profiles"), { recursive: true });
  writeFileSync(join(DIR, "profiles", "phone-a-name"), "Profile 2");
  writeFileSync(join(DIR, "profiles", "chrome-profile-name"), "Profile 9");
  assert.equal(chromeProfileName(join(DIR, "profiles", "phone-a")), "Profile 2");
  assert.equal(chromeProfileName(join(DIR, "profiles", "phone-b")), null);
  rmSync(join(DIR, "profiles"), { recursive: true });
  rmSync(join(DIR, "chrome-profile-name"));
});

test("off unless asked for; on with the marker file or POSTER_HIDDEN=1; POSTER_HIDDEN=0 wins", () => {
  assert.equal(hiddenMode(), false);
  process.env.POSTER_HIDDEN = "1";
  assert.equal(hiddenMode(), mac);
  delete process.env.POSTER_HIDDEN;
  writeFileSync(join(DIR, "hidden"), "");
  assert.equal(hiddenMode(), mac);
  process.env.POSTER_HIDDEN = "0";
  assert.equal(hiddenMode(), false);
  delete process.env.POSTER_HIDDEN;
  rmSync(join(DIR, "hidden"));
  assert.equal(hiddenMode(), false);
});

test("the app to open is found from Chrome's program path", () => {
  assert.equal(appBundleOf("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"), "/Applications/Google Chrome.app");
  assert.equal(appBundleOf("/Users/a/Applications/Chromium.app/Contents/MacOS/Chromium"), "/Users/a/Applications/Chromium.app");
  assert.equal(appBundleOf("/Applications/Post Everywhere.app/Contents/Resources/chrome/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing"), "/Applications/Post Everywhere.app/Contents/Resources/chrome/Google Chrome for Testing.app");
  assert.equal(appBundleOf("/usr/bin/google-chrome"), null);
});

test("a Chrome started the visible way is told apart from one that keeps working off screen", () => {
  const visible = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome --remote-debugging-port=9421 --user-data-dir=/x/chrome-profile --no-first-run --start-maximized about:blank";
  assert.equal(startedForHidden(visible), false);
  assert.equal(startedForHidden(`${visible} ${KEEP_RUNNING_FLAGS.join(" ")}`), true);
});

test("hidden mode is honest about what it is: no headless, no changed browser name", () => {
  const src = readFileSync(new URL("./hidden.ts", import.meta.url), "utf8") + readFileSync(new URL("./chrome.ts", import.meta.url), "utf8");
  assert.doesNotMatch(src, /["'`]--headless/);
  assert.doesNotMatch(src, /--user-agent|setUserAgent/);
});

test("while a person signs in the window stays up, and only until the time written down", () => {
  assert.equal(isShowing(4242), false);
  writeFileSync(join(DIR, "showing-4242"), String(Date.now() + 60_000));
  assert.equal(isShowing(4242), true);
  writeFileSync(join(DIR, "showing-4242"), String(Date.now() - 1));
  assert.equal(isShowing(4242), false);
  assert.throws(() => readFileSync(join(DIR, "showing-4242")), /ENOENT/); // the old note is cleared
});

test("posting never brings Chrome forward by itself: raising and new pages go through hidden.ts", () => {
  const read = (f: string) => readFileSync(new URL(`./${f}`, import.meta.url), "utf8");
  const platforms = readdirSync(new URL("./platforms/", import.meta.url)).filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts")).map((f) => `platforms/${f}`);
  for (const f of ["batch.ts", "browser.ts", "app.ts", "chrome.ts", "server.ts", "cli.ts", ...platforms]) assert.doesNotMatch(read(f), /bringToFront|activateTarget/, f);
  for (const f of ["batch.ts", "app.ts", "chrome.ts", "server.ts", "cli.ts", ...platforms]) assert.doesNotMatch(read(f), /\.newPage\(\)/, f);
});

test("hidden mode never closes a Chrome to switch it over (another program may be posting with it)", () => {
  const src = readFileSync(new URL("./chrome.ts", import.meta.url), "utf8");
  const launch = src.slice(src.indexOf("export async function launchChrome"), src.indexOf("/** Kill only the Chrome"));
  assert.ok(launch.length > 200);
  assert.doesNotMatch(launch, /killToolChrome|pkill|\.kill\(/);
  assert.doesNotMatch(readFileSync(new URL("./hidden.ts", import.meta.url), "utf8"), /killToolChrome|pkill/);
});

/** A stand-in for Chrome: makes a page for every createTarget a little later, and a site's
 *  pop-up turns up just before it. */
function fakeChrome(opts: { failCreate?: boolean } = {}) {
  const pages: any[] = [];
  const asked: any[] = [];
  let n = 0;
  const context: any = {
    pages: () => pages,
    newPage: async () => ({ id: "ordinary", context: () => context, bringToFront: async () => { asked.push("front"); } }),
    newCDPSession: async (page: any) => ({ send: async (m: string) => { assert.equal(m, "Target.getTargetInfo"); return { targetInfo: { targetId: page.id } }; }, detach: async () => {} }),
    browser: () => browser,
  };
  const browser: any = {
    newBrowserCDPSession: async () => ({
      send: async (m: string, params: any) => {
        if (m !== "Target.createTarget") throw new Error(`unexpected ${m}`);
        asked.push(params);
        if (opts.failCreate) throw new Error("Chrome said no");
        const id = `T${++n}`;
        setTimeout(() => pages.push({ id: `popup-${id}`, context: () => context }, { id, context: () => context }), 20);
        return { targetId: id };
      },
      detach: async () => {},
    }),
  };
  return { context, pages, asked };
}

test("two hidden pages asked for together are two different pages, and never a site's pop-up", async () => {
  const { context, asked } = fakeChrome();
  const [a, b]: any[] = await Promise.all([newHiddenPage(context), newHiddenPage(context)]);
  assert.deepEqual([a.id, b.id].sort(), ["T1", "T2"]);
  for (const p of asked) assert.deepEqual({ background: p.background, newWindow: p.newWindow }, { background: true, newWindow: true });
});

test("when Chrome refuses the new window the caller gets the error, and nothing is left waiting", async () => {
  const { context } = fakeChrome({ failCreate: true });
  let stray: unknown = null;
  const onStray = (e: unknown) => { stray = e; };
  process.on("unhandledRejection", onStray);
  await assert.rejects(newHiddenPage(context), /Chrome said no/);
  await new Promise((r) => setTimeout(r, 100));
  process.off("unhandledRejection", onStray);
  assert.equal(stray, null);
});

test("a Chrome that was not started for hidden mode is used the ordinary way, even with hidden mode on", async () => {
  process.env.POSTER_HIDDEN = "1";
  try {
    const { context, asked } = fakeChrome(); // its browser can't say which process it is: not a hidden Chrome
    assert.equal(await hiddenPid(context.browser()), null);
    const page: any = await openPage(context);
    assert.equal(page.id, "ordinary");
    await raise(page);
    assert.deepEqual(asked, ["front"]); // no hidden window was made, and the page was raised as always
  } finally { delete process.env.POSTER_HIDDEN; }
});

test("a page that never answers does not hold up a new hidden page", async () => {
  const { context, pages } = fakeChrome();
  const answer = context.newCDPSession;
  context.newCDPSession = (page: any) => (page.id === "stuck" ? new Promise(() => {}) : answer(page));
  pages.push({ id: "stuck", context: () => context });
  const started = Date.now();
  const page: any = await newHiddenPage(context);
  assert.equal(page.id, "T1");
  assert.ok(Date.now() - started < 2000, `took ${Date.now() - started} ms`);
});

test("a sign-in is over when the site reads signed in after it was seen signed out", () => {
  const fresh = { seenOut: false };
  assert.equal(signInOver(fresh, false), false);
  assert.equal(signInOver(fresh, true), true);
  // Signed out when Connect was pressed: the first check that reads signed in ends it.
  assert.equal(signInOver({ seenOut: true }, true), true);
  // Connect pressed on a site that is already signed in: the person is changing the account.
  const switching = { seenOut: false };
  assert.equal(signInOver(switching, true), false);
  assert.equal(signInOver(switching, true), false);
  assert.equal(signInOver(switching, false), false);
  assert.equal(signInOver(switching, true), true);
});

/** A stand-in for a running Chrome with tabs. Its process is a small program that carries
 *  the hidden-mode switch on its command line, or does not. */
function runningChrome(tabs: { url: string; showing: boolean | "busy" }[], startedHidden = true) {
  const proc = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)", "--", ...(startedHidden ? [KEEP_RUNNING_FLAGS[0]] : [])], { stdio: "ignore" });
  const pages: any[] = [];
  const closed: string[] = [];
  const made: string[] = [];
  let n = 0;
  const context: any = {
    pages: () => pages,
    newPage: async () => { const p = tab("ordinary", "about:blank", true); pages.push(p); return p; },
    newCDPSession: async (page: any) => ({ send: async () => ({ targetInfo: { targetId: page.id } }), detach: async () => {} }),
    browser: () => browser,
  };
  const tab = (id: string, url: string, showing: boolean | "busy") => ({
    id, url: () => url, context: () => context,
    evaluate: async () => { if (showing === "busy") throw new Error("Execution context was destroyed, most likely because of a navigation"); return showing; },
    close: async () => { closed.push(id); },
  });
  for (const t of tabs) pages.push(tab(`tab${++n}`, t.url, t.showing));
  const browser: any = {
    newBrowserCDPSession: async () => ({
      send: async (m: string) => {
        if (m === "SystemInfo.getProcessInfo") return { processInfo: [{ type: "GPU", id: 1 }, { type: "browser", id: proc.pid }] };
        if (m !== "Target.createTarget") throw new Error(`unexpected ${m}`);
        const id = `new${++n}`;
        made.push(id);
        setTimeout(() => pages.push(tab(id, "about:blank", true)), 20);
        return { targetId: id };
      },
      detach: async () => {},
    }),
  };
  return { context, browser, closed, made, pid: proc.pid, stop: () => { proc.kill(); } };
}

test("how a Chrome works is read from how it was started, not from the switch", { skip: !mac }, async () => {
  const hidden = runningChrome([]);
  const ordinary = runningChrome([], false);
  try {
    assert.equal(hiddenMode(), false); // the switch is off: a Chrome that was started hidden still works hidden
    assert.equal(await hiddenPid(hidden.browser), hidden.pid);
    assert.match(((await openPage(hidden.context)) as any).id, /^new/); // its new page is a hidden window
    process.env.POSTER_HIDDEN = "1"; // the switch is on: a Chrome that was started the ordinary way stays ordinary
    assert.equal(await hiddenPid(ordinary.browser), null);
    assert.equal(((await openPage(ordinary.context)) as any).id, "ordinary");
    assert.deepEqual(ordinary.made, []);
  } finally { delete process.env.POSTER_HIDDEN; hidden.stop(); ordinary.stop(); }
});

test("a Chrome that could not say which process it is gets asked again the next time", { skip: !mac }, async () => {
  const chrome = runningChrome([]);
  try {
    const answer = chrome.browser.newBrowserCDPSession;
    let calls = 0;
    chrome.browser.newBrowserCDPSession = async () => { if (++calls === 1) throw new Error("Target closed"); return answer(); };
    assert.equal(await hiddenPid(chrome.browser), null);
    assert.equal(await hiddenPid(chrome.browser), chrome.pid);
    assert.equal(await hiddenPid(chrome.browser), chrome.pid);
    assert.equal(calls, 2); // and once it has answered, it is not asked again
  } finally { chrome.stop(); }
});

test("hidden: a tab that is busy or behind another tab is left alone and never closed; the job gets a window of its own", { skip: !mac }, async () => {
  const chrome = runningChrome([{ url: "https://www.tiktok.com/tiktokstudio/upload", showing: "busy" }, { url: "https://www.tiktok.com/@someone", showing: false }]);
  try {
    const page: any = await pageFor(chrome.context, /tiktok\.com/);
    assert.equal(page.id, "new3");
    assert.deepEqual(chrome.closed, []);
  } finally { chrome.stop(); }
});

test("hidden: of several tabs on the site, the one showing in its own window is reused", { skip: !mac }, async () => {
  const chrome = runningChrome([{ url: "https://www.tiktok.com/a", showing: false }, { url: "https://www.tiktok.com/b", showing: true }, { url: "https://www.youtube.com/", showing: true }]);
  try {
    const page: any = await pageFor(chrome.context, /tiktok\.com/);
    assert.equal(page.id, "tab2");
    assert.deepEqual([chrome.made, chrome.closed], [[], []]);
  } finally { chrome.stop(); }
});

test("an ordinary Chrome reuses the first tab on the site, as it always did", async () => {
  const chrome = runningChrome([{ url: "https://www.tiktok.com/a", showing: false }, { url: "https://www.tiktok.com/b", showing: true }], false);
  try {
    assert.equal(((await pageFor(chrome.context, /tiktok\.com/)) as any).id, "tab1");
    assert.equal(((await pageFor(chrome.context, /youtube\.com/)) as any).id, "ordinary");
    assert.deepEqual([chrome.made, chrome.closed], [[], []]);
  } finally { chrome.stop(); }
});
