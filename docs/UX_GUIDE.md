# Paper AI — UX States, Accessibility & Interaction Guide

> **Status:** Living contributor reference matching the completed Phase 1–4 UX State & WCAG 2.2 AA implementation across the Student App, Strict Exam Arena, Generators, Mistake Notebook, League, Profile, Feedback, Teacher Portal (`/teacher/*`), and Guest Classroom Tests (`/t/*`).

---

## 1. Design Tokens & Palette Mapping (Golden Rule)

Paper AI preserves the Stitch editorial-grid aesthetic (**square corners, `2px` Ink borders, hard offset Ink shadows, `Space Grotesk` / `Newsreader` / `IBM Plex Mono`**) in both Light and Dark mode (`css/paper.css`, `js/tailwind-config.js`). Never introduce blue rounded Material/iOS buttons or change base palette hues.

| Guide Pattern | Paper AI Implementation |
|---|---|
| **Primary action** | `.paper-btn-primary` — Ink `#0B1D33` fill, Paper `#F7F4EC` text, ExamRed `#B23327` hover, `4px 4px 0` shadow (`2px 2px 0` hover/active press shift). Inverted `#E2E8F0` / `#0B131E` in Dark Mode. |
| **Secondary action** | `.paper-btn-secondary` — Transparent fill, `2px` Ink `#0B1D33` border, inverts on hover. |
| **Destructive action** | `.paper-btn-danger` — ExamRed `#B23327` fill, Paper `#F7F4EC` text, dark hover `#96281E`. Used only inside explicit confirmations or high-impact irreversible controls. |
| **Success** | `.bg-emerald-aa` (`#047857` fill, `#FFFFFF` text) / `.bg-emerald-tint` + `.text-emerald` (`#047857` light / `#6EE7B7` dark) paired with icon (`check_circle` / `verified`) or text — never color alone. |
| **Errors & warnings** | `.text-examred` / `.border-examred` (`#B23327` light / `#FCA5A5` dark) + Material icon (`warning` / `error`). **Never use amber (`#F59E0B`) for warnings or timeouts** — amber is reserved exclusively for XP rewards, star icons, and the Exam marked-for-review indicator. |
| **XP / reward amber text** | `.text-amber-aa` (`#B45309` light = `5.02:1` on white; `#FBBF24` dark). |
| **Info / stale / cached / neutral wait** | `.bg-gridline` (`#DCE6F0` light; `#1A2B3F` dark via `body.dark .bg-gridline`) + `.border-control-aa` (`#5B6472` light / `#94A3B8` dark) + `.text-ink` + `schedule` / `info` / `sync` icon. |
| **Touch & focus targets** | Minimum `24×24px` everywhere via `.hit-target-24`; minimum `44×44px` on primary phone controls via `.hit-target-44-mobile` / `min-h-[44px]`. Crisp `:focus-visible` outline (`#1E4C8A` light / `#93C5FD` dark) + `scroll-margin-top: 5rem; scroll-margin-bottom: 5.5rem` so focus is never clipped under sticky bars. |

---

## 2. Strict Exam & Guest Test Exceptions

Inside an active timed assessment (`body.strict-exam-active`, `js/strict-exam.js`, `t/js/guest-exam.js`):

1. **Offline & Reconnecting:** Answer changes save locally first (`createDraftBackupStore`) and queue cleanly with retry attempt counters (`UX_STRINGS.reconnecting.attempt`). The UI must always tell the student honestly: *"Your timer keeps running on the server. No extra time, no pause."*
2. **Submit Timeout:** Never ask a student to blindly resubmit on `408`/`504`. Offer **`Check status`** backed by idempotent server keys (`idempotencyKey`, `seq`) so the server reconciles completion without double-counting.
3. **Leaving the Page:** Navigation/tab switching/fullscreen exit is treated as a monitored proctoring violation — **not** an Unsaved Changes prompt. The caution modal requires an explicit decision (`Resume Fullscreen` or `Submit & Exit`) and disables `Escape` and backdrop click dismissal.
4. **Routine Actions vs Submit:** Option selection and Mark for Review occur with zero confirmation. Clearing an answer (`#arenaClearBtn`) triggers a 5s `showUndoToast`. Only the final submit opens `confirmDangerDialog` showing answered, unanswered, and marked counts.
5. **Defer Updates & Maintenance:** `initVersionAndStatusMonitor()` checks `document.body.classList.contains("strict-exam-active")`. It **never** shows deployment refresh banners, maintenance notices, or page reloads while an exam is active; deferred banners appear immediately when `paper:exam-ended` fires after submission. Starting *new* exams is blocked cleanly when `/status.json` flags `maintenance: true`.
6. **Zero Clutter:** No XP badges, streaks, or promotional cards inside exam runners.

