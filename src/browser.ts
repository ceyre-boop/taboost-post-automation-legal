import type { BrowserContext, Page } from "playwright-core";
import { attach, launchChrome } from "./chrome.ts";
import { defaultProfile, type Profile } from "./config.ts";
import { hiddenPid, keepHidden, openPage, tabShowing } from "./hidden.ts";

/** One Playwright attach at a time PER PROFILE. Chrome over CDP does not like concurrent
 *  sessions, but two different profiles are two different Chromes and can run side by side. */
const chains = new Map<string, Promise<unknown>>();
export function withBrowser<T>(
  fn: (ctx: BrowserContext) => Promise<T>,
  startUrl = "about:blank",
  profile: Profile = defaultProfile,
): Promise<T> {
  const prev = chains.get(profile.dir) ?? Promise.resolve();
  const run = prev.then(async () => {
    await launchChrome(startUrl, profile);
    const { browser, context } = await attach(profile, startUrl);
    // A hidden Chrome: for as long as the job runs, anything that shows it is hidden again.
    const pid = await hiddenPid(browser);
    const stopWatching = pid ? keepHidden(pid) : () => {};
    try {
      return await fn(context);
    } finally {
      stopWatching();
      await browser.close().catch(() => {});
    }
  });
  chains.set(profile.dir, run.catch(() => {}));
  return run;
}

/** Reuse the tab already on this platform's site, otherwise open a new one. */
export async function pageFor(context: BrowserContext, hostMatch: RegExp): Promise<Page> {
  const onSite = context.pages().filter((p) => hostMatch.test(p.url()));
  if (!(await hiddenPid(context.browser()))) return onSite[0] ?? (await context.newPage());
  // Hidden: a tab that sits behind another tab can only be raised by bringing Chrome
  // forward, so only a tab that is showing in its own window is reused. Any other tab is
  // left exactly as it is and never closed: another program may be in the middle of a post
  // in it. This job gets a fresh window of its own.
  for (const page of onSite) if (await tabShowing(page)) return page;
  return openPage(context);
}
