/* ==========================================================================
   Stage 23: the Book Extractor, and the Maps from the Campaign Book

   A campaign book is read once, on this device, and sent to the server in parts: its text for the DM to search, and
   each map, character and object as a picture of its own. The PDF itself is never uploaded whole, and isn't needed again.

   The people using this are players, so names and pictures from the book only show when someone asks for spoilers.
========================================================================== */

const EXTRACT = {
  sectionPages: 25,         // the size of the parts the first book was indexed in
  sectionBytes: 27_000_000, // the server takes up to 28 MB
  findPages: 8,             // looked through together, with one more to see across the fold
  thumbSide: 1100,
  pictureSide: 2400,
  canvasPixels: 16_000_000, // iPhones draw nothing on a canvas bigger than this
  atOnce: 2
};

let extraction = null; // the job that's running, or the last one: { bookId, title, stage, done, total, log, running, stop }

const bookPath = (bookId, tail = "") => `/books/${encodeURIComponent(bookId)}${tail}`;
const newBookId = title => title.trim().toLowerCase().replace(/[^a-z0-9]+/g, "_").slice(0, 60).replace(/^_|_$/g, "");
// The server's maps_engine.py saves each book's pictures here. The PDF is too big for the app to save, so someone puts it there.
const bookFolder = bookId => `AI_DM_Vault/Adventure_Books/${bookId}`;
const isBookMap = kind => kind !== "character" && kind !== "item";
const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;

/* ---- Choosing the book and the file ---- */

function openExtractor() {
  closeSettings();
  if (extraction?.running) return renderExtraction();
  const camp = openCampaign();
  const mine = camp ? camp.adventure_book_id || camp.campaign_id : "";
  openTablePopup("📥 Book Extractor", { kind: "extractor" }, `
    <div class="popup-note">Reads a campaign book's PDF once. The DM can then look things up in it, and each map, character and object is kept in Google Drive as its own picture. Best on a laptop, with this page left open.</div>
    <div class="field">
      <label for="exBook">Which book is it?</label>
      <select id="exBook" onchange="checkExtractBook()"></select>
    </div>
    <div class="field" id="exNewRow" style="display:none;">
      <label for="exTitle">The new book's name</label>
      <input id="exTitle" autocomplete="off" placeholder="e.g. Curse of Strahd" oninput="showBookFolder()" />
    </div>
    <div id="exStatus" class="popup-note" role="status"></div>
    <div class="field">
      <label for="exFiles">The book's PDF, from this device</label>
      <input id="exFiles" type="file" accept="application/pdf,image/jpeg,image/png" multiple />
      <div class="popup-small">If it's in Google Drive, open it there and download it first. You can also choose map pictures (JPG or PNG).</div>
      <div class="popup-small" id="exFolder"></div>
    </div>
    <div class="popup-section">
      <h4>What to take out of it</h4>
      <label class="toggle-row"><span id="exTextLabel">Text, for the DM to search</span><input id="exText" type="checkbox" checked /></label>
      <label class="toggle-row"><span>Maps</span><input id="exMaps" type="checkbox" checked /></label>
      <label class="toggle-row"><span>Characters and objects</span><input id="exPeople" type="checkbox" checked /></label>
    </div>
    <div class="popup-section" id="exRedo" style="display:none;">
      <h4>To redo or add pictures</h4>
      <div class="field">
        <label for="exPages">Redo only these pages</label>
        <input id="exPages" autocomplete="off" placeholder="e.g. 12, 45-47" oninput="labelExtractStart()" />
        <div class="popup-small">Any pictures saved from them are replaced. Count from the PDF's first page. If the AI finds nothing on one of them, the whole page is saved as a map.</div>
      </div>
      <label class="toggle-row"><span>Or redo every page in the book</span><input id="exAgain" type="checkbox" onchange="labelExtractStart()" /></label>
    </div>
    <button class="gold" id="btnExtract" onclick="startExtraction()">Start</button>
  `);
  const popup = tablePopup;
  fillBookSelect(document.getElementById("exBook"), mine, "+ A new book").then(() => {
    if (tablePopup === popup) checkExtractBook();
  });
}

