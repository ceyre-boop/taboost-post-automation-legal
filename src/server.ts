import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { readFileSync, writeFileSync, mkdirSync, existsSync, readdirSync, rmSync, statSync, renameSync } from "node:fs";
import { join, dirname, extname, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { KeyLimiter, RateLimiter, clientOf, envInt, safeEqual } from "./guard.ts";
import { freeBytes, looksLikeVideo, readMultipart, UploadRefused, type Parsed } from "./multipart.ts";
import { recentlySent, roomToday, maxPostsPerDay } from "./limits.ts";
import { APP_DIR, CDP_PORT, accountProfile, defaultProfile, type Profile } from "./config.ts";
import { getDevice, createDevice, findDeviceByName, profileOf, type Device } from "./devices.ts";
import { openView, getView, closeView } from "./remote-view.ts";
import { withBrowser, pageFor } from "./browser.ts";
import { doneSigningIn, openPage, raise, showForSignIn, signInOver } from "./hidden.ts";
import { PLATFORMS, getPlatform } from "./platforms/index.ts";
import { buildBatch, finishedVideos, recoverLatestBatch, runBatch as runBatchEngine, saveBatch, type Batch } from "./batch.ts";
import { connectionView, disconnectProvider, finishConnect, PROVIDERS, startConnect, tokensFor } from "./official/oauth.ts";
import { chooseIdentity, connectionFor, MAC, PROVIDER_OF, targetFor, type Provider } from "./official/connections.ts";
import { instagramSongs } from "./official/meta.ts";
import { hasOfficial } from "./official/post.ts";
import type { Song } from "./official/types.ts";
import { withSongCredit } from "./platforms/caption.ts";
import { FLAVOR } from "./flavor.ts";
import { autoTick, makerRoute, markSetConnected, planTick } from "./maker/routes.ts";
import { listMade, saveMade } from "./maker/store.ts";
import { openHistory, recordPost, setHistoryAccount } from "./history.ts";
import { APP_NAME, APP_PLATFORMS, addSet, allSets, appPlatformIds, isAppPlatform, cleanSpace, disconnect, displayName, explain, readSettings, uploadName, writeSettings } from "./app.ts";

const UPLOADS = join(APP_DIR, "uploads");

// Dashboard HTML: the packaged app points POSTER_DASHBOARD_HTML at its bundled copy;
// the CLI resolves it next to the source tree.
let HTML_CACHE: Buffer | null = null;
function dashboardHtml(): Buffer {
  if (HTML_CACHE) return HTML_CACHE;
  const packaged = process.env.POSTER_DASHBOARD_HTML;
  const p = packaged || join(dirname(fileURLToPath(import.meta.url)), "..", "dashboard", "index.html");
  const html = readFileSync(p);
  if (packaged) HTML_CACHE = html; // from source, read fresh each time so an edit shows on refresh
  return html;
}

// Phone-first upload page (served at /m). Honors POSTER_MOBILE_HTML for the packaged app.
let MOBILE_CACHE: Buffer | null = null;
function mobileHtml(): Buffer {
  if (MOBILE_CACHE) return MOBILE_CACHE;
  const p = process.env.POSTER_MOBILE_HTML
    || join(dirname(fileURLToPath(import.meta.url)), "..", "mobile", "index.html");
  MOBILE_CACHE = readFileSync(p);
  return MOBILE_CACHE;
}

// When ACCESS_TOKEN is set (remote mode, reachable off-box), every /m and /api request
// must carry it — otherwise anyone with the public URL could post to the signed-in
// accounts. The dashboard on localhost runs with no token, so nothing changes there.
let ACCESS_TOKEN = process.env.POSTER_ACCESS_TOKEN || "";
function authorized(req: IncomingMessage, url: URL): boolean {
  if (!ACCESS_TOKEN) return true;
  const given = url.searchParams.get("k") || (req.headers["x-poster-key"] as string) || "";
  return safeEqual(given, ACCESS_TOKEN);
}
/** Wrong-key guesses are counted per client; too many locks that client out (even a right guess). */
const keyLimiter = new KeyLimiter();
const requestLimiter = new RateLimiter();

interface Job {
  id: string;
  status: "running" | "done";
  log: string[];
  results: Record<string, "posted" | "dry-run" | string>;
}
const jobs = new Map<string, Job>();

/** The phone's device (from the x-poster-device header or ?d=), if it has one. */
function deviceFor(req: IncomingMessage, url: URL): Device | null {
  return getDevice((req.headers["x-poster-device"] as string) || url.searchParams.get("d"));
}
/** A phone with a device id posts from ITS profile. An id we don't know is refused
 *  rather than silently falling back to the default profile's accounts. */
function profileFor(req: IncomingMessage, url: URL): Profile {
  const raw = (req.headers["x-poster-device"] as string) || url.searchParams.get("d");
  // On this computer: whichever set of accounts the person has switched to.
  if (!raw) return accountProfile(readSettings().activeSet);
  const d = getDevice(raw);
  if (!d) throw new Error("This phone isn't registered any more. Reopen the link and enter your name.");
  return profileOf(d);
}

/** Whose official connections a request uses: the phone's own, or the Mac's. */
function deviceKey(req: IncomingMessage, url: URL): string { return deviceFor(req, url)?.id ?? MAC; }
/** The client copy of the app has no official sign-in (it would need Northbound's own app keys). */
const OFFICIAL = FLAVOR !== "client";
const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!));
const parse = <T>(v: FormDataEntryValue | null, fallback: T): T => { if (typeof v !== "string" || !v.trim()) return fallback; try { return JSON.parse(v) as T; } catch { return fallback; } };

/** The page Safari shows after a platform sends her back: connected, or why not. No key needed: the
 *  signed one-time state is the proof, and nothing here reveals or changes anything without it. */
