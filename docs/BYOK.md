# Bring Your Own Gemini Key (BYOK) — Architecture & Security Notes

Paper AI allows students to optionally use their own Google AI Studio Gemini API key and choose from models their key supports (`Profile -> AI Settings`).

## How It Works
1. **Default (Shared Key Mode):**
   - Uses Paper AI's server-side `GEMINI_API_KEY` and shared `GEMINI_MODEL` (`gemini-3.5-flash-lite` by default).
   - Enforces the standard **5 test generations per 6-hour window** quota.
2. **Student Key Mode (`byok`):**
   - Controlled exclusively in the browser by [js/byok.js](../js/byok.js).
   - Validated via `POST /api/byok-validate` (which lists `generateContent` models directly from Google's API using the `x-goog-api-key` header and discards the key immediately).
   - For AI requests (`/api/session-start`, `/api/generate-batch`, `/api/verify-batch`, `/api/classify-mistakes`, `/api/chapter-summary`), the browser attaches `X-User-Gemini-Key` and `X-User-Gemini-Model` over HTTPS.
   - Paper AI's 5-test generation quota is bypassed while your key is active, subject to a **20 sessions/hour** anti-abuse hosting guard (`HOURLY_BYOK_SESSION_CAP`) and Google's own rate/billing limits on your key.

## Strict Separation & Non-Storage Guarantees
- **No Database Persistence:** Paper AI never stores your API key in Firestore or any server database. Only non-secret metadata (`{ useOwnKey, model, updatedAt }`) is stored in `users/{uid}/profile/aiSettings` (enforced by `firestore.rules`).
- **No Shared Fallback:** Sessions started in `byok` mode strictly require `X-User-Gemini-Key` on batch/verify requests and fail with HTTP `401` rather than falling back to the owner's shared key. Sessions started in `shared` mode ignore any student key/model headers.
- **No Bank Pollution:** By default (`BYOK_WRITES_TO_BANK = false`), questions generated with a student's key are verified for that student's session but are not written to the shared `questionBank`, and BYOK chapter summaries are never cached into shared `topicSummaries`.
- **No Secret Logging:** Server error handlers redact keys and never log headers, request bodies, or tokens.
- **XP Fairness:** `DAILY_TEST_XP_CAP = 200` caps daily XP earned from completed tests across both shared and BYOK modes.

## Residual Security Considerations
- **Browser Storage Risk:** Because the key lives in the browser (`sessionStorage` by default; `localStorage` only when *"Remember on this device"* is explicitly checked), any malicious script executing inside the page origin could access browser storage. To mitigate this:
  - `vercel.json` serves a strict `Content-Security-Policy`, `X-Frame-Options: DENY`, and `X-Content-Type-Options: nosniff`.
  - All AI and question bank output is treated as untrusted and sanitized (`formatMathText`, `sanitizeSvgMarkup`, zero `innerHTML` with untrusted content).
  - Leaving *"Remember on this device"* unchecked (the default) stores the key only in tab-scoped `sessionStorage`, so closing the tab erases it automatically.
  - Signing out, removing the key, deleting your account, or receiving an `invalidKey` error immediately wipes all stored BYOK keys.
- **Server Pass-Through:** Because paper generation, double-pass verification, answer keys, and grading remain server-side in `/api/*`, the key passes through Paper AI's serverless function in memory for the duration of each AI call. Create a dedicated key solely for Paper AI in [Google AI Studio](https://aistudio.google.com/) and delete/rotate it immediately if you ever suspect exposure.
