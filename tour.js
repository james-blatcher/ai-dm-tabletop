/* ==========================================================================
   Stage 21: the guided tour for new people. Loaded after app.js and helper.js,
   and uses their helpers.

   It opens by itself once, the first time someone gets to the table on a new
   device. "Show me around" in Settings plays it again. It only points at
   things: nothing is sent, and nothing on the page can be tapped until it ends.
   ========================================================================== */

// "due" on a new device, "done" once it's been finished or skipped.
// A device that was already signed in when the tour arrived isn't new, so it's never interrupted.
if (!tvMode && !localStorage.getItem("aidm_tour")) localStorage.setItem("aidm_tour", connected() ? "done" : "due");

let tour = null; // { step, view, side } while it's open. view and side are where the player was before.
let tourTimer = null; // waiting for the table to be ready, or keeping the gaps over the right things

const tourHero = () => findHeroByName(getActiveSpeaker());
const tourTab = tab => [`nav.bottom-nav [data-view="${tab}"]`, `.side-tabs-desktop [data-side="${tab}"]`];

// at: what to point at. The first one is what the card sits beside. Anything not on the screen is left out.
const TOUR = [
  {
    title: "👋 Welcome to the table",
    text: () => `<p>An AI is your Dungeon Master. It tells the story, plays the monsters and keeps the rules. You say what your hero does.</p>
      <p>Here's a quick look around. It takes about a minute.</p>`
  },
  {
    title: "🎭 Your hero",
    at: () => ["#speakerSelect"],
    text: () => {
      const hero = tourHero();
      if (hero) return `<p>You're playing <strong>${escapeHtml(hero.name)}</strong>. This shows the DM who's talking, so check it before you send.</p>
        <p>Choose <strong>Party</strong> when you all do something together.</p>`;
      return `<p>Pick your hero here, so the DM knows who's talking. Choose <strong>Party</strong> when you all do something together.</p>
        <p>${isPlayer() ? "No hero yet? Open ⚙ Settings and tap <strong>My hero</strong>." : "No hero yet? Add one on the <strong>Party</strong> tab."}</p>`;
    }
  },
  {
    title: "💬 Talk to the DM",
    at: () => ["#chatInput", "#btnSend"],
    text: () => `<p>Type what your hero says or does, then tap <strong>Send</strong>. Plain words are fine: "I listen at the door."</p>
      <p>You can ask things too: "What can I see?" Tap 🎙 to speak instead, or 🤫 to tell the DM a secret.</p>`
  },
  {
    title: "🎲 Roll the dice",
    at: () => ["#btnDiceTray"],
    text: () => `<p>When the DM needs a roll, a pop-up tells you which dice. Roll your own and type in what they land on, or let the app roll.</p>
      <p>The app adds your bonus. High is good. For any other roll, tap 🎲.</p>`
  },
  {
    title: "🛡 Your sheet",
    view: "party",
    at: () => {
      const mine = (currentState?.characters || []).indexOf(tourHero());
      return [`#partyList .party-card:nth-child(${Math.max(0, mine) + 1})`, ...tourTab("party")];
    },
    text: () => `<p>Your health and spell slots are on the <strong>Party</strong> tab. ${document.querySelector("#partyList .party-card") ? "Tap a hero to open the full sheet." : "Tap a hero there to open the full sheet."}</p>
      <p>On the sheet, tap any attack, spell or item to see what it does.</p>`
  },
  {
    title: "⚔ The grid",
    view: "grid",
    at: () => ["#battleViewport", ...tourTab("grid")],
    text: () => `<p>Fights happen here. Each square is 5 ft, so a speed of 30 ft is 6 squares.</p>
      <p>Tap a square to see what's on it. 📏 <strong>Ruler</strong> measures how far away things are.</p>`
  },
  {
    title: "💡 The Helper",
    at: () => prefs.helper ? ["#btnWhatNow", "#helperBar"] : [`[onclick="openSettings()"]`],
    text: () => `<p>New to D&amp;D? The Helper walks you through your turn in a fight. The rest of the time, <strong>💡 What now?</strong> gives you ideas.</p>
      ${prefs.helper ? `<button onclick="tourHelper(false)">✓ The Helper is on. Turn it off</button>` : `<button class="gold" onclick="tourHelper(true)">Turn the Helper on</button>`}
      <p>You can change this in ⚙ Settings.</p>`
  },
  {
    title: "🍺 You're ready",
    at: () => ["#btnStartSession", `.header-actions [onclick="openSettings()"]`],
    text: () => `<p><strong>Start / Recap</strong> sets the scene, or reminds you where you left off.</p>
      ${practising() ? "" : `<p>Never played before? Try a ten-minute adventure on your own first.</p>
      <button class="gold" onclick="endTour(); openPractice()">🎓 Try the practice adventure</button>`}
      <p>⚙ Settings has the <strong>Player guide</strong>, and this tour if you want it again.</p>`
  }
];

/* ---- Opening and closing ---- */

const tourDue = () => !tvMode && localStorage.getItem("aidm_tour") === "due";

// Rolls and letters wait until the tour is over, so two things never ask for attention at once
const tourHolds = () => Boolean(tour) || tourDue();

// Called once someone is at the table. A new player may still be picking a hero, so it waits for that.
function offerTour() {
  if (!tourDue() || tour) return;
  clearInterval(tourTimer);
  tourTimer = setInterval(() => {
    if (!tourDue()) return clearInterval(tourTimer);
    if (currentState && !tablePopup && !localTurnInFlight && !document.querySelector(".modal-backdrop.open, #gate.open, #bossMoment.open")) startTour();
  }, 500);
}

