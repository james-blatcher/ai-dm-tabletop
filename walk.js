/* ==========================================================================
   Walking heroes across the battle grid by tapping it: one hero, or the whole
   party behind a leader. The server walks them a square at a time, and stops
   them when something turns up. It says why in words that are safe for
   everyone, and the DM takes over when it matters.
   Loaded before account.js, and uses app.js's helpers.
   ========================================================================== */

const WHOLE_PARTY = "__party";
let walkNote = null; // what the last walk came to, on this device
let walkingNow = false;
let askDmSoon = false; // a hero this device walked has stopped, and the DM hasn't been asked yet

const walkKey = what => `aidm_walk_${what}_${config.campaignId}`;
const heroTokens = () => (currentState?.active_grid?.tokens || []).filter(tk => tk.kind === "player" || heroOfToken(tk));
const gridStops = () => currentState?.grid_stops || [];

// Moving everybody moves other people's heroes too, so it's for admins. In a fight, everyone moves on their own turn.
function partyCanWalk() {
  return !isPlayer() && !tvMode && !currentState?.combat?.active && heroTokens().length > 1;
}

function moveHereHtml(tokens, coord) {
  const party = partyCanWalk();
  const saved = localStorage.getItem(walkKey("who"));
  const who = (saved === WHOLE_PARTY ? party : tokens.some(tk => tk.token_id === saved)) ? saved : party ? WHOLE_PARTY : tokens[0]?.token_id;
  const leader = walkLeader();
  const option = (id, text, on) => `<option value="${escapeHtml(id)}" ${on ? "selected" : ""}>${escapeHtml(text)}</option>`;
  return `
    <div class="walk-form">
      <label>Move<select id="moveHereSelect" onchange="chooseWalker(this.value)">
        ${party ? option(WHOLE_PARTY, "👥 The whole party", who === WHOLE_PARTY) : ""}
        ${tokens.map(tk => option(tk.token_id, `${tk.name} (${tk.coord})`, tk.token_id === who)).join("")}</select></label>
      ${party ? `<label id="walkLeaderBox" ${who === WHOLE_PARTY ? "" : "hidden"}>Led by<select id="walkLeader" onchange="chooseWalkLeader(this.value)">
        ${heroTokens().map(tk => option(tk.token_id, tk.name, tk.token_id === leader)).join("")}</select></label>` : ""}
      <button class="sm gold" data-coord="${escapeHtml(coord)}" onclick="moveSelectedTokenHere(this.dataset.coord)" ${walkingNow ? "disabled" : ""}>Move Here → ${escapeHtml(coord)}</button>
    </div>`;
}

// Whoever led last, or else the hero being spoken for on this device
function walkLeader() {
  const heroes = heroTokens();
  const saved = localStorage.getItem(walkKey("leader"));
  const mine = heroes.find(tk => heroOfToken(tk)?.name === getActiveSpeaker());
  return (heroes.find(tk => tk.token_id === saved) || mine || heroes[0])?.token_id;
}

function chooseWalker(id) {
  localStorage.setItem(walkKey("who"), id);
  const box = document.getElementById("walkLeaderBox");
  if (box) box.hidden = id !== WHOLE_PARTY;
}

function chooseWalkLeader(id) {
  localStorage.setItem(walkKey("leader"), id);
}

async function moveSelectedTokenHere(coord) {
  const who = document.getElementById("moveHereSelect")?.value;
  if (!who) return;
  if (who === WHOLE_PARTY) await walkTo({ party: true, id: document.getElementById("walkLeader")?.value || walkLeader(), coord });
  else await walkTo({ id: who, coord });
}

