#!/usr/bin/env node
import { resolve } from "node:path";
import { attach, launchChrome } from "./chrome.ts";
import { sleep } from "./sleep.ts";
import { CDP_PORT, PROFILE_DIR } from "./config.ts";
import { getPlatform } from "./platforms/index.ts";
import { buildBatch, runBatch, loadBatch, listBatches, videosInDir, loggedInPlatforms, removeOnPage } from "./batch.ts";
import { pageFor, withBrowser } from "./browser.ts";
import { readComments, replyTo } from "./comments.ts";
import { tabShowing, doneSigningIn, hiddenMode, hiddenPid, keepHiddenWhileOpen, showForSignIn } from "./hidden.ts";

const log = (m: string) => console.log(`[${new Date().toLocaleTimeString()}] ${m}`);

/** First value for --name. */
function arg(name: string, fallback?: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : fallback;
}
/** Every value for a repeated --name (e.g. --video a --video b). */
function args(name: string): string[] {
  const out: string[] = [];
  process.argv.forEach((a, i) => { if (a === `--${name}` && process.argv[i + 1]) out.push(process.argv[i + 1]); });
  return out;
}
const has = (flag: string) => process.argv.includes(`--${flag}`);

async function cmdLogin(platformId: string): Promise<void> {
  const platform = getPlatform(platformId);
  await launchChrome(platform.loginUrl, undefined, { visible: true });
  const { browser, page } = await attach();
  if (await platform.isLoggedIn(page)) {
    const offScreen = !!(await hiddenPid(browser));
    await doneSigningIn(page); // nothing to sign in to: a hidden Chrome goes off screen again
    log(`${platform.id}: already logged in. Profile: ${PROFILE_DIR}`);
    if (offScreen) log(`To see its window anyway (a check the site wants from a person): node src/cli.ts show --platform ${platform.id}`);
  } else {
    if (await hiddenPid(browser)) await showForSignIn(page);
    log(`${platform.id}: log in inside the Chrome window that just opened. Waiting (up to 10 min)...`);
    const deadline = Date.now() + 10 * 60_000;
    while (Date.now() < deadline && !(await platform.isLoggedIn(page))) await sleep(2000);
    const ok = await platform.isLoggedIn(page);
    if (ok) await doneSigningIn(page);
    log(ok ? "Logged in. Session saved in the Chrome profile." : "Timed out waiting for login. Run login again when you are ready.");
    if (!ok) process.exitCode = 2;
  }
  await browser.close(); // detaches only; the Chrome window stays open
}

/** show: put a site's window on screen for a person, signed in or not: an "are you human"
 *  check, a code, a look at the account. A hidden Chrome keeps it up for 15 minutes; the
 *  first job after that takes it off screen again. */
async function cmdShow(platformId: string): Promise<void> {
  const platform = getPlatform(platformId);
  await launchChrome(platform.loginUrl, undefined, { visible: true });
  const { browser, context } = await attach();
  const page = await pageFor(context, platform.host);
  if (!platform.host.test(page.url())) await page.goto(platform.loginUrl, { waitUntil: "domcontentloaded" }).catch(() => {});
  const offScreen = !!(await hiddenPid(browser));
  await showForSignIn(page);
  log(`${platform.id}: its window is on screen.${offScreen ? " It stays up for 15 minutes; the first job after that takes it off screen again." : ""}`);
  await browser.close(); // detaches only; the Chrome window stays open
}

async function cmdStatus(platformId: string): Promise<void> {
  const platform = getPlatform(platformId);
  await launchChrome("about:blank");
  const { browser, page } = await attach();
  log(`${platform.id}: ${(await platform.isLoggedIn(page)) ? "logged in" : "NOT logged in"} (CDP :${CDP_PORT})`);
  // How this Chrome works is fixed when it starts; the switch only counts at its next start.
  const offScreen = !!(await hiddenPid(browser));
  if (offScreen) log(hiddenMode() ? "Hidden mode: this Chrome works off screen." : "Hidden mode is off, but this Chrome was started hidden and still works off screen. Quit it once, when nothing is posting, and it comes back the ordinary way.");
  else if (hiddenMode()) log("Hidden mode is on, but this Chrome was started the ordinary way. Quit it once, when nothing is posting, and it comes back hidden.");
  await browser.close();
}

