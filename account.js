/* ==========================================================================
   Stage 22: signing in with Google, joining by invite, picking a hero, and
   the admin page. Loaded after app.js, and uses its helpers.

   Hiding a button here is only tidiness. The server decides what each person
   may see and do.
   ========================================================================== */

// role: "admin", "player", or "pin" for a device still on the old shared PIN
let account = { role: "", name: "", email: "", key: "", mine: [], open: [] };
let signinConfig = null;
let shownCode = ""; // a one-time code to type into the Home Screen app
let heroesAskedFor = ""; // the campaign we've already offered a hero in

const SIGNIN_MINUTES = 10;
const isPlayer = () => account.role === "player";
const inHomeScreenApp = () => navigator.standalone === true || matchMedia("(display-mode: standalone)").matches;
const isIphone = () => /iPhone|iPad|iPod/.test(navigator.userAgent);

// Whether this person can speak for a hero. Admins can play anyone.
function canPlay(charId) {
  return !isPlayer() || account.mine.some(h => h.char_id === charId);
}

function setAccount(next) {
  account = { ...account, ...next };
  document.body.classList.toggle("player", isPlayer());
}

/* ---- Starting up ---- */

async function startAccount() {
  window.addEventListener("storage", e => { if (e.key === "aidm_token") pickUpSignIn(); });
  document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") pickUpSignIn(); });

  const query = new URLSearchParams(location.search);
  if (query.has("join")) localStorage.setItem("aidm_join", query.get("join"));
  const hash = new URLSearchParams(location.hash.slice(1));
  if (query.has("join") || hash.has("signin") || hash.has("signin_error")) {
    query.delete("join");
    history.replaceState(null, "", location.pathname + (query.size ? `?${query}` : ""));
  }
  if (hash.has("signin")) return finishSignIn(hash.get("signin"), true);
  if (hash.has("signin_error")) return openGate(hash.get("signin_error"));
  if (!connected()) return openGate();
  await enter();
}

// An iPhone can finish signing in on another page of the app, so look again on the way back
function pickUpSignIn() {
  const saved = localStorage.getItem("aidm_token") || "";
  if (saved && saved !== config.token) location.reload();
}

async function enter() {
  // Until the server answers, a signed-in device is treated as a player, so nothing flashes up that shouldn't
  setAccount({ role: config.token ? localStorage.getItem("aidm_role") || "player" : "pin" });
  let welcome = "";
  try {
    const me = await apiFetch("/me");
    welcome = me.welcome || "";
    setAccount(me);
    if (config.token) localStorage.setItem("aidm_role", account.role);
  } catch (e) {
    if (e.status === 401) return; // signedOut has already opened the sign-in page
  }
  const invite = localStorage.getItem("aidm_join");
  if (invite && account.role && !isPlayer()) localStorage.removeItem("aidm_join");
  await checkPractice();
  if (isPlayer()) {
    if (invite) return openJoin();
    if (!await openFirstCampaign()) return;
  }
  closeGate();
  if (account.role === "pin" && account.signin_ready && !tvMode) {
    showToast("Google sign-in is ready. Open Settings and sign in.", 7000);
  }
  if (welcome && !tvMode) openWelcome(welcome);
  await loadMyHeroes();
  await pollCoopSync(true);
  restartSyncLoop();
  offerTour();
}

// A greeting the server keeps for one person. It opens before the first sync, so a waiting roll or letter comes after it.
function openWelcome(message) {
  openTablePopup("👋 Welcome", { kind: "welcome" }, `
    <div class="welcome-message">${escapeHtml(message)}</div>
    <button class="primary" onclick="closeTablePopup()">🎲 Let's play</button>`);
}

// Makes sure a player has one of their own campaigns open. False if they haven't any.
async function openFirstCampaign() {
  try {
    campaignsCache = (await apiFetch("/campaigns")).campaigns || [];
  } catch (e) {
    return e.status !== 401; // offline: carry on with the last one, and the sync will retry
  }
  if (!campaignsCache.length) {
    clearInterval(syncPollTimer); // nothing to sync until they join one
    syncPollTimer = null;
    openJoin();
    return false;
  }
  if (!practising() && !campaignsCache.some(c => c.campaign_id === config.campaignId)) useCampaign(campaignsCache.find(c => !c.archived) || campaignsCache[0]);
  return true;
}

