/**
 * Minuto Subscription Frequency: checkout wording.
 *
 * Loaded only when the customer chose delivery every 2 or 3 months. The theme's
 * checkout notices (PHP and its own checkout script) all say "monthly"; this
 * rewrites those phrases inside the theme's subscription notices only, and
 * again whenever the checkout re-renders them.
 */
(function () {
  'use strict';

  var cfg = window.minutoSubFrequency || {};
  var label = cfg.label;
  if (!label || !(Number(cfg.interval) > 1)) return;

  // label is "כל חודשיים" or "כל 3 חודשים"
  var PHRASES = [
    ['התשלום החוזר יתחיל חודש מהיום', 'התשלום החוזר הבא ' + (cfg.next || label)],
    ['מנוי קפה חודשי', 'מנוי קפה ' + label],
    ['מנוי חודשי אוטומטי', 'מנוי אוטומטי ' + label],
    ['חיוב חוזר: מדי חודש', 'חיוב חוזר: ' + label],
    ['מדי חודש באותו הסכום', label + ' באותו הסכום'],
    ['הסכום יחויב מדי חודש', 'הסכום יחויב ' + label],
    ['על המנוי החודשי', 'על כל חיוב במנוי'],
    ['מנוי חודשי:', 'מנוי ' + label + ':'],
    ['מנוי חודשי', 'מנוי ' + label]
  ];

  var SCOPE = [
    '.coffee-subscription-checkout-notice',
    '.coffee-subscription-checkoutwc-notice',
    '.subscription-discount-breakdown',
    '.coffee-subscription-js-notice',
    '.coffee-subscription-summary-notice',
    '.recurring-notice',
    '.subscription-badge'
  ].join(',');

  function rewrite() {
    document.querySelectorAll(SCOPE).forEach(function (el) {
      var walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
      while (walker.nextNode()) {
        var node = walker.currentNode;
        var text = node.data;
        for (var i = 0; i < PHRASES.length; i++) {
          if (text.indexOf(PHRASES[i][0]) !== -1 && text.indexOf(PHRASES[i][1]) === -1) {
            text = text.split(PHRASES[i][0]).join(PHRASES[i][1]);
          }
        }
        if (node.data !== text) node.data = text;
      }
    });
  }

  var pending = false;
  function schedule() {
    if (pending) return;
    pending = true;
    setTimeout(function () { pending = false; rewrite(); }, 150);
  }

  function start() {
    try {
      rewrite();
      if (typeof MutationObserver === 'function') {
        new MutationObserver(schedule).observe(document.body, { childList: true, subtree: true });
      }
    } catch (e) { /* wording stays as the theme renders it */ }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', start);
  } else {
    start();
  }
})();
