/* LinkNest — application layer, backend-agnostic. */

"use strict";
/* ============================================================
   LinkNest — data layer.
   Shared state lives in the database; a direct thread's key is derived
   from the two account ids, so any device signed into an account can read
   it. Every list the UI draws is held in one of the structures above.
   ============================================================ */

const nest = {
  db: null, user: null, room: null,
  me: null, canWrite: null, role: "member",
  ready: false,

  /* structures */
  tree: new NaryTree(new TreeNode("root", "LinkNest", "server")),
  spaceIndex: new HashMap(),      // node id -> db doc
  msgList: new DoublyLinkedList(),// messages of the open conversation
  msgIndex: new HashMap(),        // message id -> list node
  pinHeap: new MaxHeap(),
  graph: new Graph(),             // the people network
  trie: new Trie(),
  unseen: new Queue(),            // what arrived while you were away
  undo: new Stack(),
  nav: new Stack(),
  seenAt: new HashMap(),          // room id -> last time you looked
  joined: new HashMap(),          // room id -> true, the rooms you are in
  replyTo: null,                  // the message you are answering
  nicks: new HashMap(),           // your private names for other people
  loadingConv: false,             // true while a conversation is still arriving
  reads: new HashMap(),           // "room~user" -> how far that person has read
  nudgedAt: 0,                    // the newest nudge already announced
  members: new HashMap(),         // "room~user" -> when they joined
  invites: new HashMap(),         // room id -> an invite waiting for you
  convLimit: 300,                 // how many messages the query asks for
  convWindow: 200,                 // how many of those the feed draws
  keepWindow: false,              // a "load earlier" re-subscribe keeps them
  play: null,                     // what this room is listening to
  playSub: null,
  listening: false,               // you have pressed join on the player
  later: new MaxHeap(),           // messages waiting for their send time
  unreadCount: new HashMap(),
  names: new HashMap(),           // user id -> platform name (fallback)
  handles: new HashMap(),         // user id -> the username they chose
  avatars: new HashMap(),         // user id -> { e: emoji, c: colour }
  feedSig: null,
  listSig: null,
  topSig: null,
  keys: new HashMap(),            // user id -> public JWK
  links: new HashMap(),           // "a~b" -> link doc
  peers: new HashMap(),           // live presence
  lastMsg: new HashMap(),         // room id -> newest message, for the list preview

  view: { kind: "room", id: null },
  directory: new List(),
  liveBroken: null,
  askedHandle: false,
  epoch: 0,
  tab: "rooms",
  filter: "all",
  pinnedRooms: new HashMap(),
  reveal: false,
  subs: { msgs: null, pins: null },
  pairKeys: new HashMap(),
  oldKeys: new HashMap(),
  plain: new HashMap()
};

