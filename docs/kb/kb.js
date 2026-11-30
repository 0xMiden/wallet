(function () {
  'use strict';
  var d = document,
    root = d.documentElement,
    $ = function (s, el) {
      return (el || d).querySelector(s);
    };
  var $$ = function (s, el) {
    return Array.prototype.slice.call((el || d).querySelectorAll(s));
  };
  var mq = window.matchMedia('(prefers-reduced-motion: reduce)');
  var calm = function () {
    return mq.matches;
  };
  root.classList.replace('no-js', 'js');
  var chapters = $$('section.chapter'),
    baseTitle = d.title;
  var initialHash = location.hash.slice(1);
  if (!initialHash) root.classList.add('intro');

  function store(k, v) {
    try {
      if (v === undefined) return localStorage.getItem(k);
      if (v === null) localStorage.removeItem(k);
      else localStorage.setItem(k, v);
    } catch (e) {
      return null;
    }
  }
  function vt(fn, cls) {
    if (!d.startViewTransition || calm()) return fn();
    if (cls) root.classList.add(cls);
    var t = d.startViewTransition(fn);
    t.finished.then(
      function () {
        if (cls) root.classList.remove(cls);
      },
      function () {}
    );
  }

  // Theme: system, light, dark.
  var themes = ['system', 'light', 'dark'],
    themeBtn = $('[data-theme-btn]');
  function applyTheme(t) {
    if (t === 'system') root.removeAttribute('data-theme');
    else root.setAttribute('data-theme', t);
    if (themeBtn) themeBtn.setAttribute('aria-label', 'Theme: ' + t);
  }
  applyTheme(store('kb-theme') || 'system');
  if (themeBtn)
    themeBtn.addEventListener('click', function () {
      var next = themes[(themes.indexOf(store('kb-theme') || root.getAttribute('data-theme') || 'system') + 1) % 3];
      var r = themeBtn.getBoundingClientRect();
      root.style.setProperty('--rx', r.left + r.width / 2 + 'px');
      root.style.setProperty('--ry', r.top + r.height / 2 + 'px');
      vt(function () {
        applyTheme(next);
      }, 'theme-reveal');
      store('kb-theme', next === 'system' ? null : next);
    });

  // Toast.
  var toast = $('[data-toast]'),
    toastTimer;
  function say(msg) {
    toast.textContent = msg;
    toast.classList.add('on');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () {
      toast.classList.remove('on');
    }, 1600);
  }
  $$('[data-copy]').forEach(function (b) {
    b.addEventListener('click', function () {
      var url = location.href.split('#')[0].split('?')[0] + '#' + b.getAttribute('data-copy');
      (navigator.clipboard ? navigator.clipboard.writeText(url) : Promise.reject()).then(
        function () {
          say('Link copied');
        },
        function () {
          say(url);
        }
      );
    });
  });

  // Arrival: jump, focus the heading, then mark it.
  function sectionFor(id) {
    var el = id && d.getElementById(id);
    return el ? el.closest('section.chapter') || null : null;
  }
  function arrive(id, smooth) {
    var el = d.getElementById(id),
      sec = sectionFor(id);
    if (!el || !sec) return;
    var i = chapters.indexOf(sec);
    [sec, chapters[i - 1]].forEach(function (s) {
      if (s) s.classList.add('cv-off');
    });
    chapters.slice(0, i + 1).forEach(function (s) {
      s.classList.add('static', 'in');
    });
    if (el.id.indexOf('--') > 0) showStatus(el.id);
    heroOnScreen = false;
    setActive(sec);
    var behavior = smooth && !calm() ? 'smooth' : 'instant';
    el.scrollIntoView({ block: 'start', behavior: behavior });
    // Sections rendered on the way can change height; settle on the target once more.
    if (behavior === 'instant')
      requestAnimationFrame(function () {
        el.scrollIntoView({ block: 'start', behavior: 'instant' });
      });
    var h = el === sec ? $('h2', sec) : el.matches('h3,h2') ? el : $('h3', el) || $('h2', sec);
    if (h) {
      if (!h.hasAttribute('tabindex')) h.setAttribute('tabindex', '-1');
      h.focus({ preventScroll: true });
    }
    sec.classList.remove('arrived', 'settled');
    void sec.offsetWidth;
    sec.classList.add('arrived');
    setTimeout(
      function () {
        sec.classList.add('settled');
      },
      calm() ? 2000 : 1200
    );
  }
  function jump(id) {
    var sec = sectionFor(id),
      h = sec && $('h2', sec);
    if (!sec) return;
    if (h && d.startViewTransition && !calm()) h.style.viewTransitionName = 'kb-h2';
    vt(function () {
      history.pushState(null, '', '#' + id);
      arrive(id, false);
    });
    if (h)
      setTimeout(function () {
        h.style.viewTransitionName = '';
      }, 600);
  }
  d.addEventListener('click', function (e) {
    var a = e.target.closest && e.target.closest('a[href^="#"]');
    if (!a || e.metaKey || e.ctrlKey || e.shiftKey) return;
    var id = a.getAttribute('href').slice(1);
    if (a.hasAttribute('data-search-open')) {
      e.preventDefault();
      openSearch(a);
      return;
    }
    var dlg = a.closest('dialog');
    if (dlg) dlg.close();
    if (id === 'top' || !sectionFor(id)) return;
    e.preventDefault();
    jump(id);
  });
  window.addEventListener('hashchange', function () {
    arrive(location.hash.slice(1), true);
  });
  window.addEventListener('popstate', function () {
    var id = location.hash.slice(1);
    if (id) arrive(id, false);
  });

  // Active chapter: rail, header title, progress and hash. None while the hero is in view.
  var navLinks = $$('[data-nav]'),
    pill = $('[data-pill]'),
    pillLabel = $('[data-pill-label]');
  var railSub = d.createElement('ol'),
    heroOnScreen = false,
    scrolled = false,
    seen = new Map(),
    seq = 0,
    hashTimer,
    active;
  // Only a reader's own scroll rewrites the hash, never the arrival jump.
  ['wheel', 'touchmove', 'keydown'].forEach(function (t) {
    window.addEventListener(
      t,
      function () {
        scrolled = true;
      },
      { once: true, passive: true }
    );
  });
  railSub.className = 'rail-sub';
  function detach(el) {
    if (el.parentNode) el.parentNode.removeChild(el);
  }
  function clearActive() {
    active = null;
    navLinks.forEach(function (a) {
      a.removeAttribute('aria-current');
    });
    pillLabel.textContent = 'Contents';
    detach(railSub);
    d.documentElement.removeAttribute('data-part');
    $('.progress span').style.removeProperty('--p');
    d.title = baseTitle;
    clearTimeout(hashTimer);
  }
  function setActive(sec) {
    if (sec === active) return;
    active = sec;
    var id = sec.id,
      title = sec.getAttribute('data-title'),
      i = chapters.indexOf(sec);
    navLinks.forEach(function (a) {
      if (a.getAttribute('data-nav') === id) a.setAttribute('aria-current', 'true');
      else a.removeAttribute('aria-current');
    });
    var part = sec.className.match(/\bp(\d)\b/)[1];
    pillLabel.textContent = title;
    d.documentElement.setAttribute('data-part', part);
    $('.progress span').style.setProperty('--p', String((i + 1) / chapters.length));
    d.title = title + ' · ' + baseTitle;
    railSub.innerHTML = '';
    $$('.body > h3', sec).forEach(function (h) {
      var li = d.createElement('li'),
        a = d.createElement('a');
      a.href = '#' + h.id;
      a.textContent = h.textContent;
      li.appendChild(a);
      railSub.appendChild(li);
    });
    var railLink = $('.rail [data-nav="' + id + '"]');
    if (railLink && railSub.children.length) railLink.parentNode.appendChild(railSub);
    else detach(railSub);
    if (scrolled) {
      clearTimeout(hashTimer);
      hashTimer = setTimeout(function () {
        if (sectionFor(location.hash.slice(1)) !== sec) history.replaceState(null, '', '#' + id);
      }, 300);
    }
  }
  if ('IntersectionObserver' in window) {
    var io = new IntersectionObserver(
      function (es) {
        es.forEach(function (e) {
          // Kept while the hero is current, so leaving the hero can mark the chapter already in the band.
          seen.set(e.target, e.isIntersecting ? ++seq : 0);
          if (e.isIntersecting && !heroOnScreen) setActive(e.target);
        });
      },
      { rootMargin: '-35% 0px -60% 0px' }
    );
    chapters.forEach(function (s) {
      io.observe(s);
    });
    var reveal = new IntersectionObserver(
      function (es) {
        es.forEach(function (e) {
          if (e.isIntersecting) {
            e.target.classList.add('in');
            reveal.unobserve(e.target);
          }
        });
      },
      { rootMargin: '0px 0px -10% 0px' }
    );
    chapters.forEach(function (s) {
      reveal.observe(s);
    });
    var drawer = new IntersectionObserver(
      function (es) {
        es.forEach(function (e) {
          if (e.isIntersecting) {
            e.target.classList.add('drawn');
            drawer.unobserve(e.target);
          }
        });
      },
      { rootMargin: '0px 0px -15% 0px' }
    );
    $$('.plate').forEach(function (pl) {
      drawer.observe(pl);
    });
    root.classList.add('draw');
    var hero = $('.hero');
    var pauseHero = function () {
      hero.classList.toggle('paused', !heroOnScreen || d.hidden);
    };
    new IntersectionObserver(
      function (es) {
        heroOnScreen = es[0].isIntersecting;
        if (heroOnScreen) clearActive();
        else {
          var last = null;
          seen.forEach(function (n, s) {
            if (n && (!last || n > seen.get(last))) last = s;
          });
          if (last) setActive(last);
        }
        pauseHero();
      },
      { rootMargin: '-35% 0px -60% 0px' }
    ).observe(hero);
    d.addEventListener('visibilitychange', pauseHero);
  }

  // Contents sheet.
  var sheet = $('[data-sheet]');
  function modal(dlg, opener) {
    if (!dlg.kbBound) {
      dlg.kbBound = true;
      dlg.addEventListener('close', function () {
        var o = dlg.kbOpener,
          a = d.activeElement;
        dlg.kbOpener = null;
        // A link inside the dialog has already focused its destination; leave it there.
        if (o && d.contains(o) && (!a || a === d.body || dlg.contains(a))) o.focus({ preventScroll: true });
      });
      dlg.addEventListener('click', function (e) {
        if (e.target === dlg) dlg.close();
      });
    }
    dlg.kbOpener = opener;
    dlg.showModal();
  }
  pill.addEventListener('click', function () {
    modal(sheet, pill);
  });
  $('[data-close]', sheet).addEventListener('click', function () {
    sheet.close();
  });

  // Search.
  var pal = $('[data-palette]'),
    q = $('[data-q]'),
    list = $('[data-results]'),
    empty = $('[data-empty]');
  var index = null,
    results = [],
    sel = 0;
  var SYN = {
    seed: 'recovery',
    words: 'recovery',
    backup: 'recovery',
    stuck: 'pending',
    gas: 'fees',
    refund: 'take back',
    cancel: 'take back',
    scam: 'staying safe',
    usdc: 'usdcx',
    eth: 'bridges',
    who: 'privacy'
  };
  function tokens(s) {
    return s.toLowerCase().match(/[a-z0-9]+/g) || [];
  }
  var SKIP = '[aria-hidden="true"], [hidden], svg, .js-skip-index';
  // Text nodes joined by a space, so adjacent elements never run together.
  function readable(el) {
    var out = [],
      w = d.createTreeWalker(el, NodeFilter.SHOW_TEXT, null),
      n;
    while ((n = w.nextNode())) if (!n.parentNode.closest(SKIP)) out.push(n.nodeValue);
    return out
      .join(' ')
      .replace(/\s+/g, ' ')
      .replace(/ ([.,;:])/g, '$1')
      .trim();
  }
  function build() {
    index = [];
    chapters.forEach(function (s) {
      var k = $('.kicker', s).textContent,
        t = s.getAttribute('data-title');
      var add = function (text, w, anchor, title) {
        index.push({ id: anchor || s.id, kicker: k, title: title || t, text: text, w: w, tok: tokens(text) });
      };
      add(t, 10);
      add(s.getAttribute('data-keywords'), 6);
      $$('h3', s).forEach(function (h) {
        var id = h.id || (h.closest('[id]') || s).id;
        // A result that opens a subsection is named after it, not after the chapter again.
        add(h.textContent, 4, id, id === s.id ? '' : h.textContent);
      });
      add(readable($('.lede p:last-child', s)), 2);
      $$('.body p, .body li', s).forEach(function (p) {
        if (p.closest(SKIP)) return;
        var t = readable(p);
        if (t) add(t, 1);
      });
    });
  }
  function near(a, b) {
    var la = a.length,
      lb = b.length,
      i = 0,
      j = 0,
      n = 0;
    if (Math.abs(la - lb) > 1) return false;
    while (i < la && j < lb) {
      if (a[i] === b[j]) {
        i++;
        j++;
        continue;
      }
      if (++n > 1) return false;
      if (la > lb) i++;
      else if (lb > la) j++;
      else {
        i++;
        j++;
      }
    }
    return n + (la - i) + (lb - j) <= 1;
  }
  function search(str) {
    if (!index) build();
    var qt = [],
      exact = {};
    tokens(str).forEach(function (t) {
      qt.push(t);
      // Synonym words match whole words only, so "back" does not pull in "backup".
      if (SYN[t])
        tokens(SYN[t]).forEach(function (s) {
          if (qt.indexOf(s) < 0) qt.push(s);
          exact[s] = 1;
        });
    });
    if (/who sees|who can see/.test(str.toLowerCase())) qt.push('privacy');
    var score = {};
    index.forEach(function (e) {
      var hit = 0;
      qt.forEach(function (t) {
        if (
          e.tok.some(function (w) {
            return exact[t] ? w === t : w.indexOf(t) === 0 || (t.length >= 4 && near(w, t));
          })
        )
          hit++;
      });
      if (!hit) return;
      var cur = score[e.id] || (score[e.id] = { e: e, s: 0, snip: '' });
      cur.s += hit * e.w;
      if (!cur.snip && e.w <= 4) cur.snip = e.text;
    });
    return Object.keys(score)
      .map(function (k) {
        return score[k];
      })
      .sort(function (a, b) {
        return b.s - a.s;
      })
      .slice(0, 8)
      .map(function (r) {
        return { id: r.e.id, kicker: r.e.kicker, title: r.e.title, snip: r.snip, q: qt };
      });
  }
  function esc(s) {
    return s.replace(/[&<>"]/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c];
    });
  }
  function mark(s, qt) {
    var out = esc(s.length > 140 ? s.slice(0, 140) + '...' : s);
    qt.forEach(function (t) {
      if (t.length > 1)
        out = out.replace(new RegExp('\\b(' + t.replace(/[^a-z0-9]/g, '') + '[a-z0-9]*)', 'gi'), '<mark>$1</mark>');
    });
    return out;
  }
  function render() {
    var v = q.value.trim();
    results = v ? search(v) : [];
    sel = 0;
    empty.hidden = !!results.length;
    list.innerHTML = results
      .map(function (r, i) {
        return (
          '<li role="option" id="kb-r' +
          i +
          '" aria-selected="' +
          (i === sel) +
          '"><p class="kicker">' +
          esc(r.kicker) +
          '</p><b>' +
          esc(r.title) +
          '</b><span>' +
          mark(r.snip, r.q) +
          '</span></li>'
        );
      })
      .join('');
    if (results.length) q.setAttribute('aria-activedescendant', 'kb-r0');
    else q.removeAttribute('aria-activedescendant');
  }
  function choose(i) {
    var r = results[i];
    if (!r) return;
    pal.close();
    jump(r.id);
  }
  function move(n) {
    if (!results.length) return;
    sel = (sel + n + results.length) % results.length;
    $$('li', list).forEach(function (li, i) {
      li.setAttribute('aria-selected', String(i === sel));
    });
    q.setAttribute('aria-activedescendant', 'kb-r' + sel);
    $('#kb-r' + sel).scrollIntoView({ block: 'nearest' });
  }
  function openSearch(opener, value) {
    if (pal.open) return;
    q.value = value || '';
    render();
    modal(pal, opener || d.activeElement);
    q.focus();
  }
  q.addEventListener('input', function () {
    if (q.value.length > 80) q.value = q.value.slice(0, 80);
    render();
  });
  q.addEventListener('keydown', function (e) {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      move(1);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      move(-1);
    } else if (e.key === 'Enter') {
      e.preventDefault();
      choose(sel);
    } else if (e.key === 'Escape') {
      // A search input eats the first Escape to clear itself; close in one press.
      e.preventDefault();
      pal.close();
    }
  });
  list.addEventListener('click', function (e) {
    var li = e.target.closest('li');
    if (li) choose($$('li', list).indexOf(li));
  });
  d.addEventListener('keydown', function (e) {
    var typing = /INPUT|TEXTAREA|SELECT/.test(d.activeElement.tagName);
    if ((e.key === '/' && !typing) || (e.key.toLowerCase() === 'k' && (e.metaKey || e.ctrlKey))) {
      e.preventDefault();
      openSearch();
    }
  });
  (
    window.requestIdleCallback ||
    function (f) {
      return setTimeout(f, 200);
    }
  )(build);
  var qp = new URLSearchParams(location.search).get('q');
  if (qp) openSearch(null, qp.slice(0, 80));

  // Stepper engine: the <ol> is the source; JS shows one caption at a time.
  $$('[data-stepper]').forEach(function (fig) {
    var items = $$('.kb-steps li', fig),
      at = 0;
    $('.kb-steps', fig).setAttribute('aria-live', 'polite');
    var ctl = d.createElement('div');
    ctl.className = 'step-ctl';
    ctl.innerHTML =
      '<button type="button" class="btn" data-b>Previous</button><span class="count"></span>' +
      '<button type="button" class="btn" data-n>Next</button><button type="button" class="linkbtn" data-all>Show all steps</button>';
    $('figcaption', fig).appendChild(ctl);
    function go(i) {
      at = Math.max(0, Math.min(items.length - 1, i));
      fig.setAttribute('data-at', String(at));
      items.forEach(function (li, j) {
        li.classList.toggle('on', j === at);
      });
      $('.count', ctl).textContent = 'Step ' + (at + 1) + ' of ' + items.length;
      $('[data-b]', ctl).disabled = at === 0;
      $('[data-n]', ctl).disabled = at === items.length - 1;
    }
    function stepping(on) {
      fig.classList.toggle('stepping', on);
      $('[data-all]', ctl).textContent = on ? 'Show all steps' : 'Step through';
      if (!on) fig.setAttribute('data-at', String(items.length - 1));
      else go(at);
    }
    ctl.addEventListener('click', function (e) {
      var b = e.target.closest('button');
      if (!b) return;
      if (b.hasAttribute('data-all')) return stepping(!fig.classList.contains('stepping'));
      if (!fig.classList.contains('stepping')) stepping(true);
      go(b.hasAttribute('data-n') ? at + 1 : at - 1);
    });
    fig.addEventListener('keydown', function (e) {
      if (e.key === 'ArrowRight') go(at + 1);
      else if (e.key === 'ArrowLeft') go(at - 1);
    });
    if (calm()) stepping(false);
    else stepping(true);
  });

  // Status picker with sub-anchors.
  var picker = $('[data-picker]');
  function showStatus(id) {
    if (!picker) return;
    var el = d.getElementById(id),
      st = el && el.closest('.status');
    if (st) id = st.id;
    picker.classList.add('picking');
    $$('.status', picker).forEach(function (s) {
      s.classList.toggle('on', s.id === id);
    });
    $$('.chip', picker).forEach(function (c) {
      if (c.getAttribute('href') === '#' + id) c.setAttribute('aria-current', 'true');
      else c.removeAttribute('aria-current');
    });
  }
  if (picker)
    picker.addEventListener(
      'click',
      function (e) {
        var a = e.target.closest('.chip');
        if (!a) return;
        e.preventDefault();
        e.stopPropagation();
        var id = a.getAttribute('href').slice(1);
        showStatus(id);
        history.replaceState(null, '', '#' + id);
      },
      true
    );

  // Privacy lens.
  var lens = $('[data-lens]');
  if (lens) {
    var ANY = [
        ['Account ID', 1],
        ['Sender', 1],
        ['That it happened', 1]
      ],
      DET = [['Some or all details', 1]];
    var common = {
      'Validators (three today)': [
        [
          'Private details (each validator can read what you submit; the stored copy is encrypted so that two of them together can open it)',
          1
        ]
      ],
      'Guardian company': [['Account and payments (assume so)', 1]],
      'Proving service (on by default)': DET
    };
    var S = [
      {
        sum: 'Private send: your account ID, the sender and that it happened are public. The amount stays off the public chain and the recipient reads it. Validators, your Guardian, the proving service and private-note delivery see some or all details.',
        rows: {
          'Anyone (public chain)': ANY.concat([
            ['Fee', 1],
            ['Amount: hidden unless either account is public', 0]
          ]),
          Recipient: [
            ['Amount', 1],
            ['Contents', 1]
          ],
          'Private-note delivery': DET
        }
      },
      {
        sum: 'Public send: anyone sees the token, amount and recipient address, as well as your account ID, the sender and that it happened.',
        rows: {
          'Anyone (public chain)': ANY.concat([
            ['Token', 1],
            ['Amount', 1],
            ['Recipient address', 1]
          ]),
          Recipient: [
            ['Amount', 1],
            ['Contents', 1]
          ]
        }
      },
      {
        sum: 'Swap: the order is public on Miden, with your account ID, the tokens and the amounts. The trading service sees the tokens, amounts and addresses it processes.',
        rows: {
          'Anyone (public chain)': ANY.concat([
            ['Tokens', 1],
            ['Amounts', 1]
          ]),
          'Trading service': [
            ['Tokens', 1],
            ['Amounts', 1],
            ['Addresses', 1]
          ]
        }
      },
      {
        remote: 'bridge withdrawals',
        sum: 'Bridge: the services see the tokens, amounts and addresses. Anyone may see the destination address and amount, and activity on the other network may be public too.',
        rows: {
          'Anyone (public chain)': ANY.concat([
            ['Destination address', 1],
            ['Amount', 1]
          ]),
          'Bridge services': [
            ['Tokens', 1],
            ['Amounts', 1],
            ['Addresses', 1]
          ]
        }
      },
      {
        remote: 'Earn deposits',
        sum: 'Earn: the deposit amount and your Miden account are public. The provider receives details of your Earn activity, and your address and amounts show on the other network.',
        rows: {
          'Anyone (public chain)': ANY.concat([['Deposit amount', 1]]),
          'Earn provider': [
            ['Earn activity', 1],
            ['Ethereum address', 1],
            ['Amounts', 1]
          ]
        }
      }
    ];
    S.forEach(function (sc) {
      Object.keys(common).forEach(function (k) {
        sc.rows[k] = common[k];
      });
    });
    var eye = $('[data-eye]').innerHTML,
      off = $('[data-eyeoff]').innerHTML,
      rowsEl = $('[data-rows]', lens),
      sum = $('[data-summary]', lens),
      narrow = window.matchMedia && window.matchMedia('(max-width: 559px)');
    var proveBtn = $('[data-prove]', lens),
      proveNote = $('[data-prove-note]', lens),
      cur = 0;
    var ORDER = [
      'Recipient',
      'Validators (three today)',
      'Guardian company',
      'Private-note delivery',
      'Proving service (on by default)',
      'Connected apps',
      "Bread Assistant's AI service",
      'Earn provider',
      'Services',
      'Anyone (public chain)'
    ];
    function draw() {
      var sc = S[cur],
        local = proveBtn.getAttribute('aria-pressed') === 'true',
        seen = 0;
      rowsEl.innerHTML = ORDER.map(function (p) {
        if (p !== 'Services') return p;
        return sc.rows['Trading service']
          ? 'Trading service'
          : sc.rows['Bridge services']
            ? 'Bridge services'
            : 'Swap and bridge services';
      })
        .map(function (p) {
          // A party with no items in this scenario reads as not involved; nothing else is inferred.
          if (!sc.rows[p])
            return '<div class="lrow none"><b>' + p + '</b><p class="lnone">Not involved in this scenario</p></div>';
          var prover = local && /Proving/.test(p),
            muted = prover && !sc.remote;
          if (!muted) seen++;
          var cap = narrow && narrow.matches && sc.rows[p].length > 3 ? 3 : 99;
          var chips = sc.rows[p]
            .map(function (f, i) {
              return (
                (i === cap
                  ? '<button type="button" class="more" aria-expanded="false">+' +
                    (sc.rows[p].length - cap) +
                    ' more</button>'
                  : '') +
                '<span class="fchip ' +
                (f[1] ? 'pub' : 'priv') +
                '"' +
                (i >= cap ? ' hidden' : '') +
                '>' +
                (f[1] ? eye + 'Sees: ' : off) +
                f[0] +
                '</span>'
              );
            })
            .join('');
          return (
            '<div class="lrow' +
            (muted ? ' muted' : '') +
            (local && /Validators|Guardian/.test(p) ? ' pulse' : '') +
            '"><b>' +
            p +
            (muted ? ' (off: proving on your device)' : prover ? ' (still used for ' + sc.remote + ')' : '') +
            '</b><div class="fchips">' +
            chips +
            '</div></div>'
          );
        })
        .join('');
      $$('.fchip', rowsEl).forEach(function (c) {
        c.classList.add('flip');
        requestAnimationFrame(function () {
          requestAnimationFrame(function () {
            c.classList.remove('flip');
          });
        });
      });
      sum.textContent = sc.sum + ' ' + seen + ' parties can see details.';
      proveNote.hidden = !local;
    }
    // Phones show three items per party; the rest expand in place.
    rowsEl.addEventListener('click', function (e) {
      var b = e.target.closest('.more');
      if (!b) return;
      $$('.fchip[hidden]', b.parentNode).forEach(function (c) {
        c.hidden = false;
      });
      b.setAttribute('aria-expanded', 'true');
      b.hidden = true;
      var row = b.closest('.lrow');
      row.setAttribute('tabindex', '-1');
      row.focus();
    });
    $$('input[name="lens"]', lens).forEach(function (r) {
      r.addEventListener('change', function () {
        cur = +r.value;
        draw();
      });
    });
    proveBtn.addEventListener('click', function () {
      proveBtn.setAttribute('aria-pressed', String(proveBtn.getAttribute('aria-pressed') !== 'true'));
      draw();
    });
    draw();
  }

  // Address checksum (bech32m).
  var addr = $('[data-address]');
  if (addr) {
    var CS = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l',
      sumEl = $('.addr-sum', addr),
      bodyEl = $('.addr-body', addr),
      stat = $('[data-status]', addr),
      orig = bodyEl.textContent;
    var valid = function (s) {
      var G = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3],
        c = 1,
        hrp = s.slice(0, s.lastIndexOf('1')),
        v = [];
      for (var i = 0; i < hrp.length; i++) v.push(hrp.charCodeAt(i) >> 5);
      v.push(0);
      for (i = 0; i < hrp.length; i++) v.push(hrp.charCodeAt(i) & 31);
      for (i = hrp.length + 1; i < s.length; i++) v.push(CS.indexOf(s[i]));
      v.forEach(function (x) {
        var b = c >>> 25;
        c = ((c & 0x1ffffff) << 5) ^ x;
        for (var k = 0; k < 5; k++) if ((b >> k) & 1) c ^= G[k];
      });
      return c === 0x2bc830a3;
    };
    $('[data-flip]', addr).addEventListener('click', function (e) {
      var changed = bodyEl.textContent !== orig;
      if (changed) bodyEl.textContent = orig;
      else {
        // The changed character gets its own span so it can flip; the text stays the plain address.
        var i = 7,
          fl = d.createElement('span');
        fl.className = 'fl';
        fl.textContent = orig[i] === 'q' ? 'p' : 'q';
        bodyEl.textContent = orig.slice(0, i);
        bodyEl.append(fl, orig.slice(i + 1));
      }
      var ok = valid('mm1' + bodyEl.textContent + sumEl.textContent);
      sumEl.classList.toggle('bad', !ok);
      stat.classList.toggle('bad', !ok);
      stat.classList.toggle('ok', ok);
      stat.textContent = ok ? 'Checksum matches' : 'Checksum does not match: typing mistake caught';
      e.target.textContent = ok ? 'Change one character' : 'Restore address';
    });
  }

  // Two keys.
  var keys = $('[data-keys]');
  if (keys) {
    var pay = $('[data-pay]', keys),
      down = $('[data-down]', keys),
      needs = $('[data-switch-needs]');
    var upd = function () {
      var own = $('[data-key="own"]', keys).getAttribute('aria-pressed') === 'true',
        g = $('[data-key="guardian"]', keys).getAttribute('aria-pressed') === 'true',
        dn = down.getAttribute('aria-pressed') === 'true';
      keys.classList.toggle('down', dn);
      $('[data-key="guardian"]', keys).disabled = dn;
      keys.classList.toggle('open', own && g && !dn);
      keys.classList.toggle('k-own', own);
      keys.classList.toggle('k-grd', g && !dn);
      pay.textContent = dn
        ? 'Guardian is down: payments stop, even accepting money sent to you. Switching needs the list below.'
        : own && g
          ? 'Both approved: the payment can go ahead.'
          : "A payment needs both your key and the Guardian's approval.";
      if (needs) needs.classList.toggle('lit', dn);
    };
    $$('button', keys).forEach(function (b) {
      b.addEventListener('click', function () {
        b.setAttribute('aria-pressed', String(b.getAttribute('aria-pressed') !== 'true'));
        upd();
      });
    });
  }

  // Delegate proving split.
  var split = $('[data-split]');
  if (split) {
    var del = $('[data-delegate]', split),
      cap = $('[data-split-cap]', split),
      slow = $('[data-slow]', split);
    var put = function () {
      var on = del.getAttribute('aria-pressed') === 'true';
      split.classList.toggle('remote', on);
      slow.hidden = on;
      cap.textContent = on
        ? 'On: an online service makes each proof, so private details leave your device. Your keys stay on your device.'
        : 'Off: Bread proves on your device, which is slower. Turning it off does not hide payments from your Guardian, the validators or private-note delivery.';
    };
    del.addEventListener('click', function () {
      del.setAttribute('aria-pressed', String(del.getAttribute('aria-pressed') !== 'true'));
      put();
    });
    put();
  }

  // Redaction demo: "Send to the assistant" wipes a bar over each sensitive token.
  var red = $('[data-redact]');
  if (red) {
    red.classList.add('anim');
    var parts = $$('[data-r]', red),
      redOrig = parts.map(function (p) {
        return p.textContent;
      }),
      labels = ['<AMT_1>', '<CONTACT_1>', '<ADDR_1>'],
      rctl = d.createElement('p'),
      timers = [];
    rctl.className = 'red-ctl';
    rctl.innerHTML =
      '<button type="button" class="btn" data-send>Send to the assistant</button>' +
      '<button type="button" class="btn" data-reset hidden>Reset</button>' +
      '<span class="red-status" aria-live="polite"></span>';
    $('.redact-pair', red).after(rctl);
    var sendB = $('[data-send]', rctl),
      resetB = $('[data-reset]', rctl);
    var settle = function (sent) {
      timers.forEach(clearTimeout);
      timers = [];
      sendB.hidden = sent;
      resetB.hidden = !sent;
      $('.red-status', rctl).textContent = sent
        ? 'Sent to the AI service: ' + $('.msg-after', red).textContent.replace('Sent to the AI service', '')
        : '';
    };
    var send = function () {
      var still = calm();
      settle(true);
      parts.forEach(function (p, i) {
        var swap = function () {
          p.textContent = labels[i];
          p.classList.add('done');
        };
        if (still) return swap();
        timers.push(
          setTimeout(function () {
            p.classList.add('wipe');
            timers.push(setTimeout(swap, 280));
          }, i * 120)
        );
      });
      resetB.focus();
    };
    sendB.addEventListener('click', send);
    resetB.addEventListener('click', function () {
      settle(false);
      parts.forEach(function (p, i) {
        p.textContent = redOrig[i];
        p.classList.remove('wipe', 'done');
      });
      sendB.focus();
    });
  }

  // Recovery checklist.
  var cl = $('[data-checklist]');
  if (cl) {
    var outs = $$('[data-o]', cl);
    var check = function () {
      var have = $$('input:checked', cl).map(function (i) {
        return i.value;
      });
      var pick = function (k) {
        return have.indexOf(k) >= 0;
      };
      var shown = [];
      if (pick('phrase') && pick('guardian')) shown.push('phrase guardian');
      if (pick('file')) shown.push('file');
      if (pick('phrase') && !pick('guardian')) shown.push('phrase');
      if (!shown.length) shown.push('none');
      outs.forEach(function (o) {
        o.classList.toggle('on', shown.indexOf(o.getAttribute('data-o')) >= 0);
      });
    };
    cl.addEventListener('change', check);
    check();
  }

  // Home tile spotlight.
  if (window.matchMedia('(hover: hover) and (pointer: fine)').matches) {
    var raf = 0;
    $$('.tiles .tile-part').forEach(function (t) {
      t.addEventListener('pointermove', function (e) {
        if (raf) return;
        raf = requestAnimationFrame(function () {
          raf = 0;
          var r = t.getBoundingClientRect();
          t.style.setProperty('--x', e.clientX - r.left + 'px');
          t.style.setProperty('--y', e.clientY - r.top + 'px');
        });
      });
    });
  }

  if (initialHash) {
    var go = function () {
      arrive(initialHash, false);
    };
    if (d.readyState === 'complete') go();
    else window.addEventListener('load', go, { once: true });
  }
})();
