// Comments under a video: read them, and answer one. YouTube only for now. Only for the two
// sets that are Northbound's own ("northbound" and "buddy"), never for another business or a
// person, and only while the channel that is signed in is the one named in youtube-handle.txt in
// that set's folder: a Google login can hold several channels, and the wrong one must never speak.
// It always works in a window of its own, so it can't land in the middle of a post.
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Page } from "playwright-core";
import { withBrowser } from "./browser.ts";
import { openPage } from "./hidden.ts";
import { APP_DIR, cleanAccountId } from "./config.ts";
import { sleep } from "./sleep.ts";

export const REPLIES_A_DAY = 5;
export interface Reply { author: string; text: string; }
export interface Comment { video: string; title: string; id: string; author: string; text: string; when: string; owner: boolean; picture: boolean; replies: Reply[]; unread: boolean; } // unread = it has replies that would not open

const VIDEO = /^[\w-]{11}$/, COMMENT = /^[\w-]{20,40}$/;
export const cleanHandle = (s: string): string => s.trim().toLowerCase().replace(/^@?/, "@");

export function onlyOurs(account = process.env.POSTER_ACCOUNT ?? ""): void {
  if (!["northbound", "buddy"].includes(cleanAccountId(account))) throw new Error("Comments are only answered from Northbound's own accounts (POSTER_ACCOUNT=northbound).");
}
/** The channel that may speak. No file = nobody does. */
export function allowedHandle(): string {
  let h = "";
  try { h = readFileSync(join(APP_DIR, "youtube-handle.txt"), "utf8").trim(); } catch { /* none */ }
  if (!/^@?[\w.\-·]{3,30}$/.test(h)) throw new Error("The YouTube channel that may answer is not named yet (youtube-handle.txt).");
  return cleanHandle(h);
}

/* ---- never twice, and a few a day: kept in a file, so a restart resets nothing ---- */
interface Book { day: string; count: number; sent: Record<string, string>; }
const bookFile = () => join(APP_DIR, "comment-replies.json");
const today = () => new Date().toLocaleDateString("en-CA");
function book(): Book {
  if (!existsSync(bookFile())) return { day: today(), count: 0, sent: {} };
  const b = JSON.parse(readFileSync(bookFile(), "utf8")) as Book; // unreadable = stop: guessing could answer twice
  return b.day === today() ? b : { day: today(), count: 0, sent: b.sent };
}
export const repliesToday = (): number => book().count;
/** Written down BEFORE the button is pressed: a crash in between costs one answer, never makes two. */
export function takeReply(id: string): void {
  const b = book();
  if (b.sent[id]) throw new Error("This comment was already answered.");
  if (b.count >= REPLIES_A_DAY) throw new Error(`That is ${REPLIES_A_DAY} answers today, the most for one day.`);
  b.sent[id] = new Date().toISOString(); b.count++;
  mkdirSync(APP_DIR, { recursive: true });
  writeFileSync(bookFile() + ".tmp", JSON.stringify(b, null, 1));
  renameSync(bookFile() + ".tmp", bookFile());
}

/* ---- YouTube's page ---- */
function ownPage<T>(fn: (page: Page) => Promise<T>): Promise<T> {
  return withBrowser(async (ctx) => {
    const page = await openPage(ctx);
    try { return await fn(page); } finally { await page.close().catch(() => {}); }
  });
}
async function openComments(page: Page, url: string): Promise<boolean> {
  await page.goto(url, { waitUntil: "domcontentloaded" });
  await sleep(2000);
  const consent = page.locator('button[aria-label*="Reject all"]').first();
  if (await consent.isVisible().catch(() => false)) { await consent.click().catch(() => {}); await sleep(2500); }
  for (let i = 0; i < 25; i++) {
    if (await page.locator("ytd-comments ytd-comment-thread-renderer").count()) return true;
    const head = await page.locator("ytd-comments-header-renderer #count").first().innerText({ timeout: 300 }).catch(() => "");
    if (/^\D*0\D/.test(head) || (await page.locator("ytd-comments ytd-message-renderer").count())) return false; // none, or switched off
    await page.evaluate(() => window.scrollBy(0, 700));
    await sleep(600);
  }
  return false;
}

