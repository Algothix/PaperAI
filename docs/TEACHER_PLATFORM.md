# Paper AI Teacher Platform — Architecture, Security & Free-Tier Guide

## 1. Isolation Architecture
The Teacher Platform is built as a strictly isolated add-on on branch `feature/teacher-platform`:
- **Zero edits to existing files:** Enforced continuously by [`scripts/check-isolation.mjs`](../scripts/check-isolation.mjs) (compares against `main`, blocks modifications to existing student pages, APIs, `firestore.rules`, `firestore.indexes.json`, `vercel.json`).
- **Single serverless router:** [`api/teacher/[route].js`](../api/teacher/%5Broute%5D.js) multiplexes all Teacher Platform routes inside 1 Vercel Hobby function (`10/12` total across the deployment, under Vercel's 12-function free limit).
- **Default-deny Firestore rules:** Every new collection (`teachers`, `teacherTests`, `testPapers`, `shareCodes`, `bankSubmissions`, `teacherExamSessions`, `teacherExamKeys`, `teacherInvites`, `teacherRateLimits`, `teacherResetAudit`, `teacherDraftQuotas`) has zero client read/write access under unchanged `firestore.rules`. All access passes through authenticated Firebase Admin SDK handlers, and queries use single-field equality filters so zero new `firestore.indexes.json` composite indexes are required.

## 2. Endpoints (`api/teacher/[route].js`)
- **Educator & Data Controls:** `teacher-apply` (self-service educator profile setup), `teacher-tests-list`, `teacher-test-update`, `teacher-test-delete`, `teacher-draft-save`, `teacher-draft-load`, `teacher-generate`, `teacher-test-publish`, `teacher-invites`, `teacher-results`, `teacher-reset-attempt`, `teacher-bank-submit`, `teacher-purge-expired`, `teacher-export-data`, `teacher-delete-account-data`.
- **Teacher Onboarding:** Every signed-in Google user is automatically verified as a teacher on first visit (`ensureAutoVerifiedTeacher`), allowing instant access to `/teacher/` and `/teacher/create.html` with zero admin approval queue.
- **Guest Assessment:** `test-join`, `teacher-exam-start`, `teacher-exam-sync`, `teacher-exam-submit`, `result-view`.

## 3. Zero-Trust Invariants & Honest Limits
1. **No Answer Leakage:** Draft answers remain in server-only `teacherTests/{id}/questions`; frozen grading keys reside strictly in `testPapers/{id}` and per-attempt `teacherExamKeys/{sessionId}`. Guest responses strip `correctAnswer` and `explanation` completely until server `nowMs >= resultsReleaseAt` (which equals `closesAt` with hard stop enabled, or `closesAt + duration` otherwise).
2. **Opaque Per-Attempt IDs:** Every student attempt receives shuffled options (`shufflePaperForStudent`) and randomized HMAC/random opaque question & option IDs (`q_<hex>`, `opt_<hex>`). One student's attempt IDs cannot be mapped to another student's paper.
3. **Server Time, State Machine & Replay Defense:** Client timers are display-only and resynced on every response (`serverNowMs`). `teacher-exam-sync` rejects replayed or out-of-order requests (`seq <= lastSeq` -> `409`), ignores incoming answers past `deadlineAt + graceSec` (`TEACHER_EXAM_GRACE_SEC = 20`), tracks missing heartbeats (`TEACHER_HEARTBEAT_GAP_MS` ~ `2.2 * 180s`), triggers 3-strike auto-submit even if the client suppresses violation reports, and records implausible fast-answer / long-gap signals cleanly in server-generated `integrityLabel`.
4. **One Attempt Per Email + Device Cookie:** `teacher-exam-start` enforces an `HttpOnly`, `Secure`, `SameSite=Lax` per-test cookie (`pai_tatt_*`) stored only as a SHA-256 hash alongside `results/{emailHash}` and `teacherExamKeys/tomb_<hash>`. Same-device re-entry displays `"Already Submitted"` directly from the server state. Duplicate normalized student names across distinct emails surface a `Possible duplicate` indicator to the teacher. Only `teacher-reset-attempt` (confirmed + logged to `teacherResetAudit`) allows one fresh retest.
5. **Honest Security Limits (Disclosed to Educators):**
   - Without mandatory Google login for guest students, clearing all site data, switching browsers/incognito, or opening a second physical device with a second email address cannot be prevented by cookies alone; Single-Use Invite Codes + timed Live Classroom PINs (`accessMode: invite_pin`) are provided and recommended for graded assessments.
   - No remote software or web app can prevent an external second phone, physical notes, or another person in the room from assisting a candidate.

## 4. Data Minimization, Privacy & Retention
- **Per-Student Record (`teacherTests/{testId}/results/{emailHash}`):** Whitelisted exclusively to `name`, `email`, score summary (`score`, `maxMarks`, `scorePct`, `correct`, `wrong`, `unattempted`, `subjectMarks`), `timeTakenSec`, `violationCounts`, `integrityLabel`, `possibleDuplicate`, `submittedAt`, `resultTokenHash`, and optional `teacherNote`. **Zero per-question answers, zero raw IPs, zero Paper AI student account links are stored.**
- **Transient Sessions:** In-progress answers live only inside `teacherExamSessions/{sessionId}` and are deleted atomically upon submission (`finalizeTeacherAttempt`). Abandoned sessions past deadline+grace are finalized/removed lazily by `teacher-purge-expired`.
- **CSV Safety:** [`teacher-csv.js`](../teacher/js/teacher-csv.js) quotes every cell and prefixes leading `=`, `+`, `-`, `@`, `\t`, or `\r` characters with `'` to neutralize spreadsheet formula injection, accompanied by a UI notice that CSV exports contain student email addresses.
- **Retention & Self-Service Deletion:** Results expire after `TEACHER_RESULT_RETENTION_DAYS` (default `365`) via `teacher-purge-expired`. Educators can export JSON via `teacher-export-data` or wipe all owned Teacher Platform data independently via `teacher-delete-account-data` from `/teacher/profile.html`.

## 5. Question Bank Sharing Pipeline
- Opt-in is off by default and requires explicit author consent at publish time or from `/teacher/test.html`.
- Submitted items enter `bankSubmissions/{id}` and run Paper AI's blind-solve verifier (`runBlindSolveBatch`); accepted items enter `pending_review` (handled via `promoteSubmissionToBank`), while mismatched answers are rejected (`rejected_verification`).
- Approved items are written via unchanged [`saveVerifiedQuestions`](../api/_lib/bank.js) with `source: "teacher"`, deduplicated by `hashQuestion`, and **never** expose the author's name or UID to student test pools.
- Teachers may `withdraw` unapproved submissions directly or submit `request_removal` on approved bank questions.

## 6. Firebase Spark Free-Tier Budget Estimate
Firebase Spark daily limits: **50,000 reads**, **20,000 writes**, **20,000 deletes** per 24 hours.
Config defaults (`teacher/js/teacher-config.js`):
- `TEACHER_SYNC_INTERVAL_SEC = 180` (3 minutes)
- `TEACHER_MAX_ACTIVE_TESTS = 30` per teacher
- `TEACHER_MAX_ATTEMPTS_PER_TEST = 300` (`TEACHER_LARGE_CLASS_WARN_THRESHOLD = 150` displays Spark advisory note)

### Single 60-Minute Class of 100 Students (`1` Test)
- **Join (`test-join`):** ~`2` reads, `1` rate-limit write per student = `100` writes.
- **Start (`teacher-exam-start`):** `3` writes per student (`teacherExamSessions`, `teacherExamKeys`, `teacherTests.counts` increment + optional invite update) + `1` rate-limit write = ~`400` writes.
- **Sync (`teacher-exam-sync` every 180s over 60 min):** at most `19` heartbeats (`1` session update + `1` rate-limit write = `2` writes/sync, fewer if submitted early; zero per-keystroke writes) = ~`3,800` writes.
- **Submit (`teacher-exam-submit`):** `1` transaction writing `results/{emailHash}`, `stats/summary`, `counts`, plus tombstone/result pointer writes in `teacherExamKeys` + `2` deletes (`teacherExamSessions`, `teacherExamKeys/{sessionId}`) = ~`600` writes, `200` deletes.
- **Total per 100-student 60-minute class:** **~4,900 Firestore writes (~24.5% of daily Spark quota)** and **~2,200 Vercel function invocations**.

### 10 Simultaneous 100-Student Tests on One Day (`1,000` Total Student Attempts)
- **Total writes:** ~**49,000 writes**, which exceeds a single day's `20,000` Spark free-tier write limit!
- **Mitigation guidance:** Increase `TEACHER_SYNC_INTERVAL_SEC` from `180` to `300`–`360` or upgrade to Firebase Blaze (pay-as-you-go; 100k writes ≈ \$0.18) once concurrent daily classroom volume exceeds ~400 student-hours per day. Staggering `opensAt` across batches keeps Spark safely inside its `20,000`/day ceiling for up to ~3–4 full-length 100-student tests daily.
