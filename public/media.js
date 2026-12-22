"use strict";
/* ============================================================
   LinkNest — pictures and voice notes.

   Where the bytes live: an image is shrunk in the browser and kept
   in its own `media` document, and the message only carries that
   document's id. A room feed therefore stays small no matter how
   many pictures are in it, and each picture is fetched once, when
   it first scrolls into view.

   Direct threads: the picture is sealed with the same thread key as
   the text, so what is stored is ciphertext either way.
   ============================================================ */

const MAX_MEDIA_BYTES = 170000;   // before base64, which adds about a third
const MAX_EDGE = 1280;

nest.media = new HashMap();       // media id -> data url, once fetched
nest.mediaWait = new HashMap();   // media id -> true while it is being fetched

/* ---------- shrinking ---------- */
function canWebp(){
  if (nest.webpOk === undefined){
    const c = document.createElement("canvas");
    c.width = c.height = 1;
    nest.webpOk = c.toDataURL("image/webp").indexOf("data:image/webp") === 0;
  }
  return nest.webpOk;
}

/* draw the picture smaller and smaller until it fits the budget */
async function shrink(file, maxEdge, maxBytes){
  /* an animated GIF would lose its animation on a canvas, so a small
     one is kept exactly as it is */
  if (file.type === "image/gif" && file.size <= maxBytes * 2) return readAsUrl(file);

  let bmp;
  try { bmp = await createImageBitmap(file); }
  catch (e) { throw new Error("That file is not an image this browser can read"); }

  const type = canWebp() ? "image/webp" : "image/jpeg";
  let edge = maxEdge;
  for (let pass = 0; pass < 4; pass++){
    const scale = Math.min(1, edge / Math.max(bmp.width, bmp.height));
    const w = Math.max(1, Math.round(bmp.width * scale));
    const h = Math.max(1, Math.round(bmp.height * scale));
    const cv = document.createElement("canvas");
    cv.width = w; cv.height = h;
    const ctx = cv.getContext("2d");
    ctx.drawImage(bmp, 0, 0, w, h);
    for (let q = 0.82; q >= 0.4; q -= 0.12){
      const url = cv.toDataURL(type, q);
      if (url.length * 0.75 <= maxBytes){ bmp.close && bmp.close(); return { url, w, h }; }
    }
    edge = Math.round(edge * 0.7);
  }
  bmp.close && bmp.close();
  throw new Error("That picture will not compress small enough. Try a smaller one.");
}
function readAsUrl(file){
  return new Promise((ok, no) => {
    const r = new FileReader();
    r.onload = () => {
      const img = new Image();
      img.onload = () => ok({ url: r.result, w: img.naturalWidth, h: img.naturalHeight });
      img.onerror = () => ok({ url: r.result, w: 0, h: 0 });
      img.src = r.result;
    };
    r.onerror = () => no(new Error("Could not read that file"));
    r.readAsDataURL(file);
  });
}

