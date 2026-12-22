#!/usr/bin/env node
/**
 * Post-deploy smoke verification for Paper AI on Vercel (or local `vercel dev`).
 *
 * Usage:
 *   node scripts/smoke.mjs --base https://paperaitestgenerator.vercel.app [--token <FIREBASE_ID_TOKEN>]
 *   BASE_URL=http://localhost:3000 TEST_ID_TOKEN=... node scripts/smoke.mjs
 */

import assert from "node:assert/strict";

function parseArgs(argv) {
  const args = {};
  for (let i = 2; i < argv.length; i++) {
    const k = argv[i];
    if (k === "--base" && argv[i + 1]) args.base = argv[++i];
    else if (k === "--token" && argv[i + 1]) args.token = argv[++i];
  }
  return args;
}

const args = parseArgs(process.argv);
const baseUrl = String(args.base || process.env.BASE_URL || "http://localhost:3000").replace(/\/+$/, "");
const testToken = String(args.token || process.env.TEST_ID_TOKEN || "").trim();

async function checkStaticPages() {
  for (const page of ["/", "/practice", "/notebook", "/progress", "/profile", "/about"]) {
    const res = await fetch(`${baseUrl}${page}`);
    assert.equal(res.status, 200, `Expected 200 for ${page}, got ${res.status}`);
  }
  console.log("✔ Static pages (cleanUrls) returned 200");
}

async function checkHistoryRedirect() {
  const res = await fetch(`${baseUrl}/history.html`, { redirect: "manual" });
  assert.ok(res.status >= 300 && res.status < 400, `Expected redirect for /history.html, got ${res.status}`);
  const loc = res.headers.get("location") || "";
  assert.match(loc, /progress\.html\?tab=history/);
  console.log("✔ /history.html redirect verified:", loc);
}

async function checkUnauthenticatedApi() {
  const res = await fetch(`${baseUrl}/api/session-start`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Origin: baseUrl,
    },
    body: JSON.stringify({ exam: "jee" }),
  });
  assert.equal(res.status, 401, `Expected 401 on unauthenticated /api/session-start, got ${res.status}`);
  const corsOrigin = res.headers.get("access-control-allow-origin") || "";
  assert.notEqual(corsOrigin, "*", "CORS Access-Control-Allow-Origin must NEVER be wildcard *");
  console.log("✔ Unauthenticated /api/session-start returns 401 and CORS is non-wildcard");
}

async function checkPublicTestimonialsCache() {
  const res = await fetch(`${baseUrl}/api/public-testimonials`, {
    headers: { Origin: baseUrl },
  });
  assert.equal(res.status, 200, `Expected 200 on /api/public-testimonials, got ${res.status}`);
  const cc = res.headers.get("cache-control") || "";
  assert.match(cc, /s-maxage=600/, `Expected s-maxage=600 in Cache-Control, got "${cc}"`);
  const corsOrigin = res.headers.get("access-control-allow-origin") || "";
  assert.notEqual(corsOrigin, "*");
  const json = await res.json();
  assert.equal(json.ok, true);
  console.log("✔ /api/public-testimonials returns 200 with CDN cache headers:", cc);
}

async function checkAuthenticatedApi() {
  if (!testToken) {
    console.log("ℹ Skipping authenticated check (no --token / TEST_ID_TOKEN supplied)");
    return;
  }
  const res = await fetch(`${baseUrl}/api/sync-gamification`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${testToken}`,
      Origin: baseUrl,
    },
    body: JSON.stringify({ tz: "Asia/Kolkata" }),
  });
  assert.equal(res.status, 200, `Expected 200 on authenticated /api/sync-gamification, got ${res.status}`);
  const data = await res.json();
  assert.equal(data.ok, true);
  console.log("✔ Authenticated /api/sync-gamification succeeded");
}

(async () => {
  await checkStaticPages();
  await checkHistoryRedirect();
  await checkUnauthenticatedApi();
  await checkPublicTestimonialsCache();
  await checkAuthenticatedApi();
  console.log("All smoke checks passed for", baseUrl);
})().catch((err) => {
  console.error("Smoke check failed:", err?.message || err);
  process.exit(1);
});
