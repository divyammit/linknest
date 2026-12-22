/* ===========================================================
   LinkNest intro — two hands of light reach, touch, and the
   contact scatters into the wordmark.
   =========================================================== */
(function intro(){
  const host = document.getElementById("splash");
  if (!host) return;
  const cv = document.getElementById("introCanvas");
  const ctx = cv.getContext("2d");
  let W = 0, H = 0, DPR = Math.min(2, window.devicePixelRatio || 1);
  const reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches;

  function size(){
    W = host.clientWidth; H = host.clientHeight;
    cv.width = Math.floor(W * DPR); cv.height = Math.floor(H * DPR);
    cv.style.width = W + "px"; cv.style.height = H + "px";
    ctx.setTransform(DPR, 0, 0, DPR, 0, 0);
  }
  size();

  /* sample any drawing into a grid of dots */
  function sample(draw, w, h, step){
    const off = document.createElement("canvas");
    off.width = w; off.height = h;
    const o = off.getContext("2d");
    draw(o, w, h);
    const px = o.getImageData(0, 0, w, h).data;
    const pts = [];
    for (let y = 0; y < h; y += step){
      for (let x = 0; x < w; x += step){
        if (px[(y * w + x) * 4 + 3] > 110) pts.push({ x, y });
      }
    }
    return pts;
  }

  const handGlyph = (ch) => (o, w, h) => {
    o.clearRect(0, 0, w, h);
    o.fillStyle = "#fff";
    o.textAlign = "center"; o.textBaseline = "middle";
    o.font = Math.floor(h * 0.82) + "px system-ui, 'Noto Color Emoji', 'Apple Color Emoji', sans-serif";
    o.fillText(ch, w / 2, h / 2);
  };

  const scale = Math.min(1, W / 1100);
  const handW = Math.round(330 * scale), handH = Math.round(330 * scale);
  const step = W < 620 ? 5 : 6;
  const left  = sample(handGlyph("\u{1F449}"), handW, handH, step);
  const right = sample(handGlyph("\u{1F448}"), handW, handH, step);

  const midY = H * 0.46;
  const gap = Math.round(9 * scale);          /* fingertips almost touching */
  const place = (pts, originX, originY) => pts.map(p => ({ x: p.x + originX, y: p.y + originY }));
  function box(pts){
    let a = 1e9, b = -1e9, c = 1e9, d = -1e9;
    pts.forEach(p => { if (p.x < a) a = p.x; if (p.x > b) b = p.x; if (p.y < c) c = p.y; if (p.y > d) d = p.y; });
    return { minX: a, maxX: b, minY: c, maxY: d };
  }
  const lb = box(left), rb = box(right);
  /* align on the real ink, not the glyph's padding, so the fingers meet */
  const leftHome  = place(left,  (W / 2 - gap) - lb.maxX, midY - (lb.minY + lb.maxY) / 2);
  const rightHome = place(right, (W / 2 + gap) - rb.minX, midY - (rb.minY + rb.maxY) / 2);

  /* wordmark targets */
  function wordTargets(){
    const w = Math.min(980, Math.round(W * 0.86)), h = Math.round(200 * scale) + 40;
    return place(sample((o, cw, chh) => {
      o.clearRect(0, 0, cw, chh);
      o.fillStyle = "#fff"; o.textAlign = "center"; o.textBaseline = "middle";
      const fs = Math.floor(Math.min(cw / 6.0, 150 * scale));
      o.font = '600 ' + fs + 'px "Instrument Serif", Georgia, serif';
      o.fillText("LinkNest", cw / 2, chh / 2);
    }, w, h, Math.max(4, step - 1)), (W - w) / 2, midY - h / 2);
  }

  const seeds = leftHome.concat(rightHome);
  const dots = seeds.map((p, i) => {
    const fromLeft = i < leftHome.length;
    return {
      x: p.x + (fromLeft ? -W * 0.55 : W * 0.55),
      y: p.y + (Math.random() - 0.5) * 26,
      hx: p.x, hy: p.y,                     /* hand position */
      tx: p.x, ty: p.y,                     /* current target */
      vx: 0, vy: 0,
      a: 0, want: 1,
      fromLeft,
      lag: 0.055 + Math.random() * 0.05,
      twinkle: Math.random() * 6.28
    };
  });

  let words = wordTargets();
  function assignWords(){
    /* keep the dots nearest each letter point, retire the rest */
    const used = new Array(dots.length).fill(false);
    words.forEach(w => {
      let best = -1, bd = 1e9;
      for (let i = 0; i < dots.length; i++){
        if (used[i]) continue;
        const d = (dots[i].hx - w.x) ** 2 + (dots[i].hy - w.y) ** 2;
        if (d < bd){ bd = d; best = i; }
      }
      if (best >= 0){ used[best] = true; dots[best].tx = w.x; dots[best].ty = w.y; dots[best].want = 1; dots[best].lag = 0.07 + Math.random() * 0.05; }
    });
    for (let i = 0; i < dots.length; i++){
      if (!used[i]){
        dots[i].want = 0;
        const dir = dots[i].fromLeft ? -1 : 1;
        dots[i].tx = dots[i].hx + dir * (60 + Math.random() * 180);
        dots[i].ty = dots[i].hy + (Math.random() - 0.5) * 220;
      }
    }
  }

  const T = { reach: 1500, touch: 1950, burst: 2620, settle: 4250, hold: 5050 };
  let t0 = performance.now(), done = false, flash = 0;

  function finish(){
    if (done) return;
    done = true;
    host.classList.add("gone");
    setTimeout(() => { host.remove(); document.body.classList.remove("intro-on"); }, 850);
    window.dispatchEvent(new Event("linknest:ready"));
  }

  if (reduce){
    host.querySelector(".intro-word").classList.add("show");
    setTimeout(finish, 900);
    return;
  }

  let phase = 0;
  function frame(now){
    const t = now - t0;
    ctx.clearRect(0, 0, W, H);

    if (phase === 0 && t > T.burst){ phase = 1; assignWords(); }

    const contactX = W / 2, contactY = midY;
    for (let i = 0; i < dots.length; i++){
      const d = dots[i];
      d.a += ((phase === 1 && !d.want ? 0 : 1) - d.a) * 0.07;
      /* at the moment of contact everything is nudged outward from the touch point */
      if (t > T.touch && t < T.burst){
        const dx = d.x - contactX, dy = d.y - contactY;
        const dist = Math.hypot(dx, dy) || 1;
        const push = Math.max(0, 1 - dist / (260 * scale)) * 2.6;
        d.vx += (dx / dist) * push; d.vy += (dy / dist) * push;
      }
      d.vx += (d.tx - d.x) * d.lag; d.vy += (d.ty - d.y) * d.lag;
      d.vx *= 0.78; d.vy *= 0.78;
      d.x += d.vx; d.y += d.vy;

      const near = t > T.reach && t < T.burst ? Math.max(0, 1 - Math.abs(d.x - contactX) / (140 * scale)) : 0;
      const tw = 0.72 + 0.28 * Math.sin(now / 420 + d.twinkle);
      const alpha = d.a * tw;
      if (alpha <= 0.02) continue;
      const r = (phase === 1 ? 1.75 : 1.6) * scale + near * 1.2;
      ctx.beginPath();
      ctx.fillStyle = near > 0.5
        ? "rgba(214,228,255," + alpha + ")"
        : (phase === 1 ? "rgba(233,238,247," + alpha + ")" : "rgba(214,226,244," + alpha + ")");
      ctx.arc(d.x, d.y, Math.max(0.7, r), 0, 6.2832);
      ctx.fill();
    }

    /* the spark where they meet */
    if (t > T.touch - 220 && t < T.settle){
      flash = Math.max(0, 1 - Math.abs(t - T.touch) / 520);
      if (flash > 0.01){
        const g = ctx.createRadialGradient(contactX, contactY, 0, contactX, contactY, 230 * scale);
        g.addColorStop(0, "rgba(186,208,255," + (0.5 * flash) + ")");
        g.addColorStop(0.45, "rgba(140,170,255," + (0.12 * flash) + ")");
        g.addColorStop(1, "rgba(10,13,20,0)");
        ctx.fillStyle = g;
        ctx.fillRect(contactX - 240 * scale, contactY - 240 * scale, 480 * scale, 480 * scale);
      }
    }

    if (t > T.settle && !host.querySelector(".intro-word").classList.contains("show")){
      host.querySelector(".intro-word").classList.add("show");
    }
    if (t > T.hold){ finish(); return; }
    requestAnimationFrame(frame);
  }
  requestAnimationFrame(frame);

  host.addEventListener("click", finish);
  window.addEventListener("keydown", (e) => { if (e.key === "Escape" || e.key === " ") finish(); }, { once: true });
  window.addEventListener("resize", () => { if (!done){ size(); words = wordTargets(); } });
})();