const PRIV_KEY = "linknest.privatekey.v1";
const esc = (s) => String(s == null ? "" : s).replace(/[&<>"']/g, c => ({ "&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;" }[c]));
/* every device stamps with the server's clock, not its own, so two people
   whose clocks differ still see messages in the order they were sent */
const now = () => Date.now() + (window.__lnSkew || 0);
const pairOf = (a, b) => (a < b ? a + "~" + b : b + "~" + a);
const hueOf = (id) => {
  let h = 0; for (let i = 0; i < id.length; i++) h = (h * 31 + id.charCodeAt(i)) >>> 0;
  const palette = ["#7f9cf5","#c9a96a","#6cc9a8","#e08a7a","#a98cd8","#6fb3d8","#d1c06a","#d98bb4"];
  return palette[h % palette.length];
};
const nameOf = (id) => nest.nicks.get(id) || nest.handles.get(id) || nest.names.get(id) || "Someone";
const realNameOf = (id) => nest.handles.get(id) || nest.names.get(id) || "Someone";
const initial = (id) => (nameOf(id).trim().charAt(0) || "?").toUpperCase();
/* the line under a name in the direct list. Once you have given someone
   your own name for them, their username is not shown anywhere: a rename
   you can still see through is not really a rename. */
const previewOf = (id) => {
  if (nest.nicks.has(id)) return "";
  const h = nest.handles.get(id);
  return h ? "@" + h : "Direct message";
};
const clock = (t) => new Date(t).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
const dayOf = (t) => new Date(t).toDateString();
const relTime = (t) => {
  const d = now() - t;
  if (d < 60000) return "now";
  if (d < 3600000) return Math.floor(d / 60000) + "m";
  if (d < 86400000) return Math.floor(d / 3600000) + "h";
  return Math.floor(d / 86400000) + "d";
};

/* ---------- encryption: one key per conversation, not one per browser ----------
   A thread's key is derived from the two account ids, so every device signed
   into an account arrives at the same key and reads the same history. Who may
   fetch a thread at all is decided by the database rules: only its two members
   can read those documents, and the text on the wire and at rest is ciphertext.
   Messages written under the older per-browser scheme still open through
   `legacy`, on the browser that holds that key. */
const seal = {
  legacy: null, pubJwk: null,
  async start(){
    /* no new keypair is made here. An existing one is kept only so that
       messages written before this change still open where they were written. */
    this.legacy = null; this.pubJwk = null;
    let stored = null;
    try { stored = localStorage.getItem(PRIV_KEY); } catch (e) {}
    if (!stored) return;
    try {
      const both = JSON.parse(stored);
      this.legacy = await crypto.subtle.importKey("jwk", both.priv, { name: "ECDH", namedCurve: "P-256" }, false, ["deriveKey"]);
      this.pubJwk = both.pub || null;
    } catch (e) { this.legacy = null; this.pubJwk = null; }
  },
  async keyFor(otherId){
    if (!nest.me || !otherId) return null;
    const cached = nest.pairKeys.get(otherId);
    if (cached) return cached;
    const enc = new TextEncoder();
    try {
      const base = await crypto.subtle.importKey("raw",
        enc.encode("linknest/thread/v2/" + pairOf(nest.me, otherId)), "PBKDF2", false, ["deriveKey"]);
      const k = await crypto.subtle.deriveKey(
        { name: "PBKDF2", salt: enc.encode("linknest-thread-salt-v2"), iterations: 100000, hash: "SHA-256" },
        base, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
      nest.pairKeys.set(otherId, k);
      return k;
    } catch (e) { return null; }
  },
  async legacyKeyFor(otherId){
    if (!this.legacy) return null;
    const cached = nest.oldKeys.get(otherId);
    if (cached) return cached;
    const jwk = nest.keys.get(otherId);
    if (!jwk) return null;
    try {
      const theirs = await crypto.subtle.importKey("jwk", jwk, { name: "ECDH", namedCurve: "P-256" }, false, []);
      const k = await crypto.subtle.deriveKey({ name: "ECDH", public: theirs }, this.legacy,
        { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
      nest.oldKeys.set(otherId, k);
      return k;
    } catch (e) { return null; }
  },
  async lock(otherId, text){
    const k = await this.keyFor(otherId);
    if (!k) return null;
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, k, new TextEncoder().encode(text));
    return { iv: b64(iv), ct: b64(new Uint8Array(ct)), v: 2 };
  },
  async unlock(otherId, env){
    if (!env || !env.ct) return null;
    let bytes, iv;
    try { bytes = unb64(env.ct); iv = unb64(env.iv); } catch (e) { return null; }
    const k = await this.keyFor(otherId);
    if (k){
      try { return new TextDecoder().decode(await crypto.subtle.decrypt({ name: "AES-GCM", iv }, k, bytes)); }
      catch (e) { /* written under the older scheme, try that below */ }
    }
    const old = await this.legacyKeyFor(otherId);
    if (old){
      try { return new TextDecoder().decode(await crypto.subtle.decrypt({ name: "AES-GCM", iv }, old, bytes)); }
      catch (e) {}
    }
    return null;
  }
};

/* decrypting on every repaint is wasted work, so each message is opened once */
async function plainOf(otherId, m){
  if (!m) return "";
  const hit = nest.plain.get(m.id);
  if (hit !== undefined && hit !== null) return hit;
  const text = await seal.unlock(otherId, m);
  if (text !== null){
    if (nest.plain.size > 1500) nest.plain = new HashMap();
    nest.plain.set(m.id, text);
  }
  return text;
}
function b64(bytes){ let s = ""; for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]); return btoa(s); }
function unb64(str){ const bin = atob(str), out = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i); return out; }

/* names are asked for in one batch, whenever an unfamiliar id shows up */
let nameWait = null, nameQueue = new HashMap();
function ensureNames(ids){
  let fresh = false;
  ids.forEach(id => { if (id && !nest.names.has(id) && !nameQueue.has(id)){ nameQueue.set(id, true); fresh = true; } });
  if (!fresh || !nest.user || !nest.user.profiles) return;
  clearTimeout(nameWait);
  nameWait = setTimeout(async () => {
    const list = []; nameQueue.keys().each(k => list.push(k));
    nameQueue = new HashMap();
    if (!list.length) return;
    try {
      const ps = await nest.user.profiles(list);
      list.forEach(id => { const p = ps[id]; nest.names.set(id, (p && p.name) || "Someone"); });
      list.forEach(id => nest.trie.insert(nameOf(id), { kind: "person", id, label: nameOf(id) }));
      render();
    } catch (e) {}
  }, 160);
}

/* ---------- rebuilding structures from database snapshots ---------- */
function rebuildTree(docs){
  const root = new TreeNode("root", "LinkNest", "server");
  nest.tree = new NaryTree(root);
  nest.spaceIndex = new HashMap();
  nest.trie = new Trie();

  const spaces = new HashMap();
  docs.forEach(d => {
    const data = d.data() || {};
    if (data.kind !== "space") return;
    const node = root.add(new TreeNode(d.id, data.name || "Space", "category"));
    spaces.set(d.id, node);
    nest.spaceIndex.set(d.id, data);
  });
  docs.forEach(d => {
    const data = d.data() || {};
    if (data.kind !== "room") return;
    const parent = (data.space ? spaces.get(data.space) : null) || root;
    const node = parent.add(new TreeNode(d.id, data.name || "room", "channel"));
    node.topic = data.topic || "";
    nest.spaceIndex.set(d.id, data);
    nest.trie.insert(data.name || "", { kind: "room", id: d.id, label: "#" + (data.name || "") });
  });
  nest.names.keys().each(id => nest.trie.insert(nameOf(id), { kind: "person", id, label: nameOf(id) }));
}

function rebuildGraph(){
  nest.graph = new Graph();
  if (nest.me) nest.graph.addVertex(nest.me);
  nest.links.keys().each(k => {
    const l = nest.links.get(k);
    if (l && l.status === "linked"){ nest.graph.addEdge(l.a, l.b); }
  });
}

/* One shape for this document, built in one place. Every write here is a
   whole-document set, so a field left out is a field deleted — which is why
   a name you gave someone used to last only until the next message arrived
   and markSeen rewrote the document without it. */
function seenDoc(){
  const rooms = {}; nest.seenAt.keys().each(k => { rooms[k] = nest.seenAt.get(k); });
  const joined = []; nest.joined.keys().each(k => joined.push(k));
  const nicks = {}; nest.nicks.keys().each(k => { nicks[k] = nest.nicks.get(k); });
  return { rooms, joined, nicks, at: now() };
}

async function saveJoins(){
  if (!nest.db || !nest.me) return;
  try { await nest.db.doc("seen/" + nest.me).set(seenDoc()); } catch (e) {}
}

function setNick(id, name){
  const clean = String(name || "").trim().slice(0, 24);
  if (clean) nest.nicks.set(id, clean); else nest.nicks.remove(id);
  saveJoins();
  nest.listSig = nest.topSig = nest.feedSig = null;
  render();
  toast(clean ? "You will see them as " + clean : "Back to their own name");
}
function roomMembers(roomId){
  const out = new List();
  nest.members.keys().each(k => {
    const parts = k.split("~");
    if (parts[0] === roomId) out.push(parts.slice(1).join("~"));
  });
  return out;
}
function roomAdmin(roomId){
  const meta = nest.spaceIndex.get(roomId);
  return meta ? meta.by : null;
}
function iAdmin(roomId){ return roomAdmin(roomId) === nest.me; }

async function writeMembership(roomId, on){
  if (!nest.db || !nest.me || !roomId) return;
  const ref = nest.db.doc("members/" + roomId + "~" + nest.me);
  try { on ? await ref.set({ room: roomId, uid: nest.me, at: now() }) : await ref.delete(); } catch (e) {}
}
async function kickMember(roomId, uid){
  if (!iAdmin(roomId)) return toast("Only the person who made this room can remove people");
  try { await nest.db.doc("members/" + roomId + "~" + uid).delete(); toast("Removed " + nameOf(uid)); }
  catch (e) { toast("Could not remove them"); }
}
async function inviteTo(roomId, uid){
  if (!nest.db || !nest.me) return;
  try {
    await nest.db.collection("invites").doc(roomId + "~" + uid).set({ room: roomId, to: uid, from: nest.me, at: now() });
    toast("Invited " + nameOf(uid));
  } catch (e) { toast("Could not send that invite"); }
}
async function acceptInvite(roomId){
  joinRoom(roomId);
  try { await nest.db.collection("invites").doc(roomId + "~" + nest.me).delete(); } catch (e) {}
}

function joinRoom(id, silent){
  nest.joined.set(id, true);
  writeMembership(id, true);
  saveJoins();
  if (!silent){ nest.view = { kind: "room", id }; watchConversation(); toast("Joined #" + roomName(id)); }
  render();
}
function leaveRoom(id){
  nest.joined.remove(id);
  writeMembership(id, false);
  saveJoins();
  if (nest.view.kind === "room" && nest.view.id === id){
    const next = firstJoinedRoom();
    nest.view = { kind: "room", id: next ? next.id : null };
    watchConversation();
  }
  render();
  toast("Left #" + roomName(id));
}
function firstJoinedRoom(){
  let found = null;
  nest.tree.walk(n => { if (!found && n.kind === "channel" && nest.joined.has(n.id)) found = n; });
  return found;
}

function firstRoom(){
  let found = null;
  nest.tree.walk(n => { if (!found && n.kind === "channel") found = n; });
  return found;
}
function roomNode(id){ return nest.tree.find(id); }
function roomName(id){ const n = roomNode(id); return n ? n.name : "room"; }

/* ---------- database wiring ---------- */
async function connect(){
  if (nest.wired) return;   /* a second sign-in must not add a second set of feeds */
  nest.wired = true;
  const back = window.LinkNestBackend;
  nest.db = back ? back.db : null;
  nest.user = back ? back.user : null;
  nest.room = back ? back.room : null;

  if (nest.user){
    nest.me = await nest.user.id();
    nest.canWrite = await nest.user.can("data.write");
    nest.role = "moderator";
    const mine = await nest.user.me();
    if (nest.me) nest.names.set(nest.me, (mine && mine.name) || "You");
  }
  if (!nest.db || !nest.me){ nest.ready = true; render(); return; }

  await seal.start();
  /* read back the name and avatar already on this account. Nothing
     device-specific is published: thread keys come from the account ids. */
  try {
    const mineDoc = nest.db.doc("profiles/" + nest.me);
    const snap = await mineDoc.get();
    const have = snap.exists ? (snap.data() || {}) : {};
    if (have.handle) nest.handles.set(nest.me, have.handle);
    if (have.av) nest.avatars.set(nest.me, have.av);
  } catch (e) { /* a read-only viewer has nothing to write */ }

  /* who exists, and their public keys */
  nest.db.collection("profiles").onSnapshot(async (snap) => {
    const ids = [];
    nest.directory = new List();
    snap.docs.forEach(d => {
      const p = d.data() || {};
      nest.keys.set(d.id, p.pub);
      if (p.handle) nest.handles.set(d.id, p.handle);
      if (p.av) nest.avatars.set(d.id, p.av);
      ids.push(d.id);
      nest.directory.push({ id: d.id, handle: p.handle || "" });
    });
    if (nest.me && !nest.handles.has(nest.me) && !nest.askedHandle){
      nest.askedHandle = true;
      setTimeout(() => askHandle(true), 300);
    }
    if (nest.user && ids.length){
      try {
        const ps = await nest.user.profiles(ids);
        ids.forEach(id => { const p = ps[id]; nest.names.set(id, (p && p.name) || (id === nest.me ? "You" : "Someone")); });
      } catch (e) {}
    }
    rebuildGraph(); render();
  }, onFeedError("people"));

  /* spaces and rooms */
  nest.db.collection("space").onSnapshot((snap) => {
    rebuildTree(snap.docs);
    /* the rooms you are in may arrive after your saved list did, so the
       landing room is chosen here too, not only in loadSeen */
    const lost = nest.view.kind === "room" && nest.view.id && !roomNode(nest.view.id);
    const empty = nest.view.kind === "room" && !nest.view.id && nest.loadedJoins;
    if (lost || empty){
      const f = firstJoinedRoom();
      if (f || lost){
        nest.view = { kind: "room", id: f ? f.id : null };
        watchConversation();
      }
    }
    render();
  }, onFeedError("rooms"));

  /* the people network */
  nest.db.collection("pins").limit(200).onSnapshot((snap) => {
    nest.pinnedRooms = new HashMap();
    snap.docs.forEach(d => { const p = d.data() || {}; if (p.room) nest.pinnedRooms.set(p.room, true); });
    render();
  }, onFeedError("pins"));

  /* who belongs to which room, and who has been invited */
  nest.db.collection("members").limit(600).onSnapshot((snap) => {
    nest.members = new HashMap();
    const who = [];
    snap.docs.forEach(d => { const r = d.data() || {}; if (r.uid && r.room){ nest.members.set(r.room + "~" + r.uid, r.at || 0); who.push(r.uid); } });
    ensureNames(who);
    nest.listSig = nest.topSig = null;
    render();
  }, onFeedError("room members"));

  nest.db.collection("invites").where("to", "==", nest.me).limit(40).onSnapshot((snap) => {
    const had = nest.invites;
    nest.invites = new HashMap();
    const fresh = [];
    snap.docs.forEach(d => {
      const i = d.data() || {};
      if (!i.room) return;
      nest.invites.set(i.room, i);
      if (nest.sawInvites && !had.has(i.room)) fresh.push(i);
    });
    /* say so out loud: an invite that only shows up on a tab you have to
       go looking for is an invite nobody notices */
    fresh.forEach(i => {
      toast(nameOf(i.from) + " invited you to #" + roomName(i.room));
      if (typeof chime === "function") chime();
    });
    nest.sawInvites = true;
    nest.listSig = null;
    render();
  }, onFeedError("invites"));

  /* how far everyone has read, and who is poking whom */
  nest.db.collection("reads").limit(400).onSnapshot((snap) => {
    nest.reads = new HashMap();
    snap.docs.forEach(d => { const r = d.data() || {}; if (r.uid) nest.reads.set(r.room + "~" + r.uid, r.at || 0); });
    nest.feedSig = null;
    render();
  }, onFeedError("read markers"));

  nest.db.collection("nudges").where("to", "==", nest.me).limit(30).onSnapshot((snap) => {
    let newest = 0, from = null;
    snap.docs.forEach(d => { const n = d.data() || {}; if ((n.at || 0) > newest){ newest = n.at; from = n.from; } });
    if (newest > nest.nudgedAt && nest.nudgedAt !== 0 && from){
      toast(nameOf(from) + " nudged you");
      if (typeof chime === "function") chime();
      if (typeof notify === "function") notify(nameOf(from), "nudged you on LinkNest");
    }
    if (newest > nest.nudgedAt) nest.nudgedAt = newest;
  }, onFeedError("nudges"));

  nest.db.collection("links").onSnapshot((snap) => {
    nest.links = new HashMap();
    const who = [];
    snap.docs.forEach(d => { const l = d.data() || {}; nest.links.set(d.id, l); who.push(l.a, l.b); });
    ensureNames(who);
    rebuildGraph(); render();
  }, onFeedError("connections"));

  /* unread: every room's newest message, so the list can show a preview */
  nest.db.collection("messages").orderBy("at", "desc").limit(220).onSnapshot((snap) => {
    nest.lastMsg = new HashMap();
    nest.unreadCount = new HashMap();
    nest.unseen = new Queue();
    snap.docs.forEach(d => {
      const m = d.data() || {};
      if (!m.room) return;
      if (!nest.lastMsg.has(m.room)) nest.lastMsg.set(m.room, m);
      ensureNames([m.from]);
      const seen = nest.seenAt.get(m.room) || 0;
      if (m.at > seen && m.from !== nest.me){
        nest.unreadCount.set(m.room, (nest.unreadCount.get(m.room) || 0) + 1);
        nest.unseen.enqueue({ room: m.room, from: m.from, at: m.at });
      }
    });
    render();
  }, onFeedError("recent messages"));

  loadSeen();
  watchConversation();
  startPresence();
  nest.ready = true;
  render();
}

/* what you have already read is private to you */
async function loadSeen(){
  if (!nest.db || !nest.me) return;
  try {
    const d = await nest.db.doc("seen/" + nest.me).get();
    if (d.exists){
      const data = d.data() || {};
      const map = data.rooms || {};
      Object.keys(map).forEach(k => nest.seenAt.set(k, map[k]));
      (data.joined || []).forEach(id => nest.joined.set(id, true));
      const nicks = data.nicks || {};
      Object.keys(nicks).forEach(k => nest.nicks.set(k, nicks[k]));
      nest.loadedJoins = true;
      nest.joined.keys().each(id => writeMembership(id, true));
      /* land on a room you are actually in, never one you have not joined */
      if (nest.view.kind === "room" && nest.view.id && !nest.joined.has(nest.view.id)) nest.view = { kind: "room", id: null };
      const mine = firstJoinedRoom();
      if (mine && !nest.view.id){ nest.view = { kind: "room", id: mine.id }; watchConversation(); }
      render();
    } else { nest.loadedJoins = true; nest.view = { kind: "room", id: null }; render(); }
  } catch (e) {
    console.error("LinkNest could not read what you have already seen:", e);
    nest.loadedJoins = true;
    render();
  }
}
let seenTimer = null;
function markSeen(roomId){
  nest.seenAt.set(roomId, now());
  nest.unreadCount.set(roomId, 0);
  if (!nest.db || !nest.me) return;
  clearTimeout(seenTimer);
  seenTimer = setTimeout(async () => {
    try { await nest.db.doc("seen/" + nest.me).set(seenDoc()); } catch (e) {}
  }, 1200);
}

/* the click handler below is async, so anything it throws becomes a
   rejected promise and never reaches window.onerror. Surface those. */
window.addEventListener("unhandledrejection", (e) => {
  console.error("LinkNest: something failed without being caught:", (e && e.reason) || e);
});

/* a live feed that dies silently is the worst kind of bug, so say so */
function onFeedError(what){
  return (err) => {
    const code = (err && err.code) || "";
    console.error("LinkNest live feed failed:", what, err);
    nest.liveBroken = what + (code ? " (" + code + ")" : "");
    render();
  };
}

/* subscribe to whichever conversation is open */
function watchConversation(){
  if (!nest.db) return;
  /* a snapshot that arrives after the view moved on must not overwrite it */
  const epoch = ++nest.epoch;
  const stale = () => epoch !== nest.epoch;
  if (nest.subs.msgs){ nest.subs.msgs(); nest.subs.msgs = null; }
  if (nest.subs.pins){ nest.subs.pins(); nest.subs.pins = null; }
  nest.msgList = new DoublyLinkedList();
  nest.msgIndex = new HashMap();
  nest.pinHeap = new MaxHeap();
  nest.loadingConv = !!nest.view.id;
  nest.convOpenedAt = Date.now();
  if (!nest.keepWindow){ nest.convLimit = 300; nest.convWindow = 200; }
  nest.keepWindow = false;

  watchPlayback();
  if (nest.view.kind === "room" && nest.view.id){
    nest.subs.msgs = nest.db.collection("messages")
      .where("room", "==", nest.view.id).orderBy("at", "desc").limit(nest.convLimit || 300)
      .onSnapshot((snap) => {
        if (stale()) return;
        nest.msgList = new DoublyLinkedList();
        nest.msgIndex = new HashMap();
        const who = [];
        /* the query hands back newest first so that the limit keeps the newest;
           the feed reads oldest first, so turn it round here */
        const docs = snap.docs.slice().reverse();
        docs.forEach(d => {
          const body = { id: d.id, ...(d.data() || {}) };
          const node = nest.msgList.append(body);
          nest.msgIndex.set(d.id, node);
          who.push(body.from);
        });
        ensureNames(who);
        nest.loadingConv = false;
        markSeen(nest.view.id);
        render();
      }, onFeedError("this room"));
    nest.subs.pins = nest.db.collection("pins").where("room", "==", nest.view.id).limit(40)
      .onSnapshot((snap) => {
        if (stale()) return;
        nest.pinHeap = new MaxHeap();
        snap.docs.forEach(d => nest.pinHeap.push({ id: d.id, ...(d.data() || {}) }));
        render();
      }, onFeedError("pinned messages"));
  } else if (nest.view.kind === "dm" && nest.view.id && nest.me){
    const pair = pairOf(nest.me, nest.view.id);
    nest.subs.msgs = nest.db.collection("dms").where("members", "array-contains", nest.me).where("pair", "==", pair).orderBy("at", "desc").limit(nest.convLimit || 300)
      .onSnapshot((snap) => {
        if (stale()) return;
        nest.msgList = new DoublyLinkedList();
        nest.msgIndex = new HashMap();
        const who = [];
        const docs = snap.docs.slice().reverse();
        docs.forEach(d => {
          const body = { id: d.id, ...(d.data() || {}) };
          const node = nest.msgList.append(body);
          nest.msgIndex.set(d.id, node);
          who.push(body.from);
        });
        ensureNames(who);
        nest.loadingConv = false;
        render();
      }, onFeedError("this conversation"));
  }
}

/* ---------- live presence ---------- */
function startPresence(){
  if (!nest.room) return;
  nest.room.presence({ id: nest.me, at: now() });
  nest.room.onPeers((peers) => {
    nest.peers = new HashMap();
    (peers || []).forEach(p => {
      const st = p.state || p.presence || {};
      if (st && st.id) nest.peers.set(st.id, st);
    });
    const seen = []; nest.peers.keys().each(k => seen.push(k)); ensureNames(seen);
    render();
  });
  nest.room.on("typing", (e) => {
    const d = (e && e.data) || e || {};
    if (!d.id || d.id === nest.me) return;
    nest.typingWho = d; nest.typingAt = now();
    renderTyping();
    setTimeout(renderTyping, 3200);
  });
}
let typedAt = 0;
function pingTyping(){
  if (!nest.room || now() - typedAt < 1600) return;
  typedAt = now();
  nest.room.emit("typing", { id: nest.me, where: nest.view.kind + ":" + nest.view.id, at: now() });
}
const isLive = (id) => nest.peers.has(id);

/* ---------- the listening room ----------
   One record per room holds what is playing and when it started, so a
   late arrival works out their own position instead of being pushed one. */
function videoIdFrom(url){
  const s = String(url || "").trim();
  let m = /(?:youtube\.com\/watch\?v=|youtu\.be\/|youtube\.com\/embed\/|youtube\.com\/shorts\/)([A-Za-z0-9_-]{11})/.exec(s);
  if (m) return m[1];
  if (/^[A-Za-z0-9_-]{11}$/.test(s)) return s;
  return null;
}
function watchPlayback(){
  if (nest.playSub){ nest.playSub(); nest.playSub = null; }
  nest.play = null;
  if (!nest.db || nest.view.kind !== "room" || !nest.view.id) return;
  nest.playSub = nest.db.doc("play/" + nest.view.id).onSnapshot((snap) => {
    nest.play = snap.exists ? (snap.data() || null) : null;
    renderPlayer();
  }, onFeedError("the listening room"));
}
async function writePlay(patch){
  if (!nest.db || !nest.view.id) return;
  const base = nest.play || { queue: [], skips: [] };
  try { await nest.db.doc("play/" + nest.view.id).set({ ...base, ...patch, room: nest.view.id }); }
  catch (e) { toast("Could not update the player"); }
}
async function queueTrack(url){
  const id = videoIdFrom(url);
  if (!id) return toast("Paste a YouTube link");
  const cur = nest.play || { queue: [], skips: [] };
  if (!cur.videoId){
    await writePlay({ videoId: id, title: "", by: nest.me, startedAt: now(), paused: false, skips: [], queue: cur.queue || [] });
    toast("Playing now");
  } else {
    const q = (cur.queue || []).concat([{ id, by: nest.me }]);
    await writePlay({ queue: q });
    toast("Added to the queue");
  }
}
async function advanceTrack(){
  const cur = nest.play;
  if (!cur) return;
  const q = (cur.queue || []).slice();
  const next = q.shift();
  if (!next) return writePlay({ videoId: null, paused: true, skips: [], queue: [] });
  await writePlay({ videoId: next.id, by: next.by, startedAt: now(), paused: false, skips: [], queue: q });
}
async function togglePlay(){
  const cur = nest.play;
  if (!cur || !cur.videoId) return;
  if (cur.paused){
    /* resume where we stopped */
    await writePlay({ paused: false, startedAt: now() - (cur.heldAt || 0) * 1000, by: nest.me });
  } else {
    await writePlay({ paused: true, heldAt: Math.max(0, (now() - (cur.startedAt || now())) / 1000), by: nest.me });
  }
}
async function voteSkip(){
  const cur = nest.play;
  if (!cur || !cur.videoId) return;
  const skips = (cur.skips || []).slice();
  const at = skips.indexOf(nest.me);
  if (at > -1) skips.splice(at, 1); else skips.push(nest.me);
  const present = Math.max(1, roomMembers(nest.view.id).length);
  if (skips.length * 2 > present) return advanceTrack();
  await writePlay({ skips });
}
async function dropFromQueue(idx){
  const cur = nest.play;
  if (!cur) return;
  const q = (cur.queue || []).slice();
  const item = q[idx];
  if (!item) return;
  if (item.by !== nest.me && !iAdmin(nest.view.id)) return toast("Only who added it, or the room admin, can remove it");
  q.splice(idx, 1);
  await writePlay({ queue: q });
}

/* ---------- a poke for someone who has gone quiet ---------- */
async function nudge(who){
  if (!nest.db || !nest.me || who === nest.me) return;
  try {
    await nest.db.collection("nudges").add({ to: who, from: nest.me, at: now(),
      room: nest.view.kind === "room" ? nest.view.id : null });
    toast("Nudged " + nameOf(who));
  } catch (e) { toast("Could not nudge them"); }
}

/* who has read up to a given moment in this room */
function readersAt(stamp){
  const out = new List();
  if (nest.view.kind !== "room" || !nest.view.id) return out;
  nest.reads.keys().each(k => {
    const parts = k.split("~");
    if (parts[0] !== nest.view.id) return;
    const uid = parts.slice(1).join("~");
    if (uid === nest.me) return;
    if ((nest.reads.get(k) || 0) >= stamp) out.push(uid);
  });
  return out;
}

/* ---------- mentions ---------- */
function findMentions(text){
  const out = [];
  const lower = String(text || "").toLowerCase();
  nest.handles.keys().each(id => {
    const h = nest.handles.get(id);
    if (h && lower.indexOf("@" + h.toLowerCase()) > -1) out.push(id);
  });
  return out;
}

/* ---------- polls ---------- */
async function createPoll(question, options){
  const opts = options.filter(o => o.trim()).slice(0, 4).map(o => o.trim());
  if (!question.trim() || opts.length < 2) return toast("A poll needs a question and two options");
  if (nest.view.kind !== "room") return toast("Polls live in rooms");
  try {
    await nest.db.collection("messages").add({
      room: nest.view.id, from: nest.me, at: now(),
      text: question.trim(), kind: "poll", opts, votes: {}
    });
  } catch (e) { toast("Could not start that poll"); }
}
async function votePoll(msgId, idx){
  const node = nest.msgIndex.get(msgId);
  if (!node) return;
  const current = node.value.votes || {};
  const votes = JSON.parse(JSON.stringify(current));
  Object.keys(votes).forEach(k => { votes[k] = (votes[k] || []).filter(u => u !== nest.me); });
  const key = String(idx);
  const already = (current[key] || []).indexOf(nest.me) > -1;
  if (!already) votes[key] = (votes[key] || []).concat([nest.me]);
  Object.keys(votes).forEach(k => { if (!votes[k].length) delete votes[k]; });
  try { await nest.db.collection("messages").doc(msgId).update({ votes }); }
  catch (e) { toast("Could not record your vote"); }
}

/* ---------- messages that wait for their moment ---------- */
const LATER_KEY = "linknest.scheduled.v1";
function loadLater(){
  nest.later = new MaxHeap();
  let raw = [];
  try { raw = JSON.parse(localStorage.getItem(LATER_KEY) || "[]"); } catch (e) {}
  raw.forEach(x => nest.later.push({ when: x.when, room: x.room, text: x.text, priority: -x.when }));
}
function saveLater(){
  const out = [];
  nest.later.a.each(x => out.push({ when: x.when, room: x.room, text: x.text }));
  try { localStorage.setItem(LATER_KEY, JSON.stringify(out)); } catch (e) {}
}
function scheduleMessage(text, when){
  if (!text.trim()) return toast("Write the message first");
  if (nest.view.kind !== "room") return toast("Scheduling works in rooms");
  nest.later.push({ when, room: nest.view.id, text: text.trim(), priority: -when });
  saveLater(); render();
  toast("Queued for " + new Date(when).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }));
}
function dropLater(when){
  const keep = new MaxHeap();
  nest.later.a.each(x => { if (String(x.when) !== String(when)) keep.push(x); });
  nest.later = keep; saveLater(); render();
}
async function flushLater(){
  if (!nest.later.size || !nest.db || !nest.me) return;
  while (nest.later.size && -nest.later.peek().priority <= now()){
    const due = nest.later.pop();
    try {
      await nest.db.collection("messages").add({
        room: due.room, from: nest.me, text: due.text, at: now(), mentions: findMentions(due.text)
      });
      toast("Sent your scheduled message to #" + roomName(due.room));
    } catch (e) { toast("A scheduled message did not send"); }
  }
  saveLater(); render();
}
setInterval(flushLater, 15000);

