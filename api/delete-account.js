import crypto from "node:crypto";
import admin from "firebase-admin";
import { authenticateRequest, getFirebaseAdmin, sendJson } from "./_lib/auth.js";
import { consumeUidRateLimit } from "./_lib/quotas.js";
import { GAMIFICATION_CONFIG } from "../js/gamification-config.js";
import { applyRatingStatsDelta } from "../js/feedback-validation.js";

const ORDERED_STEPS = [
  "revoke_tokens",
  "delete_league_memberships",
  "delete_feedback_and_testimonials",
  "delete_sessions",
  "decrement_preferences_stats",
  "delete_user_tree",
  "delete_auth_user",
  "write_audit_and_cleanup",
];

function hashUid(uid) {
  return crypto.createHash("sha256").update(String(uid)).digest("hex");
}

async function deleteSubcollectionFallback(db, userRef) {
  const knownSubs = ["attempts", "mastery", "mistakes", "vault", "topq", "exports", "profile", "meta", "private"];
  for (const sub of knownSubs) {
    const snap = await userRef.collection(sub).limit(200).get().catch(() => null);
    if (!snap || snap.empty) continue;
    for (const d of snap.docs) {
      await userRef.collection(sub).doc(d.id).delete();
    }
  }
  await userRef.delete().catch(() => {});
}

