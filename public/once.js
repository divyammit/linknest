/* ------------------------------------------------------------------
   LinkNest — view-once photos.

   A picture in LinkNest is ONE document in the media collection. There
   is no storage bucket, no CDN copy, no second resolution. So "view
   once" is not a flag that hides something: opening the photo deletes
   the only copy that exists, for both people, permanently.

   What it does not do, and the interface does not claim: it cannot stop
   a screenshot. No browser exposes a way to detect one, so a web app
   simply cannot know. This is a good-faith feature, like Snapchat's —
   complete against ordinary use, useless against someone determined.

   The delete has to succeed before the picture is shown. If it fails,
   the photo stays shut. Otherwise going offline would be a way to open
   the same picture twice.
   ------------------------------------------------------------------ */

(function () {
  "use strict";

  nest.onceArmed = false;

  /* ---------- the arming button, next to the paperclip ---------- */

  function paintOnceBtn() {
    var b = document.getElementById("onceBtn");
    if (!b) return;
    b.setAttribute("aria-pressed", String(!!nest.onceArmed));
    b.classList.toggle("on", !!nest.onceArmed);
    var note = document.getElementById("cnote");
    if (note && nest.onceArmed) note.textContent = "The next picture you attach can be opened once, then it is deleted.";
  }
  window.paintOnceBtn = paintOnceBtn;

  function install() {
    if (document.getElementById("onceBtn")) return;
    var clip = document.getElementById("clipBtn");
    if (!clip || !clip.parentNode) return;
    var b = document.createElement("button");
    b.type = "button";
    b.className = "emo onceb";
    b.id = "onceBtn";
    b.title = "Send a picture that can be opened once";
    b.setAttribute("aria-label", "Send a picture that can be opened once");
    b.setAttribute("aria-pressed", "false");
    b.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true">' +
      '<path d="M1.6 12S5 5.5 12 5.5 22.4 12 22.4 12 19 18.5 12 18.5 1.6 12 1.6 12Z"/>' +
      '<circle cx="12" cy="12" r="3.1"/></svg><b>1</b>';
    clip.parentNode.insertBefore(b, clip.nextSibling);
  }

  /* ---------- what the feed shows in place of the picture ---------- */

  if (typeof mediaSlot === "function") {
    var baseSlot = mediaSlot;
    mediaSlot = function (m) {
      if (m && m.once && !m.voice) {
        if (m.openedAt) {
          return '<span class="oncedone">\u2713 Opened ' + esc(clock(m.openedAt)) + "</span>";
        }
        if (m.from === nest.me) {
          return '<span class="oncedone">Sent \u00b7 view once</span>';
        }
        return '<button type="button" class="oncetile" data-once="' + esc(m.id) + '">' +
          '<span class="oncering"><svg viewBox="0 0 24 24" aria-hidden="true">' +
          '<path d="M1.6 12S5 5.5 12 5.5 22.4 12 22.4 12 19 18.5 12 18.5 1.6 12 1.6 12Z"/>' +
          '<circle cx="12" cy="12" r="3.1"/></svg></span>' +
          '<span class="oncetxt"><b>Photo \u00b7 view once</b>' +
          "<i>Tap to open. It is deleted as it opens.</i></span></button>";
      }
      return baseSlot(m);
    };
  }

  /* ---------- the viewer ---------- */

  function viewer() {
    var el = document.getElementById("onceView");
    if (!el) {
      el = document.createElement("div");
      el.id = "onceView";
      el.className = "onceview";
      el.hidden = true;
      el.innerHTML =
        '<div class="oncebar">' +
        "<span>Viewing once \u2014 this photo has already been deleted</span>" +
        '<button type="button" id="onceClose">Close</button></div>' +
        '<div class="oncestage"><img id="onceImg" alt="A photo that can be viewed once"></div>';
      document.body.appendChild(el);
    }
    return el;
  }

  function show(url, done) {
    var el = viewer(), img = document.getElementById("onceImg");
    img.src = url;
    el.hidden = false;
    function close() {
      el.hidden = true;
      img.removeAttribute("src");           // let the decoded copy go
      document.removeEventListener("keydown", onKey);
      if (done) done();
    }
    function onKey(ev) { if (ev.key === "Escape") close(); }
    document.getElementById("onceClose").onclick = close;
    document.addEventListener("keydown", onKey);
  }

  /* ---------- opening one ---------- */

  var opening = false;

  async function open(id) {
    if (opening) return;
    var node = nest.msgIndex.get(id);
    if (!node) return;
    var m = node.value;
    if (m.openedAt) return toast("That photo has already been opened");
    if (!m.media) return toast("That photo is no longer available");

    opening = true;
    try {
      var other = nest.view.kind === "dm" ? nest.view.id : null;
      await loadMedia(m.media, other);
      var url = nest.media.get(m.media);
      if (!url) return toast("That photo is no longer available");

      /* burn it first. If this fails the photo stays shut, because
         otherwise being offline would be a way to open it twice. */
      try {
        await nest.db.collection("media").doc(m.media).delete();
      } catch (e) {
        console.warn("view-once: the picture could not be deleted", e);
        return toast("A view-once photo can only be opened while you are online.");
      }

      var stamp = now();
      var path = nest.view.kind === "dm" ? "dms" : "messages";
      try { await nest.db.collection(path).doc(id).update({ openedAt: stamp }); }
      catch (e) { console.warn("view-once: could not record the open", e); }
      m.openedAt = stamp;

      show(url, function () {
        nest.media.remove(m.media);     // drop the decrypted copy from memory
        nest.feedSig = null;
        renderFeed();
      });
    } finally { opening = false; }
  }

  /* ---------- wiring ---------- */

  document.addEventListener("click", function (e) {
    var t = e.target.closest && e.target.closest("#onceBtn");
    if (t) {
      e.preventDefault();
      nest.onceArmed = !nest.onceArmed;
      paintOnceBtn();
      if (nest.onceArmed) {
        var f = document.getElementById("fileIn");
        if (f) f.click();
      } else {
        var note = document.getElementById("cnote");
        if (note) note.textContent = "";
      }
      return;
    }
    var tile = e.target.closest && e.target.closest("[data-once]");
    if (tile) { e.preventDefault(); open(tile.getAttribute("data-once")); }
  });

  function boot() { install(); paintOnceBtn(); }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", boot);
  else boot();
  setTimeout(boot, 1200);        // the composer is rebuilt on some renders

  window.openOnce = open;
})();
