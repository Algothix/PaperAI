# Paper AI — Question Generation System Architecture

This document explains how Paper AI generates, verifies, pools, launches, and grades mock tests across **JEE Main**, **JEE Advanced**, **NEET UG**, and **MHT-CET**. All details below reflect the actual backend implementation in this repository.

---

## 1. High-Level Flow

Paper AI uses a **bank-first, hybrid AI, blind-verified** pipeline so students get fast, accurate, syllabus-aligned mock tests while minimizing live LLM calls and preventing answer leaks.

```mermaid
flowchart TD
    A["Student configures test\n(exam, paper, class, chapters, count, difficulty)"] --> B["POST /api/session-start\n(Auth + sanitize + read-only quota check)"]
    B --> C["Query verified questionBank pool\n(BANK_FIRST_SHARE = 1.0, unseen first)"]
    C --> D{"Shortfall > 0?"}
    D -- "No (100% Bank Hit)" --> E["Session status = ready\n(0 live LLM calls)"]
    D -- "Yes (Need AI Qs)" --> F["POST /api/generate-batch\n(Build exam-specific prompt + schema)"]
    F --> G["Hybrid AI Router (api/_lib/gemini.js)\nShared: Groq → Gemini failover\nBYOK: Student's Gemini key only"]
    G --> H["normalizeQuestions()\n(Repair LaTeX/SMILES, enforce rules)"]
    H --> I["Atomic Tx: Save batch + charge testCount once"]
    I --> J["POST /api/verify-batch\n(Blind solve without claimedAnswer)"]
    J --> K{"verdict == accept AND\nanswersMatch()?"}
    K -- "Yes" --> L["Persist to sessions/{id}/batches\n+ Save to questionBank/{sha1}"]
    K -- "No" --> M["Reject question (do not serve/bank)"]
    E --> N["POST /api/exam-start\n(Shuffle, strip answers to examKeys/{id})"]
    L --> N
    N --> O["Student takes Strict / Simulator exam"]
    O --> P["POST /api/exam-submit\n(Authoritative server grading & finalization)"]
```

---

## 2. Exam & Question Bank Isolation (`api/_lib/exam-patterns.js`)

The backend separates every exam paper using a canonical `bankKey`:

| Exam / Paper | `exam` | `paper` | `bankKey` | `marksScheme` | Allowed Question Types |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **JEE Main** | `"jee"` | `"main"` | `"jee_main"` | `"nta_main_v2"` | `MCQ_SINGLE`, `NUMERICAL` only |
| **JEE Advanced** | `"jee"` | `"advanced"` | `"jee_advanced"` | `"iit_adv_v1"` | `MCQ_SINGLE`, `MCQ_MULTIPLE`, `NUMERICAL` |
| **NEET UG** | `"neet"` | `null` | `"neet"` | `"nta_neet_v1"` | `MCQ_SINGLE` only |
| **MHT-CET** | `"mhtcet"` | `null` | `"mhtcet"` | `"mahacet_v1"` | `MCQ_SINGLE` only |

- **Chapter Index Keys (`chapterKey`)** are scoped by `bankKey`, e.g.:
  - `jee_main:12:physics:electrostatics`
  - `jee_advanced:12:physics:electrostatics`
  - `neet:12th:botany:molecular_basis_of_inheritance`
  - `mhtcet:12th:physics:rotational_dynamics`
- **Redis Pool Key Helper (`buildPoolCacheKey`)** produces `pool:jee_main:...` vs `pool:jee_advanced:...` (never collapsing into `pool:jee:...`). *Note: Redis is not currently active in this repository (`api/_lib/redis.js` is absent); Firestore is the sole source of truth.*
- **Legacy Untagged Safety:** Old `questionBank` documents with `exam: "jee"` and no `bankKey`/`paper` are strictly excluded from both `jee_main` and `jee_advanced` queries.

---

## 3. Step-by-Step Backend Pipeline

### Step 1 — Session Initialization (`POST /api/session-start`)
**File:** `api/_handlers/session-start.js`

1. **Authenticate & Validate:** Verifies Firebase ID token (`authenticateRequest`). Validates `exam` (`jee`, `neet`, `mhtcet`), `numQuestions` (`1–180`), and sanitizes selected subjects/topics via `sanitizeSubjectsForExam()` (strips injection patterns, normalizes canonical syllabus names, caps selections).
2. **Resolve Key Mode:** Checks optional BYOK headers (`extractByokHeaders`).
   - `keyMode: "byok"` uses only the student's Gemini API key and enforces an hourly session cap (`HOURLY_BYOK_SESSION_CAP`) to protect hosting.
   - `keyMode: "shared"` uses the server's configured AI providers.