/** ready: only make sure this set's Chrome is open and stays off screen, for work done by
 *  another program (Buddy's browser jobs). Opens no site. Refuses a Chrome that would show. */
async function cmdReady(): Promise<void> {
  if (!hiddenMode()) throw new Error("Hidden mode is off for this set of accounts, so its Chrome would open on screen.");
  await launchChrome("about:blank");
  const { browser } = await attach(); // opens a window off screen when there is none
  const pid = await hiddenPid(browser);
  await browser.close(); // detaches only
  if (!pid) throw new Error("This Chrome was opened the ordinary way and is still on screen. Quit it once (Cmd-Q) and try again.");
  keepHiddenWhileOpen(pid);
  log(`Ready: this Chrome is open and works off screen (process ${pid}, CDP :${CDP_PORT}).`);
}

/** window: put this set's Chrome on screen with the page it is on, opening no site, for an hour
 *  or until away. away: off screen again. For the button on Buddy's page. */
async function cmdWindow(show: boolean): Promise<void> {
  if (!hiddenMode()) throw new Error("Hidden mode is off for this set of accounts.");
  if (show) await cmdReady(); // open, and watched: it goes off screen again by itself after the hour
  const { browser, context } = await attach();
  const open = context.pages().filter((p) => !p.isClosed()), real = open.filter((p) => /^https?:/.test(p.url()));
  let page = real.at(-1) ?? open[0];
  for (const p of real) if (await tabShowing(p)) page = p; // the tab he is on, not just the newest
  if (show) await showForSignIn(page, 60 * 60_000); else await doneSigningIn(page);
  await browser.close(); // detaches only
  log(show ? "On screen for an hour, or until you put it away." : "Off screen again.");
}

/** comments: read them (one line of JSON). reply: answer one, from Northbound's own channel only. */
async function cmdComments(): Promise<void> {
  console.log(JSON.stringify(await readComments((arg("video") ?? "").split(",").filter(Boolean))));
}
async function cmdReply(): Promise<void> {
  console.log(await replyTo(arg("video") ?? "", arg("comment") ?? "", arg("text") ?? ""));
}

/** post: one or many videos → one or many platforms. Dry run unless --live. */
async function cmdPost(): Promise<void> {
  const dir = arg("dir");
  const videoPaths: string[] = [];
  if (dir) videoPaths.push(...videosInDir(dir));
  videoPaths.push(...args("video").map((v) => resolve(v)));
  if (!videoPaths.length) throw new Error("Give --dir <folder> and/or one or more --video <file>.");

  const platformArg = arg("platform");
  let platforms = platformArg ? platformArg.split(",").map((s) => s.trim()).filter(Boolean) : [];
  if (!platforms.length) {
    log("No --platform given — checking which platforms are logged in…");
    platforms = await loggedInPlatforms();
    if (!platforms.length) throw new Error("No platforms logged in. Run: node src/cli.ts login --platform tiktok");
    log(`Posting to: ${platforms.join(", ")}`);
  }

  const live = has("live");
  const deleteAfter = has("delete-after");
  if (deleteAfter && !live) throw new Error("--delete-after only makes sense with --live (a rehearsal posts nothing).");
  if (deleteAfter && (arg("caption") ?? "").trim().length < 8) throw new Error("--delete-after needs a --caption of at least 8 characters: the post is found again by its caption.");
  const spaceSec = Number(arg("space")) || 60;
  const sharedCaption = arg("caption") ?? "";

  const batch = buildBatch({
    videos: videoPaths.map((path) => ({ path })),
    platforms, live, deleteAfter, spaceSec, sharedCaption,
  });
  log(`${live ? "LIVE" : "DRY RUN"} ${batch.id}: ${videoPaths.length} video(s) × ${platforms.length} platform(s) = ${batch.items.length} posts${live ? `, ~${spaceSec}s apart` : ""}.`);
  const done = await runBatch(batch, log);
  if (done.items.some((i) => i.status === "error" || i.note?.startsWith("POSTED BUT NOT DELETED"))) process.exitCode = 1; // so callers (approve.ts) see failure
}