/* ---------- who introduced whom ---------- */
function introTree(){
  const firstBy = new HashMap(), when = new HashMap();
  nest.links.keys().each(k => {
    const l = nest.links.get(k);
    if (!l || l.status !== "linked") return;
    const joiner = l.by === l.a ? l.b : l.a;
    const prior = when.get(joiner);
    if (prior === undefined || l.at < prior){ when.set(joiner, l.at); firstBy.set(joiner, l.by); }
  });
  const kids = new HashMap();
  nest.directory.each(p => {
    const parent = firstBy.get(p.id) || "__root__";
    if (!kids.has(parent)) kids.set(parent, new List());
    kids.get(parent).push(p.id);
  });
  return kids;
}

/* ---------- your username ---------- */
async function saveHandle(raw){
  /* mentions are matched on this, so only characters a mention can carry */
  const handle = raw.trim().replace(/[^A-Za-z0-9_.-]/g, "").slice(0, 24);
  if (handle.length < 2) return toast("Use at least two letters, numbers or _");
  if (!nest.db || !nest.me) return;
  let taken = false;
  nest.directory.each(p => { if (p.id !== nest.me && p.handle.toLowerCase() === handle.toLowerCase()) taken = true; });
  if (taken) return toast("Someone already uses that name");
  try {
    const ref = nest.db.doc("profiles/" + nest.me);
    const snap = await ref.get();
    const have = snap.exists ? (snap.data() || {}) : {};
    await ref.set({ ...have, handle, lower: handle.toLowerCase(), at: now() });
    nest.handles.set(nest.me, handle);
    render();
    toast("You are " + handle + " here");
  } catch (e) { toast("Could not save that name"); }
}

/* ---------- actions ---------- */
async function sendNow(text, extra){
  const body = text.trim();
  if ((!body && !extra) || !nest.db || !nest.me) return;
  if (!can(nest.role, "send")) return toast("Your access level cannot post");

  const reply = nest.replyTo ? { id: nest.replyTo.id, from: nest.replyTo.from, text: String(nest.replyTo.text || "").slice(0, 90) } : null;
  nest.replyTo = null;

  try {
    if (nest.view.kind === "room"){
      const doc = { room: nest.view.id, from: nest.me, text: body, at: now(), mentions: findMentions(body) };
      if (reply) doc.reply = reply;
      if (extra) Object.assign(doc, extra);
      await nest.db.collection("messages").add(doc);
    } else {
      const other = nest.view.id;
      const env = await seal.lock(other, body);
      if (!env) return toast("This browser cannot encrypt messages. Try a different browser.");
      const pair = pairOf(nest.me, other);
      /* the quote itself stays out of the database: we store only which
         message was answered, and each side decrypts it locally */
      const doc = { pair, a: pair.split("~")[0], b: pair.split("~")[1],
        members: [nest.me, other], from: nest.me, to: other, at: now(), ...env };
      if (reply) doc.reply = { id: reply.id, from: reply.from };
      if (extra) Object.assign(doc, extra);
      await nest.db.collection("dms").add(doc);
    }
  } catch (e) {
    toast(e && e.code === "invalid_argument" ? "Your access level is read-only here" : "Message did not send, try again");
  }
}

async function removeMessage(id){
  const node = nest.msgIndex.get(id);
  if (!node) return;
  const body = node.value;
  const mine = body.from === nest.me;
  if (!mine && !can(nest.role, "deleteAny")) return toast("Only a moderator can remove someone else's message");
  const path = nest.view.kind === "room" ? "messages" : "dms";
  const copy = { ...body }; delete copy.id;
  try {
    await nest.db.collection(path).doc(id).delete();
    nest.undo.push({ label: "removed a message", async undo(){ await nest.db.collection(path).doc(id).set(copy); } });
    toast("Removed — undo is in the header");
    render();
  } catch (e) { toast("Could not remove that"); }
}

async function pinMessage(id){
  if (!can(nest.role, "pin")) return toast("Only a moderator can pin");
  const node = nest.msgIndex.get(id);
  if (!node || nest.view.kind !== "room") return;
  const label = String(node.value.text || "").slice(0, 70);
  try {
    const ref = await nest.db.collection("pins").add({ room: nest.view.id, msgId: id, label, priority: 2, at: now() });
    nest.undo.push({ label: "pinned a message", async undo(){ await nest.db.collection("pins").doc(ref.id).delete(); } });
    render();
    toast("Pinned to the top of this room");
  } catch (e) { toast("Could not pin that"); }
}

async function makeRoom(name, topic, space){
  if (!can(nest.role, "manageChannels")) return toast("Only a moderator can add rooms");
  const clean = name.trim().toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-|-$/g, "");
  if (!clean) return toast("Give the room a name");
  const spaceName = (space || "General").trim();
  let spaceId = null;
  nest.spaceIndex.keys().each(k => {
    const d = nest.spaceIndex.get(k);
    if (d && d.kind === "space" && String(d.name).toLowerCase() === spaceName.toLowerCase()) spaceId = k;
  });
  try {
    if (!spaceId){
      const s = await nest.db.collection("space").add({ kind: "space", name: spaceName, at: now(), by: nest.me });
      spaceId = s.id;
    }
    const r = await nest.db.collection("space").add({ kind: "room", name: clean, topic: topic.trim(), space: spaceId, at: now(), by: nest.me });
    nest.undo.push({ label: "added #" + clean, async undo(){ await nest.db.collection("space").doc(r.id).delete(); } });
    nest.joined.set(r.id, true); writeMembership(r.id, true); saveJoins();
    nest.view = { kind: "room", id: r.id }; watchConversation(); render();
    toast("#" + clean + " is live for everyone here");
  } catch (e) { toast("Could not create that room"); }
}

async function removeSpace(id){
  if (!can(nest.role, "manageChannels")) return toast("Only a moderator can remove a space");
  const node = roomNode(id);
  if (!node) return;
  /* recursive: collect the subtree, delete the children before the parent */
  const doomed = [];
  nest.tree.walk(n => { if (n !== node) doomed.push(n); }, node);
  doomed.reverse();
  const bodies = [];
  try {
    for (const child of doomed){
      const snap = await nest.db.collection("space").doc(child.id).get();
      if (snap.exists) bodies.push({ id: child.id, body: snap.data() });
      await nest.db.collection("space").doc(child.id).delete();
    }
    const own = await nest.db.collection("space").doc(id).get();
    if (own.exists) bodies.push({ id, body: own.data() });
    await nest.db.collection("space").doc(id).delete();
    nest.undo.push({
      label: "removed " + node.name + " and " + doomed.length + " below it",
      async undo(){ for (const b of bodies) await nest.db.collection("space").doc(b.id).set(b.body); }
    });
    render();
    toast("Removed " + node.name + " and the " + doomed.length + " rooms inside it");
  } catch (e) { toast("Could not remove that"); }
}

async function undoLast(){
  const step = nest.undo.pop();
  if (!step) return toast("Nothing to undo");
  try { await step.undo(); toast("Undid: " + step.label); render(); }
  catch (e) { toast("Undo failed"); }
}

async function requestLink(other){
  if (!nest.db || !nest.me || other === nest.me) return;
  const id = pairOf(nest.me, other);
  const existing = nest.links.get(id);
  try {
    if (existing && existing.status === "linked"){
      await nest.db.collection("links").doc(id).delete();
      toast("Disconnected from " + nameOf(other));
    } else if (existing && existing.status === "pending" && existing.by !== nest.me){
      await nest.db.collection("links").doc(id).set({ ...existing, status: "linked", at: now() });
      toast("Connected with " + nameOf(other) + " — your messages are encrypted");
    } else if (!existing){
      const [a, b] = nest.me < other ? [nest.me, other] : [other, nest.me];
      await nest.db.collection("links").doc(id).set({ a, b, status: "pending", by: nest.me, at: now() });
      toast("Request sent to " + nameOf(other));
    } else {
      toast("Waiting for " + nameOf(other) + " to accept");
    }
  } catch (e) { toast("Could not update that connection"); }
}

function openRoom(id){
  if (nest.view.kind === "room" && nest.view.id === id) return;
  nest.nav.push({ ...nest.view });
  nest.view = { kind: "room", id };
  markSeen(id);
  watchConversation(); render();
  document.getElementById("app").dataset.view = "chat";
}
function openDM(other){
  nest.nav.push({ ...nest.view });
  nest.view = { kind: "dm", id: other };
  watchConversation(); render();
  document.getElementById("app").dataset.view = "chat";
}

let toastT = null;
function toast(msg){
  const el = document.getElementById("toast");
  el.textContent = msg; el.classList.add("show");
  clearTimeout(toastT);
  toastT = setTimeout(() => el.classList.remove("show"), 3000);
}


"use strict";
/* ============================================================
   LinkNest — rendering and events.
   ============================================================ */