/* ---------- sending a picture ---------- */
async function sendPicture(file){
  if (!nest.db || !nest.me) return;
  if (!can(nest.role, "send")) return toast("Your access level cannot post");
  if (!/^image\//.test(file.type || "")) return toast("Pictures only, for now");
  if (file.size > 25 * 1024 * 1024) return toast("That picture is enormous. Under 25 MB, please.");

  toast("Preparing the picture…");
  let shot;
  try { shot = await shrink(file, MAX_EDGE, MAX_MEDIA_BYTES); }
  catch (e) { return toast(e.message || "Could not prepare that picture"); }

  const dm = nest.view.kind === "dm";
  const doc = { by: nest.me, at: now() };
  if (dm){
    const env = await seal.lock(nest.view.id, shot.url);
    if (!env) return toast("This browser cannot encrypt, so the picture was not sent");
    doc.sealed = env;
    doc.members = [nest.me, nest.view.id];
  } else {
    doc.data = shot.url;
    doc.room = nest.view.id;
  }

  try {
    const ref = await nest.db.collection("media").add(doc);
    nest.media.set(ref.id, shot.url);          // no need to fetch back what we just made
    await sendNow(($("box").value || "").trim(), { media: ref.id, mw: shot.w, mh: shot.h });
    $("box").value = ""; $("box").style.height = "auto";
    nest.jump = true;
  } catch (e) {
    console.error("LinkNest could not store that picture:", e);
    toast("The picture did not send. Try again.");
  }
}

/* ---------- fetching one back ---------- */
async function loadMedia(id, otherId){
  if (!id || nest.media.has(id) || nest.mediaWait.has(id)) return;
  nest.mediaWait.set(id, true);
  try {
    const snap = await nest.db.doc("media/" + id).get();
    if (!snap.exists){ nest.media.set(id, ""); return; }
    const d = snap.data() || {};
    let url = d.data || "";
    if (!url && d.sealed) url = (await seal.unlock(otherId, d.sealed)) || "";
    nest.media.set(id, url);
    paintMediaSlots();
  } catch (e) {
    console.error("LinkNest could not fetch a picture:", e);
    nest.media.set(id, "");
  } finally {
    nest.mediaWait.remove(id);
  }
}

/* every empty picture frame on screen asks for its picture once */
function paintMediaSlots(){
  const other = nest.view.kind === "dm" ? nest.view.id : null;
  document.querySelectorAll("#feed [data-media]").forEach(slot => {
    const id = slot.dataset.media;
    const have = nest.media.get(id);
    if (have === undefined){ loadMedia(id, other); return; }
    if (slot.dataset.done === "1") return;
    slot.dataset.done = "1";
    slot.innerHTML = have
      ? '<img class="inlineimg" src="' + esc(have) + '" alt="shared picture" loading="lazy">'
      : '<span class="imggone">picture unavailable</span>';
  });
  paintVoiceSlots();
}

/* the markup the feed puts in place of a picture until it arrives */
function mediaSlot(m){
  if (m.voice) return voiceSlot(m);
  if (!m.media) return "";
  const w = Number(m.mw) || 0, h = Number(m.mh) || 0;
  const ratio = w && h ? ' style="aspect-ratio:' + w + "/" + h + '"' : "";
  return '<span class="imgslot" data-media="' + esc(m.media) + '"' + ratio + '><span class="imgload"></span></span>';
}

/* ---------- the full-size viewer ---------- */
function showBig(src){
  const dlg = $("bigDlg");
  $("bigImg").src = src;
  const get = $("bigGet");
  /* a page published as an artifact is not allowed to hand the viewer a
     file, so the save link is hidden there rather than left doing nothing.
     On your own domain it works as a normal download. */
  const hosted = typeof claude !== "undefined" && claude && typeof claude.use === "function";
  if (hosted) get.hidden = true; else { get.hidden = false; get.href = src; }
  dlg.showModal();
}

/* ---------- wiring ---------- */
document.addEventListener("click", (e) => {
  if (e.target.closest("#clipBtn")){ $("fileIn").click(); return; }
  const img = e.target.closest(".inlineimg");
  if (img){ showBig(img.getAttribute("src")); return; }
});

document.addEventListener("change", (e) => {
  if (e.target && e.target.id === "fileIn"){
    const f = e.target.files && e.target.files[0];
    e.target.value = "";
    if (f) sendPicture(f);
  }
});

/* paste a picture straight into the box */
document.addEventListener("paste", (e) => {
  const items = (e.clipboardData && e.clipboardData.items) || [];
  for (let i = 0; i < items.length; i++){
    if (items[i].type && items[i].type.indexOf("image/") === 0){
      const f = items[i].getAsFile();
      if (f){ e.preventDefault(); sendPicture(f); return; }
    }
  }
});

/* or drop one onto the conversation */
(function dropZone(){
  const chat = document.querySelector(".chat");
  if (!chat) return;
  let depth = 0;
  const show = (on) => chat.classList.toggle("dropping", on);
  chat.addEventListener("dragenter", (e) => { e.preventDefault(); depth++; show(true); });
  chat.addEventListener("dragover", (e) => { e.preventDefault(); });
  chat.addEventListener("dragleave", () => { depth = Math.max(0, depth - 1); if (!depth) show(false); });
  chat.addEventListener("drop", (e) => {
    e.preventDefault(); depth = 0; show(false);
    const f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
    if (f) sendPicture(f);
  });
})();

/* ============================================================
   Voice notes.
   Recorded with MediaRecorder as Opus where the browser has it, and
   kept the same way a picture is: its own `media` document, sealed in
   a direct thread, with the message holding only the id and the
   length. A low bitrate keeps 90 seconds well under the size a single
   document can hold.
   ============================================================ */
const VOICE_MAX_SECS = 90;
const VOICE_BITS = 20000;          // about 2.5 KB a second

const rec = { on: false, mr: null, chunks: [], started: 0, tick: null, stream: null, cancelled: false };

function voiceType(){
  const want = ["audio/webm;codecs=opus", "audio/webm", "audio/mp4", "audio/ogg;codecs=opus"];
  for (let i = 0; i < want.length; i++){
    if (window.MediaRecorder && MediaRecorder.isTypeSupported && MediaRecorder.isTypeSupported(want[i])) return want[i];
  }
  return "";
}

async function startRecording(){
  if (rec.on) return;
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia || !window.MediaRecorder)
    return toast("This browser cannot record audio");
  if (!nest.db || !nest.me) return;
  if (!can(nest.role, "send")) return toast("Your access level cannot post");

  let stream;
  try { stream = await navigator.mediaDevices.getUserMedia({ audio: true }); }
  catch (e) {
    return toast(e && e.name === "NotAllowedError"
      ? "Microphone access was refused. Allow it in your browser’s address bar."
      : "No microphone was found");
  }

  const type = voiceType();
  try { rec.mr = new MediaRecorder(stream, type ? { mimeType: type, audioBitsPerSecond: VOICE_BITS } : undefined); }
  catch (e) { stream.getTracks().forEach(t => t.stop()); return toast("This browser cannot record audio"); }

  rec.on = true; rec.chunks = []; rec.started = Date.now(); rec.stream = stream; rec.cancelled = false;
  rec.mr.ondataavailable = (e) => { if (e.data && e.data.size) rec.chunks.push(e.data); };
  rec.mr.onstop = () => finishRecording(type);
  rec.mr.start();

  paintRecorder();
  rec.tick = setInterval(() => {
    if (secsRecorded() >= VOICE_MAX_SECS) stopRecording();
    else paintRecorder();
  }, 200);
}
const secsRecorded = () => (Date.now() - rec.started) / 1000;

