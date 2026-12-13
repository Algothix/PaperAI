# Paper AI Teacher Platform — Open Questions & Future Enhancements

Items intentionally left open or deferred (P2) without altering `main` files or violating the free-only constraint:

1. **Cloudflare Turnstile Bot Protection Activation (`TEACHER_TURNSTILE_ENABLED`):**
   - Server verification hooks are ready behind `TEACHER_TURNSTILE_ENABLED` (`teacher-config.js`), currently `false` because enabling Turnstile requires adding `https://challenges.cloudflare.com` to the global `Content-Security-Policy` in `vercel.json` (an isolated integration point listed in `docs/TEACHER_INTEGRATION_POINTS.md`).
   - *Decision needed:* Approve updating `vercel.json` CSP and setting `TEACHER_TURNSTILE_ENABLED=true` + `TURNSTILE_SECRET_KEY` on Vercel when deploying.

2. **Optional Teacher Attribution Opt-In in `questionBank`:**
   - Currently Section 5.7 keeps teacher identity strictly omitted from `questionBank/{hash}` (`showAuthorName: false`).
   - *Decision needed:* Should Paper AI later add a profile toggle allowing verified teachers to display `"Contributed by <Name>"` on approved bank questions?

3. **Result Deletion & Account Deletion Interaction for Active Classes:**
   - Currently `teacher-delete-account-data` deletes all tests and `results` owned by a teacher when they delete their Teacher Platform data.
   - *Decision needed:* If students still have unreleased results within the test window when a teacher deletes their account, should results be retained until `resultsReleaseAt` or wiped immediately with the test?

4. **P2 Optional Student & Assessment Features (Deferred Pending Core Rollout):**
   - `Google Sign-In Required` student access mode (using Firebase Auth strictly to bind 1 Google UID per test attempt).
   - `Report this test` flag link on `/t/index.html` feeding the owner moderation queue on `/teacher/admin.html`.
   - `Delete my result` self-service action for guests holding their private `/t/result/?k=<token>` token.