3. **Resolve Canonical Blueprint:** For JEE, assigns `paper` (`"main"` or `"advanced"`), `bankKey` (`"jee_main"` or `"jee_advanced"`), `marksScheme`, and optional `paperPart` (`"paper1"` or `"paper2"` for Advanced).
4. **Read-Only Quota Check:** Calls `enforceOrReadQuota(db, uid, email, { chargeQuota: false })`.
   - Blocks users at `429` if they already reached `QUOTA_LIMIT` inside `QUOTA_WINDOW_MS`.
   - Does **not** deduct `users/{uid}.testCount` upfront — students are never unfairly charged if generation fails.
5. **Idempotency Wrapper:** Wrapped in `runWithIdempotency()` (`idempotencyKeys` collection) so duplicate network clicks replay the same session safely (stripping answers in `blindMode`).
6. **Persist Session & Telemetry:** Writes `sessions/{sessionId}` with `config`, `plan`, `bankQuestions`, and `blindMode`. Fires a non-blocking `recordActivityEvent(db, { type: "test_generated" })` event for analytics.

---

### Step 2 — Question Bank Pool-First Lookup (`api/_lib/bank.js`)
**Config:** `BANK_FIRST_SHARE = 1.0` (in `js/config.js`, env-configurable)

Before calling any AI model, `session-start.js` tries to fulfill the requested question count from verified questions already in Firestore:

1. **Exclude Recently Seen Questions:** Reads up to 500 recent IDs from `users/{uid}/meta/seen` so solo students avoid repeats.
2. **Daily Mode Bonus:** When `mode === "daily"`, pulls unresolved due cards from `users/{uid}/mistakes` first, then tops up from `questionBank`.
3. **Chapter-Indexed Sampling:** Queries `questionBank` using randomized pivot windows (`rand >= pivot` with wrap-around `rand < pivot`):
   - `chapterKey == ck && verified == true` (plus `bankKey == resolvedBankKey` for JEE).
   - Fallback window uses `bankKey == resolvedBankKey` for JEE (or `exam == exam` for NEET/MHT-CET) so untagged legacy `exam: "jee"` docs never leak across JEE Main and Advanced.
   - Strictly refuses to serve `MCQ_MULTIPLE` into `jee_main`.
4. **Subject Balancing:** Applies `computeBankSubjectCaps()` so pooled questions respect per-subject targets (e.g., 50/50/50 for full 150-Q MHT-CET or equal split across chosen subjects).
5. **Track Served Stats:** Appends served IDs to `users/{uid}/meta/seen` and increments `questionBank/{id}.stats.served` best-effort.

---

### Step 3 — Batch Plan Construction (`buildBatchPlan`)

`buildBatchPlan(config, bankQuestions)` subtracts matched bank questions from each subject's target:

- **100% Bank Hit (`generateCount === 0`):** Marks `sessions/{sessionId}.status = "ready"` with `servedFromBank: true`. **Zero live AI calls** are made; the test launches immediately.
- **Partial or Cold Pool (`generateCount > 0`):** Creates a generation batch spec `{ batchIndex, count, subjectCounts }` covering **only the shortfall**.

---

### Step 4 — AI Batch Generation (`POST /api/generate-batch`)
**Files:** `api/generate-batch.js`, `api/_lib/prompts.js`, `api/_lib/gemini.js`

For each batch in `session.plan.batches`:

1. **Ownership, TTL & Cache Guards:**
   - Verifies session ownership (`session.uid === uid`) and 24-hour TTL (`SESSION_TTL_MS`).
   - Returns cached batch immediately if `sessions/{id}/batches/{idx}` already contains valid generated questions (idempotent retry protection).
2. **Strict BYOK vs. Shared Isolation:**
   - `byok` sessions **require** the student's valid Gemini key header and **never** fall back to server keys or Groq.
   - `shared` sessions ignore client BYOK headers.
