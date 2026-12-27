/* ==========================================================================
   Stage 25: heroes the AI plays, and taking one over in the middle of a game.
   Loaded after app.js, and uses its helpers.

   An admin's switch says the AI plays a hero (`ai_played`). While it's on, a
   person can take the hero over for a while (`controlled_by`): sending a message
   as them is enough. One tap hands them back. The server decides all of it.
   ========================================================================== */

// "" for a hero with a player, "ai", "me", or "other" when somebody else has taken them over
function heroControl(c) {
  if (!c?.ai_played) return "";
  if (!c.controlled_by) return "ai";
  return c.controlled_by.key === account.key ? "me" : "other";
}

function findHeroByName(name) {
  return (currentState?.characters || []).find(c => c.name === name);
}

function controlMark(c) {
  return { ai: " 🤖", me: " 🎭 you", other: ` 🎭 ${c.controlled_by?.name || ""}` }[heroControl(c)] || "";
}

function controlBadge(c) {
  const how = heroControl(c);
  if (!how) return "";
  const text = how === "ai" ? "🤖 Played by the AI" : how === "me" ? "🎭 You're playing them for now" : `🎭 ${c.controlled_by.name} is playing them for now`;
  return `<span class="badge ${how === "ai" ? "" : "gold"}">${escapeHtml(text)}</span>`;
}

// Whose dice are mine to roll. A hero someone has taken over is rolled on their device.
function rollsAreMine(charId, name) {
  const how = heroControl(findChar(charId));
  if (!canPlay(charId) || how === "other") return false;
  const speaker = getActiveSpeaker();
  return how === "me" || speaker === "Party" || sameName(name, speaker);
}

/* ---- The bar above the message box ---- */

function renderControlBar() {
  const bar = document.getElementById("controlBar");
  if (tvMode || !bar || !currentState) return;
  const lines = [];
  const line = (text, button = "") => lines.push(`<div class="helper-line"><span>${text}</span>${button}</div>`);
  const button = (label, action, c, cls = "") => `<button class="xs ${cls}" data-char="${escapeHtml(c.char_id)}" onclick="${action}(this.dataset.char)">${label}</button>`;
  const speaker = findHeroByName(getActiveSpeaker());
  const how = heroControl(speaker);
  if (how === "ai") line(`🤖 The AI plays <strong>${escapeHtml(speaker.name)}</strong>. Send a message to take over.`, button("Take over now", "takeOver", speaker));
  if (how === "other") line(`🎭 ${escapeHtml(speaker.controlled_by.name)} is playing <strong>${escapeHtml(speaker.name)}</strong>.`, button("Take over", "takeOver", speaker));
  (currentState.characters || []).filter(c => heroControl(c) === "me").forEach(c =>
    line(`🎭 You're playing <strong>${escapeHtml(c.name)}</strong>${c === speaker ? "" : " too"}.`, button("Hand back to the AI", "handBack", c, "gold")));

  const waiting = dmPlaysNow();
  if (waiting) line(`🤖 It's <strong>${escapeHtml(waiting.name)}</strong>'s turn.`, `<button class="xs gold" onclick="letDmPlay()">▶ Play it</button>`);
  bar.innerHTML = lines.join("");
}

// The creature or hero in the turn order that's waiting for the DM to play it. Only when the party has heroes the AI plays.
function dmPlaysNow() {
  const combat = currentState?.combat;
  const list = combat?.active ? combat.combatants || [] : [];
  const now = list[Number(combat?.turn_index) || 0];
  if (!now || currentState.campaign?.archived || !currentState.characters.some(c => c.ai_played)) return null;
  const hero = findChar(now.id) || findHeroByName(now.name);
  return !hero || heroControl(hero) === "ai" ? now : null;
}

function letDmPlay() {
  const now = dmPlaysNow();
  if (now) sendChat(`Carry on. It's ${now.name}'s turn.`, "Party", false);
}

/* ---- Taking over and handing back ---- */

function rememberOwnSpeaker(name) {
  if (!heroControl(findHeroByName(name))) localStorage.setItem(`aidm_own_speaker_${config.campaignId}`, name);
}

function speakAs(name) {
  const sel = document.getElementById("speakerSelect");
  sel.value = [...sel.options].some(o => o.value === name) ? name : "Party";
  onSpeakerChange();
}

async function changeControl(charId, take, force = false) {
  return runTableAction(() => apiFetch(charPath(charId, "/control"), "POST", { take, force }));
}