function showBookFolder() {
  const bookId = document.getElementById("exBook").value || newBookId(fieldValue("exTitle"));
  document.getElementById("exFolder").innerHTML = bookId
    ? `The PDF itself isn't saved for you, because it's too big to send. To keep it with the book, put it in this Google Drive folder: <strong>${escapeHtml(bookFolder(bookId))}</strong>` : "";
}

// The button says what it's about to do, so a missed box shows before it's pressed
function labelExtractStart() {
  const pages = parsePages(fieldValue("exPages"));
  const saved = document.getElementById("exRedo").dataset.saved === "yes";
  document.getElementById("btnExtract").textContent = !pages ? "Write the pages like 12, 45-47"
    : pages.length ? `Redo ${plural(pages.length, "page")}`
    : document.getElementById("exAgain").checked ? "Redo every page"
    : saved ? "Look for anything not saved yet" : "Start";
}

async function checkExtractBook() {
  const popup = tablePopup;
  const bookId = document.getElementById("exBook").value;
  const note = document.getElementById("exStatus");
  const text = document.getElementById("exText");
  const label = document.getElementById("exTextLabel");
  document.getElementById("exNewRow").style.display = bookId ? "none" : "";
  text.disabled = false;
  text.checked = true;
  label.textContent = "Text, for the DM to search";
  note.textContent = "";
  const redo = document.getElementById("exRedo");
  redo.style.display = bookId ? "" : "none";
  redo.dataset.saved = "";
  document.getElementById("exPages").value = "";
  document.getElementById("exAgain").checked = false;
  labelExtractStart();
  showBookFolder();
  if (!bookId) return;
  note.textContent = "Checking what's already done...";
  try {
    const s = await apiFetch(bookPath(bookId));
    if (tablePopup !== popup || document.getElementById("exBook").value !== bookId) return;
    if (s.text_is_complete) {
      text.checked = false;
      text.disabled = true;
      label.textContent = "Text: already searchable";
    }
    note.textContent = s.saved.length ? `${plural(s.saved.length, "picture")} already saved from this book. They're left as they are unless you redo them below.` : "No pictures saved from this book yet.";
    redo.dataset.saved = s.saved.length ? "yes" : "";
    labelExtractStart();
  } catch (e) {
    if (tablePopup === popup) note.textContent = `Couldn't check this book: ${e.message}`;
  }
}

// "12, 45-47" as [12, 45, 46, 47]. Null if it isn't page numbers.
function parsePages(text) {
  const pages = new Set();
  for (const part of text.split(",").map(s => s.trim()).filter(Boolean)) {
    const m = part.match(/^(\d+)(?:\s*[-–]\s*(\d+))?$/);
    if (!m) return null;
    const [first, last] = [Number(m[1]), Number(m[2] || m[1])];
    if (!first || last < first || last - first > 2000) return null;
    for (let n = first; n <= last; n++) pages.add(n);
  }
  return [...pages].sort((a, b) => a - b);
}

function startExtraction() {
  if (extraction?.running) return renderExtraction();
  const sel = document.getElementById("exBook");
  if (sel.disabled) return;
  const files = [...document.getElementById("exFiles").files];
  const title = sel.value ? sel.selectedOptions[0].textContent : fieldValue("exTitle").trim();
  const bookId = sel.value || newBookId(title);
  const pages = parsePages(fieldValue("exPages"));
  const want = { text: document.getElementById("exText").checked, maps: document.getElementById("exMaps").checked, people: document.getElementById("exPeople").checked };
  if (!bookId) return showToast("Give the new book a name first.");
  if (!sel.value && [...sel.options].some(o => o.value === bookId)) return showToast("There's already a book with that name. Pick it from the list.", 5000);
  if (!files.length) return showToast("Choose the book's PDF first.");
  if (!pages) return showToast("Write the pages like 12, 45-47.");
  if (!want.text && !want.maps && !want.people) return showToast("Tick at least one thing to take out.");
  if (pages.length) want.text = false;
  extraction = { bookId, title, want, pages, again: document.getElementById("exAgain").checked, stage: "Opening the book", done: 0, total: 0, counts: { text: 0, maps: 0, people: 0 }, problems: [], running: true, stop: false };
  runExtraction(extraction, files);
  renderExtraction();
}

