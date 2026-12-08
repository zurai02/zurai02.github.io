/* blog.js — latest posts for index.html (DOM-built, no innerHTML) */
(function () {
  'use strict';

  var BLOG_URL = 'https://zurai02.is-a.dev/blog';
  var SOURCES = [
    'https://zurai02.is-a.dev/blog/posts.json',
    '/blog/posts.json',
    'https://raw.githubusercontent.com/zurai02/blog/main/posts.json'
  ];

  function el(tag, attrs, children) {
    var node = document.createElement(tag);
    if (attrs) {
      Object.keys(attrs).forEach(function (k) {
        if (attrs[k] != null) node.setAttribute(k, attrs[k]);
      });
    }
    (children || []).forEach(function (c) {
      if (c == null || c === '') return;
      node.appendChild(typeof c === 'string' ? document.createTextNode(c) : c);
    });
    return node;
  }

  function safeUrl(url, fallback) {
    try {
      var u = new URL(String(url), window.location.href);
      return (u.protocol === 'https:' || u.protocol === 'http:') ? u.href : fallback;
    } catch (e) {
      return fallback;
    }
  }

  function renderBlogCard(post, defaultUrl) {
    var base = (defaultUrl || '').replace(/\/+$/, '');
    var link = safeUrl(post.link || (base + '/post.html?id=' + encodeURIComponent(post.id)), base);
    var excerpt = post.description || (post.content
      ? String(post.content).replace(/```[\s\S]*?```/g, '[code]').replace(/[#*_`~>\[\]]/g, '').replace(/\s+/g, ' ').trim().substring(0, 150) + '...'
      : '');

    var meta = el('div', { 'class': 'blog-meta' });
    if (post.date) meta.appendChild(el('span', null, [String(post.date)]));
    (Array.isArray(post.tags) ? post.tags : []).forEach(function (tag) {
      meta.appendChild(el('span', { 'class': 'tag' }, [String(tag)]));
    });
    meta.appendChild(el('span', { 'class': 'blog-read' }, ['Read \u2192']));

    return el('a', {
      href: link,
      target: '_blank',
      rel: 'noopener noreferrer',
      'class': 'blog-card',
      'data-magnetic': ''
    }, [
      el('h3', null, [String(post.title || 'Untitled Post')]),
      excerpt ? el('p', null, [String(excerpt)]) : null,
      meta
    ]);
  }

  function showPosts(container, posts) {
    container.replaceChildren.apply(container, posts.map(function (p) { return renderBlogCard(p, BLOG_URL); }));
    if (typeof window.initMagnetic === 'function') window.initMagnetic();
  }

  function showBlogFallback(container) {
    container.replaceChildren(el('div', { 'class': 'blog-error' }, [
      el('p', null, ['Unable to load blog posts directly.']),
      el('p', null, [el('a', { href: BLOG_URL, target: '_blank', rel: 'noopener noreferrer' }, ['Visit zurai02.is-a.dev/blog \u2192'])]),
      el('iframe', { src: BLOG_URL, 'class': 'blog-embed', title: 'zurai02 Blog', loading: 'lazy' })
    ]));
  }

  function fallbackHtmlFetch(container) {
    fetch(BLOG_URL, { mode: 'cors', headers: { Accept: 'text/html' } })
      .then(function (r) { if (!r.ok) throw new Error('Blog unavailable: HTTP ' + r.status); return r.text(); })
      .then(function (html) {
        var doc = new DOMParser().parseFromString(html, 'text/html');
        var posts = [];
        doc.querySelectorAll('.post-card, [class*="post-card"], article').forEach(function (card, idx) {
          if (idx >= 6) return;
          var title = card.querySelector('.post-card-title,h1,h2,h3,.title');
          var link = card.closest('a') || card.querySelector('a');
          var desc = card.querySelector('.post-card-excerpt,p,.excerpt');
          var date = card.querySelector('.post-card-date,time,.date');
          posts.push({
            title: title ? title.textContent.trim() : 'Blog Post',
            link: link ? link.getAttribute('href') : BLOG_URL,
            description: desc ? desc.textContent.trim().substring(0, 200) + '...' : '',
            date: date ? date.textContent.trim() : '',
            tags: Array.from(card.querySelectorAll('.tag')).map(function (t) { return t.textContent.trim(); }).filter(Boolean)
          });
        });
        if (posts.length) showPosts(container, posts); else showBlogFallback(container);
      })
      .catch(function (err) { console.warn('Blog HTML fetch failed:', err); showBlogFallback(container); });
  }

  function loadBlogPosts() {
    var container = document.getElementById('blog-container');
    if (!container) return;

    function trySource(index) {
      if (index >= SOURCES.length) { fallbackHtmlFetch(container); return; }
      var source = SOURCES[index];
      fetch(source, { mode: 'cors', headers: { Accept: 'application/json' } })
        .then(function (r) { if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); })
        .then(function (posts) {
          if (!Array.isArray(posts) || !posts.length) throw new Error('No posts found');
          posts = posts.filter(function (p) { return p && typeof p === 'object' && !p.draft; });
          posts.sort(function (a, b) { return new Date(b.date || 0) - new Date(a.date || 0); });
          showPosts(container, posts.slice(0, 6));
        })
        .catch(function (err) { console.warn('Blog source failed (' + source + '):', err); trySource(index + 1); });
    }
    trySource(0);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', loadBlogPosts);
  } else {
    loadBlogPosts();
  }
})();
