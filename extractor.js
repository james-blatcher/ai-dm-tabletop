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
  secondPages: 3,           // the same, for pages being redone or looked at a second time
  thumbSide: 1100,
  pictureSide: 2400,
  canvasPixels: 16_000_000, // iPhones draw nothing on a canvas bigger than this
  atOnce: 2,
  busyMinutes: 10           // how long one page waits for a busy AI or Drive
};

// The books being worked through, or the last ones: { jobs, current, running, stop, waiting, unseen }.
// A job is one book: { bookId, title, files, want, state, stage, done, total, counts, problems, failed, ... }
let extraction = null;

const bookPath = (bookId, tail = "") => `/books/${encodeURIComponent(bookId)}${tail}`;
const newBookId = title => title.trim().toLowerCase().replace(/[^a-z0-9]+/g, "_").slice(0, 60).replace(/^_|_$/g, "");
// The server's maps_engine.py saves each book's pictures here. The PDF is too big for the app to save, so someone puts it there.
const bookFolder = bookId => `AI_DM_Vault/Adventure_Books/${bookId}`;
const isBookMap = kind => kind !== "character" && kind !== "item";
const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;

/* ---- Choosing the books and the files ---- */

function openExtractor(again = false) {
  closeSettings();
  if (extraction?.running || (extraction?.unseen && !again)) return renderExtraction();
  const camp = openCampaign();
  const mine = camp ? camp.adventure_book_id || camp.campaign_id : "";
  const unfinished = [...new Set(Object.values(rememberedBooks()).filter(b => !b.done).map(b => b.title))];
  openTablePopup("📥 Book Extractor", { kind: "extractor" }, `
    <div class="popup-note">Reads a campaign book's PDF once. The DM can then look things up in it, and each map, character and object is kept in Google Drive as its own picture. Best on a laptop, with this page left open. You don't need to start a campaign first.</div>
    ${unfinished.length ? `<div class="popup-warning">Not finished last time: ${unfinished.map(escapeHtml).join(", ")}. Choose the same PDFs again to carry on. What's already saved isn't done again.</div>` : ""}
    <div class="field">
      <label for="exFiles">The PDF, from this device. Choose several to queue them up.</label>
      <input id="exFiles" type="file" accept="application/pdf,image/jpeg,image/png" multiple onchange="chooseExtractFiles()" />
      <div class="popup-small">If it's in Google Drive, open it there and download it first. You can also choose map pictures (JPG or PNG).</div>
    </div>
    <div class="field" id="exModeRow" style="display:none;">
      <label for="exMode">You chose several PDFs. What are they?</label>
      <select id="exMode" onchange="showExtractForm()">
        <option value="queue">Different books, done one after another</option>
        <option value="parts">Parts of one book, in page order</option>
      </select>
    </div>
    <div class="popup-section" id="exQueue" style="display:none;"></div>
    <div id="exOne" style="display:contents;">
      <div class="field">
        <label for="exBook">Which book is it?</label>
        <select id="exBook" onchange="this.dataset.picked = 'yes'; checkExtractBook()"></select>
      </div>
      <div class="field" id="exNewRow" style="display:none;">
        <label for="exTitle">The new book's name</label>
        <input id="exTitle" autocomplete="off" placeholder="e.g. Curse of Strahd" oninput="showBookFolder()" />
      </div>
      <div id="exStatus" class="popup-note" role="status"></div>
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
      <button onclick="openBookGrids(document.getElementById('exBook').value)">⚔ Battle grids: make, check or redo them</button>
      <button onclick="openTidyBook(document.getElementById('exBook').value)">✏️ Fix its name, or remove bad pictures</button>
    </div>
    <button class="gold" id="btnExtract" onclick="startExtraction()">Start</button>
  `);
  const popup = tablePopup;
  fillBookSelect(document.getElementById("exBook"), mine, "+ A new book").then(() => {
    if (tablePopup !== popup) return;
    if (document.getElementById("exFiles").files.length) chooseExtractFiles();
    else checkExtractBook();
  });
}

// Which book each file belongs to, so choosing it again after a reload carries on with the same one
function rememberedBooks() {
  try { return JSON.parse(localStorage.getItem("aidm_extract_books")) || {}; } catch { return {}; }
}

const fileKey = file => `${file.name}_${file.size}`;

function rememberBook(job, done) {
  const books = rememberedBooks();
  job.files.forEach(f => { books[fileKey(f)] = { bookId: job.bookId, title: job.title, done }; });
  try { localStorage.setItem("aidm_extract_books", JSON.stringify(books)); } catch { /* it only saves typing later */ }
}

const isPdf = file => !/^image\//.test(file.type);
const extractFiles = () => [...document.getElementById("exFiles").files];
const queueing = () => extractFiles().filter(isPdf).length > 1 && document.getElementById("exMode").value === "queue";

