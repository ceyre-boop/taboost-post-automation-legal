import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { APP_DIR } from "./config.ts";
import { REPLIES_A_DAY, allowedHandle, cleanHandle, onlyOurs, readComments, repliesToday, replyTo, takeReply } from "./comments.ts";

const id = (n: number) => `UgxTestComment${String(n).padStart(12, "0")}`;
const file = (name: string) => join(APP_DIR, name);

test("only Northbound's own sets may read or answer comments", async () => {
  for (const a of ["", "taboost", "skyler", "buddy2"]) assert.throws(() => onlyOurs(a), /only answered from Northbound's own/);
  for (const a of ["buddy", "northbound", "Northbound"]) onlyOurs(a);
  await assert.rejects(readComments(["2CaeaLasMC0"]), /only answered from Northbound's own/); // these tests run as no set
  await assert.rejects(replyTo("2CaeaLasMC0", id(1), "hi"), /only answered from Northbound's own/);
});

test("nobody speaks until the channel is named", () => {
  mkdirSync(APP_DIR, { recursive: true });
  rmSync(file("youtube-handle.txt"), { force: true });
  assert.throws(allowedHandle, /not named yet/);
  writeFileSync(file("youtube-handle.txt"), "two words\n");
  assert.throws(allowedHandle, /not named yet/);
  writeFileSync(file("youtube-handle.txt"), "BuddyTheRobot\n");
  assert.equal(allowedHandle(), "@buddytherobot");
  assert.equal(cleanHandle("@BuddyTheRobot "), "@buddytherobot");
  rmSync(file("youtube-handle.txt"));
});

test("one answer per comment, a few a day, and a broken list stops everything", () => {
  rmSync(file("comment-replies.json"), { force: true });
  takeReply(id(1));
  assert.throws(() => takeReply(id(1)), /already answered/);
  for (let n = 2; n <= REPLIES_A_DAY; n++) takeReply(id(n));
  assert.equal(repliesToday(), REPLIES_A_DAY);
  assert.throws(() => takeReply(id(99)), /the most for one day/);
  // the next day there is room again, and yesterday's answers are still remembered
  writeFileSync(file("comment-replies.json"), JSON.stringify({ day: "2020-01-01", count: 5, sent: { [id(1)]: "x" } }));
  assert.equal(repliesToday(), 0);
  assert.throws(() => takeReply(id(1)), /already answered/);
  writeFileSync(file("comment-replies.json"), "{broken");
  assert.throws(() => takeReply(id(7)));
  rmSync(file("comment-replies.json"));
});

test("ready refuses a set whose Chrome would open on screen", () => {
  const r = spawnSync(process.execPath, ["src/cli.ts", "ready"], { encoding: "utf8", env: { ...process.env, POSTER_HIDDEN: "0" } });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /Hidden mode is off/);
});