async function finishPage(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
  let title = "Connected", body = "";
  if (!OFFICIAL) { title = "Not available"; body = "This copy of the app doesn't connect accounts this way."; }
  else if (url.searchParams.get("error")) { title = "Not connected"; body = `The platform said: ${url.searchParams.get("error_description") || url.searchParams.get("error")}. Go back to the poster and tap Connect to try again.`; }
  else {
    try {
      const r = await finishConnect(String(url.searchParams.get("code") ?? ""), String(url.searchParams.get("state") ?? ""), String(req.headers.host ?? ""));
      body = `${PROVIDERS[r.provider].label} is connected as ${r.account}. Close this tab and go back to the poster: it has already updated.`;
    } catch (e) { title = "Not connected"; body = `${(e as Error).message} Go back to the poster and tap Connect to try again.`; }
  }
  res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'", ...SECURITY_HEADERS });
  res.end(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title><body style="font:17px/1.5 -apple-system,sans-serif;background:#0d1117;color:#e9ecf2;padding:40px 22px;max-width:520px;margin:auto"><h1 style="font-size:24px">${title === "Connected" ? "✓ " : ""}${esc(title)}</h1><p>${esc(body)}</p></body>`);
}

/** Set of accounts -> the site a person is signing in to. A hidden Chrome shows its window
 *  until that sign-in is over (signInOver in hidden.ts). */
const signingIn = new Map<string, { id: string; seenOut: boolean }>();

async function status(profile: Profile = defaultProfile) {
  return withBrowser(async (ctx) => {
    const out: Record<string, { label: string; loggedIn: boolean; verified: boolean; postsUrl: string }> = {};
    // Only the platforms the app offers, in the order it shows them.
    for (const id of appPlatformIds()) {
      const p = PLATFORMS[id];
      const page = ctx.pages()[0] ?? (await openPage(ctx));
      out[p.id] = { label: p.label, loggedIn: await p.isLoggedIn(page).catch(() => false), verified: p.verified ?? false, postsUrl: APP_PLATFORMS[id].postsUrl };
    }
    const waiting = signingIn.get(profile.dir);
    if (waiting && signInOver(waiting, !!out[waiting.id]?.loggedIn)) {
      signingIn.delete(profile.dir);
      const page = ctx.pages()[0];
      if (page) await doneSigningIn(page).catch(() => {});
    }
    return out;
  }, "about:blank", profile);
}

/** Checking the accounts attaches to Chrome. A flood of checks would queue a hundred attaches, so
 *  checks for one profile share one run, and an answer under 5 seconds old is reused. */
const statusRuns = new Map<string, { at: number; run: Promise<Awaited<ReturnType<typeof status>>> }>();
function statusOnce(profile: Profile) {
  const have = statusRuns.get(profile.dir);
  if (have && (Date.now() - have.at < 3000)) return have.run;
  const run = status(profile);
  const entry = { at: Date.now(), run };
  statusRuns.set(profile.dir, entry);
  run.catch(() => { if (statusRuns.get(profile.dir) === entry) statusRuns.delete(profile.dir); });
  return run;
}

async function openLogin(platformId: string, profile: Profile = defaultProfile) {
  const p = getPlatform(platformId);
  await withBrowser(async (ctx) => {
    const page = await pageFor(ctx, p.host);
    await page.goto(p.loginUrl, { waitUntil: "domcontentloaded" }).catch(() => {});
    await showForSignIn(page);
    // Signed out right now (the usual case): the first check that reads signed in ends it,
    // however quickly the person was. Cannot tell: the window stays up, never the other way.
    signingIn.set(profile.dir, { id: p.id, seenOut: !(await p.isLoggedIn(page).catch(() => true)) });
    const s = await ctx.newCDPSession(page);
    const { windowId } = await s.send("Browser.getWindowForTarget");
    await s.send("Browser.setWindowBounds", { windowId, bounds: { windowState: "normal" } });
  }, p.loginUrl, profile);
}

function runJob(video: string, caption: string, platformIds: string[], live: boolean, profile: Profile = defaultProfile, deleteAfter = false): Job {
  const job: Job = { id: Date.now().toString(36), status: "running", log: [], results: {} };
  jobs.set(job.id, job);
  const log = (m: string) => job.log.push(`[${new Date().toLocaleTimeString()}] ${m}`);
  (async () => {
    for (const id of platformIds) {
      const p = getPlatform(id);
      log(`▶ ${p.label}`);
      try {
        await withBrowser(async (ctx) => {
          const page = await pageFor(ctx, p.host);
          if (!(await p.isLoggedIn(page))) throw new Error(`not logged in to ${p.label}. Click Connect first.`);
          await raise(page);
          await p.post(page, { video, caption, dryRun: !live }, (m) => log(`  ${m}`));
          if (live && deleteAfter) {
            try {
              if (!p.remove) throw new Error(`${p.label} has no delete step yet`);
              await p.remove(page, caption, (m) => log(`  ${m}`));
            } catch (e) {
              log(`  ✖ POSTED BUT NOT DELETED: ${(e as Error).message.split("\n")[0]}`);
            }
          }
        }, "about:blank", profile);
        job.results[id] = live ? "posted" : "dry-run";
      } catch (e) {
        job.results[id] = `error: ${(e as Error).message.split("\n")[0]}`;
        log(`  ✖ ${job.results[id]}`);
      }
      recordPost(id, video, caption, job.results[id]);
    }
    job.status = "done";
    log("Finished.");
  })();
  return job;
}

interface BatchRun { batch: Batch; log: string[]; done: boolean; }
const batches = new Map<string, BatchRun>();
let batchRunning = false; // one batch at a time, so spacing is never defeated by overlap
let lastBatchId = ""; // so a refreshed page can pick its progress grid back up
/** Live batches that carry a made post: batch id -> the set it belongs to. */
const madeBatches = new Map<string, string>();

/** A batch has finished (or stopped). Clean up what it no longer needs, and tell any made post how it went. */
function afterBatch(batch: Batch): void {
  // Uploaded copies whose posts are all finished are deleted; the person's own file is never touched.
  for (const v of finishedVideos(batch)) {
    if (v.startsWith(UPLOADS + sep)) { try { rmSync(v, { force: true }); } catch { /* still in use; cleared later */ } }
  }
  const set = madeBatches.get(batch.id);
  if (set === undefined) return;
  const p = listMade(set).find((m) => m.batchId === batch.id);
  if (!p) return;
  const err = batch.items.find((i) => i.status === "error");
  const unsure = batch.items.filter((i) => i.status === "unconfirmed");
  if (err) { p.status = "failed"; p.problem = explain(err.note ?? "", PLATFORMS[err.platform]?.label ?? err.platform).problem + " Press Post again to retry the ones that didn't go out."; }
  else { p.status = "posted"; p.postedAt = new Date().toISOString(); p.problem = unsure.length ? `Check ${unsure.map((i) => PLATFORMS[i.platform]?.label ?? i.platform).join(" and ")}: the app pressed Post but couldn't see it go up.` : ""; }
  saveMade(p);
}

function runEntry(entry: BatchRun, profile: Profile): void {
  batchRunning = true;
  entry.done = false;
  const log = (m: string) => entry.log.push(`[${new Date().toLocaleTimeString()}] ${m}`);
  (async () => {
    try { await runBatchEngine(entry.batch, log, (b) => { entry.batch = b; }, profile); }
    catch (e) { log(`ERROR: ${(e as Error).message}`); }
    finally { entry.done = true; batchRunning = false; try { afterBatch(entry.batch); } catch (e) { console.error("after batch:", (e as Error).message); } }
  })();
}

function startBatch(videos: { path: string; caption?: string; captions?: Record<string, string> }[], platformIds: string[], live: boolean, spaceSec: number, sharedCaption: string, profile: Profile = defaultProfile, deleteAfter = false): BatchRun {
  const batch = buildBatch({ videos, platforms: platformIds, live, deleteAfter, spaceSec, sharedCaption });
  const entry: BatchRun = { batch, log: [], done: false };
  batches.set(batch.id, entry);
  lastBatchId = batch.id;
  runEntry(entry, profile);
  return entry;
}

/** The newest batch from before a restart, with anything that was mid-post marked unconfirmed. */
try {
  const recovered = recoverLatestBatch();
  if (recovered) { batches.set(recovered.id, { batch: recovered, log: [], done: true }); lastBatchId = recovered.id; }
} catch (e) { console.error("couldn't read the last batch:", (e as Error).message); }

/** The last account check for each Chrome profile, shown while posts are going out
 *  (a check has to wait for the posting to finish, and the screens shouldn't freeze). */
const lastStatus = new Map<string, unknown>();

/** Space taken by uploaded copies, and which of them a batch still needs. */
function uploadsUse(): { bytes: number; files: number; needed: Set<string> } {
  const needed = new Set<string>();
  for (const e of batches.values()) for (const i of e.batch.items) if (i.status === "pending" || i.status === "error" || i.status === "posting") needed.add(i.video);
  let bytes = 0, files = 0;
  try { for (const f of readdirSync(UPLOADS)) { try { bytes += statSync(join(UPLOADS, f)).size; files++; } catch { /* gone */ } } } catch { /* no uploads yet */ }
  return { bytes, files, needed };
}

/** A batch as the app shows it: each clip by the name the person knows, each platform by
 *  its label, and every failure with a plain-English fix beside the raw message. */
function batchView(entry: BatchRun) {
  const b = entry.batch;
  return {
    id: b.id,
    live: b.live,
    deleteAfter: !!b.deleteAfter,
    spaceSec: b.spaceSec,
    createdAt: b.createdAt,
    done: entry.done,
    log: entry.log,
    items: b.items.map((i) => {
      const label = PLATFORMS[i.platform]?.label ?? i.platform;
      const problem = i.status === "error" || i.status === "unconfirmed" || /NOT DELETED/.test(i.note ?? "");
      return { ...i, name: displayName(i.video), label, postsUrl: APP_PLATFORMS[i.platform]?.postsUrl ?? "", fix: problem ? explain(i.note ?? "", label) : null };
    }),
  };
}

/* ---- who may talk to this server -------------------------------------------------
 * The app listens on this computer only, but "only this computer" includes every web
 * page open in every browser on it. Without the checks below, any site the person
 * visits could quietly send a form to http://127.0.0.1:4747/api/batch and publish its
 * own video from their accounts, or sign them out. Three rules stop that:
 *
 *   1. The Host header must be this server's own address. A site that points its own
 *      domain name at 127.0.0.1 (DNS rebinding) fails here.
 *   2. A request that says which page sent it (Origin) must have been sent by the
 *      app's own page. Browsers always add Origin to a cross-site POST.
 *   3. A browser's own label for the request (Sec-Fetch-Site) must not be cross-site.
 *
 * A request with none of those headers is not from a web page at all (the CLI, a
 * script on this Mac), and anything running on the Mac could drive Chrome directly
 * anyway. Remote mode (an access key is set, for the phone link) is guarded by that
 * key instead: the phone reaches it through a tunnel with a different address.
 */
const SECURITY_HEADERS = {
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY", // no other page may put the app in a frame and trick clicks onto it
  "referrer-policy": "same-origin", // not no-referrer: with it browsers send "Origin: null" on posts, which the remote check refuses
  "cross-origin-resource-policy": "same-origin",
};
const PAGE_CSP = "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' blob:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'";

export function allowedRequest(req: IncomingMessage, port: number, remote: boolean): { ok: true } | { ok: false; why: string } {
  if (remote) {
    // The key guards remote mode, but a page on another site that somehow learned the key still can't drive it
    // from a browser: a browser's request names the page it came from, and that must be this server's own address.
    const origin = req.headers.origin;
    if (typeof origin === "string" && origin !== "" && origin !== "null") {
      let from = "";
      try { from = new URL(origin).host.toLowerCase(); } catch { from = ""; }
      if (from !== String(req.headers.host ?? "").toLowerCase()) return { ok: false, why: "Only the app's own page can do that." };
    } else if (origin === "null") return { ok: false, why: "Only the app's own page can do that." };
    // Tapping a link to the phone page from another page (Skyler's own page does this) only opens it: a plain page load, nothing is sent or posted.
    const opensPhonePage = req.method === "GET" && /^\/m\/?(\?|$)/.test(req.url ?? "") && req.headers["sec-fetch-mode"] === "navigate" && req.headers["sec-fetch-dest"] === "document";
    if (String(req.headers["sec-fetch-site"] ?? "") === "cross-site" && !opensPhonePage) return { ok: false, why: "Only the app's own page can do that." };
    return { ok: true };
  }
  const mine = new Set([`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`]);
  const host = String(req.headers.host ?? "").toLowerCase();
  if (!mine.has(host)) return { ok: false, why: "This address isn't the app's own." };
  const origin = req.headers.origin;
  if (typeof origin === "string" && origin !== "") {
    let from = "";
    try { const u = new URL(origin); from = u.protocol === "http:" ? u.host.toLowerCase() : ""; } catch { from = ""; }
    if (!mine.has(from)) return { ok: false, why: "Only the app's own page can do that." };
  }
  const site = String(req.headers["sec-fetch-site"] ?? "");
  if (site === "cross-site" || site === "same-site") return { ok: false, why: "Only the app's own page can do that." };
  return { ok: true };
}

function json(res: ServerResponse, code: number, body: unknown) {
  res.writeHead(code, { "content-type": "application/json", "cache-control": "no-store", ...SECURITY_HEADERS });
  res.end(JSON.stringify(body));
}

/** The most a single request may carry. Videos are big, so this is generous, but it is
 *  not endless: a request is held in memory while it arrives. */
const MAX_BODY = envInt("POSTER_MAX_UPLOAD_MB", 3072) * 1024 * 1024;
/** Every ordinary request (a few words of JSON) may carry this much and no more. */
const SMALL_BODY = 1024 * 1024;
/** Uploaded videos kept on disk at once, and the free space the Mac must keep to itself. */
const MAX_STORED = envInt("POSTER_MAX_UPLOADS_GB", 10) * 1024 * 1024 * 1024;
const MIN_FREE = envInt("POSTER_MIN_FREE_GB", 2) * 1024 * 1024 * 1024;
class TooBig extends Error {}

async function readBody(req: IncomingMessage, limit = SMALL_BODY): Promise<Buffer> {
  const max = Math.min(limit, MAX_BODY);
  const declared = Number(req.headers["content-length"] ?? 0);
  if (declared > max) throw new TooBig();
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > max) throw new TooBig();
    chunks.push(c as Buffer);
  }
  return Buffer.concat(chunks);
}