// The book a file looks like: the one it was before, one already loaded with the same words in its name, or a new one
function guessBook(file) {
  const options = [...document.getElementById("exBook").options].filter(o => o.value);
  const before = rememberedBooks()[fileKey(file)];
  if (before) return { bookId: options.some(o => o.value === before.bookId) ? before.bookId : "", title: before.title };
  const title = file.name.replace(/\.[^.]+$/, "").replace(/[^\p{L}\p{N}'&]+/gu, " ").trim().slice(0, 80);
  const words = s => new Set(s.toLowerCase().match(/[\p{L}\p{N}]{4,}/gu) || []);
  const mine = words(title);
  const same = options.find(o => {
    const theirs = [...words(o.textContent)];
    return theirs.length && theirs.every(w => mine.has(w));
  });
  return { bookId: same?.value || "", title };
}

function chooseExtractFiles() {
  const sel = document.getElementById("exBook");
  const pdfs = extractFiles().filter(isPdf);
  document.getElementById("exModeRow").style.display = pdfs.length > 1 ? "" : "none";
  if (sel.disabled) return; // the list of books is still loading, and this runs again when it's there
  const before = pdfs.map(f => rememberedBooks()[fileKey(f)]?.bookId);
  document.getElementById("exMode").value = pdfs.length > 1 && before[0] && before.every(b => b === before[0]) ? "parts" : "queue";
  if (pdfs.length && !sel.dataset.picked) { // a book someone picked themselves is left alone
    const guess = guessBook(pdfs[0]);
    sel.value = guess.bookId;
    document.getElementById("exTitle").value = guess.title;
  }
  document.getElementById("exQueue").innerHTML = `<h4>${plural(pdfs.length, "book")}, done in this order</h4>` + pdfs.map((file, i) => {
    const guess = guessBook(file);
    return `
    <div class="field" data-queue="${i}">
      <label for="exQBook${i}">${i + 1}. ${escapeHtml(file.name)}</label>
      <select id="exQBook${i}" onchange="showQueueRow(${i})">${sel.innerHTML}</select>
      <input id="exQTitle${i}" aria-label="Name of book ${i + 1}" autocomplete="off" value="${escapeHtml(guess.title)}" oninput="showQueueRow(${i})" />
      <div class="popup-small" id="exQFolder${i}"></div>
    </div>`;
  }).join("");
  pdfs.forEach((file, i) => {
    document.getElementById(`exQBook${i}`).value = guessBook(file).bookId;
    showQueueRow(i);
  });
  showExtractForm();
}

function showQueueRow(i) {
  const book = document.getElementById(`exQBook${i}`).value;
  const title = document.getElementById(`exQTitle${i}`);
  title.style.display = book ? "none" : "";
  const bookId = book || newBookId(title.value);
  document.getElementById(`exQFolder${i}`).textContent = bookId ? `Google Drive folder: ${bookFolder(bookId)}` : "Give this book a name.";
}

function showExtractForm() {
  const many = queueing();
  document.getElementById("exQueue").style.display = many ? "" : "none";
  document.getElementById("exOne").style.display = many ? "none" : "contents";
  checkExtractBook();
}

function showBookFolder() {
  const bookId = document.getElementById("exBook").value || newBookId(fieldValue("exTitle"));
  document.getElementById("exFolder").innerHTML = bookId
    ? `The PDF itself isn't saved for you, because it's too big to send. To keep it with the book, put it in this Google Drive folder: <strong>${escapeHtml(bookFolder(bookId))}</strong>` : "";
}

// The button says what it's about to do, so a missed box shows before it's pressed
function labelExtractStart() {
  const button = document.getElementById("btnExtract");
  if (queueing()) return void (button.textContent = `Start all ${extractFiles().filter(isPdf).length} books`);
  const pages = parsePages(fieldValue("exPages"));
  const saved = document.getElementById("exRedo").dataset.saved === "yes";
  button.textContent = !pages ? "Write the pages like 12, 45-47"
    : pages.length ? `Redo ${plural(pages.length, "page")}`
    : document.getElementById("exAgain").checked ? "Redo every page"
    : saved ? "Look for anything not saved yet" : "Start";
}

async function checkExtractBook() {
  const popup = tablePopup;
  const many = queueing();
  const bookId = many ? "" : document.getElementById("exBook").value;
  const note = document.getElementById("exStatus");
  const text = document.getElementById("exText");
  const label = document.getElementById("exTextLabel");
  document.getElementById("exNewRow").style.display = bookId ? "none" : "";
  if (text.disabled) text.checked = true;
  text.disabled = false;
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
    if (tablePopup !== popup || queueing() || document.getElementById("exBook").value !== bookId) return;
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
  const files = extractFiles();
  const many = queueing();
  const loaded = new Set([...sel.options].map(o => o.value));
  const want = { text: document.getElementById("exText").checked, maps: document.getElementById("exMaps").checked, people: document.getElementById("exPeople").checked };
  if (!files.length) return showToast("Choose the book's PDF first.");
  if (!want.text && !want.maps && !want.people) return showToast("Tick at least one thing to take out.");
  if (many && !files.every(isPdf)) return showToast("Choose map pictures by themselves, so it's clear which book they're from.", 5000);
  const read = (select, title, theirFiles) => ({
    bookId: select.value || newBookId(title), title: select.value ? select.selectedOptions[0].textContent : title.trim(), isNew: !select.value, files: theirFiles
  });
  const books = many ? files.map((f, i) => read(document.getElementById(`exQBook${i}`), fieldValue(`exQTitle${i}`), [f])) : [read(sel, fieldValue("exTitle"), files)];
  for (const [i, b] of books.entries()) {
    if (!b.bookId) return showToast(many ? `Give book ${i + 1} a name first.` : "Give the new book a name first.");
    if (b.isNew && loaded.has(b.bookId)) return showToast(`There's already a book called ${b.title}. Pick it from the list.`, 5000);
    if (books.findIndex(x => x.bookId === b.bookId) < i) return showToast(`Two of these are called ${b.title}. Give each book its own name.`, 5000);
  }
  const pages = many ? [] : parsePages(fieldValue("exPages"));
  if (!pages) return showToast("Write the pages like 12, 45-47.");
  if (pages.length) want.text = false;
  const again = !many && document.getElementById("exAgain").checked;
  runQueue(books.map(b => newJob({ bookId: b.bookId, title: b.title, files: b.files, want: { ...want }, pages, again })));
}

const newJob = job => ({
  files: [], pages: [], again: false, state: "waiting", stage: "Opening the book", done: 0, total: 0, counts: { text: 0, maps: 0, people: 0, grids: 0 },
  problems: [], savedNow: new Set(), looked: new Set(), noCopy: new Set(), gaps: new Map(), gridCosts: {}, gridsToSee: new Set(), noGrid: new Set(), stop: false, ...job
});

/* ---- Putting a book right ---- */

async function openTidyBook(bookId) {
  openTablePopup("✏️ Fix a Book", { kind: "tidy-book", bookId }, `<div class="popup-note">Opening the book...</div>`);
  const popup = tablePopup;
  let title;
  try {
    ({ title } = await apiFetch(bookPath(bookId)));
  } catch (e) {
    if (tablePopup === popup) setTablePopupBody(`<div class="popup-note">${escapeHtml(e.message)}</div>`);
    return;
  }
  if (tablePopup !== popup) return;
  setTablePopupBody(`
    <div class="popup-section">
      <div class="field">
        <label for="tidyTitle">The book's name</label>
        <input id="tidyTitle" autocomplete="off" maxlength="100" value="${escapeHtml(title)}" />
        <div class="popup-small">Its folder in Google Drive keeps its old name.</div>
      </div>
      <button class="gold" onclick="renameBook()">Save the name</button>
    </div>
    <div class="popup-section">
      <h4>Remove bad pictures</h4>
      <div class="field">
        <label for="tidyPages">Remove the characters and objects from these pages</label>
        <input id="tidyPages" autocomplete="off" placeholder="e.g. 12, 45-47" />
        <div class="popup-small">Count from the PDF's first page. Maps are kept, and so are the picture files in Google Drive. To get a picture back, redo its page.</div>
      </div>
      ${confirmFieldHtml(title, "Remove them", "removeBookPictures()")}
    </div>
    <button onclick="openExtractor(true)">Back</button>`);
}

async function renameBook() {
  const { bookId } = tablePopup;
  const title = fieldValue("tidyTitle").trim();
  if (!title) return showToast("Give the book a name.");
  const res = await runTableAction(() => apiFetch(bookPath(bookId), "PATCH", { title }));
  if (!res) return;
  showToast(`The book is now called ${res.title}.`);
  openTidyBook(bookId);
}

async function removeBookPictures() {
  const { bookId } = tablePopup;
  const pages = parsePages(fieldValue("tidyPages"));
  if (!pages?.length) return showToast("Write the pages like 12, 45-47.");
  const res = await runTableAction(() => apiFetch(bookPath(bookId, "/remove-pictures"), "POST", { pages, confirm: typedName() }));
  if (!res) return;
  showToast(res.removed ? `${plural(res.removed, "picture")} removed.` : "There were no characters or objects saved from those pages.", 5000);
  openTidyBook(bookId);
}

/* ---- Progress ---- */

const needsRetry = job => job.state !== "done" || job.problems.length > 0;

function gotFrom({ counts }) {
  return [
    counts.text ? `${plural(counts.text, "page")} of text` : "", counts.maps ? plural(counts.maps, "map") : "",
    counts.people ? plural(counts.people, "picture") + " of characters and objects" : "",
    counts.grids ? plural(counts.grids, "battle grid") : ""
  ].filter(Boolean).join(", ");
}

function bookResult(job, many) {
  const { problems } = job;
  const got = gotFrom(job);
  const gaps = [...job.gaps.values()].flat();
  const heading = job.state === "waiting" ? "Not started" : job.state === "stopped" ? "Stopped" : job.failed ? "It stopped early" : problems.length ? "Finished, with some missing" : "Finished";
  return `
    <div role="status"><strong>${many ? `${escapeHtml(job.title)}: ${heading.toLowerCase()}` : heading}</strong></div>
    ${job.failed ? `<div class="popup-warning">${escapeHtml(job.failed)}</div>` : ""}
    <div>${got ? `Saved this time: ${got}.` : "Nothing new was saved."}${job.skipped ? ` ${plural(job.skipped, "picture")} had been saved before.` : ""}</div>
    ${!many && !got && job.skipped ? `<div class="popup-warning">No pages were chosen to redo, so the saved pictures were left as they were. To replace some, press Do another and fill in "Redo only these pages".</div>` : ""}
    ${problems.length ? `<div class="popup-warning">${plural(problems.length, "part")} couldn't be saved.<br />${problems.slice(0, 5).map(escapeHtml).join("<br />")}</div>` : ""}
    ${gaps.length ? `<div class="popup-warning">Going by the numbers printed in the book, ${gaps.length === 1 ? "this map wasn't" : "these maps weren't"} found: ${gaps.map(escapeHtml).join(", ")}. If you can see one in the PDF, put its page in "Redo only these pages".</div>` : ""}
    ${job.noCopy.size ? `<div class="popup-note">${plural(job.noCopy.size, "map")} couldn't be cleaned of the DM's secrets, so ${job.noCopy.size === 1 ? "it stays" : "they stay"} hidden from players.</div>` : ""}
    ${gridResult(job)}
    ${!job.files.length ? "" : `<div class="popup-note">Put the PDF in this Google Drive folder if it isn't there already, and make the folder if you can't see it: <strong>${escapeHtml(bookFolder(job.bookId))}</strong></div>`}`;
}

function renderExtraction() {
  const { jobs, running, stop } = extraction;
  const many = jobs.length > 1;
  if (tablePopup?.kind !== "extracting") openTablePopup("📥 Book Extractor", { kind: "extracting" }, "");
  if (running) {
    const job = extraction.current;
    const got = gotFrom(job);
    const marks = { waiting: "○ waiting", running: "▶ now", done: "✓ finished", stopped: "stopped" };
    return setTablePopupBody(`
    ${many ? `<div class="popup-section"><h4>Book ${jobs.indexOf(job) + 1} of ${jobs.length}</h4>${jobs.map(j =>
      `<div class="popup-note">${escapeHtml(j.title)}: ${j.state === "running" ? marks.running : j.failed || j.problems.length ? "some missing, tried again at the end" : marks[j.state]}</div>`).join("")}</div>` : ""}
    <div role="status"><strong>${escapeHtml(job.stage)}</strong>${job.total ? ` (${job.done} of ${job.total})` : "..."}</div>
    <progress ${job.total ? `value="${job.done}" max="${job.total}"` : ""} aria-label="${escapeHtml(job.stage)}"></progress>
    ${extraction.waiting ? `<div class="popup-warning">${escapeHtml(extraction.waiting)}</div>` : ""}
    <div class="popup-note">${got ? `Saved so far: ${got}.` : "Nothing saved yet."}</div>
    <div class="popup-note"><strong>Leave this page on the screen, with the laptop plugged in and its lid open.</strong> That keeps the laptop awake. In the background the work goes on, but the laptop may fall asleep and pause it. You can close this pop-up. If the page is closed or reloaded, ${job.files.length ? "choose the same PDFs again" : "press the same button again"} and it carries on from what was saved.</div>
    <button ${stop ? "disabled" : ""} onclick="stopExtraction()">${stop ? "Stopping..." : many ? "Stop all" : "Stop"}</button>`);
  }
  extraction.unseen = false;
  const missing = jobs.filter(j => needsRetry(j) && !j.hopeless);
  setTablePopupBody(`
    ${jobs.map(j => many ? `<div class="popup-section">${bookResult(j, true)}</div>` : bookResult(j, false)).join("")}
    ${jobs.some(j => j.files.length) ? `<div class="popup-note">The DM uses what was saved from now on. Maps stay hidden until your party reaches them. For a new campaign, choose ${many ? "one of these" : `<strong>${escapeHtml(jobs[0].title)}</strong>`} as its adventure book.</div>` : ""}
    ${missing.length ? `<button class="gold" onclick="retryExtraction()">Retry only what's missing</button>` : ""}
    <button class="${missing.length ? "" : "gold"}" onclick="openExtractor(true)">Do another</button>
    <button onclick="closeTablePopup()">Close</button>
  `);
}

function showExtraction() {
  if (tablePopup?.kind === "extracting" && !extraction.stop) renderExtraction();
}

function extractStep(job, stage, done, total) {
  Object.assign(job, { stage, done, total });
  showExtraction();
}

function stopExtraction() {
  extraction.stop = true;
  extraction.jobs.forEach(j => { j.stop = true; });
  renderExtraction();
}

function retryExtraction() {
  if (!extraction.running) runQueue(extraction.jobs);
}

/* ---- Trying again ---- */

const extractStopped = () => Object.assign(new Error("Stopped"), { stopped: true });

async function extractPause(job, ms) {
  for (const until = Date.now() + ms; Date.now() < until;) {
    if (job.stop) throw extractStopped();
    await new Promise(r => setTimeout(r, Math.min(1000, ms)));
  }
}

// Nobody may be watching, so nothing is allowed to hang for ever
function within(minutes, work, message) {
  let timer;
  const late = new Promise((_, no) => { timer = setTimeout(() => no(new Error(message)), minutes * 60_000); });
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
}

async function serverAnswers() {
  try {
    return (await within(1, fetch(`${config.apiUrl}/health`, { cache: "no-store" }), "No answer")).ok;
  } catch {
    return false;
  }
}

function extractWaiting(text) {
  if (extraction.waiting === text) return;
  extraction.waiting = text;
  showExtraction();
}

// Keeps trying through a lost connection for as long as it lasts, through a busy AI or Drive for a while, and three times for
// anything else. The server's own "no" won't change by asking again.
async function extractTry(job, work) {
  let busySince = 0;
  for (let go = 1; ; go++) {
    if (job.stop) throw extractStopped();
    try {
      const answer = await within(8, work(), "The server took too long to answer");
      job.busyInARow = 0;
      extractWaiting("");
      return answer;
    } catch (e) {
      const aiReason = /\(Reason: (\w+)/.exec(e.message)?.[1];
      if (e.status >= 400 && e.status < 500 && ![402, 408, 429].includes(e.status) && !aiReason) throw e;
      if (!e.status && !(await serverAnswers())) {
        for (let wait = 5; !(await serverAnswers()); wait = Math.min(60, wait * 2)) {
          extractWaiting("The connection to the server is lost. It carries on by itself when it's back.");
          await extractPause(job, wait * 1000);
        }
        extractWaiting("");
        busySince = go = 0; // a lost connection doesn't use up any tries
        continue;
      }
      const busy = e.status === 402 || e.status === 429 || e.status >= 500 || /ServerError|ClientError|Timeout|Connect|Protocol|ReadError/.test(aiReason || "");
      if (!busy) {
        if (go >= 3) throw e;
        await extractPause(job, go * 2000);
        continue;
      }
      busySince ||= Date.now();
      if (Date.now() - busySince > EXTRACT.busyMinutes * 60_000) {
        extractWaiting("");
        job.busyInARow = (job.busyInARow || 0) + 1;
        // Three in a row means it isn't about one page, so the book waits for the second round
        throw Object.assign(e, { giveUp: job.busyInARow >= 3 });
      }
      extractWaiting(e.status === 402 ? "The Google AI credit has run out. Top it up and this carries on by itself." : "The AI or Google Drive is busy. Trying again shortly.");
      await extractPause(job, Math.min(120, 5 * 2 ** (go - 1)) * 1000);
    }
  }
}

const endsBook = e => e.stopped || e.giveUp || e.status === 401;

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
        if (endsBook(e)) fatal ||= e;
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

// Every book in turn, then one more round for whatever didn't work. A book that fails doesn't stop the others.
async function runQueue(jobs) {
  extraction = { jobs, current: jobs[0], running: true, stop: false, waiting: "", unseen: false };
  jobs.forEach(j => {
    j.stop = false;
    j.busyInARow = 0;
    if (needsRetry(j)) rememberBook(j, false);
  });
  let awake = null;
  const stayAwake = async () => {
    if (document.visibilityState === "visible") awake = await navigator.wakeLock?.request("screen").catch(() => null);
  };
  window.addEventListener("beforeunload", keepPageOpen);
  document.addEventListener("visibilitychange", stayAwake);
  stayAwake();
  renderExtraction();
  let signedOut = false;
  for (let round = 1; round <= 2; round++) {
    for (const job of jobs) {
      if (extraction.stop || signedOut || !(needsRetry(job) || job.noCopy.size && round === 2) || job.hopeless) continue;
      extraction.current = job;
      signedOut = await extractBook(job);
    }
  }
  window.removeEventListener("beforeunload", keepPageOpen);
  document.removeEventListener("visibilitychange", stayAwake);
  awake?.release().catch(() => {});
  extraction.running = false;
  extraction.waiting = "";
  extraction.unseen = true;
  if (tablePopup?.kind === "extracting") renderExtraction();
  else showToast(jobs.some(needsRetry) ? "The book extractor has stopped, with some missing. Open it to see." : "The book extractor has finished. Open it to see what it saved.", 6000);
}

// Returns true if the person has been signed out, when nothing else can be done either
async function extractBook(job) {
  // A second go only does what the first one didn't
  const retry = job.state !== "waiting";
  Object.assign(job, { state: "running", failed: "", problems: [], skipped: 0 });
  extractStep(job, "Opening the book", 0, 0);
  let signedOut = false;
  try {
    const status = await extractTry(job, () => apiFetch(bookPath(job.bookId)));
    if (status.text_is_complete) job.want.text = false;
    // Pictures someone removed count as done, or carrying on would bring them back
    const saved = new Set(job.again || job.pages.length ? job.savedNow : [...status.saved, ...status.removed || []]);
    if (retry) job.noCopy.forEach(key => saved.delete(key));
    let first = 1;
    for (const file of job.files) {
      if (job.stop) throw extractStopped();
      if (!isPdf(file)) {
        if (!job.savedNow.has(file)) await extractPicture(job, file);
        continue;
      }
      // A file named like "Book p26-50.pdf" starts at page 26. Otherwise files follow on from each other.
      const range = file.name.match(/(\d+)\s*(?:-|–|_|to)\s*(\d+)\D*$/i);
      if (range && Number(range[1]) && Number(range[2]) > Number(range[1]) && job.files.length > 1) first = Number(range[1]);
      extractStep(job, "Opening the book", 0, 0);
      const pdfjs = await import("./vendor/pdfjs/pdf.min.mjs");
      pdfjs.GlobalWorkerOptions.workerSrc = new URL("./vendor/pdfjs/pdf.worker.min.mjs", document.baseURI).href;
      const task = pdfjs.getDocument({ data: await file.arrayBuffer(), isEvalSupported: false });
      try {
        const pdf = await task.promise;
        if (job.want.text) {
          try {
            await extractText(job, file, pdf.numPages, first, status.sections);
          } catch (e) {
            if (endsBook(e)) throw e;
            const locked = /encrypted/i.test(e.message);
            job.textLocked ||= locked;
            job.problems.push(locked ? "Text: this PDF is locked against copying, so the DM can't search it. An unlocked copy would work." : `Text: ${e.message}`);
          }
        }
        if (job.want.maps || job.want.people) await extractPictures(job, file, pdf, first, saved);
        first += pdf.numPages;
      } finally {
        await task.destroy().catch(() => {}); // gives back the memory before the next book
      }
    }
    if (job.want.grids) await makeGrids(job); // Improve, or Compare's "Make it again". An import never asks for it
    job.state = "done";
    job.hopeless = job.textLocked && job.problems.length === 1;
  } catch (e) {
    job.state = e.stopped ? "stopped" : "failed";
    signedOut = e.status === 401;
    job.hopeless = e.name === "PasswordException" || e.name === "InvalidPDFException";
    if (!e.stopped) job.failed = e.name === "PasswordException" ? "That PDF needs a password, so it can't be read." : e.name === "InvalidPDFException" ? "That file isn't a PDF this page can open."
      : signedOut ? "You've been signed out. Sign in again, then retry." : e.message;
  }
  if (!needsRetry(job) || job.hopeless) rememberBook(job, true);
  return signedOut;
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
  // "print" draws without waiting for the screen, so it carries on when this page is in the background
  const drawing = page.render({ canvasContext: canvas.getContext("2d"), viewport, intent: "print" });
  try {
    await within(5, drawing.promise, "this device took too long to draw it");
  } catch (e) {
    drawing.cancel();
    throw e;
  }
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

// Printed map numbers that were passed over, such as 3.2 when 3.1 and 3.3 were found, with the pages each should be between
function mapGaps(found, pages, first) {
  const chapters = {};
  for (const n of pages) {
    for (const f of found[n] || []) {
      const m = isBookMap(f.kind) && /^map\s+(\w+)\.(\d+)/i.exec(f.name);
      if (m) (chapters[m[1].toUpperCase()] ||= {})[Number(m[2])] ??= first + n - 1;
    }
  }
  return Object.entries(chapters).flatMap(([chapter, at]) => {
    const numbers = Object.keys(at).map(Number); // in order, because they're whole numbers
    return numbers.slice(1).flatMap((next, i) => Array.from({ length: Math.min(20, next - numbers[i] - 1) }, (_, j) =>
      `${chapter}.${numbers[i] + j + 1} (between pages ${at[numbers[i]]} and ${at[next]})`));
  });
}

async function extractPictures(job, file, pdf, first, saved) {
  // What was found is kept on this device, so carrying on doesn't pay the AI to look again
  const store = `aidm_extract_${job.bookId}_${file.name}_${file.size}`;
  let found = {};
  if (!job.again || [...job.looked].some(k => k.startsWith(store))) {
    try { found = JSON.parse(localStorage.getItem(store)) || {}; } catch { /* start fresh */ }
  }
  const all = Array.from({ length: pdf.numPages }, (_, i) => i + 1);
  const wanted = job.pages.length ? all.filter(n => job.pages.includes(first + n - 1)) : all;
  const lookAt = async (stage, list, size, seen) => {
    const batches = [];
    for (let i = 0; i < list.length;) {
      const batch = [list[i++]];
      while (i < list.length && batch.length < size && list[i] === batch.at(-1) + 1) batch.push(list[i++]);
      batches.push(batch);
    }
    extractStep(job, stage, 0, batches.length);
    await extractEach(job, batches, b => `Looking through pages ${first + b[0] - 1} to ${first + b.at(-1) - 1}`, async batch => {
      const peek = batch.at(-1) < pdf.numPages;
      const pages = [];
      for (const n of peek ? [...batch, batch.at(-1) + 1] : batch) {
        pages.push({ page: n, image: canvasToJpeg(await drawPage(pdf, n, EXTRACT.thumbSide), 0.72) });
      }
      const res = await extractTry(job, () => apiFetch("/books/find-pictures", "POST", { pages, last_is_peek: peek }));
      batch.forEach(n => { found[n] = []; seen(n); });
      res.pictures.forEach(p => found[p.page].push(p));
      try { localStorage.setItem(store, JSON.stringify(found)); } catch { /* it only saves time later */ }
    });
  };
  await lookAt("Looking for pictures", wanted.filter(n => job.pages.length ? !job.looked.has(store + n) : !found[n]),
    job.pages.length ? EXTRACT.secondPages : EXTRACT.findPages, n => job.looked.add(store + n));
  // The AI sometimes finds nothing in a whole batch that has maps in it, so empty pages get one more look in smaller groups
  if (!job.pages.length) {
    const twice = found.twice ||= {};
    await lookAt("Looking again at pages where nothing was found", wanted.filter(n => found[n] && !found[n].length && !twice[n]), EXTRACT.secondPages, n => { twice[n] = 1; });
    if (job.want.maps) job.gaps.set(file, mapGaps(found, wanted, first));
  }

  const todo = [];
  for (const n of wanted) {
    if (job.pages.length ? !job.looked.has(store + n) : !found[n]) continue; // couldn't be looked at, which is already noted
    let list = found[n];
    if (job.pages.length && job.want.maps && !list.some(f => isBookMap(f.kind))) list = [...list, { box: [0, 0, 1000, 1000], kind: "" }];
    // The right-hand half of a map that started on the page before goes with that one
    const half = (found[n - 1] || []).some(f => f.continues) ? (found[n] || []).findIndex(f => isBookMap(f.kind)) : -1;
    list.forEach((f, i) => {
      const key = `p${String(first + n - 1).padStart(3, "0")}-${i + 1}`;
      if (!(isBookMap(f.kind) ? job.want.maps : job.want.people) || (i === half && wanted.includes(n - 1))) return;
      if (saved.has(key)) job.skipped += job.savedNow.has(key) ? 0 : 1;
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
  const res = await extractTry(job, () => apiFetch(bookPath(job.bookId, map ? "/maps" : "/pictures"), "POST",
    map ? { key, page, image, title, scale: kind } : { key, page, image, name, kind, description }));
  if (!job.savedNow.has(key)) job.counts[map ? "maps" : "people"]++;
  job.savedNow.add(key);
  if (res.player_copy_failed) job.noCopy.add(key);
  else job.noCopy.delete(key);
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
    job.savedNow.add(file);
  } catch (e) {
    if (endsBook(e)) throw e;
    job.problems.push(`${title}: ${e.message}`);
  }
}

/* ---- Battle grids copied from the book's maps ----
   The server does one step for each request, and remembers where it got to. Pages are named here, never places, because the people pressing
   the buttons are playing the campaign. Only comparing one with the map shows it, for someone who has said yes to that. */

// Google doubles the price on 01/01/2027. The figures are a guess until some have been made.
const gridCostText = () => `The AI reads each map in small pieces and checks them, so this costs more than the rest: a guess is ${Date.now() < Date.UTC(2027, 0, 1) ? "10p to 80p for each map, and double that from 01/01/2027" : "20p to £1.60 for each map"}. Big dungeons cost the most.`;
const dollars = n => n < 0.01 ? "less than 1 cent" : `about $${n.toFixed(2)}`;
const GRID_STAGES = { read: "reading the map", furnish: "finding the furniture", check: "comparing it with the book", recheck: "checking what changed" };

async function makeGrids(job) {
  extractStep(job, "Finding the maps", 0, 0);
  const { maps } = await extractTry(job, () => apiFetch(bookPath(job.bookId, "/grids")));
  const todo = maps.filter(m => job.improve ? m.improvable && !m.improve_costs : job.only ? job.only === m.map_id && !job.counts.grids
    : ["none", "making"].includes(m.state) && (!job.pages.length || job.pages.includes(m.page)));
  for (const [i, m] of todo.entries()) {
    const name = `Battle grid ${i + 1} of ${todo.length} (page ${m.page})`;
    let restart = Boolean(job.restart);
    const free = !restart && m.improvable && !m.improve_costs;
    extractStep(job, `${name}: measuring the squares`, 0, 0);
    try {
      for (;;) {
        const res = await extractTry(job, () => apiFetch(bookPath(job.bookId, `/maps/${encodeURIComponent(m.map_id)}/grid`), "POST", { restart, note: job.note || "" }));
        restart = job.restart = false;
        job.gridCosts[m.map_id] = free ? 0 : res.dollars;
        if (!res.finished) {
          extractStep(job, `${name}: ${GRID_STAGES[res.stage] || "working on it"}`, res.done, res.of);
          continue;
        }
        if (res.state === "unsuitable") job.noGrid.add(m.page);
        else job.counts.grids++;
        if (res.state === "look") job.gridsToSee.add(m.page);
        break;
      }
    } catch (e) {
      if (endsBook(e)) throw e;
      job.problems.push(`Battle grid for page ${m.page}: ${e.message}`);
    }
  }
}

const pageList = pages => `${pages.size === 1 ? "page" : "pages"} ${[...pages].sort((a, b) => a - b).join(", ")}`;

function gridResult(job) {
  const spent = Object.values(job.gridCosts).reduce((a, b) => a + b, 0);
  if (!Object.keys(job.gridCosts).length) return "";
  return `
    <div class="popup-note">${!spent ? "That used no AI credit." : `The battle grids cost ${dollars(spent)}. The AI compared each one with its map as it went.`}</div>
    ${job.gridsToSee.size ? `<div class="popup-warning">Worth comparing yourselves, because something didn't quite add up: ${pageList(job.gridsToSee)}.</div>` : ""}
    ${job.noGrid.size ? `<div class="popup-note">No floor plan with squares was found on ${pageList(job.noGrid)}, so the DM copies that by eye, as before.</div>` : ""}
    <button data-book="${escapeHtml(job.bookId)}" onclick="openBookGrids(this.dataset.book)">⚔ See or check the battle grids</button>`;
}

function gridStateText(m) {
  if (m.state === "none") return "Not made yet";
  if (m.state === "making") return "Started, but not finished";
  if (m.state === "unsuitable") return "No floor plan with squares was found";
  if (m.improvable) return m.improve_costs ? "Ready, but made before furniture was added and doors were put right" : "Ready, but it can be made more exact for free";
  if (m.made_by) return `${m.checked_by ? `✓ Checked by ${m.checked_by}` : "Ready"}, made by ${m.made_by}`;
  return m.checked_by ? `✓ Ready, and checked by ${m.checked_by}` : m.state === "look" ? "⚠ Ready, but worth comparing with the book" : "Ready";
}

async function openBookGrids(bookId) {
  if (extraction?.running) return renderExtraction();
  openTablePopup("⚔ Battle Grids from the Book", { kind: "book-grids", bookId }, `<div class="popup-note">Opening the book...</div>`);
  const popup = tablePopup;
  let data;
  try {
    data = await apiFetch(bookPath(bookId, "/grids"));
  } catch (e) {
    if (tablePopup === popup) setTablePopupBody(`<div class="popup-note">${escapeHtml(e.message)}</div>`);
    return;
  }
  if (tablePopup !== popup) return;
  const { maps, title, job } = data;
  popup.title = title;
  popup.maps = maps;
  popup.job = job;
  const busy = gridJobBusy(job);
  if (job && !job.other_book) rememberGridJob(busy ? bookId : "");
  if (busy) watchGridJob(popup);
  const left = maps.filter(m => ["none", "making"].includes(m.state)).length;
  const made = maps.filter(m => ["good", "look"].includes(m.state));
  const older = made.filter(m => m.improve_costs).length;
  const free = made.filter(m => m.improvable && !m.improve_costs).length;
  // Two maps on one page are told apart by a letter
  const label = m => {
    const same = maps.filter(x => x.page === m.page);
    return `Page ${m.page}${same.length > 1 ? ` (${String.fromCharCode(97 + same.indexOf(m))})` : ""}`;
  };
  if (!maps.length) {
    return setTablePopupBody(`<div>No maps of the insides of places have been taken out of ${escapeHtml(title)} yet.</div>
      <button class="gold" onclick="openExtractor(true)">📥 Open the Book Extractor</button>`);
  }
  setTablePopupBody(`
    <div>Each indoor map in <strong>${escapeHtml(title)}</strong> can have a battle grid, copied square by square. When your party gets there, the DM puts up a fresh copy of it, under the fog, instead of drawing its own. Playing on it never changes the saved one, and every campaign that uses this book shares it.</div>
    <div role="status"><strong>${made.length} of ${maps.length} ready.</strong></div>
    <div id="gridJob">${gridJobHtml(job)}</div>
    ${busy ? "" : `
    <button class="gold" id="btnLoadGrids" onclick="loadGrids()">📥 Load grids from Google Drive</button>
    <div class="popup-note">For grids Claude has made and put in the book's Grids folder. It's free, uses no AI, and only needs doing once for each batch.</div>`}
    ${left && !busy ? `
    <details><summary>Have the app make them instead</summary>
    <div class="popup-note">This is slow, less exact and uses your AI credit. ${gridCostText()}${gridCost(maps) ? ` The ones made so far cost ${dollars(gridCost(maps))} each.` : " Try one first, to see what it really costs."}</div>
    <button class="gold" onclick="askGridJob()">${job && !job.again && job.state !== "done" ? `Carry on with the ${left} left` : `Make ${left === 1 ? "the last one" : `all ${left}`}`}</button></details>` : ""}
    ${free && !busy ? `<div class="popup-note"><strong>Improving is free.</strong> The app measures the map again, without the AI. In dungeons with hatched rock, that puts right the shape of the corridors, the water, the doors, and squares cut in half by a slanting wall. It also takes out windows, and works out which squares belong to each numbered area.</div>
    <button class="gold" onclick="improveGrids()">Improve ${free === 1 ? "the one made earlier" : `the ${free} made earlier`}</button>` : ""}
    ${older && !busy ? `<div class="popup-note"><strong>Improve</strong> puts an earlier grid's doors and walls right, takes out its windows, adds its furniture and works out which squares belong to each numbered area. It doesn't read the walls again, so it costs much less than making one: a guess is under 10p for a small map.</div>` : ""}
    <div class="popup-section">
      <h4>By page, so nothing is given away</h4>
      ${maps.map(m => `
        <div class="offer-row">
          <div class="offer-text"><strong>${label(m)}</strong><div class="popup-note">${escapeHtml(gridStateText(m))}${m.dollars ? ` • ${dollars(m.dollars)}` : ""}</div></div>
          ${m.improvable && !busy ? `<button class="gold" data-map="${escapeHtml(m.map_id)}" onclick="startGrids(this.dataset.map)">Improve</button>` : ""}
          ${["good", "look"].includes(m.state) ? `<button data-map="${escapeHtml(m.map_id)}" data-label="${label(m)}" onclick="askCompareGrid(this.dataset.map, this.dataset.label)">Compare</button>`
            : ""}
        </div>`).join("")}
    </div>
    ${made.filter(m => !m.made_by).length > 1 && !busy ? `<button onclick="askGridJob(true)">Make them all again...</button>` : ""}`);
}

/* ---- Making them all on the server, with the app closed ---- */

const gridJobBusy = job => ["running", "stopping"].includes(job?.state);

// What one has cost so far, at today's price
function gridCost(maps) {
  const spent = maps.filter(m => ["good", "look"].includes(m.state)).map(m => m.dollars).filter(Boolean);
  return spent.length ? spent.reduce((a, b) => a + b, 0) / spent.length : 0;
}

// Puts in the grids made outside the app, from the book's Grids folder in Drive. No AI, so it costs nothing.
async function loadGrids() {
  const popup = tablePopup;
  const button = document.getElementById("btnLoadGrids");
  button.disabled = true;
  button.innerHTML = shimmerHtml("Loading them from Google Drive");
  let said;
  try {
    const { loaded, same, problems } = await apiFetch(bookPath(popup.bookId, "/grids/load"), "POST", {});
    said = `${loaded.length ? `Loaded ${pageList(new Set(loaded))}.` : "Nothing new to load."}${same.length ? ` ${same.length} already in.` : ""}${problems.map(p => ` Page ${p.page} wasn't loaded: ${p.why}.`).join("")}`;
  } catch (e) {
    said = e.message;
  }
  showToast(said, 9000);
  if (tablePopup === popup) openBookGrids(popup.bookId);
}

function gridJobHtml(job) {
  if (!job) return "";
  if (job.other_book) return `<div class="popup-warning">The server is making the battle grids of ${escapeHtml(job.other_book)}. It does one book at a time, so stop that or let it finish first.</div>`;
  const spent = `Spent ${job.dollars ? dollars(job.dollars) : "nothing"} of the $${job.limit} limit.`;
  if (gridJobBusy(job)) {
    const now = !job.page ? "Starting" : `Page ${job.page}: ${GRID_STAGES[job.stage] || "measuring the squares"}`;
    return `
    <div class="popup-section">
      <h4>Working on the server</h4>
      <div role="status"><strong>${job.total - job.left} of ${job.total} done.</strong> ${job.state === "stopping" ? "Stopping after this step, which takes a minute or two." : `${now}${job.pieces ? ` (${job.piece} of ${job.pieces})` : ""}`}</div>
      <progress value="${job.total - job.left + (job.pieces ? job.piece / job.pieces : 0)}" max="${job.total}" aria-label="Battle grids made"></progress>
      ${job.waiting ? `<div class="popup-warning">The AI or Google Drive is busy. It's trying again.</div>` : ""}
      <div class="popup-note">${spent} You can minimise the app, close it or play while this carries on.</div>
      <button class="danger" ${job.state === "stopping" ? "disabled" : ""} onclick="stopGridJob()">${job.state === "stopping" ? "Stopping..." : "Stop conversion"}</button>
    </div>`;
  }
  const missed = job.problems.map(p => `Page ${p.page}: ${p.why}`);
  return `
    <div class="popup-section">
      <h4>${job.state === "done" ? "The last conversion finished" : job.state === "stopped" ? "Conversion stopped" : "The conversion stopped by itself"}</h4>
      ${job.why ? `<div class="popup-warning">${escapeHtml(job.why)}</div>` : ""}
      <div>${plural(job.made, "battle grid")} made. ${spent}${job.left ? " Everything done so far is kept, even on a map it was part way through." : ""}</div>
      ${missed.length ? `<div class="popup-warning">${missed.map(escapeHtml).join("<br />")}</div>` : ""}
      ${job.again && job.left ? `<button class="gold" onclick="askGridJob(true, true)">Carry on making the other ${job.left} again</button>` : ""}
    </div>`;
}

// Looks again every few seconds while the pop-up is open
function watchGridJob(popup) {
  setTimeout(async () => {
    if (tablePopup !== popup) return;
    if (document.visibilityState !== "visible") return watchGridJob(popup);
    try {
      const { job } = await apiFetch(bookPath(popup.bookId, "/grids"));
      if (tablePopup !== popup) return;
      if (job && gridJobBusy(job) && job.left === popup.job.left && job.state === popup.job.state) {
        popup.job = job;
        document.getElementById("gridJob").innerHTML = gridJobHtml(job);
        return watchGridJob(popup);
      }
      openBookGrids(popup.bookId);
    } catch {
      if (tablePopup === popup) watchGridJob(popup);
    }
  }, 5000);
}

function askGridJob(again = false, carryOn = false) {
  if (extraction?.running) return renderExtraction();
  const { bookId, title, maps, job } = tablePopup;
  const count = carryOn ? job.left : maps.filter(m => (again ? ["good", "look"] : ["none", "making"]).includes(m.state)).length;
  const each = gridCost(maps) || (Date.now() < Date.UTC(2027, 0, 1) ? 0.45 : 0.9);
  const limit = Math.min(60, Math.max(2, Math.ceil(count * each * 2)));
  openTablePopup(again ? "Make them all again" : `Make ${count === 1 ? "the last grid" : `all ${count} grids`}`, { kind: "grid-job", bookId, title, again, carryOn }, `
    <div>The server makes ${count === 1 ? "it" : `all ${count}, one at a time`}, so you can minimise the app or close it. Come back here to see how it's getting on, or to stop it. Whatever is done is kept, and starting again carries on from there.</div>
    ${again && !carryOn ? `<div class="popup-warning">This costs the same as making them the first time. Each old grid stays in use until its new one is ready. The new ones will need checking again.</div>` : ""}
    <div class="field">
      <label for="gridLimit">Stop by itself after spending this many dollars</label>
      <input id="gridLimit" type="number" inputmode="decimal" min="1" max="60" step="1" value="${limit}" />
      <div class="popup-small">At ${dollars(each)} each, expect ${dollars(count * each)} altogether. It can go over the limit by a few cents, because it finishes the step it's on.</div>
    </div>
    <div class="popup-note">It also stops if the AI credit runs out, if three maps in a row can't be made, if the AI stays busy for half an hour, or after 12 hours.</div>
    ${again && !carryOn ? confirmFieldHtml(title, "Make them all again", "startGridJob()") : `<button class="gold" id="btnGridJob" onclick="startGridJob()">Start</button>`}
    <button data-book="${escapeHtml(bookId)}" onclick="openBookGrids(this.dataset.book)">Back</button>`);
}

async function startGridJob() {
  const popup = tablePopup;
  const { bookId, again, carryOn } = popup;
  const limit = Number(fieldValue("gridLimit"));
  if (!(limit >= 1 && limit <= 60)) return showToast("Choose a limit between $1 and $60.");
  const confirm = again && !carryOn ? typedName() : "";
  const button = document.getElementById("btnGridJob") || document.getElementById("btnConfirmName");
  button.disabled = true;
  button.textContent = "Starting...";
  try {
    const { job } = await apiFetch(bookPath(bookId, "/grids/start"), "POST", { limit, again, carry_on: carryOn, confirm });
    if (gridJobBusy(job)) rememberGridJob(bookId);
  } catch (e) {
    showToast(e.message, 6000);
  }
  if (tablePopup === popup) openBookGrids(bookId);
}

async function stopGridJob() {
  const popup = tablePopup;
  if (!await runTableAction(() => apiFetch(bookPath(popup.bookId, "/grids/stop"), "POST", {}))) return;
  if (tablePopup === popup) openBookGrids(popup.bookId);
}

function rememberGridJob(bookId) {
  if (bookId) localStorage.setItem("gridJobBook", bookId);
  else localStorage.removeItem("gridJobBook");
}

// Coming back to the app says if it has ended. Asking also starts it again if the server was cut off part way.
async function checkGridJob() {
  const bookId = localStorage.getItem("gridJobBook");
  if (!bookId || document.visibilityState !== "visible" || !connected() || tablePopup?.kind === "book-grids") return;
  try {
    const { job } = await apiFetch(bookPath(bookId, "/grids"));
    if (gridJobBusy(job)) return;
    rememberGridJob("");
    if (job) showToast(job.state === "done" ? "The battle grids are finished." : "Making the battle grids has stopped. Open Maps from the Book to see why.", 6000);
  } catch { /* the next look will do */ }
}
document.addEventListener("visibilitychange", checkGridJob);
setTimeout(checkGridJob, 8000);

function startGrids(mapId = "", restart = false, note = "") {
  if (extraction?.running) return renderExtraction();
  const { bookId, title, maps } = tablePopup;
  const again = restart || maps.find(m => m.map_id === mapId)?.state === "unsuitable";
  runQueue([newJob({ bookId, title, want: { grids: true }, only: mapId, restart: again, note })]);
}

function improveGrids() {
  if (extraction?.running) return renderExtraction();
  const { bookId, title } = tablePopup;
  runQueue([Object.assign(newJob({ bookId, title, want: { grids: true } }), { improve: true })]);
}

function askCompareGrid(mapId, label) {
  const { bookId, title, maps } = tablePopup;
  openTablePopup(`Compare ${label}`, { kind: "compare-grid", bookId, title, maps, mapId, label }, `
    <div class="popup-warning">This shows the whole map from the book beside its grid, with every room, secret door and name on it. If you're playing this campaign, you may want someone else to look.</div>
    <button class="gold" onclick="compareGrid()">Show me anyway</button>
    <button data-book="${escapeHtml(bookId)}" onclick="openBookGrids(this.dataset.book)">Back</button>`);
}

async function compareGrid() {
  const popup = tablePopup;
  const { bookId, mapId } = popup;
  setTablePopupBody(`<div class="popup-note">Laying them side by side...</div>`);
  let data;
  try {
    data = await apiFetch(bookPath(bookId, `/maps/${encodeURIComponent(mapId)}/grid`));
  } catch (e) {
    if (tablePopup === popup) setTablePopupBody(`<div class="popup-note">${escapeHtml(e.message)}</div>`);
    return;
  }
  if (tablePopup !== popup) return;
  setTablePopupBody(`
    <div><strong>${escapeHtml(data.title)}</strong></div>
    ${data.why ? `<div class="popup-warning">What didn't quite add up: ${escapeHtml(data.why)}.</div>` : ""}
    ${data.checked_by ? `<div class="popup-note">✓ Checked by ${escapeHtml(data.checked_by)}.</div>` : ""}
    <div class="popup-note">Tap a picture to make it bigger. Look for rooms, corridors and doors that are missing or in the wrong place. Beds, tables, bars and other big furniture should be there too, to the nearest square. Sofas, benches, chairs and windows are left out on purpose. Each numbered area has its own colour and its number, so check those match the book too. Water is always blue, with the area's colour round the edge. Corridors with no number stay plain.</div>
    ${data.parts.map(p => `
    <div class="popup-section">
      ${data.parts.length > 1 ? `<h4>${escapeHtml(p.name)}</h4>` : ""}
      <div class="compare-grids">
        <figure><img src="${p.map}" alt="The book's map" data-title="The book's map" onclick="openLightboxFromImg(this)" /><figcaption>The book</figcaption></figure>
        <figure><img src="${p.grid}" alt="The battle grid" data-title="The battle grid" onclick="openLightboxFromImg(this)" /><figcaption>The app's grid</figcaption></figure>
      </div>
    </div>`).join("")}
    <button class="gold" onclick="approveGrid()">✓ It's right</button>
    <div class="popup-section">
      <h4>It's wrong</h4>
      <div class="field"><label for="gridNote">What's wrong with it? This helps the AI.</label>
        <input id="gridNote" maxlength="400" autocomplete="off" placeholder="e.g. The bottom left room is missing" /></div>
      <button onclick="startGrids(tablePopup.mapId, true, fieldValue('gridNote').trim())">Make it again</button>
      <div class="popup-small">The one there now is used until the new one is finished. It costs about the same as the first time.</div>
    </div>
    <button data-book="${escapeHtml(bookId)}" onclick="openBookGrids(this.dataset.book)">Back</button>`);
}

async function approveGrid() {
  const { bookId, mapId } = tablePopup;
  if (!await runTableAction(() => apiFetch(bookPath(bookId, `/maps/${encodeURIComponent(mapId)}/grid/approve`), "POST"))) return;
  showToast("Marked as checked.");
  openBookGrids(bookId);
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
    <div class="popup-note">The DM unrolls each one when your party gets there, and puts the insides of places on the battle grid.</div>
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
    ${battle && data.book_id ? `<button class="gold admin-only" data-book="${escapeHtml(data.book_id)}" onclick="openBookGrids(this.dataset.book)">⚔ Battle grids</button>` : ""}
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