function useCampaign({ campaign_id: id, drive_subpath: folder }) {
  config.campaignId = id;
  config.driveSubpath = folder || `Campaigns/${id}`;
  localStorage.setItem("aidm_camp", id);
  localStorage.setItem("aidm_drive", config.driveSubpath);
  account.mine = [];
  account.open = [];
  leaveOldCampaign();
}

/* ---- The sign-in page ---- */

function closeGate() {
  document.getElementById("gate").classList.remove("open");
}

function showGate(html) {
  hideTour();
  document.getElementById("gateBody").innerHTML = `<img src="./icon-512.png" alt="" />${html}`;
  document.getElementById("gate").classList.add("open");
}

async function gateAction(work) {
  const gate = document.getElementById("gate");
  if (gate.classList.contains("busy")) return;
  gate.classList.add("busy");
  try {
    await work();
  } catch (e) {
    showToast(e.message, 6000);
  } finally {
    gate.classList.remove("busy");
  }
}

async function publicFetch(path, body) {
  const res = await fetch(`${config.apiUrl}${path}`, body && {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body)
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(typeof data.detail === "string" ? data.detail : `HTTP ${res.status}`), { status: res.status });
  return data;
}

// The secret this device made when it started signing in
function pendingSignIn() {
  try {
    const saved = JSON.parse(localStorage.getItem("aidm_signin"));
    return saved && Date.now() - saved.at < SIGNIN_MINUTES * 60000 ? saved.verifier : "";
  } catch { return ""; }
}

async function openGate(problem = "") {
  showGate(`<h2>AI Dungeon Master</h2><div class="popup-note" style="text-align:center;">Connecting...</div>`);
  try {
    signinConfig = await publicFetch("/auth/config");
  } catch (e) {
    if (e.status !== 404) {
      return showGate(`<h2>AI Dungeon Master</h2><div style="text-align:center;">Couldn't reach the server. Check your connection.</div>
        <button class="gold" onclick="openGate()">Try again</button>`);
    }
    signinConfig = { ready: false, pin_works: true }; // a server from before Google sign-in
  }
  renderGate(problem);
}