3. **Compact Prompt & Schema Assembly (`api/_lib/prompts.js`):**
   - Selects exam/paper-specific system prompt and JSON schema:
     - `jee_main`: NTA Paper 1 rules, schema enum `["MCQ_SINGLE", "NUMERICAL"]`, forbids `MCQ_MULTIPLE`.
     - `jee_advanced`: IIT analytical rules, schema enum `["MCQ_SINGLE", "MCQ_MULTIPLE", "NUMERICAL"]`, exact section mix from `getSectionPlan()`.
     - `neet` / `mhtcet`: NCERT / Maharashtra State Board single-correct MCQ schema (`MCQ_ONLY_SCHEMA`).
   - Includes LaTeX rules (balanced single `$...$`), SMILES chemistry rules (explicit atom+H+charge in one bracket, no bare `[+]/[-]`), optional compact SVG diagram rule for Physics, and adaptive `~70% weak / ~30% reinforcement` targeting when `mode === "weak"`.
4. **Global Budget Reservation (Shared Mode):**
   - Atomically reserves 1 unit from `system/geminiUsage` via `consumeGlobalGeminiBudget()`.
   - If prompt building fails, budget is never touched.
   - If AI generation, parsing, normalization, or DB commit fails, `refundGlobalGeminiBudget()` refunds the reserved unit automatically.
5. **Hybrid AI Provider Router (`api/_lib/gemini.js`):**
   - **Shared Mode (default `AI_PROVIDER_ORDER = "groq,gemini"`):**
     - **Groq primary** — generation calls (`task: "generate"`): `qwen/qwen3.8-27b` → `openai/gpt-oss-120b` → `openai/gpt-oss-20b`; lighter calls (verify/summary/classify): `openai/gpt-oss-20b` → `openai/gpt-oss-120b`.
     - **Gemini failover** — `gemini-3.5-flash-lite` → `gemini-3.1-flash-lite` → `gemini-3.6-flash` → `gemini-3.8-flash` (reserves time inside the batch deadline so failover can run before Vercel timeout).
   - **Schema Downgrade Safety:** Retries once in `json_object` / unstructured JSON mode if a model rejects strict JSON schema syntax.
   - **BYOK Mode:** Calls only the student's selected Gemini model with their key; keys are redacted from all error strings.
   - **Non-Blocking Telemetry:** Shared-mode calls emit `onCallTelemetry` → `recordAiCallStat(db, info)` (provider, model, HTTP status, latency, provider-returned tokens) and `recordSystemEvent()` on 429/5xx errors without ever storing keys or prompts.
6. **Normalization & Repair (`normalizeQuestions`):**
   - Repairs mangled JSON escape sequences inside LaTeX commands (`\frac`, `\theta`, `\right`, `\beta`, `\neq`, etc.).
   - Repairs common malformed SMILES charge tokens (`[+]`/`[-]`) into valid bracketed atoms.
   - Strictly rejects `MCQ_MULTIPLE` for `jee_main`.
   - For `jee_advanced` `MCQ_MULTIPLE`, sorts and deduplicates `correctAnswer` into comma-separated uppercase letters (e.g., `"A,C"`).
   - Rejects MCQs with fewer than 4 non-placeholder options (`"—"` filtered out) or invalid numerical answers.
   - Stamps `bankKey`, `paper`, and `marksScheme` on JEE items.
7. **Atomic Commit & Single Quota Charge (`commitBatchAndChargeIfComplete`):**
   - Runs a Firestore transaction that writes `sessions/{id}/batches/{idx}`.
   - Checks if **all** batches in the session are now complete.
   - Only when `sessionKeyMode === "shared" && allBatchesComplete && !sessData.quotaCharged`:
     - Increments `users/{uid}.testCount` (6-hour rolling window) and daily quota counter once.
     - Marks `session.quotaCharged = true` and `session.status = "ready"`.
   - In `blindMode`, strips `correctAnswer` and `explanation` before returning the response.

---

### Step 5 — Independent Blind Verification (`POST /api/verify-batch`)
**File:** `api/verify-batch.js`

To prevent hallucinated answer keys and malformed questions from reaching students or polluting the shared bank:

1. **Blind Isolation (`buildVerificationPrompt`):**
   - Sends only `{ index, type, subject, topic, question, options }` wrapped inside `<UNTRUSTED_QUESTIONS_JSON>` tags.
   - **`correctAnswer` (claimed answer) is strictly excluded** so the verifier must solve each item independently from scratch.
   - System prompt treats all question content as untrusted data (prompt-injection defense).
   - For `MCQ_MULTIPLE` items, instructs the verifier to evaluate options **A, B, C, and D independently** and output all true letters comma-separated.
