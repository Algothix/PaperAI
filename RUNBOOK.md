# Paper AI — Operations Runbook

## 1. Rotate `GEMINI_API_KEY`
1. Create a new key in Google AI Studio / Google Cloud Console (`APIs & Services -> Credentials`).
2. Update `GEMINI_API_KEY` in **Vercel -> Project Settings -> Environment Variables** across all environments (`Production`, `Preview`).
3. Trigger a fresh deployment (**Deployments -> Redeploy**, or `vercel --prod`) so serverless functions pick up the updated environment variable.
4. Restrict or delete the old key in Google Cloud Console after confirming `/api/session-start` and `/api/generate-batch` succeed.

## 2. Rotate `FIREBASE_SERVICE_ACCOUNT_B64`
1. In Firebase Console (**Project settings -> Service accounts**), generate a new private key JSON file.
2. Encode cleanly to single-line base64:
   - PowerShell: `[Convert]::ToBase64String([IO.File]::ReadAllBytes("sa.json"))`
   - Linux/macOS: `base64 -w 0 sa.json`
3. Replace `FIREBASE_SERVICE_ACCOUNT_B64` in Vercel Environment Variables and redeploy.
4. Immediately delete the old key ID in Google Cloud IAM -> Service Accounts -> Keys, and shred local `sa.json`.

## 3. Revert a Faulty Deploy (Instant Rollback)
1. Open Vercel (**Deployments**).
2. Locate the last known healthy production deploy, open the menu (`...`), and click **Instant Rollback** (takes effect immediately across static assets and `/api/` functions).

## 4. Handle Gemini Free-Tier Quota Exhaustion
- `api/session-start.js` serves verified questions from Firestore `questionBank` first (`BANK_FIRST_SHARE = 0.7`) without spending Gemini quota whenever matches exist.
- `api/generate-batch.js`, `api/classify-mistakes.js`, and `api/chapter-summary.js` enforce the shared daily circuit breaker (`system/geminiUsage`, 1400 calls/day default) and fail cleanly with HTTP `503` while Mistake Notebook SRS revision, Vault sets, Most Missed drills, and student BYOK keys stay online.
- If `GEMINI_MODEL` hits unexpected RPD exhaustion, switch `GEMINI_MODEL` in Vercel Environment Variables (e.g. `gemini-2.5-flash-lite` or `gemini-3.5-flash-lite`) and redeploy.

## 5. Take Gemini Notebook Export Offline Immediately
1. Edit `js/gamification-config.js` and set `FEATURES.notebookExport = false`.
2. Push to git or run `vercel --prod` to roll out in seconds without touching Firebase rules or backend functions. The **Open in Gemini Notebook** UI hides automatically across the site.