const $ = (id) => document.getElementById(id);
/* a small set of drawn people, mixed from skin, hair and clothes */
const SKINS  = ["#f0c9a6","#e0ab80","#c98d62","#a86a44","#80502f","#5c3822"];
const HAIRS  = ["#2a2118","#4a3220","#8a5a2b","#c9913f","#6b6b6b","#1d1d26","#8a3a2a","#4a4f8a"];
const SHIRTS = ["#7f9cf5","#6cc9a8","#e08a7a","#a98cd8","#c9a96a","#6fb3d8","#d98bb4","#9aa7b8"];
const STYLES = ["short","bun","curls","long","fade","wavy","cap","bald"];
function lookOf(id){
  const stored = nest.avatars.get(id);
  if (stored && typeof stored.s === "number") return stored;
  let h = 0; const key = String(id || "x");
  for (let i = 0; i < key.length; i++) h = (h * 33 + key.charCodeAt(i)) >>> 0;
  return { s: h % SKINS.length, h: (h >> 3) % HAIRS.length, y: (h >> 6) % STYLES.length, t: (h >> 9) % SHIRTS.length };
}
function personSvg(look, px){
  const skin = SKINS[look.s % SKINS.length], hair = HAIRS[look.h % HAIRS.length];
  const shirt = SHIRTS[look.t % SHIRTS.length], style = STYLES[look.y % STYLES.length];
  let top = '';
  if (style === "short") top = '<path d="M16 22c0-9 6-13 16-13s16 4 16 13c0 0-4-6-16-6s-16 6-16 6z" fill="' + hair + '"/>';
  if (style === "bun")   top = '<circle cx="32" cy="7" r="5" fill="' + hair + '"/><path d="M16 23c0-10 7-14 16-14s16 4 16 14c0 0-5-7-16-7s-16 7-16 7z" fill="' + hair + '"/>';
  if (style === "curls") top = '<g fill="' + hair + '"><circle cx="20" cy="18" r="7"/><circle cx="32" cy="13" r="8"/><circle cx="44" cy="18" r="7"/></g>';
  if (style === "long")  top = '<path d="M14 24c0-11 7-15 18-15s18 4 18 15v20c-3 2-5-3-5-9 0 0-5 4-13 4s-13-4-13-4c0 6-2 11-5 9z" fill="' + hair + '"/>';
  if (style === "fade")  top = '<path d="M17 21c1-8 7-12 15-12s14 4 15 12c0 0-5-4-15-4s-15 4-15 4z" fill="' + hair + '"/>';
  if (style === "wavy")  top = '<path d="M15 23c2-10 8-14 17-14s15 4 17 14c-3-3-6-2-8-4-3 3-7 1-9 3-3-2-6 1-9-1-2 2-5 0-8 2z" fill="' + hair + '"/>';
  if (style === "cap")   top = '<path d="M15 22c0-10 7-14 17-14s17 4 17 14z" fill="' + hair + '"/><rect x="12" y="21" width="40" height="4" rx="2" fill="' + hair + '"/>';
  return '<svg viewBox="0 0 64 64" width="' + px + '" height="' + px + '" aria-hidden="true">' +
    '<path d="M10 64c0-12 10-18 22-18s22 6 22 18z" fill="' + shirt + '"/>' +
    '<rect x="26" y="34" width="12" height="12" rx="5" fill="' + skin + '"/>' +
    '<ellipse cx="32" cy="27" rx="15" ry="17" fill="' + skin + '"/>' +
    top +
    '<circle cx="26" cy="28" r="1.8" fill="#2b2b33"/><circle cx="38" cy="28" r="1.8" fill="#2b2b33"/>' +
    '<path d="M27 35c2 2 8 2 10 0" stroke="#2b2b33" stroke-width="1.6" fill="none" stroke-linecap="round"/>' +
    "</svg>";
}
const av = (id, size, clickable) => {
  const px = Number(size || 36);
  return '<span class="av av-' + px + ' person' + (clickable === false ? "" : " tapme") + '"' +
    (clickable === false ? "" : ' data-who="' + id + '"') + ">" + personSvg(lookOf(id), px) + "</span>";
};
const avLive = (id) => '<span class="av-wrap">' + av(id, 42) + (isLive(id) ? '<i class="live"></i>' : "") + "</span>";

/* ---------------- reactions ---------------- */
async function react(msgId, emoji){
  if (!msgId || !nest.db || !nest.me) return;
  const node = nest.msgIndex.get(msgId);
  if (!node) return;
  const body = node.value;
  const current = body.reactions ? JSON.parse(JSON.stringify(body.reactions)) : {};
  const list = current[emoji] || [];
  const at = list.indexOf(nest.me);
  if (at > -1) list.splice(at, 1); else list.push(nest.me);
  if (list.length) current[emoji] = list; else delete current[emoji];
  const path = nest.view.kind === "room" ? "messages" : "dms";
  try { await nest.db.collection(path).doc(msgId).update({ reactions: current }); }
  catch (e) { toast("Could not add that reaction"); }
}

function openWho(id){
  if (!id) return;
  nest.whoOpen = id;
  const linked = nest.graph.connected(nest.me, id);
  const mutual = nest.graph.mutual(nest.me, id);
  const mutualNames = []; mutual.each(x => mutualNames.push(nameOf(x)));
  let said = 0;
  let n = nest.msgList.head;
  while (n){ if (n.value.from === id) said++; n = n.next; }
  const kids = introTree();
  let introducer = null;
  kids.keys().each(parent => { kids.get(parent).each(child => { if (child === id && parent !== "__root__") introducer = parent; }); });

  $("whoBody").innerHTML =
    '<div class="whohead">' + av(id, 64, false) +
      "<div><h4>" + esc(nameOf(id)) + "</h4>" +
      '<p>' + (isLive(id) ? '<span class="dotlive"></span>Online now' : "Offline") + "</p></div></div>" +
    '<div class="whogrid">' +
      '<div><b>' + (linked ? "Connected" : "Not connected") + "</b><span>status</span></div>" +
      '<div><b>' + mutual.length + "</b><span>mutual</span></div>" +
      '<div><b>' + said + "</b><span>here</span></div>" +
    "</div>" +
    (mutualNames.length ? '<p class="whonote">Mutual: ' + esc(mutualNames.join(", ")) + "</p>" : "") +
    (introducer ? '<p class="whonote">Introduced by ' + esc(nameOf(introducer)) + "</p>" : "") +
    '<label class="field" style="margin-top:14px"><input id="nickIn" placeholder="Call them something else" value="' +
      esc(nest.nicks.get(id) || "") + '" maxlength="24"></label>' +
    '<p class="whonote">' + (nest.nicks.has(id)
      ? "Only you see this name. Clear the box to go back to the name they chose."
      : "Only you see this name.") + "</p>";

  $("whoMsg").textContent = linked ? "Message" : "Send request";
  $("whoNudge").hidden = false;
  $("whoNudge").textContent = isLive(id) ? "Nudge" : "Nudge (they are away)";
  $("whoDlg").showModal();
}

function paintMembers(){
  const roomId = nest.view.id;
  const admin = roomAdmin(roomId);
  const inRoom = roomMembers(roomId);
  const have = new HashMap();
  let rows = "";
  inRoom.each(uid => {
    have.set(uid, true);
    rows += '<div class="row"><span class="av-wrap">' + av(uid, 42, false) +
      (isLive(uid) ? '<i class="live"></i>' : "") + "</span>" +
      '<span style="min-width:0"><span class="nm">' + esc(nameOf(uid)) + (uid === nest.me ? " (you)" : "") + "</span>" +
      '<span class="pv">' + (uid === admin ? "Admin \u00b7 made this room" : (isLive(uid) ? "Online now" : "Offline")) + "</span></span>" +
      (iAdmin(roomId) && uid !== nest.me ? '<button class="chip" data-kick="' + uid + '">Remove</button>' : "") +
      "</div>";
  });
  let invitables = "";
  const invited = nest.sentInvites || new HashMap();
  nest.directory.each(pr => {
    if (pr.id === nest.me || have.has(pr.id)) return;
    const already = invited.has(nest.view.id + "~" + pr.id);
    invitables += '<div class="row">' + av(pr.id, 36, false) +
      '<span style="min-width:0"><span class="nm">' + esc(nameOf(pr.id)) + "</span>" +
      '<span class="pv">' + (nest.graph.connected(nest.me, pr.id) ? "Connected to you" : "On LinkNest") + "</span></span>" +
      '<button class="chip" data-invite="' + pr.id + '"' + (already ? " disabled" : "") + ">" +
      (already ? "Invited" : "Invite") + "</button></div>";
  });
  $("memRows").innerHTML = (rows || '<p class="blank">Nobody here yet.</p>') +
    (invitables ? '<p class="group">ADD ANYONE ON LINKNEST</p>' + invitables
                : '<p class="whonote">Everyone you are connected to is already in. Connect with more people from Requests.</p>');
  $("memTitle").textContent = "#" + roomName(roomId);
}

function paintBoard(){
  const items = [];
  nest.pinHeap.a.each(p => items.push(p));
  items.sort((a, b) => b.priority - a.priority || b.at - a.at);
  $("boardRows").innerHTML = items.length
    ? items.map(p => '<div class="row"><span class="hashbox">📌</span><span style="min-width:0">' +
        '<span class="nm">' + esc(p.label) + "</span><span class=\"pv\">priority " + p.priority + "</span></span></div>").join("")
    : '<p class="blank">Nothing pinned in this room yet.</p>';
}
function paintLater(){
  const items = [];
  nest.later.a.each(x => items.push(x));
  items.sort((a, b) => a.when - b.when);
  $("laterRows").innerHTML = items.length
    ? items.map(x => '<div class="row"><span class="hashbox">⏱</span><span style="min-width:0">' +
        '<span class="nm">' + esc(x.text.slice(0, 44)) + "</span>" +
        '<span class="pv">#' + esc(roomName(x.room)) + " · " + new Date(x.when).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) + "</span></span>" +
        '<button class="chip" data-unschedule="' + x.when + '">Cancel</button></div>').join("")
    : '<p class="blank">Nothing queued. Write a message, then press the clock.</p>';
}
function paintIntro(){
  const kids = introTree();
  const seen = new HashMap();
  function branch(id, depth){
    if (seen.has(id)) return "";
    seen.set(id, true);
    let out = '<div class="introrow" style="padding-left:' + (depth * 20) + 'px">' + av(id, 30) +
      "<span>" + esc(nameOf(id)) + (id === nest.me ? " <i>(you)</i>" : "") + "</span></div>";
    const children = kids.get(id);
    if (children) children.each(c => { out += branch(c, depth + 1); });
    return out;
  }
  let html = "";
  const roots = kids.get("__root__");
  if (roots) roots.each(r => { html += branch(r, 0); });
  $("introRows").innerHTML = html || '<p class="blank">Nobody has connected with anyone yet.</p>';
}

/* ---------------- preferences, sound, notifications ---------------- */
const PREF_KEY = "linknest.prefs.v1";
const prefs = { sound: true, notify: false, enterSends: true, theme: "midnight", playerW: 300 };
try { Object.assign(prefs, JSON.parse(localStorage.getItem(PREF_KEY) || "{}")); } catch (e) {}
function savePrefs(){ try { localStorage.setItem(PREF_KEY, JSON.stringify(prefs)); } catch (e) {} }
const THEMES = [
  { id: "midnight", name: "Acid",     dot: "#B5FF3D" },
  { id: "forest",   name: "Forest",   dot: "#5FE3A0" },
  { id: "plum",     name: "Plum",     dot: "#C08BFF" },
  { id: "ember",    name: "Ember",    dot: "#FFA36B" },
  { id: "ocean",    name: "Ocean",    dot: "#5FD0F0" },
  { id: "mono",     name: "Graphite", dot: "#D8DEE9" }
];
function paintSkin(){
  document.documentElement.setAttribute("data-theme", prefs.theme || "midnight");
  const wrap = document.getElementById("themeRow");
  if (wrap){
    wrap.innerHTML = THEMES.map(t =>
      '<button type="button" class="swatch' + (t.id === prefs.theme ? " on" : "") + '" data-theme="' + t.id +
      '" title="' + t.name + '" aria-label="' + t.name + '"><i style="background:' + t.dot + '"></i></button>').join("");
  }
}
paintSkin();

let audioCtx = null;
function chime(){
  if (!prefs.sound) return;
  try {
    audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)();
    if (audioCtx.state === "suspended") audioCtx.resume();
    const t = audioCtx.currentTime;
    [[880, 0], [1320, 0.09]].forEach(([freq, delay]) => {
      const osc = audioCtx.createOscillator(), gain = audioCtx.createGain();
      osc.type = "sine"; osc.frequency.value = freq;
      gain.gain.setValueAtTime(0.0001, t + delay);
      gain.gain.exponentialRampToValueAtTime(0.09, t + delay + 0.012);
      gain.gain.exponentialRampToValueAtTime(0.0001, t + delay + 0.26);
      osc.connect(gain).connect(audioCtx.destination);
      osc.start(t + delay); osc.stop(t + delay + 0.3);
    });
  } catch (e) {}
}
function notify(from, text){
  if (!prefs.notify || document.visibilityState === "visible") return;
  try { if (Notification.permission === "granted") new Notification(from + " on LinkNest", { body: text, silent: true }); } catch (e) {}
}
/* announce anything that arrives after the newest message we had already seen */
let lastHeard = 0;
function announce(){
  let newest = 0, who = null, what = "";
  let n = nest.msgList.tail;
  if (n){ newest = n.value.at; who = n.value.from; what = n.value.text || "New message"; }
  if (!lastHeard){ lastHeard = newest; return; }
  if (newest > lastHeard && who && who !== nest.me){
    const feed = $("feed");
    if (belowFold(feed) > 120){
      nest.behind = (nest.behind || 0) + 1;
      /* Remember where the unread run began. One millisecond before the
         message, so the line lands in front of it and not after it. */
      if (!nest.newLine) nest.newLine = newest - 1;
    }
    chime();
    notify(nameOf(who), nest.view.kind === "dm" ? "Encrypted message" : String(what).slice(0, 90));
    document.title = "• LinkNest";
  }
  lastHeard = Math.max(lastHeard, newest);
}
document.addEventListener("visibilitychange", () => { if (!document.hidden) document.title = "LinkNest"; });

function paintPrefs(){
  $("swSound").setAttribute("aria-pressed", String(prefs.sound));
  $("swNotify").setAttribute("aria-pressed", String(prefs.notify));
  $("swEnter").setAttribute("aria-pressed", String(prefs.enterSends));
  $("setName").textContent = nest.me ? nameOf(nest.me) : "sign in first";
  paintSkin();
}

function openAvatar(){
  paintAvatarPicker();
  $("avDlg").showModal();
}
function paintAvatarPicker(){
  const look = lookOf(nest.me);
  $("avPreview").innerHTML = '<span class="av av-64 person">' + personSvg(look, 64) + "</span>";
  $("avHair").innerHTML = STYLES.map((s, i) =>
    '<button type="button" class="face' + (i === look.y ? " on" : "") + '" data-look="y:' + i + '">' +
    '<span class="av av-30 person">' + personSvg({ ...look, y: i }, 30) + "</span></button>").join("");
  $("avSkin").innerHTML = SKINS.map((c, i) =>
    '<button type="button" class="swatch' + (i === look.s ? " on" : "") + '" data-look="s:' + i + '"><i style="background:' + c + '"></i></button>').join("");
  $("avHairC").innerHTML = HAIRS.map((c, i) =>
    '<button type="button" class="swatch' + (i === look.h ? " on" : "") + '" data-look="h:' + i + '"><i style="background:' + c + '"></i></button>').join("");
  $("avShirt").innerHTML = SHIRTS.map((c, i) =>
    '<button type="button" class="swatch' + (i === look.t ? " on" : "") + '" data-look="t:' + i + '"><i style="background:' + c + '"></i></button>').join("");
}
async function saveAvatar(key, idx){
  if (!nest.db || !nest.me) return;
  const next = { ...lookOf(nest.me) };
  next[key] = idx;
  nest.avatars.set(nest.me, next);
  paintAvatarPicker();
  nest.listSig = nest.topSig = nest.feedSig = null;
  render();
  try {
    const ref = nest.db.doc("profiles/" + nest.me);
    const snap = await ref.get();
    const have = snap.exists ? (snap.data() || {}) : {};
    await ref.set({ ...have, av: next, at: now() });
  } catch (e) { toast("Could not save your avatar"); }
}