/* ---- Progress ---- */

function renderExtraction() {
  const job = extraction;
  const { counts, problems } = job;
  if (tablePopup?.kind !== "extracting") openTablePopup("📥 Book Extractor", { kind: "extracting" }, "");
  const got = [
    counts.text ? `${plural(counts.text, "page")} of text` : "", counts.maps ? plural(counts.maps, "map") : "",
    counts.people ? plural(counts.people, "picture") + " of characters and objects" : ""
  ].filter(Boolean).join(", ");
  setTablePopupBody(job.running ? `
    <div role="status"><strong>${escapeHtml(job.stage)}</strong>${job.total ? ` (${job.done} of ${job.total})` : "..."}</div>
    <progress ${job.total ? `value="${job.done}" max="${job.total}"` : ""} aria-label="${escapeHtml(job.stage)}"></progress>
    <div class="popup-note">${got ? `Saved so far: ${got}.` : "Nothing saved yet."}</div>
    <div class="popup-note">Keep this page open and the laptop awake. You can close this pop-up and carry on. If it stops, start it again and it carries on from where it was.</div>
    <button onclick="extraction.stop = true; this.disabled = true; this.textContent = 'Stopping...'">Stop</button>
  ` : `
    <div role="status"><strong>${job.failed ? "It stopped early" : job.stop ? "Stopped" : problems.length ? "Finished, with some missing" : "Finished"}</strong></div>
    ${job.failed ? `<div class="popup-warning">${escapeHtml(job.failed)}</div>` : ""}
    <div>${got ? `Saved this time: ${got}.` : "Nothing new was saved."}${job.skipped ? ` ${plural(job.skipped, "picture")} had been saved before.` : ""}</div>
    ${!got && job.skipped ? `<div class="popup-warning">No pages were chosen to redo, so the saved pictures were left as they were. To replace some, press Do another and fill in "Redo only these pages".</div>` : ""}
    ${problems.length ? `<div class="popup-warning">${plural(problems.length, "part")} couldn't be saved. Start it again to retry just those.<br />${problems.slice(0, 5).map(escapeHtml).join("<br />")}</div>` : ""}
    <div class="popup-note">The DM uses all of this from now on. Maps stay hidden until your party reaches them. For a new campaign, choose <strong>${escapeHtml(job.title)}</strong> as its adventure book.</div>
    <div class="popup-note">The PDF itself wasn't saved. If it isn't there already, put it in this Google Drive folder, and make the folder if you can't see it: <strong>${escapeHtml(bookFolder(job.bookId))}</strong></div>
    <button class="gold" onclick="openExtractor()">${job.failed || job.stop || problems.length ? "Start again" : "Do another"}</button>
    <button onclick="closeTablePopup()">Close</button>
  `);
}

function extractStep(job, stage, done, total) {
  Object.assign(job, { stage, done, total });
  if (tablePopup?.kind === "extracting" && !job.stop) renderExtraction();
}

const extractStopped = () => Object.assign(new Error("Stopped"), { stopped: true });

// One go, then two more, because a phone signal or a busy AI can fail for a moment
async function extractTry(job, work) {
  for (let go = 1; ; go++) {
    if (job.stop) throw extractStopped();
    try {
      return await work();
    } catch (e) {
      // The server's own "no" won't change by asking again, except when the AI's answer couldn't be read
      if (go === 3 || e.status === 401 || e.status === 404) throw e;
      await new Promise(r => setTimeout(r, go * 2000));
    }
  }
}

// Works through a list a few at a time. One that fails is noted, and the rest carry on.
async function extractEach(job, list, name, work) {
  const queue = [...list];
  let fatal = null;
  await Promise.all(Array.from({ length: EXTRACT.atOnce }, async () => {
    while (queue.length && !fatal && !job.stop) {
      const item = queue.shift();
      try {
        await work(item);
      } catch (e) {
        if (e.stopped || e.status === 401) fatal = e;
        else job.problems.push(`${name(item)}: ${e.message}`);
      }
      job.done++;
      if (!job.stop) extractStep(job, job.stage, job.done, job.total);
    }
  }));
  if (fatal) throw fatal;
  if (job.stop) throw extractStopped();
}

/* ---- The work ---- */

const keepPageOpen = event => { event.preventDefault(); event.returnValue = ""; };

async function runExtraction(job, files) {
  let awake = null;
  const stayAwake = async () => {
    if (document.visibilityState === "visible") awake = await navigator.wakeLock?.request("screen").catch(() => null);
  };
  window.addEventListener("beforeunload", keepPageOpen);
  document.addEventListener("visibilitychange", stayAwake);
  stayAwake();
  try {
    const status = await apiFetch(bookPath(job.bookId));
    const saved = new Set(job.again || job.pages.length ? [] : status.saved);
    let first = 1;
    for (const file of files) {
      if (job.stop) throw extractStopped();
      if (/^image\//.test(file.type)) {
        await extractPicture(job, file);
        continue;
      }
      // A file named like "Book p26-50.pdf" starts at page 26. Otherwise files follow on from each other.
      const range = file.name.match(/(\d+)\s*(?:-|–|_|to)\s*(\d+)\D*$/i);
      if (range && Number(range[1]) && Number(range[2]) > Number(range[1]) && files.length > 1) first = Number(range[1]);
      extractStep(job, "Opening the book", 0, 0);
      const pdfjs = await import("./vendor/pdfjs/pdf.min.mjs");
      pdfjs.GlobalWorkerOptions.workerSrc = new URL("./vendor/pdfjs/pdf.worker.min.mjs", document.baseURI).href;
      const task = pdfjs.getDocument({ data: await file.arrayBuffer(), isEvalSupported: false });
      try {
        const pdf = await task.promise;
        if (job.want.text) await extractText(job, file, pdf.numPages, first, status.sections);
        if (job.want.maps || job.want.people) await extractPictures(job, file, pdf, first, saved);
        first += pdf.numPages;
      } finally {
        task.destroy();
      }
    }
  } catch (e) {
    if (!e.stopped) job.failed = e.name === "PasswordException" ? "That PDF needs a password, so it can't be read." : e.name === "InvalidPDFException" ? "That file isn't a PDF this page can open." : e.message;
  } finally {
    window.removeEventListener("beforeunload", keepPageOpen);
    document.removeEventListener("visibilitychange", stayAwake);
    awake?.release().catch(() => {});
    job.running = false;
    if (tablePopup?.kind === "extracting") renderExtraction();
    else showToast(job.failed ? `The book extractor stopped: ${job.failed}` : "The book extractor has finished.", 6000);
  }
}

/* ---- Text ---- */

async function extractText(job, file, count, first, sections) {
  const done = new Set(sections.flatMap(parsePages));
  const parts = [];
  for (let n = 1; n <= count; n += EXTRACT.sectionPages) {
    const part = [n, Math.min(count, n + EXTRACT.sectionPages - 1)];
    let missing = false;
    for (let p = part[0]; p <= part[1]; p++) missing ||= !done.has(first + p - 1);
    if (missing) parts.push(part);
  }
  if (!parts.length) return;
  extractStep(job, "Preparing the text", 0, 0);
  const { PDFDocument } = await import("./vendor/pdf-lib/pdf-lib.esm.min.js");
  const whole = await PDFDocument.load(await file.arrayBuffer(), { updateMetadata: false });
  extractStep(job, "Making the text searchable", 0, parts.length);

  const send = async ([from, to]) => {
    const part = await PDFDocument.create();
    (await part.copyPages(whole, Array.from({ length: to - from + 1 }, (_, i) => from - 1 + i))).forEach(p => part.addPage(p));
    const bytes = await part.save();
    if (bytes.length > EXTRACT.sectionBytes) {
      if (from === to) throw new Error("this page is too big to send");
      const middle = Math.floor((from + to) / 2);
      await send([from, middle]);
      return send([middle + 1, to]);
    }
    const query = new URLSearchParams({ first: first + from - 1, last: first + to - 1, title: job.title });
    await extractTry(job, async () => {
      const res = await fetch(`${config.apiUrl}${bookPath(job.bookId, "/text")}?${query}`, {
        method: "POST", headers: { "Content-Type": "application/pdf", ...authHeaders() }, body: bytes
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw Object.assign(new Error(data.detail || `HTTP ${res.status}`), { status: res.status });
    });
    job.counts.text += to - from + 1;
  };
  await extractEach(job, parts, ([from, to]) => `Text of pages ${first + from - 1} to ${first + to - 1}`, send);
}

/* ---- Pictures ---- */

async function drawPage(pdf, n, side) {
  const page = await pdf.getPage(n);
  const base = page.getViewport({ scale: 1 });
  const scale = Math.min(side / Math.max(base.width, base.height), Math.sqrt(EXTRACT.canvasPixels / (base.width * base.height)));
  const viewport = page.getViewport({ scale });
  const canvas = document.createElement("canvas");
  canvas.width = Math.floor(viewport.width);
  canvas.height = Math.floor(viewport.height);
  await page.render({ canvasContext: canvas.getContext("2d"), viewport }).promise;
  page.cleanup();
  return canvas;
}

function canvasToJpeg(canvas, quality) {
  const data = canvas.toDataURL("image/jpeg", quality).split(",")[1];
  canvas.width = canvas.height = 0; // gives the memory back straight away
  if (!data) throw new Error("this device couldn't draw it");
  return data;
}

// Part of a page, or of two pages side by side. A box is [top, left, bottom, right] in thousandths.
async function cutPicture(pdf, n, found, right) {
  let [top, left, bottom, end] = found.box;
  if ((bottom - top) * (end - left) > 750_000) [top, left, bottom, end] = [0, 0, 1000, 1000];
  else [top, left, bottom, end] = [Math.max(0, top - 12), Math.max(0, left - 12), Math.min(1000, bottom + 12), Math.min(1000, end + 12)];
  if (right) end = 1000;
  const part = Math.max(bottom - top, end - left) / 1000;
  const sheet = await drawPage(pdf, n, Math.min(5000, EXTRACT.pictureSide / part));
  const other = right ? await drawPage(pdf, n + 1, Math.max(sheet.width, sheet.height)) : null;
  const px = { x: sheet.width * left / 1000, y: sheet.height * top / 1000, w: sheet.width * (end - left) / 1000, h: sheet.height * (bottom - top) / 1000 };
  const otherW = other ? other.width * right.box[3] / 1000 : 0;
  const shrink = Math.min(1, EXTRACT.pictureSide / Math.max(px.w + otherW, px.h));
  const out = document.createElement("canvas");
  out.width = Math.round((px.w + otherW) * shrink);
  out.height = Math.round(px.h * shrink);
  const ctx = out.getContext("2d");
  ctx.drawImage(sheet, px.x, px.y, px.w, px.h, 0, 0, px.w * shrink, out.height);
  if (other) ctx.drawImage(other, 0, other.height * top / 1000, otherW, other.height * (bottom - top) / 1000, px.w * shrink, 0, otherW * shrink, out.height);
  sheet.width = 0;
  if (other) other.width = 0;
  return canvasToJpeg(out, 0.86);
}

async function extractPictures(job, file, pdf, first, saved) {
  // What was found is kept on this device, so carrying on doesn't pay the AI to look again
  const store = `aidm_extract_${job.bookId}_${file.name}_${file.size}`;
  let found = {};
  if (!job.again) {
    try { found = JSON.parse(localStorage.getItem(store)) || {}; } catch { /* start fresh */ }
  }
  const all = Array.from({ length: pdf.numPages }, (_, i) => i + 1);
  const wanted = job.pages.length ? all.filter(n => job.pages.includes(first + n - 1)) : all;
  const look = job.pages.length ? wanted : wanted.filter(n => !found[n]);
  const batches = [];
  for (let i = 0; i < look.length;) {
    const batch = [look[i++]];
    while (i < look.length && batch.length < EXTRACT.findPages && look[i] === batch.at(-1) + 1) batch.push(look[i++]);
    batches.push(batch);
  }
  extractStep(job, "Looking for pictures", 0, batches.length);
  await extractEach(job, batches, b => `Looking through pages ${first + b[0] - 1} to ${first + b.at(-1) - 1}`, async batch => {
    const peek = batch.at(-1) < pdf.numPages;
    const pages = [];
    for (const n of peek ? [...batch, batch.at(-1) + 1] : batch) {
      pages.push({ page: n, image: canvasToJpeg(await drawPage(pdf, n, EXTRACT.thumbSide), 0.72) });
    }
    const res = await extractTry(job, () => apiFetch("/books/find-pictures", "POST", { pages, last_is_peek: peek }));
    batch.forEach(n => { found[n] = []; });
    res.pictures.forEach(p => found[p.page].push(p));
    try { localStorage.setItem(store, JSON.stringify(found)); } catch { /* it only saves time later */ }
  });

  const todo = [];
  for (const n of wanted) {
    let list = found[n] || [];
    if (job.pages.length && job.want.maps && !list.some(f => isBookMap(f.kind))) list = [...list, { box: [0, 0, 1000, 1000], kind: "" }];
    // The right-hand half of a map that started on the page before goes with that one
    const half = (found[n - 1] || []).some(f => f.continues) ? (found[n] || []).findIndex(f => isBookMap(f.kind)) : -1;
    list.forEach((f, i) => {
      const key = `p${String(first + n - 1).padStart(3, "0")}-${i + 1}`;
      if (!(isBookMap(f.kind) ? job.want.maps : job.want.people) || (i === half && wanted.includes(n - 1))) return;
      if (saved.has(key)) job.skipped = (job.skipped || 0) + 1;
      else todo.push({ n, f, key });
    });
  }
  extractStep(job, "Saving the pictures", 0, todo.length);
  // Big pages are drawn one at a time, so they don't fill the memory
  let drawing = Promise.resolve();
  await extractEach(job, todo, t => `Page ${first + t.n - 1}`, async ({ n, f, key }) => {
    const next = f.continues && n < pdf.numPages ? (found[n + 1] || []).find(x => isBookMap(x.kind)) || { box: [0, 0, 1000, 1000] } : null;
    const image = await (drawing = drawing.catch(() => {}).then(() => cutPicture(pdf, n, f, next)));
    await savePicture(job, { ...f, key, page: first + n - 1, image });
  });
}

async function savePicture(job, { key, page, image, kind, name = "", description = "", title = "" }) {
  const map = isBookMap(kind);
  await extractTry(job, () => apiFetch(bookPath(job.bookId, map ? "/maps" : "/pictures"), "POST",
    map ? { key, page, image, title, scale: kind } : { key, page, image, name, kind, description }));
  job.counts[map ? "maps" : "people"]++;
}

// A picture chosen by hand is a map, named after its file
async function extractPicture(job, file) {
  const title = file.name.replace(/\.[^.]+$/, "").replace(/[_-]+/g, " ").trim();
  extractStep(job, `Saving ${title}`, 0, 0);
  try {
    const img = await createImageBitmap(file);
    const scale = Math.min(1, EXTRACT.pictureSide / Math.max(img.width, img.height));
    const canvas = document.createElement("canvas");
    canvas.width = Math.round(img.width * scale);
    canvas.height = Math.round(img.height * scale);
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = "#fff"; // a see-through PNG would turn black
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
    await savePicture(job, { key: `pic-${title}`, page: 0, image: canvasToJpeg(canvas, 0.88), kind: "", title });
  } catch (e) {
    if (e.stopped || e.status === 401) throw e;
    job.problems.push(`${title}: ${e.message}`);
  }
}

/* ---- The maps in this campaign's book ---- */

const BOOK_MAP_KINDS = { macro: "World or city", local: "Streets", battle: "Inside a place (battle grid)" };

async function openBookMaps(spoilers = false) {
  openTablePopup("📖 Maps from the Book", { kind: "book-maps" }, `<div class="popup-note">Opening the map case...</div>`);
  const popup = tablePopup;
  let data;
  try {
    data = await apiFetch(campaignPath(`/book-maps${spoilers ? "?spoilers=true" : ""}`));
  } catch (e) {
    if (tablePopup === popup) setTablePopupBody(`<div class="popup-note">${escapeHtml(e.message)}</div>`);
    return;
  }
  if (tablePopup !== popup) return;
  popup.maps = data.maps || [];
  if (!data.count) {
    return setTablePopupBody(`
      <div>No maps have been taken out of this campaign's book yet.</div>
      <div class="popup-note admin-only">You'll need the book's PDF. It only has to be done once.</div>
      <button class="gold admin-only" onclick="openExtractor()">📥 Open the Book Extractor</button>`);
  }
  const { macro, local, battle } = data.by_scale;
  setTablePopupBody(`
    <div>${plural(data.count, "map")} loaded: ${macro} of worlds and cities, ${local} of streets, and ${battle} of the insides of places.</div>
    <div class="popup-note">The DM unrolls each one when your party gets there, and copies the insides of places onto the battle grid.</div>
    <div class="popup-section">
      <h4>Your party has seen</h4>
      ${data.shown.length ? data.shown.map(m => `
        <div class="offer-row"><div class="offer-text"><strong>${escapeHtml(m.title)}</strong></div>
          <button class="admin-only" data-map="${escapeHtml(m.map_id)}" onclick="showBookMap(this.dataset.map)">Put it up</button></div>`).join("")
        : `<div class="popup-note">None yet.</div>`}
    </div>
    ${spoilers ? `
    <div class="popup-section">
      <h4>Everything in the book</h4>
      ${popup.maps.map(m => `
        <div class="offer-row" style="flex-wrap:wrap;">
          <div class="offer-text" style="flex:1 0 100%;"><strong>${escapeHtml(m.title)}</strong>
            <div class="popup-note">Page ${m.page}${m.part_of ? ` • ${escapeHtml(m.part_of)}` : ""}${m.is_shown ? " • shown" : ""}${!m.can_show && m.scale !== "battle" ? " • no copy without secrets, so it can't be shown" : ""}</div></div>
          <select data-map="${escapeHtml(m.map_id)}" aria-label="Kind of map" style="flex:1 0 100%; min-width:0;" onchange="changeBookMap(this)">${Object.entries(BOOK_MAP_KINDS).map(([k, t]) => `<option value="${k}" ${k === m.scale ? "selected" : ""}>${t}</option>`).join("")}</select>
          <button data-map="${escapeHtml(m.map_id)}" onclick="viewBookMap(this.dataset.map)">Look</button>
          ${m.can_show ? `<button data-map="${escapeHtml(m.map_id)}" onclick="showBookMap(this.dataset.map)">Show everyone</button>` : ""}
          <button class="danger" data-map="${escapeHtml(m.map_id)}" onclick="openRemoveBookMap(this.dataset.map)">Remove</button>
        </div>`).join("")}
    </div>` : `
    <button class="admin-only" onclick="openBookMaps(true)">👁 List every map (spoilers)</button>`}
    <button class="admin-only" onclick="openExtractor()">📥 Load more from a book</button>
  `);
}

async function showBookMap(mapId) {
  const res = await runTableAction(() => apiFetch(campaignPath(`/book-maps/${encodeURIComponent(mapId)}/show`), "POST"));
  if (!res) return;
  closeTablePopup();
  setMapScale(res.scale);
  showToast(`${res.title} is on the table.`);
}

async function viewBookMap(mapId) {
  const res = await runTableAction(() => apiFetch(campaignPath(`/book-maps/${encodeURIComponent(mapId)}/image`)));
  if (res) openLightbox(res.image_data_url, res.title, `${mapId}.jpg`);
}

async function changeBookMap(sel) {
  await runTableAction(() => apiFetch(campaignPath(`/book-maps/${encodeURIComponent(sel.dataset.map)}`), "PATCH", { scale: sel.value }));
  openBookMaps(true);
}

function openRemoveBookMap(mapId) {
  const m = tablePopup.maps.find(x => x.map_id === mapId);
  openTablePopup("Remove a map", { kind: "remove-book-map", mapId }, `
    <div>This takes <strong>${escapeHtml(m.title)}</strong> out of the app for every campaign that uses this book. Its picture stays in Google Drive.</div>
    ${confirmFieldHtml(m.title, "Remove it", "removeBookMap()")}
    <button class="admin-only" onclick="openBookMaps(true)">Cancel</button>`);
}

async function removeBookMap() {
  const path = campaignPath(`/book-maps/${encodeURIComponent(tablePopup.mapId)}?confirm=${encodeURIComponent(typedName())}`);
  if (await runTableAction(() => apiFetch(path, "DELETE"))) openBookMaps(true);
}
