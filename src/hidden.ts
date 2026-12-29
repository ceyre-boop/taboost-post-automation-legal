import { spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { platform } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import type { Browser, BrowserContext, Page } from "playwright-core";
import { PROFILE_DIR, ROOT_DIR } from "./config.ts";
import { sleep } from "./sleep.ts";

/** Hidden mode (Mac only): the tool's Chrome does its work out of sight and never takes the
 *  keyboard from the person working at the Mac. It is still the same real Chrome, with real
 *  windows, on the same profile. The windows are only never on screen. It is not headless:
 *  a headless Chrome tells every site that it is one, and this tool does not pretend to be
 *  something else.
 *
 *  On: a file called "hidden" in the folder of one set of accounts (that set and its phones
 *  only) or in the app folder (every set on this Mac), or POSTER_HIDDEN=1 (POSTER_HIDDEN=0:
 *  off). The switch decides how a Chrome is STARTED. A Chrome that is already running goes
 *  on the way it was started until it is quit, whatever the switch says now (hiddenPid).
 *  Signing in still shows the window: that is the one time a person has to see it. So does
 *  `node src/cli.ts show --platform x`, for a site that is signed in but wants something
 *  from a person (an "are you human" check, a code).
 *
 *  Not covered: the phone's sign-in view (remote-view.ts) brings a page forward on purpose,
 *  hidden or not. And the phone remote (remote.ts) tells the person to use "the Chrome
 *  window that opened": true when it starts that Chrome, not when the Chrome was already
 *  running hidden (Connect on the page shows it).
 *
 *  Measured 2026-12-27 (Chrome 159): three things bring Chrome to the front, and hidden mode
 *  uses none of them: Chrome's own start-up window, a tab opened the default way, and
 *  bringToFront / activateTarget. A window opened in the background lands behind every other
 *  window. Hiding the app then takes it off screen, and its pages keep running at full speed
 *  (60 frames a second, typing, clicks, uploads, screenshots) as long as Chrome was started
 *  with KEEP_RUNNING_FLAGS. A pop-up that a site opens by itself does come forward; the
 *  watcher hides it again within about 0.1 s and the keyboard goes back to where it was. */
export function hiddenMode(dir: string = PROFILE_DIR): boolean {
  if (platform() !== "darwin") return false;
  const env = process.env.POSTER_HIDDEN;
  if (env === "0") return false;
  if (env === "1") return true;
  // The app folder, and every folder between it and this Chrome's own folder.
  const root = resolve(ROOT_DIR);
  const folders = [root];
  for (let at = dirname(resolve(dir)); at.startsWith(root + sep); at = dirname(at)) folders.push(at);
  return folders.some((f) => existsSync(join(f, "hidden")));
}

/** Without these Chrome slows the pages of a window that is not on screen to a crawl.
 *  They change nothing while the window is showing. */
export const KEEP_RUNNING_FLAGS = [
  "--disable-backgrounding-occluded-windows",
  "--disable-renderer-backgrounding",
  "--disable-background-timer-throttling",
];

/** Was the Chrome with this command line started so that it keeps working off screen? */
export const startedForHidden = (commandLine: string): boolean => commandLine.includes(KEEP_RUNNING_FLAGS[0]);

/** "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" -> "/Applications/Google Chrome.app".
 *  The app that directly holds the program: a Chrome packed inside another app gives the
 *  Chrome inside, never the app around it. */
export const appBundleOf = (bin: string): string | null => bin.match(/^(.*\.app)\/Contents\/MacOS\/[^/]+$/)?.[1] ?? null;

/** Start Chrome without it ever coming forward. `open -g -j` starts an app in the background
 *  and hidden, -n makes it its own Chrome next to the person's, and --no-startup-window stops
 *  Chrome opening a window of its own. False when it could not be started this way. */
export function openHidden(bin: string, args: string[]): boolean {
  const app = appBundleOf(bin);
  if (!app) return false;
  return spawnSync("open", ["-g", "-j", "-n", "-a", app, "--args", ...args, "--no-startup-window"]).status === 0;
}

const jxa = (src: string, ...argv: string[]) => spawnSync("osascript", ["-l", "JavaScript", "-e", src, ...argv], { encoding: "utf8" });

/** The process id of the Chrome this connection talks to, asked from Chrome itself. */
export async function browserPid(browser: Browser): Promise<number | null> {
  try {
    const s = await browser.newBrowserCDPSession();
    const { processInfo } = await s.send("SystemInfo.getProcessInfo");
    await s.detach().catch(() => {});
    return processInfo.find((p) => p.type === "browser")?.id ?? null;
  } catch { return null; }
}

/** The process id of this Chrome when it works hidden, null when it works the ordinary way.
 *  Decided by how that Chrome was started and by nothing else: a Chrome started the ordinary
 *  way stops its pages when it is hidden, and a Chrome started hidden has no window a person
 *  ever saw. So each goes on the way it was started until its next start, in every program
 *  that uses it. It is never closed to switch it over: another program may be posting with it. */
const hiddenPids = new WeakMap<Browser, Promise<number | null>>();
export function hiddenPid(browser: Browser | null): Promise<number | null> {
  if (!browser || platform() !== "darwin") return Promise.resolve(null);
  let found = hiddenPids.get(browser);
  if (!found) {
    found = (async () => {
      const pid = await browserPid(browser);
      const cmd = pid ? (spawnSync("ps", ["-ww", "-o", "command=", "-p", String(pid)], { encoding: "utf8" }).stdout ?? "").trim() : "";
      // Could not ask this time: ask again at the next call, and work the ordinary way for now.
      if (!cmd) { hiddenPids.delete(browser); return null; }
      return startedForHidden(cmd) ? pid : null;
    })();
    hiddenPids.set(browser, found);
  }
  return found;
}

/** While a person is signing in, the window stays up. A small file says until when, so a
 *  post started by another program in those minutes does not hide the window under them. */
const SIGN_IN_MS = 15 * 60_000;
const showingFile = (pid: number) => join(ROOT_DIR, `showing-${pid}`);
/** This Chrome's window is meant to be seen for the next minutes: nothing hides it. */
export function keepShowing(pid: number, ms = SIGN_IN_MS): void {
  try { writeFileSync(showingFile(pid), String(Date.now() + ms)); } catch { /* it is hidden at the next job, no worse */ }
}
export function isShowing(pid: number): boolean {
  try {
    if (Number(readFileSync(showingFile(pid), "utf8")) > Date.now()) return true;
    rmSync(showingFile(pid), { force: true });
  } catch { /* no file: not showing */ }
  return false;
}

export function hideApp(pid: number): void {
  jxa(`ObjC.import('AppKit'); const a = $.NSRunningApplication.runningApplicationWithProcessIdentifier(${pid}); if (!a.isNil()) a.hide;`);
}

/** Hides this Chrome again the moment anything shows it, for as long as a job runs. Leaves
 *  the window alone while a person signs in (until the time in the showing file), and stops
 *  by itself when the job's program or that Chrome is gone. */
const WATCHER = `
ObjC.import('AppKit');
function run(argv) {
  const pid = Number(argv[0]), parent = Number(argv[1]), showing = argv[2];
  for (;;) {
    const a = $.NSRunningApplication.runningApplicationWithProcessIdentifier(pid);
    if (a.isNil() || $.kill(parent, 0) !== 0) return;
    if (!a.hidden) {
      const until = $.NSString.stringWithContentsOfFileEncodingError(showing, $.NSUTF8StringEncoding, null);
      if (until.isNil() || !(Number(until.js) > Date.now())) a.hide;
    }
    $.NSRunLoop.currentRunLoop.runUntilDate($.NSDate.dateWithTimeIntervalSinceNow(0.05));
  }
}
ObjC.bindFunction('kill', ['int', ['int', 'int']]);
`;
export function keepHidden(pid: number): () => void {
  const child = spawn("osascript", ["-l", "JavaScript", "-e", WATCHER, String(pid), String(process.pid), showingFile(pid)], { stdio: "ignore" });
  child.on("error", () => {}); // no osascript: the job still runs, a pop-up just stays up
  child.unref();
  return () => { child.kill(); };
}

/** The same watcher for work that is not done by this tool (Buddy's browser jobs, through
 *  the Claude extension): it runs for as long as this Chrome is open, not for one job, and
 *  there is only ever one per Chrome. */
export function keepHiddenWhileOpen(pid: number): void {
  const file = join(ROOT_DIR, `watching-${pid}`);
  try {
    const old = Number(readFileSync(file, "utf8"));
    const cmd = old > 0 ? spawnSync("ps", ["-ww", "-o", "command=", "-p", String(old)], { encoding: "utf8" }).stdout ?? "" : "";
    if (cmd.includes("osascript") && cmd.includes(` ${pid} `)) return;
  } catch { /* none yet */ }
  const child = spawn("osascript", ["-l", "JavaScript", "-e", WATCHER, String(pid), String(pid), showingFile(pid)], { stdio: "ignore", detached: true });
  child.on("error", () => {});
  child.unref();
  if (child.pid) writeFileSync(file, String(child.pid));
}

/** A page that does not answer (crashed, stuck, just closing) is not waited for. */
const within = <T>(ms: number, work: Promise<T>, late: T): Promise<T> => {
  let timer: NodeJS.Timeout;
  return Promise.race([work, new Promise<T>((done) => { timer = setTimeout(() => done(late), ms); })]).finally(() => clearTimeout(timer));
};

/** Chrome's own name for a page. Asked once per page, however often it is needed; null
 *  from a page that is just closing (it may be asked again). */
const targetIds = new WeakMap<Page, Promise<string | null>>();
function targetIdOf(page: Page): Promise<string | null> {
  let ask = targetIds.get(page);
  if (!ask) {
    ask = (async () => {
      const s = await page.context().newCDPSession(page);
      const { targetInfo } = await s.send("Target.getTargetInfo");
      await s.detach().catch(() => {});
      return targetInfo.targetId as string | null;
    })().catch(() => { targetIds.delete(page); return null; });
    targetIds.set(page, ask);
  }
  return ask;
}

/** A new page that never comes forward: a window of its own, opened in the background and
 *  parked at the edge of the screen. Its own window, because a tab behind another tab is
 *  slowed down by Chrome and can only be raised by bringing Chrome forward.
 *  `pid` is the Chrome to put away again afterwards (a new window un-hides the app). */
export async function newHiddenPage(context: BrowserContext, pid: number | null = null): Promise<Page> {
  const browser = context.browser();
  if (!browser) return context.newPage();
  const cdp = await browser.newBrowserCDPSession();
  try {
    const { targetId } = await cdp.send("Target.createTarget", { url: "about:blank", background: true, newWindow: true, left: -6000, top: 6000 });
    // Exactly the page that was just made, by Chrome's own name for it. Two posts that start
    // together each get their own, and a pop-up from a site is never mistaken for it.
    // Every page is asked at the same moment and none is waited for: one that never answers
    // costs a quarter of a second, not the job.
    const until = Date.now() + 15_000;
    for (;;) {
      const pages = context.pages();
      const page = pages[(await Promise.all(pages.map((p) => within(250, targetIdOf(p), null)))).indexOf(targetId)];
      if (page) {
        if (pid && !isShowing(pid)) hideApp(pid);
        return page;
      }
      if (Date.now() > until) {
        await cdp.send("Target.closeTarget", { targetId }).catch(() => {}); // only the blank window made above
        throw new Error("Chrome made a new window, but it never showed up.");
      }
      await sleep(50);
    }
  } finally { await cdp.detach().catch(() => {}); }
}

/** A new page: hidden when this Chrome works hidden, the ordinary way otherwise. */
export async function openPage(context: BrowserContext): Promise<Page> {
  const pid = await hiddenPid(context.browser());
  return pid ? newHiddenPage(context, pid) : context.newPage();
}

/** Is this tab the one showing in its window? (A tab behind another tab is not, and a page
 *  that cannot say, because it is loading or stuck, counts as not.) */
export const tabShowing = (page: Page): Promise<boolean> => within(3000, page.evaluate(() => document.visibilityState === "visible").catch(() => false), false);

/** Bring a page forward. A hidden Chrome never does: every page already has its own window. */
export async function raise(page: Page): Promise<void> {
  if (!(await hiddenPid(page.context().browser()))) await page.bringToFront();
}

/** Signing in, or a check a site wants from a person: put this page's window on screen, in
 *  front, and keep it there for a while. */
export async function showForSignIn(page: Page, ms = SIGN_IN_MS): Promise<void> {
  const pid = await hiddenPid(page.context().browser());
  if (pid) {
    keepShowing(pid, ms);
    jxa(`ObjC.import('AppKit'); const a = $.NSRunningApplication.runningApplicationWithProcessIdentifier(${pid}); if (!a.isNil()) { a.unhide; a.activateWithOptions(2); }`);
    const s = await page.context().newCDPSession(page);
    const { windowId } = await s.send("Browser.getWindowForTarget");
    await s.send("Browser.setWindowBounds", { windowId, bounds: { left: 80, top: 60, windowState: "normal" } }).catch(() => {});
    await s.detach().catch(() => {});
  }
  await page.bringToFront();
}

/** A person pressed Connect on a site, and a check now reads it as signed in or not: is the
 *  sign-in over? Not while it was never seen signed OUT since then: someone who presses
 *  Connect on a site that is already signed in wants to change the account, and the window
 *  must not vanish under them at the next check. */
export function signInOver(waiting: { seenOut: boolean }, loggedIn: boolean): boolean {
  if (!loggedIn) waiting.seenOut = true;
  return loggedIn && waiting.seenOut;
}

/** Signed in: the window goes away again and the next jobs are hidden as before. */
export async function doneSigningIn(page: Page): Promise<void> {
  const pid = await hiddenPid(page.context().browser());
  if (!pid) return;
  rmSync(showingFile(pid), { force: true });
  hideApp(pid);
}