function askHandle(first){
  const dlg = $("nameDlg");
  $("handleIn").value = nest.handles.get(nest.me) || "";
  dlg.querySelector("h3").textContent = first ? "Pick your username" : "Change your username";
  dlg.showModal();
  setTimeout(() => $("handleIn").focus(), 50);
}

/* ---------------- list column ---------------- */
function listSignature(){
  let sig = nest.tab + "|" + nest.filter + "|" + ($("q").value || "") + "|" + nest.view.kind + nest.view.id +
    "|" + nest.handles.size + "|" + nest.directory.length + "|" + nest.links.size + "|" + nest.avatars.size + "|" + nest.joined.size + "|" + nest.members.size + "|" + nest.invites.size;
  nest.tree.walk(n => { if (n.kind === "channel") sig += "~" + n.id + (n.parent ? ">" + n.parent.id : "") +
    (nest.unreadCount.get(n.id) || 0) + (nest.lastMsg.get(n.id) ? nest.lastMsg.get(n.id).at : 0); });
  nest.graph.neighbours(nest.me || "").each(f => { sig += "@" + f + (isLive(f) ? 1 : 0); });
  return sig;
}
function renderList(){
  const sig = listSignature();
  if (sig === nest.listSig) return;
  nest.listSig = sig;
  const rows = $("rows");
  $("listTitle").textContent = nest.tab === "rooms" ? "Rooms" : nest.tab === "direct" ? "Direct" : "Requests";
  $("findBtn").title = nest.tab === "rooms" ? "Create a room" : "Find people";
  const term = ($("q").value || "").trim();
  let html = "";

  if (nest.tab === "rooms"){
    let hits = null;
    if (term){
      hits = new HashMap();
      nest.trie.search(term).each(h => { if (h.kind === "room") hits.set(h.id, true); });
    }
    let any = false;
    const rowFor = (room) => {
      if (hits && !hits.has(room.id)) return "";
      const inIt = nest.joined.has(room.id);
      if (nest.filter === "discover"){ if (inIt) return ""; }
      else if (!inIt) return "";
      if (nest.filter === "unread" && !(nest.unreadCount.get(room.id) || 0)) return "";
      any = true;
      const last = nest.lastMsg.get(room.id);
      const unread = nest.unreadCount.get(room.id) || 0;
      const on = nest.view.kind === "room" && nest.view.id === room.id;
      return '<button class="row" data-' + (inIt ? "room" : "join") + '="' + room.id + '"' + (on ? ' aria-current="true"' : "") + '>' +
        '<span class="hashbox">#</span><span style="min-width:0">' +
        '<span class="nm">' + esc(room.name) + "</span>" +
        '<span class="pv">' + (last ? esc(nameOf(last.from)) + ": " + esc(String(last.text || "").slice(0, 40)) : esc(room.topic || "No messages yet")) + "</span>" +
        "</span><span class=\"rt\">" + (inIt ? (last ? relTime(last.at) : "") : '<span class="joinb">Join</span>') +
        (unread ? '<br><span class="unread">' + unread + "</span>" : "") + "</span></button>";
    };
    /* a room whose space was removed hangs off the root instead. It used to
       be drawn nowhere at all, so it existed and could not be reached. */
    let loose = "";
    nest.tree.root.children.each(node => {
      if (node.kind === "channel"){ loose += rowFor(node); return; }
      let inner = "";
      node.children.each(room => { inner += rowFor(room); });
      if (inner) html += '<p class="group">' + esc(node.name) + "</p>" + inner;
    });
    if (loose) html += '<p class="group">Rooms</p>' + loose;
    if (!any) html = '<p class="blank">' + (term ? "No room matches that."
      : nest.filter === "discover" ? "You are in every room there is.<br>Make a new one with the + button."
      : "You have not joined a room yet.<br>Open <b>Discover</b> above to see what exists.") + "</p>";

  }

  if (nest.tab === "direct"){
    const friends = nest.graph.neighbours(nest.me || "");
    if (!friends.length){
      html = '<p class="blank">No connections yet.<br>Open Requests or search for someone to start an encrypted thread.</p>';
    } else {
      friends.each(f => {
        if (nest.filter === "unread" && !isLive(f)) { /* nothing unread to show for DMs yet */ }
        if (nest.filter === "pinned") return;
        const on = nest.view.kind === "dm" && nest.view.id === f;

        html += '<button class="row" data-dm="' + f + '"' + (on ? ' aria-current="true"' : "") + ">" +
          avLive(f) + '<span style="min-width:0"><span class="nm">' + esc(nameOf(f)) + "</span>" +
          (previewOf(f) ? '<span class="pv">' + esc(previewOf(f)) + "</span>" : "") + "</span>" +
          '<span class="rt">' + (isLive(f) ? "online" : "") + "</span></button>";
      });
    }

  }

  if (nest.tab === "requests"){
    let inbound = "", outbound = "";
    nest.links.keys().each(k => {
      const l = nest.links.get(k);
      if (!l || l.status !== "pending") return;
      const other = l.a === nest.me ? l.b : l.a;
      if (l.a !== nest.me && l.b !== nest.me) return;
      const card = '<button class="row" data-link="' + other + '">' + avLive(other) +
        '<span style="min-width:0"><span class="nm">' + esc(nameOf(other)) + "</span>" +
        '<span class="pv">' + (l.by === nest.me ? "Request sent" : "Wants to connect") + "</span></span>" +
        '<span class="rt">' + (l.by === nest.me ? "pending" : "accept") + "</span></button>";
      if (l.by === nest.me) outbound += card; else inbound += card;
    });
    let roomInv = "";
    nest.invites.keys().each(rid => {
      const i = nest.invites.get(rid);
      roomInv += '<button class="row" data-accept-invite="' + rid + '"><span class="hashbox">#</span>' +
        '<span style="min-width:0"><span class="nm">' + esc(roomName(rid)) + "</span>" +
        '<span class="pv">' + esc(nameOf(i.from)) + ' invited you</span></span><span class="rt">Join</span></button>';
    });
    html = (roomInv ? '<p class="group">Room invites</p>' + roomInv : "") +
           (inbound ? '<p class="group">Waiting on you</p>' + inbound : "") +
           (outbound ? '<p class="group">Sent</p>' + outbound : "");
    if (!html) html = '<p class="blank">No requests right now.</p>';

  }

  rows.innerHTML = html;
  document.querySelectorAll(".tab").forEach(b => b.setAttribute("aria-selected", String(b.dataset.filter === nest.filter)));
  document.querySelector(".tabs").style.display = nest.tab === "requests" ? "none" : "flex";
}