function stopRecording(){
  if (!rec.on || !rec.mr) return;
  try { rec.mr.stop(); } catch (e) {}
}
function cancelRecording(){
  if (!rec.on) return;
  rec.cancelled = true;
  stopRecording();
}

async function finishRecording(type){
  clearInterval(rec.tick);
  rec.on = false;
  if (rec.stream) rec.stream.getTracks().forEach(t => t.stop());
  rec.stream = null;
  const secs = Math.max(1, Math.round(secsRecorded()));
  const chunks = rec.chunks;
  rec.chunks = [];
  paintRecorder();
  if (rec.cancelled || !chunks.length) return;
  if (secs < 1) return toast("Too short to send");

  const blob = new Blob(chunks, { type: type || "audio/webm" });
  if (blob.size > 700000) return toast("That recording is too long to store. Keep it under a minute and a half.");

  let url;
  try { url = await new Promise((ok, no) => {
    const r = new FileReader();
    r.onload = () => ok(r.result);
    r.onerror = () => no(new Error("read failed"));
    r.readAsDataURL(blob);
  }); } catch (e) { return toast("Could not prepare that recording"); }

  const dm = nest.view.kind === "dm";
  const doc = { by: nest.me, at: now(), kind: "voice" };
  if (dm){
    const env = await seal.lock(nest.view.id, url);
    if (!env) return toast("This browser cannot encrypt, so the recording was not sent");
    doc.sealed = env;
    doc.members = [nest.me, nest.view.id];
  } else {
    doc.data = url;
    doc.room = nest.view.id;
  }
  try {
    const ref = await nest.db.collection("media").add(doc);
    nest.media.set(ref.id, url);
    nest.jump = true;
    await sendNow("", { voice: ref.id, secs });
  } catch (e) {
    console.error("LinkNest could not store that recording:", e);
    toast("The recording did not send. Try again.");
  }
}

