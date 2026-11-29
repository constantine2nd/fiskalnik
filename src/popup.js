// Scan page: image → QR → receipt URL → fetch → parse → prefilled Google Calendar form.
//
// The same page runs in two modes:
//   popup — "scan this tab" and paste; the file picker opens the tab mode,
//           because a popup closes as soon as it loses focus.
//   tab   — file picker, drag and drop, paste.

const IN_TAB = new URLSearchParams(location.search).has('tab');
const MOBILE = /Android/i.test(navigator.userAgent);
const RECEIPT_HOST = 'suf.purs.gov.rs';

// Mac, iPhone and iPad (Safari, and Chrome or Firefox on a Mac): paste is ⌘V, not Ctrl+V.
if (/Macintosh|iPhone|iPad/.test(navigator.userAgent)) document.getElementById('paste-key').textContent = '⌘';

const $ = id => document.getElementById(id);
const statusEl = $('status');

const receiptEl = $('receipt');
const MAX_CARD_ITEMS = 6;

// kind: 'busy' (spinner) | 'error' | '' (plain)
function setStatus(text, kind = '') {
  statusEl.textContent = text;
  statusEl.className = kind;
}

function setBusy(busy) {
  for (const id of ['scan-tab', 'pick-file', 'take-photo']) $(id).disabled = busy;
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

// The fiscal journal exactly as the portal prints it: 40-column monospace text with the
// QR image between the last "====" line and the "КРАЈ ФИСКАЛНОГ РАЧУНА" footer.
// preHtml is untrusted page markup, so it is parsed in an inert document and rebuilt
// from text nodes and data-URL images only — never inserted as HTML.
function renderJournal(preHtml) {
  const src = new DOMParser().parseFromString(`<pre>${preHtml}</pre>`, 'text/html').querySelector('pre');
  const paper = el('pre', 'paper');
  for (const node of src?.childNodes || []) {
    if (node.nodeName === 'IMG') {
      const imgSrc = node.getAttribute('src') || '';
      if (!/^data:image\/(png|gif|jpeg);base64,/.test(imgSrc)) continue;
      const img = el('img');
      img.src = imgSrc;
      img.alt = 'QR код рачуна';
      paper.append(img);
    } else if (node.nodeName === 'BR') {
      paper.append('\n');
    } else {
      paper.append(node.textContent);
    }
  }
  return paper;
}

// Fallback when the page has no journal block: a short summary built from parsed fields.
function renderSummary(receipt) {
  const box = el('div', 'summary');
  box.append(
    el('p', 'merchant', receipt.merchantName || 'Рачун'),
    el('p', 'meta', [receipt.dateTimeStr, receipt.address].filter(Boolean).join(' · ')),
  );
  if (receipt.items.length) {
    const list = el('ul');
    for (const it of receipt.items.slice(0, MAX_CARD_ITEMS)) {
      const row = el('li');
      row.append(el('span', '', it.qty === '1' ? it.name : `${it.name} ×${it.qty}`), el('span', '', it.total));
      list.append(row);
    }
    const hidden = receipt.items.length - MAX_CARD_ITEMS;
    if (hidden > 0) list.append(el('li', 'more', `… још ${hidden}`));
    box.append(list);
  }
  const total = el('div', 'total');
  total.append(el('span', '', 'Укупно'), el('span', '', `${receipt.total} RSD`));
  box.append(total);
  return box;
}

const WARRANTY_OPTION_LABEL = { 6: '6 месеци', 12: '12 месеци', 24: '24 месеца', 36: '36 месеци' };

// What "Додај у календар" adds for a sale: the purchase (Рачун, as on main) or an all-day event on
// the day the warranty ends (Гаранција), with one period for the whole receipt, counted from its date.
// Nothing is remembered: the state lives in this closure, so every receipt starts with Рачун.
// isWarranty() → Гаранција selected; months() → the chosen number of months, or null (Рачун or an
// invalid custom value). While Гаранција has an invalid value, mainButton is disabled.
function renderWarranty(receipt, mainButton) {
  const box = el('div', 'warranty');
  box.id = 'warranty';

  const addAs = el('div', 'add-as');
  addAs.setAttribute('role', 'radiogroup');
  addAs.setAttribute('aria-labelledby', 'add-as-label');
  const addAsLabel = el('span', 'add-as-label', 'Додај као:');
  addAsLabel.id = 'add-as-label';
  const radio = (id, value, text, checked) => {
    const input = el('input');
    input.type = 'radio';
    input.name = 'add-as';
    input.id = id;
    input.value = value;
    input.checked = checked;
    const label = el('label');
    label.append(input, text);
    addAs.append(label);
    return input;
  };
  addAs.append(addAsLabel);
  const receiptRadio = radio('add-as-receipt', 'receipt', 'Рачун', true);
  const warrantyRadio = radio('add-as-warranty', 'warranty', 'Гаранција', false);

  const options = el('div', 'hidden');
  options.id = 'warranty-options';

  const select = el('select');
  select.id = 'warranty-months';
  select.setAttribute('aria-label', 'Трајање гаранције');
  for (const n of WARRANTY_PRESETS) {
    const option = el('option', '', WARRANTY_OPTION_LABEL[n]);
    option.value = String(n);
    select.append(option);
  }
  const otherOption = el('option', '', 'Друго…');
  otherOption.value = 'custom';
  select.append(otherOption);
  select.value = String(DEFAULT_WARRANTY_MONTHS);

  const custom = el('input', 'hidden');
  custom.type = 'number';
  custom.id = 'warranty-custom';
  custom.min = '1';
  custom.max = String(MAX_WARRANTY_MONTHS);
  custom.step = '1';
  custom.inputMode = 'numeric';
  custom.placeholder = 'месеци';
  custom.setAttribute('aria-label', 'Број месеци');

  const endText = el('p');
  endText.id = 'warranty-end';
  endText.setAttribute('aria-live', 'polite');

  const error = el('p', 'hidden', `Унеси број месеци од 1 до ${MAX_WARRANTY_MONTHS}.`);
  error.id = 'warranty-error';
  error.setAttribute('role', 'alert');

  options.append(select, custom, endText, error);
  box.append(addAs);
  // The popup closes after the click, so getting both events there takes a second scan.
  if (!IN_TAB) {
    const hint = el('p', 'warranty-hint', 'За рачун и гаранцију скенирај рачун двапут.');
    hint.id = 'warranty-hint';
    box.append(hint);
  }
  box.append(options);

  const isWarranty = () => warrantyRadio.checked;

  const months = () => {
    if (!isWarranty()) return null;
    if (select.value === 'custom') {
      // Read as the browser's number (empty or unparsable → NaN), so '24.0' counts as 24.
      const n = custom.valueAsNumber;
      return Number.isInteger(n) ? normalizeWarrantyMonths(n) : null;
    }
    return Number(select.value);
  };

  const update = () => {
    if (!isWarranty()) {                         // Рачун: the purchase event, as on main
      options.classList.add('hidden');
      mainButton.disabled = false;
      return;
    }
    options.classList.remove('hidden');
    custom.classList.toggle('hidden', select.value !== 'custom');
    const n = months();
    const end = n === null ? null : warrantyEndDate(receipt.dateTimeStr, n);
    if (end) {
      endText.textContent = 'Гаранција до: ' + formatWarrantyDate(end) + (isWarrantyExpired(end) ? ' (истекла)' : '');
      endText.classList.remove('hidden');
      error.classList.add('hidden');
    } else {
      endText.classList.add('hidden');
      error.classList.remove('hidden');
    }
    mainButton.disabled = !end;
  };

  // "Друго…" starts from the preset chosen just before, so the field never starts invalid.
  let lastPreset = select.value;
  select.addEventListener('change', () => {
    if (select.value === 'custom') {
      custom.value = lastPreset;
      update();
      custom.focus();
    } else {
      lastPreset = select.value;
      update();
    }
  });
  receiptRadio.addEventListener('change', update);
  warrantyRadio.addEventListener('change', update);
  custom.addEventListener('input', update);

  return { box, isWarranty, months };
}

// Shows the receipt for review; the calendar form opens only when the user presses the button.
function showReceipt(receipt, calendarUrl) {
  const add = el('button', 'primary', 'Додај у календар');
  add.id = 'add-calendar';
  add.addEventListener('click', async () => {
    try {
      // Built at click time: the purchase URL from the scan (as on main), or the expiry event.
      const url = warranty?.isWarranty() ? buildWarrantyCalendarUrl(receipt, warranty.months()) : calendarUrl;
      await chrome.tabs.create({ url });
    } catch (err) {
      setStatus(err.message, 'error');
      return;                                        // the popup stays open to show the error
    }
    // Desktop closes the popup by itself when the new tab takes focus. Firefox for Android leaves
    // it on top of the new tab, so close it to reveal the calendar. (Tab mode: the page stays.)
    if (!IN_TAB) window.close();
  });

  const warranty = transactionKind(receipt.transactionType) === 'sale' ? renderWarranty(receipt, add) : null;
  receiptEl.replaceChildren(
    ...(warranty ? [warranty.box] : []),
    add,
    receipt.preHtml ? renderJournal(receipt.preHtml) : renderSummary(receipt),
  );
  receiptEl.classList.remove('hidden');
  add.focus();
}

// Load the bundled .wasm from the extension package instead of the library's default CDN.
ZXingWASM.prepareZXingModule({
  overrides: { locateFile: path => chrome.runtime.getURL('vendor/' + path) },
});

function isReceiptUrl(text) {
  try {
    const u = new URL(text);
    return u.protocol === 'https:' && u.hostname === RECEIPT_HOST;
  } catch { return false; }
}

const MAX_SCAN_EDGE = 2400; // px; larger images are first scanned scaled down to this
const READER_OPTIONS = {
  formats: ['QRCode'],
  tryHarder: true,
  tryRotate: true,
  tryInvert: true,
  tryDownscale: true,
  maxNumberOfSymbols: 4,
};

function bitmapPixels(bitmap, scale) {
  const w = Math.round(bitmap.width * scale);
  const h = Math.round(bitmap.height * scale);
  const ctx = new OffscreenCanvas(w, h).getContext('2d', { willReadFrequently: true });
  ctx.drawImage(bitmap, 0, 0, w, h);
  return ctx.getImageData(0, 0, w, h);
}

// The browser decodes the image (the QR library's own decoder only knows PNG/JPEG/GIF/BMP;
// this adds WebP and AVIF) and the library gets raw pixels. A big photo is scanned scaled
// down first, which is several times cheaper, and at full size only if that finds nothing.
async function decodeQr(blob) {
  let bitmap;
  try {
    bitmap = await createImageBitmap(blob);
  } catch {
    throw new Error('Слика не може да се отвори. Користи PNG, JPEG или WebP.');
  }

  let texts = [];
  try {
    const longEdge = Math.max(bitmap.width, bitmap.height);
    const scales = longEdge > MAX_SCAN_EDGE ? [MAX_SCAN_EDGE / longEdge, 1] : [1];
    for (const scale of scales) {
      const results = await ZXingWASM.readBarcodes(bitmapPixels(bitmap, scale), READER_OPTIONS);
      texts = results.map(r => (r.text || '').trim()).filter(Boolean);
      if (texts.length) break;
    }
  } finally {
    bitmap.close();
  }

  if (!texts.length) throw new Error('QR код није пронађен на слици.');
  const receiptUrl = texts.find(isReceiptUrl);
  if (!receiptUrl) throw new Error('QR код није фискални рачун: ' + texts[0].slice(0, 80));
  return receiptUrl;
}

// Only the newest scan may touch the UI. Starting a scan aborts the previous one; an
// aborted run stops at its next checkpoint and leaves the status and buttons alone.
let currentRun = null;

// source: an image Blob, a receipt link, or an async function that produces either (the current tab).
async function handleImage(source) {
  currentRun?.abort();
  currentRun = new AbortController();
  const { signal } = currentRun;

  setBusy(true);
  receiptEl.classList.add('hidden');
  try {
    const input = typeof source === 'function' ? await source() : source;
    signal.throwIfAborted();

    let url = input;
    if (typeof input !== 'string') {
      setStatus('Читам QR код…', 'busy');
      url = await decodeQr(input);
      signal.throwIfAborted();
    }

    setStatus('Преузимам рачун…', 'busy');
    const res = await fetch(url, { signal }).catch(() => {
      signal.throwIfAborted();
      throw new Error(`Портал ${RECEIPT_HOST} није доступан. Провери везу и покушај поново.`);
    });
    if (!res.ok) throw new Error('Портал је вратио HTTP ' + res.status);
    const html = await res.text();
    signal.throwIfAborted();

    const receipt = parseReceiptHtml(html, url);
    const calendarUrl = buildCalendarUrl(receipt);
    setStatus('');
    showReceipt(receipt, calendarUrl);
  } catch (err) {
    if (!signal.aborted) setStatus(err.message, 'error');
  } finally {
    if (!signal.aborted) setBusy(false);
  }
}

// ── Scan the visible tab (popup mode only) ────────────────────
$('scan-tab').addEventListener('click', () => handleImage(async () => {
  // A receipt page needs no scanning: its own address is the receipt link. (On a phone the QR code
  // is far down the page, out of the picture.)
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true }).catch(() => []);
  if (tab?.url && isReceiptUrl(tab.url)) return tab.url;

  setStatus('Снимам картицу…', 'busy');
  try {
    const dataUrl = await chrome.tabs.captureVisibleTab({ format: 'png' });
    return await (await fetch(dataUrl)).blob();
  } catch (err) {
    throw new Error('Ова картица не може да се сними: ' + err.message);
  }
}));

