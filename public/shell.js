/* ─────────────────────────────────────────────────────────────
   shell.js — build 16
   The parts of the new shell that are not in app.js: the right
   rail, the listening card in the sidebar, "load earlier", and
   the three pointer effects. Loaded after app.js, so it can wrap
   paint() and reach nest.
   ───────────────────────────────────────────────────────────── */
(function(){
  "use strict";

  const byId = (id) => document.getElementById(id);
  const esc2 = (s) => String(s == null ? "" : s).replace(/[&<>"']/g,
    c => ({ "&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;" }[c]));

  /* ── who is in the listening room ─────────────────────────── */
  /* The play record already says what is playing and when it started.
     It now also carries who has the player open, so the card can say
     "three of you" without guessing from room membership. */
  function listenersOf(){
    const p = nest.play;
    const raw = (p && p.listeners) || [];
    const fresh = [];
    /* a stale entry from a closed tab should not count for ever */
    raw.forEach(l => {
      if (!l || !l.id) return;
      if (Date.now() - (l.at || 0) < 90000) fresh.push(l);
    });
    return fresh;
  }
  function iAmListening(){
    return listenersOf().some(l => l.id === nest.me);
  }
  async function markListening(on){
    if (!nest.db || !nest.me || nest.view.kind !== "room" || !nest.view.id) return;
    const p = nest.play;
    if (!p) return;                       /* nothing playing, nothing to join */
    const keep = ((p.listeners) || []).filter(l => l && l.id && l.id !== nest.me &&
      Date.now() - (l.at || 0) < 90000);
    if (on) keep.push({ id: nest.me, at: Date.now() });
    try { await nest.db.doc("play/" + nest.view.id).set({ ...p, listeners: keep, room: nest.view.id }); }
    catch (e) { /* losing a heartbeat is not worth a toast */ }
  }
  /* keep our own entry warm while the panel is open */
  setInterval(() => { if (nest.listenOpen && iAmListening()) markListening(true); }, 40000);

  /* the person who started the track is the one who records its name, so
     everyone else sees a title instead of an eleven-character id */
  function rememberTitle(){
    const p = nest.play;
    if (!p || !p.videoId || p.by !== nest.me || p.title) return;
    let t = "";
    try { const d = window.ytPlayerData && window.ytPlayerData(); t = (d && d.title) || ""; } catch (e) {}
    if (!t) return;
    nest.db && nest.db.doc("play/" + nest.view.id).set({ ...p, title: t, room: nest.view.id }).catch(() => {});
  }

  function elapsed(){
    const p = nest.play;
    if (!p || !p.videoId) return "";
    const s = p.paused ? Math.max(0, p.heldAt || 0)
      : Math.max(0, (Date.now() + (window.__lnSkew || 0) - (p.startedAt || 0)) / 1000);
    const m = Math.floor(s / 60), r = Math.floor(s % 60);
    return m + ":" + (r < 10 ? "0" : "") + r;
  }

  function renderListenCard(){
    const card = byId("listenCard");
    if (!card) return;
    const p = nest.play;
    if (nest.view.kind !== "room" || !nest.view.id || !p || !p.videoId){ card.hidden = true; return; }
    rememberTitle();
    card.hidden = false;
    const here = listenersOf();
    let faces = "";
    here.slice(0, 3).forEach(l => { faces += av(l.id, 30, false); });
    const mine = iAmListening();
    const who = !here.length ? "nobody listening yet"
      : here.length === 1 ? (here[0].id === nest.me ? "just you" : esc2(nameOf(here[0].id)) + " is listening")
      : here.length + " of you";
    card.innerHTML =
      '<div class="lhead">' +
        '<span class="eqbars" aria-hidden="true"><i></i><i></i><i></i><i></i></span>' +
        '<span class="ltag">LISTENING IN #' + esc2(String(roomName(nest.view.id)).toUpperCase()) + "</span>" +
        '<span class="lclock">' + esc2(elapsed()) + "</span>" +
      "</div>" +
      '<span class="ltrack">' + esc2(p.title || "Now playing") + "</span>" +
      '<div class="lfoot">' + faces +
        '<span class="lwho">' + who + "</span>" +
        '<button class="joinb' + (mine ? " on" : "") + '" id="joinListen">' +
          (mine ? "OPEN" : "JOIN") + "</button>" +
      "</div>";
  }
  /* the clock on the card should tick even when nothing else changes */
  setInterval(() => {
    const c = byId("listenCard");
    if (!c || c.hidden) return;
    const el = c.querySelector(".lclock");
    if (el) el.textContent = elapsed();
  }, 1000);

  /* ── the right rail ───────────────────────────────────────── */
  function mediaCells(){
    let cells = "", n = 0, extra = 0;
    let node = nest.msgList.tail;
    const picked = [];
    while (node){
      const m = node.value;
      if (m.media || m.voice){ if (picked.length < 2) picked.push(m); else extra++; }
      node = node.prev;
    }
    picked.forEach(m => {
      n++;
      if (m.voice){
        cells += '<button class="cell" data-goto="' + esc2(m.id) + '" title="voice note">' +
          '<svg viewBox="0 0 24 24"><rect x="9" y="3" width="6" height="11" rx="3"/>' +
          '<path d="M5.5 11.5a6.5 6.5 0 0 0 13 0M12 18v3"/></svg></button>';
      } else {
        cells += '<button class="cell" data-goto="' + esc2(m.id) + '" title="picture">' +
          '<svg viewBox="0 0 24 24"><rect x="3" y="5" width="18" height="14" rx="2.5"/>' +
          '<circle cx="8.5" cy="10" r="1.6"/><path d="m4 17 5-5 4 4 2.5-2.5L20 17"/></svg></button>';
      }
    });
    if (!n) return "";
    cells += '<span class="cell">' + (extra ? "+" + extra : "—") + "</span>";
    return '<p class="sechead" style="margin:16px 7px 8px">SHARED</p><div class="media3">' + cells + "</div>";
  }

  function pinBy(top){
    const node = top && top.msgId && nest.msgIndex.get(top.msgId);
    const who = node ? nameOf(node.value.from) : "";
    const when = top && top.at ? relTime(top.at) : "";
    return [who, when].filter(Boolean).join(" \u00b7 ") || "pinned";
  }

  function roleTag(roomId, uid){
    if (roomAdmin(roomId) === uid) return '<span class="tag own">OWNER</span>';
    return "";
  }

  function renderSide(){
    const pinBox = byId("sidePin"), body = byId("sideBody"), foot = byId("sideFoot");
    if (!body) return;

    if (!nest.me || !nest.view.id){
      pinBox.hidden = true;
      body.innerHTML = '<p class="blank">Open a room or a thread and the people in it show up here.</p>';
      foot.innerHTML = "";
      return;
    }

    /* ── a direct thread ── */
    if (nest.view.kind === "dm"){
      const other = nest.view.id;
      pinBox.hidden = false;
      pinBox.innerHTML = '<p class="sechead" style="color:var(--mint)">SEALED</p>' +
        "<p>Every message here is encrypted before it is stored. Your account opens it, " +
        "so it reads the same on every device you sign in on.</p>" +
        '<p class="by">AES-GCM · key from your account, not this browser</p>';
      body.innerHTML =
        '<p class="sechead" style="margin:0 7px 8px">THIS THREAD</p>' +
        '<button class="sideperson" data-who="' + esc2(other) + '">' +
          '<span class="sideav">' + av(other, 30, false) +
            (isLive(other) ? '<i class="live"></i>' : '<i class="off"></i>') + "</span>" +
          '<span style="min-width:0"><span class="nm">' + esc2(nameOf(other)) + "</span>" +
            '<span class="sub">' + (isLive(other) ? "online" : "offline") + "</span></span><span></span>" +
        "</button>" +
        mediaCells();
      foot.innerHTML =
        '<button class="ghost" id="sideRename">' +
          '<svg viewBox="0 0 24 24"><path d="M4 8h10M4 13h7"/><path d="m15 15 5 5M20 15l-5 5"/></svg>' +
          "Rename " + esc2(nameOf(other)) + "</button>";
      return;
    }

    /* ── a room ── */
    const roomId = nest.view.id;
    const node = roomNode(roomId);
    if (!node){
      pinBox.hidden = true;
      body.innerHTML = '<p class="blank">No room open.</p>';
      foot.innerHTML = "";
      return;
    }

    const top = nest.pinHeap.peek();
    if (top){
      pinBox.hidden = false;
      pinBox.innerHTML = '<p class="sechead" style="color:var(--gold)">PINNED</p>' +
        "<p>" + esc2(String(top.label || "").slice(0, 140)) + "</p>" +
        '<p class="by">' + esc2(pinBy(top)) + (nest.pinHeap.size > 1
          ? ' · <button class="linkish" id="sideAllPins">all ' + nest.pinHeap.size + "</button>" : "") + "</p>";
    } else pinBox.hidden = true;

    const here = roomMembers(roomId);
    let people = "";
    here.each(uid => {
      const on = isLive(uid);
      people += '<button class="sideperson' + (on ? "" : " off") + '" data-who="' + esc2(uid) + '">' +
        '<span class="sideav">' + av(uid, 30, false) +
          (on ? '<i class="live"></i>' : '<i class="off"></i>') + "</span>" +
        '<span style="min-width:0"><span class="nm"' + (uid === nest.me ? ' style="color:var(--blue)"' : "") + ">" +
          esc2(uid === nest.me ? nameOf(uid) : nameOf(uid)) + "</span>" +
          '<span class="sub">' + (on ? "online" : "offline") + "</span></span>" +
        roleTag(roomId, uid) + "</button>";
    });
    if (!people) people = '<p class="blank">Nobody has joined yet.</p>';

    body.innerHTML =
      '<p class="sechead" style="margin:0 7px 8px">IN THIS ROOM — ' + here.length + "</p>" +
      people + mediaCells();

    foot.innerHTML =
      '<button class="ghost" id="sideInvite">' +
        '<svg viewBox="0 0 24 24"><circle cx="9.5" cy="8" r="3.4"/><path d="M3.8 19a5.7 5.7 0 0 1 11.4 0"/><path d="M19 7v6M22 10h-6"/></svg>' +
        "Invite to this room</button>";
  }

  /* ── load earlier ─────────────────────────────────────────── */
  function paintLoadMore(){
    const b = byId("loadMore");
    if (!b) return;
    const drawn = Math.min(nest.convWindow || 200, nest.msgList.size);
    /* there is more to show if the window is smaller than what is loaded,
       or if the query came back full and there may be more behind it */
    const more = drawn < nest.msgList.size || nest.msgList.size >= (nest.convLimit || 300);
    b.hidden = !nest.view.id || !nest.msgList.size || !more;
  }
  function loadEarlier(){
    if ((nest.convWindow || 200) < nest.msgList.size){
      nest.convWindow = (nest.convWindow || 200) + 200;
      nest.feedSig = "";
      render();
      return;
    }
    nest.convLimit = (nest.convLimit || 300) + 300;
    nest.convWindow = (nest.convWindow || 200) + 300;
    nest.keepWindow = true;
    toast("Fetching more…");
    watchConversation();
  }

  /* ── pointer effects ──────────────────────────────────────── */
  /* the spotlight lives on the sidebar and nowhere else, so reading a
     conversation is never disturbed by something following the cursor */
  function wireSpotlight(){
    const list = document.querySelector(".list");
    if (!list) return;
    list.addEventListener("mousemove", (e) => {
      const b = list.getBoundingClientRect();
      list.style.setProperty("--sx", (((e.clientX - b.left) / b.width) * 100).toFixed(1) + "%");
      list.style.setProperty("--sy", (((e.clientY - b.top) / b.height) * 100).toFixed(1) + "%");
    });
    list.addEventListener("mouseleave", () => {
      list.style.setProperty("--sx", "50%");
      list.style.setProperty("--sy", "18%");
    });
  }
  /* the send button leans a few pixels towards the cursor as it approaches */
  function wireMagnet(){
    const zone = byId("composeWrap"), send = byId("send");
    if (!zone || !send) return;
    zone.addEventListener("mousemove", (e) => {
      if (send.disabled) return;
      const b = zone.getBoundingClientRect();
      const x = ((e.clientX - b.left) / b.width) * 100;
      const y = ((e.clientY - b.top) / b.height) * 100;
      send.style.transform = "translate(" + ((x - 90) * 0.22).toFixed(1) + "px," +
        ((y - 50) * 0.14).toFixed(1) + "px) scale(1.07)";
    });
    zone.addEventListener("mouseleave", () => { send.style.transform = ""; });
  }

  /* ── ⌘K, and one search box doing both jobs ───────────────── */
  function wireSearch(){
    const gq = byId("gq"), q = byId("q");
    if (!gq) return;
    gq.addEventListener("input", () => {
      if (q){ q.value = gq.value; }
      nest.listSig = "";          /* the filter changed, so redraw the list */
      renderList();
    });
    document.addEventListener("keydown", (e) => {
      if ((e.metaKey || e.ctrlKey) && (e.key === "k" || e.key === "K")){
        e.preventDefault(); gq.focus(); gq.select();
      }
      if (e.key === "Escape" && document.activeElement === gq){ gq.blur(); }
    });
  }

  /* ── clicks that belong to the new furniture ──────────────── */
  document.addEventListener("click", (e) => {
    const hit = (sel) => e.target.closest(sel);
    if (hit("#loadMore")){ loadEarlier(); return; }
    if (hit("#joinListen")){
      nest.listenOpen = true;
      renderPlayer();
      markListening(true).then(renderListenCard);
      return;
    }
    if (hit("#sideInvite")){ paintMembers(); byId("memDlg").showModal(); return; }
    if (hit("#sideRename")){ openWho(nest.view.id); return; }
    if (hit("#sideAllPins")){ paintBoard(); byId("boardDlg").showModal(); return; }
    const who = hit("[data-who]");
    if (who){ openWho(who.getAttribute("data-who")); return; }
    const cell = hit(".media3 .cell[data-goto]");
    if (cell){
      const id = cell.getAttribute("data-goto");
      const el = document.querySelector('.turn[data-mid="' + CSS.escape(id) + '"]');
      if (el){ el.scrollIntoView({ block: "center" }); el.classList.add("flash");
        setTimeout(() => el.classList.remove("flash"), 1200); }
      return;
    }
  });

  /* when the panel is closed, stop counting as a listener */
  const _close = () => { if (!nest.listenOpen && iAmListening()) markListening(false); };
  document.addEventListener("click", () => setTimeout(_close, 60));
  window.addEventListener("beforeunload", () => { if (iAmListening()) markListening(false); });

  /* ── hook into the paint cycle ────────────────────────────── */
  /* the playback watcher repaints the player directly, so the card has to
     ride along or it sits on stale state until something else repaints */
  const basePlayer = renderPlayer;
  renderPlayer = function(){
    basePlayer();
    try { renderListenCard(); } catch (e) {}
  };

  const basePaint = paint;
  paint = function(){
    basePaint();
    try { renderSide(); } catch (e) { console.warn("side rail", e); }
    try { renderListenCard(); } catch (e) { console.warn("listen card", e); }
    try { paintLoadMore(); } catch (e) {}
  };

  wireSpotlight();
  wireMagnet();
  wireSearch();
  window.LinkNestShell = { renderSide, renderListenCard, loadEarlier, listenersOf };
})();