function takeOver(charId) {
  const c = findChar(charId);
  if (heroControl(c) === "other") return askToTake(c);
  finishTaking(charId, false);
}

async function finishTaking(charId, force) {
  const res = await changeControl(charId, true, force);
  if (!res) return false;
  showToast(`You're playing ${res.character.name} now.`);
  if (getActiveSpeaker() !== res.character.name) speakAs(res.character.name);
  return true;
}

// Someone else has this hero, so check before taking them. The unsent message stays in the box.
function askToTake(c, thenSend = null) {
  openTablePopup(`🎭 ${charLabel(c)}`, { kind: "take-hero", charId: c.char_id, thenSend }, `
    <div>${escapeHtml(c.controlled_by.name)} is playing ${escapeHtml(c.name)} at the moment. Check with them first.</div>
    <button class="primary" onclick="takeAnyway()">Take over from ${escapeHtml(c.controlled_by.name)}</button>
    <button onclick="closeTablePopup()">Leave them to it</button>`);
}

async function takeAnyway() {
  const { charId, thenSend } = tablePopup;
  const taken = await finishTaking(charId, true);
  if (!taken) return;
  closeTablePopup();
  if (thenSend) thenSend();
}

async function handBack(charId) {
  const res = await changeControl(charId, false);
  if (!res) return;
  showToast(`The AI is playing ${res.character.name} again.`);
  if (getActiveSpeaker() === res.character.name) speakAs(localStorage.getItem(`aidm_own_speaker_${config.campaignId}`) || "Party");
}

/* ---- The lasting switch, and how they fight ---- */

async function setAiPlayed(charId, on) {
  const res = await runTableAction(() => apiFetch(charPath(charId, "/ai-played"), "PUT", { on }));
  if (!res) return;
  const name = res.character.name;
  showToast(on ? `The AI plays ${name} now. "How they fight" on their sheet says how.` : `${name} is played by a person now.`, 4500);
}

// The buttons on a party card and at the top of a sheet
function controlButtons(c) {
  if (c.ai_played === undefined) return ""; // an older server
  const id = escapeHtml(c.char_id);
  const how = heroControl(c);
  const swap = how && canPlay(c.char_id)
    ? how === "me"
      ? `<button class="sm gold" data-char="${id}" onclick="handBack(this.dataset.char)">🤖 Hand back</button>`
      : `<button class="sm" data-char="${id}" onclick="takeOver(this.dataset.char)">🎭 Take over</button>`
    : "";
  return `${swap}<button class="sm admin-only" data-char="${id}" onclick="setAiPlayed(this.dataset.char, ${!c.ai_played})">${c.ai_played ? "👤 Stop AI playing" : "🤖 Let AI play"}</button>`;
}

function styleHtml(c) {
  if (c.fighting_style_draft === undefined) return "";
  return `
    <div class="sheet-section">
      <div class="row-wrap between">
        <h4 style="border:none; padding:0;">How They Fight</h4>
        <button class="xs sheet-actions" data-char="${escapeHtml(c.char_id)}" onclick="openStyle(this.dataset.char)">✏ Change</button>
      </div>
      <div style="font-size:0.83rem;">${escapeHtml(c.fighting_style || c.fighting_style_draft)}</div>
      <div class="meta-line" style="white-space:normal;">${c.fighting_style ? "" : "Written from their sheet. "}The AI follows this when it plays them.</div>
    </div>`;
}

function openStyle(charId) {
  const c = findChar(charId);
  if (!c) return;
  openTablePopup(`⚔ How ${charLabel(c)} fights`, { kind: "style", charId, draft: c.fighting_style_draft, keepOpen: true }, `
    <div class="popup-note">The AI follows this when it plays them. Say who they go for, what they use, and when they heal or back off.</div>
    <div class="field"><label for="styleText">How they fight</label><textarea id="styleText" rows="7" maxlength="1500">${escapeHtml(c.fighting_style || c.fighting_style_draft)}</textarea></div>
    <button class="primary" onclick="saveStyle()">Save</button>
    ${c.fighting_style ? `<button onclick="saveStyle(true)">Go back to the one written from their sheet</button>` : ""}`);
}

async function saveStyle(startOver = false) {
  const { charId, draft } = tablePopup;
  const text = startOver ? "" : fieldValue("styleText");
  const res = await runTableAction(() => apiFetch(charPath(charId, "/sheet"), "PATCH", { fighting_style: text === draft ? "" : text }));
  if (!res) return;
  closeTablePopup();
  showToast("Saved.");
}