async function readThreads(page: Page): Promise<Omit<Comment, "video">[]> {
  let last = -1;
  for (let i = 0; i < 10; i++) {
    const n = await page.locator("ytd-comments ytd-comment-thread-renderer").count();
    if (n === last) break;
    last = n;
    await page.evaluate(() => window.scrollBy(0, 1500));
    await sleep(900);
  }
  /* YouTube folds replies away, in one of two kinds of box; only a real click opens the newer one */
  const more = page.locator("ytd-comments #replies :is(#more-replies, #more-replies-sub-thread) button:visible");
  for (let i = 0; i < 20 && (await more.count()); i++) {
    const left = await more.count();
    await more.first().click({ timeout: 4000 }).catch(() => {});
    for (let k = 0; k < 8 && (await more.count()) >= left; k++) await sleep(500);
    if ((await more.count()) >= left) break;
  }
  await sleep(800);
  return page.evaluate(() => {
    const txt = (el: Element | null) => (el as HTMLElement | null)?.innerText?.trim() ?? "";
    /* a comment can be only emoji, and those are pictures: read their names too */
    const words = (el: Element | null) => {
      const go = (n: Node): string => n.nodeType === 3 ? n.textContent ?? "" : (n as Element).tagName === "IMG" ? (n as HTMLImageElement).alt : [...n.childNodes].map(go).join("");
      return el ? go(el).trim() : "";
    };
    const who = (c: Element) => txt(c.querySelector("#author-text")) || txt(c.querySelector("ytd-author-comment-badge-renderer"));
    /* an opened reply sits in a thread box of its own, inside the first: only the outer ones are comments */
    return [...document.querySelectorAll("ytd-comments ytd-comment-thread-renderer")].filter((t) => !t.parentElement?.closest("ytd-comment-thread-renderer")).map((t) => {
      const c = t.querySelector("#comment") ?? t;
      const a = c.querySelector("#published-time-text a");
      return {
        title: document.title.replace(/ - YouTube$/, "").replace(/^\(\d+\) /, ""),
        id: /[?&]lc=([\w-]+)/.exec(a?.getAttribute("href") ?? "")?.[1] ?? "",
        author: who(c), text: words(c.querySelector("#content-text")).slice(0, 2000), when: txt(a),
        owner: !!c.querySelector("ytd-author-comment-badge-renderer"),
        picture: [...c.querySelectorAll("img")].some((i) => i.alt === "Comment image attachment"), // a GIF or picture, maybe with no words
        replies: [...t.querySelectorAll("#replies ytd-comment-view-model")].map((r) => ({ author: who(r), text: words(r.querySelector("#content-text")).slice(0, 1000) })),
        unread: [...t.querySelectorAll<HTMLElement>("#replies :is(#more-replies, #more-replies-sub-thread) button")].some((b) => b.checkVisibility()),
      };
    });
  });
}

export async function readComments(videos: string[]): Promise<Comment[]> {
  onlyOurs();
  const bad = videos.find((v) => !VIDEO.test(v));
  if (bad || !videos.length) throw new Error(`Not a YouTube video: ${bad ?? "(none)"}`);
  return ownPage(async (page) => {
    const all: Comment[] = [];
    for (const video of videos) {
      if (!(await openComments(page, `https://www.youtube.com/watch?v=${video}`))) continue;
      all.push(...(await readThreads(page)).filter((c) => c.id && !c.id.includes(".")).map((c) => ({ video, ...c })));
    }
    return all;
  });
}

async function signedInAs(page: Page): Promise<string> {
  await page.locator("#avatar-btn").first().click({ timeout: 8000 }).catch(() => { throw new Error("Not signed in to YouTube."); });
  const h = await page.locator("ytd-active-account-header-renderer #channel-handle").first().innerText({ timeout: 8000 }).catch(() => "");
  await page.keyboard.press("Escape");
  if (!h) throw new Error("YouTube did not say which channel is signed in.");
  return cleanHandle(h);
}

/** Answer one comment. "unconfirmed" = pressed, but not seen on the page: it counts as sent and is never tried again. */
export async function replyTo(video: string, comment: string, text: string): Promise<"posted" | "unconfirmed"> {
  onlyOurs();
  const me = allowedHandle();
  if (!VIDEO.test(video) || !COMMENT.test(comment)) throw new Error("Not a YouTube comment.");
  if (!text.trim() || text.length > 500) throw new Error("An answer is 1 to 500 characters.");
  if (book().sent[comment]) throw new Error("This comment was already answered.");
  return ownPage(async (page) => {
    if (!(await openComments(page, `https://www.youtube.com/watch?v=${video}&lc=${comment}`))) throw new Error("The comments did not open.");
    const now = await signedInAs(page);
    if (now !== me) throw new Error(`YouTube is signed in as ${now}, not as ${me}. Nothing was written.`);
    const thread = page.locator("ytd-comments ytd-comment-thread-renderer").filter({ has: page.locator(`#comment #published-time-text a[href*="lc=${comment}"]`) }).first();
    if (!(await thread.count())) throw new Error("That comment is not there any more.");
    const theirs = (await readThreads(page)).find((t) => t.id === comment);
    if (!theirs || theirs.unread) throw new Error("Could not read every reply under that comment, so nothing was written.");
    if (theirs.replies.some((r) => cleanHandle(r.author) === me)) throw new Error("This comment was already answered.");
    await thread.scrollIntoViewIfNeeded();
    await thread.locator("#comment #reply-button-end button").first().click();
    const box = thread.locator("#reply-dialog #contenteditable-root").first();
    await box.click();
    await box.pressSequentially(text, { delay: 25 });
    const typed = (await box.innerText()).replace(/\s+/g, " ").trim();
    if (!typed.endsWith(text.replace(/\s+/g, " ").trim())) throw new Error("The box did not take the words as written. Nothing was sent.");
    takeReply(comment);
    await thread.locator("#reply-dialog #submit-button button").first().click();
    const mine = thread.locator("ytd-comment-view-model").filter({ hasText: text.slice(0, 40) });
    for (let i = 0; i < 20; i++) { await sleep(500); if ((await mine.count()) && !(await box.isVisible().catch(() => false))) return "posted"; }
    return "unconfirmed";
  });
}