---

## 3. Shared Component API (`js/ui-states.js`, `js/ux-strings.js`, `js/ui.js`)

All new state copy lives in `UX_STRINGS` (`js/ux-strings.js`), keeping prose plain, non-blaming, and ready for future Hindi/Marathi localization.

| Component / Helper | File | Purpose & Behavior |
|---|---|---|
| `openAccessibleModal` | `js/ui-states.js:25` | `role="dialog"`/`"alertdialog"`, `aria-modal="true"`, Tab focus trap, Escape/backdrop rules, focus restoration to trigger; returns callable `close()` with `.close`. |
| `showAccessibleActionModal` | `js/ui-states.js:136` | High-level dialog returning a `Promise` resolving to chosen `action.id ?? null` (plus `.close` handle). |
| `confirmDangerDialog` | `js/ui-states.js:238` | Focused safe-default destructive dialog with named subject and explicit action verbs (`Delete test`, `Submit Exam`). |
| `confirmUnsavedChangesDialog` | `js/ui-states.js:279` | Offers `Keep editing` (safe default), `Discard changes`, and optional `Save draft`. |
| `confirmConflictDialog` | `js/ui-states.js:326` | Version mismatch (`409 VERSION_CONFLICT`): `Review latest` (`"review"`), `Save as copy` (`"save_copy"`), or `Overwrite with mine` (`"keep_mine"`). |
| `setButtonBusy` | `js/ui-states.js:384` | Disables button, sets `aria-busy="true"`, renders inline spinner + label, returns a restore callback. |
| `renderStatusBanner` | `js/ui-states.js:407` | Top offline (`role="alert"`), reconnecting (`role="status"`), error, or neutral info banner with optional action button. |
| `createSyncStatusController` | `js/ui-states.js:466` | Tracks `Saved on this device`, `Syncing to server...`, `Synced to server`, and `Sync failed — Retry`. |
| `startCountdownLock` | `js/ui-states.js:530` | Server-driven `retryAfterSec` / `resetAt` lock (`429`) that ticks down cleanly and auto-enables at zero without reload. |
| `bindFieldValidation` | `js/ui-states.js:561` | Validates on `blur` (and re-checks on `input` while invalid), sets `aria-invalid` + `aria-describedby`, never clears typed input. |
| `createDraftBackupStore` | `js/ui-states.js:605` | `sessionStorage` draft backup that strips `apiKey`, `token`, `secret`, `password`, and `pin` keys; provides `.save()`, `.read()`, `.load()`, `.clear()`. |
| `bindBeforeUnloadGuard` | `js/ui-states.js:653` | Warns on browser leave when `isDirtyFn()` is true (automatically skipped during `.strict-exam-active`). |
| `renderEmptyState` | `js/ui-states.js:680` | Friendly zero-data card (never styled as error), optional pencil mascot (`js/mascot.js`), one clear CTA. |
| `renderNoResultsState` | `js/ui-states.js:732` | Distinct filtered-empty card showing active query/filter pills + `Clear filters` button. |
| `renderLoadingSkeleton` | `js/ui-states.js:780` | Sets `aria-busy="true"`, `sr-only` status announcement, layout-matched `cards`/`list`/`table` bars (`motion-safe:animate-pulse`). |
| `renderErrorState` | `js/ui-states.js:839` | `role="alert"` ExamRed square card with plain cause and optional `Try again` callback (no raw JSON/stack traces). |
| `renderPermissionDeniedState` | `js/ui-states.js:881` | Adapts cleanly to `401` sign-in, `403` ownership restriction, or suspended educator access with safe navigation CTAs. |
| `renderStaleDataBar` | `js/ui-states.js:953` | Shows `Updated X min ago`, cached notice after threshold, and manual `Refresh` button (`bg-gridline`). |
| `retryWithBackoff` | `js/ui-states.js:1008` | Exponential retry helper honoring `AbortSignal` and HTTP status retryability. |
| `showUndoToast` | `js/ui-states.js:1063` | Bottom `role="status"` toast with accessible `Undo` button, hover/focus countdown pause, and safe commit on expiry/supersedence. |
| `runOptimisticUpdate` | `js/ui-states.js:1171` | Immediate low-risk state update with automatic rollback and `error` toast if server commit fails. |
| `buildFirstTimeChecklistModel` & `renderFirstTimeChecklist` | `js/ui-states.js:1197`, `1226` | Week-1 3-step checklist built solely from persisted completions (`firstTest`, `reviewMistake`, `planWeekend`) + `Skip for now`. |
| `initVersionAndStatusMonitor` | `js/ui-states.js:1325` | Static `/version.json` & `/status.json` poller (5 min interval, `cache: "no-store"`), defers during exams. |
| `renderStepper` | `js/ui.js:758` | Responsive 2–7 column progress stepper with `role="progressbar"` counts, background notice, `Stop generation` cancel hook, and retry alert. |

