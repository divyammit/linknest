/* ============================================================
   LinkNest backend — Firebase Auth + Cloud Firestore.
   This file is the ONLY part that knows about Firebase. It exposes
   the same small surface the app used before, so the app code and
   every data structure stayed exactly as they were.
   ============================================================ */
/* if any of this fails to load, say so instead of showing a black page */
window.addEventListener("error", (e) => {
  const el = document.getElementById("bootFail");
  if (!el || !e || !e.message) return;
  if (String(e.message).indexOf("firebase") === -1 && String(e.filename || "").indexOf("backend") === -1) return;
  el.hidden = false;
  const d = document.getElementById("bootDetail");
  if (d) d.textContent = e.message;
});

import { initializeApp } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-app.js";
import {
  getAuth, GoogleAuthProvider, signInWithPopup, signInWithRedirect,
  signOut, onAuthStateChanged
} from "https://www.gstatic.com/firebasejs/10.12.2/firebase-auth.js";
import {
  getFirestore, collection, doc, query, where, orderBy, limit,
  getDocs, getDoc, setDoc, updateDoc, deleteDoc, addDoc, onSnapshot, serverTimestamp
} from "https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js";
import { firebaseConfig } from "./firebase-config.js";

const app = initializeApp(firebaseConfig);
const auth = getAuth(app);
const fs = getFirestore(app);

/* ---------- a tiny adapter so the app keeps its old call shapes ---------- */
function wrapDocSnap(id, snap){
  return { id, exists: snap.exists(), data: () => snap.data(), metadata: { fromCache: false, hasPendingWrites: false } };
}
function wrapQuerySnap(snap){
  const docs = snap.docs.map(d => ({ id: d.id, exists: true, data: () => d.data(), metadata: {} }));
  return { docs, size: docs.length, empty: docs.length === 0, docChanges: () => [], metadata: {} };
}
function docRef(path){
  const ref = doc(fs, path);
  return {
    id: ref.id, path,
    get: async () => wrapDocSnap(ref.id, await getDoc(ref)),
    /* options are forwarded so a caller can merge into a document two
       people share, instead of replacing what the other one wrote */
    set: (data, opts) => setDoc(ref, data, opts || {}),
    update: (data) => updateDoc(ref, data),
    delete: () => deleteDoc(ref),
    onSnapshot: (next, err) => onSnapshot(ref, s => next(wrapDocSnap(ref.id, s)), err),
    collection: (sub) => colRef(path + "/" + sub)
  };
}
function colRef(path, parts = []){
  const base = collection(fs, path);
  const self = {
    path,
    where: (f, op, v) => colRef(path, parts.concat([where(f, op, v)])),
    orderBy: (f, dir) => colRef(path, parts.concat([orderBy(f, dir || "asc")])),
    limit: (n) => colRef(path, parts.concat([limit(n)])),
    get: async () => wrapQuerySnap(await getDocs(query(base, ...parts))),
    onSnapshot: (next, err) => onSnapshot(query(base, ...parts), s => next(wrapQuerySnap(s)), err),
    doc: (id) => docRef(path + "/" + (id || doc(base).id)),
    add: async (data) => { const r = await addDoc(base, data); return docRef(path + "/" + r.id); }
  };
  return self;
}
const db = { doc: docRef, collection: (p) => colRef(p) };

/* ---------- who is signed in ---------- */
let me = null;
const user = {
  id: async () => (me ? me.uid : null),
  me: async () => ({ id: me ? me.uid : null, name: me ? (me.displayName || "You") : "" }),
  isOwner: async () => false,
  canEdit: async () => !!me,
  can: async () => !!me,
  /* names come from our own profiles collection, since there is no directory here */
  profiles: async (ids) => {
    const out = {};
    await Promise.all(ids.map(async (id) => {
      try {
        const s = await getDoc(doc(fs, "profiles/" + id));
        out[id] = { id, name: s.exists() ? (s.data().name || "Someone") : "Someone" };
      } catch (e) { out[id] = { id, name: "Someone" }; }
    }));
    return out;
  },
  search: async (term) => {
    const t = (term || "").trim().toLowerCase();
    const snap = await getDocs(query(collection(fs, "profiles"), orderBy("lower"), limit(60)));
    return snap.docs
      .map(d => ({ id: d.id, name: d.data().name || "Someone", lower: d.data().lower || "" }))
      .filter(p => !t || p.lower.indexOf(t) === 0 || p.lower.indexOf(t) > -1)
      .slice(0, 15);
  }
};

/* ---------- presence and typing, on a heartbeat ----------
   Three things used to make somebody flicker between online and offline:

   1. A browser slows timers right down in a tab you are not looking at,
      usually to once a minute. The heartbeat was every 15 seconds against
      a 45 second window, so a friend reading in a background tab missed
      beats, dropped out, and popped back when a slowed beat landed.
      A tab nobody is looking at now stays quiet instead of beating
      unreliably, and the window decides when that reads as away. Note
      that it must stay quiet rather than announce itself as hidden:
      somebody with two tabs open would otherwise have one saying "here"
      and the other saying "away", twenty seconds apart, for ever.
   2. The writer stamped its own clock and the reader compared its own.
      Two machines a few tens of seconds apart sat right on the boundary
      and flipped back and forth. Both sides now use the server clock,
      which the app already works out for message ordering.
   3. Whether someone counted as online was only recomputed when some
      document changed, so it depended on when anyone happened to write.
      It is now judged on a steady timer as well. */