function renderText(text){
  let out = esc(text || "");
  nest.handles.keys().each(id => {
    const h = nest.handles.get(id);
    if (!h) return;
    const re = new RegExp("@" + h.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "gi");
    /* the message still holds their username; only what you read changes */
    const shown = nest.nicks.get(id) || h;
    out = out.replace(re, '<span class="men' + (id === nest.me ? " me" : "") + '">@' + esc(shown) + "</span>");
  });
  out = out.replace(/(https?:\/\/[^\s<]+\.(?:gif|png|jpe?g|webp))/gi,
    '<img class="inlineimg" src="$1" alt="shared image" loading="lazy">');
  out = out.replace(/(^|[^"'>])(https?:\/\/[^\s<]+)/gi, function(all, pre, url){
    if (/\.(gif|png|jpe?g|webp)$/i.test(url)) return all;
    return pre + '<a class="link" href="' + url + '" target="_blank" rel="noopener noreferrer">' + url + "</a>";
  });
  return out;
}

function pollHtml(m){
  const opts = m.opts || [];
  const votes = m.votes || {};
  let total = 0;
  Object.keys(votes).forEach(k => { total += (votes[k] || []).length; });
  let rows = "";
  opts.forEach((o, i) => {
    const got = (votes[String(i)] || []).length;
    const pct = total ? Math.round(got * 100 / total) : 0;
    const mine = (votes[String(i)] || []).indexOf(nest.me) > -1;
    rows += '<button class="pollopt' + (mine ? " on" : "") + '" data-vote="' + m.id + '|' + i + '">' +
      '<span class="fill" style="width:' + pct + '%"></span>' +
      '<span class="lab">' + esc(o) + "</span><b>" + (total ? pct + "%" : "") + "</b></button>";
  });
  return '<span class="pollq">📊 ' + esc(m.text) + "</span>" + rows +
    '<span class="pollfoot">' + total + (total === 1 ? " vote" : " votes") + "</span>";
}

/* ---------------- the listening room ---------------- */
let ytPlayer = null, ytReady = false, ytCurrent = null, driftTimer = null;

function ytLoad(){
  if (window.YT && window.YT.Player){ ytReady = true; return; }
  if (document.getElementById("ytapi")) return;
  const tag = document.createElement("script");
  tag.id = "ytapi";
  tag.src = "https://www.youtube.com/iframe_api";
  tag.onerror = () => { nest.ytBlocked = true; renderPlayer(); };
  document.head.appendChild(tag);
  window.onYouTubeIframeAPIReady = () => { ytReady = true; renderPlayer(); };
  /* if the host blocks the embed, say so rather than showing a dead box */
  setTimeout(() => { if (!ytReady){ nest.ytBlocked = true; renderPlayer(); } }, 6000);
}

function positionNow(p){
  if (!p || !p.videoId) return 0;
  if (p.paused) return Math.max(0, p.heldAt || 0);
  return Math.max(0, (now() - (p.startedAt || now())) / 1000);
}

function mountPlayer(videoId, seconds, paused){
  const host = document.getElementById("ytHost");
  if (!host || !ytReady) return;
  /* only act when the shared state actually changed; the drift timer
     handles ordinary catching up, so we never spam play/seek */
  const stamp = videoId + "|" + (paused ? 1 : 0) + "|" + Math.round((nest.play && nest.play.startedAt) || 0);
  if (stamp === nest.appliedStamp && ytPlayer) return;
  nest.appliedStamp = stamp;
  if (!ytPlayer){
    ytPlayer = new YT.Player("ytHost", {
      height: playerSize().h, width: playerSize().w, videoId,
      playerVars: { autoplay: paused ? 0 : 1, start: Math.floor(seconds), controls: 1, rel: 0,
                    modestbranding: 1, playsinline: 1, mute: nest.muted ? 1 : 0 },
      events: {
        onReady: (e) => {
          sizePlayer();
          try { e.target.setPlaybackQuality("medium"); } catch (err) {}
          try { if (nest.muted) e.target.mute(); } catch (err) {}
          if (seconds > 2) e.target.seekTo(seconds, true);
          if (!paused) e.target.playVideo();
        },
        onStateChange: (e) => {
          if (e.data === YT.PlayerState.ENDED) onTrackEnded();
          checkBlocked();
          const st = document.querySelector(".lstate");
          if (st) st.textContent = playerStatus();
        },
        onError: (e) => {
          const code = e && e.data;
          nest.ytErr = code === 101 || code === 150 ? "the owner blocked embedding"
            : code === 2 ? "bad video id" : code === 5 ? "player error" : code === 100 ? "video not found" : "error " + code;
          paintMeta();
          toast("That video will not play here (" + nest.ytErr + "), skipping");
          setTimeout(() => { nest.ytErr = null; advanceTrack(); }, 1200);
        }
      }
    });
    ytCurrent = videoId;
    setTimeout(checkBlocked, 1200);
    return;
  }
  if (ytCurrent !== videoId){
    ytCurrent = videoId;
    nest.ignoreSeekUntil = Date.now() + 3000; nest.lastTick = 0;
    ytPlayer.loadVideoById({ videoId, startSeconds: Math.floor(seconds) });
    if (paused) setTimeout(() => ytPlayer.pauseVideo(), 350);
    setTimeout(checkBlocked, 1200);
    return;
  }
  if (paused) ytPlayer.pauseVideo(); else ytPlayer.playVideo();
}

function onTrackEnded(){
  /* only one person advances, otherwise everyone writes the same change */
  const here = roomMembers(nest.view.id);
  let first = nest.me;
  here.each(u => { if (u < first) first = u; });
  if (first === nest.me) advanceTrack();
}

/* browsers refuse to start audio unless a click asked for it; if the shared
   state says playing but our player is not, offer a button that does */
function checkBlocked(){
  const btn = document.getElementById("tapPlay");
  if (!btn) return;
  const p = nest.play;
  if (!p || !p.videoId || p.paused || !ytPlayer || !ytPlayer.getPlayerState){ btn.hidden = true; return; }
  let st = -1;
  try { st = ytPlayer.getPlayerState(); } catch (e) {}
  if (st === 1 || st === 3){
    /* it is playing, but if we had to start it silently the person still
       needs a way to turn the sound on */
    if (nest.muted){ btn.hidden = false; btn.textContent = "\ud83d\udd08 Tap for sound"; }
    else btn.hidden = true;
    return;
  }

  /* silent playback is always permitted, so start muted and in time, then
     offer one tap for sound rather than leaving a frozen frame */
  if (!nest.triedMuted){
    nest.triedMuted = true;
    nest.muted = true;
    try { ytPlayer.mute(); ytPlayer.playVideo(); } catch (e) {}
    paintMeta();
    setTimeout(() => {
      let after = -1;
      try { after = ytPlayer.getPlayerState(); } catch (e) {}
      const b = document.getElementById("tapPlay");
      if (!b) return;
      b.hidden = false;
      b.textContent = (after === 1 || after === 3) ? "\ud83d\udd08 Tap for sound" : "\u25b6 Tap to play";
      nest.muted = (after === 1 || after === 3);
    }, 1000);
    return;
  }
  btn.hidden = false;
  /* one more gentle attempt: muted playback is always permitted */
  try { ytPlayer.mute(); nest.muted = true; ytPlayer.playVideo(); } catch (e) {}
}

function checkDrift(){
  if (!ytPlayer || !ytPlayer.getCurrentTime || !nest.play || !nest.play.videoId) return;
  let state = -1;
  try { state = ytPlayer.getPlayerState(); } catch (e) {}
  const stamp = Date.now();

  /* while buffering or paused we learn nothing useful, and seeking mid-buffer
     only restarts the buffer */
  if (state !== 1){
    nest.lastTick = 0;
    checkBlocked();
    const s0 = document.querySelector(".lstate");
    if (s0) s0.textContent = playerStatus();
    return;
  }

  let actual = 0;
  try { actual = ytPlayer.getCurrentTime(); } catch (e) { return; }

  /* Did the local player jump on its own? That means a person dragged the
     scrubber, so the room should follow them rather than snapping them back. */
  if (nest.lastTick && stamp > (nest.ignoreSeekUntil || 0)){
    const expected = nest.lastTickTime + (stamp - nest.lastTick) / 1000;
    if (Math.abs(actual - expected) > 2.5){
      nest.lastTick = stamp; nest.lastTickTime = actual;
      nest.ignoreSeekUntil = stamp + 3000;
      nest.lastSeek = stamp;
      writePlay({ startedAt: now() - actual * 1000, paused: false, by: nest.me });
      toast("Moved everyone to " + Math.floor(actual / 60) + ":" + String(Math.floor(actual % 60)).padStart(2, "0"));
      return;
    }
  }
  nest.lastTick = stamp; nest.lastTickTime = actual;

  if (nest.play.paused) return;
  if (stamp < (nest.ignoreSeekUntil || 0)) return;
  if (stamp - (nest.lastSeek || 0) < 6000) return;

  const should = positionNow(nest.play);
  if (Math.abs(actual - should) > 2.5){
    nest.lastSeek = stamp;
    nest.ignoreSeekUntil = stamp + 2500;
    nest.lastTickTime = should;
    ytPlayer.seekTo(should, true);
  }
  checkBlocked();
  const st = document.querySelector(".lstate");
  if (st) st.textContent = playerStatus();
}

function playerSize(){
  const w = prefs.playerW || 300;
  return { w, h: Math.round(w * 9 / 16) };
}

/* The panel is built once. Repainting only touches the text around the
   player, never the player itself, otherwise the iframe is destroyed and
   playback restarts on every keystroke elsewhere in the app. */
function buildPanel(bar){
  bar.className = "listen";
  bar.innerHTML =
    '<div class="lmain">' +
      '<div id="ytWrap"><div id="ytHost"></div><button class="tapplay" id="tapPlay" hidden>▶ Tap to play</button></div>' +
      '<div class="lmeta" id="lmeta"></div>' +
    "</div>";
  nest.panelBuilt = true;
  sizePlayer();
}

function sizePlayer(){
  const { w, h } = playerSize();
  const wrap = document.getElementById("ytWrap");
  if (wrap){ wrap.style.width = w + "px"; wrap.style.height = h + "px"; }
  if (ytPlayer && ytPlayer.setSize) ytPlayer.setSize(w, h);
}

/* the shell asks for the player's own metadata when it wants to record a
   track's name; it has no business touching the player object itself */
window.ytPlayerData = function(){
  try { return ytPlayer && ytPlayer.getVideoData ? ytPlayer.getVideoData() : null; }
  catch (e) { return null; }
};
function currentTitle(p){
  if (!p || !p.videoId) return "Nothing playing";
  try {
    const d = ytPlayer && ytPlayer.getVideoData && ytPlayer.getVideoData();
    if (d && d.title) return d.title;
  } catch (e) {}
  return "Now playing";
}

function playerStatus(){
  if (nest.ytErr) return nest.ytErr;
  if (!ytReady) return "loading YouTube…";
  if (!ytPlayer) return "waiting for a track";
  try {
    const st = ytPlayer.getPlayerState ? ytPlayer.getPlayerState() : -1;
    return ({ "-1": "ready", 0: "ended", 1: "playing", 2: "paused", 3: "buffering", 5: "cued" })[String(st)] || "ready";
  } catch (e) { return "ready"; }
}

function paintMeta(){
  const box = document.getElementById("lmeta");
  if (!box) return;
  const p = nest.play;
  const q = (p && p.queue) || [];
  const skips = (p && p.skips) || [];
  const present = Math.max(1, roomMembers(nest.view.id).length);
  const need = Math.floor(present / 2) + 1;
  let qhtml = "";
  q.forEach((item, i) => {
    qhtml += '<div class="qrow"><span>' + (i + 1) + ". " + esc(item.id) + "</span>" +
      '<span class="qby">' + esc(nameOf(item.by)) + "</span>" +
      '<button class="chip" data-unqueue="' + i + '">✕</button></div>';
  });
  box.innerHTML =
    '<span class="ltitle">' + esc(currentTitle(p)) + "</span>" +
    '<span class="lsub">' + (p && p.videoId ? "added by " + esc(nameOf(p.by)) : "Paste a YouTube link to start") +
      ' · <span class="lstate">' + esc(playerStatus()) + "</span></span>" +
    '<div class="lctl">' +
      '<button class="chip" id="playPause"' + (p && p.videoId ? "" : " disabled") + ">" +
        (!p || !p.videoId || p.paused ? "▶ Play" : "⏸ Pause") + "</button>" +
      '<button class="chip' + (skips.indexOf(nest.me) > -1 ? " on" : "") + '" id="skipBtn">⏭ Skip' +
        (skips.length ? " " + skips.length + "/" + need : "") + "</button>" +
      (nest.muted ? '<button class="chip hot" id="soundOn">🔈 Turn on sound</button>' : "") +
      '<button class="chip" id="sizeBtn">⤢ ' + (prefs.playerW >= 560 ? "Large" : prefs.playerW >= 420 ? "Medium" : "Small") + "</button>" +
      '<button class="chip" id="closeListen">Hide</button>' +
    "</div>" +
    '<div class="ladd"><input id="ytUrl" placeholder="Paste a YouTube link" autocomplete="off">' +
      '<button class="chip" id="ytAdd">Add</button></div>' +
    (qhtml ? '<div class="lqueue"><b>UP NEXT</b>' + qhtml + "</div>" : "") +
    (p && p.videoId ? '<a class="lopen" href="https://www.youtube.com/watch?v=' + esc(p.videoId) +
      '" target="_blank" rel="noopener noreferrer">Not playing? Open it on YouTube</a>' : "");
}

function renderPlayer(){
  const bar = document.getElementById("listen");
  if (!bar) return;
  if (nest.view.kind !== "room"){ bar.hidden = true; return; }
  bar.hidden = false;
  const p = nest.play;

  ytLoad();   /* fetch the script early so opening the panel is instant */
  if (!nest.listenOpen){
    nest.panelBuilt = false;
    /* something is already playing, so the card in the sidebar is the way in
       and a second entry point here would only be noise */
    if (p && p.videoId){ bar.hidden = true; return; }
    bar.className = "listen closed";
    bar.innerHTML = '<button class="chip" id="openListen">\ud83c\udfa7 Listen together</button>';
    return;
  }
  if (nest.ytBlocked){
    nest.panelBuilt = false;
    bar.className = "listen";
    /* be honest about what we actually know: the script did not arrive.
       We cannot tell a blocked network from a slow one, so say both. */
    bar.innerHTML = '<div class="lrow"><span class="lsub">YouTube\'s player did not load. ' +
      'That is usually no connection, an ad blocker, or a network that blocks youtube.com. ' +
      'Everyone else is still listening \u2014 the room keeps the position.</span>' +
      '<button class="chip hot" id="ytRetry">Try again</button>' +
      '<button class="chip" id="closeListen">Hide</button></div>';
    return;
  }
  if (!nest.listening){
    /* start silently straight away: muted playback is always allowed, so the
       video is buffered and already in time by the moment sound is wanted */
    nest.listening = true;
    nest.muted = true;
    nest.triedMuted = false;   /* leave the rescue path armed */
    clearInterval(driftTimer);
    driftTimer = setInterval(checkDrift, 1500);
    setTimeout(() => {
      const pp = nest.play;
      if (ytReady && pp && pp.videoId){
        mountPlayer(pp.videoId, positionNow(pp), !!pp.paused);
        try { ytPlayer && ytPlayer.mute && ytPlayer.mute(); } catch (e) {}
      }
    }, 0);
  }

  if (!nest.panelBuilt) buildPanel(bar);
  paintMeta();

  if (p && p.videoId) mountPlayer(p.videoId, positionNow(p), !!p.paused);
  else if (ytPlayer && ytPlayer.stopVideo){ ytPlayer.stopVideo(); ytCurrent = null; }
}

/* ---------------- chat header ---------------- */
function undoChip(){
  return nest.undo.size ? '<button class="chip" id="undoGo">Undo ' + esc(nest.undo.peek().label.split(" ")[0]) + "</button>" : "";
}
function searchBtn(){
  return '<button class="iconb" id="searchBtn" aria-pressed="' + (nest.searching ? "true" : "false") +
    '" title="Search this conversation" aria-label="Search this conversation">' +
    '<svg viewBox="0 0 24 24"><circle cx="11" cy="11" r="6.5"/><path d="m16 16 4 4"/></svg></button>';
}
function renderTop(){
  const topSig = nest.view.kind + nest.view.id + "|" + nest.msgList.size + "|" + nest.pinHeap.size + "|" +
    (nest.undo.size ? nest.undo.peek().label : "") + "|" + nest.searching + "|" + nest.reveal + "|" +
    nest.handles.size + "|" + (nest.view.kind === "dm" ? (isLive(nest.view.id) ? 1 : 0) : 0) + "|" + nest.avatars.size + "|" + nest.members.size;
  if (topSig === nest.topSig) return;
  nest.topSig = topSig;
  const top = $("chatTop"), pin = $("pinBar");
  const backBtn = '<button class="backm" data-back="1" aria-label="Back to list"><svg viewBox="0 0 24 24"><path d="M15 5l-7 7 7 7"/></svg></button>';
  if (!nest.me){
    top.innerHTML = '<div><h2>Not signed in</h2><p class="sub">LinkNest needs a signed-in viewer to know who you are.</p></div>';
    pin.hidden = true; return;
  }
  if (nest.view.kind === "dm"){
    const other = nest.view.id;
    top.innerHTML = backBtn + avLive(other) + "<div><h2>" + esc(nameOf(other)) + "</h2>" +
      '<p class="sub">' + (isLive(other) ? "Online now" : "Offline — messages wait for them") + "</p></div>" +
      '<span class="sp"></span>' + undoChip() + '<span class="chip sec">Encrypted</span>' +
      '<button class="chip" id="revealBtn">' + (nest.reveal ? "Show text" : "Show stored data") + "</button>" + searchBtn();
    pin.hidden = true; return;
  }
  const node = roomNode(nest.view.id);
  if (!node){
    top.innerHTML = '<div><h2>No room open</h2><p class="sub">Pick one from the list</p></div>';
    pin.hidden = true; return;
  }
  const people = roomMembers(nest.view.id).length;
  const first = nest.msgList.head ? nest.msgList.head.value.at : null;
  const since = first ? "Started " + new Date(first).toLocaleDateString([], { day: "numeric", month: "short" }) : "No messages yet";
  top.innerHTML = backBtn + '<span class="hashbox">#</span><div><h2>' + esc(node.name) + "</h2>" +
    '<p class="sub">' + esc(node.topic || "No topic set") + " · " + people + (people === 1 ? " person" : " people") + "</p></div>" +
    '<span class="sp"></span><span class="started">' + esc(since) + " · " + nest.msgList.size + " messages</span>" + undoChip() +
    '<button class="chip" id="whoHere">People ' + people + "</button>" +
    searchBtn() +
    '<button class="chip" data-leave="' + node.id + '">Leave</button>' +
    (can(nest.role, "manageChannels") ? '<button class="iconb" data-delspace="' + node.id + '" title="Remove this room" aria-label="Remove this room"><svg viewBox="0 0 24 24"><path d="M5 7h14M10 7V5h4v2M7 7l1 13h8l1-13"/></svg></button>' : "");

  const top1 = nest.pinHeap.peek();
  if (top1){
    pin.hidden = false;
    pin.innerHTML = '<span class="lab">PINNED</span><span>' + esc(top1.label) + "</span><span class=\"sp\"></span>" +
      '<button class="chip" id="boardBtn">All ' + nest.pinHeap.size + "</button>";
  } else pin.hidden = true;
}

/* ---------------- feed ---------------- */
function feedSignature(){
  let sig = nest.view.kind + ":" + nest.view.id + ":" + nest.msgList.size + ":" +
    (nest.reveal ? "1" : "0") + ":" + (nest.msgFilter || "") + ":" + nest.handles.size + ":" + nest.reads.size;
  let n = nest.msgList.tail, i = 0;
  while (n && i < 12){
    const m = n.value;
    sig += "|" + m.id + (m.media || "") + (m.voice || "") + (m.reactions ? JSON.stringify(m.reactions).length + Object.keys(m.reactions).join("") : "") + (m.votes ? JSON.stringify(m.votes).length + Object.keys(m.votes).join("") : "");
    n = n.prev; i++;
  }
  return sig;
}

async function renderFeed(){
  const feed = $("feed");
  /* a heartbeat or a presence ping must not redraw the whole conversation */
  const sig = feedSignature();
  if (sig === nest.feedSig && feed.childElementCount){ renderTyping(); return; }
  nest.feedSig = sig;
  if (!nest.ready){ feed.innerHTML = '<div class="center">Connecting…</div>'; return; }
  if (!nest.db || !nest.me){
    feed.innerHTML = '<div class="center"><h3>Sign in to join</h3>LinkNest keeps rooms, people and encrypted threads in a shared database. Open it from a signed-in claude.ai account to take part.</div>';
    return;
  }
  if (nest.view.kind === "room" && !nest.view.id){
    feed.innerHTML = '<div class="center"><div class="ring">\u2728</div><h3>Welcome to LinkNest</h3>' +
      "You are not in any room yet. Open <b>Discover</b> in the list to the left to see what your group is talking about, " +
      "or press <b>+</b> to start a room of your own.</div>";
    return;
  }
  if (nest.view.kind === "room" && !roomNode(nest.view.id)){
    feed.innerHTML = '<div class="center"><h3>Nothing open yet</h3>' +
      (can(nest.role, "manageChannels") ? "Create the first room and everyone who opens LinkNest will see it." : "Ask an editor to create the first room.") + "</div>";
    return;
  }
  if (nest.loadingConv && nest.msgList.size === 0 && (Date.now() - (nest.convOpenedAt || 0)) > 220){
    let sk = "";
    [62, 44, 70, 38].forEach((w, i) => {
      sk += '<div class="turn' + (i === 2 ? " mine" : "") + '"><span class="skav"></span>' +
        '<div><span class="skline" style="width:' + (w / 2) + '%"></span>' +
        '<span class="skbub" style="width:' + w + '%"></span></div></div>';
    });
    feed.innerHTML = '<div class="skel">' + sk + "</div>";
    return;
  }
  if (nest.msgList.size === 0){
    feed.innerHTML = '<div class="center"><div class="ring">' + (nest.view.kind === "dm" ? "🔒" : "💬") + "</div><h3>" +
      (nest.view.kind === "dm" ? "Say hello" : "Quiet in here") + "</h3>" +
      (nest.view.kind === "dm" ? "Messages here are encrypted before they are stored, and only the two of you can open this thread."
                               : "Nobody has written yet. Start it off and everyone in this room sees it instantly.") + "</div>";
    return;
  }

  /* a spacer that eats the leftover room, so a two-message thread sits on the
     composer instead of floating at the top. It collapses to nothing the moment
     the conversation is tall enough to scroll. */
  let html = '<div class="feedpad"></div>', lastDay = "", prevFrom = null, prevAt = 0;
  const nodes = nest.msgList.lastN(nest.convWindow || 200);
  const needle = (nest.msgFilter || "").trim().toLowerCase();
  let shown = 0;
  for (let i = 0; i < nodes.length; i++){
    const m = nodes.get(i).value;
    const day = dayOf(m.at);
    if (day !== lastDay){
      lastDay = day;
      const label = day === dayOf(now()) ? "Today" : new Date(m.at).toLocaleDateString([], { month: "short", day: "numeric" });
      html += '<div class="daysep">' + esc(label) + "</div>";
      prevFrom = null;
    }
    const mine = m.from === nest.me;
    let body;
    if (nest.view.kind === "dm"){
      const other = nest.view.id;
      const text = await plainOf(other, m);
      body = nest.reveal
        ? '<span class="cipher">' + esc(m.ct) + "</span>"
        : renderText(text === null ? "[this message could not be opened]" : text);
    } else body = renderText(m.text);

    if (m.kind === "poll") body = pollHtml(m);
    const onlyPic = !body.trim() && m.media;
    if (typeof mediaSlot === "function") body += mediaSlot(m);
    if (m.reply){
      let quoted = m.reply.text || "";
      if (!quoted){
        /* a direct message keeps the quote out of the database, so rebuild it here */
        const src = nest.msgIndex.get(m.reply.id);
        if (src){
          quoted = nest.view.kind === "dm"
            ? (await plainOf(nest.view.id, src.value)) || "message"
            : (src.value.text || "message");
        } else quoted = "earlier message";
      }
      body = '<button class="quote" data-goto="' + esc(m.reply.id) + '"><b>' +
        esc(nameOf(m.reply.from)) + "</b>" + esc(String(quoted).slice(0, 110)) + "</button>" + body;
    }

    if (needle){
      const plain = (nest.view.kind === "dm" ? await plainOf(nest.view.id, m) : m.text) || "";
      if (plain.toLowerCase().indexOf(needle) === -1) continue;
      prevFrom = null;
    }
    shown++;
    const grouped = prevFrom === m.from && (m.at - prevAt) < 240000;
    const pinged = (m.mentions || []).indexOf(nest.me) > -1;
    const reacts = m.reactions || {};
    let chips = "";
    Object.keys(reacts).forEach(k => {
      const who = reacts[k] || [];
      if (!who.length) return;
      const mineToo = who.indexOf(nest.me) > -1;
      chips += '<button class="react' + (mineToo ? " on" : "") + '" data-react="' + m.id + '|' + k + '">' +
        k + "<b>" + who.length + "</b></button>";
    });
    const reactBar = chips ? '<div class="reacts">' + chips + "</div>" : "";
    const bare = onlyPic ? " snug" : "";
    const tools = '<span class="tools">' +
      '<button data-pick="' + m.id + '" title="React">☺</button>' +
      '<button data-reply="' + m.id + '" title="Reply">↩</button>' +
      (nest.view.kind === "room" && can(nest.role, "pin") ? '<button data-pin="' + m.id + '">Pin</button>' : "") +
      '<button data-del="' + m.id + '">Delete</button></span>';
    if (grouped){
      html += '<div class="turn ' + (mine ? "mine" : "") + '" data-mid="' + m.id + '" style="margin-top:-8px">' +
        (mine ? '<div><div class="bub' + (pinged ? " ping" : "") + bare + '">' + body + tools + "</div>" + reactBar + "</div><span></span>"
              : '<span></span><div><div class="bub' + (pinged ? " ping" : "") + bare + '">' + body + tools + "</div>" + reactBar + "</div>") + "</div>";
    } else {
      const head = '<div class="who"><span class="n">' + esc(mine ? "You" : nameOf(m.from)) + '</span><span class="t">' + clock(m.at) + "</span></div>";
      html += '<div class="turn ' + (mine ? "mine" : "") + '" data-mid="' + m.id + '">' +
        (mine ? "<div>" + head + '<div class="bub' + (pinged ? " ping" : "") + bare + '">' + body + tools + "</div>" + reactBar + "</div>" + av(m.from, 36)
              : av(m.from, 36) + "<div>" + head + '<div class="bub' + (pinged ? " ping" : "") + bare + '">' + body + tools + "</div>" + reactBar + "</div>") + "</div>";
    }
    prevFrom = m.from; prevAt = m.at;
  }
  if (typeof paintMediaSlots === "function") setTimeout(paintMediaSlots, 0);
  if (needle){
    const c = $("findCount");
    if (c) c.textContent = shown + (shown === 1 ? " match" : " matches");
    if (!shown) html = '<div class="center">Nothing in this conversation matches that.</div>';
  } else { const c = $("findCount"); if (c) c.textContent = ""; }
  if (nest.view.kind === "room"){
    let mine = nest.msgList.tail;
    while (mine && mine.value.from !== nest.me) mine = mine.prev;
    if (mine){
      const seenBy = readersAt(mine.value.at);
      if (seenBy.length){
        let faces = "";
        seenBy.each((u, i) => { if (i < 5) faces += av(u, 30, false); });
        html += '<div class="receipts">' + faces +
          "<span>Seen by " + esc(seenBy.length === 1 ? nameOf(seenBy.get(0)) : seenBy.length + " people") + "</span></div>";
      }
    }
  }
  announce();
  html += '<div id="typingSlot"></div>';
  const stick = belowFold(feed) < 150;
  feed.innerHTML = html;
  if (stick || nest.jump){ nest.jump = false; toBottom(false); }
  else paintJump();
  renderTyping();
}

/* how many pixels of conversation sit below the fold */
function belowFold(feed){
  if (!feed) return 0;
  return Math.max(0, feed.scrollHeight - feed.scrollTop - feed.clientHeight);
}

function paintJump(){
  const feed = $("feed"), pill = $("jumpPill");
  if (!feed || !pill) return;
  /* 120, not 260: at 260 the pill could still be sitting on top of the newest
     message while claiming you were somewhere else */
  const far = belowFold(feed) > 120;
  pill.hidden = !far;
  if (far) pill.textContent = nest.behind ? "↓ " + nest.behind + " new" : "↓ Latest";
}

/* one way down, used by the pill, by a new message and by opening a thread */
function toBottom(smooth){
  const feed = $("feed");
  if (!feed) return;
  if (smooth && feed.scrollTo){
    feed.scrollTo({ top: feed.scrollHeight, behavior: "smooth" });
    /* the smooth scroll has not moved yet, so repainting the pill now would
       leave it on screen looking broken. Watch it land instead. */
    let last = -1, tries = 0;
    const settle = setInterval(() => {
      if (!document.getElementById("feed")) return clearInterval(settle);
      const at = Math.round(feed.scrollTop);
      if (at === last || ++tries > 40){
        clearInterval(settle);
        feed.scrollTop = feed.scrollHeight;   // land it exactly, whatever the animation did
        nest.behind = 0; paintJump();
      }
      last = at;
    }, 50);
  } else {
    feed.scrollTop = feed.scrollHeight;
    nest.behind = 0; paintJump();
  }
}

function renderTyping(){
  const slot = $("typingSlot");
  if (!slot) return;
  const t = nest.typingWho;
  const fresh = t && now() - nest.typingAt < 3000 && t.where === nest.view.kind + ":" + nest.view.id;
  slot.innerHTML = fresh
    ? '<div class="typing">' + esc(nameOf(t.id)) + " is typing <i></i><i></i><i></i></div>"
    : "";
}

/* ---------------- compose + render ---------------- */
function renderLive(){
  let bar = $("liveWarn");
  if (!nest.liveBroken){ if (bar) bar.remove(); return; }
  if (!bar){
    bar = document.createElement("div");
    bar.id = "liveWarn"; bar.className = "livewarn";
    $("feed").parentNode.insertBefore(bar, $("feed"));
  }
  bar.innerHTML = "Live updates for " + esc(nest.liveBroken) + " stopped. " +
    '<button id="reconnect">Reconnect</button>';
}

function renderCompose(){
  const note = $("cnote"), send = $("send"), box = $("box");
  const chip = $("replyChip");
  if (nest.replyTo){
    chip.hidden = false;
    chip.innerHTML = '<span>Replying to <b>' + esc(nameOf(nest.replyTo.from)) + "</b> · " +
      esc(String(nest.replyTo.text || "").slice(0, 60)) + "</span><button id='dropReply'>✕</button>";
  } else chip.hidden = true;
  const blocked = !nest.me || !nest.db || (nest.view.kind === "room" && !roomNode(nest.view.id));
  send.disabled = blocked;
  box.disabled = blocked;
  box.placeholder = nest.view.kind === "dm" ? "Message " + nameOf(nest.view.id) + " — encrypted" : "Write to #" + roomName(nest.view.id);
  if (nest.canWrite === false) note.textContent = "Your access is read-only, so messages will not send.";
  else if (nest.view.kind === "dm") note.innerHTML = '<span>Encrypted before it is stored, and readable on any device you sign in on</span>';
  else {
    const q = nest.later.size;
    note.innerHTML = "<span>Everyone who can open LinkNest sees this room</span>" +
      (q ? ' <button id="laterBtn" class="linkish">' + q + " scheduled</button>" : "");
  }
}

let paintPending = null;
function render(){
  if (paintPending) return;
  paintPending = requestAnimationFrame(() => { paintPending = null; paint(); });
}
function paint(){
  renderList(); renderTop(); renderCompose(); renderLive(); renderPlayer(); renderFeed();
  const me = $("meAv");
  if (nest.me && me){
    me.className = "av av-36 person";
    me.innerHTML = personSvg(lookOf(nest.me), 36);
    me.title = nameOf(nest.me);
  }
  let pending = 0;
  nest.links.keys().each(k => { const l = nest.links.get(k); if (l && l.status === "pending" && l.by !== nest.me && (l.a === nest.me || l.b === nest.me)) pending++; });
  pending += nest.invites.size;   /* a room invite is waiting on you just as much */
  const reqBtn = document.querySelector('[data-nav="requests"]');
  if (reqBtn){
    const old = reqBtn.querySelector(".badge");
    if (old) old.remove();
    if (pending) reqBtn.insertAdjacentHTML("beforeend", '<span class="badge">' + pending + "</span>");
  }
  document.querySelectorAll(".nbtn[data-nav]").forEach(b => b.setAttribute("aria-current", String(b.dataset.nav === nest.tab)));
  const meName = $("meName");
  if (meName) meName.textContent = nest.me ? nameOf(nest.me) : "Not signed in";
}

/* ---------------- events ---------------- */
document.addEventListener("click", async (e) => {
  if (!e.target.closest(".tsearch")) $("gqResults").hidden = true;
  const hit = e.target.closest("[data-goto],[data-room],[data-dm],[data-link],[data-pin],[data-del],[data-delspace],[data-nav],[data-filter],[data-back],[data-jump],[data-join],[data-leave],[data-kick],[data-invite],[data-accept-invite]");
  if (hit){
    if (hit.dataset.back){ $("app").dataset.view = "list"; return; }
    if (hit.dataset.jump){ $("gq").value = ""; $("gqResults").hidden = true; return; }
    if (hit.dataset.goto){
      const el = document.querySelector('[data-mid="' + hit.dataset.goto + '"]');
      if (el){ el.scrollIntoView({ behavior: "smooth", block: "center" }); el.classList.add("flash"); setTimeout(() => el.classList.remove("flash"), 1400); }
      else toast("That message is further back than this view");
      return;
    }
    if (hit.dataset.join){ joinRoom(hit.dataset.join); return; }
    if (hit.dataset.leave){ leaveRoom(hit.dataset.leave); return; }
    if (hit.dataset.invite){
      if (!nest.sentInvites) nest.sentInvites = new HashMap();
      nest.sentInvites.set(nest.view.id + "~" + hit.dataset.invite, true);
      inviteTo(nest.view.id, hit.dataset.invite);
      paintMembers();
      return;
    }
    if (hit.dataset.kick){ kickMember(nest.view.id, hit.dataset.kick); setTimeout(paintMembers, 600); return; }
    if (hit.dataset.acceptInvite){ acceptInvite(hit.dataset.acceptInvite); return; }
    if (hit.dataset.room) openRoom(hit.dataset.room);
    else if (hit.dataset.dm) openDM(hit.dataset.dm);
    else if (hit.dataset.link) requestLink(hit.dataset.link);
    else if (hit.dataset.pin) pinMessage(hit.dataset.pin);
    else if (hit.dataset.del) removeMessage(hit.dataset.del);
    else if (hit.dataset.delspace) removeSpace(hit.dataset.delspace);
    else if (hit.dataset.filter){ nest.filter = hit.dataset.filter; renderList(); }
    else if (hit.dataset.nav){
      nest.tab = hit.dataset.nav;
      nest.filter = "all";
      $("app").dataset.view = "list";
      render();
    }
    return;
  }
  const byId = (id) => e.target.closest("#" + id);
  if (byId("revealBtn")){ nest.reveal = !nest.reveal; renderTop(); renderFeed(); return; }
  if (byId("undoGo")){ undoLast(); return; }
  const pick = e.target.closest("[data-pick]");
  if (pick){
    nest.reactFor = pick.dataset.pick;
    const panel = $("reactPanel");
    const r = pick.getBoundingClientRect();
    panel.style.top = Math.max(70, r.top - 52) + "px";
    panel.style.left = Math.min(window.innerWidth - 250, Math.max(16, r.left - 190)) + "px";
    panel.hidden = false;
    return;
  }
  const quick = e.target.closest("[data-quick]");
  if (quick){ react(nest.reactFor, quick.dataset.quick); $("reactPanel").hidden = true; return; }
  if (!e.target.closest("#reactPanel")) { const rp = $("reactPanel"); if (rp) rp.hidden = true; }
  const rx = e.target.closest("[data-react]");
  if (rx){ const [id, emoji] = rx.dataset.react.split("|"); react(id, emoji); return; }
  if (byId("emoBtn")){ togglePicker("box"); return; }
  if (byId("reactMore")){ $("reactPanel").hidden = true; openPicker(nest.reactFor); return; }
  if (!e.target.closest("#emoPanel") && !e.target.closest("#emoBtn")) closePicker();
  if (byId("reconnect")){ nest.liveBroken = null; watchConversation(); render(); return; }
  if (byId("signOutBtn")){ if (window.LinkNestAuth) window.LinkNestAuth.signOut(); return; }
  if (byId("setBtn") || byId("setBtn2")){ paintPrefs(); $("setDlg").showModal(); return; }
  const sw = e.target.closest("button[data-theme]");
  if (sw){ prefs.theme = sw.dataset.theme; savePrefs(); paintSkin(); return; }
  if (byId("skinBtn")){
    const i = THEMES.findIndex(t => t.id === prefs.theme);
    prefs.theme = THEMES[(i + 1) % THEMES.length].id;
    savePrefs(); paintSkin();
    toast(THEMES.find(t => t.id === prefs.theme).name);
    return;
  }
  if (byId("swSound")){ prefs.sound = !prefs.sound; savePrefs(); paintPrefs(); if (prefs.sound) chime(); return; }
  if (byId("swEnter")){ prefs.enterSends = !prefs.enterSends; savePrefs(); paintPrefs(); return; }
  if (byId("swNotify")){
    if (!prefs.notify){
      try {
        Notification.requestPermission().then(p => {
          prefs.notify = (p === "granted"); savePrefs(); paintPrefs();
          if (!prefs.notify) toast("Your browser blocked notifications");
        });
      } catch (err) { toast("This browser cannot show notifications"); }
    } else { prefs.notify = false; savePrefs(); paintPrefs(); }
    return;
  }
  if (byId("introAgain")){ try { sessionStorage.removeItem("linknest.introSeen"); } catch (err) {} $("setDlg").close(); location.reload(); return; }
  if (byId("setRename")){ $("setDlg").close(); askHandle(false); return; }
  if (byId("setAvatar")){ $("setDlg").close(); openAvatar(); return; }
  const rep1 = e.target.closest("[data-reply]");
  if (rep1){
    const node = nest.msgIndex.get(rep1.dataset.reply);
    if (node){
      /* a direct message has no plain text on it, so use what was opened for the feed */
      const shown = nest.view.kind === "dm" ? nest.plain.get(node.value.id) : node.value.text;
      nest.replyTo = { id: node.value.id, from: node.value.from, text: shown || "message" };
      renderCompose(); $("box").focus();
    }
    return;
  }
  if (byId("dropReply")){ nest.replyTo = null; renderCompose(); return; }
  const vote = e.target.closest("[data-vote]");
  if (vote){ const [id, i] = vote.dataset.vote.split("|"); votePoll(id, Number(i)); return; }
  if (byId("pollBtn")){ $("pollDlg").showModal(); $("pollQ").focus(); return; }
  if (byId("pollGo")){
    createPoll($("pollQ").value, [$("pollA").value, $("pollB").value, $("pollC").value, $("pollD").value]);
    $("pollQ").value = $("pollA").value = $("pollB").value = $("pollC").value = $("pollD").value = "";
    return;
  }
  if (byId("laterBtn") || byId("clockBtn")){ paintLater(); $("laterDlg").showModal(); return; }
  if (byId("laterGo")){
    const mins = Number($("laterMins").value || 0);
    if (mins > 0){ scheduleMessage($("box").value, now() + mins * 60000); $("box").value = ""; }
    return;
  }
  const drop = e.target.closest("[data-unschedule]");
  if (drop){ dropLater(drop.dataset.unschedule); paintLater(); return; }
  if (byId("boardBtn")){ paintBoard(); $("boardDlg").showModal(); return; }
  if (byId("introBtn")){ paintIntro(); $("introDlg").showModal(); return; }
  const men = e.target.closest("[data-men]");
  if (men){
    const box = $("box");
    box.value = box.value.replace(/@([a-z0-9_]*)$/i, "@" + men.dataset.men + " ");
    $("menPanel").hidden = true; box.focus();
    return;
  }
  if (!e.target.closest("#menPanel")) { const mp = $("menPanel"); if (mp) mp.hidden = true; }
  if (byId("ytRetry")){
    nest.ytBlocked = false; ytReady = false;
    const old = document.getElementById("ytapi");
    if (old) old.remove();
    renderPlayer(); ytLoad();
    toast("Loading the player again\u2026");
    return;
  }
  if (byId("openListen")){ nest.listenOpen = true; ytLoad(); renderPlayer(); return; }
  if (byId("closeListen")){ nest.listenOpen = false; renderPlayer(); return; }
  if (byId("joinListen")){
    nest.listening = true; nest.ytErr = null; nest.triedMuted = false; ytLoad();
    clearInterval(driftTimer); driftTimer = setInterval(checkDrift, 1500);
    renderPlayer();
    /* build the player inside this click: that is what earns the right to
       play sound, and why it used to need a second click or a refresh */
    setTimeout(() => {
      const p = nest.play;
      if (ytReady && p && p.videoId) mountPlayer(p.videoId, positionNow(p), !!p.paused);
      try { if (ytPlayer && p && !p.paused) ytPlayer.playVideo(); } catch (err) {}
    }, 0);
    return;
  }
  if (byId("sizeBtn")){
    prefs.playerW = prefs.playerW >= 560 ? 300 : (prefs.playerW >= 420 ? 560 : 420);
    savePrefs(); sizePlayer(); paintMeta(); return;
  }
  if (byId("soundOn")){
    try {
      if (ytPlayer){
        ytPlayer.unMute && ytPlayer.unMute();
        ytPlayer.setVolume && ytPlayer.setVolume(100);
        ytPlayer.playVideo();
      }
    } catch (err) {}
    nest.muted = false; paintMeta();
    const t = document.getElementById("tapPlay"); if (t) t.hidden = true;
    return;
  }
  if (byId("tapPlay")){
    try {
      if (ytPlayer){
        ytPlayer.unMute && ytPlayer.unMute();
        ytPlayer.setVolume && ytPlayer.setVolume(100);
        ytPlayer.playVideo();
        const p = nest.play;
        if (p && p.videoId && !p.paused) ytPlayer.seekTo(positionNow(p), true);
      }
    } catch (err) {}
    nest.muted = false;
    const t = document.getElementById("tapPlay"); if (t) t.hidden = true;
    return;
  }
  if (byId("playPause")){ togglePlay(); return; }
  if (byId("skipBtn")){ voteSkip(); return; }
  if (byId("ytAdd")){ queueTrack($("ytUrl").value); $("ytUrl").value = ""; return; }
  const unq = e.target.closest("[data-unqueue]");
  if (unq){ dropFromQueue(Number(unq.dataset.unqueue)); return; }
  if (byId("whoHere")){ paintMembers(); $("memDlg").showModal(); return; }
  const who = e.target.closest("[data-who]");
  if (who && who.dataset.who !== nest.me){ openWho(who.dataset.who); return; }
  if (byId("whoMsg")){
    const id = nest.whoOpen;
    $("whoDlg").close();
    if (nest.graph.connected(nest.me, id)) openDM(id); else requestLink(id);
    return;
  }
  if (byId("nickGo")){ setNick(nest.whoOpen, $("nickIn").value); $("whoDlg").close(); return; }
  if (byId("whoNudge")){ nudge(nest.whoOpen); $("whoDlg").close(); return; }
  const look = e.target.closest("[data-look]");
  if (look){ const [k, i] = look.dataset.look.split(":"); saveAvatar(k, Number(i)); return; }
  if (byId("editName")){ askHandle(false); return; }
  if (byId("menuBtn")){ $("app").dataset.view = "nav"; return; }
  if (byId("searchBtn")){
    nest.searching = !nest.searching;
    $("findBar").hidden = !nest.searching;
    if (!nest.searching){ nest.msgFilter = ""; $("msgQ").value = ""; renderFeed(); }
    else $("msgQ").focus();
    renderTop(); return;
  }
  if (byId("peopleBtn")){ $("findDlg").showModal(); $("findQ").focus(); searchPeople(""); return; }

  if (byId("findBtn")){
    if (nest.tab === "rooms"){ $("roomDlg").showModal(); $("roomName").focus(); }
    else { $("findDlg").showModal(); $("findQ").focus(); searchPeople(""); }
    return;
  }
});

$("send").addEventListener("click", () => {
  const box = $("box");
  const text = box.value;
  box.value = ""; box.style.height = "auto";
  nest.jump = true;
  sendNow(text);
});
$("box").addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.shiftKey && prefs.enterSends){ e.preventDefault(); $("send").click(); }
});
function mentionPicker(){
  const box = $("box"), panel = $("menPanel");
  const upto = box.value.slice(0, box.selectionStart || box.value.length);
  const m = /@([a-z0-9_]*)$/i.exec(upto);
  if (!m){ panel.hidden = true; return; }
  const term = m[1].toLowerCase();
  let rows = "";
  nest.directory.each(p => {
    const h = nest.handles.get(p.id);
    if (!h) return;
    const shown = nest.nicks.get(p.id) || h;
    /* either name finds them, so renaming someone does not hide them here */
    if (term && h.toLowerCase().indexOf(term) !== 0 && shown.toLowerCase().indexOf(term) !== 0) return;
    rows += '<button type="button" class="row" data-men="' + esc(h) + '">' + av(p.id, 30) +
      '<span style="min-width:0"><span class="nm">' + esc(shown) + "</span></span></button>";
  });
  panel.innerHTML = rows || '<p class="blank" style="padding:10px">No match</p>';
  panel.hidden = false;
}
$("box").addEventListener("input", (e) => {
  mentionPicker();
  e.target.style.height = "auto";
  e.target.style.height = Math.min(140, e.target.scrollHeight) + "px";
  pingTyping();
});
$("feed").addEventListener("scroll", () => {
  const feed = $("feed");
  if (belowFold(feed) < 80){
    nest.behind = 0;
    /* you have read to the end, so the new-messages line has done its job */
    if (nest.newLine){ nest.newLine = 0; nest.feedSig = null; renderFeed(); }
    if (typeof markRead === "function") markRead();
  }
  paintJump();
}, { passive: true });
$("jumpPill").addEventListener("click", () => {
  nest.newLine = 0;          // reading to the bottom clears the new-messages line
  toBottom(true);
});
$("q").addEventListener("input", renderList);

