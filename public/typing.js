/* ------------------------------------------------------------------
   LinkNest — "… is typing" in direct messages.

   This already worked in rooms and never worked in a direct thread, for
   a reason worth writing down. The signal carried the sender's own view
   key, `kind + ":" + view.id`. In a room both people are looking at the
   same room, so both compute "room:r1" and the keys match. In a direct
   thread your view id is the OTHER person, so when yaya types she sends
   "dm:<divyam>" while divyam is listening for "dm:<yaya>". The two keys
   are never equal, so the dots never appeared.

   The fix is a key both sides compute identically: pairOf() sorts the
   two ids, so it is the same string whichever end you ask.

   That key also had no business being where it was. Room typing rides on
   presence/{uid}, and presence is readable by every signed-in person —
   so a direct-message key there would have told the whole server who you
   were writing to. Direct typing gets its own document instead, one per
   pair, which the rules let only those two people touch:

       match /typing/{pair} {
         allow read, write: if signedIn() && pair.split("~").hasAny([me()]);
       }

   The document holds one timestamp per person, merged in, so neither
   side overwrites the other. Three seconds without a fresh stamp and the
   dots go away by themselves — no "stopped typing" message to lose.
   ------------------------------------------------------------------ */

(function () {
  "use strict";

  nest.dmTyping = 0;

  var sub = null, watching = null, lastWrite = 0, fade = null;

  function keyFor() {
    if (!nest.me || nest.view.kind !== "dm" || !nest.view.id) return null;
    return pairOf(nest.me, nest.view.id);
  }

  /* write my own stamp into the shared document, leaving theirs alone */
  function mark(stamp, key, other) {
    key = key || keyFor();
    other = other || nest.view.id;
    if (!key || !nest.db || !nest.me) return;
    var patch = { members: [nest.me, other].sort() };
    patch[nest.me] = stamp;
    try {
      var w = nest.db.doc("typing/" + key).set(patch, { merge: true });
      if (w && w.catch) w.catch(function () {});
    } catch (e) {}
  }

  function watch() {
    var want = keyFor();
    if (want === watching) return;

    /* leaving a thread: take my own dots down rather than let them
       linger for three seconds on the other person's screen */
    if (watching && nest.lastDmOther) mark(0, watching, nest.lastDmOther);

    if (sub) { try { sub(); } catch (e) {} sub = null; }
    watching = want;
    nest.dmTyping = 0;
    nest.lastDmOther = nest.view.kind === "dm" ? nest.view.id : null;
    if (typeof renderTyping === "function") renderTyping();
    if (!want || !nest.db) return;

    var other = nest.view.id;          // held, in case the view moves on
    try {
      sub = nest.db.doc("typing/" + want).onSnapshot(function (snap) {
        if (watching !== want) return;
        var d = (snap && snap.exists && snap.data()) || {};
        nest.dmTyping = d[other] || 0;
        if (typeof renderTyping === "function") renderTyping();
        clearTimeout(fade);
        fade = setTimeout(function () {
          if (typeof renderTyping === "function") renderTyping();
        }, 3300);
      }, function (err) {
        console.warn("LinkNest: the typing channel is unavailable —", err && err.message);
      });
    } catch (e) {}
  }

  /* ---------- hooks ---------- */

  var baseRenderTyping = renderTyping;
  renderTyping = function () {
    if (nest.view.kind === "dm") {
      var slot = document.getElementById("typingSlot");
      if (!slot) return;
      var live = nest.dmTyping && now() - nest.dmTyping < 3200;
      slot.innerHTML = live
        ? '<div class="typing">' + esc(nameOf(nest.view.id)) + " is typing <i></i><i></i><i></i></div>"
        : "";
      return;
    }
    return baseRenderTyping.apply(this, arguments);
  };

  var basePing = pingTyping;
  pingTyping = function () {
    var key = keyFor();
    if (!key) return basePing.apply(this, arguments);   // rooms are unchanged
    if (now() - lastWrite < 1600) return;               // one write every 1.6s at most
    lastWrite = now();
    mark(now(), key, nest.view.id);
  };

  if (typeof watchConversation === "function") {
    var baseWatchConv = watchConversation;
    watchConversation = function () {
      var out = baseWatchConv.apply(this, arguments);
      watch();
      return out;
    };
  }

  /* sending is the clearest "I have stopped typing" there is */
  var baseSendNow = sendNow;
  sendNow = function () {
    var out = baseSendNow.apply(this, arguments);
    lastWrite = 0;
    mark(0);
    return out;
  };

  /* so is clearing the box, or walking away from the tab */
  document.addEventListener("input", function (e) {
    if (e.target && e.target.id === "box" && !e.target.value) { lastWrite = 0; mark(0); }
  });
  document.addEventListener("visibilitychange", function () {
    if (document.hidden) { lastWrite = 0; mark(0); }
  });
  window.addEventListener("beforeunload", function () { mark(0); });

  /* the view can change by routes this file does not wrap, so check */
  setInterval(watch, 1500);
})();
