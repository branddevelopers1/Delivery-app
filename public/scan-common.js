// Receipt reading shared by the planner and the dispatch page: photo -> text (Tesseract) -> addresses and contact details,
// then the user confirms an address found with Google's geocoder. Nothing is added until they confirm.
(function (root) {
  var css = document.createElement('style');
  css.textContent = '.scanbox{border:1px dashed #e3e6ec;border-radius:10px;padding:10px;background:#fafbfc}' +
    '.scanbox .row{display:flex;gap:8px;align-items:center;margin-top:6px}.scanbox .row input{flex:1;min-width:0}' +
    '.scanbox input[type=text],.scanbox input[type=tel]{padding:8px 10px;border:1px solid #e3e6ec;border-radius:8px;font:inherit;width:100%}' +
    '.scanbox .mini{display:flex;gap:6px}.scanbox button{font:inherit;cursor:pointer;border-radius:8px;border:1px solid #e3e6ec;background:#fff;padding:8px 12px}' +
    '.scanbox .opt{display:block;width:100%;text-align:left;margin-top:6px;padding:8px 10px}' +
    '.scanbox .opt b{display:block}.scanbox .opt span{display:block;color:#6a7385;font-size:12px}' +
    '.scanbox pre{white-space:pre-wrap;font-size:12px;color:#6a7385}.scanbox .cand{margin-bottom:8px}';
  document.head.appendChild(css);

// ---SCAN-START
const ADDR_SUFFIX = 'st|street|ave|avenue|av|rd|road|blvd|boulevard|dr|drive|ln|lane|ct|court|cres|crescent|way|pl|place|pkwy|parkway|hwy|highway|terr|terrace|trl|trail|cir|circle|sq|square|gate|line|crt|cr|blv|bv|pk|park|grove|close|row|walk|path|ridge|cove|heights|hts|bay|landing|mews|rue|chemin|boul|bd|rang|route|rte|concession|conc';
const STREET_RE = new RegExp("\\b\\d{1,6}[A-Za-z]?(?:-\\d{1,6})?\\s+(?:[A-Za-z][A-Za-z0-9.'\\-]*\\s+){0,4}?(?:" + ADDR_SUFFIX + ")\\b\\.?(?:\\s+(?:N|S|E|W|NE|NW|SE|SW)\\b\\.?)?", 'i');
const POSTAL_RE = /\b[A-Z]\d[A-Z][ -]?\d[A-Z]\d\b|\b\d{5}(?:-\d{4})?\b/i;
const REGION_RE = /,\s*[A-Za-z .]+,?\s*[A-Z]{2}\b/;
// Receipt photos often misread characters, so clean up the usual slips before matching: I/l/O at the start of a street number, stray symbols.
function tidyLine(l){
  l = l.replace(/[|_\\]+/g,' ').replace(/\s+/g,' ').trim();
  return l.replace(/^[Il](?=\d)/,'1').replace(/^[Oo](?=\d)/,'0').replace(/^(\d+)[Il](?=\s)/,'$11').replace(/\b(\d+)O(\d*)\b/g,'$10$2');
}
function extractAddresses(text){
  var lines = text.split(/\r?\n/).map(tidyLine).filter(Boolean);
  // a street number alone on a line, with the street name on the next line: join them
  lines = lines.reduce((acc,l)=>{ const p = acc[acc.length-1]; if(p && /^\d{1,6}[A-Za-z]?$/.test(p) && /^[A-Za-z]/.test(l)) acc[acc.length-1] = p+' '+l; else acc.push(l); return acc; },[]);
  const tail = x => POSTAL_RE.test(x) || REGION_RE.test(x) || /^[A-Za-z .'-]{3,}[ ,]+[A-Z]{2}\b/.test(x);
  const out = [];
  lines.forEach((l,i)=>{
    const nxt = lines[i+1];
    const m = l.match(STREET_RE);
    let cand = null;
    if(m) cand = l.slice(l.indexOf(m[0]));
    else if(nxt && tail(nxt)){                       // no street ending we know, but a number + words directly above a city / postal line
      const f = l.match(/\b\d{1,6}[A-Za-z]?(?:-\d{1,6})?\s+[A-Za-z][A-Za-z0-9.'\-]*(?:\s+[A-Za-z0-9.'\-]+){0,4}$/);
      if(f && !PHONE_RE.test(l)) cand = l.slice(l.indexOf(f[0]));
    }
    if(!cand) return;
    if(!(POSTAL_RE.test(cand) || REGION_RE.test(cand)) && nxt && tail(nxt)) cand += ', ' + nxt;
    out.push(cand.replace(/[|_]+/g,' ').trim());
  });
  return [...new Set(out)];
}
const PHONE_RE = /(?:\+?1[\s.-]?)?\(?\d{3}\)?[\s.-]?\d{3}[\s.-]?\d{4}\b/;
const NAME_LABEL_RE = /^(?:customer(?:\s+name)?|name|deliver(?:y)?\s+to|ship(?:ped)?\s+to|bill(?:ed)?\s+to|sold\s+to|attn|attention)\s*[:\-]?\s*(.*)$/i;
const looksLikeName = x => /^[A-Za-z][A-Za-z'.\-]*(?:\s+[A-Za-z][A-Za-z'.\-]*){0,3}$/.test(x) && x.length>=3 && x.length<=40;
function extractContact(text){
  const lines = text.split(/\r?\n/).map(l=>l.replace(/\s+/g,' ').trim()).filter(Boolean);
  let phone = '';
  const labelled = lines.find(l => /(tel|phone|cell|mobile|ph)\b/i.test(l) && PHONE_RE.test(l));
  const pm = (labelled || lines.find(l=>PHONE_RE.test(l)) || '').match(PHONE_RE);
  if(pm) phone = pm[0].trim();
  let name = '';
  for(let i=0;i<lines.length && !name;i++){
    const m = lines[i].match(NAME_LABEL_RE);
    if(!m) continue;
    const cand = (m[1] || lines[i+1] || '').trim();
    if(looksLikeName(cand)) name = cand;
  }
  if(!name){
    const si = lines.findIndex(l=>STREET_RE.test(l));
    for(let k=si-1;k>=Math.max(0,si-2) && !name;k--) if(looksLikeName(lines[k]) && !/^(unit|apt|suite|deliver|total|order|tel|phone)/i.test(lines[k])) name = lines[k];
  }
  return { name, phone };
}
// ---SCAN-END

  // opts: { box, h, getCenter() -> {lat,lng}, onAdd(place, { name, phone }) }
  function create(opts) {
    var box = opts.box, h = opts.h;
    var tessPromise, geocoder;
    function loadTesseract() {
      if (!tessPromise) tessPromise = new Promise(function (res, rej) {
        if (window.Tesseract) return res(window.Tesseract);
        var s = document.createElement('script');
        s.src = 'https://cdn.jsdelivr.net/npm/tesseract.js@5/dist/tesseract.min.js';
        s.onload = function () { res(window.Tesseract); };
        s.onerror = function () { tessPromise = null; rej(new Error('Could not load the text reader. Check your connection.')); };
        document.head.append(s);
      });
      return tessPromise;
    }
    // Photo -> canvas at a size the reader likes (long edge about 1800 px: small photos are enlarged, huge ones shrunk).
    function withTimeout(p, ms, msg) {
      return new Promise(function (res, rej) { var t = setTimeout(function () { rej(new Error(msg)); }, ms); p.then(function (v) { clearTimeout(t); res(v); }, function (e) { clearTimeout(t); rej(e); }); });
    }
    // Decode the photo. createImageBitmap is quick, but some phones are slow or refuse a format, so fall back to a plain <img>.
    async function decode(file) {
      try { var bmp = await withTimeout(createImageBitmap(file), 8000, 'decode timeout'); return { src: bmp, w: bmp.width, h: bmp.height }; }
      catch (e1) {
        var url = URL.createObjectURL(file);
        try {
          var img = await withTimeout(new Promise(function (res, rej) { var im = new Image(); im.onload = function () { res(im); }; im.onerror = function () { rej(new Error('This photo could not be opened. Try a JPEG or PNG, or take the photo again.')); }; im.src = url; }), 20000, 'This photo took too long to open. Try a smaller photo.');
          return { src: img, w: img.naturalWidth, h: img.naturalHeight };
        } finally { URL.revokeObjectURL(url); }
      }
    }
    async function shrink(file) {
      var d = await decode(file);
      var sc = Math.min(1800 / Math.max(d.w, d.h), 2.5);
      var c = document.createElement('canvas');
      c.width = Math.max(1, Math.round(d.w * sc)); c.height = Math.max(1, Math.round(d.h * sc));
      c.getContext('2d').drawImage(d.src, 0, 0, c.width, c.height);
      return c;
    }
    // Grayscale and stretch the contrast so faded print stands out. mode 'flat' also evens out shadows and glare
    // (each pixel is compared with the average of its neighbourhood), which helps with curved or shadowed paper.
    function enhance(src, mode) {
      var w = src.width, hgt = src.height, c = document.createElement('canvas'); c.width = w; c.height = hgt;
      var ctx = c.getContext('2d'), n = w * hgt; ctx.drawImage(src, 0, 0); var im = ctx.getImageData(0, 0, w, hgt), d = im.data;
      var g = new Uint8ClampedArray(n), hist = new Uint32Array(256), i;
      for (i = 0; i < n; i++) { var v = (d[i*4] * 0.299 + d[i*4+1] * 0.587 + d[i*4+2] * 0.114) | 0; g[i] = v; hist[v]++; }
      var lo = 0, hi = 255, acc = 0;
      for (i = 0; i < 256; i++) { acc += hist[i]; if (acc >= n * 0.01) { lo = i; break; } }
      acc = 0; for (i = 255; i >= 0; i--) { acc += hist[i]; if (acc >= n * 0.01) { hi = i; break; } }
      if (hi - lo < 30) { lo = 0; hi = 255; }
      var out = new Uint8ClampedArray(n);
      if (mode === 'flat') {
        var r = Math.max(15, Math.round(Math.min(w, hgt) / 24)), ii = new Float64Array((w + 1) * (hgt + 1)), x, y;
        for (y = 1; y <= hgt; y++) { var row = 0; for (x = 1; x <= w; x++) { row += g[(y-1)*w + x-1]; ii[y*(w+1)+x] = ii[(y-1)*(w+1)+x] + row; } }
        for (y = 0; y < hgt; y++) for (x = 0; x < w; x++) {
          var x0 = Math.max(0, x - r), x1 = Math.min(w, x + r + 1), y0 = Math.max(0, y - r), y1 = Math.min(hgt, y + r + 1);
          var sum = ii[y1*(w+1)+x1] - ii[y0*(w+1)+x1] - ii[y1*(w+1)+x0] + ii[y0*(w+1)+x0], mean = sum / ((x1 - x0) * (y1 - y0));
          out[y*w+x] = g[y*w+x] < mean * 0.88 ? 0 : 255;
        }
      } else {
        for (i = 0; i < n; i++) out[i] = Math.max(0, Math.min(255, ((g[i] - lo) * 255) / (hi - lo)));
      }
      for (i = 0; i < n; i++) { d[i*4] = d[i*4+1] = d[i*4+2] = out[i]; d[i*4+3] = 255; }
      ctx.putImageData(im, 0, 0);
      return c;
    }
    function safeEnhance(c, mode) { try { return enhance(c, mode); } catch (e) { return c; } }  // never let a canvas problem stop the read
    async function geocode(q) {
      q = q.trim(); if (!q) return [];
      if (!geocoder) { var lib = await google.maps.importLibrary('geocoding'); geocoder = new lib.Geocoder(); }
      var c = opts.getCenter(), d = 0.5; // bias results to roughly 50 km around the pickup / map centre
      var bounds = { south: c.lat - d, north: c.lat + d, west: c.lng - d, east: c.lng + d };
      try {
        var out = await geocoder.geocode({ address: q, bounds: bounds });
        return out.results.slice(0, 3).map(function (r) { return { name: null, address: r.formatted_address, lat: r.geometry.location.lat(), lng: r.geometry.location.lng() }; });
      } catch (e) {
        if (String(e.code || e.message).includes('ZERO_RESULTS')) return [];
        throw new Error('Address lookup failed: ' + (e.message || e.code) + '. Is the Geocoding API enabled for your key?');
      }
    }
    function candidateRow(value, contact) {
      var input = h('input', { type: 'text' }); input.value = value;
      var found = h('div', {});
      var row = h('div', { class: 'cand' });
      var look = async function () {
        found.textContent = 'Searching…';
        try {
          var places = await geocode(input.value);
          found.innerHTML = '';
          if (!places.length) found.textContent = 'No match. Edit the text and tap Find.';
          places.forEach(function (p) {
            found.append(h('button', { class: 'opt', onclick: function () { opts.onAdd(p, { name: contact.name.value.trim(), phone: contact.phone.value.trim() }); row.remove(); } },
              h('b', {}, '+ Add: ' + (p.name || p.address)), h('span', {}, p.address)));
          });
        } catch (e) { found.textContent = e.message; }
      };
      row.append(h('div', { class: 'row' }, input, h('button', { onclick: look }, 'Find')), found);
      return { row: row, look: look };
    }
    function showCandidates(text) {
      box.innerHTML = '';
      var wrap = h('div', { class: 'scanbox' });
      var cands = extractAddresses(text);
      wrap.append(h('p', { class: 'hint', style: 'margin:0 0 6px;color:#6a7385;font-size:13px' },
        cands.length ? 'Check each address, fix any misreads, then tap the match to add it.'
                     : (text || '').replace(/\s/g,'').length < 25
                       ? 'The photo was too blurry or dark to read. Retake it with the receipt flat, filling the frame, in good light and without glare. You can also type the address below.'
                       : 'Text was read, but no street address was found in it. Look at what was read below: if the address is there, copy it into the box. Otherwise retake the photo closer.'));
      var ct = extractContact(text);
      var contact = { name: h('input', { type: 'text', placeholder: 'Customer name' }), phone: h('input', { type: 'tel', placeholder: 'Phone' }) };
      contact.name.value = ct.name; contact.phone.value = ct.phone;
      wrap.append(h('div', { class: 'mini', style: 'margin-bottom:8px' }, contact.name, contact.phone));
      var rows = (cands.length ? cands : ['']).map(function (v) { return candidateRow(v, contact); });
      rows.forEach(function (r) { wrap.append(r.row); });
      wrap.append(h('details', cands.length ? {} : { open: '' }, h('summary', { class: 'hint' }, 'Show all text that was read'), h('pre', {}, text || '(nothing)')));
      wrap.append(h('div', { class: 'row' }, h('button', { onclick: function () { box.innerHTML = ''; } }, 'Close')));
      box.append(wrap);
      if (cands.length) rows.slice(0, 3).forEach(function (r) { r.look(); });
    }
    // Photo -> text (two passes at most). `status` is an element that shows progress.
    async function recognize(file, status) {
      status.textContent = 'Opening photo…';
      var img = await shrink(file);
      status.textContent = 'Starting the text reader (the first time takes a little longer)…';
      var T = await loadTesseract(), text = '', pass = 0;
      var tries = [['clean', 'Reading receipt…'], ['flat', 'Trying again with the photo evened out…']];
      for (; pass < tries.length; pass++) {
        status.textContent = tries[pass][1];
        var out = await T.recognize(safeEnhance(img, tries[pass][0]), 'eng', { logger: function (m) {
          if (m.status === 'recognizing text') status.textContent = tries[pass][1].replace('…', '') + ' ' + Math.round(m.progress * 100) + '%';
        } });
        // keep the pass that found an address; otherwise keep whichever read more text
        if (extractAddresses(out.data.text).length) { text = out.data.text; break; }
        if (out.data.text.length > text.length) text = out.data.text;
      }
      return text;
    }
    async function read(file) {
      if (!file) return;
      box.innerHTML = '';
      var status = h('p', { class: 'hint' }, 'Reading receipt…'); box.append(status);
      try { showCandidates(await recognize(file, status)); }
      catch (e) { box.innerHTML = ''; box.append(h('div', { class: 'err' }, e.message)); }
    }

    // ---- Several receipts at once: each photo is read in turn, its first address that Google can find is picked, and one button adds them all.
    function injectBatchCss() {
      if (document.getElementById('batchCss')) return;
      var st = document.createElement('style'); st.id = 'batchCss';
      st.textContent = '.batch{border:1px dashed #e3e6ec;border-radius:10px;padding:10px;background:#fafbfc}' +
        '.batch .bi{background:#fff;border:1px solid #e3e6ec;border-radius:10px;padding:8px;margin-top:8px}' +
        '.batch .bi.good{border-left:4px solid #1e8e3e}.batch .bi.warn{border-left:4px solid #e8a317}.batch .bi.wait{border-left:4px solid #9aa3b5}' +
        '.batch .bi .top{display:flex;gap:8px;align-items:center}.batch .bi .top b{flex:1;min-width:0;font-size:13px;word-break:break-word}' +
        '.batch .bi .mini{display:flex;gap:6px;margin-top:6px}.batch .bi .mini input,.batch .bi input[type=text]{flex:1;min-width:0}' +
        '.batch .bi .st{font-size:12px;color:#6a7385;margin-top:4px}.batch .bi .alt{display:block;margin-top:4px;font-size:12px}' +
        '.batch .tools{display:flex;gap:8px;margin-top:10px;flex-wrap:wrap}';
      document.head.appendChild(st);
    }
    async function readMany(files) {
      files = Array.prototype.slice.call(files || []);
      if (!files.length) return;
      if (files.length === 1) return read(files[0]);
      injectBatchCss(); box.innerHTML = '';
      var wrap = h('div', { class: 'batch' }), head = h('p', { class: 'hint', style: 'margin:0' }, ''), list = h('div', {}), tools = h('div', { class: 'tools' });
      var addBtn = h('button', { class: 'primary', disabled: '' }, 'Add'), closeBtn = h('button', { onclick: function () { box.innerHTML = ''; } }, 'Close');
      tools.append(addBtn, closeBtn); wrap.append(head, list, tools); box.append(wrap);
      var items = [], working = true, adding = false;

      function summary() {
        var ready = items.filter(function (i) { return i.place; }).length, need = items.filter(function (i) { return !i.place && i.done; }).length;
        head.textContent = (working ? 'Reading ' + Math.min(items.filter(function (i) { return i.done; }).length + 1, files.length) + ' of ' + files.length + '… ' : '') +
          ready + ' ready' + (need ? ', ' + need + ' need an address' : '') + '. Check each one, then add them all.';
        addBtn.textContent = 'Add ' + ready + ' ' + (ready === 1 ? 'delivery' : 'deliveries');
        addBtn.disabled = adding || !ready;
      }
      async function find(it) {            // look up the address in the box; first match wins, the rest are offered as alternatives
        it.st.textContent = 'Searching…';
        try {
          var places = await geocode(it.addr.value);
          it.place = places[0] || null; it.alts.innerHTML = '';
          if (!places.length) it.st.textContent = 'No match. Edit the address and tap Find.';
          else { it.st.textContent = '✓ ' + places[0].address; places.slice(1).forEach(function (p) { it.alts.append(h('button', { class: 'opt alt', onclick: function () { it.place = p; it.st.textContent = '✓ ' + p.address; it.alts.innerHTML = ''; summary(); } }, 'Use instead: ' + p.address)); }); }
        } catch (e) { it.place = null; it.st.textContent = e.message; }
        it.row.className = 'bi ' + (it.place ? 'good' : 'warn'); summary();
      }
      function makeItem(file) {
        var it = { file: file, place: null, done: false };
        it.addr = h('input', { type: 'text', placeholder: 'Delivery address' });
        it.name = h('input', { type: 'text', placeholder: 'Customer name' }); it.phone = h('input', { type: 'tel', placeholder: 'Phone' });
        it.st = h('div', { class: 'st' }, 'Waiting…'); it.alts = h('div', {});
        var findBtn = h('button', { type: 'button', onclick: function () { find(it); } }, 'Find');
        var rm = h('button', { type: 'button', title: 'Remove this receipt', 'aria-label': 'Remove this receipt', onclick: function () { it.removed = true; it.row.remove(); items.splice(items.indexOf(it), 1); summary(); } }, '✕');
        it.row = h('div', { class: 'bi wait' }, h('div', { class: 'top' }, h('b', {}, file.name || 'Receipt'), rm),
          h('div', { class: 'mini' }, it.addr, findBtn), h('div', { class: 'mini' }, it.name, it.phone), it.st, it.alts);
        list.append(it.row); items.push(it); return it;
      }
      files.forEach(makeItem); summary();
      addBtn.onclick = async function () {
        var ready = items.filter(function (i) { return i.place; });
        if (!ready.length) return;
        adding = true; summary();
        var cap = opts.remaining ? opts.remaining() : Infinity, todo = ready.slice(0, Math.max(0, cap)), done = [];
        try {
          var batch = todo.map(function (i) { return { place: i.place, name: i.name.value.trim(), phone: i.phone.value.trim() }; });
          if (opts.onAddBatch) await opts.onAddBatch(batch); else batch.forEach(function (b) { opts.onAdd(b.place, { name: b.name, phone: b.phone }); });
          done = todo;
        } catch (e) { head.textContent = e.message; adding = false; summary(); return; }
        done.forEach(function (i) { i.row.remove(); items.splice(items.indexOf(i), 1); });
        adding = false; summary();
        if (ready.length > done.length) head.textContent = 'Added ' + done.length + '. The limit was reached, so ' + (ready.length - done.length) + ' were not added.';
        else if (!items.length) { box.innerHTML = ''; box.append(h('p', { class: 'hint' }, 'Added ' + done.length + (done.length === 1 ? ' delivery.' : ' deliveries.'))); }
        else head.textContent = 'Added ' + done.length + '. Fix the others below, or close.';
      };
      // read them one after another (running several readers at once would be slow and use a lot of memory)
      for (var k = 0; k < files.length; k++) {
        var it = items.filter(function (x) { return x.file === files[k]; })[0];
        if (!it || it.removed) continue;
        it.row.className = 'bi wait';
        try {
          var text = await recognize(files[k], it.st), cands = extractAddresses(text), ct = extractContact(text);
          it.name.value = ct.name || ''; it.phone.value = ct.phone || '';
          it.done = true;
          for (var c = 0; c < cands.length && !it.place; c++) { it.addr.value = cands[c]; await find(it); }
          if (!it.place) {
            it.addr.value = cands[0] || '';
            it.st.textContent = (text || '').replace(/\s/g, '').length < 25 ? 'Could not read this photo. Retake it flat and in good light, or type the address and tap Find.'
              : cands.length ? 'Address not found on the map. Edit it and tap Find.' : 'No street address found. Type it and tap Find.';
            it.row.className = 'bi warn';
          }
        } catch (e) { it.done = true; it.st.textContent = e.message; it.row.className = 'bi warn'; }
        summary();
      }
      working = false; summary();
    }
    return { read: read, readMany: readMany };
  }

  var api = { extractAddresses: extractAddresses, extractContact: extractContact, create: create };
  if (typeof module !== 'undefined' && module.exports) module.exports = api; else root.ReceiptScan = api;
})(typeof window !== 'undefined' ? window : globalThis);