let gqT = null;
$("gq").addEventListener("input", (e) => { clearTimeout(gqT); const val = e.target.value; gqT = setTimeout(() => globalSearch(val), 160); });
$("gq").addEventListener("keydown", (e) => { if (e.key === "Escape"){ e.target.value = ""; $("gqResults").hidden = true; } });

function globalSearch(term){
  const box = $("gqResults");
  const t = (term || "").trim();
  if (!t){ box.hidden = true; return; }
  let rooms = "", people = "", msgs = "";
  nest.trie.search(t).each(h => {
    if (h.kind !== "room") return;
    rooms += '<button class="row" data-room="' + h.id + '"><span class="hashbox">#</span>' +
      '<span style="min-width:0"><span class="nm">' + esc(h.label.replace("#", "")) + '</span></span><span class="rt">room</span></button>';
  });
  nest.directory.each(p => {
    if (p.id === nest.me) return;
    if (nameOf(p.id).toLowerCase().indexOf(t.toLowerCase()) === -1) return;
    const linked = nest.graph.connected(nest.me, p.id);
    people += '<button class="row" data-' + (linked ? "dm" : "link") + '="' + p.id + '">' + av(p.id, 36) +
      '<span style="min-width:0"><span class="nm">' + esc(nameOf(p.id)) + '</span></span>' +
      '<span class="rt">' + (linked ? "open" : "connect") + '</span></button>';
  });
  const needle = t.toLowerCase();
  let count = 0, node = nest.msgList.tail;
  while (node && count < 5){
    const m = node.value;
    if (m.text && m.text.toLowerCase().indexOf(needle) > -1){
      count++;
      msgs += '<button class="row" data-jump="' + m.id + '"><span class="hashbox">\u21b5</span>' +
        '<span style="min-width:0"><span class="nm">' + esc(nameOf(m.from)) + '</span>' +
        '<span class="pv">' + esc(m.text.slice(0, 48)) + '</span></span></button>';
    }
    node = node.prev;
  }
  box.hidden = false;
  box.innerHTML = (rooms ? "<p>ROOMS</p>" + rooms : "") + (people ? "<p>PEOPLE</p>" + people : "") +
    (msgs ? "<p>IN THIS CONVERSATION</p>" + msgs : "") ||
    '<p style="padding:12px 10px;color:var(--dim);font-size:13px">Nothing matches that.</p>';
}
$("msgQ").addEventListener("input", (e) => { nest.msgFilter = e.target.value; renderFeed(); });
$("msgQ").addEventListener("keydown", (e) => { if (e.key === "Escape"){ nest.searching = false; nest.msgFilter = ""; e.target.value = ""; $("findBar").hidden = true; renderTop(); renderFeed(); } });

