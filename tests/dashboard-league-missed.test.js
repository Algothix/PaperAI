import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { NAV_ITEMS } from "../js/ui.js";
import { computeLeagueTopOnePercentStats } from "../js/gamification-config.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");

test("NAV_ITEMS includes League tab linking to league.html with emoji_events icon", () => {
  const leagueItem = NAV_ITEMS.find((i) => i.id === "league");
  assert.ok(leagueItem, "Expected league item in NAV_ITEMS");
  assert.equal(leagueItem.label, "League");
  assert.equal(leagueItem.href, "league.html");
  assert.equal(leagueItem.icon, "emoji_events");
  assert.equal(NAV_ITEMS.length, 6);
});

test("ui.js bottom nav uses grid-cols-6 and league.html activates league tab", () => {
  const uiSrc = fs.readFileSync(path.join(ROOT, "js/ui.js"), "utf8");
  assert.match(uiSrc, /grid-cols-6/);

  const leagueHtml = fs.readFileSync(path.join(ROOT, "league.html"), "utf8");
  assert.match(leagueHtml, /activeTab:\s*"league"/);
});

test("index.html includes student dashboard League position, Top 1% XP target, and Most Missed card", () => {
  const indexHtml = fs.readFileSync(path.join(ROOT, "index.html"), "utf8");
  for (const id of [
    "dashLeagueCard",
    "dashLeaguePosBig",
    "dashLeagueTop1XpBig",
    "dashLeagueTop1Bar",
    "dashMostMissedCard",
    "dashMostMissedList",
    "dashMostMissedCta",
  ]) {
    assert.ok(indexHtml.includes(`id="${id}"`), `Missing #${id} in index.html`);
  }
  assert.ok(indexHtml.includes('href="top-questions.html"'), "Expected Most Missed CTA link");
  assert.ok(indexHtml.includes('href="league.html"'), "Expected League CTA link");
});

test("computeLeagueTopOnePercentStats computes rank and XP required for Top 1% accurately", () => {
  const members = {
    u1: { uid: "u1", xpWeek: 420 },
    u2: { uid: "u2", xpWeek: 310 },
    u3: { uid: "u3", xpWeek: 180 },
    u4: { uid: "u4", xpWeek: 120 },
    u5: { uid: "u5", xpWeek: 90 },
  };

  const resRank3 = computeLeagueTopOnePercentStats({ members, uid: "u3", myXpWeek: 180 });
  assert.equal(resRank3.joinedCohort, true);
  assert.equal(resRank3.cohortReady, true);
  assert.equal(resRank3.rank, 3);
  assert.equal(resRank3.totalMembers, 5);
  assert.equal(resRank3.top1Count, 1);
  assert.equal(resRank3.top1ThresholdXp, 420);
  assert.equal(resRank3.xpToTop1, 240);
  assert.equal(resRank3.inTop1, false);
  assert.equal(resRank3.progressPct, 43);

  const resLeader = computeLeagueTopOnePercentStats({ members, uid: "u1", myXpWeek: 420 });
  assert.equal(resLeader.rank, 1);
  assert.equal(resLeader.inTop1, true);
  assert.equal(resLeader.xpToTop1, 0);
  assert.equal(resLeader.progressPct, 100);
});

test("computeLeagueTopOnePercentStats handles ties, 100+ cohorts, unjoined users, and 0 XP cohorts", () => {
  const tiedMembers = [
    { uid: "a", xpWeek: 200 },
    { uid: "b", xpWeek: 200 },
    { uid: "c", xpWeek: 100 },
  ];
  const resTiedSecond = computeLeagueTopOnePercentStats({ members: tiedMembers, uid: "b", myXpWeek: 200 });
  assert.equal(resTiedSecond.rank, 2);
  assert.equal(resTiedSecond.inTop1, false);
  assert.equal(resTiedSecond.xpToTop1, 1);
  assert.equal(resTiedSecond.cohortReady, false);

  const largeCohort = Array.from({ length: 120 }, (_, i) => ({
    uid: `u${i}`,
    xpWeek: 1200 - i * 10,
  }));
  // ceil(120 * 0.01) = 2 -> top1Count = 2 -> rank #2 is inside Top 1%
  const resTop2 = computeLeagueTopOnePercentStats({ members: largeCohort, uid: "u1", myXpWeek: 1190 });
  assert.equal(resTop2.top1Count, 2);
  assert.equal(resTop2.rank, 2);
  assert.equal(resTop2.inTop1, true);
  assert.equal(resTop2.xpToTop1, 0);

  const resUnjoined = computeLeagueTopOnePercentStats({ members: tiedMembers, uid: "missing", myXpWeek: 50 });
  assert.equal(resUnjoined.joinedCohort, false);
  assert.equal(resUnjoined.rank, null);
  assert.equal(resUnjoined.top1ThresholdXp, 200);

  const zeroCohort = {
    x1: { uid: "x1", xpWeek: 0 },
    x2: { uid: "x2", xpWeek: 0 },
  };
  const resZero = computeLeagueTopOnePercentStats({ members: zeroCohort, uid: "x1", myXpWeek: 0 });
  assert.equal(resZero.inTop1, false);
  assert.equal(resZero.xpToTop1, 1);
});

test("Every page loading NAV_ITEMS via Material Symbols includes emoji_events icon", () => {
  const htmlFiles = fs.readdirSync(ROOT).filter((f) => f.endsWith(".html"));
  for (const file of htmlFiles) {
    const content = fs.readFileSync(path.join(ROOT, file), "utf8");
    const match = content.match(/icon_names=([^"&]+)/);
    if (!match) continue;
    const names = match[1].split(",");
    assert.ok(names.includes("emoji_events"), `${file} missing emoji_events in Material Symbols icon_names`);
  }
});