/* ---- uploads: stream to disk, check the space, accept only videos, clean up after a failure ---- */

const VIDEO_TYPES: Record<string, string> = { ".mp4": ".mp4", ".mov": ".mov", ".m4v": ".m4v", ".webm": ".webm" };
/** The extension an upload is stored with: its own if it is a video one, else from its type. Never anything else. */
function videoExt(filename: string, type: string): string | null {
  if (type && !type.startsWith("video/") && type !== "application/octet-stream" && type !== "binary/octet-stream") return null;
  const own = extname(filename).toLowerCase();
  if (VIDEO_TYPES[own]) return own;
  if (type === "video/quicktime") return ".mov";
  if (type === "video/webm") return ".webm";
  return ".mp4";
}

/** Half-written uploads from a crash or a dropped connection, and finished ones nothing needs any more. */
function sweepUploads(maxAgeMs = 60 * 60_000): void {
  const { needed } = uploadsUse();
  try {
    for (const f of readdirSync(UPLOADS)) {
      const p = join(UPLOADS, f);
      try { if (Date.now() - statSync(p).mtimeMs > maxAgeMs && (f.startsWith(".part-") || !needed.has(p))) rmSync(p, { force: true }); } catch { /* gone */ }
    }
  } catch { /* no uploads yet */ }
}