2. **Deterministic Verdict Gate (`answersMatch`):**
   - A question is **accepted only if** `verdict === "accept"` **AND** `answersMatch(question, solvedAnswer)` returns `true`:
     - `MCQ_SINGLE`: exact single letter match (`A–D`).
     - `MCQ_MULTIPLE`: exact sorted set match (`"A,C"` === `"C, A"`).
     - `NUMERICAL`: numeric/scientific-notation match within `max(0.01, |solved| * 0.01)`.
   - Duplicate normalized SHA-1 hashes within the same batch are deduplicated.
   - Guard against malformed verifier output: if `byIndex.size === 0`, returns HTTP `502` instead of silently rejecting the whole batch.
3. **Authoritative Batch Update & Bank Persistence:**
   - Saves `verifiedQuestions` to `sessions/{id}/batches/{idx}`.
   - Non-fatally (via `Promise.allSettled`) updates `stats/verification` totals, appends accepted IDs to `users/{uid}/meta/seen`, and writes accepted questions into `questionBank/{sha1}` via `saveVerifiedQuestions()`.
   - **Cross-Bank Duplicate Guard:** When saving to `jee_main` or `jee_advanced`, checks whether `questionBank/{sha1}` already belongs to the opposite JEE bank — if so, skips the write so Main and Advanced never share documents.
   - Respects `BYOK_WRITES_TO_BANK` setting for BYOK sessions.

---

### Step 6 — Exam Session Launch (`POST /api/exam-start`)
**File:** `api/_handlers/exam-start.js`

1. **One Active Exam Guard:** Enforces one active exam per student (`users/{uid}/meta/activeExam`). Resumes an active session if the student refreshes; auto-finalizes stale expired sessions before launching a new one.
2. **Server-Side Paper Assembly:** Loads `bankQuestions` + all `batches` (preferring `verifiedQuestions`) strictly from Firestore `sessions/{sessionId}`.
3. **Accommodations & Timing:** Computes duration from `getExamDurationSec(examKey, rawQuestions.length)` plus any admin-granted extra time (`users/{uid}/meta/accommodations`).
4. **Answer-Key Separation (`shufflePaperForStudent`):**
   - Shuffles questions/options deterministically per student.
   - Writes **public questions (answers stripped)** to `examSessions/{sessionId}`.
   - Writes **authoritative answer keys** to server-only `examKeys/{sessionId}`.
5. **Single Attempt Lock:** Marks `sessions/{sessionId}.examStarted = true`, persists `bankKey`, `paperPart`, `marksScheme`, and watermark metadata. Fires `recordActivityEvent(db, { type: "test_started" })`.

---

### Step 7 — Authoritative Grading & Finalization (`POST /api/exam-submit`)
**Files:** `api/exam-submit.js`, `api/_lib/exam-finalize.js`

1. **Tab Ownership & Idempotency:** Rejects submissions from stale tabs (`SESSION_MOVED` 409) and returns cached `resultPayload` immediately on repeat calls.
2. **Server-Only Answer Keys:** Reassembles questions strictly from `examSessions/{sessionId}` + `examKeys/{sessionId}` and ignores any client-tampered `bankKey`, `correctAnswer`, or `marks`.
3. **Deadline & Grace Check:** If `now > deadline + EXAM_GRACE_SEC`, uses only the last server-autosaved answers/timings and marks the attempt `auto_submitted`.
4. **Authoritative Marking:**
   - **`jee_main` & `jee_advanced`:** Graded via `computePaperScore()` from `api/_lib/exam-patterns.js`:
     - **JEE Main (`nta_main_v2`):** `MCQ_SINGLE` (`+4 / -1 / 0`), `NUMERICAL` (`+4 / -1 / 0`).
     - **JEE Advanced (`iit_adv_v1`):** `MCQ_SINGLE` (`+3 / -1 / 0`), `NUMERICAL` (`+4 / 0 / 0`, `±0.01` tolerance), `MCQ_MULTIPLE` (`+4` all correct, `+3` for 3/4, `+2` for 2/≥3, `+1` for 1/≥2, `0` unattempted, `-2` any wrong option).
     - Preserves all legacy `scoreResult` fields (`score`, `maxMarks`, `correct`, `wrong`, `skipped`, `accuracy`, `scorePct`, `percentileEst`, `rankEst`, `subjectBreakdown`, `topicStats`, `perQuestion`) and adds `bankKey`, `marksScheme`, `markingScheme`, `partialCount`, `sectionBreakdown`, `totalMarks`, `incorrect`, and `unattempted`.
   - **`neet` & `mhtcet`:** Graded unchanged via `scoreTest()` from `js/scoring.js`.
