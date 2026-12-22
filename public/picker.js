"use strict";
/* ============================================================
   LinkNest — the emoji picker.
   Every emoji Unicode defines, in the nine groups it defines,
   searchable by name, with skin tones and a row of recents.
   EMOJI_GROUPS comes from emoji.js.
   ============================================================ */

const TONES = ["", "\u{1F3FB}", "\u{1F3FC}", "\u{1F3FD}", "\u{1F3FE}", "\u{1F3FF}"];
const TONE_KEY = "linknest.skintone.v1";
const RECENT_KEY = "linknest.emojirecent.v1";

const emoPick = {
  open: false,
  group: 0,
  term: "",
  tone: 0,
  toneOpen: false,
  target: "box",     // "box" to type into the composer, or a message id to react with
  recent: [],
  built: false,
  rows: null         // every emoji flattened once, for searching
};

function pickLoad(){
  try { emoPick.tone = Number(localStorage.getItem(TONE_KEY) || 0) || 0; } catch (e) { emoPick.tone = 0; }
  if (emoPick.tone < 0 || emoPick.tone > 5) emoPick.tone = 0;
  try { emoPick.recent = JSON.parse(localStorage.getItem(RECENT_KEY) || "[]"); } catch (e) { emoPick.recent = []; }
  if (!Array.isArray(emoPick.recent)) emoPick.recent = [];
}
function pickRemember(ch){
  emoPick.recent = [ch].concat(emoPick.recent.filter(x => x !== ch)).slice(0, 36);
  try { localStorage.setItem(RECENT_KEY, JSON.stringify(emoPick.recent)); } catch (e) {}
}

/* the flat list is built once, the first time the picker opens */
function pickRows(){
  if (emoPick.rows) return emoPick.rows;
  const all = [];
  for (let g = 0; g < EMOJI_GROUPS.length; g++){
    const lines = EMOJI_GROUPS[g].e.split("\n");
    for (let i = 0; i < lines.length; i++){
      const line = lines[i];
      const sp = line.indexOf(" ");
      if (sp < 1) continue;
      const tab = line.indexOf("\t");
      const name = tab > -1 ? line.slice(sp + 1, tab) : line.slice(sp + 1);
      all.push({ c: line.slice(0, sp), n: name, t: tab > -1, g });
    }
  }
  emoPick.rows = all;
  return all;
}

/* a skin tone goes straight after the base character */
function toned(row){
  if (!row.t || !emoPick.tone) return row.c;
  return row.c + TONES[emoPick.tone];
}

function pickHtml(){
  const rows = pickRows();
  const term = emoPick.term.trim().toLowerCase();
  let head = '<div class="pkhead">' +
    '<label class="pkfind"><svg viewBox="0 0 24 24"><circle cx="11" cy="11" r="6.5"/><path d="m16 16 4 4"/></svg>' +
    '<input id="emoQ" placeholder="Search emoji" autocomplete="off" value="' + esc(emoPick.term) + '"></label>' +
    '<div class="pktones">';
  /* one swatch until you ask for the others, so the search field keeps its room */
  if (emoPick.toneOpen){
    for (let i = 0; i < TONES.length; i++){
      head += '<button type="button" class="pktone' + (i === emoPick.tone ? " on" : "") + '" data-tone="' + i + '" ' +
        'title="Skin tone" aria-label="Skin tone ' + (i || "default") + '">' + "\u{1F44D}" + TONES[i] + "</button>";
    }
  } else {
    head += '<button type="button" class="pktone on" id="toneOpen" title="Skin tone">' +
      "\u{1F44D}" + TONES[emoPick.tone] + "</button>";
  }
  head += "</div></div>";

  let tabs = "";
  if (!term){
    tabs = '<div class="pktabs">';
    if (emoPick.recent.length) tabs += '<button type="button" class="pktab' + (emoPick.group === -1 ? " on" : "") + '" data-grp="-1" title="Recent">\u{1F551}</button>';
    for (let g = 0; g < EMOJI_GROUPS.length; g++){
      tabs += '<button type="button" class="pktab' + (g === emoPick.group ? " on" : "") + '" data-grp="' + g + '" title="' +
        esc(EMOJI_GROUPS[g].full) + '">' + EMOJI_GROUPS[g].i + "</button>";
    }
    tabs += "</div>";
  }

  let body = "", label = "";
  if (term){
    const hits = [];
    for (let i = 0; i < rows.length && hits.length < 240; i++){
      if (rows[i].n.indexOf(term) > -1) hits.push(rows[i]);
    }
    label = hits.length ? hits.length + (hits.length === 1 ? " match" : " matches") : "";
    body = hits.length
      ? hits.map(r => cell(r)).join("")
      : '<p class="pkblank">Nothing called “' + esc(emoPick.term) + '”. Try a plainer word — “cat”, “heart”, “party”.</p>';
  } else if (emoPick.group === -1){
    label = "Recently used";
    body = emoPick.recent.map(c => '<button type="button" class="pkcell" data-emo="' + esc(c) + '" title="recent">' + c + "</button>").join("");
  } else {
    const g = EMOJI_GROUPS[emoPick.group];
    label = g.full;
    body = rows.filter(r => r.g === emoPick.group).map(r => cell(r)).join("");
  }

  return head + tabs + '<p class="pklabel">' + esc(label) + "</p>" +
    '<div class="pkgrid" id="pkGrid">' + body + "</div>";
}
function cell(r){
  const ch = toned(r);
  return '<button type="button" class="pkcell" data-emo="' + esc(ch) + '" title="' + esc(r.n) + '">' + ch + "</button>";
}