$("handleGo").addEventListener("click", () => { saveHandle($("handleIn").value); });
$("handleIn").addEventListener("keydown", (e) => { if (e.key === "Enter"){ e.preventDefault(); $("handleGo").click(); $("nameDlg").close(); } });
$("roomGo").addEventListener("click", () => {
  makeRoom($("roomName").value, $("roomTopic").value, $("roomSpace").value);
  $("roomName").value = ""; $("roomTopic").value = ""; $("roomSpace").value = "";
});

/* people search uses the viewer directory, not our own database */
let findT = null;
async function searchPeople(term){
  const box = $("findRows");
  const t = (term || "").trim().toLowerCase();
  const rows = [];
  /* everyone who has signed in at least once */
  nest.directory.each(p => {
    if (p.id === nest.me) return;
    const label = nameOf(p.id);
    if (t && label.toLowerCase().indexOf(t) === -1) return;
    rows.push({ id: p.id, name: label,
      sub: nest.nicks.has(p.id) ? "" : (p.handle ? "@" + p.handle : "On LinkNest") });
  });
  /* plus anyone the platform directory knows, where that exists */
  if (nest.user && nest.user.search){
    try {
      const hits = await nest.user.search(term || "");
      (hits || []).forEach(h => {
        if (!h || !h.id || h.id === nest.me) return;
        let seen = false;
        for (let i = 0; i < rows.length; i++) if (rows[i].id === h.id) seen = true;
        if (seen) return;
        nest.names.set(h.id, h.name || "Someone");
        rows.push({ id: h.id, name: h.name || "Someone", sub: "On LinkNest" });
      });
    } catch (e) {}
  }
  let html = "";
  rows.slice(0, 20).forEach(p => {
    const link = nest.links.get(pairOf(nest.me, p.id));
    const label = !link ? "Connect" : link.status === "linked" ? "Connected"
      : (link.by === nest.me ? "Pending" : "Accept");
    html += '<button class="row" data-link="' + esc(p.id) + '">' + av(p.id, 36) +
      '<span style="min-width:0"><span class="nm">' + esc(p.name) + "</span>" +
      (p.sub ? '<span class="pv">' + esc(p.sub) + "</span>" : "") + "</span>" +
      '<span class="rt">' + label + "</span></button>";
  });
  box.innerHTML = html || '<p class="blank">Nobody here yet.<br>Send them the link to this page and they will appear.</p>';
}
$("findQ").addEventListener("input", (e) => { clearTimeout(findT); const v = e.target.value; findT = setTimeout(() => searchPeople(v), 220); });

/* ---------------- boot ---------------- */
function reveal(){
  const app = $("app");
  if (app) app.classList.add("in");
  document.body.classList.remove("intro-on");
}
window.addEventListener("linknest:ready", reveal);
/* the interface must never depend on the animation finishing */
reveal();
document.addEventListener("DOMContentLoaded", reveal);
loadLater();
render();
function boot(){ connect().catch(() => { nest.ready = true; render(); }); }
if (window.LinkNestBackend) boot();
document.addEventListener("linknest:backend", boot);
document.addEventListener("linknest:signedout", () => { nest.db = null; nest.me = null; nest.ready = true; render(); });
