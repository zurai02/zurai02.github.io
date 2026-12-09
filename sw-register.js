'use strict';
/*
 * Service worker update flow.
 *
 * The build id lives in /version.json (the only thing to bump on deploy).
 * The worker is registered as /sw.js?v=<build>, so every new build is a new
 * URL: it skips Cloudflare's edge copy of /sw.js and the browser HTTP cache.
 * When the new worker takes over, the page reloads (right after load or while
 * the tab is hidden) or shows a small "Refresh" prompt (mid-visit).
 */
(() => {
  if (!('serviceWorker' in navigator)) return;

  const sw = navigator.serviceWorker;
  const loadedAt = Date.now();
  const hadController = !!sw.controller;
  let currentBuild = null;
  let lastCheck = 0;
  let updatePending = false;

  const getBuild = () =>
    fetch(`/version.json?t=${Date.now()}`, { cache: 'no-store' })
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => (d && d.build ? String(d.build) : null))
      .catch(() => null);

  const register = (build) =>
    sw.register(`/sw.js?v=${encodeURIComponent(build)}`, { updateViaCache: 'none' })
      .catch((e) => console.warn('[SW] failed:', e));

  const check = async () => {
    if (Date.now() - lastCheck < 60_000) return;
    lastCheck = Date.now();
    const build = await getBuild();
    if (!build || build === currentBuild) return;
    currentBuild = build;
    register(build);
  };

  const showPrompt = () => {
    if (document.getElementById('sw-update')) return;
    const bar = document.createElement('div');
    bar.id = 'sw-update';
    bar.setAttribute('role', 'status');
    bar.style.cssText = 'position:fixed;left:50%;bottom:20px;transform:translateX(-50%);z-index:99999;display:flex;gap:12px;align-items:center;padding:10px 14px;border-radius:12px;background:rgba(20,20,24,.92);color:#fff;font:500 14px/1.2 Inter,system-ui,sans-serif;box-shadow:0 8px 30px rgba(0,0,0,.35);backdrop-filter:blur(8px)';
    const text = document.createElement('span');
    text.textContent = 'A new version of the site is ready.';
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.textContent = 'Refresh';
    btn.style.cssText = 'all:unset;cursor:pointer;padding:6px 12px;border-radius:8px;background:#fff;color:#111;font-weight:600';
    btn.addEventListener('click', () => location.reload());
    bar.append(text, btn);
    document.body.appendChild(bar);
  };

  sw.addEventListener('controllerchange', () => {
    // First install on a fresh visit: nothing stale is running, no reload needed.
    if (!hadController || updatePending) return;
    updatePending = true;
    if (document.hidden || Date.now() - loadedAt < 15_000) location.reload();
    else showPrompt();
  });

  document.addEventListener('visibilitychange', () => {
    if (document.hidden && updatePending) location.reload();
    else if (!document.hidden) check();
  });

  window.addEventListener('load', check);
})();
