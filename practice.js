/* ==========================================================================
   Stage 21, part 2: the practice adventure, a short made-up quest where a new
   person tries talking to the DM, rolling dice and a small fight.
   Loaded after tour.js and before account.js, and uses their helpers.

   On the server it's a campaign of its own with an id starting "practice-", so
   everything on the page works as usual. The server says how far they've got
   (`campaign.practice`) and deletes it all when they leave. The bar along the
   top always has a way out.
   ========================================================================== */

const PRACTICE_KEY = "aidm_practice"; // { id, home }: the practice open on this device, and the campaign to go back to
const practising = () => config.campaignId.startsWith("practice-");

function savedPractice() {
  try {
    return JSON.parse(localStorage.getItem(PRACTICE_KEY)) || {};
  } catch {
    return {};
  }
}

/* ---- Getting in ---- */

async function openPractice() {
  closeSettings();
  openTablePopup("🎓 Practice adventure", { kind: "practice" }, `<div class="popup-note">Loading...</div>`);
  const popup = tablePopup;
  try {
    const { heroes } = await apiFetch("/practice");
    if (tablePopup !== popup) return;
    setTablePopupBody(`
      <div>Something is eating the cheese in the cellar of the Crooked Kettle. Talk to the DM, roll some dice and win a small fight, in about ten minutes.</div>
      <div class="popup-note">It's only you and the DM. Nobody else sees it, your real campaigns aren't touched, and you can leave whenever you like.</div>
      <div class="popup-section"><h4>Who will you be?</h4>
        <div class="practice-heroes">${heroes.map(h => `
          <button data-hero="${escapeHtml(h.hero)}" onclick="startPractice(this.dataset.hero)">
            <strong>${escapeHtml(h.name)}</strong><span>${escapeHtml(h.kind)}</span><span class="popup-note">${escapeHtml(h.about)}</span></button>`).join("")}
        </div></div>`);
  } catch (e) {
    if (tablePopup === popup) setTablePopupBody(`<div class="popup-note">${escapeHtml(e.status === 404 ? "The practice isn't ready on the server yet." : e.message)}</div>`);
  }
}

// One at a time, so a double tap can't start two
async function practiceAction(work) {
  const popup = document.getElementById("tablePopup");
  if (popup.classList.contains("busy")) return;
  popup.classList.add("busy");
  try {
    await work();
  } catch (e) {
    showToast(e.message, 6000);
  } finally {
    popup.classList.remove("busy");
  }
}

function startPractice(hero) {
  if (localTurnInFlight && !practising()) return showToast("The DM is still answering. Wait a moment and try again.", 4000);
  return practiceAction(async () => {
    const home = practising() ? savedPractice().home : { campaign_id: config.campaignId, drive_subpath: config.driveSubpath };
    const made = await apiFetch("/practice", "POST", { hero });
    localStorage.setItem(PRACTICE_KEY, JSON.stringify({ id: made.campaign_id, home }));
    useCampaign(made);
    localStorage.setItem(_speakerStorageKey(), made.hero);
    setChatText("");
    switchView("chat");
    restartSyncLoop();
    await loadMyHeroes();
    await pollCoopSync(true);
  });
}

/* ---- Getting out ---- */

async function openLeavePractice() {
  openTablePopup("Leave the practice?", { kind: "leave-practice" }, `<div class="popup-note">Loading...</div>`);
  const popup = tablePopup;
  try {
    campaignsCache = (await apiFetch("/campaigns")).campaigns || [];
  } catch { /* whatever was loaded before will do */ }
  if (tablePopup !== popup) return;
  const homeId = savedPractice().home?.campaign_id;
  const real = campaignsCache.filter(c => !c.archived || c.campaign_id === homeId)
    .sort((a, b) => (b.campaign_id === homeId) - (a.campaign_id === homeId));
  setTablePopupBody(`
    <div>Nothing from the practice is kept. You can start it again from ⚙ Settings.</div>
    <div class="popup-section"><h4>${real.length > 1 ? "Which campaign next?" : "Ready for the real thing?"}</h4>
      ${real.map((c, i) => `<button class="${i ? "" : "primary"}" data-camp="${escapeHtml(c.campaign_id)}" onclick="leavePractice(this.dataset.camp)">Go to ${escapeHtml(c.name || c.campaign_id)}</button>`).join("")
        || `<button class="primary" onclick="leavePractice()">Leave the practice</button>`}</div>
    <div class="row-wrap">
      <button onclick="closeTablePopup()">Keep practising</button>
      <button onclick="openPractice()">↻ Start it again</button>
    </div>`);
}