function renderGate(problem = "") {
  const { ready, pin_works: pinWorks } = signinConfig;
  const invited = localStorage.getItem("aidm_join");
  const pinForm = `
    <form class="field" onsubmit="event.preventDefault(); usePin()">
      <label for="gatePin">Shared PIN</label>
      <input id="gatePin" type="password" autocomplete="current-password" />
      <button class="${ready ? "" : "primary"}" style="margin-top:8px;">Use the PIN</button>
    </form>`;
  showGate(`
    <h2>AI Dungeon Master</h2>
    ${problem ? `<div class="popup-warning">${escapeHtml(problem)}</div>` : ""}
    ${invited && ready ? `<div style="text-align:center;">You've been invited to a campaign. Sign in first, then enter its PIN.</div>` : ""}
    ${ready ? `<button class="google-button" onclick="gateAction(goToGoogle)">Sign in with Google</button>` : ""}
    ${ready && pendingSignIn() ? `
      <form class="field" onsubmit="event.preventDefault(); typeCode()">
        <label for="gateCode">Did signing in show you a code? Type it here</label>
        <input id="gateCode" autocomplete="one-time-code" autocapitalize="characters" autocorrect="off" spellcheck="false" maxlength="12" placeholder="ABCD EFGH" />
        <button style="margin-top:8px;">Finish signing in</button>
      </form>` : ""}
    ${!ready ? pinForm : pinWorks ? `<details><summary>Use the shared PIN instead</summary>${pinForm}</details>` : ""}
  `);
}

async function goToGoogle() {
  if (!signinConfig?.ready) signinConfig = await publicFetch("/auth/config");
  if (!signinConfig.ready) throw new Error("Google sign-in isn't set up yet.");
  const hex = bytes => [...new Uint8Array(bytes)].map(b => b.toString(16).padStart(2, "0")).join("");
  const verifier = hex(crypto.getRandomValues(new Uint8Array(32)));
  const challenge = hex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
  localStorage.setItem("aidm_signin", JSON.stringify({ verifier, at: Date.now() }));
  location.href = `https://accounts.google.com/o/oauth2/v2/auth?${new URLSearchParams({
    client_id: signinConfig.client_id, redirect_uri: signinConfig.redirect_uri, response_type: "id_token",
    response_mode: "form_post", scope: "openid email profile", state: challenge, nonce: challenge, prompt: "select_account"
  })}`;
  // If the iPhone opened Google on top of the app, this is what's underneath on the way back
  setTimeout(() => { if (!config.token) renderGate(); }, 1500);
}

function typeCode() {
  const code = document.getElementById("gateCode").value.trim();
  if (code) gateAction(() => finishSignIn(code));
}

async function finishSignIn(code, cameFromGoogle = false) {
  const verifier = pendingSignIn();
  try {
    if (!verifier) throw Object.assign(new Error("Tap Sign in with Google to get a new code."), { status: 401 });
    const { token } = await publicFetch("/auth/exchange", { verifier, code });
    localStorage.setItem("aidm_token", token);
    localStorage.removeItem("aidm_signin");
    localStorage.removeItem("aidm_pin");
    localStorage.removeItem("aidm_role");
    config.token = token;
    config.apiPin = "";
  } catch (e) {
    if (!cameFromGoogle) throw e;
    if (e.status !== 401) {
      await openGate(e.status ? e.message : "Couldn't reach the server. Check your connection and sign in again.");
      return;
    }
    // This page didn't start the sign-in, so the app that did needs the code
    shownCode = code;
    return showGate(`
      <h2>Almost there</h2>
      <div style="text-align:center;">Go back to the AI DM app on your Home Screen and type this code. It lasts ${SIGNIN_MINUTES} minutes.</div>
      <div class="signin-code">${escapeHtml(`${code.slice(0, 4)} ${code.slice(4)}`)}</div>
      <button class="gold" onclick="copyText(shownCode, 'Code copied.')">Copy the code</button>
      <div class="popup-warning">Only type it into the app on your own device. Never send it to anyone, even if they ask.</div>
      <button onclick="gateAction(goToGoogle)">Sign in on this page instead</button>`);
  }
  await enter();
}

function usePin() {
  gateAction(async () => {
    const pin = document.getElementById("gatePin").value.trim();
    if (!pin) return;
    const res = await fetch(`${config.apiUrl}/campaigns`, { headers: { "X-API-PIN": pin } });
    if (!res.ok) throw new Error((await res.json().catch(() => ({}))).detail || "That PIN didn't work.");
    config.apiPin = pin;
    localStorage.setItem("aidm_pin", pin);
    await enter();
  });
}

// The server no longer accepts this device
function signedOut(why) {
  if (!connected()) return;
  forgetSignIn();
  openGate(why);
}

function forgetSignIn() {
  ["aidm_token", "aidm_pin", "aidm_role"].forEach(k => localStorage.removeItem(k));
  config.token = "";
  config.apiPin = "";
  setAccount({ role: "", name: "", email: "", mine: [], open: [] });
  heroesAskedFor = "";
  campaignsCache = [];
  leaveOldCampaign(); // nothing private stays on the screen
  cancelVoiceInput();
  setChatText("");
  closeSettings();
  restartSyncLoop();
}

async function signOut() {
  try { await apiFetch("/auth/signout", "POST"); } catch { /* this device forgets it either way */ }
  if (connected()) forgetSignIn();
  openGate();
}

/* ---- Joining a campaign ---- */

function openJoin() {
  const invited = localStorage.getItem("aidm_join") || "";
  showGate(`
    <h2>Join a campaign</h2>
    <div class="popup-note" style="text-align:center;">Signed in as ${escapeHtml(account.email)}</div>
    <form class="field" style="gap:12px;" onsubmit="event.preventDefault(); submitJoin()">
      ${invited ? "" : `<label for="joinLink">Paste the invite you were sent</label>
      <textarea id="joinLink" rows="3" oninput="readInvite(this.value)" placeholder="The link, or the whole message"></textarea>`}
      <label for="joinPin">Campaign PIN</label>
      <input id="joinPin" inputmode="numeric" autocomplete="off" maxlength="12" placeholder="6 numbers" />
      <button class="primary">Join</button>
    </form>
    ${invited ? `<button onclick="localStorage.removeItem('aidm_join'); openJoin()">Use a different invite</button>` : ""}
    ${campaignsCache.length ? `<button onclick="leaveJoin()">Back to my campaigns</button>` : ""}
    <button onclick="signOut()">Sign out</button>
  `);
}

const inviteCode = text => (String(text).match(/[?&]join=([A-Za-z0-9]+)/) || [])[1] || "";

// The invite message holds the PIN too, so pasting all of it fills in both
function readInvite(text) {
  const pin = (String(text).match(/PIN:?\s*(\d{6})\b/i) || [])[1];
  if (pin) document.getElementById("joinPin").value = pin;
}

function submitJoin() {
  gateAction(async () => {
    const pasted = document.getElementById("joinLink")?.value.trim() || "";
    const code = localStorage.getItem("aidm_join") || inviteCode(pasted) || pasted;
    const pin = document.getElementById("joinPin").value.trim();
    if (!code || !pin) throw new Error("You need both the invite link and the PIN.");
    const joined = await apiFetch("/join", "POST", { code: code.slice(0, 200), pin });
    localStorage.removeItem("aidm_join");
    useCampaign(joined);
    await enter();
    showToast(`Welcome to ${joined.name}!`, 4000);
  });
}

function leaveJoin() {
  localStorage.removeItem("aidm_join");
  gateAction(enter);
}

// The server says this isn't ours to see: we were taken out of the campaign, or our hero has a new player
async function lostAccess() {
  if (!isPlayer() || document.getElementById("gate").classList.contains("open")) return;
  const before = config.campaignId;
  if (!await openFirstCampaign()) {
    leaveOldCampaign();
    return;
  }
  if (before === config.campaignId) localStorage.removeItem(_speakerStorageKey());
  if (whisperMode) setChatText(""); // an unsent whisper mustn't go out as the Party
  whisperMode = false;
  document.getElementById("speakerSelect").value = "Party";
  leaveOldCampaign();
  await loadMyHeroes();
  pollCoopSync(true);
}

/* ---- A player's own hero ---- */

async function loadMyHeroes() {
  if (!isPlayer() || tvMode) return; // the TV is always the Party
  const campaignId = config.campaignId;
  let found;
  try {
    found = await apiFetch(campaignPath("/my-hero"));
  } catch { return; }
  if (config.campaignId !== campaignId) return;
  const before = JSON.stringify([account.mine, account.open]);
  setAccount(found);
  if (account.mine.length && !localStorage.getItem(_speakerStorageKey())) {
    localStorage.setItem(_speakerStorageKey(), account.mine[0].name);
  }
  if (currentState && before !== JSON.stringify([account.mine, account.open])) {
    applyState(currentState);
    if (tablePopup?.kind === "pick-hero") openPickHero();
  }
  if (!account.mine.length && heroesAskedFor !== campaignId && !tablePopup) {
    heroesAskedFor = campaignId;
    openPickHero();
  }
}

function openPickHero() {
  openTablePopup("Who will you play?", { kind: "pick-hero" }, `
    ${account.mine.length ? `<div>You're playing <strong>${escapeHtml(account.mine.map(h => h.name).join(", "))}</strong>.</div>
      <button class="primary" onclick="closeTablePopup()">Start playing</button>` : `
    ${account.open.length ? `<div class="popup-section"><h4>Pick a hero</h4><div class="choice-grid">${account.open.map(h =>
      `<button data-char="${escapeHtml(h.char_id)}" onclick="takeHero(this.dataset.char)">${escapeHtml(h.name)}</button>`).join("")}</div></div>` : ""}
    <button class="gold" onclick="openAddCharacter()">✨ Make my own hero</button>
    <button onclick="openPractice()">🎓 Never played? Practise first</button>
    <div class="popup-note">Or close this and wait, and an admin can choose one for you. Until then, you can play as the Party.</div>`}
    ${isIphone() && !inHomeScreenApp() ? `<div class="popup-section"><h4>Put the app on your Home Screen</h4>
      <div class="popup-note">Tap Safari's Share button, then <strong>Add to Home Screen</strong>. Open it from there and sign in once more. You won't need the invite again.</div></div>` : ""}
  `);
}

async function takeHero(charId) {
  const res = await runTableAction(() => apiFetch(campaignPath("/my-hero"), "POST", { char_id: charId }));
  if (!res) return loadMyHeroes();
  localStorage.setItem(_speakerStorageKey(), res.mine[0].name);
  setAccount(res);
  closeTablePopup();
  if (currentState) applyState(currentState);
  pollCoopSync(true);
  showToast(`You're playing ${res.mine[0].name}.`, 4000);
}