/** Refuse before a byte is read if the upload can't fit: the disk or the app's own cap on stored videos. */
function roomForUpload(req: IncomingMessage): void {
  const declared = Number(req.headers["content-length"] ?? 0);
  if (declared > MAX_BODY) throw new UploadRefused(413, "That's more video than the app can take in one go. Post fewer or shorter clips at a time.");
  sweepUploads();
  const free = freeBytes(UPLOADS);
  if (free !== null && free < declared + MIN_FREE) throw new UploadRefused(507, "This Mac doesn't have enough free space for that video right now.");
  if (uploadsUse().bytes + declared > MAX_STORED) {
    sweepUploads(0);
    if (uploadsUse().bytes + declared > MAX_STORED) throw new UploadRefused(507, "The app is holding as many uploaded videos as it will. Wait for the posts to finish, or clear space in Settings.");
  }
}

/** Read an upload: videos go to disk as they arrive (under the app's own names), the rest are small fields. */
async function takeUpload(req: IncomingMessage, field: string, maxFiles: number): Promise<Parsed> {
  roomForUpload(req);
  const parsed = await readMultipart(req, {
    maxTotal: MAX_BODY, maxFile: MAX_BODY, maxFiles,
    destFor: ({ field: f, filename, type }) => {
      const ext = f === field ? videoExt(filename, type) : null;
      return ext ? join(UPLOADS, `.part-${randomBytes(8).toString("hex")}${ext}`) : null;
    },
    check: (file, head) => { if (!looksLikeVideo(head)) throw new UploadRefused(415, `"${file.filename.slice(0, 60).replace(/[^\w.\- ()]/g, "_")}" isn't a video file the app can post.`); },
  });
  return parsed;
}
/** Give a finished upload its permanent name. */
function keepUpload(partPath: string, index: number, original: string): string {
  const dest = join(UPLOADS, uploadName(index, original || "clip.mp4").replace(/(\.[^.]*)?$/, extname(partPath)));
  renameSync(partPath, dest);
  return dest;
}
/** The posts this request would send live, checked against the day's limit (nothing is read from disk for a preview). */
function checkRoom(platformIds: string[], videos: number, live: boolean): void {
  if (!live) return;
  for (const id of platformIds) if (!roomToday(id, videos)) throw new UploadRefused(429, `${PLATFORMS[id]?.label ?? id} has reached today's limit of ${maxPostsPerDay()} posts from this app. It resets at midnight.`);
}

let batchClaimed = false;
/** Read an upload batch and start it. Called with the one-batch claim held. */
async function takeBatch(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
  const { fields, files } = await takeUpload(req, "videos", 10);
  const one = (k: string) => fields.get(k)?.[0] ?? null;
  const dropAll = () => { for (const f of files) rmSync(f.path, { force: true }); };
  try {
    const platformIds = [...new Set((fields.get("platforms") ?? []).map(String))];
    if (!platformIds.length) { dropAll(); return json(res, 400, { error: "pick at least one platform" }); }
    try { for (const id of platformIds) getPlatform(id); } // validate before keeping any file
    catch (e) { dropAll(); return json(res, 400, { error: (e as Error).message }); }
    if (!files.length) return json(res, 400, { error: "pick at least one video" });
    const live = one("live") === "on";
    checkRoom(platformIds, files.length, live);
    const videos: { path: string; caption?: string; sha: string }[] = [];
    files.forEach((f, i) => {
      const per = String(one(`caption${i}`) ?? "").trim().slice(0, 5000);
      videos.push({ path: keepUpload(f.path, i, f.filename), caption: per || undefined, sha: f.sha256 });
    });
    // Spacing comes from the form; a blank field means the saved setting (on by default).
    const rawSpace = one("space");
    const spaceSec = rawSpace === null || String(rawSpace).trim() === "" ? readSettings().spaceSec : cleanSpace(rawSpace);
    const entry = startBatch(videos, platformIds, live, spaceSec, String(one("caption") ?? "").slice(0, 5000), profileFor(req, url), one("deleteAfter") === "on");
    return json(res, 200, { id: entry.batch.id });
  } catch (e) { dropAll(); throw e; }
}

