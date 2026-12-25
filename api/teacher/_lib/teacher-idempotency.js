/**
 * Teacher Platform wrapper around shared server idempotency helper.
 * Stores outcomes only inside `teacherIdempotencyKeys` (denied to all clients by firestore.rules).
 */
import { TEACHER_COLLECTIONS } from "./teacher-config.js";
import { runWithIdempotency, sanitizeOutcomeForStorage } from "../../_lib/idempotency.js";

export async function runTeacherWithIdempotency(opts = {}) {
  return runWithIdempotency({
    collectionName: TEACHER_COLLECTIONS.IDEMPOTENCY,
    sanitizeResultFn: sanitizeOutcomeForStorage,
    ...opts,
  });
}
