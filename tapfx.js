/**
 * tapfx.js — Tap/click burst particles for zurai02.is-a.dev
 * Time-based (same speed at 60/120/144 Hz), crisp on high-DPI screens,
 * additive glow, and fully idle when nothing is animating.
 */
(() => {
  const PALETTE = [
    [255, 107, 53],   // accent #ff6b35
    [255, 145, 77],
    [255, 190, 120],
    [255, 230, 190],  // hot core
  ];
  const COARSE   = matchMedia("(pointer: coarse)").matches;
  const REDUCED  = matchMedia("(prefers-reduced-motion: reduce)").matches;
  const SPARKS   = COARSE ? 14 : 20;   // round particles per tap
  const STREAKS  = COARSE ? 6 : 8;     // fast line sparks per tap
  const MAX_LIVE = 260;                // cap for rapid tapping
  const DRAG     = 4.2;                // velocity damping per second
  const GRAVITY  = 260;                // px/s²

  let canvas, ctx, dpr = 1;
  const parts = [];
  const rings = [];
  let running = false, lastTime = 0, layerOn = false;

  const rand = (a, b) => a + Math.random() * (b - a);
  const pick = arr => arr[(Math.random() * arr.length) | 0];
  const easeOut = t => 1 - Math.pow(1 - t, 3);
  const rgba = (c, a) => `rgba(${c[0]},${c[1]},${c[2]},${a.toFixed(3)})`;

  // ── Layer: shown only while something is animating ─────────────────────────
  function showLayer() {
    const w = innerWidth, h = innerHeight;
    dpr = Math.min(devicePixelRatio || 1, 2);
    if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    if (!layerOn) { canvas.style.display = "block"; layerOn = true; }
  }
  function hideLayer() {
    if (!layerOn) return;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    canvas.style.display = "none";
    layerOn = false;
  }

  // ── Spawn ─────────────────────────────────────────────────────────────────
  function spawnBurst(x, y) {
    showLayer();

    rings.push({ x, y, t: 0, dur: 0.55, r0: 4, r1: COARSE ? 46 : 56, w: 2 });
    if (!REDUCED) rings.push({ x, y, t: -0.06, dur: 0.7, r0: 2, r1: COARSE ? 70 : 84, w: 1 });
    rings.push({ x, y, t: 0, dur: 0.22, flash: true, r1: 22 });

    if (!REDUCED) {
      const room = Math.max(0, MAX_LIVE - parts.length);
      const nS = Math.min(SPARKS, room), nT = Math.min(STREAKS, room - nS);
      for (let i = 0; i < nS; i++) {
        const a = rand(0, Math.PI * 2), sp = rand(90, 380);
        parts.push({ x, y, vx: Math.cos(a) * sp, vy: Math.sin(a) * sp - 40,
          size: rand(1.4, 3.6), t: 0, life: rand(0.45, 0.85), c: pick(PALETTE), streak: false });
      }
      for (let i = 0; i < nT; i++) {
        const a = (i / nT) * Math.PI * 2 + rand(-0.25, 0.25), sp = rand(420, 640);
        parts.push({ x, y, vx: Math.cos(a) * sp, vy: Math.sin(a) * sp,
          size: rand(1, 1.6), t: 0, life: rand(0.22, 0.36), c: PALETTE[3], streak: true });
      }
    }

    if (!running) { running = true; lastTime = performance.now(); requestAnimationFrame(loop); }
  }

  // ── Draw ──────────────────────────────────────────────────────────────────
  function drawRing(r) {
    if (r.t < 0) return;
    const k = Math.min(r.t / r.dur, 1), e = easeOut(k);
    if (r.flash) {
      const rad = 4 + r.r1 * e;
      const g = ctx.createRadialGradient(r.x, r.y, 0, r.x, r.y, rad);
      g.addColorStop(0, rgba(PALETTE[3], 0.55 * (1 - k)));
      g.addColorStop(1, rgba(PALETTE[0], 0));
      ctx.fillStyle = g;
      ctx.beginPath(); ctx.arc(r.x, r.y, rad, 0, Math.PI * 2); ctx.fill();
      return;
    }
    ctx.beginPath();
    ctx.arc(r.x, r.y, r.r0 + (r.r1 - r.r0) * e, 0, Math.PI * 2);
    ctx.strokeStyle = rgba(PALETTE[0], 0.75 * (1 - k));
    ctx.lineWidth = r.w * (1 - k * 0.6);
    ctx.stroke();
  }

  function drawPart(p) {
    const k = p.t / p.life, a = Math.max(0, 1 - k);
    if (p.streak) {
      const len = 0.035; // seconds of motion shown as a tail
      ctx.beginPath();
      ctx.moveTo(p.x, p.y);
      ctx.lineTo(p.x - p.vx * len, p.y - p.vy * len);
      ctx.strokeStyle = rgba(p.c, a);
      ctx.lineWidth = p.size;
      ctx.lineCap = "round";
      ctx.stroke();
    } else {
      const s = p.size * (1 - k * 0.55);
      ctx.beginPath();
      ctx.arc(p.x, p.y, s * 2.4, 0, Math.PI * 2);           // soft halo
      ctx.fillStyle = rgba(p.c, a * 0.18);
      ctx.fill();
      ctx.beginPath();
      ctx.arc(p.x, p.y, s, 0, Math.PI * 2);                 // core
      ctx.fillStyle = rgba(p.c, a);
      ctx.fill();
    }
  }

  // ── Loop (time-based) ─────────────────────────────────────────────────────
  function loop(now) {
    if (!running) return;
    if (!parts.length && !rings.length) { hideLayer(); running = false; return; }
    requestAnimationFrame(loop);

    const dt = Math.min((now - lastTime) / 1000, 1 / 30);
    lastTime = now;
    const damp = Math.exp(-DRAG * dt);

    ctx.clearRect(0, 0, innerWidth, innerHeight);
    ctx.globalCompositeOperation = "lighter";

    for (let i = rings.length - 1; i >= 0; i--) {
      const r = rings[i];
      r.t += dt;
      drawRing(r);
      if (r.t >= r.dur) rings.splice(i, 1);
    }
    for (let i = parts.length - 1; i >= 0; i--) {
      const p = parts[i];
      p.t += dt;
      p.vx *= damp; p.vy = p.vy * damp + GRAVITY * dt;
      p.x += p.vx * dt; p.y += p.vy * dt;
      if (p.t >= p.life) { parts.splice(i, 1); continue; }
      drawPart(p);
    }
    ctx.globalCompositeOperation = "source-over";
  }

  // ── Setup ────────────────────────────────────────────────────────────────
  function setup() {
    canvas = document.createElement("canvas");
    canvas.id = "tap-canvas";
    canvas.setAttribute("aria-hidden", "true");
    canvas.style.cssText =
      "position:fixed;inset:0;width:100%;height:100%;pointer-events:none;z-index:9999;display:none;";
    document.body.appendChild(canvas);
    ctx = canvas.getContext("2d");

    window.addEventListener("pointerdown", e => {
      if (e.button > 0) return;            // ignore right/middle click
      spawnBurst(e.clientX, e.clientY);
    }, { passive: true });

    // Opening a link switches tabs mid-burst and the browser pauses the
    // animation. Clear it on the way out so coming back shows a clean page.
    const reset = () => { parts.length = 0; rings.length = 0; running = false; hideLayer(); };
    document.addEventListener("visibilitychange", () => { if (document.hidden) reset(); });
    window.addEventListener("pagehide", reset);
    window.addEventListener("pageshow", e => { if (e.persisted) reset(); });
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", setup);
  else setup();
})();