setHistoryAccount(readSettings().activeSet); // history rows carry the set they went out from
let PORT = Number(process.env.POSTER_PORT ?? 4747);
const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", `http://127.0.0.1:${PORT}`);
  try {
    // The logo is non-sensitive and loaded by an <img> that can't send the key header.
    if (req.method === "GET" && url.pathname === "/logo.png") {
      const p = process.env.POSTER_MOBILE_HTML
        ? join(dirname(process.env.POSTER_MOBILE_HTML), "logo.png")
        : join(dirname(fileURLToPath(import.meta.url)), "..", "mobile", "logo.png");
      try {
        res.writeHead(200, { "content-type": "image/png", "cache-control": "max-age=86400" });
        return res.end(readFileSync(p));
      } catch { return json(res, 404, { error: "no logo" }); }
    }
    if (req.method === "GET" && url.pathname === "/connect/finish") return await finishPage(req, res, url);
    if (ACCESS_TOKEN) {
      const who = clientOf(req);
      if (keyLimiter.blocked(who)) { res.setHeader("retry-after", "900"); return json(res, 429, { error: "Too many wrong keys from this connection. Try again in a few minutes." }); }
      if (!authorized(req, url)) {
        if (keyLimiter.floodActive()) { res.setHeader("retry-after", "60"); return json(res, 429, { error: "Too many wrong keys. Try again in a minute." }); }
        keyLimiter.fail(who);
        return json(res, 401, { error: "Unauthorized — this link needs its access key." });
      }
      keyLimiter.ok(who);
      if (!requestLimiter.allow(who)) { res.setHeader("retry-after", "30"); return json(res, 429, { error: "Slow down: too many requests in a minute." }); }
    }
    const allowed = allowedRequest(req, PORT, !!ACCESS_TOKEN);
    if (!allowed.ok) return json(res, 403, { error: allowed.why });
    if (ACCESS_TOKEN) {
      // Phone-link mode. The link's key alone isn't enough: every request must come from a
      // phone that registered (entered its name), so it can only ever reach that phone's own
      // Chrome profile, never the Mac's accounts. The post maker isn't offered here.
      if (url.pathname === "/render" || url.pathname.startsWith("/api/maker") || url.pathname.startsWith("/vendor/")) return json(res, 404, { error: "not found" });
      if (url.pathname.startsWith("/api/") && url.pathname !== "/api/device" && !deviceFor(req, url)) return json(res, 401, { error: "This phone isn't registered. Reopen the link and enter your name." });
    } else {
      const ctx = {
        set: readSettings().activeSet, port: PORT,
        platforms: appPlatformIds().map((id) => ({ id, label: PLATFORMS[id].label })),
        json: (code: number, body: unknown) => json(res, code, body),
        readBody: (limit?: number) => readBody(req, limit),
        batchRunning: () => batchRunning,
        startPost: (video: string, captions: Record<string, string>, platforms: string[], live: boolean, deleteAfter: boolean) => {
          const set = readSettings().activeSet;
          const entry = startBatch([{ path: video, captions }], platforms, live, readSettings().spaceSec, "", accountProfile(set), deleteAfter);
          if (live) madeBatches.set(entry.batch.id, set);
          return entry.batch.id;
        },
      };
      if (await makerRoute(req, res, url, ctx)) return;
    }
    if (req.method === "GET" && url.pathname === "/") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "content-security-policy": PAGE_CSP, ...SECURITY_HEADERS });
      return res.end(dashboardHtml());
    }
    if (req.method === "GET" && (url.pathname === "/m" || url.pathname === "/m/")) {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "content-security-policy": PAGE_CSP, ...SECURITY_HEADERS });
      return res.end(mobileHtml());
    }
    if (req.method === "GET" && url.pathname === "/api/status") {
      const profile = profileFor(req, url);
      if (batchRunning && lastStatus.has(profile.dir)) { res.setHeader("x-poster-busy", "1"); return json(res, 200, lastStatus.get(profile.dir)); }
      try {
        const s = await statusOnce(profile);
        lastStatus.set(profile.dir, s);
        // The first time any account in this set is connected, its 24 hours before auto-make start.
        if (!ACCESS_TOKEN && Object.values(s).some((x) => x.loggedIn)) markSetConnected(readSettings().activeSet);
        return json(res, 200, s);
      }
      catch (e) {
        // The one setup problem a new person can hit: no Chrome. Say so in a way the page can act on.
        const msg = (e as Error).message;
        if (/Chrome not found/i.test(msg)) return json(res, 200, { error: "chrome-missing", message: msg });
        throw e;
      }
    }
    if (req.method === "GET" && url.pathname === "/api/app") {
      const s = readSettings();
      setHistoryAccount(s.activeSet);
      const u = uploadsUse();
      return json(res, 200, { name: APP_NAME, settings: s, sets: allSets(s), platforms: appPlatformIds().map((id) => ({ id, label: PLATFORMS[id].label })), batchRunning, uploads: { bytes: u.bytes, files: u.files } });
    }
    // Delete uploaded copies no batch still needs. The person's own files are never touched.
    if (req.method === "POST" && url.pathname === "/api/uploads/clear") {
      const u = uploadsUse();
      let removed = 0;
      try { for (const f of readdirSync(UPLOADS)) { const p = join(UPLOADS, f); if (!u.needed.has(p)) { rmSync(p, { force: true }); removed++; } } } catch { /* nothing there */ }
      const after = uploadsUse();
      return json(res, 200, { removed, bytes: after.bytes, files: after.files });
    }
    if (req.method === "POST" && url.pathname === "/api/settings") {
      // Only the plain preferences are set here; sets have their own routes below.
      const { onboarded, spaceSec, mainName } = JSON.parse((await readBody(req)).toString() || "{}");
      return json(res, 200, writeSettings({ onboarded, spaceSec, mainName }));
    }
    if (req.method === "POST" && url.pathname === "/api/sets") {
      const { name } = JSON.parse((await readBody(req)).toString() || "{}");
      try { const { settings, set } = addSet(String(name ?? "")); return json(res, 200, { set, sets: allSets(settings) }); }
      catch (e) { return json(res, 400, { error: (e as Error).message }); }
    }
    if (req.method === "POST" && url.pathname === "/api/sets/active") {
      if (batchRunning) return json(res, 409, { error: "Posts are going out right now. Switch when they finish." });
      const { id } = JSON.parse((await readBody(req)).toString() || "{}");
      const s = writeSettings({ activeSet: String(id ?? "") });
      setHistoryAccount(s.activeSet);
      return json(res, 200, { activeSet: s.activeSet, sets: allSets(s) });
    }
    if (req.method === "POST" && url.pathname === "/api/disconnect") {
      const { platform } = JSON.parse((await readBody(req)).toString() || "{}");
      if (!isAppPlatform(String(platform))) return json(res, 400, { error: "Unknown platform." });
      if (batchRunning) return json(res, 409, { error: "Posts are going out right now. Disconnect when they finish." });
      await withBrowser((ctx) => disconnect(ctx, String(platform)), "about:blank", profileFor(req, url));
      return json(res, 200, { ok: true });
    }
    // --- phone devices: each phone gets its own Chrome profile ---
    if (req.method === "GET" && url.pathname === "/api/device") {
      const d = deviceFor(req, url);
      return d ? json(res, 200, { id: d.id, name: d.name }) : json(res, 404, { error: "unknown device" });
    }
    if (req.method === "POST" && url.pathname === "/api/device") {
      const { name } = JSON.parse((await readBody(req)).toString() || "{}");
      let d;
      try { d = findDeviceByName(String(name ?? "")) ?? createDevice(String(name ?? "")); }
      catch (e) { return json(res, 429, { error: (e as Error).message }); }
      return json(res, 200, { id: d.id, name: d.name });
    }
    // --- sign in from the phone: stream the Mac's login page, replay taps/typing ---
    if (req.method === "POST" && url.pathname === "/api/remote/open") {
      if (batchRunning) return json(res, 409, { error: "Posts are going out right now. Sign in when they finish." });
      const { platform } = JSON.parse((await readBody(req)).toString() || "{}");
      const p = getPlatform(String(platform));
      await openView(profileFor(req, url), p.loginUrl, p.id);
      return json(res, 200, { ok: true });
    }
    if (req.method === "GET" && url.pathname === "/api/remote/stream") {
      const v = getView(profileFor(req, url));
      if (!v) return json(res, 404, { error: "no sign-in window open" });
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
      const off = v.subscribe((ev) => {
        if (ev.type === "frame") res.write(`data: ${ev.data}\n\n`);
        else res.write(`event: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`);
        if (ev.type === "closed") res.end();
      });
      const ping = setInterval(() => res.write(": ping\n\n"), 15_000);
      req.on("close", () => { off(); clearInterval(ping); });
      return;
    }
    if (req.method === "POST" && url.pathname === "/api/remote/input") {
      const v = getView(profileFor(req, url));
      if (!v) return json(res, 404, { error: "no sign-in window open" });
      await v.input(JSON.parse((await readBody(req)).toString() || "{}"));
      return json(res, 200, { ok: true });
    }
    if (req.method === "POST" && url.pathname === "/api/remote/close") {
      closeView(profileFor(req, url));
      return json(res, 200, { ok: true });
    }
    if (req.method === "POST" && url.pathname === "/api/login") {
      if (batchRunning) return json(res, 409, { error: "Posts are going out right now. Connect when they finish." });
      const { platform } = JSON.parse((await readBody(req)).toString() || "{}");
      await openLogin(platform, profileFor(req, url));
      return json(res, 200, { ok: true });
    }
    // --- official sign-in: connect on the platform's own page, choose who to post as ---
    if (req.method === "GET" && url.pathname === "/api/connections") {
      return json(res, 200, { official: OFFICIAL, ...(OFFICIAL ? connectionView(deviceKey(req, url)) : { providers: {}, platforms: {} }) });
    }
    if (req.method === "POST" && url.pathname === "/api/connect/start") {
      if (!OFFICIAL) return json(res, 404, { error: "not found" });
      const { platform } = JSON.parse((await readBody(req, 4096)).toString() || "{}");
      const provider = PROVIDER_OF[String(platform)] as Provider | undefined;
      if (!provider) return json(res, 400, { error: "That platform connects through the Mac's browser." });
      try { return json(res, 200, { url: startConnect(deviceKey(req, url), provider, String(req.headers.host ?? "")) }); }
      catch (e) { return json(res, 400, { error: (e as Error).message }); }
    }
    if (req.method === "POST" && url.pathname === "/api/connections/identity") {
      const { platform, identity } = JSON.parse((await readBody(req, 4096)).toString() || "{}");
      try { return json(res, 200, chooseIdentity(deviceKey(req, url), String(platform), String(identity))); }
      catch (e) { return json(res, 400, { error: (e as Error).message }); }
    }
    if (req.method === "POST" && url.pathname === "/api/connections/disconnect") {
      const { provider } = JSON.parse((await readBody(req, 4096)).toString() || "{}");
      if (!PROVIDERS[String(provider) as Provider]) return json(res, 400, { error: "Unknown account type." });
      await disconnectProvider(deviceKey(req, url), String(provider) as Provider);
      return json(res, 200, { ok: true });
    }
    if (req.method === "GET" && url.pathname === "/api/instagram/audio") {
      const dev = deviceKey(req, url);
      const ig = connectionFor(dev, "instagram");
      const id = ig?.identities.find((i) => i.id === (url.searchParams.get("identity") || ig.chosen) && i.via === "official");
      if (!id) return json(res, 400, { error: "Connect a Creator or Business Instagram account to search its songs." });
      try { return json(res, 200, await instagramSongs(await tokensFor(dev, "meta"), id.id, String(url.searchParams.get("q") ?? ""))); }
      catch (e) { return json(res, 400, { error: (e as Error).message }); }
    }
    /* The phone's post: one video, a caption per platform (or one for all), each platform official or
       through the Mac's browser and as which account, an optional song credit, an optional private
       test. It runs through the batch engine: saved as it goes, recovered after a restart, and a post
       that was sent but not confirmed is never sent again by itself. */
    if (req.method === "POST" && url.pathname === "/api/post") {
      if (batchRunning || batchClaimed) return json(res, 409, { error: "Posts are going out right now. Try again when they finish." });
      batchClaimed = true;
      let saved: string[] = [];
      try {
        const up = await takeUpload(req, "video", 1);
        saved = up.files.map((f) => f.path);
        const file = up.files[0];
        const get = (k: string): string | null => up.fields.get(k)?.[0] ?? null;
        const form = { get, getAll: (k: string) => up.fields.get(k) ?? [] };
        if (!file) return json(res, 400, { error: "pick a video" });
        const dev = deviceKey(req, url);
        const shared = String(form.get("caption") ?? "").slice(0, 5000);
        // The same platform listed twice would post twice; a post goes to a platform once.
        const askedAll = parse<{ platform: string; via?: string; identity?: string }[]>(form.get("targets"), form.getAll("platforms").map((p) => ({ platform: String(p) })));
        const seenP = new Set<string>();
        const asked = (Array.isArray(askedAll) ? askedAll : []).filter((t) => t && typeof t === "object" && !seenP.has(String(t.platform)) && !!seenP.add(String(t.platform))).slice(0, 12);
        if (!asked.length) return json(res, 400, { error: "pick at least one platform" });
        try { for (const t of asked) getPlatform(String(t.platform)); } catch (e) { return json(res, 400, { error: (e as Error).message }); }
        const captions = parse<Record<string, string>>(form.get("captions"), {});
        const rawSong = parse<Partial<Song> | null>(form.get("song"), null);
        const song: Song | undefined = rawSong?.title ? { title: String(rawSong.title).slice(0, 120), artist: String(rawSong.artist ?? "").slice(0, 120), credit: rawSong.credit && typeof rawSong.credit === "object" ? Object.fromEntries(Object.entries(rawSong.credit).map(([k, v]) => [k, !!v])) : undefined, igAudioId: rawSong.igAudioId ? String(rawSong.igAudioId).slice(0, 64) : undefined } : undefined;
        const youtubeTitle = String(form.get("youtubeTitle") ?? "").trim().slice(0, 100);
        /* As whom each platform posts: official only when connected and that account is one of hers. */
        const targets = asked.map((t) => {
          const platform = String(t.platform);
          const conn = OFFICIAL ? connectionFor(dev, platform) : undefined;
          const want = t.identity ? conn?.identities.find((i) => i.id === String(t.identity)) : targetFor(dev, platform).identity;
          const official = !!want && want.via === "official" && hasOfficial(platform) && t.via !== "browser";
          return { platform, via: official ? ("official" as const) : ("browser" as const), identity: official ? want!.id : undefined, identityName: want?.name };
        });
        const finalCaptions = Object.fromEntries(targets.map((t) => [t.platform, withSongCredit(captions[t.platform] ?? shared, t.platform, song)]));
        const goingLive = form.get("live") === "on" && form.get("test") !== "on";
        // The day's limit, and "this exact video and caption already went there a moment ago" (a double tap, a retry).
        checkRoom(targets.map((t) => t.platform), 1, goingLive);
        if (goingLive) {
          const again = targets.find((t) => recentlySent(t.platform, file.sha256, finalCaptions[t.platform] ?? ""));
          if (again) return json(res, 409, { error: `That same video and caption went to ${PLATFORMS[again.platform]?.label ?? again.platform} a few minutes ago, so it wasn't sent again. Change the caption, or wait half an hour, to post it again.` });
        }
        const dest = keepUpload(file.path, 0, file.filename);
        saved = [dest];
        const batch = buildBatch({ videos: [{ path: dest, captions: finalCaptions, sha: file.sha256 }], platforms: targets.map((t) => t.platform), live: form.get("live") === "on", spaceSec: readSettings().spaceSec, sharedCaption: shared });
        for (const item of batch.items) {
          const t = targets.find((x) => x.platform === item.platform)!;
          Object.assign(item, { via: t.via, identity: t.identity, identityName: t.identityName, song: song ? { ...song, igAudioId: item.platform === "instagram" ? song.igAudioId : undefined } : undefined, title: item.platform === "youtube" && youtubeTitle ? youtubeTitle : undefined });
        }
        batch.device = dev;
        batch.test = form.get("test") === "on";
        saveBatch(batch);
        const entry: BatchRun = { batch, log: [], done: false };
        batches.set(batch.id, entry);
        lastBatchId = batch.id;
        runEntry(entry, profileFor(req, url));
        saved = []; // the batch owns the file now
        return json(res, 200, { id: batch.id, batch: true });
      } catch (e) { throw e; }
      finally { batchClaimed = false; for (const p of saved) rmSync(p, { force: true }); }
    }
    if (req.method === "GET" && url.pathname.startsWith("/api/jobs/")) {
      const job = jobs.get(url.pathname.split("/").pop()!);
      return job ? json(res, 200, job) : json(res, 404, { error: "no such job" });
    }
    if (req.method === "POST" && url.pathname === "/api/batch") {
      if (batchRunning || batchClaimed) return json(res, 409, { error: "A batch is already running — wait for it to finish." });
      batchClaimed = true;
      try { return await takeBatch(req, res, url); } finally { batchClaimed = false; }
    }
    if (req.method === "GET" && url.pathname === "/api/batches/current") {
      const b = lastBatchId ? batches.get(lastBatchId) : undefined;
      return json(res, 200, b ? batchView(b) : null);
    }
    // Try the failed posts again. Posts that already went out are never repeated.
    if (req.method === "POST" && /^\/api\/batches\/[^/]+\/resume$/.test(url.pathname)) {
      const entry = batches.get(url.pathname.split("/")[3]);
      if (!entry) return json(res, 404, { error: "no such batch" });
      if (batchRunning || batchClaimed) return json(res, 409, { error: "Posts are already going out. Wait for them to finish." });
      if (!entry.batch.items.some((i) => i.status === "error" || i.status === "pending")) return json(res, 400, { error: "Nothing here needs trying again. Posts marked \"check\" may already be up, so the app won't post them twice." });
      lastBatchId = entry.batch.id;
      runEntry(entry, profileFor(req, url));
      return json(res, 200, { id: entry.batch.id });
    }
    if (req.method === "GET" && url.pathname.startsWith("/api/batches/")) {
      const b = batches.get(url.pathname.split("/").pop()!);
      return b ? json(res, 200, batchView(b)) : json(res, 404, { error: "no such batch" });
    }
    if (req.method === "GET" && url.pathname === "/api/history") {
      const db = await openHistory();
      if (!db) return json(res, 200, []);
      // History is per set of accounts: you see what went out from the set you're in.
      const rows = db.prepare("SELECT id, platform, video, caption, status, posted_at, via, identity, link AS posted_link, song FROM posts WHERE account = ? ORDER BY id DESC LIMIT 300").all(readSettings().activeSet);
      db.close();
      // What happened, in the app's words, with a link to that platform's list of the person's posts.
      return json(res, 200, rows.map((r: any) => {
        const label = PLATFORMS[r.platform]?.label ?? r.platform;
        const failed = String(r.status).startsWith("error");
        const unsure = String(r.status).startsWith("unconfirmed");
        const kind = r.status === "posted" ? "posted" : r.status === "draft" ? "draft" : r.status === "dry-run" ? "preview" : r.status === "deleted" ? "deleted" : failed ? "failed" : unsure ? "check" : "other";
        return { ...r, name: displayName(r.video), label, kind, link: APP_PLATFORMS[r.platform]?.postsUrl ?? "", fix: failed ? explain(String(r.status).replace(/^error:\s*/, ""), label) : unsure ? explain("UNCONFIRMED", label) : null };
      }));
    }
    json(res, 404, { error: "not found" });
  } catch (e) {
    if (e instanceof UploadRefused) { res.once("finish", () => req.destroy()); res.setHeader("connection", "close"); return json(res, e.status, { error: e.message }); }
    if (e instanceof TooBig) return json(res, 413, { error: "That's more video than the app can take in one go. Post fewer clips at a time." });
    if (e instanceof SyntaxError) return json(res, 400, { error: "That request wasn't understood." });
    json(res, 500, { error: (e as Error).message.split("\n")[0] });
  }
});