5. **Post-Exam Persistence & Analytics:**
   - Evaluates integrity flags (tab switches, fullscreen exits, heartbeat/timing anomalies).
   - Updates `users/{uid}/attempts/{sessionId}`, `stats`, `topicAnalytics`, `testHistory` (last 20), and `profile/coverage`.
   - Upserts wrong answers into `users/{uid}/mistakes` with auto-tags.
   - Updates `questionBank/{id}.stats` (`attempted`, `correct`, `skipped`, `missScore`, `eligible`) for Most Missed Questions.
   - Awards XP/rewards (held as `verification_pending` if integrity flagged) and updates `stats/{examKey}` score histogram.
   - Releases `meta/activeExam` and fires `test_submitted` & `test_completed` telemetry events.

---

## 4. Question Count Presets & Scaling

| Exam / Pattern | UI Presets (`#numQuestions`) | Full Paper Blueprint |
| :--- | :--- | :--- |
| **JEE Main** | `15 (35m)`, `30 (60m)`, `60 (120m)`, `75 (180m)` | `75` Qs: `60` `MCQ_SINGLE` + `15` `NUMERICAL` (`4:1` ratio scaled proportionally), `300` marks |
| **JEE Advanced** | `18 (60m)`, `27 (90m)`, `36 (120m)`, `54 (180m)` | `54` Qs: `18` `MCQ_SINGLE` + `18` `MCQ_MULTIPLE` + `18` `NUMERICAL` (balanced 1/3 split; `paper1`/`paper2` remainder order), `198` max marks under `iit_adv_v1` |
| **NEET UG** | `20 (25m)`, `40 (45m)`, `90 (100m)`, `180 (180m)` | `180` compulsory `MCQ_SINGLE` (`45` each: Phy, Chem, Bot, Zoo), `720` marks |
| **MHT-CET** | `20 (30m)`, `50 (45m)`, `100 (90m)`, `150 (180m)` | `150` Qs (`50`/`50`/`50`), PCM: `200` marks (Maths `+2`), PCB: `150` marks (`+1` each), no negative marking |

---

## 5. Additional Flows That Feed or Reuse the Generator

- **Shared Coaching Papers (`api/_handlers/shared-papers.js`):**
  - Authenticated teachers/students can turn any owned generated/started session into an unguessable 10-char link (`sharedPapers/{shareId}`, 30-day TTL, stores `bankKey`, `paperPart`, `marksSchemeVersion`, and `questionIds`).
  - Students opening `?paper=<shareId>` create an independent `sessions/{newId}` pointing to those stored server questions (**0 live LLM calls**), then flow through the exact same `exam-start` → `exam-submit` pipeline.
- **Off-Peak Pre-Warming CLI (`scripts/prewarm-bank.mjs`):**
  - Standalone script (defaults to `--dry-run`; never imported by Vercel routes) that checks verified counts per `bankKey`-scoped `chapterKey` and slowly generates + blind-verifies small batches (`--batch 5 --delay-ms 12000`) to warm high-demand chapters before coaching spikes.
- **Admin Question Bank Manager (`api/_handlers/admin-bank.js`, `api/_lib/admin-bank-ops.js`):**
  - Full admin CRUD (`list`, `get`, `create`, `update`, `delete`, `bulk-delete`, `bulk-verify`, and chunked JSON `import`) with separate `jee_main`, `jee_advanced`, `neet`, and `mhtcet` banks, `MCQ_MULTIPLE` rejection in `jee_main`, and cross-bank SHA-1 `409` conflict protection.
- **Client Retry & `sessionId` Reuse (`js/api.js`):**
  - Caches the active `sessionId` against a config fingerprint (`buildGenerationFingerprint`). Clicking Retry after a transient error reuses the same `sessionId` to hit cached/completed batches instead of firing duplicate LLM calls or double-charging quota.

---

## 6. Key Firestore Collections

