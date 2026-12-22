/* ------------------------------------------------------------------
   LinkNest — the outbox, and the new-messages line.

   OUTBOX. Pressing send used to write straight to the database, so on a
   bad connection the write failed and the message was simply gone. Now
   every send goes into a Queue first — the same FIFO queue from ds.js —
   and a drain loop empties it in order. The queue is mirrored into
   localStorage after every change, so it survives a reload, a crash or
   closing the tab.

   Delivery is idempotent: each item carries a client id, and that id is
   used as the database document id. If a write actually landed but the
   acknowledgement never came back, the retry writes the same document
   again instead of creating a second message. For a direct message the
   sealed envelope is computed once and kept on the item, because
   encrypting again would produce different ciphertext and the security
   rule for an update insists the ciphertext has not changed.

   NEW-MESSAGES LINE. nest.seenAt already remembers when you last looked
   at a conversation. The line is drawn in front of the first message
   that arrived after that moment, and it clears when you read to the
   bottom.
   ------------------------------------------------------------------ */

(function () {
  "use strict";

  nest.outbox = new Queue();

  function key() { return "linknest.outbox." + (nest.me || "anon"); }

  function save() {
    try {
      var arr = [];
      nest.outbox.peekAll().each(function (it) { arr.push(it); });
      localStorage.setItem(key(), JSON.stringify(arr));
    } catch (e) { /* a full or disabled store must not break sending */ }
  }

  function load() {
    try {
      var raw = localStorage.getItem(key());
      if (!raw) return;
      (JSON.parse(raw) || []).forEach(function (it) { if (it && it.cid) nest.outbox.enqueue(it); });
    } catch (e) {}
  }

  /* ---------- putting one on the wire ---------- */

  async function deliver(item) {
    var extra = item.extra || {}, doc;
    if (item.kind === "room") {
      doc = {
        room: item.to, from: nest.me, text: item.text, at: item.at, cid: item.cid,
        mentions: typeof findMentions === "function" ? findMentions(item.text) : []
      };
      if (item.reply) doc.reply = item.reply;
      Object.assign(doc, extra);
      await nest.db.collection("messages").doc(item.cid).set(doc);
    } else {
      /* encrypt once, keep it — a retry must send byte-identical ciphertext */
      if (!item.env) {
        var env = await seal.lock(item.to, item.text);
        if (!env) throw new Error("no-crypto");
        item.env = env;
        save();
      }
      var pair = pairOf(nest.me, item.to);
      doc = {
        pair: pair, a: pair.split("~")[0], b: pair.split("~")[1],
        members: [nest.me, item.to], from: nest.me, to: item.to,
        at: item.at, cid: item.cid
      };
      Object.assign(doc, item.env);
      if (item.reply) doc.reply = { id: item.reply.id, from: item.reply.from };
      Object.assign(doc, extra);
      await nest.db.collection("dms").doc(item.cid).set(doc);
    }
  }

  var draining = false, timer = null;

  function later(ms) {
    clearTimeout(timer);
    timer = setTimeout(function () { drain(); }, ms);
  }

  async function drain() {
    if (draining || !nest.db || !nest.me) return;
    if (typeof navigator !== "undefined" && navigator.onLine === false) { later(4000); return; }
    draining = true;
    try {
      while (nest.outbox.front) {
        var item = nest.outbox.front.v;
        try {
          await deliver(item);
          nest.outbox.dequeue();
          save();
          paintPending();
        } catch (e) {
          item.tries = (item.tries || 0) + 1;
          /* after a few goes, stop pretending it is in flight and say so */
          if (item.tries >= 3 && !item.stuck) { item.stuck = true; }
          save();
          paintPending();
          later(Math.min(30000, 1500 * item.tries));
          break;
        }
      }
    } finally { draining = false; }
  }

  /* ---------- the bubbles that have not landed yet ---------- */

  function paintPending() {
    var feed = document.getElementById("feed");
    /* not while the app is still connecting or signed out — but a thread
       with no messages in it yet is a perfectly good place for one */
    if (!feed || !nest.ready || !nest.db || !nest.me || !nest.view.id) return;
    feed.querySelectorAll(".pending").forEach(function (n) { n.remove(); });
    var here = [];
    nest.outbox.peekAll().each(function (it) {
      if (it.kind === nest.view.kind && it.to === nest.view.id) here.push(it);
    });
    if (!here.length) return;
    if (!feed.querySelector(".feedpad")) {
      /* an empty conversation shows a welcome panel. There is a message on
         its way now, so that panel has to give way to it. */
      if (feed.querySelector("[data-mid]")) return;
      feed.innerHTML = '<div class="feedpad"></div><div id="typingSlot"></div>';
    }
    var html = "";
    here.forEach(function (it) {
      var body = it.text ? renderText(it.text) : "<i>picture</i>";
      html += '<div class="turn mine pending' + (it.stuck ? " stuck" : "") + '" data-cid="' + esc(it.cid) + '">' +
        "<div>" +
        '<div class="bub">' + body +
        '<span class="pendmark">' + (it.stuck ? "\u26a0" : "\u25f4") + "</span></div>" +
        '<div class="pendnote">' + (it.stuck
          ? 'Waiting for a connection \u00b7 <button type="button" class="pendretry" data-retry="' + esc(it.cid) + '">retry now</button>'
          : "Sending\u2026") + "</div>" +
        "</div>" + av(nest.me, 36) + "</div>";
    });
    var slot = document.getElementById("typingSlot");
    if (slot) slot.insertAdjacentHTML("beforebegin", html);
    else feed.insertAdjacentHTML("beforeend", html);
  }

  /* ---------- the new-messages line ---------- */

  function paintNewLine() {
    var feed = document.getElementById("feed");
    if (!feed) return;
    feed.querySelectorAll(".newline").forEach(function (n) { n.remove(); });
    var at = nest.newLine || 0;
    if (!at) return;
    var rows = feed.querySelectorAll("[data-mid]");
    for (var i = 0; i < rows.length; i++) {
      var node = nest.msgIndex.get(rows[i].getAttribute("data-mid"));
      if (node && node.value.at > at && node.value.from !== nest.me) {
        rows[i].insertAdjacentHTML("beforebegin",
          '<div class="newline"><span>New messages</span></div>');
        return;
      }
    }
  }

  /* ---------- hooks into the app ---------- */

  var baseSendNow = sendNow;
  sendNow = async function (text, extra) {
    var body = String(text || "").trim();
    if ((!body && !extra) || !nest.db || !nest.me) return;
    if (!can(nest.role, "send")) return toast("Your access level cannot post");
    if (!nest.view.id) return;

    /* a view-once picture is flagged here, where the send is assembled */
    if (nest.onceArmed && extra && extra.media) {
      extra = Object.assign({}, extra, { once: 1 });
      nest.onceArmed = false;
      if (typeof paintOnceBtn === "function") paintOnceBtn();
    }

    var item = {
      cid: "o" + Date.now().toString(36) + Math.random().toString(36).slice(2, 8),
      kind: nest.view.kind, to: nest.view.id,
      text: body, extra: extra || null,
      reply: nest.replyTo
        ? { id: nest.replyTo.id, from: nest.replyTo.from, text: String(nest.replyTo.text || "").slice(0, 90) }
        : null,
      at: now(), tries: 0
    };
    nest.replyTo = null;
    var chip = document.getElementById("replyChip");
    if (chip) chip.hidden = true;

    nest.outbox.enqueue(item);
    save();
    nest.jump = true;
    paintPending();
    if (typeof toBottom === "function") toBottom(false);
    drain();
  };

  /* keep the original reachable for anything that wants a plain write */
  window.sendDirect = baseSendNow;

  var baseRenderFeed = renderFeed;
  renderFeed = async function () {
    var out = await baseRenderFeed.apply(this, arguments);
    try { paintNewLine(); } catch (e) { console.warn("new-messages line", e); }
    try { paintPending(); } catch (e) { console.warn("pending bubbles", e); }
    if (nest.jump && typeof toBottom === "function") { nest.jump = false; toBottom(false); }
    return out;
  };

  /* entering a conversation: remember where the unread run starts */
  if (typeof watchConversation === "function") {
    var baseWatch = watchConversation;
    watchConversation = function () {
      var k = nest.view.kind === "dm" ? "dm:" + nest.view.id : nest.view.id;
      if (k && nest.convKey !== k) {
        nest.convKey = k;
        nest.newLine = nest.seenAt.get(k) || 0;
        nest.behind = 0;
        if (typeof indexReset === "function") indexReset(nest.view.kind + ":" + nest.view.id);
        if (typeof closeFind === "function") closeFind();
        var q = document.getElementById("msgQ");
        if (q) q.value = "";
      }
      return baseWatch.apply(this, arguments);
    };
  }

  window.markRead = function () {
    var k = nest.view.kind === "dm" ? "dm:" + nest.view.id : nest.view.id;
    if (!k) return;
    nest.unreadCount.set(k, 0);
    if (typeof markSeen === "function") markSeen(k);
  };

  /* ---------- unread counts for direct threads ---------- */
  /* Rooms already have these. Direct threads need their own listener, and
     that query wants a composite index — so if the index is not deployed
     the subscription simply fails and the badges stay absent. Nothing
     else breaks. */
  var dmSub = null;
  function watchDms() {
    if (dmSub || !nest.db || !nest.me) return;
    try {
      dmSub = nest.db.collection("dms")
        .where("members", "array-contains", nest.me)
        .orderBy("at", "desc").limit(240)
        .onSnapshot(function (snap) {
          var tally = {};
          snap.forEach(function (d) {
            var m = d.data() || {};
            if (!m.from || m.from === nest.me) return;
            var k = "dm:" + m.from;
            if (m.at > (nest.seenAt.get(k) || 0)) tally[k] = (tally[k] || 0) + 1;
          });
          Object.keys(tally).forEach(function (k) { nest.unreadCount.set(k, tally[k]); });
          paintDmBadges();
        }, function (err) {
          console.warn("LinkNest: direct-thread unread counts need a database index — badges are off until it is deployed.", err && err.message);
          dmSub = null;
        });
    } catch (e) { dmSub = null; }
  }

  function paintDmBadges() {
    document.querySelectorAll("[data-dm]").forEach(function (row) {
      var id = row.getAttribute("data-dm");
      var n = nest.unreadCount.get("dm:" + id) || 0;
      var open = nest.view.kind === "dm" && nest.view.id === id;
      var tag = row.querySelector(".dmbadge");
      if (!n || open) { if (tag) tag.remove(); return; }
      if (!tag) {
        tag = document.createElement("span");
        tag.className = "dmbadge";
        row.appendChild(tag);
      }
      tag.textContent = n > 99 ? "99+" : String(n);
    });
  }

  /* ---------- clicks, connection changes, start-up ---------- */

  document.addEventListener("click", function (e) {
    var r = e.target.closest && e.target.closest("[data-retry]");
    if (r) { e.preventDefault(); clearTimeout(timer); drain(); }
  });

  window.addEventListener("online", function () { toast("Back online \u2014 sending"); drain(); });

  var booted = false;
  var waking = setInterval(function () {
    if (!nest.db || !nest.me) return;
    if (!booted) { booted = true; load(); drain(); }
    watchDms();
    paintDmBadges();
  }, 1500);
  window.addEventListener("beforeunload", function () { clearInterval(waking); });

  window.drainOutbox = drain;
  window.paintPending = paintPending;
})();