/* A slow or stalled sender can't hold the server forever, and there is a ceiling on open connections. A big
 * video over home Wi-Fi can take a while, so a request may take up to 30 minutes, but it must keep moving. */
server.headersTimeout = 20_000;
server.requestTimeout = envInt("POSTER_REQUEST_TIMEOUT_MIN", 30) * 60_000;
server.keepAliveTimeout = 5_000;
server.maxConnections = envInt("POSTER_MAX_CONNECTIONS", 128);

/** Start the dashboard server. The Electron app calls this with open:false and then
 *  loads the URL in its own window; the CLI lets it auto-open in the browser. */
export function startServer(
  opts: { port?: number; open?: boolean; host?: string; token?: string } = {},
): Promise<{ url: string; port: number }> {
  if (opts.port) PORT = opts.port;
  if (opts.token !== undefined) ACCESS_TOKEN = opts.token;
  const host = opts.host || "127.0.0.1";
  return new Promise(async (resolve, reject) => {
    // On a Mac, one program on 0.0.0.0:4747 and another on 127.0.0.1:4747 can both listen,
    // and then two apps drive the same Chrome. Ask first: if anything answers, the port is taken.
    if (await answersOn(PORT)) return reject(Object.assign(new Error(`port ${PORT} is in use`), { code: "EADDRINUSE" }));
    const onErr = (e: Error) => { server.removeListener("error", onErr); reject(e); };
    server.once("error", onErr);
    server.listen(PORT, host, () => {
      server.removeListener("error", onErr);
      const u = `http://${host === "0.0.0.0" ? "127.0.0.1" : host}:${PORT}`;
      console.log(`${APP_NAME} by Northbound: ${u}  (Chrome CDP :${CDP_PORT})`);
      if (opts.open !== false && !process.argv.includes("--no-open")) {
        spawn("open", [u], { stdio: "ignore" }).unref();
      }
      resolve({ url: u, port: PORT });
      startAutoMake();
    });
  });
}

