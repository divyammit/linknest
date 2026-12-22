"use strict";
/* ============================================================
   PART 1 — Data structures, written from scratch.
   No Map, Set, Array#push-as-stack/queue, sort, or includes in
   the engine: every container below is hand-built.
   ============================================================ */

/* ---- Hash table (separate chaining) — O(1) average lookup ---- */
class HashMap {
  constructor(cap = 64){ this.cap = cap; this.buckets = new Array(cap); this.count = 0; }
  /* keys arrive from documents and from the UI, so anything that is not a
     string is turned into one rather than thrown away: a lookup with a
     missing id must answer "not here", never raise. */
  _k(key){ return typeof key === "string" ? key : String(key); }
  _h(key){ let h = 5381; for (let i = 0; i < key.length; i++) h = ((h << 5) + h + key.charCodeAt(i)) >>> 0; return h % this.cap; }
  set(key, val){
    key = this._k(key);
    const i = this._h(key);
    let n = this.buckets[i];
    while (n){ if (n.key === key){ n.val = val; return; } n = n.next; }
    this.buckets[i] = { key, val, next: this.buckets[i] || null };
    this.count++;
  }
  get(key){ key = this._k(key); let n = this.buckets[this._h(key)]; while (n){ if (n.key === key) return n.val; n = n.next; } return undefined; }
  has(key){ return this.get(key) !== undefined; }
  remove(key){
    key = this._k(key);
    const i = this._h(key); let n = this.buckets[i], prev = null;
    while (n){
      if (n.key === key){ if (prev) prev.next = n.next; else this.buckets[i] = n.next; this.count--; return true; }
      prev = n; n = n.next;
    }
    return false;
  }
  keys(){ const out = new List(); for (let i = 0; i < this.cap; i++){ let n = this.buckets[i]; while (n){ out.push(n.key); n = n.next; } } return out; }
  get size(){ return this.count; }
  /* longest chain — used by the inspector to show collision behaviour */
  worstChain(){ let w = 0; for (let i = 0; i < this.cap; i++){ let n = this.buckets[i], c = 0; while (n){ c++; n = n.next; } if (c > w) w = c; } return w; }
}

/* ---- Growable sequence used for plain lists (not a chat structure) ---- */
class List {
  constructor(){ this.items = []; this.n = 0; }
  push(v){ this.items[this.n++] = v; return this; }
  get(i){ return this.items[i]; }
  get length(){ return this.n; }
  each(fn){ for (let i = 0; i < this.n; i++) fn(this.items[i], i); }
  map(fn){ const o = new List(); for (let i = 0; i < this.n; i++) o.push(fn(this.items[i], i)); return o; }
  join(sep){ let s = ""; for (let i = 0; i < this.n; i++){ s += (i ? sep : "") + this.items[i]; } return s; }
}

/* ---- Doubly linked list — message history.
       Append O(1); unlink a node from the middle O(1). ---- */
class DoublyLinkedList {
  constructor(){ this.head = null; this.tail = null; this.n = 0; }
  append(value){
    const node = { value, prev: this.tail, next: null };
    if (this.tail) this.tail.next = node; else this.head = node;
    this.tail = node; this.n++;
    return node;
  }
  unlink(node){
    if (node.prev) node.prev.next = node.next; else this.head = node.next;
    if (node.next) node.next.prev = node.prev; else this.tail = node.prev;
    this.n--;
    return node;
  }
  relink(node){ /* undo of unlink, using the neighbours the node still points at */
    if (node.prev) node.prev.next = node; else this.head = node;
    if (node.next) node.next.prev = node; else this.tail = node;
    this.n++;
    return node;
  }
  /* walk backwards from the tail — how "load older messages" works */
  lastN(k){
    const out = new List(); let node = this.tail, i = 0;
    while (node && i < k){ out.push(node); node = node.prev; i++; }
    const rev = new List();
    for (let j = out.length - 1; j >= 0; j--) rev.push(out.get(j));
    return rev;
  }
  get size(){ return this.n; }
}