// ── File picker ───────────────────────────────────────────────
$('pick-file').addEventListener('click', () => {
  if (IN_TAB || MOBILE) $('file').click();
  else chrome.tabs.create({ url: chrome.runtime.getURL('popup.html?tab') });
});
$('take-photo').addEventListener('click', () => $('camera').click());
for (const id of ['file', 'camera']) {
  $(id).addEventListener('change', e => {
    const file = e.target.files[0];
    e.target.value = '';
    if (file) handleImage(file);
  });
}

// ── Paste ─────────────────────────────────────────────────────
// Inputs that take typed text. Checkboxes, radio buttons, selects and buttons are not among them,
// so a paste or drop while one of those has focus still scans the image.
const TEXT_INPUT_TYPES = ['text', 'number', 'search', 'email', 'url', 'tel', 'password'];

// A paste or text drag into a text field (the warranty's months) is typing, not a receipt image:
// leave it to the browser.
function isTextEntryTarget(target) {
  if (!(target instanceof Element)) return false;
  if (target.isContentEditable || target instanceof HTMLTextAreaElement) return true;
  return target instanceof HTMLInputElement && TEXT_INPUT_TYPES.includes(target.type);
}

document.addEventListener('paste', e => {
  if (isTextEntryTarget(e.target)) return;
  const item = [...(e.clipboardData?.items || [])].find(i => i.type.startsWith('image/'));
  if (item) { e.preventDefault(); handleImage(item.getAsFile()); }
  else setStatus('У клипборду нема слике.', 'error');
});