/* ---- Settings ---- */

function renderAccountSettings() {
  const signIn = `<button type="button" class="google-button" onclick="closeSettings(); openGate()">Sign in with Google</button>`;
  document.getElementById("accountSettings").innerHTML = `
    <h3>Your Account</h3>
    ${config.token ? `
      <div style="overflow-wrap:anywhere;"><strong>${escapeHtml(account.name)}</strong> ${isPlayer() ? "" : `<span class="badge gold">Admin</span>`}
        <div class="popup-note">${escapeHtml(account.email)}</div></div>
      <div class="row-wrap">
        ${isPlayer() ? `<button type="button" class="sm gold" onclick="closeSettings(); openPickHero()">🎭 My hero</button>
        <button type="button" class="sm" onclick="closeSettings(); openJoin()">➕ Join another campaign</button>`
        : `<button type="button" class="sm gold" onclick="openPeople()">👥 People and invites</button>`}
        <button type="button" class="sm" onclick="signOut()">Sign out</button>
      </div>` : account.signin_ready ? `
      <div class="popup-note">This device uses the shared PIN. It stops working once both admins have signed in with Google.</div>${signIn}`
    : `<div class="popup-note">This device uses the shared PIN. Google sign-in isn't set up yet.</div>
      <button type="button" class="sm" onclick="forgetSignIn(); openGate()">Change the PIN</button>`}`;
}