/** Stop listening (tests). */
export function stopServer(): Promise<void> { return new Promise((r) => { server.closeAllConnections?.(); server.close(() => r()); }); }

async function answersOn(port: number): Promise<boolean> {
  try { await fetch(`http://127.0.0.1:${port}/logo.png`, { signal: AbortSignal.timeout(800) }); return true; } catch { return false; }
}

/** Is Post Everywhere itself (this Mac's dashboard, not the phone service) on that port? */
async function ourAppOn(port: number): Promise<boolean> {
  try {
    const r = await fetch(`http://127.0.0.1:${port}/api/app`, { signal: AbortSignal.timeout(1500) });
    return r.ok && ((await r.json()) as { name?: string }).name === APP_NAME;
  } catch { return false; }
}

/** Auto-make, for the set the app is on, checked every 10 minutes. Never in phone-link mode. */
let autoTimer: ReturnType<typeof setInterval> | null = null;
function startAutoMake(): void {
  if (autoTimer || ACCESS_TOKEN) return;
  autoTimer = setInterval(() => {
    const set = readSettings().activeSet;
    void autoTick(set, PORT, {
      batchRunning: () => batchRunning || batchClaimed,
      startPost: (video, captions, platforms, live, deleteAfter) => {
        const entry = startBatch([{ path: video, captions }], platforms, live, readSettings().spaceSec, "", accountProfile(set), deleteAfter);
        if (live) madeBatches.set(entry.batch.id, set);
        return entry.batch.id;
      },
    }).catch((e) => console.error("[auto-make]", String((e as Error).message ?? e).split("\n")[0]));
  }, 10 * 60_000);
  autoTimer.unref();
  // The week's plan: approved posts go out on time, and the next one is made as soon as the last is done.
  const planTimer = setInterval(() => {
    const set = readSettings().activeSet;
    void planTick(set, PORT, {
      batchRunning: () => batchRunning || batchClaimed,
      startPost: (video, captions, platforms, live, deleteAfter) => {
        const entry = startBatch([{ path: video, captions }], platforms, live, readSettings().spaceSec, "", accountProfile(set), deleteAfter);
        if (live) madeBatches.set(entry.batch.id, set);
        return entry.batch.id;
      },
    }).catch((e) => console.error("[plan]", String((e as Error).message ?? e).split("\n")[0]));
  }, 60_000);
  planTimer.unref();
}

