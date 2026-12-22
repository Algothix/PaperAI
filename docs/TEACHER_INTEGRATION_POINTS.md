# Paper AI Teacher Platform — Integration Points (Pending Approval)

Per the isolation contract, **none** of the changes below have been applied to existing Paper AI files. Each item is an additive proposal awaiting owner approval.

---

## 1. Student Navigation & Profile Entry Points
- **`index.html`** *(Applied per user request)*: Added hero Teacher Platform announcement pill, `#teacher-platform` 4-card feature spotlight (`Open Teacher Dashboard` & `Create a Test` CTAs), and a Teacher FAQ entry.
- **`profile.html`**: Add an optional `"Teacher Portal"` card linking signed-in users to `/teacher/` so educators can also jump straight from Profile.
- **`js/ui.js` (`renderBottomNav` desktop sidebar footer)**: Optionally add a single link `"Teacher Portal →"` to `/teacher/` alongside `"About Paper AI"`.

## 2. Teacher Setup & Creation Shortcut
- Every signed-in Paper AI user is automatically verified as an educator without an admin queue (`/teacher/admin.html` has been removed). Optionally link `/teacher/create.html` directly from the dashboard CTA inside `profile.html`.

## 3. Existing Account Deletion & Data Export Hooks
- **`api/delete-account.js` (`deleteAccountWithDeps`)**: Call `await deleteTeacherAccountDataWithDeps({ db, uid, payload: { confirm: true } })` from [`api/teacher/_handlers/teacher-delete-account-data.js`](../api/teacher/_handlers/teacher-delete-account-data.js) inside `delete_user_tree` cleanup so deleting a student+teacher account removes `teachers/{uid}`, `teacherDraftQuotas/{uid}`, owned tests/results, pending `bankSubmissions`, and anonymizes approved bank submissions in one atomic flow. *(See [`docs/OPEN_QUESTIONS.md`](./OPEN_QUESTIONS.md) #3 regarding unreleased student result windows.)*
- **`profile.html` (`Download my data`)**: Optionally fetch `GET /api/teacher/teacher-export-data` when the signed-in user has Teacher Platform data and embed the returned JSON under `teacherPlatform` inside the downloaded account export bundle. *(Currently available standalone on `/teacher/profile.html`.)*

## 4. Teacher BYOK Route Registration
- **`js/byok.js` (`BYOK_AI_ROUTES`)**: Optionally include `"/api/teacher/teacher-generate"` in `BYOK_AI_ROUTES` so `apiPost` attaches `X-User-Gemini-Key` automatically (currently handled safely by `/teacher/js/teacher-api.js` calling exported `getByokRequestHeaders()`).

## 5. Deployment Config (`vercel.json`) — Turnstile & Function Duration
- **`vercel.json` (`Content-Security-Policy`)**: Adding Cloudflare Turnstile (`TEACHER_TURNSTILE_ENABLED = true`) requires whitelisting `https://challenges.cloudflare.com` in `script-src`, `frame-src`, and `connect-src`. Until approved, `TEACHER_TURNSTILE_ENABLED` stays `false` because `vercel.json` HTTP CSP headers cannot be relaxed by page `<meta>` tags.
- **`vercel.json` (`functions`)**: Optionally add `"api/teacher/[route].js": { "maxDuration": 60 }` alongside existing function entries (already declared in `export const config = { maxDuration: 60 }` inside `api/teacher/[route].js`).

## 6. Optional Composite Indexes (`firestore.indexes.json`)
- Currently all Teacher Platform queries use single-field equality + `limit()` with server-side JS sorting and require **zero** composite indexes. If a teacher later exceeds 200+ tests, adding `(ownerUid ASC, updatedAt DESC)` on `teacherTests` and `(status ASC, appliedAt DESC)` on `teachers` in `firestore.indexes.json` is recommended.