function startTour() {
  clearInterval(tourTimer);
  closeSettings();
  tour = { step: 0, view: document.body.dataset.view, side: currentSideTab };
  tourBackground(true);
  document.getElementById("tour").classList.add("open");
  document.getElementById("chatInput").blur();
  tourTimer = setInterval(placeTour, 300); // the page redraws whenever another player does something
  showTourStep();
}

function endTour() {
  if (!tour) return;
  localStorage.setItem("aidm_tour", "done");
  const { view, side } = tour;
  hideTour();
  switchView(view);
  setSideTab(side);
  askForRolls();
}

// Also used when the sign-in page has to open. The tour isn't marked as done, so it comes back.
function hideTour() {
  if (!tour) return;
  clearInterval(tourTimer);
  tour = null;
  tourBackground(false);
  document.getElementById("tour").classList.remove("open");
}

function tourBackground(off) {
  document.querySelectorAll("header.topbar, .app-shell, nav.bottom-nav").forEach(el => { el.inert = off; });
}

/* ---- The steps ---- */

function moveTour(by) {
  tour.step += by;
  if (tour.step >= TOUR.length) return endTour();
  showTourStep();
}

function tourHelper(on) {
  prefs.helper = on;
  savePrefs();
  showTourStep();
}

function showTourStep() {
  const step = TOUR[tour.step];
  const last = tour.step === TOUR.length - 1;
  switchView(step.view || "chat");
  document.querySelector(".quick-chips").scrollLeft = 0;
  document.getElementById("tourCard").innerHTML = `
    <div class="tour-count">${tour.step + 1} of ${TOUR.length}</div>
    <h2 id="tourTitle">${step.title}</h2>
    <div class="tour-text">${step.text()}</div>
    <div class="tour-buttons">
      <button class="tour-skip" onclick="endTour()">Skip tutorial</button>
      ${tour.step ? `<button onclick="moveTour(-1)">Back</button>` : ""}
      <button class="primary" id="tourNext" onclick="moveTour(1)">${last ? "Let's play" : "Next"}</button>
    </div>`;
  document.getElementById("tourNext").focus({ preventScroll: true });
  tourTargets()[0]?.scrollIntoView({ block: "nearest" });
  placeTour();
}

function tourTargets() {
  const found = (TOUR[tour.step].at?.() || []).flatMap(s => [...document.querySelectorAll(s)]);
  return found.filter(el => el.offsetWidth && el.offsetHeight);
}

/* ---- Drawing: everything is dimmed except what the step points at ---- */

function placeTour() {
  if (!tour) return;
  const pad = 5;
  const wide = innerWidth, high = innerHeight;
  const holes = tourTargets().map(el => {
    const r = el.getBoundingClientRect();
    const left = Math.max(2, r.left - pad), top = Math.max(2, r.top - pad);
    return { left, top, right: Math.min(wide - 2, r.right + pad), bottom: Math.min(high - 2, r.bottom + pad) };
  }).filter(h => h.right > h.left && h.bottom > h.top);

  const box = h => {
    const c = Math.min(10, (h.right - h.left) / 2, (h.bottom - h.top) / 2);
    return `M${h.left + c} ${h.top}H${h.right - c}a${c} ${c} 0 0 1 ${c} ${c}V${h.bottom - c}a${c} ${c} 0 0 1 ${-c} ${c}H${h.left + c}a${c} ${c} 0 0 1 ${-c} ${-c}V${h.top + c}a${c} ${c} 0 0 1 ${c} ${-c}Z`;
  };
  const rings = holes.map(box).join("");
  document.getElementById("tourShade").setAttribute("d", `M0 0H${wide}V${high}H0Z${rings}`);
  document.getElementById("tourRings").setAttribute("d", rings);

  // The card goes below what it's about, or above, or beside it. If there's no room, it sits over whichever end hides less.
  const card = document.getElementById("tourCard");
  const safe = document.getElementById("tourSafe").getBoundingClientRect(); // clear of the iPhone clock and home bar
  const w = card.offsetWidth, h = card.offsetHeight, gap = 12;
  const within = (v, min, max) => Math.max(min, Math.min(v, max));
  const [at, ...others] = holes;
  let left = safe.left + (safe.width - w) / 2;
  let top = safe.top + (safe.height - h) / 2;
  if (at) {
    left = (at.left + at.right - w) / 2;
    if (at.bottom + gap + h <= safe.bottom) top = at.bottom + gap;
    else if (at.top - gap - h >= safe.top) top = at.top - gap - h;
    else if (at.left - gap - w >= safe.left) [left, top] = [at.left - gap - w, (at.top + at.bottom - h) / 2];
    else {
      const bottom = Math.min(at.bottom, safe.bottom, ...others.filter(o => o.top > at.top).map(o => o.top)) - gap;
      const hidesAbove = safe.top + h - at.top, hidesBelow = at.bottom - (bottom - h);
      top = hidesAbove < hidesBelow ? safe.top : bottom - h;
    }
  }
  card.style.left = `${within(left, safe.left, safe.right - w)}px`;
  card.style.top = `${within(top, safe.top, safe.bottom - h)}px`;
}

window.addEventListener("resize", placeTour);
document.addEventListener("keydown", e => { if (tour && e.key === "Escape") endTour(); });
