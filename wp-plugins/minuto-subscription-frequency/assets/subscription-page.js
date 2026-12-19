/**
 * Minuto Subscription Frequency: the delivery-frequency choice on /coffee-subscription/.
 *
 * Adds a "deliver every 1 / 2 / 3 months" choice to the theme's summary box and
 * attaches the chosen value to the theme's own create_coffee_subscription
 * request. If anything here fails, the request goes out unchanged and the
 * subscription is monthly, exactly as before.
 */
(function () {
  'use strict';

  var cfg = window.minutoSubFrequency || {};
  var allowed = Array.isArray(cfg.allowed) && cfg.allowed.length ? cfg.allowed : [1];
  var labels = cfg.labels || {};
  var current = 1;

  // ── 1. Attach the choice to the theme's request ───────────────────────────
  if (typeof window.fetch === 'function' && typeof window.FormData === 'function') {
    var originalFetch = window.fetch;
    window.fetch = function (input, init) {
      try {
        var body = init && init.body;
        if (body instanceof FormData && body.get('action') === 'create_coffee_subscription') {
          body.set('minuto_sub_interval', String(current));
        }
      } catch (e) { /* send the request unchanged */ }
      return originalFetch.apply(this, arguments);
    };
  }

  // ── 2. Wording that says "monthly" in the summary box ─────────────────────
  // Only static text is changed, never text Alpine renders (x-text / x-html).
  var REPLACEMENTS = [
    ['מחיר חודשי:', 'מחיר לכל משלוח:'],
    ['₪ בכל חודש!', '₪ בכל משלוח!'],
    ['₪ כל חודש', '₪ בכל משלוח'],
    ['מנוי חודשי מתחדש', function (label) { return 'מנוי מתחדש, ' + label; }]
  ];
  var originals = new Map();

  function textNodesIn(root) {
    var out = [];
    var walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
      acceptNode: function (node) {
        var p = node.parentElement;
        if (!p || p.closest('[x-text], [x-html], .minuto-sub-frequency')) return NodeFilter.FILTER_REJECT;
        return NodeFilter.FILTER_ACCEPT;
      }
    });
    while (walker.nextNode()) out.push(walker.currentNode);
    return out;
  }

  function updateWording(root) {
    textNodesIn(root).forEach(function (node) {
      if (!originals.has(node)) originals.set(node, node.data);
      var text = originals.get(node);
      if (current > 1) {
        REPLACEMENTS.forEach(function (r) {
          var to = typeof r[1] === 'function' ? r[1](labels[current] || '') : r[1];
          text = text.split(r[0]).join(to);
        });
      }
      if (node.data !== text) node.data = text;
    });
  }

  // ── 3. The choice itself ──────────────────────────────────────────────────
  function brandColour() {
    var el = document.querySelector('.bg-minuto-green');
    var c = el && getComputedStyle(el).backgroundColor;
    return c && c !== 'rgba(0, 0, 0, 0)' ? c : '#3a4b29';
  }

  function build(summary) {
    var colour = brandColour();
    var box = document.createElement('div');
    box.className = 'minuto-sub-frequency';
    box.setAttribute('role', 'radiogroup');
    box.setAttribute('aria-label', 'תדירות משלוח');
    box.style.cssText = 'margin:12px 0 14px;';

    var title = document.createElement('div');
    title.textContent = 'תדירות משלוח:';
    title.style.cssText = 'font-weight:700;margin-bottom:6px;';
    box.appendChild(title);

    var row = document.createElement('div');
    row.style.cssText = 'display:flex;gap:6px;flex-wrap:wrap;';
    box.appendChild(row);

    var buttons = [];
    allowed.forEach(function (n) {
      var b = document.createElement('button');
      b.type = 'button';
      b.setAttribute('role', 'radio');
      b.dataset.interval = String(n);
      b.textContent = labels[n] || String(n);
      b.style.cssText = 'flex:1 1 0;min-width:84px;padding:8px 6px;border-radius:8px;border:2px solid ' +
        colour + ';font-weight:600;font-size:14px;white-space:nowrap;cursor:pointer;transition:background-color .15s,color .15s;';
      b.addEventListener('click', function () { select(n); });
      row.appendChild(b);
      buttons.push(b);
    });

    function paint() {
      buttons.forEach(function (b) {
        var on = Number(b.dataset.interval) === current;
        b.setAttribute('aria-checked', on ? 'true' : 'false');
        b.style.backgroundColor = on ? colour : '#fff';
        b.style.color = on ? '#fff' : colour;
      });
    }

    function select(n) {
      current = allowed.indexOf(n) !== -1 ? n : 1;
      paint();
      updateWording(summary);
    }

    var priceLabel = textNodesIn(summary).filter(function (t) {
      return t.data.indexOf('מחיר חודשי:') !== -1;
    })[0];
    var anchor = priceLabel && priceLabel.parentElement && priceLabel.parentElement.parentElement;
    if (anchor && summary.contains(anchor)) {
      anchor.parentNode.insertBefore(box, anchor);
    } else {
      var submit = summary.querySelector('button[type="submit"]');
      if (!submit) return;
      submit.parentNode.insertBefore(box, submit);
    }
    select(1);
  }

  function start() {
    try {
      var summary = document.getElementById('subscription-summary');
      if (summary && !summary.querySelector('.minuto-sub-frequency')) build(summary);
    } catch (e) { /* page stays as the theme renders it; requests stay monthly */ }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', start);
  } else {
    start();
  }
})();