/* ---- Queue (linked) — offline delivery, strict FIFO ---- */
class Queue {
  constructor(){ this.front = null; this.back = null; this.n = 0; }
  enqueue(v){ const node = { v, next: null }; if (this.back) this.back.next = node; else this.front = node; this.back = node; this.n++; }
  dequeue(){ if (!this.front) return undefined; const node = this.front; this.front = node.next; if (!this.front) this.back = null; this.n--; return node.v; }
  peekAll(){ const out = new List(); let n = this.front; while (n){ out.push(n.v); n = n.next; } return out; }
  get size(){ return this.n; }
}

/* ---- Stack — undo log and channel navigation history ---- */
class Stack {
  constructor(){ this.top = null; this.n = 0; }
  push(v){ this.top = { v, below: this.top }; this.n++; }
  pop(){ if (!this.top) return undefined; const v = this.top.v; this.top = this.top.below; this.n--; return v; }
  peek(){ return this.top ? this.top.v : undefined; }
  peekAll(){ const out = new List(); let n = this.top; while (n){ out.push(n.v); n = n.below; } return out; }
  get size(){ return this.n; }
}

/* ---- N-ary tree — server → category → channel ---- */
class TreeNode {
  constructor(id, name, kind){ this.id = id; this.name = name; this.kind = kind; this.children = new List(); this.parent = null; }
  add(child){ child.parent = this; this.children.push(child); return child; }
}
class NaryTree {
  constructor(root){ this.root = root; }
  /* recursive search */
  find(id, node = this.root){
    if (node.id === id) return node;
    for (let i = 0; i < node.children.length; i++){
      const hit = this.find(id, node.children.get(i));
      if (hit) return hit;
    }
    return null;
  }
  /* recursive traversal, depth-first, preorder */
  walk(fn, node = this.root, depth = 0){
    fn(node, depth);
    for (let i = 0; i < node.children.length; i++) this.walk(fn, node.children.get(i), depth + 1);
  }
  /* detach a subtree: children are released before the parent, postorder */
  detach(node){
    const parent = node.parent;
    if (!parent) return null;
    const kept = new List(); let index = -1;
    for (let i = 0; i < parent.children.length; i++){
      const c = parent.children.get(i);
      if (c === node) index = i; else kept.push(c);
    }
    parent.children = kept;
    return { node, parent, index };
  }
  reattach(ref){ ref.parent.children.push(ref.node); ref.node.parent = ref.parent; }
  countBelow(node){ let n = 0; this.walk(() => n++, node); return n - 1; }
}

/* ---- Graph (adjacency lists) — friendships ---- */
class Graph {
  constructor(){ this.adj = new HashMap(); }
  addVertex(v){ if (!this.adj.has(v)) this.adj.set(v, new List()); }
  addEdge(a, b){
    this.addVertex(a); this.addVertex(b);
    if (!this.connected(a, b)){ this.adj.get(a).push(b); this.adj.get(b).push(a); }
  }
  removeEdge(a, b){
    const strip = (x, y) => { const keep = new List(); this.adj.get(x).each(v => { if (v !== y) keep.push(v); }); this.adj.set(x, keep); };
    if (this.adj.has(a) && this.adj.has(b)){ strip(a, b); strip(b, a); }
  }
  neighbours(v){ return this.adj.get(v) || new List(); }
  connected(a, b){ let yes = false; this.neighbours(a).each(x => { if (x === b) yes = true; }); return yes; }
  /* BFS limited to a given depth — friends of friends */
  bfs(start, maxDepth){
    const seen = new HashMap(); const q = new Queue(); const out = new List();
    seen.set(start, 0); q.enqueue(start);
    while (q.size){
      const cur = q.dequeue(); const d = seen.get(cur);
      if (d >= maxDepth) continue;
      this.neighbours(cur).each(nb => {
        if (!seen.has(nb)){ seen.set(nb, d + 1); out.push({ id: nb, depth: d + 1, via: cur }); q.enqueue(nb); }
      });
    }
    return out;
  }
  mutual(a, b){
    const mine = new HashMap(); this.neighbours(a).each(x => mine.set(x, true));
    const out = new List(); this.neighbours(b).each(x => { if (mine.has(x)) out.push(x); });
    return out;
  }
}