/** delete: take down the post with this caption on each platform. */
async function cmdDelete(): Promise<void> {
  const caption = arg("caption") ?? "";
  const platformArg = arg("platform");
  if (!caption || !platformArg) throw new Error('usage: delete --caption "the post\x27s caption" --platform tiktok,x,...');
  const ids = platformArg.split(",").map((s) => s.trim()).filter(Boolean);
  ids.forEach(getPlatform);
  await withBrowser(async (ctx) => {
    await Promise.all(ids.map(async (id) => {
      try {
        await removeOnPage(ctx, id, caption, (m) => log(`   [${id}] ${m}`));
        log(`✓ deleted on ${id}`);
      } catch (e) {
        process.exitCode = 1;
        log(`✖ ${id} — ${(e as Error).message.split("\n")[0]}`);
      }
    }));
  });
}

async function cmdBatchResume(id?: string): Promise<void> {
  if (!id) throw new Error("usage: batch:resume <id>   (see: node src/cli.ts batch:list)");
  const batch = loadBatch(id);
  const left = batch.items.filter((i) => i.status === "pending" || i.status === "error").length;
  log(`Resuming ${id}: ${left} item(s) left (${batch.live ? "LIVE" : "dry run"}).`);
  const done = await runBatch(batch, log);
  if (done.items.some((i) => i.status === "error")) process.exitCode = 1;
}

function cmdBatchList(): void {
  const bs = listBatches();
  if (!bs.length) { log("No batches yet."); return; }
  for (const b of bs) {
    const c = (s: string) => b.items.filter((i) => i.status === s).length;
    console.log(`${b.id}  ${b.live ? "LIVE" : "dry "}  ${c("done")}✓ ${c("error")}✖ ${c("pending") + c("posting")}…  (${b.items.length} posts)`);
  }
}

const [cmd, maybeId] = process.argv.slice(2);
const platformId = arg("platform", "tiktok")!.split(",")[0];
try {
  if (cmd === "login") await cmdLogin(platformId);
  else if (cmd === "status") await cmdStatus(platformId);
  else if (cmd === "ready") await cmdReady();
  else if (cmd === "window" || cmd === "away") await cmdWindow(cmd === "window");
  else if (cmd === "comments") await cmdComments();
  else if (cmd === "reply") await cmdReply();
  else if (cmd === "show") await cmdShow(platformId);
  else if (cmd === "post") await cmdPost();
  else if (cmd === "delete") await cmdDelete();
  else if (cmd === "batch:resume") await cmdBatchResume(maybeId);
  else if (cmd === "batch:list") cmdBatchList();
  else {
    console.log(`usage:
  node src/cli.ts login  [--platform tiktok|instagram|youtube]
  node src/cli.ts status [--platform tiktok]
  node src/cli.ts show   [--platform tiktok]   (put that site's window on screen)
  node src/cli.ts ready                         (only keep this set's Chrome open, off screen)
  node src/cli.ts window | away                 (put this set's hidden Chrome on screen for an hour, or off it again)
  node src/cli.ts comments --video <id,id>       (YouTube; Northbound's sets only)
  node src/cli.ts reply  --video <id> --comment <id> --text "..."
  node src/cli.ts post   --dir <folder> | --video <file> [--video <file> ...]
                         [--caption "text"] [--platform tiktok,instagram,youtube]
                         [--live] [--delete-after] [--space 60]
  node src/cli.ts delete --caption "text" --platform tiktok,x
  node src/cli.ts batch:list
  node src/cli.ts batch:resume <id>

post is a DRY RUN unless --live. --live --delete-after is a test post: it goes up, then comes straight down.
delete finds the post by the first line of its caption and removes nothing it cannot match.
Per-video caption: put "<name>.txt" next to "<name>.mp4". Otherwise --caption applies to all.`);
    process.exit(cmd ? 1 : 0);
  }
} catch (e) {
  console.error(`ERROR: ${(e as Error).message}`);
  process.exit(1);
}