| Collection | Purpose | Access |
| :--- | :--- | :--- |
| `questionBank/{sha1}` | Verified reusable questions (`exam`, `bankKey`, `paper`, `chapterKey`, `rand`, `stats`) | Server-only |
| `sessions/{sessionId}` | Generation config, plan, `bankQuestions`, `quotaCharged`, `examStarted` | Server-only |
| `sessions/{id}/batches/{idx}` | Raw generated & blind-verified batch outputs | Server-only |
| `examSessions/{sessionId}` | Active/submitted exam state, shuffled public questions (no answers), watermark | Server-only |
| `examKeys/{sessionId}` | Authoritative answer keys & explanations for grading | Server-only |
| `sharedPapers/{shareId}` | Immutable shared paper metadata + server-only `content/paper` fallback | Server-only |
| `users/{uid}/meta/seen` | Capped list of up to 500 recently served `questionBank` IDs | Server-only |
| `system/geminiUsage` | Daily shared-mode AI generation budget counter | Server-only |
| `aiDailyStats/{dateKey}` | Daily provider/model request, failure, 429, latency & token telemetry | Server-only |
| `systemEvents` | Sanitized operational error/429 incident feed | Server-only |
| `stats/verification` | Cumulative verifier checked / accepted / rejected counts | Server-only |

---

## 7. Quick File Reference

| Layer | File |
| :--- | :--- |
| Session creation & pool-first plan | [session-start.js](file:///h:/Paper%20AI%20Backup/PaperAI-31a4ee798afc322e5ce37aa960b18e326f495e9a/api/_handlers/session-start.js) |
| Exam blueprints, `bankKey`, & JEE scorer | [exam-patterns.js](file:///h:/Paper%20AI%20Backup/PaperAI-31a4ee798afc322e5ce37aa960b18e326f495e9a/api/_lib/exam-patterns.js) |
| Firestore pool queries & cross-bank save | [bank.js](file:///h:/Paper%20AI%20Backup/PaperAI-31a4ee798afc322e5ce37aa960b18e326f495e9a/api/_lib/bank.js) |
| Prompts, schemas, LaTeX/SMILES repair, `answersMatch` | [prompts.js](file:///h:/Paper%20AI%20Backup/PaperAI-31a4ee798afc322e5ce37aa960b18e326f495e9a/api/_lib/prompts.js) |
| Hybrid Groq → Gemini AI router + BYOK | [gemini.js](file:///h:/Paper%20AI%20Backup/PaperAI-31a4ee798afc322e5ce37aa960b18e326f495e9a/api/_lib/gemini.js) |
| Batch generation & single `testCount` charge | [generate-batch.js](file:///h:/Paper%20AI%20Backup/PaperAI-31a4ee798afc322e5ce37aa960b18e326f495e9a/api/generate-batch.js) |
| Independent blind verification | [verify-batch.js](file:///h:/Paper%20AI%20Backup/PaperAI-31a4ee798afc322e5ce37aa960b18e326f495e9a/api/verify-batch.js) |
| Exam launch, shuffle & key separation | [exam-start.js](file:///h:/Paper%20AI%20Backup/PaperAI-31a4ee798afc322e5ce37aa960b18e326f495e9a/api/_handlers/exam-start.js) |
| Submission & authoritative finalization | [exam-submit.js](file:///h:/Paper%20AI%20Backup/PaperAI-31a4ee798afc322e5ce37aa960b18e326f495e9a/api/exam-submit.js), [exam-finalize.js](file:///h:/Paper%20AI%20Backup/PaperAI-31a4ee798afc322e5ce37aa960b18e326f495e9a/api/_lib/exam-finalize.js) |
| Shared coaching papers | [shared-papers.js](file:///h:/Paper%20AI%20Backup/PaperAI-31a4ee798afc322e5ce37aa960b18e326f495e9a/api/_handlers/shared-papers.js) |
| Admin bank CRUD & JSON import | [admin-bank.js](file:///h:/Paper%20AI%20Backup/PaperAI-31a4ee798afc322e5ce37aa960b18e326f495e9a/api/_handlers/admin-bank.js), [admin-bank-ops.js](file:///h:/Paper%20AI%20Backup/PaperAI-31a4ee798afc322e5ce37aa960b18e326f495e9a/api/_lib/admin-bank-ops.js) |
| Off-peak pool pre-warmer CLI | [prewarm-bank.mjs](file:///h:/Paper%20AI%20Backup/PaperAI-31a4ee798afc322e5ce37aa960b18e326f495e9a/scripts/prewarm-bank.mjs) |
| Client preset switcher (JEE Main/Adv) | [jee-pattern-ui.js](file:///h:/Paper%20AI%20Backup/PaperAI-31a4ee798afc322e5ce37aa960b18e326f495e9a/js/jee-pattern-ui.js) |