// With no campaign named, it goes back to the one that was open before
function leavePractice(campaignId = "") {
  return practiceAction(async () => {
    await goHome(campaignId);
    await loadMyHeroes();
    await pollCoopSync(true);
  });
}

async function goHome(campaignId = "") {
  const home = savedPractice().home || { campaign_id: DEFAULTS.campaignId };
  heroesAskedFor = ""; // someone without a hero yet is asked again
  setChatText("");
  useCampaign(campaignsCache.find(c => c.campaign_id === campaignId) || home); // forgetPractice tells the server
  if (isPlayer() && !await openFirstCampaign()) return;
  switchView("chat");
  restartSyncLoop();
}

// Runs whenever another campaign opens, however that happened, so a practice is never left behind on the server
function forgetPractice() {
  const { id } = savedPractice();
  document.body.classList.toggle("practice", practising());
  renderPracticeBar();
  if (!id || id === config.campaignId) return;
  localStorage.removeItem(PRACTICE_KEY);
  // If this doesn't get through, the server clears it after a day
  if (connected()) apiFetch(`/practice/${encodeURIComponent(id)}`, "DELETE").catch(() => {});
}

// When the app opens: a practice the server has cleared away is swapped for the real campaign
async function checkPractice() {
  document.body.classList.toggle("practice", practising());
  if (!practising()) return forgetPractice();
  try {
    const { current } = await apiFetch("/practice");
    if (current !== config.campaignId) await practiceEnded();
  } catch { /* offline: the next sync finds out */ }
}

async function practiceEnded() {
  await goHome();
  pollCoopSync(true);
  showToast("That practice has ended, so you're back in your campaign.", 5000);
}

/* ---- The bar along the top: what they've tried, what to try next, and the way out ---- */

function practiceHint() {
  const done = currentState.campaign.practice;
  const hero = findChar(done.hero);
  const first = (hero?.name || "Your hero").split(" ")[0];
  const combat = currentState.combat || {};
  if (done.finished) return { text: "🎉 <strong>That's all you need to play.</strong> Ask the DM anything else you like, or go and join your campaign." };
  if (waitingRolls().length) return { text: "Roll a real dice and type in what it lands on, or let the app roll for you." };
  if (!done.talked) return { text: `Type what ${escapeHtml(first)} says or does, then tap <strong>Send</strong>.`, tryThis: "I ask Maggie what she's heard down there." };
  if (!done.rolled) return { text: "When something might fail, the DM asks you to roll.", tryThis: "I listen at the cellar door. What can I hear?" };
  if (!done.fighting) return { text: "Ready? Down you go.", tryThis: "I open the door and creep down into the cellar." };
  const turn = combat.combatants?.[combat.turn_index || 0];
  if (turn?.id !== done.hero) return { text: "The DM plays the rats. If it stops, tap <strong>▶ Play</strong> at the top of the chat." };
  return {
    text: "<strong>Your turn.</strong> Move, and do one thing. <strong>⚔ Grid</strong> shows where everyone is.",
    tryThis: `I go up to the nearest rat and attack it with my ${hero?.attacks?.[0]?.name || "weapon"}.`
  };
}

function renderPracticeBar() {
  const bar = document.getElementById("practiceBar");
  const done = practising() && currentState?.campaign?.practice;
  if (!practising() || tvMode) {
    bar.innerHTML = "";
    return;
  }
  const { text, tryThis } = done ? practiceHint() : { text: "Setting the scene..." };
  const step = (ok, label) => `<span class="practice-step${ok ? " done" : ""}">${ok ? "✓" : "○"} ${label}</span>`;
  bar.classList.toggle("finished", Boolean(done?.finished));
  bar.classList.toggle("fighting", Boolean(done?.fighting && !done.finished));
  bar.innerHTML = `
    <div class="practice-top"><strong>🎓 Practice</strong>
      ${done ? step(done.talked, "Talk") + step(done.rolled, "Roll") + step(done.finished, "Fight") : ""}
      <button class="xs ${done?.finished ? "primary" : ""}" onclick="openLeavePractice()">${done?.finished ? "Play for real →" : "Skip →"}</button></div>
    <div class="practice-hint"><span>${text}</span>${tryThis
      ? `<button class="xs gold" data-words="${escapeHtml(tryThis)}" onclick="tryPractice(this.dataset.words)">Try this</button>` : ""}</div>`;
}

// Only fills in the message box. They still press Send, because that's what they're learning.
function tryPractice(words) {
  switchView("chat");
  fillPrompt(words);
}
