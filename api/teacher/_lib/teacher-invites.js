/**
 * Cryptographic helpers for share codes, single-use invite codes, and live PINs.
 * Plaintext invite codes and live PINs are NEVER stored in Firestore — only SHA-256 hashes.
 */
import crypto from "node:crypto";
import {
  TEACHER_COLLECTIONS,
  TEACHER_SHARE_CODE_ALPHABET,
  TEACHER_SHARE_CODE_LEN,
} from "./teacher-config.js";
import { hmacSha256Hex, sha256Hex, timingSafeHashEqual } from "./teacher-auth.js";

const INVITE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const LIVE_PIN_RE = /^[A-Z0-9]{4,8}$/;

export function generateShareCode(len = TEACHER_SHARE_CODE_LEN) {
  const safeLen = Math.max(10, Math.min(20, Number(len) || 10));
  let out = "";
  for (let i = 0; i < safeLen; i++) {
    out += TEACHER_SHARE_CODE_ALPHABET[crypto.randomInt(TEACHER_SHARE_CODE_ALPHABET.length)];
  }
  return out;
}

export async function generateUniqueShareCode(db) {
  for (let attempt = 0; attempt < 8; attempt++) {
    const candidate = generateShareCode(TEACHER_SHARE_CODE_LEN);
    const snap = await db.collection(TEACHER_COLLECTIONS.SHARE_CODES).doc(candidate).get();
    if (!snap.exists) {
      return candidate;
    }
  }
  return generateShareCode(12);
}

export function normalizeInviteCode(raw) {
  return String(raw || "")
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9_-]/g, "");
}

export function generateInviteCode(len = 12) {
  const safeLen = Math.max(10, Math.min(24, Number(len) || 12));
  let out = "";
  for (let i = 0; i < safeLen; i++) {
    out += INVITE_ALPHABET[crypto.randomInt(INVITE_ALPHABET.length)];
  }
  return out;
}

export function hashInviteCode(code) {
  const norm = normalizeInviteCode(code);
  if (!norm) return "";
  return hmacSha256Hex("invite", norm);
}

export function sanitizeLivePin(raw) {
  const cleaned = String(raw || "")
    .trim()
    .toUpperCase()
    .replace(/\s+/g, "");
  if (!LIVE_PIN_RE.test(cleaned)) return null;
  return cleaned;
}

export function hashLivePin(pin) {
  const clean = sanitizeLivePin(pin);
  if (!clean) return "";
  return hmacSha256Hex("pin", clean);
}

export function verifyLivePinHash(rawPin, storedHash) {
  const clean = sanitizeLivePin(rawPin);
  const expected = String(storedHash || "");
  if (!clean || !expected) return false;
  return (
    timingSafeHashEqual(hmacSha256Hex("pin", clean), expected) ||
    timingSafeHashEqual(sha256Hex(`pin:${clean}`), expected)
  );
}
