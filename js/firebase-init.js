import { initializeApp } from "https://www.gstatic.com/firebasejs/10.12.0/firebase-app.js";
import { clearByokKey } from "./byok.js";
import {
  getAuth,
  GoogleAuthProvider,
  signInWithPopup,
  reauthenticateWithPopup,
  signOut,
  onAuthStateChanged,
} from "https://www.gstatic.com/firebasejs/10.12.0/firebase-auth.js";
import {
  getFirestore,
  initializeFirestore,
  doc,
  getDoc,
  setDoc,
  updateDoc,
  deleteDoc,
  collection,
  query,
  where,
  orderBy,
  limit,
  getDocs,
  onSnapshot,
  serverTimestamp,
  writeBatch,
  increment,
} from "https://www.gstatic.com/firebasejs/10.12.0/firebase-firestore.js";

export const firebaseConfig = {
  apiKey: "AIzaSyCMDXPq2A8EI7CutVsBfz40pdwBn9smzAc",
  authDomain: "paper-ai-1a2c9.firebaseapp.com",
  projectId: "paper-ai-1a2c9",
  storageBucket: "paper-ai-1a2c9.firebasestorage.app",
  messagingSenderId: "1008568497793",
  appId: "1:1008568497793:web:75dfab86a680619ab67f80",
  measurementId: "G-57ZNESLBSZ",
};

export const app = initializeApp(firebaseConfig);
export const auth = getAuth(app);
let firestoreDb;
try {
  firestoreDb = initializeFirestore(app, { experimentalForceLongPolling: true });
} catch {
  firestoreDb = getFirestore(app);
}
export const db = firestoreDb;
export const provider = new GoogleAuthProvider();

export async function signInWithGoogle() {
  return signInWithPopup(auth, provider);
}

export async function signOutUser() {
  clearByokKey();
  return signOut(auth);
}

export function onAuth(callback) {
  return onAuthStateChanged(auth, callback);
}

export async function getCurrentIdToken(forceRefresh = false) {
  const user = auth.currentUser;
  if (!user) throw new Error("Please sign in with Google first.");
  return user.getIdToken(forceRefresh);
}

export {
  GoogleAuthProvider,
  reauthenticateWithPopup,
  doc,
  getDoc,
  setDoc,
  updateDoc,
  deleteDoc,
  collection,
  query,
  where,
  orderBy,
  limit,
  getDocs,
  onSnapshot,
  serverTimestamp,
  writeBatch,
  increment,
};