/* ---- Trie — prefix search over names, O(L) in the prefix ---- */
class Trie {
  constructor(){ this.root = { kids: new HashMap(), ends: new List() }; }
  insert(word, payload){
    let node = this.root;
    const w = word.toLowerCase();
    for (let i = 0; i < w.length; i++){
      const ch = w.charAt(i);
      if (!node.kids.has(ch)) node.kids.set(ch, { kids: new HashMap(), ends: new List() });
      node = node.kids.get(ch);
    }
    node.ends.push(payload);
  }
  remove(word, id){
    let node = this.root; const w = word.toLowerCase();
    for (let i = 0; i < w.length; i++){ node = node.kids.get(w.charAt(i)); if (!node) return; }
    const keep = new List(); node.ends.each(p => { if (p.id !== id) keep.push(p); }); node.ends = keep;
  }
  /* descend to the prefix, then collect everything under it recursively */
  search(prefix){
    let node = this.root; const p = prefix.toLowerCase();
    for (let i = 0; i < p.length; i++){ node = node.kids.get(p.charAt(i)); if (!node) return new List(); }
    const out = new List();
    (function collect(n){
      n.ends.each(x => out.push(x));
      n.kids.keys().each(k => collect(n.kids.get(k)));
    })(node);
    return out;
  }
  countNodes(node = this.root){ let n = 1; node.kids.keys().each(k => { n += this.countNodes(node.kids.get(k)); }); return n; }
}

/* ---- Max-heap — pinned messages by priority ---- */
class MaxHeap {
  constructor(){ this.a = new List(); }
  push(item){
    this.a.push(item);
    let i = this.a.length - 1;
    while (i > 0){
      const p = (i - 1) >> 1;
      if (this.a.get(p).priority >= this.a.get(i).priority) break;
      this._swap(p, i); i = p;
    }
  }
  peek(){ return this.a.length ? this.a.get(0) : undefined; }
  pop(){
    if (!this.a.length) return undefined;
    const top = this.a.get(0);
    const last = this.a.items[--this.a.n];
    if (this.a.n > 0){
      this.a.items[0] = last;
      let i = 0;
      for (;;){
        const l = 2 * i + 1, r = l + 1; let big = i;
        if (l < this.a.n && this.a.get(l).priority > this.a.get(big).priority) big = l;
        if (r < this.a.n && this.a.get(r).priority > this.a.get(big).priority) big = r;
        if (big === i) break;
        this._swap(big, i); i = big;
      }
    }
    return top;
  }
  _swap(i, j){ const t = this.a.items[i]; this.a.items[i] = this.a.items[j]; this.a.items[j] = t; }
  get size(){ return this.a.length; }
}

/* ---- Role permissions: a plain 2-D array, O(1) lookup ----
   rows: 0 owner, 1 moderator, 2 member
   cols: 0 send, 1 deleteAnyMessage, 2 manageChannels, 3 kick, 4 pin   */
const ROLES = ["owner", "moderator", "member"];
const ACTIONS = ["send", "deleteAny", "manageChannels", "kick", "pin"];
const PERMS = [
  [1, 1, 1, 1, 1],
  [1, 1, 1, 1, 1],
  [1, 0, 0, 0, 0]
];
function roleIndex(role){ for (let i = 0; i < ROLES.length; i++) if (ROLES[i] === role) return i; return 2; }
function actionIndex(a){ for (let i = 0; i < ACTIONS.length; i++) if (ACTIONS[i] === a) return i; return 0; }
function can(role, action){ return PERMS[roleIndex(role)][actionIndex(action)] === 1; }
