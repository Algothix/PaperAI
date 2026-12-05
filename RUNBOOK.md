# Paper AI — Operations Runbook

## 1. Rotate `GEMINI_API_KEY`
1. Create a new key in Google AI Studio / Google Cloud Console (`APIs & Services -> Credentials`).
2. Update `GEMINI_API_KEY` in Netlify (**Site settings -> Environment variables**) across all scopes (`Production`, `Deploy Previews`).
3. Trigger **Deploys -> Trigger deploy -> Clear cache and deploy site** (functions pick up updated env vars on rebuild).
4. Restrict or delete the old key in Google Cloud Console after confirming `/api/session-start` and `/api/generate-batch` succeed.

## 2. Rotate `FIREBASE_SERVICE_ACCOUNT_B64`
1. In Firebase Console (**Project settings -> Service accounts**), generate a new private key JSON file.
2. Encode cleanly to single-line base64:
   - PowerShell: `[Convert]::ToBase64String([IO.File]::ReadAllBytes("sa.json"))`
   - Linux/macOS: `base64 -w 0 sa.json`
3. Replace `FIREBASE_SERVICE_ACCOUNT_B64` in Netlify env vars and redeploy.
4. Immediately delete the old key ID in Google Cloud IAM -> Service Accounts -> Keys, and shred local `sa.json`.

## 3. Revert a Faulty Deploy
1. Open Netlify (**Deploys**).
2. Locate the last known healthy production deploy and click **Publish deploy** (takes effect atomically across CDN + functions in seconds).

## 4. Handle Gemini Free-Tier Quota Exhaustion
- `session-start.js` serves verified questions from Firestore `questionBank` first without spending Gemini quota whenever matches exist.
- `generate-batch.js`, `classify-mistakes.js`, and `chapter-summary.js` enforce the shared daily circuit breaker (`system/geminiUsage`, 1400 calls/day default) and fail cleanly with HTTP `503` while Mistake Notebook SRS revision and bank-only drills stay online.
- If `GEMINI_MODEL` hits unexpected RPD exhaustion, switch `GEMINI_MODEL` in Netlify env vars to an alternate free-tier Gemini Flash-Lite variant and redeploy.

## 5. Take Gemini Notebook Export Offline Immediately
1. Edit `js/gamification-config.js` and set `FEATURES.notebookExport = false`.
2. Deploy to Netlify (can be rolled out in < 60s without touching Firebase rules or backend functions). The **Open in Gemini Notebook** UI hides automatically across the site.