---

## 4. Paper AI 35-State Reference Matrix

| # | State | Shared Component & Copy | Where Applied (incl. N/A Notes) |
|---|---|---|---|
| 1 | **Empty** | `renderEmptyState` (`UX_STRINGS.p1.empty`) | Student Hub (`index.html`, `progress.html`), `notebook.html` (Mistakes, Vault, Revision), `top-questions.html`, `league.html`, `teacher/index.html`, `teacher/tests.html`, `teacher/test.html`. N/A on test setup forms (`*-generator.html`) and guest error screens. |
| 2 | **Loading** | `renderLoadingSkeleton` (`aria-busy="true"`) + `setButtonBusy` | `progress.html`, `notebook.html`, `top-questions.html`, `league.html`, `profile.html`, `teacher/index.html`, `teacher/tests.html`, `teacher/test.html`, `t/index.html`. |
| 3 | **Saving** | `setButtonBusy` (`UX_STRINGS.common.saving`) + server idempotency | `onboarding.js`, `profile.html`, `feedback.html`, `notebook.html`, `teacher/apply.html`, `teacher/create.html`, `teacher/test.html`, `teacher/tests.html`, `teacher/profile.html`. Exam uses Sync (`#32`). |
| 4 | **Progress** | `renderStepper` (`role="progressbar"`) | `jee-generator.html`, `neet-generator.html`, `mht-cet-generator.html`, `js/api.js`, `teacher/js/teacher-create.js` (2-step AI gen), `notebook.html`, `t/index.html`. |
| 5 | **Error** | `renderErrorState` / `showAccessibleActionModal` | All async loaders & mutations (`notebook.html`, `top-questions.html`, `progress.html`, `league.html`, `profile.html`, generators, `/teacher/*`, `/t/*`); raw JSON errors sanitized in `guest-exam.js`. |
| 6 | **Permission denied** | `renderPermissionDeniedState` (`UX_STRINGS.p1.permissionDenied`) | `admin.html` (`403`), `teacher/js/teacher-ui-helpers.js` (`renderTeacherAccessDenied` for `401`, ownership `403`, or suspension), `api.js`. |
| 7 | **Success** | `showToast(..., "success")` + result cards | Published link card (`teacher-create.js`), submitted screen (`t/index.html`), `feedback.html`, `profile.html` deletion, scorecard/rewards. |
| 8 | **No results** | `renderNoResultsState` + `Clear filters` | `notebook.html` (Mistakes), `top-questions.html`, `progress.html` (History), `admin.html`, `teacher/tests.html`, `teacher/create.html` (`#wizardTopicSearch`), `teacher/test.html` (student search). |
| 9 | **Validation** | `bindFieldValidation` (`UX_STRINGS.validation`) | `feedback.html`, `profile.html` (BYOK + Delete), `onboarding.js`, `teacher/apply.html`, `teacher/create.html`, `t/index.html` (`joinNameInput`, `joinEmailInput`). |
| 10 | **Warning** | `confirmDangerDialog` / `.paper-btn-danger` | Account deletion (`profile.html`), test delete (`teacher/tests.html`), close early / regenerate code / reset attempt (`teacher/test.html`), guest last-5-min & strict caution banners. |
| 11 | **Offline** | `renderStatusBanner(..., { kind: "offline" })` + `createDraftBackupStore` | Global headers (`#paperOfflineBanner`, `#teacherOfflineBanner`), `strict-exam.js` & `guest-exam.js` (local answer queue + server-clock notice). |
| 12 | **Reconnecting** | `renderStatusBanner` + `UX_STRINGS.reconnecting` | `strict-exam.js`, `guest-exam.js`, `js/api.js` batch backoff, `teacher-create.js` draft autosave recovery. |
| 13 | **Session expired** | `createDraftBackupStore` + `401` token refresh & safe prompt | `js/api.js`, `teacher/js/teacher-api.js`, `teacher/js/teacher-create.js` (non-sensitive draft backup), `strict-exam.js` & `guest-exam.js` token states. |
| 14 | **Unsaved changes** | `confirmUnsavedChangesDialog` + `bindBeforeUnloadGuard` | `onboarding.js`, `feedback.html`, `profile.html`, `teacher/create.html`, `teacher/apply.html`. N/A inside active exams (covered by strict violation rules). |
| 15 | **Partial success** | `UX_STRINGS.p1.partialSuccess` | `generateAndVerifySession` (`Use X ready questions` vs `Retry remaining`), `teacher-editor.js` CSV import breakdown, `teacher-test.js` (`Queued X / Skipped Y` bank submit), `notebook-export/ui.js`. |
| 16 | **Disabled** | Disabled semantics + adjacent prerequisite text | `onboarding.js`, `profile.html`, `practice.html`, `teacher-create.js` (weekly quota / missing fields), `teacher/tests.html` delete guard. |
| 17 | **Confirmation** | `confirmDangerDialog` (named subject + action verbs) | Submit exam (with counts), delete account, delete test, publish freeze, reset attempt, close early, regenerate share code, revoke invite, remove mistake card. |
| 18 | **Timeout** | `UX_STRINGS.timeout` + `Check status` | `js/api.js` / `teacher-api.js` client timeouts (`408`/`504`) + `strict-exam.js` & `guest-exam.js` submit recovery modal preventing double-submission. |
| 19 | **Conflict** | `confirmConflictDialog` + `version` check | `teacher-create.js` ↔ `teacher-draft-save.js` (`409 VERSION_CONFLICT` with `Review`, `Keep mine`, `Save as copy`), `409 SESSION_MOVED` across strict/guest exam tabs. |
| 20 | **Upload / Download** | `safeBuildQrSvgString` / `downloadQrPng` / CSV / `.md` / `.png` / `.ics` | `teacher-qr.js` (safe payload limit message), `teacher-result-cards.js`, `teacher-test.js` CSV, `notebook-export/ui.js` (outcome counts), `guest-ics.js`. |
| 21 | **Background processing** | `UX_STRINGS.p1.background` | Generator & Teacher AI steppers honestly clarify keeping tab open; bank verification & expired session purge note background server completion. |
| 22 | **Cancelled** | `AbortController` + `UX_STRINGS.p1.cancelled` | Student generators (`jee`/`neet`/`mht-cet`) and Teacher AI draft generator (`teacher-create.js`) stop fetches cleanly and report whether session quota was spent. |
| 23 | **Maintenance** | [maintenance.html](file:///H:/Paper%20AI/maintenance.html) + [status.json](file:///H:/Paper%20AI/status.json) | Displays IST & UTC return times + external status link; deferred during running strict/guest exams. |
| 24 | **First-time user** | `buildFirstTimeChecklistModel` + `renderFirstTimeChecklist` | Post-onboarding 3-step Week-1 checklist in `index.html` (`firstTest`, `reviewMistake`, `planWeekend`) with `Skip for now`. |
| 25 | **Completion** | `UX_STRINGS.p2.completion` | Onboarding completion summary (never re-prompts), Step 7 published test summary (`teacher-create.js`), post-test scorecards, SRS summary. |
| 26 | **Hover, focus, pressed** | `:focus-visible`, `scroll-margin`, `.paper-btn-*:active` | Consistent across `css/paper.css`, `teacher/css/teacher.css`, Light & Dark themes, star ratings (`feedback.html`), and mobile/tablet navs (`js/ui.js`). |
| 27 | **Instant update & Undo** | `runOptimisticUpdate` | Vault star buttons (`js/vault.js`), Mistake tag & resolve (`notebook.html`), Recall/Vault notes, Archive test (`teacher-tests.js`). |
| 28 | **Undo** | `showUndoToast` (`UX_STRINGS.p2.undo`) | Vault unstar (`notebook.html`, `js/vault.js`), Mistake resolve (`notebook.html`), cleared notes, Exam Clear Answer (`guest-exam.js`), delete draft question (`teacher-editor.js`), archive test (`teacher-tests.js`). |
| 29 | **Too many requests** | `startCountdownLock` (`UX_STRINGS.rateLimit`) | Live `retryAfterSec` / `resetAt` countdowns on `feedback.html`, `teacher-create.js`, `index.html` & `practice.html` quota windows, auto-unlocking at `0s`. |
| 30 | **Waiting in queue** | `UX_STRINGS.p1.queue` / `#guestWaitState` / `#resWaiting` | Honest server retry wait notice (no fake queue positions), guest open-window & `resultsReleaseAt` countdowns, bank verification review badges. |
| 31 | **Old data** | `renderStaleDataBar` (`UX_STRINGS.p1.oldData`) | `index.html`, `progress.html`, `league.html`, `teacher/js/teacher-dashboard.js`, `teacher/js/teacher-tests.js`, `teacher/js/teacher-test.js`, `admin.html`. |
| 32 | **Sync** | `createSyncStatusController` (`UX_STRINGS.sync`) | `strict-exam.js`, `guest-exam.js`, `teacher-create.js` draft save chip (`Saved on device` vs `Syncing` vs `Synced` vs `Sync failed — Retry`). |
| 33 | **Multi-step form** | Responsive `renderStepper` + preserved draft state | `onboarding.js` (3 steps), exam generators (3 steps), `teacher-create.js` (7-step wizard preserving state on Back; responsive mobile grids). |
| 34 | **Accessibility** | WCAG 2.2 AA (`docs/UX_STATE_AUDIT.md`, `css/paper.css`) | `.text-amber-aa`, `.bg-emerald-aa`, `.border-control-aa`, `.paper-btn-danger`, `.hit-target-24`, `.hit-target-44-mobile`, ARIA modal traps, live regions, `role="img"` gauges/charts, reduced-motion CSS. |
| 35 | **Update required** | `initVersionAndStatusMonitor` + [version.json](file:///H:/Paper%20AI/version.json) | Non-intrusive top `"New version available — Refresh now"` banner polling `/version.json` (no Service Worker; deferred until after `.strict-exam-active`). |

---

## 5. Server Idempotency & Draft Versioning

State-changing API endpoints accept `idempotencyKey` (in request JSON body or `Idempotency-Key` / `X-Idempotency-Key` header) via [`api/_lib/idempotency.js`](file:///H:/Paper%20AI/api/_lib/idempotency.js) and [`api/teacher/_lib/teacher-idempotency.js`](file:///H:/Paper%20AI/api/teacher/_lib/teacher-idempotency.js):

- Keys are scoped per `{uid/actor, route}` and hashed payloads (`computePayloadHash`), expiring after **`IDEMPOTENCY_TTL_MS` (`24 hours`)**.
- Concurrent duplicates return **`409 REQUEST_IN_FLIGHT`**; payload mismatches with a reused key return **`409 IDEMPOTENCY_CONFLICT`**.
- Only safe status + summary outcomes are cached (`sanitizeOutcomeForStorage` strips answer keys, tokens, secrets, and API keys).
- Teacher draft saves (`teacher-draft-save.js`) increment an integer `version` field and reject stale writes with **`409 VERSION_CONFLICT`**, surfaced to the user via `confirmConflictDialog`.
- Total Vercel Hobby functions remain within ceiling (**10 of 12**).

---

## 6. Contributor Checklist (Before Adding New Features)

1. **Reuse `js/ui-states.js` & `js/ux-strings.js`:** Never build custom `alert()`/`confirm()` calls, raw JSON error strings, or duplicate loading/empty/error cards.
2. **Respect Palette & Amber Rules:** Use `.paper-btn-primary`, `.paper-btn-secondary`, `.paper-btn-danger`, `.text-amber-aa` (rewards only), `.bg-emerald-aa`, and `.border-control-aa` (essential control boundaries only). Test both Light & Dark themes.
3. **Check All 4 Data States:** Every list/panel fetching data must implement `renderLoadingSkeleton` (`aria-busy="true"`), `renderEmptyState`, `renderNoResultsState` (with `Clear filters`), and `renderErrorState` (with Retry when safe).
4. **Add Idempotency Keys to Mutations:** Generate keys via `createIdempotencyKey(...)` once per user intent (never regenerate inside retry loops) and pass `{ idempotencyKey }` on POST/PATCH/DELETE calls.
5. **Protect Running Exams:** Any global notification, update prompt, or leave-guard must check `document.body.classList.contains("strict-exam-active")` and defer cleanly until `paper:exam-ended`.
6. **Verify Responsive & Keyboard Access:** Check `360px`, `390px`, `768px`, and `1440px` viewports, `>=24px` (`>=44px` mobile primary) touch targets, Tab order, Escape modal dismissal, and `prefers-reduced-motion: reduce`.
7. **Update [version.json](file:///H:/Paper%20AI/version.json) on Release & Keep [status.json](file:///H:/Paper%20AI/status.json) Current:** Bump `version` in `version.json` on deployment; toggle `status.json` + [maintenance.html](file:///H:/Paper%20AI/maintenance.html) for planned windows without introducing a Service Worker.