const ONLINE_WINDOW = 75000;   // comfortably more than three heartbeats
const BEAT_MS = 20000;
const JUDGE_MS = 10000;
const atSynced = () => Date.now() + (window.__lnSkew || 0);
let peerHandlers = [], topicHandlers = {}, beat = null, judgeTimer = null, lastSeen = [];
const room = {
  presence(){ /* started once signed in, below */ },
  onPeers(fn){ peerHandlers.push(fn); },
  on(topic, fn){ (topicHandlers[topic] = topicHandlers[topic] || []).push(fn); },
  emit(topic, data){
    if (!me) return;
    setDoc(doc(fs, "presence/" + me.uid), {
      name: me.displayName || "Someone", at: atSynced(),
      signal: topic, payload: data || {}
    }, { merge: true }).catch(() => {});
  }
};
/* ask the server what time it thinks it is, so every device stamps
   messages against one clock instead of its own */
async function syncClock(){
  if (!me) return;
  try {
    const ref = doc(fs, "clock/" + me.uid);
    await setDoc(ref, { t: serverTimestamp() });
    const snap = await getDoc(ref);
    const t = snap.exists() && snap.data().t;
    if (t && t.toMillis) window.__lnSkew = t.toMillis() - Date.now();
  } catch (e) { window.__lnSkew = 0; }
}

function startPresenceFeed(){
  if (!me) return;
  /* only a tab being looked at reports in. A hidden one writes nothing at
     all, so two tabs of the same person can never contradict each other. */
  const write = () => {
    if (document.hidden) return;
    setDoc(doc(fs, "presence/" + me.uid),
      { name: me.displayName || "Someone", at: atSynced(), hidden: false },
      { merge: true }).catch(() => {});
  };

  write();
  clearInterval(beat);
  beat = setInterval(write, BEAT_MS);
  /* coming back to the tab reports in at once, rather than waiting for a
     beat the browser may have slowed down while it was in the background */
  document.addEventListener("visibilitychange", write);
  window.addEventListener("focus", write);

  /* who is online is decided here, from the last thing each person wrote */
  const judge = () => {
    const t = atSynced();
    const live = [];
    lastSeen.forEach(v => {
      if (v.hidden) return;                                   // reading elsewhere
      if (t - (v.at || 0) >= ONLINE_WINDOW) return;            // gone quiet
      live.push({ state: { id: v.id, name: v.name } });
    });
    peerHandlers.forEach(fn => fn(live));
  };

  onSnapshot(collection(fs, "presence"), (snap) => {
    lastSeen = [];
    const t = atSynced();
    snap.docs.forEach(d => {
      const v = d.data() || {};
      lastSeen.push({ id: d.id, name: v.name, at: v.at, hidden: v.hidden });
      if (v.signal === "typing" && v.payload && t - (v.payload.at || 0) < 3000 && d.id !== me.uid){
        (topicHandlers.typing || []).forEach(fn => fn({ data: { ...v.payload, id: d.id } }));
      }
    });
    judge();
  }, (err) => console.error("LinkNest presence feed failed:", err));

  clearInterval(judgeTimer);
  judgeTimer = setInterval(judge, JUDGE_MS);
}

/* ---------- hand the app its services once a person signs in ---------- */
const provider = new GoogleAuthProvider();
function sayAuth(text){
  const el = document.getElementById("authErr");
  if (el) el.textContent = text;
}
/* a popup is blocked more often than anything else, and on a phone it is
   usually refused outright, so those cases go the whole-page route instead */
const POPUP_NO = {
  "auth/popup-blocked": 1,
  "auth/popup-closed-by-user": 1,
  "auth/cancelled-popup-request": 1,
  "auth/operation-not-supported-in-this-environment": 1,
  "auth/web-storage-unsupported": 1
};
window.LinkNestAuth = {
  signIn: async () => {
    sayAuth("");
    try {
      await signInWithPopup(auth, provider);
      return;
    } catch (e) {
      const code = (e && e.code) || "";
      console.error("LinkNest sign-in failed:", code, e);

      if (POPUP_NO[code]){
        sayAuth("Opening Google sign-in…");
        try { await signInWithRedirect(auth, provider); return; }
        catch (err){
          sayAuth("Sign-in could not start — " + ((err && err.code) || "unknown"));
          return;
        }
      }
      if (code === "auth/unauthorized-domain"){
        sayAuth("This address is not on the authorised list. Add it in Firebase → Authentication → Settings → Authorised domains.");
        return;
      }
      if (code === "auth/operation-not-allowed"){
        sayAuth("Google sign-in is switched off for this project. Turn it on in Firebase → Authentication → Sign-in method.");
        return;
      }
      if (code === "auth/network-request-failed"){
        sayAuth("No connection to Google. Check the network and try again.");
        return;
      }
      /* anything else: say exactly what Firebase said, because
         "try again" tells nobody anything */
      sayAuth("Sign-in did not complete — " + (code || (e && e.message) || "unknown error"));
    }
  },
  /* a fresh page for a fresh account: nothing from the last one is kept */
  signOut: () => signOut(auth).then(() => location.reload()).catch(() => location.reload())
};

/* show the sign-in screen straight away; auth state only ever hides it */
(function () {
  const gate = document.getElementById("gate");
  if (gate) gate.hidden = false;
})();

onAuthStateChanged(auth, async (account) => {
  me = account || null;
  const gate = document.getElementById("gate");
  if (!me){
    if (gate) gate.hidden = false;
    window.LinkNestBackend = null;
    document.dispatchEvent(new Event("linknest:signedout"));
    return;
  }
  if (gate) gate.hidden = true;
  /* your display name, so other people can see who you are */
  try {
    await setDoc(doc(fs, "profiles/" + me.uid), {
      name: me.displayName || "Someone",
      lower: (me.displayName || "someone").toLowerCase(),
      at: Date.now()
    }, { merge: true });
  } catch (e) {}
  await syncClock();
  startPresenceFeed();
  window.LinkNestBackend = { db, user, room };
  document.dispatchEvent(new Event("linknest:backend"));
});
