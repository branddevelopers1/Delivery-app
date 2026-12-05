// Phone-friendly header menu, shared by every page. On a wide screen nothing changes. On a phone the header keeps only the
// title and a "Menu" button; every other button and link in the header moves into a dropdown, so nothing overflows or gets cut off.
(function () {
  var header = document.querySelector('header');
  if (!header || header.querySelector('.navmenu')) return;
  var style = document.createElement('style');
  style.textContent =
    'header{position:relative}' +
    '.navmenu{display:contents}' +
    '.navtoggle{display:none;margin-left:auto;font-size:14px;font-weight:600;padding:7px 12px;border:1px solid var(--line,#e3e6ec);border-radius:8px;background:#fff;color:var(--ink,#1c2230);cursor:pointer}' +
    '@media (max-width:700px){' +
    '  header{flex-wrap:nowrap !important}' +
    '  header h1{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}' +
    '  .navtoggle{display:inline-block}.navtoggle[hidden]{display:none}' +
    '  .navmenu{display:none;position:absolute;top:100%;right:0;left:0;z-index:50;flex-direction:column;align-items:stretch;gap:0;background:#fff;border-bottom:1px solid var(--line,#e3e6ec);box-shadow:0 10px 24px rgba(20,30,50,.15);padding:6px 10px 10px}' +
    '  .navmenu.open{display:flex}' +
    '  .navmenu > *{display:block;width:100%;max-width:none !important;margin:0 !important;text-align:left;box-sizing:border-box}' +
    '  .navmenu > [hidden]{display:none !important}' +
    '  .navmenu a,.navmenu button,.navmenu select{padding:13px 10px !important;font-size:16px !important;border:0 !important;border-bottom:1px solid var(--line,#e3e6ec) !important;border-radius:0 !important;background:none;text-decoration:none !important;min-height:44px}' +
    '  .navmenu .who{color:var(--muted,#6a7385);font-size:14px !important;white-space:normal;overflow:visible;text-overflow:clip}' +
    '  .navmenu button.who::before{content:"⚙ Settings · ";color:var(--ink,#1c2230)}' +
    '  .navmenu > :last-child{border-bottom:0 !important}' +
    '}';
  document.head.appendChild(style);

  var menu = document.createElement('div'); menu.className = 'navmenu'; menu.id = 'navmenu';
  var toggle = document.createElement('button'); toggle.type = 'button'; toggle.className = 'navtoggle'; toggle.id = 'navtoggle';
  toggle.setAttribute('aria-expanded', 'false'); toggle.setAttribute('aria-controls', 'navmenu'); toggle.textContent = '☰ Menu';

  // Everything in the header except the logo and the title goes into the menu (the real elements move, so their handlers keep working).
  var kids = Array.prototype.slice.call(header.children).filter(function (el) {
    return el.tagName !== 'H1' && !(el.tagName === 'SPAN' && !el.classList.contains('who') && !el.id);
  });
  kids.forEach(function (el) { menu.appendChild(el); });
  header.appendChild(toggle); header.appendChild(menu);

  function close() { menu.classList.remove('open'); toggle.setAttribute('aria-expanded', 'false'); toggle.textContent = '☰ Menu'; }
  function sync() {   // no Menu button when nothing is showing (for example, when signed out)
    var any = Array.prototype.some.call(menu.children, function (el) { return !el.hidden && (el.textContent.trim() || el.tagName === 'SELECT'); });
    toggle.hidden = !any; if (!any) close();
  }
  toggle.addEventListener('click', function () {
    var open = !menu.classList.contains('open');
    menu.classList.toggle('open', open); toggle.setAttribute('aria-expanded', String(open)); toggle.textContent = open ? '✕ Close' : '☰ Menu';
  });
  menu.addEventListener('click', function (e) { if (e.target.closest('a,button')) close(); });
  document.addEventListener('click', function (e) { if (!header.contains(e.target)) close(); });
  document.addEventListener('keydown', function (e) { if (e.key === 'Escape') close(); });
  new MutationObserver(sync).observe(menu, { attributes: true, attributeFilter: ['hidden'], childList: true, subtree: true, characterData: true });
  sync();
})();