/* the bar that replaces the composer while you are talking */
function paintRecorder(){
  const bar = $("recBar");
  if (!bar) return;
  bar.hidden = !rec.on;
  document.querySelector(".cwrap").style.display = rec.on ? "none" : "";
  if (!rec.on) return;
  const s = Math.floor(secsRecorded());
  const left = VOICE_MAX_SECS - s;
  bar.innerHTML = '<span class="recdot"></span>' +
    '<span class="rectime">' + clockSecs(s) + "</span>" +
    '<span class="recnote">' + (left <= 15 ? left + "s left" : "Recording — tap ✓ to send") + "</span>" +
    '<button type="button" class="btn q" id="recStop">Cancel</button>' +
    '<button type="button" class="btn" id="recSend">✓ Send</button>';
}
const clockSecs = (s) => Math.floor(s / 60) + ":" + String(Math.floor(s % 60)).padStart(2, "0");

/* ---------- playing one back ---------- */
function voiceSlot(m){
  const secs = Number(m.secs) || 0;
  return '<span class="voice" data-voice="' + esc(m.voice) + '">' +
    '<button type="button" class="vplay" aria-label="Play">▶</button>' +
    '<span class="vbar"><span class="vfill"></span></span>' +
    '<span class="vtime">' + clockSecs(secs) + "</span></span>";
}
function paintVoiceSlots(){
  const other = nest.view.kind === "dm" ? nest.view.id : null;
  document.querySelectorAll("#feed [data-voice]").forEach(slot => {
    const id = slot.dataset.voice;
    if (nest.media.get(id) === undefined) loadMedia(id, other);
  });
}

let playing = null;
function toggleVoice(slot){
  const id = slot.dataset.voice;
  const url = nest.media.get(id);
  if (!url) return toast(url === "" ? "That recording is not available" : "Still loading…");

  if (playing && playing.id === id){
    if (playing.audio.paused) playing.audio.play(); else playing.audio.pause();
    return;
  }
  if (playing){ playing.audio.pause(); markVoice(playing.slot, 0, false); }

  const audio = new Audio(url);
  playing = { id, audio, slot };
  audio.addEventListener("timeupdate", () => {
    const d = audio.duration && isFinite(audio.duration) ? audio.duration : 0;
    markVoice(slot, d ? audio.currentTime / d : 0, true);
    const t = slot.querySelector(".vtime");
    if (t) t.textContent = clockSecs(audio.currentTime);
  });
  audio.addEventListener("ended", () => { markVoice(slot, 0, false); playing = null; });
  audio.addEventListener("pause", () => markVoice(slot, null, false));
  audio.addEventListener("play", () => markVoice(slot, null, true));
  audio.play().catch(() => toast("Could not play that recording"));
}
function markVoice(slot, frac, on){
  if (!slot) return;
  const btn = slot.querySelector(".vplay");
  if (btn) btn.textContent = on ? "❚❚" : "▶";
  if (frac !== null){
    const fill = slot.querySelector(".vfill");
    if (fill) fill.style.width = Math.max(0, Math.min(1, frac)) * 100 + "%";
  }
}

document.addEventListener("click", (e) => {
  if (e.target.closest("#micBtn")){ startRecording(); return; }
  if (e.target.closest("#recSend")){ stopRecording(); return; }
  if (e.target.closest("#recStop")){ cancelRecording(); return; }
  const v = e.target.closest("[data-voice]");
  if (v){ toggleVoice(v); return; }
});