export async function deleteAccountWithDeps(
  { db, authAdmin, uid, token = {}, nowMs = Date.now(), stepBudgetMs = 6500, maxStepsPerCall = ORDERED_STEPS.length },
  payload = {}
) {
  if (!db || !uid) {
    return { statusCode: 500, body: { error: "Service unavailable." } };
  }

  // Never allow targeting another user's account
  const clientTargetUid = String(payload?.uid || payload?.targetUid || "").trim();
  if (clientTargetUid && clientTargetUid !== uid) {
    return { statusCode: 403, body: { error: "Forbidden: cannot delete another user's account." } };
  }

  // Enforce recent sign-in (auth_time <= 5 minutes)
  const nowSec = Math.floor(nowMs / 1000);
  const authTimeSec = Number(token?.auth_time) || 0;
  const ageSec = nowSec - authTimeSec;
  if (!authTimeSec || ageSec > GAMIFICATION_CONFIG.AUTH_RECENT_WINDOW_SEC || ageSec < -60) {
    return {
      statusCode: 401,
      body: {
        error: "Please sign in again with Google to confirm account deletion.",
        code: "auth/requires-recent-login",
      },
    };
  }

  if (String(payload?.confirmText || "").trim() !== "DELETE") {
    return {
      statusCode: 400,
      body: { error: "Type DELETE to confirm permanent account deletion." },
    };
  }

  const jobRef = db.collection("deletionJobs").doc(uid);
  const jobSnap = await jobRef.get();
  const prevJob = jobSnap.exists ? jobSnap.data() || {} : {};
  const completedSteps = Array.isArray(prevJob.completedSteps) ? [...prevJob.completedSteps] : [];

  const markStepDone = async (stepName) => {
    if (!completedSteps.includes(stepName)) completedSteps.push(stepName);
    await jobRef.set(
      {
        uid,
        completedSteps,
        lastStep: stepName,
        startedAt: prevJob.startedAt || nowMs,
        updatedAt: Date.now(),
      },
      { merge: true }
    );
  };

  const startedWall = Date.now();
  let stepsRunThisCall = 0;

  for (const step of ORDERED_STEPS) {
    if (completedSteps.includes(step)) continue;

    if (stepsRunThisCall >= maxStepsPerCall || (stepsRunThisCall > 0 && Date.now() - startedWall >= stepBudgetMs)) {
      return {
        statusCode: 200,
        body: {
          ok: true,
          done: false,
          step: completedSteps[completedSteps.length - 1] || "starting",
          completedSteps,
        },
      };
    }

    if (step === "revoke_tokens") {
      if (authAdmin && typeof authAdmin.revokeRefreshTokens === "function") {
        try {
          await authAdmin.revokeRefreshTokens(uid);
        } catch (err) {
          if (err?.code !== "auth/user-not-found") throw err;
        }
      }
      await markStepDone(step);
    } else if (step === "delete_league_memberships") {
      const weeksSnap = await db.collection("leagues").limit(50).get().catch(() => null);
      if (weeksSnap && !weeksSnap.empty) {
        for (const weekDoc of weeksSnap.docs) {
          const cohortsSnap = await db.collection("leagues").doc(weekDoc.id).collection("cohorts").limit(100).get().catch(() => null);
          if (!cohortsSnap || cohortsSnap.empty) continue;
          for (const cohortDoc of cohortsSnap.docs) {
            const cData = cohortDoc.data() || {};
            if (cData.members && Object.prototype.hasOwnProperty.call(cData.members, uid)) {
              const nextMembers = { ...cData.members };
              delete nextMembers[uid];
              await db
                .collection("leagues")
                .doc(weekDoc.id)
                .collection("cohorts")
                .doc(cohortDoc.id)
                .set({ members: nextMembers }, { merge: false })
                .catch(async () => {
                  await db
                    .collection("leagues")
                    .doc(weekDoc.id)
                    .collection("cohorts")
                    .doc(cohortDoc.id)
                    .update({
                      [`members.${uid}`]: admin.firestore.FieldValue.delete(),
                    });
                });
            }
          }
        }
      }
      await markStepDone(step);
    } else if (step === "delete_feedback_and_testimonials") {
      if (GAMIFICATION_CONFIG.FEEDBACK_ON_DELETE === "delete") {
        const fbSnap = await db.collection("feedback").where("uid", "==", uid).limit(200).get().catch(() => null);
        if (fbSnap && !fbSnap.empty) {
          for (const fbDoc of fbSnap.docs) {
            // Delete testimonials linked to this feedback document
            const tmSnap = await db
              .collection("testimonials")
              .where("sourceFeedbackId", "==", fbDoc.id)
              .limit(20)
              .get()
              .catch(() => null);
            if (tmSnap && !tmSnap.empty) {
              for (const tmDoc of tmSnap.docs) {
                await db.collection("testimonials").doc(tmDoc.id).delete();
              }
            }

            // Atomically delete feedback and decrement stats/feedback
            const fbRef = db.collection("feedback").doc(fbDoc.id);
            const statsRef = db.collection("stats").doc("feedback");
            await db.runTransaction(async (tx) => {
              const [curFbSnap, statsSnap] = await Promise.all([tx.get(fbRef), tx.get(statsRef)]);
              if (!curFbSnap.exists) return;
              const curFb = curFbSnap.data() || {};
              const prevStats = statsSnap.exists ? statsSnap.data() || {} : {};
              const nextStats = applyRatingStatsDelta(prevStats, {
                rating: curFb.rating,
                delta: -1,
                nowMs,
              });
              tx.delete(fbRef);
              tx.set(statsRef, nextStats);
            });
          }
        }
      }
      await markStepDone(step);
    } else if (step === "delete_sessions") {
      const sessSnap = await db.collection("sessions").where("uid", "==", uid).limit(200).get().catch(() => null);
      if (sessSnap && !sessSnap.empty) {
        for (const sDoc of sessSnap.docs) {
          await db.collection("sessions").doc(sDoc.id).delete();
        }
      }
      const examSessSnap = await db.collection("examSessions").where("uid", "==", uid).limit(200).get().catch(() => null);
      if (examSessSnap && !examSessSnap.empty) {
        for (const eDoc of examSessSnap.docs) {
          await Promise.all([
            db.collection("examSessions").doc(eDoc.id).delete().catch(() => {}),
            db.collection("examKeys").doc(eDoc.id).delete().catch(() => {}),
            db.collection("integrityAudit").doc(eDoc.id).delete().catch(() => {}),
          ]);
        }
      }
      const auditSnap = await db.collection("integrityAudit").where("uid", "==", uid).limit(200).get().catch(() => null);
      if (auditSnap && !auditSnap.empty) {
        for (const aDoc of auditSnap.docs) {
          await db.collection("integrityAudit").doc(aDoc.id).delete().catch(() => {});
        }
      }
      const piSessSnap = await db.collection("exam_sessions").where("uid", "==", uid).limit(200).get().catch(() => null);
      if (piSessSnap && !piSessSnap.empty) {
        for (const pDoc of piSessSnap.docs) {
          await Promise.all([
            db.collection("exam_sessions").doc(pDoc.id).delete().catch(() => {}),
            db.collection("exam_sessions_private").doc(pDoc.id).delete().catch(() => {}),
          ]);
        }
      }
      const piPrivSnap = await db.collection("exam_sessions_private").where("uid", "==", uid).limit(200).get().catch(() => null);
      if (piPrivSnap && !piPrivSnap.empty) {
        for (const prDoc of piPrivSnap.docs) {
          await db.collection("exam_sessions_private").doc(prDoc.id).delete().catch(() => {});
        }
      }
      await markStepDone(step);
    } else if (step === "decrement_preferences_stats") {
      const prefsRef = db.collection("users").doc(uid).collection("profile").doc("preferences");
      const statsPrefsRef = db.collection("stats").doc("preferences");
      await db.runTransaction(async (tx) => {
        const [pSnap, spSnap] = await Promise.all([tx.get(prefsRef), tx.get(statsPrefsRef)]);
        if (!pSnap.exists || !spSnap.exists) return;
        const p = pSnap.data() || {};
        if (!p.onboardingCompleted) return;
        const prev = spSnap.data() || {};
        const nextByGoal = { ...(prev.byGoal || {}) };
        const goals = Array.isArray(p.goals) ? p.goals : [];
        if (goals.length === 0) {
          nextByGoal.not_sure = Math.max(0, (Number(nextByGoal.not_sure) || 0) - 1);
        } else {
          for (const g of goals) {
            nextByGoal[g] = Math.max(0, (Number(nextByGoal[g]) || 0) - 1);
          }
        }
        const nextByClass = { ...(prev.byClass || {}) };
        if (p.class) {
          nextByClass[p.class] = Math.max(0, (Number(nextByClass[p.class]) || 0) - 1);
        }
        tx.set(statsPrefsRef, {
          totalOnboarded: Math.max(0, (Number(prev.totalOnboarded) || 0) - 1),
          byGoal: nextByGoal,
          byClass: nextByClass,
          updatedAt: nowMs,
        });
      });
      await markStepDone(step);
    } else if (step === "delete_user_tree") {
      const userRef = db.collection("users").doc(uid);
      if (typeof db.recursiveDelete === "function") {
        await db.recursiveDelete(userRef);
      } else {
        await deleteSubcollectionFallback(db, userRef);
      }
      await markStepDone(step);
    } else if (step === "delete_auth_user") {
      if (authAdmin && typeof authAdmin.deleteUser === "function") {
        try {
          await authAdmin.deleteUser(uid);
        } catch (err) {
          if (err?.code !== "auth/user-not-found") throw err;
        }
      }
      await markStepDone(step);
    } else if (step === "write_audit_and_cleanup") {
      const uidHash = hashUid(uid);
      const ttlMs = GAMIFICATION_CONFIG.DELETION_AUDIT_TTL_DAYS * 86400000;
      const auditId = `${uidHash.slice(0, 16)}_${nowMs}`;
      await db.collection("deletionAudit").doc(auditId).set({
        uidHash,
        action: "account_deleted",
        deletedAt: nowMs,
        expiresAt: nowMs + ttlMs,
      });
      await jobRef.delete();
      completedSteps.push(step);
      return {
        statusCode: 200,
        body: {
          ok: true,
          done: true,
          step: "completed",
          completedSteps,
        },
      };
    }

    stepsRunThisCall += 1;
  }

  return {
    statusCode: 200,
    body: {
      ok: true,
      done: true,
      step: "completed",
      completedSteps,
    },
  };
}

export default async function handler(req, res) {
  const auth = await authenticateRequest(req, res, { allowedMethod: "POST", maxBodyBytes: 4096, checkRevoked: true });
  if (!auth.ok) return;

  const { db, authAdmin, uid, token, body, corsHeaders } = auth;
  const rl = await consumeUidRateLimit(db, uid, { scope: "del_acct", limit: 5, windowMs: 600_000 });
  if (!rl.allowed) {
    return sendJson(
      res,
      429,
      { error: "Too many account deletion requests. Wait a few minutes before retrying.", retryAfterSec: rl.retryAfterSec },
      { ...corsHeaders, "Retry-After": String(rl.retryAfterSec || 60) }
    );
  }
  try {
    const result = await deleteAccountWithDeps({ db, authAdmin, uid, token }, body || {});
    return sendJson(res, result.statusCode, result.body, corsHeaders);
  } catch (err) {
    console.error("delete-account error:", err?.message || "unknown");
    return sendJson(res, 500, { error: err?.message || "Account deletion failed. Please retry." }, corsHeaders);
  }
}