// Run directly from the CLI (`node src/server.ts`), but not when imported by the app.
const invokedDirectly = (() => {
  try { return process.argv[1] ? fileURLToPath(import.meta.url) === process.argv[1] : false; }
  catch { return false; }
})();
/** Start on the first free port from `first`. If this app is already running on one of
 *  them, return that one instead of starting a second copy (existing: true). */
export async function startOnFreePort(first = PORT, open = false): Promise<{ url: string; port: number; existing: boolean; note: string }> {
  for (let port = first; port <= first + 13; port++) {
    try {
      const r = await startServer({ port, open });
      return { ...r, existing: false, note: port !== first ? `Port ${first} is used by another program, so ${APP_NAME} is on ${port}.` : "" };
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EADDRINUSE") throw e;
      if (await ourAppOn(port)) return { url: `http://127.0.0.1:${port}`, port, existing: true, note: `${APP_NAME} is already running at http://127.0.0.1:${port}.` };
    }
  }
  throw new Error(`ports ${first} to ${first + 13} are all in use`);
}

if (invokedDirectly) {
  // Port taken? If it's this app already, open it. Otherwise use the next free port and say so.
  startOnFreePort(PORT, !process.argv.includes("--no-open")).then((r) => {
    if (r.note) console.log(r.note);
    if (r.existing) {
      if (!process.argv.includes("--no-open")) spawn("open", [r.url], { stdio: "ignore" }).unref();
      process.exit(0);
    }
  }).catch((e) => { console.error(`${APP_NAME} couldn't start: ${(e as Error).message}`); process.exit(1); });
}
