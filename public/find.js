/* ------------------------------------------------------------------
   LinkNest — searching what people actually said.

   The trie in ds.js finds PEOPLE by name. This file finds MESSAGES by
   their words, and it does it with an inverted index: a hash map whose
   key is a word and whose value is the list of messages that contain
   that word (a "posting list"). Looking up a word is then one hash
   lookup instead of a walk through the whole conversation.

   A second structure sits in front of it — a trie of every word that
   has been indexed — so that the word you are still typing can match
   everything beginning with it. Type "addr" and the trie hands back
   "address" and "addressed", and the hash map hands back their messages.

   Direct messages are stored encrypted, so the index is built from the
   plaintext that plainOf() has already decrypted and cached. Nothing
   decrypted here is ever written anywhere; the index lives in memory
   and dies with the tab.
   ------------------------------------------------------------------ */

(function () {
  "use strict";

  /* letters, digits and apostrophes — works for any alphabet, not just a-z */
  var WORDS = /[0-9A-Za-z\u00C0-\u024F\u0400-\u04FF\u0900-\u097F']+/g;

  function tokens(s) {
    var out = [], m = String(s || "").toLowerCase().match(WORDS), i;
    if (!m) return out;
    for (i = 0; i < m.length; i++) if (m[i].length > 1) out.push(m[i]);
    return out;
  }

  /* ---------- the index itself ---------- */

  function indexReset(key) {
    nest.wordIndex = new HashMap();   // word -> [message id, …]
    nest.wordTrie = new Trie();       // word prefixes, for live completion
    nest.indexed = new HashMap();     // message id -> true, so nothing is indexed twice
    nest.snippets = new HashMap();    // message id -> its plain text, for the result line
    nest.indexFor = key;
  }
  indexReset("");

  function indexOne(m, text) {
    if (!m || !m.id || nest.indexed.has(m.id)) return;
    nest.indexed.set(m.id, true);
    if (!text) return;
    nest.snippets.set(m.id, text);
    var seen = {};                              // a word counts once per message
    tokens(text).forEach(function (w) {
      if (seen[w]) return;
      seen[w] = 1;
      var post = nest.wordIndex.get(w);
      if (!post) {
        post = [];
        nest.wordIndex.set(w, post);
        nest.wordTrie.insert(w, { word: w });   // new word, so the trie learns it
      }
      post.push(m.id);
    });
  }

  var building = null;

  /* Walk the loaded conversation and index anything new. Yields to the
     browser every 40 messages so a long thread never freezes the page. */
  function buildIndex() {
    var key = nest.view.kind + ":" + nest.view.id;
    if (key !== nest.indexFor) indexReset(key);
    if (building) return building;
    building = (function () {
      var dm = nest.view.kind === "dm", other = nest.view.id, node = nest.msgList.head, n = 0;
      return (async function () {
        while (node) {
          var m = node.value;
          if (m && m.id && !nest.indexed.has(m.id)) {
            var text = "";
            if (dm) { try { text = (await plainOf(other, m)) || ""; } catch (e) { text = ""; } }
            else text = m.text || "";
            if (m.voice) text += " voice note";
            else if (m.media) text += " photo picture image";
            indexOne(m, text);
            if (++n % 40 === 0) await new Promise(function (r) { setTimeout(r, 0); });
          }
          node = node.next;
        }
      })();
    })();
    building.catch(function () {}).then(function () { building = null; });
    return building;
  }

  /* ---------- asking it a question ---------- */

  function searchMessages(q) {
    var terms = tokens(q), hits = null;
    if (!terms.length) return [];
    terms.forEach(function (t, i) {
      var ids = {};
      if (i === terms.length - 1) {
        /* the last word is the one still being typed, so match by prefix */
        nest.wordTrie.search(t).each(function (e) {
          (nest.wordIndex.get(e.word) || []).forEach(function (id) { ids[id] = 1; });
        });
      } else {
        (nest.wordIndex.get(t) || []).forEach(function (id) { ids[id] = 1; });
      }
      if (hits === null) { hits = ids; return; }
      var keep = {};                               // intersect: every word must be present
      Object.keys(hits).forEach(function (id) { if (ids[id]) keep[id] = 1; });
      hits = keep;
    });
    var out = [];
    Object.keys(hits || {}).forEach(function (id) {
      var node = nest.msgIndex.get(id);
      if (node) out.push(node.value);
    });
    out.sort(function (a, b) { return b.at - a.at; });   // newest first
    return out.slice(0, 40);
  }

  /* ---------- drawing the results ---------- */

  function panel() {
    var el = document.getElementById("findResults");
    if (!el) {
      var bar = document.getElementById("findBar");
      if (!bar) return null;
      el = document.createElement("div");
      el.className = "findres";
      el.id = "findResults";
      el.hidden = true;
      bar.parentNode.insertBefore(el, bar.nextSibling);
    }
    return el;
  }

  function mark(text, terms) {
    if (!terms.length) return esc(text);
    var pat = new RegExp("(" + terms.map(function (t) {
      return t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    }).join("|") + ")", "ig");
    var out = "", last = 0, m;
    while ((m = pat.exec(text))) {
      out += esc(text.slice(last, m.index)) + "<mark>" + esc(m[0]) + "</mark>";
      last = m.index + m[0].length;
      if (pat.lastIndex === m.index) pat.lastIndex++;
    }
    return out + esc(text.slice(last));
  }

  function snippet(id, terms) {
    var text = nest.snippets.get(id) || "";
    if (!text) return "<i>picture</i>";
    var low = text.toLowerCase(), at = -1;
    terms.forEach(function (t) {
      var i = low.indexOf(t);
      if (i > -1 && (at === -1 || i < at)) at = i;
    });
    if (at === -1) at = 0;
    var from = Math.max(0, at - 30), cut = text.slice(from, from + 150);
    if (from > 0) cut = "\u2026" + cut;
    if (from + 150 < text.length) cut += "\u2026";
    return mark(cut, terms);
  }

  function whenLabel(at) {
    var d = new Date(at);
    return dayOf(at) === dayOf(now())
      ? clock(at)
      : d.toLocaleDateString([], { month: "short", day: "numeric" }) + " \u00b7 " + clock(at);
  }

  var findT = null;

  async function runFind(q) {
    var el = panel();
    if (!el) return;
    var query = String(q || "").trim(), count = document.getElementById("findCount");
    if (!query) {
      el.hidden = true;
      el.innerHTML = "";
      if (count) count.textContent = "";
      return;
    }
    await buildIndex();
    var terms = tokens(query), hits = searchMessages(query);
    if (count) count.textContent = hits.length ? hits.length + (hits.length === 1 ? " result" : " results") : "no results";
    if (!hits.length) {
      el.innerHTML = '<div class="findempty">Nothing in this conversation matches \u201c' + esc(query) + "\u201d.</div>";
      el.hidden = false;
      return;
    }
    var html = "";
    hits.forEach(function (m) {
      html += '<button class="findrow" type="button" data-find="' + esc(m.id) + '">' +
        av(m.from, 28) +
        '<span class="fr-body"><span class="fr-top"><b>' +
        esc(m.from === nest.me ? "You" : nameOf(m.from)) + "</b>" +
        '<span class="fr-when">' + esc(whenLabel(m.at)) + "</span></span>" +
        '<span class="fr-snip">' + snippet(m.id, terms) + "</span></span></button>";
    });
    el.innerHTML = html;
    el.hidden = false;
  }

  function closeFind() {
    var el = document.getElementById("findResults");
    if (el) { el.hidden = true; el.innerHTML = ""; }
    var count = document.getElementById("findCount");
    if (count) count.textContent = "";
  }
  window.closeFind = closeFind;

  /* ---------- going to a result ---------- */

  async function jumpTo(id) {
    closeFind();
    var el = document.querySelector('[data-mid="' + id + '"]');
    if (!el) {
      /* older than the window the feed draws — widen it and try once more */
      nest.convWindow = Math.min(nest.convLimit || 300, (nest.convWindow || 200) + 200);
      nest.feedSig = null;
      await renderFeed();
      el = document.querySelector('[data-mid="' + id + '"]');
    }
    if (!el) return toast("That message is further back than this thread has loaded. Press Load earlier, then search again.");
    el.scrollIntoView({ block: "center", behavior: "smooth" });
    el.classList.remove("flash");
    void el.offsetWidth;                       // restart the animation
    el.classList.add("flash");
    setTimeout(function () { el.classList.remove("flash"); }, 1800);
  }

  /* ---------- wiring ---------- */

  function wire() {
    var box = document.getElementById("msgQ");
    if (!box) return;
    /* app.js filtered the feed in place from a linear scan. Replacing the
       element drops that listener so the index can answer instead. */
    var fresh = box.cloneNode(true);
    box.parentNode.replaceChild(fresh, box);
    fresh.addEventListener("input", function (e) {
      var v = e.target.value;
      clearTimeout(findT);
      findT = setTimeout(function () { runFind(v); }, 120);
    });
    fresh.addEventListener("keydown", function (e) {
      if (e.key === "Escape") { e.target.value = ""; closeFind(); }
      if (e.key === "Enter") {
        var first = document.querySelector("#findResults .findrow");
        if (first) { e.preventDefault(); jumpTo(first.dataset.find); }
      }
    });

    document.addEventListener("click", function (e) {
      var row = e.target.closest && e.target.closest("[data-find]");
      if (row) { e.preventDefault(); jumpTo(row.dataset.find); }
    });

    /* when the search bar is dismissed, the results go with it */
    var bar = document.getElementById("findBar");
    if (bar && window.MutationObserver) {
      new MutationObserver(function () { if (bar.hidden) closeFind(); })
        .observe(bar, { attributes: true, attributeFilter: ["hidden"] });
    }
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", wire);
  else wire();

  window.buildIndex = buildIndex;
  window.indexReset = indexReset;
  window.searchMessages = searchMessages;
})();
