/* ==========================================================================
   When the whole party is down: a red pop-up offers to go back to the start of the session.

   The party is defeated once every hero is at 0 HP. The pop-up opens once for each defeat on each device, and a red bar
   above the message box stays until someone is up again. Only an admin can take everyone back. The server saves the start
   of each session and does the work (`/session/return`). Settings has the same choice at any time. app.js calls maybeShowDefeat and renderDefeatBar.
   ========================================================================== */

function partyDefeated() {
  const heroes = (currentState?.characters || []).filter(c => Number(c.max_hp) > 0);
  return heroes.length > 0 && heroes.every(c => Number(c.hp) <= 0) && !tvMode && !practising() && !currentState.campaign?.archived;
}

const defeatKey = () => `aidm_defeat_${config.campaignId}`;

// Called whenever a pop-up could open. True means this one did.
function maybeShowDefeat() {
  if (!partyDefeated() || localStorage.getItem(defeatKey())) return false;
  openDefeat();
  return true;
}

function renderDefeatBar() {
  const defeated = partyDefeated();
  if (!defeated && currentState) localStorage.removeItem(defeatKey()); // so the next defeat asks again
  if (!defeated && tablePopup?.kind === "defeat" && !tableActionInFlight) closeTablePopup(); // healed, or taken back on another device
  document.getElementById("defeatBar").innerHTML = defeated
    ? `<span>💀 <strong>The party has been defeated.</strong></span><button class="sm danger" onclick="openDefeat()">Your options</button>` : "";
}

function openDefeat() {
  localStorage.setItem(defeatKey(), "seen");
  openTablePopup("💀 Party has been defeated", { kind: "defeat" }, isPlayer() ? `
    <div class="defeat-ask">Every hero is down. An admin can take the whole party back to the start of the session.</div>
    <button onclick="closeTablePopup()">Close</button>` : `
    <div class="defeat-ask">Return to start of session?</div>
    <button class="primary" onclick="openReturnToStart()">↩ Return to start of session</button>
    <button onclick="closeTablePopup()">Play on from here</button>
    <div class="popup-note">Play on if you're still rolling death saves, or want to see what the DM does next. You can come back to this from the red bar above the message box.</div>`);
}

function defeatTime({ source, made_at: at }) {
  if (source === "backup") return `${at.slice(0, 10).replace(/-/g, "/")} at ${at.slice(11, 16).replace("-", ":")}`;
  const d = new Date(at);
  return `${fmtDateUK(d)} at ${d.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" })}`;
}

async function openReturnToStart() {
  const camp = openCampaign();
  if (!camp) return;
  closeSettings();
  const popup = { kind: "return" };
  const title = "↩ Return to start of session";
  openTablePopup(title, popup, `<div class="popup-note">Looking for the start of this session...</div>`);
  let found;
  try {
    found = await apiFetch(campaignPath("/session/return"));
  } catch (e) {
    if (tablePopup === popup) setTablePopupBody(`<div>${escapeHtml(e.message)}</div><button onclick="openReturnToStart()">Try again</button>`);
    return;
  }
  if (tablePopup !== popup) return; // closed, or another campaign is open now
  if (!found.source) {
    return setTablePopupBody(`<div>There's no save from the start of this session, because it began before the app kept one. Every session from now on will have one.</div>
      <div class="popup-note">↩ Undo can still take back the DM's last 20 replies, one at a time.</div>
      <button onclick="closeTablePopup()">Close</button>`);
  }
  setTablePopupBody(`
    <div>Take everyone back to how things were on <strong>${escapeHtml(defeatTime(found))}</strong>, ${found.source === "backup"
      ? "when the last session was backed up. Anything changed between then and this session, such as a level-up, goes too."
      : "just before this session's first message."} This can't be undone.</div>
    <ul class="rule-list">
      <li><strong>Goes back:</strong> HP, spell slots, gold, items, XP, levels, quests, people you've met, maps, the grid and the fight.</li>
      <li><strong>Cleared:</strong> this session's chat, whispers included.</li>
      <li><strong>Kept:</strong> earlier sessions, painted pictures, portraits, settings and who plays whom. A hero added during this session stays, fully healed.</li>
    </ul>
    ${confirmFieldHtml(camp.name || config.campaignId, "Return to start of session", "submitReturnToStart()")}`);
}

function submitReturnToStart() {
  if (remoteDmBusy || localTurnInFlight) return showToast("Wait for the DM to finish replying first.", 3500);
  const left = watchCampaign();
  return runCampaignAction(async () => {
    stopSpeech();
    const res = await apiFetch(campaignPath("/session/return"), "POST", { confirm: typedName() });
    if (left()) return;
    closeTablePopup();
    await pollCoopSync(true);
    switchView("chat");
    showToast(`You're back at the start of Session ${res.session_number}. Good luck!`, 5000);
  });
}