/* ---- The admin page ---- */

async function copyText(text, done) {
  try {
    await navigator.clipboard.writeText(text);
    showToast(done);
  } catch {
    showToast("Couldn't copy it. Press and hold the text to copy it yourself.", 5000);
  }
}

async function openPeople(campaignId = config.campaignId) {
  closeSettings();
  openTablePopup("👥 People and invites", { kind: "people", keepOpen: true, campaignId }, `<div class="popup-note">Loading...</div>`);
  const popup = tablePopup;
  try {
    popup.data = await apiFetch("/people");
    const { campaigns } = popup.data;
    popup.camp = campaigns.find(c => c.campaign_id === campaignId) || campaigns.find(c => !c.archived);
    popup.invite = popup.camp && await apiFetch(`/campaigns/${encodeURIComponent(popup.camp.campaign_id)}/invite`);
    if (tablePopup === popup) renderPeople();
  } catch (e) {
    if (tablePopup === popup) setTablePopupBody(`<div class="popup-note">${escapeHtml(e.message)}</div>`);
  }
}

function renderPeople() {
  const { data, camp, invite } = tablePopup;
  const people = data.people.filter(p => !p.removed);
  const removed = data.people.filter(p => p.removed);
  const nameOf = id => people.find(p => p.person_id === id)?.name || "Someone";
  const theirs = p => data.campaigns.filter(c => c.members.includes(p.person_id)).map(c => {
    const heroes = c.heroes.filter(h => h.person_id === p.person_id).map(h => h.name).join(", ");
    return `<div class="popup-small">${escapeHtml(c.name)}: <strong>${escapeHtml(heroes || "no hero yet")}</strong></div>`;
  }).join("");

  setTablePopupBody(`
    ${data.pin_works ? `<div class="popup-warning">The old shared PIN still works. It stops once every admin has signed in with Google.</div>` : ""}
    ${camp ? `
    <div class="field"><label for="peopleCamp">Campaign</label>
      <select id="peopleCamp" onchange="openPeople(this.value)">${data.campaigns.map(c =>
        `<option value="${escapeHtml(c.campaign_id)}" ${c === camp ? "selected" : ""}>${escapeHtml(c.name)}${c.archived ? " (archived)" : ""}</option>`).join("")}</select></div>
    <div class="popup-section"><h4>Invite someone</h4>
      <div class="invite-text">${escapeHtml(invite.message)}</div>
      <button class="primary" onclick="copyText(tablePopup.invite.message, 'Invite copied. Paste it into WhatsApp.')">📋 Copy invite</button>
      <div class="popup-note">Campaign PIN: <strong>${escapeHtml(invite.pin)}</strong>. Anyone with this message can join, so only send it to people you want.</div>
      ${camp.archived ? "" : `<button class="sm" onclick="renewInvite()">Change the link and PIN</button>`}
    </div>
    <div class="popup-section"><h4>Who plays each hero</h4>
      ${camp.heroes.map(h => `
        <div class="field"><label for="hero_${escapeHtml(h.char_id)}">${escapeHtml(h.name)}</label>
          <select id="hero_${escapeHtml(h.char_id)}" data-char="${escapeHtml(h.char_id)}" ${camp.archived ? "disabled" : ""} onchange="assignHero(this)">
            <option value="">Admins only</option>
            <option value="open" ${h.open ? "selected" : ""}>Any player without a hero can pick them</option>
            ${camp.members.map(id => `<option value="p:${escapeHtml(id)}" ${h.person_id === id ? "selected" : ""}>${escapeHtml(nameOf(id))}</option>`).join("")}
          </select></div>`).join("") || `<div class="popup-note">No heroes yet. Add them on the Party tab.</div>`}
      <div class="popup-note">You can play any hero yourself, so if someone's away, pick theirs beside the message box.</div>
    </div>` : ""}
    <div class="popup-section"><h4>Everyone</h4>
      ${people.map(p => `
        <div class="person-row">
          <div><strong>${escapeHtml(p.name)}</strong> ${p.is_admin ? `<span class="badge gold">Admin</span>` : ""}
            <div class="popup-note">${escapeHtml(p.email)}</div></div>
          ${p.is_admin ? `<div class="popup-small">Can open every campaign and play any hero</div>` : theirs(p) || `<div class="popup-small">Signed in, but hasn't joined a campaign</div>`}
          ${p.is_admin ? "" : `<button class="sm danger" style="align-self:flex-start;" data-person="${escapeHtml(p.person_id)}" onclick="openRemovePerson(this.dataset.person)">Remove...</button>`}
        </div>`).join("") || `<div class="popup-note">Nobody has signed in yet.</div>`}
    </div>
    ${removed.length ? `<div class="popup-section"><h4>Removed</h4>${removed.map(p => `
      <div class="offer-row"><div class="offer-text"><strong>${escapeHtml(p.name)}</strong><div class="popup-note">${escapeHtml(p.email)}</div></div>
        <button class="sm" data-person="${escapeHtml(p.person_id)}" onclick="letBack(this.dataset.person)">Let back in</button></div>`).join("")}
      <div class="popup-note">Someone you let back in needs a new invite.</div></div>` : ""}
  `);
}

