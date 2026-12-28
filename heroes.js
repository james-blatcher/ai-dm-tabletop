/* ==========================================================================
   Bringing heroes from other campaigns into this one at level 1: the list on the
   new campaign form, and the same list from Add Character.
   Loaded after app.js and before account.js, and uses app.js's helpers.

   The server makes a separate copy of each hero and works out how they were at
   level 1. The hero in the other campaign isn't changed. Admins only, because
   the list covers every campaign.
   ========================================================================== */

// The list to tick from, put inside the element with this id
async function loadHeroPicker(boxId, leaveOut = "") {
  const box = document.getElementById(boxId);
  const asked = box.dataset.asked = String(Date.now() + Math.random()); // the form may be closed and opened again while this loads
  box.innerHTML = `<div class="popup-note" role="status">Loading heroes...</div>`;
  let html;
  try {
    const camps = (await apiFetch("/heroes")).campaigns.filter(c => c.campaign_id !== leaveOut);
    html = camps.length ? `
      <div class="popup-note">They arrive at level 1, with what they first set out with. They keep their looks, portrait and backstory. The hero in the other campaign isn't changed.</div>
      ${camps.map(c => `
        <fieldset class="hero-picker"><legend>${escapeHtml(c.name)}${c.archived ? " (archived)" : ""}</legend>
          ${c.heroes.map(h => `
            <label class="toggle-row">
              <span><strong>${escapeHtml(h.name)}</strong> ${escapeHtml([h.race, h.char_class].filter(Boolean).join(" "))}${h.level > 1 ? `, now level ${escapeHtml(h.level)}` : ""}</span>
              <input type="checkbox" data-camp="${escapeHtml(c.campaign_id)}" data-char="${escapeHtml(h.char_id)}" data-name="${escapeHtml(h.name)}" onchange="tickHero(this)" />
            </label>`).join("")}
        </fieldset>`).join("")}` : `<div class="popup-note">No other campaign has any heroes yet.</div>`;
  } catch (e) {
    html = `<div class="popup-note">The heroes couldn't be loaded: ${escapeHtml(e.message)}</div>`;
  }
  if (box.isConnected && box.dataset.asked === asked) box.innerHTML = html;
}

// A campaign can't have two heroes with one name, so ticking one unticks the same hero from another campaign
function tickHero(input) {
  if (!input.checked) return;
  input.closest("[data-asked]").querySelectorAll("input:checked").forEach(other => {
    if (other !== input && sameName(other.dataset.name, input.dataset.name)) other.checked = false;
  });
}

function pickedHeroes(boxId) {
  return [...document.querySelectorAll(`#${boxId} input:checked`)].map(i => ({ from_campaign: i.dataset.camp, char_id: i.dataset.char, name: i.dataset.name }));
}

// One at a time. One failing never stops the rest. say(text) shows how far it's got.
async function bringHeroes(campaignId, picked, say) {
  const added = [];
  const notes = [];
  for (const [i, { name, ...hero }] of picked.entries()) {
    say(`Bringing ${name} (${i + 1} of ${picked.length})...`);
    try {
      const res = await apiFetch(`/campaigns/${encodeURIComponent(campaignId)}/characters/bring`, "POST", hero);
      added.push(res.character);
      notes.push(...res.notes);
    } catch (e) {
      notes.push(`${name} wasn't added: ${e.message}`);
    }
  }
  return { added, notes };
}

// Only opens if there's something to check. Otherwise the caller's toast is enough.
function showHeroNotes({ added, notes }) {
  if (!notes.length) return;
  openTablePopup("Your heroes", { kind: "hero-notes" }, `
    ${added.length ? `<div>Joined at level 1: <strong>${escapeHtml(added.map(c => c.name).join(", "))}</strong>.</div>` : ""}
    <div class="popup-section"><h4>Worth checking</h4><ul class="import-notes">${notes.map(n => `<li>${escapeHtml(n)}</li>`).join("")}</ul></div>
    <div class="popup-note">To change a hero, open their sheet and tap Edit Sheet. To add one who's missing, use Add Character on the Party page.</div>
    <button onclick="closeTablePopup()">Close</button>`);
}

/* ---- From Add Character ---- */

function openBringHeroes() {
  openTablePopup("Heroes from another campaign", { kind: "bring-heroes", keepOpen: true }, `
    <div id="bringHeroes"></div>
    <button class="primary" id="btnBringHeroes" onclick="submitBringHeroes()">Bring them in</button>
    <button onclick="openAddCharacter()">Back</button>`);
  loadHeroPicker("bringHeroes", config.campaignId);
}

function submitBringHeroes() {
  const picked = pickedHeroes("bringHeroes");
  if (!picked.length) return showToast("Tick a hero first.");
  return runCampaignAction(async () => {
    const left = watchCampaign();
    const popup = tablePopup;
    const button = document.getElementById("btnBringHeroes");
    const res = await bringHeroes(config.campaignId, picked, text => { button.textContent = text; });
    if (left()) return;
    if (res.added.length) showToast(`${res.added.map(c => c.name).join(", ")} joined the party at level 1.`, 6000);
    if (tablePopup === popup) {
      closeTablePopup();
      showHeroNotes(res);
    } else if (res.notes.length) {
      showToast(res.notes.join(" "), 9000);
    }
    await refreshState(true);
  });
}