function paintPicker(keepFocus){
  const panel = $("emoPanel");
  panel.innerHTML = pickHtml();
  panel.hidden = !emoPick.open;
  if (emoPick.open && keepFocus){
    const q = $("emoQ");
    if (q){ q.focus(); q.setSelectionRange(q.value.length, q.value.length); }
  }
}

function openPicker(target){
  emoPick.target = target || "box";
  emoPick.open = true;
  emoPick.term = "";
  if (emoPick.group === -1 && !emoPick.recent.length) emoPick.group = 0;
  paintPicker(true);
  const q = $("emoQ");
  if (q) q.focus();
}
function closePicker(){
  if (!emoPick.open) return;
  emoPick.open = false;
  const panel = $("emoPanel");
  if (panel) panel.hidden = true;
}

/* what a chosen emoji does depends on what opened the picker */
function usePicked(ch){
  pickRemember(ch);
  if (emoPick.target === "box"){
    const box = $("box");
    const at = box.selectionStart === null ? box.value.length : box.selectionStart;
    box.value = box.value.slice(0, at) + ch + box.value.slice(box.selectionEnd === null ? at : box.selectionEnd);
    const put = at + ch.length;
    box.focus();
    try { box.setSelectionRange(put, put); } catch (e) {}
    /* Stay open. People pick several in a row when they are writing, and
       the panel is not repainted here on purpose: the grid keeps its
       scroll position and any search text, so the next one is where the
       eye already is. Escape, the emoji button, or a click outside all
       still close it. A reaction is a single choice, so that branch
       below closes as before. */
  } else {
    react(emoPick.target, ch);
    closePicker();
  }
}

document.addEventListener("click", (e) => {
  if (e.target.closest("#toneOpen")){ emoPick.toneOpen = true; paintPicker(false); return; }
  const tone = e.target.closest(".pktone");
  if (tone){
    emoPick.tone = Number(tone.dataset.tone) || 0;
    emoPick.toneOpen = false;
    try { localStorage.setItem(TONE_KEY, String(emoPick.tone)); } catch (err) {}
    paintPicker(true);
    return;
  }
  const tab = e.target.closest(".pktab");
  if (tab){ emoPick.group = Number(tab.dataset.grp); emoPick.term = ""; paintPicker(false); return; }
  const cellBtn = e.target.closest(".pkcell");
  if (cellBtn){ usePicked(cellBtn.dataset.emo); return; }
});

document.addEventListener("input", (e) => {
  if (e.target && e.target.id === "emoQ"){
    emoPick.term = e.target.value;
    const panel = $("emoPanel");
    /* only the list changes while typing, so the field keeps its cursor */
    const rowsHtml = pickHtml();
    panel.innerHTML = rowsHtml;
    const q = $("emoQ");
    if (q){ q.focus(); q.setSelectionRange(q.value.length, q.value.length); }
  }
});

document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && emoPick.open){ closePicker(); $("box").focus(); }
});

pickLoad();

/* app.js calls this; it never touches the state object directly, because a
   click handler there has a local named `pick` that would shadow it */
function togglePicker(target){
  if (emoPick.open) closePicker(); else openPicker(target);
}