// Saves a change, then shows the page again where it was
async function peopleAction(work, done) {
  const { campaignId } = tablePopup;
  const top = document.getElementById("tablePopupBody").scrollTop;
  const res = await runTableAction(work);
  await openPeople(campaignId);
  document.getElementById("tablePopupBody").scrollTop = top;
  if (res) showToast(done(res), 6000);
}

function assignHero(select) {
  const { camp } = tablePopup;
  const choice = select.value;
  const path = `/campaigns/${encodeURIComponent(camp.campaign_id)}/heroes/${encodeURIComponent(select.dataset.char)}/player`;
  peopleAction(() => apiFetch(path, "PUT", { person_id: choice.startsWith("p:") ? choice.slice(2) : "", open: choice === "open" }), () => "Saved.");
}

function renewInvite() {
  const path = `/campaigns/${encodeURIComponent(tablePopup.camp.campaign_id)}/invite/renew`;
  peopleAction(() => apiFetch(path, "POST"), () => "New link and PIN made. The old ones no longer work, and everyone who has joined stays in.");
}

function letBack(personId) {
  peopleAction(() => apiFetch(`/people/${encodeURIComponent(personId)}/let-back`, "POST"), () => "They can sign in again. Send them a new invite.");
}

function openRemovePerson(personId) {
  const { data, campaignId } = tablePopup;
  const person = data.people.find(p => p.person_id === personId);
  const joined = data.campaigns.filter(c => c.members.includes(personId));
  openTablePopup(`Remove ${person.name}?`, { kind: "remove-person", keepOpen: true, personId, campaignId }, `
    <div class="field"><label for="removeFrom">Remove them from</label>
      <select id="removeFrom"><option value="">The whole app</option>${joined.map(c =>
        `<option value="${escapeHtml(c.campaign_id)}">Only ${escapeHtml(c.name)}</option>`).join("")}</select></div>
    <div>It works straight away, even if they have the app open. Each campaign they leave gets a new link and PIN, so their old invite stops working too.</div>
    <div class="popup-note">Their hero, and everything that's happened, is kept.</div>
    ${confirmFieldHtml(person.name, "Remove", "submitRemovePerson()")}
    <button data-camp="${escapeHtml(campaignId)}" onclick="openPeople(this.dataset.camp)">Cancel</button>
  `);
}

function submitRemovePerson() {
  const from = document.getElementById("removeFrom").value;
  const path = `/people/${encodeURIComponent(tablePopup.personId)}?from_campaign=${encodeURIComponent(from)}`;
  peopleAction(() => apiFetch(path, "DELETE"), res =>
    `Removed.${res.new_invites.length ? ` ${res.new_invites.join(" and ")} has a new link and PIN, so send it again to anyone who hasn't joined yet.` : ""}`);
}