// go is { id, coord, party }. past is a door or danger to go through, and place puts one hero straight there.
async function walkTo(go, { past = "", place = false } = {}) {
  if (walkingNow) return;
  walkingNow = true;
  walkNote = null;
  renderWalk();
  const left = watchCampaign();
  const before = currentState?.active_grid;
  try {
    const res = go.party
      ? await apiFetch(campaignPath("/grid/party"), "POST", { leader_id: go.id, coord: go.coord, past })
      : await apiFetch(campaignPath("/grid/token"), "PATCH", { token_id: go.id, coord: go.coord, past, place });
    if (left()) return;
    const stopped = res.stopped;
    if (stopped) walkNote = { ...stopped, go, grid: before?.made_at };
    askDmSoon = askDmSoon || Boolean(stopped?.dm);
    await refreshState(true);
    if (left()) return;
    const found = newlySeen(before, currentState?.active_grid);
    const words = [
      ...found.map(tk => `You notice ${tk.name} at ${tk.coord}. Use ${tk.mini || "any spare miniature"}.`),
      res.left_behind?.length ? `${res.left_behind.join(", ")} couldn't follow.` : ""
    ].filter(Boolean);
    // Why they stopped is on the card, with its buttons, so a toast mustn't cover it
    if (words.length || !stopped) showToast(words.join(" ") || (go.party ? "The party has moved." : "Grid updated."), words.length ? 9000 : 3200);
  } catch (e) {
    if (!left()) showToast(`Grid error: ${e.message}`, 4000);
  } finally {
    walkingNow = false;
    if (!left()) renderWalk();
    if (!left() && walkNote) document.getElementById("walkCard").scrollIntoView({ block: "nearest", behavior: "smooth" });
  }
  askDmWhenFree();
}

function goOnPast() {
  if (walkNote?.past) walkTo(walkNote.go, { past: walkNote.past });
}

function putThemThere() {
  const go = walkNote?.go;
  if (go && !go.party) walkTo(go, { place: true });
}

/* ---- The DM's turn to speak ---- */

function askDmAboutStops() {
  const stops = gridStops();
  if (!stops.length) return;
  askDmSoon = false;
  sendChat(`${stops.map(s => `${s.name} stops at ${s.coord}`).join(", and ")}.`, "Party", false);
}

// Called after every sync too, in case the DM was busy when they stopped
function askDmWhenFree() {
  if (!askDmSoon || walkingNow || remoteDmBusy || localTurnInFlight || tvMode) return;
  if (!gridStops().length) askDmSoon = false;
  else askDmAboutStops();
}

function renderWalk() {
  if (tvMode) return;
  const stops = gridStops();
  const busy = localTurnInFlight || remoteDmBusy || askDmSoon;
  const names = [...new Set(stops.map(s => s.name))].join(", ");
  const ask = busy ? `<span class="meta-line">The DM is about to say why...</span>` : `<button class="sm gold" onclick="askDmAboutStops()">▶ Ask the DM what's there</button>`;
  document.getElementById("stopBar").innerHTML = stops.length && !busy
    ? `<span>✋ ${escapeHtml(names)} stopped on the grid.</span>${ask}` : "";

  const card = document.getElementById("walkCard");
  if (walkNote && walkNote.grid !== currentState?.active_grid?.made_at) walkNote = null;
  if (!walkingNow && !walkNote && !stops.length) return card.replaceChildren();
  const text = walkingNow ? "On the way..." : walkNote?.text || `${names} stopped here. The DM has something for them.`;
  const buttons = [];
  if (!walkingNow) {
    if (stops.length) buttons.push(ask);
    else if (walkNote?.dm) buttons.push(`<button class="sm gold" onclick="switchView('chat')">💬 See what the DM says</button>`);
    if (walkNote?.past) buttons.push(`<button class="sm gold" onclick="goOnPast()">${walkNote.kind === "door" ? "It's open, go on" : "Go on anyway"}</button>`);
    if (walkNote && !walkNote.go.party) buttons.push(`<button class="sm" onclick="putThemThere()" title="For a teleport, or to put a mistake right">Put them at ${escapeHtml(walkNote.go.coord)} anyway</button>`);
    if (walkNote && !stops.length) buttons.push(`<button class="sm" onclick="closeWalkNote()" aria-label="Close">✕</button>`);
  }
  const html = `<div class="walk-card" role="status"><div>${walkingNow ? "👣" : "✋"} ${escapeHtml(text)}</div><div class="row-wrap">${buttons.join("")}</div></div>`;
  if (card.dataset.shown !== html || !card.firstChild) card.innerHTML = card.dataset.shown = html;
}

function closeWalkNote() {
  walkNote = null;
  renderWalk();
}