// ── Drag and drop (tab mode only) ─────────────────────────────
// Phones (Firefox for Android): the popup is a full-screen page, so the camera and the photo
// picker open straight from it.
if (MOBILE) {
  document.body.classList.add('mobile');
  $('take-photo').classList.remove('hidden');
  $('scan-tab').before($('take-photo')); // the camera comes first on a phone
  $('scan-tab').className = 'secondary';
}

// "Scan this tab" needs the popup (the full-tab page has no tab behind it) and a browser that can
// take the picture.
if (IN_TAB || !chrome.tabs?.captureVisibleTab) $('scan-tab').classList.add('hidden');

if (IN_TAB) {
  document.body.classList.add('in-tab');
  $('drop-hint').classList.remove('hidden');
  const drop = $('drop');
  const carriesFiles = e => [...(e.dataTransfer?.types || [])].includes('Files');
  document.addEventListener('dragover', e => {
    if (isTextEntryTarget(e.target) && !carriesFiles(e)) return;   // text dragged into or within a text field
    e.preventDefault();
    drop.classList.add('over');
  });
  document.addEventListener('dragleave', () => drop.classList.remove('over'));
  document.addEventListener('drop', e => {
    if (isTextEntryTarget(e.target) && !carriesFiles(e)) return;
    e.preventDefault();
    drop.classList.remove('over');
    const file = [...(e.dataTransfer?.files || [])].find(f => f.type.startsWith('image/'));
    if (file) handleImage(file);
    else setStatus('Превуци фајл слике.', 'error');
  });
}
