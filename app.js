const DEFAULTS = {
  apiUrl: "https://james-niall-ai-dnd-287440827217.europe-west1.run.app",
  apiPin: "",
  campaignId: "descent_into_avernus_01"
};

const tvMode = new URLSearchParams(location.search).get("tv") === "1"; // this device is the shared screen
let config = loadConfig();
let prefs = loadPrefs();
let currentState = null;
let currentSideTab = "grid";
let currentLoreSubtab = "npcs";
let currentGalleryFilter = "all";

// Live Co-Op Sync State
let lastSyncVersion = 0;
let lastMessagesFingerprint = "";
let syncPollTimer = null;
let syncPollInFlight = false;
let localTurnInFlight = false;
let remoteDmBusy = false;
let syncForcePending = false; // a full sync was asked for while another request was running
let missingCampaignId = ""; // the campaign the server says is gone, so we only say so once

// Stage 13: Secret Whispers & Push-to-Talk Voice State
let whisperMode = false;
let voiceRecognizer = null;
let voiceListening = false;
let voiceBaseText = "";
let voiceFinalTranscript = "";

// Portrait, Visual Artifact & Gallery Caches
let portraitCache = {};
let portraitFileIdCache = {};
let npcPortraitCache = {};
let npcPortraitFileIdCache = {};
let npcPaintingInFlight = new Set();
let visualPaintingInFlight = new Set();
let visualFetchingInFlight = new Set();
let galleryItems = [];
let galleryImageCache = {};
let campaignsCache = [];

// Battle Grid & Stage 13 Tactical Tools State
let selectedTileCoord = null;
let battleTileSize = 62;
let gridToolMode = "inspect"; // "inspect" | "ruler" | "aoe" | "fog"
let rulerState = { from: null, to: null };
let aoeState = { shape: "sphere", sizeFt: 20, origin: null, target: null };
let fogBrushMode = "reveal3"; // "reveal3" | "reveal1" | "hide1"
let gridOverlayRoomKey = "";
let fogRequestQueue = Promise.resolve();

// Dual-Scale Map State (Macro = World/Realm, Local = Mid-Scale Street/District)
let activeMapScale = "macro";
let mapCache = {
  macro: { dataUrl: null, fileId: null, zoom: 1.0, files: [] },
  local: { dataUrl: null, fileId: null, zoom: 1.0, files: [] }
};
let worldPlaceMode = false;

let dismissedStaleKey = null;
let activeSpeakBtn = null;
let currentReading = null;
let availableVoices = [];

let diceState = { sides: 20, count: 1, mod: 0, mode: "normal", lastFormatted: "" };

function loadConfig() {
  return {
    apiUrl: (localStorage.getItem("aidm_url") || DEFAULTS.apiUrl).replace(/\/+$/, ""),
    apiPin: localStorage.getItem("aidm_pin") || "",
    token: localStorage.getItem("aidm_token") || "", // this device's Google sign-in. It's used instead of the PIN
    campaignId: localStorage.getItem("aidm_camp") || DEFAULTS.campaignId
  };
}

function loadPrefs() {
  return {
    helper: localStorage.getItem("aidm_helper") === "true", // helper.js
    autoReadDm: localStorage.getItem("aidm_autoread") === "true",
    autoPaintNpc: localStorage.getItem("aidm_autopaint_npc") !== "false",
    autoPaintDiscoveries: localStorage.getItem("aidm_autopaint_vis") !== "false",
    autoPaintPlaces: localStorage.getItem("aidm_autopaint_places") !== "false",
    liveCoopSync: localStorage.getItem("aidm_coop_sync") !== "false",
    npcVoices: localStorage.getItem("aidm_npc_voices") !== "false",
    aiVoices: localStorage.getItem("aidm_ai_voices") === "true", // narrator.js
    narrator: localStorage.getItem("aidm_narrator") || "",
    followSound: localStorage.getItem("aidm_follow_sound") === "true",
    effects: localStorage.getItem("aidm_effects") !== "false",
    bookMap: localStorage.getItem("aidm_book_map") !== "false", // the book's own map under the grid
    ttsVoiceName: localStorage.getItem("aidm_voice") || "",
    speechSpeed: localStorage.getItem("aidm_speed") || "normal"
  };
}

function savePrefs() {
  if (!tvMode) { // the TV's own choices aren't this device's usual ones
    storePrefs();
    refreshHelper();
  }
  restartSyncLoop();
}

function storePrefs() {
  localStorage.setItem("aidm_helper", String(prefs.helper));
  localStorage.setItem("aidm_autoread", String(prefs.autoReadDm));
  localStorage.setItem("aidm_autopaint_npc", String(prefs.autoPaintNpc));
  localStorage.setItem("aidm_autopaint_vis", String(prefs.autoPaintDiscoveries));
  localStorage.setItem("aidm_autopaint_places", String(prefs.autoPaintPlaces));
  localStorage.setItem("aidm_coop_sync", String(prefs.liveCoopSync));
  localStorage.setItem("aidm_npc_voices", String(prefs.npcVoices));
  localStorage.setItem("aidm_ai_voices", String(prefs.aiVoices));
  localStorage.setItem("aidm_narrator", prefs.narrator);
  localStorage.setItem("aidm_voice", prefs.ttsVoiceName);
  localStorage.setItem("aidm_speed", prefs.speechSpeed);
}

/* ---- What the whole party shares: painting and which voices read. Saved with the campaign, by admins only ---- */

// The server's name for each: the one in prefs, its switch in Settings, and what it is until someone chooses
const PARTY_SETTINGS = {
  paint_npcs: ["autoPaintNpc", "cfgAutoPaintNpc", true],
  paint_finds: ["autoPaintDiscoveries", "cfgAutoPaintVis", true],
  paint_places: ["autoPaintPlaces", "cfgAutoPaintPlaces", true],
  npc_voices: ["npcVoices", "cfgNpcVoices", true],
  ai_voices: ["aiVoices", "cfgAiVoices", false],
  narrator: ["narrator", "cfgNarrator", ""],
  speech_speed: ["speechSpeed", "cfgSpeed", "normal"]
};
// How fast every voice reads, AI or not. The names must match PartySettings in the backend's main.py
const SPEECH_SPEEDS = [["slow", "Slow", 0.85], ["normal", "Normal", 1], ["quick", "Quick", 1.15], ["fast", "Fast", 1.3]];
const speechRate = (speed = prefs.speechSpeed) => (SPEECH_SPEEDS.find(([id]) => id === speed) || SPEECH_SPEEDS[1])[2];
const chosenSpeed = () => SPEECH_SPEEDS[Number(document.getElementById("cfgSpeed").value)][0];

function showSpeechSpeed() {
  const label = SPEECH_SPEEDS.find(([id]) => id === chosenSpeed())[1];
  document.getElementById("cfgSpeedVal").textContent = label;
  document.getElementById("cfgSpeed").setAttribute("aria-valuetext", label);
}

const handedOver = new Set(); // campaigns this device has given its old settings to
let partyShown = null; // what Settings showed when it opened, so Save only sends what was changed

// The TV never paints or reads, and the practice adventure does neither
const sharesSettings = () => Boolean(currentState?.campaign) && !tvMode && !practising();

// Every device keeps a copy, so an admin's next campaign starts out the same way
function applyPartySettings() {
  if (!sharesSettings()) return;
  const camp = currentState.campaign;
  const settings = camp.party_settings || handOverSettings();
  Object.entries(PARTY_SETTINGS).forEach(([key, [pref, , usual]]) => { prefs[pref] = settings?.[key] ?? usual; });
  if (camp.party_settings) storePrefs();
  if (!partyShown && document.getElementById("settingsModal").classList.contains("open")) showPartySettings();
}

// These used to be saved on each device. If a campaign has none, the first admin's device to open it that had changed any passes them on.
function handOverSettings() {
  const campaignId = config.campaignId;
  const mine = loadPrefs();
  const all = Object.entries(PARTY_SETTINGS);
  if (isPlayer() || handedOver.has(campaignId) || all.every(([, [pref, , usual]]) => mine[pref] === usual)) return null;
  handedOver.add(campaignId);
  const settings = Object.fromEntries(all.map(([key, [pref]]) => [key, mine[pref]]));
  apiFetch(campaignPath(), "PATCH", { party_settings: settings, party_settings_first: true })
    .then(() => pollCoopSync(true))
    .catch(() => handedOver.delete(campaignId)); // the next sync tries again
  return settings;
}

function showPartySettings() {
  const section = document.getElementById("partySettings");
  section.style.display = sharesSettings() ? "" : "none";
  partyShown = null;
  if (!sharesSettings()) return;
  partyShown = {};
  Object.entries(PARTY_SETTINGS).forEach(([key, [pref, id]]) => {
    const input = document.getElementById(id);
    input.disabled = isPlayer();
    partyShown[key] = prefs[pref];
    if (key === "speech_speed") input.value = String(Math.max(0, SPEECH_SPEEDS.findIndex(([id]) => id === prefs[pref])));
    else if (key !== "narrator") input.checked = prefs[pref]; // loadNarrators fills that one in
  });
  showSpeechSpeed();
  document.getElementById("partySettingsNote").textContent = isPlayer()
    ? "The same for everyone in this campaign. An admin chooses these."
    : "The same for everyone in this campaign, on every device.";
  showNarratorSettings();
}

// What an admin changed in Settings since it opened, or null
function changedPartySettings() {
  if (!partyShown || isPlayer()) return null;
  const changed = {};
  Object.entries(PARTY_SETTINGS).forEach(([key, [, id]]) => {
    const input = document.getElementById(id);
    if (key === "narrator" && !(narratorChoices && document.getElementById("cfgAiVoices").checked)) return;
    const now = key === "narrator" ? input.value : key === "speech_speed" ? chosenSpeed() : input.checked;
    if (now !== partyShown[key]) changed[key] = now;
  });
  return Object.keys(changed).length ? changed : null;
}

function _speakerStorageKey() {
  return `aidm_speaker_${config.campaignId}`;
}

// The saved choice wins: before the first sync the dropdown only holds "Party"
function getActiveSpeaker() {
  if (tvMode) return "Party";
  const sel = document.getElementById("speakerSelect");
  return localStorage.getItem(_speakerStorageKey()) || (sel ? sel.value : "") || "Party";
}

// Whispered pictures, NPCs and contracts only load for the character they belong to
function viewerQuery() {
  return `?viewer=${encodeURIComponent(getActiveSpeaker())}`;
}

// What the server says when Google's AI credit has run out. It must match OUT_OF_CREDIT in the backend's credit_engine.py.
const OUT_OF_CREDIT = "The DM is out of credit.";

function showToast(msg, ms = 3200) {
  const el = document.getElementById("toast");
  const noCredit = String(msg).includes(OUT_OF_CREDIT);
  el.classList.toggle("no-credit", noCredit);
  if (noCredit) {
    // Whatever was being done, this is all they need to know. It stays long enough to tap.
    ms = 60000;
    el.innerHTML = `<strong>🪙 ${OUT_OF_CREDIT}</strong>
      <div>${isPlayer() ? "Ask whoever runs this game to top it up, then try again." : "Top up the Google AI credit, then try again."}</div>
      <div class="toast-buttons">${isPlayer() ? "" : `<a href="https://aistudio.google.com/billing" target="_blank" rel="noopener">Top up</a>`}<button class="sm" onclick="hideToast()">Close</button></div>`;
  } else el.textContent = msg;
  el.style.display = "block";
  clearTimeout(el._timer);
  el._timer = setTimeout(hideToast, ms);
}

function hideToast() {
  document.getElementById("toast").style.display = "none";
}

function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function fmtSigned(n) {
  const v = Number(n) || 0;
  return v >= 0 ? `+${v}` : `${v}`;
}

function fmtDateUK(dateInput) {
  const d = dateInput instanceof Date ? dateInput : new Date(dateInput);
  if (Number.isNaN(d.getTime())) return "--/--/----";
  const dd = String(d.getDate()).padStart(2, "0");
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  return `${dd}/${mm}/${d.getFullYear()}`;
}

function renderMarkdown(text) {
  let safe = escapeHtml(text);
  safe = safe.replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>");
  safe = safe.replace(/\*(.+?)\*/g, "<em>$1</em>");
  const blocks = safe.split(/\n{2,}/);
  return blocks.map(b => {
    const lines = b.split("\n");
    if (lines.every(l => /^\s*[-*]\s+/.test(l))) {
      return "<ul>" + lines.map(l => `<li>${l.replace(/^\s*[-*]\s+/, "")}</li>`).join("") + "</ul>";
    }
    return `<p>${lines.join("<br>")}</p>`;
  }).join("");
}

function connected() {
  return Boolean(config.token || config.apiPin);
}

function authHeaders() {
  return config.token ? { Authorization: `Bearer ${config.token}` } : { "X-API-PIN": config.apiPin };
}

async function apiFetch(path, method = "GET", body = null) {
  if (!connected()) {
    openGate();
    throw new Error("Sign in first.");
  }
  const opts = { method, headers: { "Content-Type": "application/json", ...authHeaders() } };
  if (body !== null) opts.body = JSON.stringify(body);
  const res = await fetch(`${config.apiUrl}${path}`, opts);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.detail || `HTTP ${res.status}`);
    err.status = res.status;
    if (res.status === 401) signedOut(err.message);
    throw err;
  }
  return data;
}

/* --------------------------------------------------------------------------
   Stage 13: Secret Whispers & Per-Viewer Speaker Selection
-------------------------------------------------------------------------- */

function updateWhisperUi() {
  const speaker = getActiveSpeaker();
  if (whisperMode && (!speaker || speaker === "Party")) {
    whisperMode = false;
  }
  const btn = document.getElementById("btnWhisperToggle");
  const banner = document.getElementById("whisperBanner");
  const row = document.querySelector(".composer-row");
  const input = document.getElementById("chatInput");
  const sendBtn = document.getElementById("btnSend");

  if (btn) btn.classList.toggle("whisper-active", whisperMode);
  if (row) row.classList.toggle("whisper-mode", whisperMode);

  if (banner) {
    if (whisperMode) {
      banner.innerHTML = `
        <span>🤫 <strong>Private Whisper</strong> as <strong>${escapeHtml(speaker)}</strong> — only you and the DM will see this.</span>
        <button class="xs" onclick="toggleWhisperMode(false)">Cancel</button>
      `;
      banner.classList.add("active");
    } else {
      banner.classList.remove("active");
      banner.innerHTML = "";
    }
  }
  if (input) {
    input.placeholder = whisperMode
      ? `Whisper privately to the DM as ${speaker}...`
      : "Declare your action or ask 'What does ___ look like?'...";
  }
  if (sendBtn && !localTurnInFlight) {
    sendBtn.textContent = whisperMode ? "🤫 Send" : "Send";
  }
}

function toggleWhisperMode(forceState = null) {
  const next = forceState !== null ? Boolean(forceState) : !whisperMode;
  if (next && getActiveSpeaker() === "Party") {
    showToast("Pick your character in the speaker dropdown first to whisper privately.", 3800);
    document.getElementById("speakerSelect")?.focus();
    return;
  }
  whisperMode = next;
  updateWhisperUi();
  if (whisperMode) document.getElementById("chatInput")?.focus();
}

function onSpeakerChange() {
  const speaker = document.getElementById("speakerSelect").value || "Party";
  localStorage.setItem(_speakerStorageKey(), speaker);
  rememberOwnSpeaker(speaker);
  // An unsent whisper mustn't be left behind as an ordinary message
  if (whisperMode) setChatText("");
  whisperMode = false;
  updateWhisperUi();
  // Clear the previous character's private messages straight away, then reload as the new viewer
  document.querySelectorAll("#chatFeed .msg.whisper, #chatFeed .private").forEach(el => el.remove());
  rollsToSend = null;
  closeNpcDossier();
  closeLightbox();
  if (currentState) {
    const secretNpcs = (currentState.npcs || []).filter(n => n.is_private || n.has_secrets);
    secretNpcs.forEach(n => {
      delete npcPortraitCache[n.npc_id];
      delete npcPortraitFileIdCache[n.npc_id];
    });
    currentState.npcs = (currentState.npcs || []).filter(n => !secretNpcs.includes(n));
    currentState.quests = (currentState.quests || []).filter(q => !q.is_private).map(q => ({ ...q, private_notes: "" }));
    currentState.recent_art = (currentState.recent_art || []).filter(a => !a.is_private);
    currentState.offers = (currentState.offers || []).filter(o => !o.visible_to.length);
    currentState.bargains = [];
    currentState.consequences = (currentState.consequences || []).filter(c => !c.is_private);
    currentState.letters = (currentState.letters || []).filter(l => !l.is_private);
    currentState.roll_requests = (currentState.roll_requests || []).filter(r => !r.visible_to.length);
    renderRollBar();
    renderHelperBar();
    renderControlBar();
    renderLetters(currentState.letters);
    renderOpenOffers(currentState.offers);
    renderLore(currentState);
  }
  galleryItems = [];
  if (currentSideTab === "gallery") loadGallery();
  closeTablePopup();
  lastMessagesFingerprint = "";
  if (connected()) pollCoopSync(true);
}

/* --------------------------------------------------------------------------
   Stage 13: Push-to-Talk Voice Input (Web Speech API, en-GB)
-------------------------------------------------------------------------- */

function _setVoiceUi(listening, previewText = "") {
  if (voiceListening && !listening) pauseAmbienceForMic(false);
  voiceListening = listening;
  const btn = document.getElementById("btnVoiceInput");
  const banner = document.getElementById("voiceStatusBanner");
  if (btn) {
    btn.classList.toggle("voice-listening", listening);
    btn.textContent = listening ? "⏹" : "🎙";
    btn.title = listening ? "Stop listening" : "Push-to-Talk Voice Input (en-GB)";
  }
  if (banner) {
    if (listening) {
      const liveTxt = previewText
        ? `“${escapeHtml(previewText)}”`
        : "Listening (en-GB)... speak your action, then tap ⏹ or pause.";
      banner.innerHTML = `
        <span>🎙 <strong>Listening:</strong> ${liveTxt}</span>
        <button class="xs" onclick="stopVoiceInput()">Done</button>
      `;
      banner.classList.add("active");
    } else {
      banner.classList.remove("active");
      banner.innerHTML = "";
    }
  }
}

function stopVoiceInput() {
  if (voiceRecognizer) {
    try { voiceRecognizer.stop(); } catch { /* ignore */ }
  }
  _setVoiceUi(false);
}

function toggleVoiceInput() {
  if (voiceListening) {
    stopVoiceInput();
    return;
  }

  const SpeechRec = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!SpeechRec) {
    showToast("Voice input isn't supported in this browser — try Safari on iPhone/iPad or Chrome.", 4500);
    return;
  }

  // Stop any active DM TTS first so iOS Safari releases the audio session cleanly
  stopSpeech();

  const input = document.getElementById("chatInput");
  voiceBaseText = input.value.trim();
  voiceFinalTranscript = "";

  const rec = new SpeechRec();
  rec.lang = "en-GB";
  rec.continuous = false;
  rec.interimResults = true;
  rec.maxAlternatives = 1;
  voiceRecognizer = rec;

  rec.onstart = () => {
    _setVoiceUi(true, "");
  };

  rec.onresult = event => {
    let interim = "";
    let finals = "";
    for (let i = 0; i < event.results.length; i++) {
      const res = event.results[i];
      const txt = res[0]?.transcript || "";
      if (res.isFinal) {
        finals += txt;
      } else {
        interim += txt;
      }
    }
    voiceFinalTranscript = finals.trim();
    const combinedSpoken = [voiceFinalTranscript, interim.trim()].filter(Boolean).join(" ");
    const merged = [voiceBaseText, combinedSpoken].filter(Boolean).join(" ");
    setChatText(merged);
    _setVoiceUi(true, combinedSpoken);
  };

  rec.onerror = event => {
    const code = event?.error || "error";
    if (code === "not-allowed" || code === "service-not-allowed") {
      showToast("Microphone permission denied — allow mic access in browser settings.", 4500);
    } else if (code === "no-speech") {
      showToast("No speech heard — tap 🎙 to try again.", 2600);
    } else if (code !== "aborted") {
      showToast(`Voice input error: ${code}`, 3500);
    }
    voiceRecognizer = null;
    pauseAmbienceForMic(false); // it can fail before it ever starts listening
    _setVoiceUi(false);
  };

  rec.onend = () => {
    if (voiceFinalTranscript) {
      setChatText([voiceBaseText, voiceFinalTranscript].filter(Boolean).join(" "));
    }
    voiceRecognizer = null;
    _setVoiceUi(false);
    input.focus();
  };

  pauseAmbienceForMic(true);
  try {
    rec.start();
  } catch (e) {
    voiceRecognizer = null;
    pauseAmbienceForMic(false);
    _setVoiceUi(false);
    showToast(`Could not start microphone: ${e.message}`, 3500);
  }
}

// Drops the recogniser without letting its late "end" event refill the input box
function cancelVoiceInput() {
  const rec = voiceRecognizer;
  if (!rec) return;
  voiceRecognizer = null;
  rec.onresult = rec.onerror = rec.onend = null;
  try { rec.abort(); } catch { /* ignore */ }
  _setVoiceUi(false);
}

/* --------------------------------------------------------------------------
   Real-Time Cross-Country Co-Op Sync Engine
-------------------------------------------------------------------------- */

function setSyncDot(status, tooltip) {
  const dot = document.getElementById("syncDot");
  if (!dot) return;
  dot.className = `sync-dot ${status || ""}`.trim();
  dot.title = tooltip || "Live Co-Op Sync";
}

// canStop is the id of the message being answered, when this person may stop it: they sent it, or they're an admin
// step is what the DM is doing now, in words the server says this viewer may read
function updateCoopBusyBanner(isBusy, busyBy, canStop = "", step = "") {
  remoteDmBusy = Boolean(isBusy && !localTurnInFlight);
  const bar = document.getElementById("coopBusyBar");
  const sendBtn = document.getElementById("btnSend");
  if (bar) {
    if (remoteDmBusy) {
      bar.innerHTML = `<span>🎲 <strong>Dungeon Master</strong> is responding to <strong>${escapeHtml(busyBy || "another player")}</strong>${step ? "" : "..."}${step ? `<br>${shimmerHtml(step)}` : ""}</span>${canStop
        ? `<button class="xs danger" data-turn="${escapeHtml(canStop)}" onclick="stopDm(this.dataset.turn)" ${stoppingTurn === canStop ? "disabled" : ""}>${stoppingTurn === canStop ? "Stopping..." : "■ Stop"}</button>`
        : `<span class="badge gold">Live</span>`}`;
      bar.classList.add("active");
    } else {
      bar.classList.remove("active");
    }
  }
  if (tvMode) document.getElementById("tvBusy").innerHTML = remoteDmBusy ? `🎲 ${shimmerHtml(step || "The Dungeon Master is thinking")}` : "";
  if (sendBtn && !localTurnInFlight) {
    sendBtn.disabled = remoteDmBusy;
  }
  renderRollBar();
}

function restartSyncLoop() {
  if (syncPollTimer) {
    clearInterval(syncPollTimer);
    syncPollTimer = null;
  }
  if (!prefs.liveCoopSync || !connected()) {
    setSyncDot("", "Live Co-Op Sync is OFF (tap to sync manually)");
    updateCoopBusyBanner(false, "");
    return;
  }
  setSyncDot("live", "Live Co-Op Sync active (auto-syncs every 3s)");
  syncPollTimer = setInterval(() => {
    if (document.visibilityState === "visible") {
      pollCoopSync(false);
    }
  }, 3000);
}

async function manualSyncNow() {
  showToast("Syncing live table...");
  await pollCoopSync(true);
}

async function pollCoopSync(forceFull = false) {
  if (!connected()) return;
  if (syncPollInFlight || localTurnInFlight) {
    if (forceFull) syncForcePending = true;
    return;
  }
  syncPollInFlight = true;
  const left = watchCampaign();
  try {
    const since = forceFull ? 0 : lastSyncVersion;
    const viewer = getActiveSpeaker();
    const res = await apiFetch(
      campaignPath(`/sync?since_version=${since}&viewer=${encodeURIComponent(viewer)}`)
    );
    // The player switched character or campaign mid-request: drop this reply, a fresh sync is already queued
    if (left() || viewer !== getActiveSpeaker()) return;

    updateCoopBusyBanner(res.dm_busy, res.dm_busy_by, res.dm_can_stop, res.dm_step);
    setSyncDot(
      res.dm_busy ? "busy" : "live",
      res.dm_busy
        ? `DM responding to ${res.dm_busy_by || "player"}...`
        : `Live Co-Op Sync v${res.sync_version} (tap to sync now)`
    );

    if (res.changed && res.state) {
      const prevSession = currentState?.campaign?.current_session;
      const nextSession = res.state?.campaign?.current_session;
      const hadFeed = lastMessagesFingerprint.length > 0;

      lastSyncVersion = Number(res.sync_version || 0);
      applyState(res.state);
      loadMyHeroes();
      if (tvMode) renderTvWords(res.recent_messages);
      checkStaleSession(res.state.session_meta);

      if (prevSession && nextSession > prevSession) {
        const feed = document.getElementById("chatFeed");
        feed.innerHTML = `<div class="empty">Session ${nextSession} started! Tap <strong>Start / Recap</strong> for the new opening &amp; scene art.</div>`;
        lastMessagesFingerprint = "";
      } else if (Array.isArray(res.recent_messages)) {
        syncChatFeedFromServer(res.recent_messages, res.state.active_grid, hadFeed);
      }

      const activeObj = getActiveMapObj();
      const cached = mapCache[activeMapScale];
      if (currentSideTab === "world" && activeObj?.drive_file_id && activeObj.drive_file_id !== cached.fileId) {
        loadMapView(true);
      }
    }
  } catch (e) {
    if (left()) return; // it was about the campaign we've just left
    if (practising() && (e.status === 404 || e.status === 403)) practiceEnded();
    else if (e.status === 404) showMissingCampaign();
    else if (e.status === 403) lostAccess();
    else setSyncDot("err", "Sync reconnecting...");
  } finally {
    syncPollInFlight = false;
    _runPendingSync();
    sendRollsWhenFree();
  }
}

function _runPendingSync() {
  if (!syncForcePending || syncPollInFlight || localTurnInFlight) return;
  syncForcePending = false;
  pollCoopSync(true);
}

// A session's opening scene is a message like any other, so everyone sees the same one, but it's drawn as the recap card.
// Its painting only comes with Start / Recap, so it's kept here for when the chat is redrawn.
const OPENING_ID = "opening";
let openingPainting = null; // { campaignId, session, image }

function appendOpening(message) {
  const p = openingPainting;
  const isThis = p && p.campaignId === config.campaignId && p.session === currentState?.campaign?.current_session;
  return appendMessage("model", message.text, [], "recap", null, isThis ? p.image : null, message);
}

function _messagesFingerprint(messages) {
  return messages.map(m => m.msg_id || `${m.role}:${m.created_at}`).join("|");
}

function syncChatFeedFromServer(messages, activeGrid, announceNewDm = false) {
  const fp = _messagesFingerprint(messages);
  if (fp === lastMessagesFingerprint) {
    warmPendingVisualCards(currentState?.recent_art || []);
    return;
  }

  const prevLastId = lastMessagesFingerprint ? lastMessagesFingerprint.split("|").pop() : "";
  const feed = document.getElementById("chatFeed");
  const recapNode = feed.querySelector(".msg.recap:not([data-opening])");
  const preservedRecap = recapNode ? recapNode.cloneNode(true) : null;

  feed.innerHTML = "";
  if (preservedRecap) feed.appendChild(preservedRecap);

  if (!messages.length && !preservedRecap) {
    feed.innerHTML = `<div class="empty">Tap <strong>Start / Recap</strong> to load your session opening and recent history.</div>`;
    lastMessagesFingerprint = "";
    return;
  }

  let newestDmCard = null;
  let newestDmMsg = null;

  messages.forEach((m, idx) => {
    const isLast = idx === messages.length - 1;
    const card = m.msg_id === OPENING_ID ? appendOpening(m) : appendMessage(
      m.role,
      m.text,
      m.actions_taken || [],
      "",
      isLast ? activeGrid : null,
      null,
      m
    );
    if (m.role === "model") {
      newestDmCard = card;
      newestDmMsg = m;
    }
    if (isLast && Array.isArray(m.npc_updates) && m.npc_updates.length) {
      m.npc_updates.forEach(u => {
        if (u.is_new || u.needs_portrait) {
          appendInlineNpcCard(u, false, m.visibility === "whisper");
        }
      });
    }
    if (Array.isArray(m.visual_requests) && m.visual_requests.length) {
      m.visual_requests.forEach(v => appendInlineVisualCard(v, false, m.visibility === "whisper"));
    }
    appendOfferCards(m.offers);
    appendBargainCards(m.bargains);
  });

  lastMessagesFingerprint = fp;
  warmPendingVisualCards(currentState?.recent_art || []);

  const newLastId = fp ? fp.split("|").pop() : "";
  // Never auto-read private whispers aloud so secrets don't leak over video chat
  if (
    announceNewDm &&
    newLastId &&
    newLastId !== prevLastId &&
    newestDmMsg &&
    newestDmMsg.visibility !== "whisper" &&
    prefs.autoReadDm &&
    newestDmCard
  ) {
    const readBtn = newestDmCard.querySelector("button");
    speakText(newestDmMsg.text, readBtn);
  }
}

/* --------------------------------------------------------------------------
   Navigation, Sub-Tabs & Settings
-------------------------------------------------------------------------- */

function switchView(view) {
  document.body.dataset.view = view;
  document.querySelectorAll("nav.bottom-nav button").forEach(b => {
    b.classList.toggle("active", b.dataset.view === view);
  });
  if (view !== "chat") setSideTab(view);
}

function setSideTab(tab) {
  currentSideTab = tab;
  document.querySelectorAll(".side-tabs-desktop button").forEach(b => {
    b.classList.toggle("active", b.dataset.side === tab);
  });
  document.querySelectorAll(".side-panels .panel").forEach(p => {
    p.classList.toggle("active", p.id === `panel-${tab}`);
  });
  if (tab === "world") loadMapView();
  if (tab === "gallery") loadGallery();
  if (tab === "lore" && currentState) warmNpcPortraits(currentState.npcs || []);
  if (tab === "grid" && currentState?.active_grid) {
    requestAnimationFrame(() => renderGridSvgOverlay());
  }
}

function setLoreSubtab(tab) {
  currentLoreSubtab = tab;
  document.querySelectorAll("#loreSubtabs button").forEach(b => {
    b.classList.toggle("active", b.dataset.loretab === tab);
  });
  document.querySelectorAll("#panel-lore .subpanel").forEach(p => {
    p.classList.toggle("active", p.id === `lore-sub-${tab}`);
  });
  if (tab === "npcs" && currentState) warmNpcPortraits(currentState.npcs || []);
}

async function openSettings() {
  document.getElementById("cfgUrl").value = config.apiUrl;
  showCampaignFiles(openCampaign());
  document.getElementById("cfgCoopSync").checked = prefs.liveCoopSync;
  document.getElementById("cfgHelper").checked = prefs.helper;
  document.getElementById("cfgAutoRead").checked = prefs.autoReadDm;
  showPartySettings();
  populateVoiceSelect();
  document.getElementById("settingsModal").classList.add("open");

  renderManageCampaign();
  renderAccountSettings();
  if (connected()) loadCampaignList();
}

function closeSettings() {
  document.getElementById("settingsModal").classList.remove("open");
  document.getElementById("newCampForm").style.display = "none";
}

async function loadCampaignList() {
  const sel = document.getElementById("cfgCampSelect");
  try {
    const res = await apiFetch("/campaigns");
    campaignsCache = res.campaigns || [];
    const options = list => list.map(c =>
      `<option value="${escapeHtml(c.campaign_id)}" ${c.campaign_id === config.campaignId ? "selected" : ""}>${escapeHtml(c.name || c.campaign_id)} (S${c.current_session || 1})</option>`
    ).join("");
    const archived = campaignsCache.filter(c => c.archived);
    sel.innerHTML = `<option value="">-- Switch Saved Campaign (${campaignsCache.length}) --</option>` +
      options(campaignsCache.filter(c => !c.archived)) +
      (archived.length ? `<optgroup label="Archived">${options(archived)}</optgroup>` : "");
    renderManageCampaign();
  } catch {
    sel.innerHTML = `<option value="">(Sign in to load campaigns)</option>`;
  }
}

function onSelectSavedCampaign() {
  const id = document.getElementById("cfgCampSelect").value;
  if (!id) return;
  showCampaignFiles(campaignsCache.find(c => c.campaign_id === id));
}

// Where a campaign's files are is set when it's made, so it's only shown, never typed
function showCampaignFiles(camp) {
  document.getElementById("cfgFiles").textContent = driveFolder(camp);
}

function toggleNewCampaignForm() {
  const f = document.getElementById("newCampForm");
  const opening = f.style.display === "none";
  f.style.display = opening ? "flex" : "none";
  if (!opening) return;
  const current = openCampaign();
  document.getElementById("newCampArchive").checked = false;
  document.getElementById("newCampArchiveRow").style.display = current && !current.archived ? "flex" : "none";
  document.getElementById("newCampArchiveName").textContent = current?.name || "";
  fillBookSelect(document.getElementById("newCampBook"), "", "None, I'll make up my own story");
  document.getElementById("newCampHeroes").innerHTML = "";
  document.getElementById("newCampHeroes").dataset.asked = "";
  document.getElementById("btnNewCampHeroes").style.display = "";
}

function showNewCampHeroes() {
  document.getElementById("btnNewCampHeroes").style.display = "none";
  loadHeroPicker("newCampHeroes");
}

async function createNewCampaign() {
  const name = document.getElementById("newCampName").value.trim();
  if (!name) return showToast("Enter a campaign name first.");
  const slug = s => s.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, "").slice(0, 60);
  const campaignId = slug(document.getElementById("newCampId").value) || slug(name) || `campaign_${Date.now()}`;
  const artStyle = document.getElementById("newCampStyle").value.trim() || "Dark atmospheric fantasy oil painting, dramatic lighting";
  const archiveOld = document.getElementById("newCampArchive").checked;
  const oldId = config.campaignId;
  const picked = pickedHeroes("newCampHeroes");
  const btn = document.getElementById("btnCreateCamp");
  const btnWords = btn.textContent;
  btn.disabled = true;

  try {
    await apiFetch("/campaigns", "POST", {
      campaign_id: campaignId,
      name,
      art_style_prompt: artStyle,
      adventure_book_id: document.getElementById("newCampBook").value
    });
    const heroes = await bringHeroes(campaignId, picked, text => { btn.textContent = text; });
    let archiveNote = "";
    if (archiveOld) {
      showToast(`Created "${name}". Archiving the old one...`, 20000);
      try {
        await apiFetch(`/campaigns/${encodeURIComponent(oldId)}/archive`, "POST", { archived: true });
        archiveNote = " The old one is archived.";
      } catch (e) {
        archiveNote = ` The old one wasn't archived: ${e.message}`;
      }
    }
    ["newCampName", "newCampId", "newCampStyle"].forEach(id => { document.getElementById(id).value = ""; });
    closeSettings();
    await switchCampaign(campaignId);
    const party = heroes.added.length ? ` ${heroes.added.length} hero${heroes.added.length === 1 ? "" : "es"} joined at level 1.` : "";
    showToast(`"${name}" is open.${party}${archiveNote}`, 6000);
    showHeroNotes(heroes);
  } catch (e) {
    showToast(`Create failed: ${e.message}`, 4500);
  } finally {
    btn.textContent = btnWords;
    btn.disabled = false;
  }
}

// Forget everything held on this device about the campaign that was open
function clearCampaignCaches() {
  portraitCache = {};
  portraitFileIdCache = {};
  npcPortraitCache = {};
  npcPortraitFileIdCache = {};
  npcPaintingInFlight.clear();
  visualPaintingInFlight.clear();
  visualFetchingInFlight.clear();
  galleryItems = [];
  galleryImageCache = {};
  mapCache = {
    macro: { dataUrl: null, fileId: null, zoom: 1.0, files: [] },
    local: { dataUrl: null, fileId: null, zoom: 1.0, files: [] }
  };
  lastMessagesFingerprint = "";
  dismissedStaleKey = null;
  whisperMode = false;
  clearStage17();
  clearStage18();
  clearStage19();
  clearGridOverlay(false);
  updateWhisperUi();
  closeCharacterSheet();
  closeNpcDossier();
  document.getElementById("staleSessionModal").classList.remove("open");
  document.getElementById("galleryList").innerHTML = `<div class="empty">Open Gallery to load your campaign artwork archive.</div>`;
}

function leaveOldCampaign() {
  currentState = null;
  showPartySettings(); // Settings may still be open, showing the old campaign's
  forgetPractice();
  clearCampaignCaches();
  lastSyncVersion = 0;
  missingCampaignId = "";
  document.getElementById("speakerSelect").value = "Party";
  rollsToSend = null;
  renderRollBar();
  refreshHelper();
  closeTablePopup();
  document.getElementById("chatFeed").innerHTML =
    `<div class="empty">Switched campaign. Tap <strong>Start / Recap</strong> to load your opening.</div>`;
}

async function switchCampaign(campaignId) {
  config.campaignId = campaignId;
  localStorage.setItem("aidm_camp", config.campaignId);
  leaveOldCampaign();
  restartSyncLoop();
  await pollCoopSync(true);
}

async function saveSettings(event) {
  if (event) event.preventDefault();
  const prevCamp = config.campaignId;
  const partyChanges = changedPartySettings();
  if (partyChanges) {
    const btn = document.getElementById("btnSaveSettings");
    btn.disabled = true;
    try {
      await apiFetch(campaignPath(), "PATCH", { party_settings: partyChanges }); // before another campaign opens
    } catch (e) {
      return showToast(`Nothing was saved: ${e.message}`, 5000);
    } finally {
      btn.disabled = false;
    }
    if (config.campaignId !== prevCamp) return;
  }
  config = {
    ...config,
    apiUrl: document.getElementById("cfgUrl").value.trim().replace(/\/+$/, ""),
    campaignId: document.getElementById("cfgCampSelect").value || config.campaignId
  };
  localStorage.setItem("aidm_url", config.apiUrl);
  localStorage.setItem("aidm_camp", config.campaignId);

  prefs.liveCoopSync = document.getElementById("cfgCoopSync").checked;
  prefs.helper = document.getElementById("cfgHelper").checked;
  prefs.autoReadDm = document.getElementById("cfgAutoRead").checked;
  prefs.ttsVoiceName = document.getElementById("cfgVoice").value;
  savePrefs();

  if (prevCamp !== config.campaignId) leaveOldCampaign();

  closeSettings();
  await pollCoopSync(true);
}

/* --------------------------------------------------------------------------
   DM Read-Aloud (TTS Only)
-------------------------------------------------------------------------- */

function refreshVoices() {
  if (!("speechSynthesis" in window)) return;
  const list = window.speechSynthesis.getVoices() || [];
  if (list.length) {
    availableVoices = list.slice().sort((a, b) => {
      const aEn = a.lang.toLowerCase().startsWith("en") ? 0 : 1;
      const bEn = b.lang.toLowerCase().startsWith("en") ? 0 : 1;
      return aEn - bEn || a.name.localeCompare(b.name);
    });
    populateVoiceSelect();
  }
}

function populateVoiceSelect() {
  const sel = document.getElementById("cfgVoice");
  if (!sel) return;
  if (!("speechSynthesis" in window)) {
    sel.innerHTML = `<option value="">Read-aloud unsupported on this browser</option>`;
    return;
  }
  sel.innerHTML = `<option value="">Device Default English Voice</option>` +
    availableVoices.map(v =>
      `<option value="${escapeHtml(v.name)}" ${prefs.ttsVoiceName === v.name ? "selected" : ""}>${escapeHtml(v.name)} (${escapeHtml(v.lang)})</option>`
    ).join("");
}

function cleanTextForSpeech(raw) {
  return String(raw || "")
    .replace(/🎲/gu, "")
    .replace(/\b(\d+)\s*[x×]\s*(?=d\d)/gi, "$1 ") // "2x D6" is read as "2 D6"
    .replace(/\b([XY])\s*[-\u2212](?=\d)/g, "$1 minus ") // squares, such as X3 Y-2
    .replace(/\*\*AVAILABLE[\s\S]*$/i, "")
    .replace(/\*\*(.+?)\*\*/g, "$1")
    .replace(/\*(.+?)\*/g, "$1")
    .replace(/[`#_~>]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function splitSpeechChunks(text, maxLen = 220) {
  const sentences = text.match(/[^.!?]+[.!?]+|[^.!?]+$/g) || [text];
  const chunks = [];
  let buf = "";
  for (const s of sentences) {
    const trimmed = s.trim();
    if (!trimmed) continue;
    if ((buf + " " + trimmed).trim().length <= maxLen) {
      buf = (buf + " " + trimmed).trim();
    } else {
      if (buf) chunks.push(buf);
      buf = trimmed;
    }
  }
  if (buf) chunks.push(buf);
  return chunks;
}

function stopSpeech() {
  currentReading = null;
  stopAiReading();
  if ("speechSynthesis" in window) {
    window.speechSynthesis.cancel();
  }
  if (activeSpeakBtn) {
    activeSpeakBtn.textContent = "🔊 Read";
    activeSpeakBtn.classList.remove("active-toggle");
    activeSpeakBtn = null;
  }
}

function speakText(rawText, btnEl = null) {
  if (btnEl && activeSpeakBtn === btnEl) {
    stopSpeech();
    return;
  }
  const msgId = btnEl?.closest(".msg")?.dataset.msgId;
  if (msgId && aiVoicesOn()) {
    readWithAi(msgId, rawText, btnEl);
    return;
  }
  speakParts(speechParts(rawText), btnEl);
}

// parts: [{ text, voice, pitch, rate }], read one after another
function speakParts(parts, btnEl = null) {
  stopSpeech();
  if (!parts.length) return;
  if (!("speechSynthesis" in window)) {
    showToast("Read-Aloud is not supported in this browser.");
    return;
  }
  if (btnEl) {
    activeSpeakBtn = btnEl;
    btnEl.textContent = "⏹ Stop";
    btnEl.classList.add("active-toggle");
  }

  // Stopping an old reading reports an error a moment later, which mustn't stop the new one
  const reading = currentReading = {};
  let idx = 0;
  const speakNext = () => {
    if (reading !== currentReading) return;
    if (idx >= parts.length) {
      stopSpeech();
      return;
    }
    const part = parts[idx++];
    const u = new SpeechSynthesisUtterance(part.text);
    if (part.voice) u.voice = part.voice;
    u.pitch = part.pitch;
    u.rate = part.rate;
    u.onend = speakNext;
    u.onerror = () => { if (reading === currentReading) stopSpeech(); };
    window.speechSynthesis.speak(u);
  };
  speakNext();
}

function testTtsVoice() {
  prefs.ttsVoiceName = document.getElementById("cfgVoice").value;
  const text = "The rain lashes the cobblestones of Baldur's Gate as the heavy oak door of the Elfsong Tavern creaks open. Roll for initiative!";
  speakParts([{ voice: narratorVoice(), pitch: 1, rate: speechRate(sharesSettings() ? chosenSpeed() : undefined), text }]);
}

/* --------------------------------------------------------------------------
   Stale-Session Failsafe Prompt
-------------------------------------------------------------------------- */

function checkStaleSession(sessionMeta) {
  if (!sessionMeta || !sessionMeta.started_at || !sessionMeta.message_count || isPlayer()) return;
  if (tvMode || practising() || currentState?.campaign?.archived) return;
  const startedDate = new Date(sessionMeta.started_at);
  const now = new Date();
  const sameDay =
    startedDate.getFullYear() === now.getFullYear() &&
    startedDate.getMonth() === now.getMonth() &&
    startedDate.getDate() === now.getDate();

  if (!sessionMeta.is_stale && sameDay) return;

  const key = `${config.campaignId}_s${sessionMeta.session_number}_${startedDate.toDateString()}`;
  if (dismissedStaleKey === key) return;

  const startedStr = fmtDateUK(startedDate);
  const todayStr = fmtDateUK(now);
  document.getElementById("staleModalBody").innerHTML = `
    <p><strong>Session ${sessionMeta.session_number}</strong> still has <strong>${sessionMeta.message_count}</strong> live log entries and started on <strong>${startedStr}</strong>, while today is <strong>${todayStr}</strong>.</p>
    <p class="meta-line" style="white-space:normal; margin-top:6px;">Would you like to End &amp; Archive Session ${sessionMeta.session_number} to Google Drive and start Session ${sessionMeta.session_number + 1}, or continue playing in the live hot log?</p>
  `;
  const modal = document.getElementById("staleSessionModal");
  modal.dataset.staleKey = key;
  modal.classList.add("open");
}

function dismissStaleSession() {
  const modal = document.getElementById("staleSessionModal");
  dismissedStaleKey = modal.dataset.staleKey || "dismissed";
  modal.classList.remove("open");
  showToast("Keeping live session active.");
}

async function archiveFromStalePrompt() {
  const modal = document.getElementById("staleSessionModal");
  dismissedStaleKey = modal.dataset.staleKey || "archived";
  modal.classList.remove("open");
  const ok = await endSession(true);
  if (ok) await startSession();
}

/* --------------------------------------------------------------------------
   Core Campaign Sync & Combat Initiative Bar
-------------------------------------------------------------------------- */

async function refreshState(silent = false) {
  const left = watchCampaign();
  const viewer = getActiveSpeaker();
  try {
    const state = await apiFetch(campaignPath(`/state?viewer=${encodeURIComponent(viewer)}`));
    if (left() || viewer !== getActiveSpeaker()) return; // it may hold the last character's secrets
    if (state.campaign?.sync_version) {
      lastSyncVersion = Number(state.campaign.sync_version);
    }
    applyState(state);
    checkStaleSession(state.session_meta);
    if (!silent) showToast("Campaign synced.");
  } catch (e) {
    if (left()) return;
    showToast(`Sync failed: ${e.message}`, 4500);
  }
}

function applyState(state) {
  const camp = state.campaign || {};
  // Someone reset this campaign, here or on another device
  if (currentState && (currentState.campaign?.reset_at || "") !== (camp.reset_at || "")) {
    clearCampaignCaches();
    document.getElementById("chatFeed").innerHTML =
      `<div class="empty">This campaign was reset. Tap <strong>Start / Recap</strong> to begin again.</div>`;
  }
  // An admin took the party back to the start of the session
  if (currentState && (currentState.campaign?.returned_at || "") !== (camp.returned_at || "")) {
    clearCampaignCaches();
    document.getElementById("chatFeed").innerHTML =
      `<div class="empty">You're back at the start of the session. Tap <strong>Start / Recap</strong> to begin again.</div>`;
  }
  currentState = state;
  applyPartySettings();
  document.body.classList.toggle("archived", Boolean(camp.archived));
  document.getElementById("campTitle").textContent = camp.name || config.campaignId;
  document.getElementById("campMeta").textContent =
    `S${camp.current_session || 1} • ${camp.active_location || "Unknown"} • ${camp.world_clock || "Day 1"}`;

  const sel = document.getElementById("speakerSelect");
  const savedSpeaker = getActiveSpeaker();
  sel.innerHTML = `<option value="Party">Party</option>` +
    (state.characters || []).filter(c => canPlay(c.char_id)).map(c => `<option value="${escapeHtml(c.name)}">${escapeHtml(c.name)}${escapeHtml(controlMark(c))}</option>`).join("");
  if ([...sel.options].some(o => o.value === savedSpeaker)) {
    sel.value = savedSpeaker;
  } else {
    sel.value = "Party";
    localStorage.removeItem(_speakerStorageKey());
  }
  updateWhisperUi();

  renderCombatBar(state.combat);
  renderParty(state.characters || []);
  renderBattleGrid(state.active_grid);
  renderLore(state);
  renderMapOverlay();
  warmPortraits(state.characters || []);
  warmNpcPortraits(state.npcs || []);
  warmPendingVisualCards(state.recent_art || []);

  const openSheetCharId = document.getElementById("sheetModal").dataset.charId;
  if (openSheetCharId && document.getElementById("sheetModal").classList.contains("open")) {
    const freshChar = (state.characters || []).find(c => c.char_id === openSheetCharId);
    if (freshChar) renderFullSheet(freshChar);
    else closeCharacterSheet();
  }

  const openNpcId = document.getElementById("npcModal").dataset.npcId;
  if (openNpcId && document.getElementById("npcModal").classList.contains("open")) {
    const freshNpc = (state.npcs || []).find(n => (n.npc_id || n.entity_id) === openNpcId);
    if (freshNpc) renderNpcDossier(freshNpc);
    else closeNpcDossier();
  }
  refreshStage14(state);
  refreshStage17(state);
  refreshStage18(state);
  refreshStage19(state);
  refreshHelper();
  renderControlBar();
  renderPracticeBar();
}

// The hero a token stands for. The server gives it their character id, but one put down before v30.1 may only have their name.
function heroOfToken(token) {
  const byId = findChar(token?.token_id);
  if (byId || token?.kind !== "player") return byId;
  const words = name => plainName(name).split(" ");
  const within = (a, b) => a.every(w => b.includes(w));
  const heroes = currentState?.characters || [];
  const exact = heroes.filter(c => sameName(token.name, c.name));
  const found = exact.length ? exact : heroes.filter(c => within(words(token.name), words(c.name)) || within(words(c.name), words(token.name)));
  return found.length === 1 ? found[0] : undefined;
}

function tokenPortrait(token) {
  return portraitCache[heroOfToken(token)?.char_id] || npcPortraitCache[token.token_id];
}

// The health of anyone in a fight, by their token or turn order id. Heroes, bosses and vehicles keep their own record.
// Null when it isn't being tracked.
function healthOf(id) {
  const token = (currentState?.active_grid?.tokens || []).find(t => t.token_id === id);
  const turn = currentState?.combat?.active ? (currentState.combat.combatants || []).find(c => c.id === id) : null;
  const own = findChar(id) || heroOfToken(token) || (currentState?.bosses || []).find(b => b.boss_id === id) || findVehicle(id);
  const hp = own?.hp ?? token?.hp ?? turn?.hp;
  if (hp == null) return null;
  const max = Math.max(1, hp, own?.max_hp || turn?.max_hp || token?.max_hp || 0);
  const pct = Math.max(0, Math.min(100, Math.round((hp / max) * 100)));
  return { hp, max, pct, level: pct <= 25 ? "low" : pct <= 55 ? "mid" : "" };
}

const HEALTH_COLOURS = { "": "#217d52", mid: "#8a6316", low: "#a82434" }; // for drawings, dark enough for white numbers

function healthBarHtml(health) {
  return `<div class="hp-bar-wrap"><div class="hp-bar-fill ${health.level}" style="width:${health.pct}%"></div></div>`;
}

function renderCombatBar(combat) {
  const bar = document.getElementById("combatBar");
  if (!bar) return;
  if (!combat || !combat.active || !(combat.combatants || []).length) {
    bar.classList.remove("active");
    bar.innerHTML = "";
    return;
  }

  const list = combat.combatants || [];
  const activeIdx = Math.max(0, Math.min(combat.turn_index || 0, list.length - 1));
  const current = list[activeIdx];

  // Fog hides how healthy a lurking creature is
  const grid = currentState?.active_grid;
  const seen = new Set(fogView(grid).tokens.map(tk => tk.token_id));
  const inFog = new Set((grid?.tokens || []).map(tk => tk.token_id).filter(id => !seen.has(id)));

  const chips = list.map((c, idx) => {
    const activeCls = idx === activeIdx ? "active-turn" : "";
    const kindCls = c.kind === "enemy" ? "kind-enemy" : "kind-player";
    // Someone taken off the grid is dead or gone. The last health they had only means something if it was none.
    const gone = c.off_grid && c.hp !== 0;
    const health = gone || inFog.has(c.id) ? null : healthOf(c.id);
    const hpStr = health ? ` (${health.hp}/${health.max})` : "";
    const mark = controlMark(findChar(c.id) || findHeroByName(c.name) || {});
    return `<div class="init-chip ${kindCls} ${activeCls}${gone || health?.hp === 0 ? " down" : ""}">
      <span>${idx === activeIdx ? "▶ " : ""}<strong>${c.initiative}</strong> ${escapeHtml(c.name + mark)}${hpStr}</span>${health ? healthBarHtml(health) : ""}</div>`;
  }).join("");

  const waiting = dmPlaysNow();
  const turnButtons = waiting
    ? `<button class="xs gold" onclick="letDmPlay()">▶ Play ${escapeHtml(waiting.name)}'s turn</button>
       <button class="xs" onclick="nextCombatTurn()">Skip</button>`
    : `<button class="xs gold" onclick="nextCombatTurn()">Next Turn →</button>`;
  bar.innerHTML = `
    <div class="row-wrap between">
      <strong style="color:var(--gold); font-size:0.8rem;">⚔ ROUND ${combat.round || 1} — ${escapeHtml(current.name)}'s Turn${FIGHT_DIFFICULTIES[combat.difficulty] ? ` <span class="badge">${FIGHT_DIFFICULTIES[combat.difficulty][0]} fight</span>` : ""}</strong>
      <div class="row-wrap">
        ${turnButtons}
        <button class="xs" onclick="endCombatNow()">End Combat</button>
      </div>
    </div>
    <div class="init-track">${chips}</div>
  `;
  bar.classList.add("active");
  // On a phone the order is wider than the screen, so bring whoever's turn it is into view
  const track = bar.querySelector(".init-track");
  const chip = track.querySelector(".active-turn");
  track.scrollLeft = chip.offsetLeft - track.offsetLeft - (track.clientWidth - chip.offsetWidth) / 2;
}

let turnMoving = false;

// Ends the turn that's showing. If the DM plays whoever is next, it carries straight on until a person's turn.
async function nextCombatTurn() {
  const combat = currentState?.combat;
  if (turnMoving || !combat?.active) return;
  if (remoteDmBusy || localTurnInFlight) return showToast("Wait for the DM to finish replying first.", 3500);
  turnMoving = true;
  try {
    // The server only moves on from the turn we can see, so two people pressing this don't skip somebody
    await apiFetch(campaignPath("/combat/next-turn"), "POST", {
      round_number: Number(combat.round) || 1, turn_index: Number(combat.turn_index) || 0
    });
    await refreshState(true);
    if (dmPlaysNow()) letDmPlay();
    else showToast(`It's ${currentState.combat.combatants[currentState.combat.turn_index]?.name}'s turn.`);
  } catch (e) {
    showToast(e.message, 4000);
    if (e.status === 409) refreshState(true);
  } finally {
    turnMoving = false;
  }
}

async function endCombatNow() {
  if (!confirm("Clear the active combat initiative tracker?")) return;
  try {
    await apiFetch(campaignPath("/combat"), "DELETE");
    await refreshState(true);
    showToast("Combat ended.");
  } catch (e) {
    showToast(`End combat failed: ${e.message}`, 4000);
  }
}

// A portrait that doesn't load is tried again after 5 seconds, then less and less often
const portraitTries = {};

function retryPortrait(name, fileIds, id, key, again) {
  const campaignId = config.campaignId;
  const tries = portraitTries[name] || 0;
  portraitTries[name] = tries + 1;
  setTimeout(() => {
    // Someone may have painted a new one meanwhile, or opened another campaign
    if (config.campaignId !== campaignId || fileIds()[id] !== key) return;
    delete fileIds()[id];
    if (currentState) again();
  }, Math.min(5000 * 3 ** tries, 300000));
}

async function warmPortraits(chars) {
  const left = watchCampaign();
  let updated = false;
  await Promise.all(chars.map(async c => {
    const key = c.base_portrait_file_id || c.portrait_art_id || "";
    if (!key) {
      portraitCache[c.char_id] = null;
      portraitFileIdCache[c.char_id] = "";
      return;
    }
    if (portraitCache[c.char_id] !== undefined && portraitFileIdCache[c.char_id] === key) return;
    portraitFileIdCache[c.char_id] = key;
    try {
      const res = await apiFetch(campaignPath(`/characters/${encodeURIComponent(c.char_id)}/portrait`));
      if (left()) return;
      if (!res.has_portrait) throw new Error("Google Drive didn't send it");
      portraitCache[c.char_id] = res.image_data_url;
      delete portraitTries[`hero:${c.char_id}`];
      updated = true;
    } catch {
      if (left() || portraitFileIdCache[c.char_id] !== key) return;
      portraitCache[c.char_id] = null;
      retryPortrait(`hero:${c.char_id}`, () => portraitFileIdCache, c.char_id, key, () => warmPortraits(currentState.characters || []));
    }
  }));
  if (updated && currentState) {
    renderParty(currentState.characters || []);
    renderBattleGrid(currentState.active_grid);
    if (tvMode) renderTv();
    const openId = document.getElementById("sheetModal").dataset.charId;
    if (openId && document.getElementById("sheetModal").classList.contains("open")) {
      const freshChar = (currentState.characters || []).find(c => c.char_id === openId);
      if (freshChar) renderFullSheet(freshChar);
    }
  }
}

async function warmNpcPortraits(npcs) {
  const left = watchCampaign();
  let updated = false;
  const viewer = getActiveSpeaker();
  await Promise.all(npcs.map(async n => {
    const id = n.npc_id || n.entity_id;
    const key = n.portrait_drive_file_id || n.portrait_art_id || "";
    if (!id) return;
    if (!key) {
      npcPortraitCache[id] = null;
      npcPortraitFileIdCache[id] = "";
      return;
    }
    if (npcPortraitCache[id] !== undefined && npcPortraitFileIdCache[id] === key) return;
    npcPortraitFileIdCache[id] = key;
    try {
      const res = await apiFetch(campaignPath(`/npcs/${encodeURIComponent(id)}/portrait${viewerQuery()}`));
      if (left() || viewer !== getActiveSpeaker()) return;
      if (!res.has_portrait) throw new Error("Google Drive didn't send it");
      npcPortraitCache[id] = res.image_data_url;
      delete portraitTries[`npc:${id}`];
      updated = true;
      document.querySelectorAll(`[data-npc-thumb="${id}"]`).forEach(el => {
        el.classList.remove("shimmer-box");
        el.innerHTML = `<img src="${res.image_data_url}" alt="${escapeHtml(n.name)}" data-title="${escapeHtml(n.name)}" data-filename="npc_${escapeHtml(id)}.png" onclick="openLightboxFromImg(this)" />`;
      });
    } catch {
      if (left() || viewer !== getActiveSpeaker() || npcPortraitFileIdCache[id] !== key) return;
      npcPortraitCache[id] = null;
      retryPortrait(`npc:${id}`, () => npcPortraitFileIdCache, id, key, () => warmNpcPortraits(currentState.npcs || []));
    }
  }));
  if (updated && currentState) {
    renderNpcDirectory(currentState.npcs || []);
    renderBattleGrid(currentState.active_grid);
    if (tvMode) renderTv();
    const openNpcId = document.getElementById("npcModal").dataset.npcId;
    if (openNpcId && document.getElementById("npcModal").classList.contains("open")) {
      const freshNpc = (currentState.npcs || []).find(n => (n.npc_id || n.entity_id) === openNpcId);
      if (freshNpc) renderNpcDossier(freshNpc);
    }
  }
}

/* --------------------------------------------------------------------------
   Stage 12: Visual Artifacts (Special Items, Handouts, Landmarks & Chat Art)
-------------------------------------------------------------------------- */

function visualCategoryMeta(category) {
  const cat = String(category || "item").toLowerCase();
  if (cat === "item") return { icon: "🗡", label: "Special Item", folder: "Art/Items" };
  if (cat === "handout") return { icon: "📜", label: "In-World Handout", folder: "Art/Handouts" };
  if (cat === "landmark") return { icon: "🏛", label: "Landmark", folder: "Art/Landmarks" };
  if (cat === "boss") return { icon: "👑", label: "Boss Entrance", folder: "Art/Bosses" };
  if (cat === "npc_portrait") return { icon: "🎭", label: "Character", folder: "Art/NPCs" };
  return { icon: "🎨", label: "Visual Illustration", folder: "Art" };
}

// A picture from the adventure book was never painted, so there's nothing to repaint. Someone who asked for it can still have one painted.
function visualFooterHtml(artId, folderLabel, fromBook, asked) {
  const repaint = (words) => `<button class="xs" onclick="repaintVisualArtifact('${escapeHtml(artId)}')">${words}</button>`;
  if (fromBook) return `<span class="meta-line">📖 From the adventure book • Tap image for fullscreen</span>${asked ? repaint("🎨 Paint one instead") : ""}`;
  return `<span class="meta-line">Saved to Drive/${escapeHtml(folderLabel)} • Tap image for fullscreen</span>${repaint("↻ Repaint")}`;
}

function _applyVisualImageToDom(artId, dataUrl, title, filename, folderLabel, fromBook = false) {
  document.querySelectorAll(`.inline-visual-card[data-visual-id="${artId}"]`).forEach(card => {
    card.dataset.visualStatus = "ready";
    const box = card.querySelector(".visual-media-box");
    if (box) {
      box.classList.remove("shimmer-box");
      box.classList.add("has-img");
      box.innerHTML = `<img src="${dataUrl}" alt="${escapeHtml(title)}" data-title="${escapeHtml(title)}" data-filename="${escapeHtml(filename || "artwork.png")}" onclick="openLightboxFromImg(this)" />`;
    }
    const foot = card.querySelector(".visual-card-footer");
    if (foot) foot.innerHTML = visualFooterHtml(artId, folderLabel, fromBook, card.dataset.visualAsked);
  });
  fillMomentPicture();
}

function appendInlineVisualCard(req, allowAutoPaint = true, isPrivate = false) {
  const feed = document.getElementById("chatFeed");
  const artId = req.art_id;
  if (!artId) return;

  const cat = String(req.category || req.kind || "item").toLowerCase();
  // arrival: the server queued this because the party has just reached a new place
  const meta = req.arrival ? { ...visualCategoryMeta(cat), label: "New Place" } : visualCategoryMeta(cat);
  const title = req.title || meta.label;
  const cachedImg = galleryImageCache[artId];
  const recentMeta = (currentState?.recent_art || []).find(a => a.art_id === artId);
  // book_picture: the book's own picture, which is ready from the start
  const alreadyReady = Boolean(req.book_picture || (recentMeta && recentMeta.status === "ready" && recentMeta.drive_file_id));
  const shouldAutoPaint = Boolean(
    allowAutoPaint && !cachedImg && !alreadyReady && (req.is_user_request || (req.arrival ? prefs.autoPaintPlaces : prefs.autoPaintDiscoveries))
  );

  const card = document.createElement("div");
  card.className = `inline-visual-card visual-cat-${cat}${isPrivate ? " private" : ""}`;
  card.dataset.visualId = artId;
  card.dataset.visualCat = cat;
  card.dataset.visualTitle = title;
  card.dataset.visualStatus = cachedImg ? "ready" : "pending";
  if (req.is_user_request) card.dataset.visualAsked = "1";

  const reqBadge = req.is_user_request
    ? `<span class="badge gold">Player Request</span>`
    : `<span class="badge">${escapeHtml(meta.label)}</span>`;

  let mediaCls = "visual-media-box";
  let mediaInner = "";
  let footerHtml = "";

  if (cachedImg) {
    mediaCls += " has-img";
    mediaInner = `<img src="${cachedImg}" alt="${escapeHtml(title)}" data-title="${escapeHtml(title)}" data-filename="${escapeHtml(recentMeta?.filename || `${cat}.png`)}" onclick="openLightboxFromImg(this)" />`;
    footerHtml = visualFooterHtml(artId, meta.folder, recentMeta ? recentMeta.book_picture : req.book_picture, req.is_user_request);
  } else if (alreadyReady) {
    mediaCls += " shimmer-box";
    mediaInner = `<span>${meta.icon} Loading ${escapeHtml(meta.label.toLowerCase())} from Google Drive...</span>`;
    footerHtml = `<span class="meta-line">${req.book_picture ? "📖 From the adventure book" : `Archived in Drive/${escapeHtml(meta.folder)}`}</span>`;
  } else if (shouldAutoPaint) {
    mediaCls += " shimmer-box";
    mediaInner = `<span>${meta.icon} Painting <strong>${escapeHtml(title)}</strong>...</span><span class="meta-line">Archiving to Drive/${escapeHtml(meta.folder)}</span>`;
    footerHtml = `<span class="meta-line">Nano Banana 2.1 painting in background...</span>`;
  } else if (!allowAutoPaint) {
    mediaCls += " shimmer-box";
    mediaInner = `<span>${meta.icon} Painting <strong>${escapeHtml(title)}</strong>...</span>`;
    footerHtml = `
      <span class="meta-line">Waiting for image or tap to paint now</span>
      <button class="xs gold" onclick="triggerVisualArtifactGeneration('${escapeHtml(artId)}', '', false)">🎨 Paint Now</button>
    `;
  } else {
    mediaInner = `
      <span class="meta-line">${meta.icon} Auto-paint for ${req.arrival ? "new places" : "discoveries"} is turned OFF in Settings.</span>
      <button class="sm gold" onclick="triggerVisualArtifactGeneration('${escapeHtml(artId)}', '', false)">🎨 Paint ${escapeHtml(meta.label)}</button>
    `;
    footerHtml = `<span class="meta-line">Saves to Drive/${escapeHtml(meta.folder)}</span>`;
  }

  card.innerHTML = `
    <div class="row-wrap between">
      <div class="msg-label" style="margin:0;">${meta.icon} ${escapeHtml(title)}</div>
      ${reqBadge}
    </div>
    <div class="${mediaCls}">${mediaInner}</div>
    <div class="row-wrap between visual-card-footer">${footerHtml}</div>
  `;

  feed.appendChild(card);
  feed.scrollTop = feed.scrollHeight;

  if (alreadyReady && !cachedImg) {
    fetchVisualArtifactImage(artId, title, cat);
  } else if (shouldAutoPaint) {
    triggerVisualArtifactGeneration(artId, "", true);
  }
}

async function triggerVisualArtifactGeneration(artId, customPrompt = "", silentStart = false, forceRepaint = false) {
  if (visualPaintingInFlight.has(artId)) return;
  visualPaintingInFlight.add(artId);
  const left = watchCampaign();

  const card = document.querySelector(`.inline-visual-card[data-visual-id="${artId}"]`);
  const cat = card?.dataset.visualCat || "item";
  const title = card?.dataset.visualTitle || "Discovery";
  const meta = visualCategoryMeta(cat);

  if (!silentStart) showToast(`Painting ${title}...`, 8000);

  document.querySelectorAll(`.inline-visual-card[data-visual-id="${artId}"] .visual-media-box`).forEach(box => {
    box.classList.remove("has-img");
    box.classList.add("shimmer-box");
    box.innerHTML = `<span>${meta.icon} Painting <strong>${escapeHtml(title)}</strong>...</span>`;
  });

  try {
    const res = await apiFetch(campaignPath(`/art/visual/${encodeURIComponent(artId)}${viewerQuery()}`), "POST", {
      custom_prompt: customPrompt,
      force_repaint: forceRepaint
    });
    if (left()) return;
    galleryImageCache[artId] = res.image_data_url;
    _applyVisualImageToDom(artId, res.image_data_url, res.title || title, res.filename, meta.folder, res.book_picture);
    showToast(`${res.title || title} painted & saved!`);
  } catch (e) {
    document.querySelectorAll(`.inline-visual-card[data-visual-id="${artId}"] .visual-media-box`).forEach(box => {
      box.classList.remove("shimmer-box");
      box.innerHTML = `
        <span class="meta-line">Could not paint image: ${escapeHtml(e.message)}</span>
        <button class="sm gold" onclick="triggerVisualArtifactGeneration('${escapeHtml(artId)}', '', false, true)">↻ Retry</button>
      `;
    });
    showToast(`Art failed: ${e.message}`, 4500);
  } finally {
    visualPaintingInFlight.delete(artId);
  }
}

async function fetchVisualArtifactImage(artId, fallbackTitle = "Artwork", fallbackCat = "item") {
  if (galleryImageCache[artId] || visualFetchingInFlight.has(artId)) return;
  visualFetchingInFlight.add(artId);
  try {
    const res = await apiFetch(campaignPath(`/art/${encodeURIComponent(artId)}/image${viewerQuery()}`));
    galleryImageCache[artId] = res.image_data_url;
    const meta = visualCategoryMeta(res.category || res.kind || fallbackCat);
    _applyVisualImageToDom(artId, res.image_data_url, res.title || fallbackTitle, res.filename, meta.folder, res.book_picture);
  } catch {
    // Will retry on next sync or manual click
  } finally {
    visualFetchingInFlight.delete(artId);
  }
}

async function repaintVisualArtifact(artId) {
  const custom = prompt("Optional extra visual direction for the repaint (or leave blank to reroll with the same description):", "");
  if (custom === null) return;
  await triggerVisualArtifactGeneration(artId, custom.trim(), false, true);
}

function warmPendingVisualCards(recentArt) {
  if (!recentArt || !recentArt.length) return;
  const readyById = {};
  recentArt.forEach(a => {
    if (a.status === "ready" && a.drive_file_id) readyById[a.art_id] = a;
  });

  document.querySelectorAll('.inline-visual-card[data-visual-status="pending"]').forEach(card => {
    const id = card.dataset.visualId;
    const rec = readyById[id];
    if (!rec) return;
    if (galleryImageCache[id]) {
      const meta = visualCategoryMeta(rec.kind || card.dataset.visualCat);
      _applyVisualImageToDom(id, galleryImageCache[id], rec.title || card.dataset.visualTitle, rec.filename, meta.folder, rec.book_picture);
    } else {
      fetchVisualArtifactImage(id, rec.title || card.dataset.visualTitle, rec.kind || card.dataset.visualCat);
    }
  });
}

/* --------------------------------------------------------------------------
   Dynamic NPC Directory, Inline Encounter Cards & Dossier Modal
-------------------------------------------------------------------------- */

function friendlinessBadgeClass(score) {
  const s = Number(score ?? 1);
  if (s <= -1) return "disp-hostile";
  if (s >= 2) return "disp-friendly";
  return "disp-wary";
}

function appendInlineNpcCard(npcUpdate, allowAutoPaint = true, isPrivate = false) {
  const feed = document.getElementById("chatFeed");
  const npcId = npcUpdate.npc_id;
  const cachedImg = npcPortraitCache[npcId];
  const willAutoPaint = Boolean(allowAutoPaint && npcUpdate.needs_portrait && prefs.autoPaintNpc && !cachedImg);
  const initials = escapeHtml((npcUpdate.name || "?").slice(0, 2).toUpperCase());
  const dispCls = friendlinessBadgeClass(npcUpdate.friendliness_score);
  const headerTag = npcUpdate.is_new ? "🆕 New NPC Profile" : "🎭 NPC Updated";

  const card = document.createElement("div");
  card.className = `inline-npc-card${isPrivate ? " private" : ""}`;
  card.dataset.npcCardId = npcId;

  let thumbInner = initials;
  let thumbExtraCls = "";
  if (cachedImg) {
    thumbInner = `<img src="${cachedImg}" alt="${escapeHtml(npcUpdate.name)}" data-title="${escapeHtml(npcUpdate.name)}" data-filename="npc_${escapeHtml(npcId)}.png" onclick="openLightboxFromImg(this)" />`;
  } else if (willAutoPaint) {
    thumbExtraCls = "shimmer-box";
    thumbInner = "Painting<br>portrait...";
  }

  card.innerHTML = `
    <div class="npc-thumb-lg ${thumbExtraCls}" data-npc-thumb="${escapeHtml(npcId)}">${thumbInner}</div>
    <div style="flex:1; min-width:0; display:flex; flex-direction:column; gap:4px;">
      <div class="row-wrap between">
        <span class="msg-label" style="margin:0;">${headerTag}</span>
        <span class="badge ${dispCls}">${escapeHtml(npcUpdate.friendliness_label || "Neutral")}</span>
      </div>
      <div style="font-weight:700; font-size:0.96rem; color:var(--text);">
        ${escapeHtml(npcUpdate.name)}${npcUpdate.role ? ` <span class="meta-line">• ${escapeHtml(npcUpdate.role)}</span>` : ""}
      </div>
      ${npcUpdate.short_description ? `<div class="meta-line" style="white-space:normal;">${escapeHtml(npcUpdate.short_description)}</div>` : ""}
      <div class="row-wrap" style="margin-top:2px;">
        <button class="xs gold" onclick="openNpcDossier('${escapeHtml(npcId)}')">Open Dossier →</button>
        ${(!cachedImg && !willAutoPaint && npcUpdate.needs_portrait) ? `<button class="xs" onclick="paintNpcPortrait('${escapeHtml(npcId)}', false)">🎨 Paint Portrait</button>` : ""}
      </div>
    </div>
  `;

  feed.appendChild(card);
  feed.scrollTop = feed.scrollHeight;

  if (willAutoPaint) {
    triggerNpcPortraitGeneration(npcId, "", true);
  }
}

async function triggerNpcPortraitGeneration(npcId, customPrompt = "", silentStart = false) {
  if (npcPaintingInFlight.has(npcId)) return;
  npcPaintingInFlight.add(npcId);
  const left = watchCampaign();
  if (!silentStart) showToast("Painting NPC environmental portrait...", 8000);

  document.querySelectorAll(`[data-npc-thumb="${npcId}"]`).forEach(el => {
    el.classList.add("shimmer-box");
    el.innerHTML = "Painting<br>portrait...";
  });

  try {
    const res = await apiFetch(campaignPath(`/art/npc/${encodeURIComponent(npcId)}${viewerQuery()}`), "POST", {
      custom_prompt: customPrompt,
      aspect_ratio: "1:1"
    });
    if (left()) return;
    npcPortraitCache[npcId] = res.image_data_url;
    npcPortraitFileIdCache[npcId] = res.drive_file_id || res.art_id || "painted";
    if (res.art_id) galleryImageCache[res.art_id] = res.image_data_url;

    const npcName = res.npc?.name || npcId;
    document.querySelectorAll(`[data-npc-thumb="${npcId}"]`).forEach(el => {
      el.classList.remove("shimmer-box");
      el.innerHTML = `<img src="${res.image_data_url}" alt="${escapeHtml(npcName)}" data-title="${escapeHtml(npcName)}" data-filename="npc_${escapeHtml(npcId)}.png" onclick="openLightboxFromImg(this)" />`;
    });

    if (currentState && res.npc) {
      const idx = (currentState.npcs || []).findIndex(n => (n.npc_id || n.entity_id) === npcId);
      if (idx >= 0) currentState.npcs[idx] = res.npc;
      renderNpcDirectory(currentState.npcs || []);
      const openNpcId = document.getElementById("npcModal").dataset.npcId;
      if (openNpcId === npcId && document.getElementById("npcModal").classList.contains("open")) {
        renderNpcDossier(res.npc);
      }
    }
    showToast(`Portrait painted for ${npcName}!`);
  } catch (e) {
    document.querySelectorAll(`[data-npc-thumb="${npcId}"]`).forEach(el => {
      el.classList.remove("shimmer-box");
      el.innerHTML = "🎨";
    });
    showToast(`NPC portrait failed: ${e.message}`, 4500);
  } finally {
    npcPaintingInFlight.delete(npcId);
  }
}

async function paintNpcPortrait(npcId, isRepaint = false) {
  const npc = findNpc(npcId);
  let custom = "";
  if (isRepaint) {
    const currentCue = npc?.portrait_prompt || "";
    const entered = prompt("Optional scene/action cue for the new portrait (leave as-is or edit):", currentCue);
    if (entered === null) return;
    custom = entered.trim();
  }
  await triggerNpcPortraitGeneration(npcId, custom, false);
}

function renderNpcDirectory(npcs) {
  const badge = document.getElementById("npcCountBadge");
  if (badge) badge.textContent = npcs.length ? ` (${npcs.length})` : "";

  const el = document.getElementById("npcList");
  if (!el) return;
  if (!npcs.length) {
    el.innerHTML = `<div class="empty">No notable NPCs logged yet. When you meet someone worth remembering, the DM will automatically build their dossier here.</div>`;
    return;
  }

  el.innerHTML = npcs.map(n => {
    const id = n.npc_id || n.entity_id;
    const img = npcPortraitCache[id];
    const initials = escapeHtml((n.name || "?").slice(0, 2).toUpperCase());
    const dispCls = friendlinessBadgeClass(n.friendliness_score);
    const painting = npcPaintingInFlight.has(id);
    const thumbHtml = img
      ? `<img src="${img}" alt="${escapeHtml(n.name)}" />`
      : painting
        ? `<span style="font-size:0.62rem; text-align:center;">Painting...</span>`
        : initials;
    const questsCount = (n.associated_quests || []).length;
    const factsCount = (n.known_facts || []).length;

    return `
      <div class="card party-card" onclick="openNpcDossier('${escapeHtml(id)}')">
        <div class="party-top">
          <div class="avatar-thumb ${painting ? "shimmer-box" : ""}">${thumbHtml}</div>
          <div style="min-width:0; flex:1;">
            <div class="row-wrap between">
              <strong style="color:var(--gold); font-size:0.96rem;">${escapeHtml(n.name)}${privateBadge(n.is_private || n.has_secrets, n.is_private ? "Private" : "You know more")}</strong>
              <span class="badge ${dispCls}">${escapeHtml(n.friendliness_label || "Neutral")}</span>
            </div>
            <div class="meta-line">${escapeHtml([n.role, n.location].filter(Boolean).join(" • ") || n.status || "Alive")}</div>
            <div class="row-wrap" style="margin-top:4px;">
              <span class="badge">${escapeHtml(n.status || "Alive")}</span>
              ${questsCount ? `<span class="badge gold">📜 ${questsCount} Quest${questsCount > 1 ? "s" : ""}</span>` : ""}
              ${factsCount ? `<span class="badge">📝 ${factsCount} Clue${factsCount > 1 ? "s" : ""}</span>` : ""}
            </div>
          </div>
        </div>
        ${n.short_description ? `<div class="meta-line" style="white-space:normal;">${escapeHtml(n.short_description)}</div>` : ""}
        <div class="row-wrap between" onclick="event.stopPropagation()">
          <button class="xs gold" onclick="openNpcDossier('${escapeHtml(id)}')">Full Dossier →</button>
          ${!img ? `<button class="xs" onclick="paintNpcPortrait('${escapeHtml(id)}', false)">🎨 Paint</button>` : ""}
        </div>
      </div>
    `;
  }).join("");
}

function openNpcDossier(npcId) {
  const npc = findNpc(npcId);
  if (!npc) return showToast("NPC dossier not found.");
  const modal = document.getElementById("npcModal");
  modal.dataset.npcId = npcId;
  renderNpcDossier(npc);
  modal.classList.add("open");
}

function closeNpcDossier() {
  document.getElementById("npcModal").classList.remove("open");
}

function renderNpcDossier(n) {
  const id = n.npc_id || n.entity_id;
  const img = npcPortraitCache[id];
  const initials = escapeHtml((n.name || "?").slice(0, 2).toUpperCase());
  const score = Number(n.friendliness_score ?? 1);
  const dispCls = friendlinessBadgeClass(score);
  const painting = npcPaintingInFlight.has(id);

  const litClass = score <= -1 ? "lit-hostile" : score >= 2 ? "lit-friendly" : "lit-wary";
  const meterBars = [-2, -1, 0, 1, 2, 3].map(step =>
    `<div class="friend-step ${step <= score ? litClass : ""}" title="${step}"></div>`
  ).join("");

  const factsHtml = (n.known_facts || []).length
    ? (n.known_facts || []).map((f, idx) => `
        <div class="fact-row">
          <span>• ${escapeHtml(f)}</span>
          <button class="xs sheet-actions" onclick="removeNpcFact('${escapeHtml(id)}', ${idx})" title="Remove">✕</button>
        </div>
      `).join("")
    : `<div class="meta-line">No clues recorded yet.</div>`;

  const questsHtml = (n.associated_quests || []).length
    ? `<div class="row-wrap">` + (n.associated_quests || []).map((q, idx) => `
        <span class="badge gold" style="display:inline-flex; align-items:center; gap:5px;">
          📜 ${escapeHtml(q)}
          <span class="sheet-actions" style="cursor:pointer; opacity:0.8;" onclick="removeNpcQuest('${escapeHtml(id)}', ${idx})" title="Unlink">✕</span>
        </span>
      `).join("") + `</div>`
    : `<div class="meta-line">No quests linked yet.</div>`;

  document.getElementById("npcModalContent").classList.toggle("read-only", tvMode);
  document.getElementById("npcModalContent").innerHTML = `
    <div class="sheet-hero">
      <div class="sheet-portrait ${painting ? "shimmer-box" : ""}">
        ${img
          ? `<img src="${img}" alt="${escapeHtml(n.name)}" style="cursor:pointer;" data-title="${escapeHtml(n.name)}" data-filename="npc_${escapeHtml(id)}.png" onclick="openLightboxFromImg(this)" />`
          : (painting ? `<span style="font-size:0.75rem; text-align:center;">Painting...</span>` : initials)}
      </div>
      <div style="flex:1; min-width:200px;">
        <div class="row-wrap between">
          <h2 style="color:var(--gold); font-size:1.25rem;">${escapeHtml(n.name)}</h2>
          <button class="sm" onclick="closeNpcDossier()">✕ Close</button>
        </div>
        <div class="meta-line" style="font-size:0.85rem; white-space:normal;">
          ${escapeHtml([n.role, n.location].filter(Boolean).join(" • ") || "Notable NPC")}
        </div>
        <div class="row-wrap" style="margin-top:7px;">
          <span class="badge ${dispCls}">${escapeHtml(n.friendliness_label || "Neutral")}</span>
          <span class="badge">${escapeHtml(n.status || "Alive")}</span>
          ${privateBadge(n.is_private || n.has_secrets, n.is_private ? "Only you know them" : "You know more than the others")}
          <button class="xs sheet-actions" onclick="promptNpcStatus('${escapeHtml(id)}')">Edit Status</button>
        </div>
        <div class="row-wrap" style="margin-top:8px;">
          <button class="sm gold sheet-actions" onclick="paintNpcPortrait('${escapeHtml(id)}', ${Boolean(img)})">${img ? "🎨 Repaint Portrait" : "🎨 Paint Portrait"}</button>
          ${img ? `<button class="sm" onclick="openLightbox(npcPortraitCache['${escapeHtml(id)}'], document.querySelector('#npcModalContent h2').textContent)">🔍 Fullscreen</button>` : ""}
        </div>
      </div>
    </div>

    <div class="sheet-section">
      <div class="row-wrap between">
        <h4 style="border:none; padding:0;">Friendliness: ${escapeHtml(n.friendliness_label || "Neutral")} (${score >= 0 ? "+" : ""}${score})</h4>
        <div class="row-wrap sheet-actions">
          <button class="xs" onclick="nudgeNpcFriendliness('${escapeHtml(id)}', -1)" ${score <= -2 ? "disabled" : ""}>− More Hostile</button>
          <button class="xs emerald" onclick="nudgeNpcFriendliness('${escapeHtml(id)}', 1)" ${score >= 3 ? "disabled" : ""}>+ More Friendly</button>
        </div>
      </div>
      <div class="friend-meter">${meterBars}</div>
      <div class="row-wrap between" style="font-size:0.66rem; color:var(--muted);">
        <span>Hostile</span><span>Unfriendly</span><span>Wary</span><span>Neutral</span><span>Friendly</span><span>Allied</span>
      </div>
    </div>

    <div class="sheet-section">
      <h4>Short Description</h4>
      <div style="font-size:0.87rem;">${escapeHtml(n.short_description || "No description logged yet.")}</div>
    </div>

    <div class="sheet-section">
      <div class="row-wrap between">
        <h4 style="border:none; padding:0;">What We Know So Far</h4>
        <button class="xs gold sheet-actions" onclick="promptNpcAddFact('${escapeHtml(id)}')">+ Add Fact</button>
      </div>
      ${factsHtml}
    </div>

    <div class="sheet-section">
      <div class="row-wrap between">
        <h4 style="border:none; padding:0;">Associated Quests</h4>
        <button class="xs gold sheet-actions" onclick="promptNpcAddQuest('${escapeHtml(id)}')">+ Link Quest</button>
      </div>
      ${questsHtml}
    </div>

    ${tvMode ? "" : npcVoiceHtml(n)}
  `;
  if (!tvMode) fillVoice("npc", id);
}

async function patchNpcRecord(npcId, payload) {
  try {
    const updated = await apiFetch(campaignPath(`/npcs/${encodeURIComponent(npcId)}${viewerQuery()}`), "PATCH", payload);
    if (currentState) {
      const idx = (currentState.npcs || []).findIndex(n => (n.npc_id || n.entity_id) === npcId);
      if (idx >= 0) currentState.npcs[idx] = updated;
      renderNpcDirectory(currentState.npcs || []);
      renderNpcDossier(updated);
    }
  } catch (e) {
    showToast(`NPC update failed: ${e.message}`, 4000);
  }
}

async function nudgeNpcFriendliness(npcId, delta) {
  await patchNpcRecord(npcId, { friendliness_delta: delta });
}

async function promptNpcStatus(npcId) {
  const npc = findNpc(npcId);
  const val = prompt("NPC Status (e.g. Alive, Missing, Imprisoned, Dead):", npc?.status || "Alive");
  if (val === null || !val.trim()) return;
  await patchNpcRecord(npcId, { status: val.trim() });
}

async function promptNpcAddFact(npcId) {
  const val = prompt("Add a new clue or fact the party discovered about this NPC:", "");
  if (!val || !val.trim()) return;
  await patchNpcRecord(npcId, { add_known_fact: val.trim() });
}

async function removeNpcFact(npcId, idx) {
  const npc = findNpc(npcId);
  const fact = npc?.known_facts?.[idx];
  if (!fact) return;
  await patchNpcRecord(npcId, { remove_known_fact: fact });
}

async function promptNpcAddQuest(npcId) {
  const val = prompt("Quest title associated with this NPC:", "");
  if (!val || !val.trim()) return;
  await patchNpcRecord(npcId, { add_quest: val.trim() });
}

async function removeNpcQuest(npcId, idx) {
  const npc = findNpc(npcId);
  const quest = npc?.associated_quests?.[idx];
  if (!quest) return;
  await patchNpcRecord(npcId, { remove_quest: quest });
}

/* --------------------------------------------------------------------------
   Table (Chat), Visual Recap Opener, Read-Aloud & Undo / Reroll
-------------------------------------------------------------------------- */

function appendMessage(role, text, actions = [], extraClass = "", gridSnapshot = null, recapImage = null, meta = null) {
  const feed = document.getElementById("chatFeed");
  const empty = feed.querySelector(".empty");
  if (empty) empty.remove();

  const div = document.createElement("div");
  const isWhisper = meta?.visibility === "whisper";
  div.className = `msg ${role} ${extraClass} ${isWhisper ? "whisper" : ""}`.trim();
  div.dataset.role = role;
  div.dataset.rawText = text;
  if (meta?.msg_id) div.dataset.msgId = meta.msg_id;
  if (meta?.msg_id === OPENING_ID) div.dataset.opening = "1";

  let label = role === "model" ? "Dungeon Master" : "Player";
  if (extraClass === "recap") {
    const camp = currentState?.campaign || {};
    const isNew = camp.current_session === 1 && !camp.master_summary && !currentState?.session_meta?.message_count;
    label = isNew || (meta?.msg_id === OPENING_ID && camp.current_session === 1) ? "The adventure begins..." : `Previously on Session ${camp.current_session || ""}...`;
  }

  const whisperBadge = isWhisper
    ? ` <span class="badge whisper">🤫 Private: ${escapeHtml((meta.visible_to || []).join(", ") || "you")}</span>`
    : "";

  let recapImgHtml = "";
  if (recapImage && recapImage.image_data_url) {
    const capTitle = recapImage.title || "Previously on...";
    const capFile = recapImage.filename || "session_recap.png";
    recapImgHtml = `
      <div class="recap-hero-wrap">
        <img src="${recapImage.image_data_url}" alt="${escapeHtml(capTitle)}" data-title="${escapeHtml(capTitle)}" data-filename="${escapeHtml(capFile)}" onclick="openLightboxFromImg(this)" />
        <div class="recap-hero-cap">
          <span>🖼 ${escapeHtml(capTitle)}</span>
          <span class="meta-line">Tap for fullscreen</span>
        </div>
      </div>
    `;
  }

  let toolsHtml = "";
  if (actions && actions.length) {
    const items = actions.map(a => `<li><strong>${escapeHtml(a.tool)}:</strong> ${escapeHtml(a.summary)}</li>`).join("");
    toolsHtml = `<details class="tool-log"><summary>🎲 DM Tool Log (${actions.length})</summary><ul>${items}</ul></details>`;
  }

  let gridCardHtml = "";
  const touchedGrid = (actions || []).some(a => a.tool === "set_combat_grid" || a.tool === "extend_combat_grid" || a.tool === "update_combat_grid" || a.tool === "add_grid_tokens" || a.tool === "move_grid_token");
  if (touchedGrid && gridSnapshot && gridSnapshot.width && gridSnapshot.height) {
    const thumbSvg = buildMiniGridSvg(gridSnapshot);
    gridCardHtml = `
      <div class="inline-grid-card">
        <div class="row-wrap between">
          <strong style="color:var(--gold); font-size:0.82rem;">🗺 ${escapeHtml(gridSnapshot.room_name || "Battle Grid")} (${gridSnapshot.width}×${gridSnapshot.height})</strong>
          <div class="row-wrap">
            <button class="sm gold" onclick="switchView('grid')">Open Grid</button>
            <button class="sm" onclick="downloadGridPng()">Save PNG</button>
          </div>
        </div>
        ${thumbSvg}
      </div>
    `;
  }

  const readBtnHtml = role === "model"
    ? `<button class="xs" onclick="speakMessageCard(this)">🔊 Read</button>`
    : "";

  div.innerHTML = `
    <div class="msg-header">
      <div class="msg-label">${escapeHtml(label)}${whisperBadge}</div>
      ${readBtnHtml}
    </div>
    ${recapImgHtml}
    <div class="msg-body">${withEffects(text, meta?.sounds)}</div>
    ${arrivalsHtml(meta?.arrivals)}
    ${gridCardHtml}
    ${toolsHtml}
  `;
  feed.appendChild(div);
  keepReadingButton(div);
  feed.scrollTop = feed.scrollHeight;
  return div;
}

function speakMessageCard(btn) {
  const card = btn.closest(".msg");
  if (!card) return;
  speakText(card.dataset.rawText || card.textContent, btn);
}

function buildMiniGridSvg(whole) {
  const grid = shownPart(whole);
  const cell = 24;
  const w = grid.width * cell;
  const h = grid.height * cell;
  let rects = "";
  for (let r = 0; r < grid.height; r++) {
    for (let c = 0; c < grid.width; c++) {
      rects += `<rect x="${c * cell}" y="${r * cell}" width="${cell}" height="${cell}" fill="#17141f" stroke="#2f283b" stroke-width="1"/>`;
    }
  }
  const fog = fogView(grid);
  fog.hiddenCells.forEach(({ c, r }) => {
    rects += `<rect x="${c * cell}" y="${r * cell}" width="${cell}" height="${cell}" fill="#07060a"/>`;
  });
  fog.terrain.forEach(t => {
    const pos = parseCoord(t.coord, grid);
    if (!pos) return;
    rects += `<rect x="${pos.c * cell + 2}" y="${pos.r * cell + 2}" width="${cell - 4}" height="${cell - 4}" rx="3" fill="${terrainColorHex(t.type)}"/>`;
  });
  rects += `<g transform="scale(${cell})">${linesSvg(grid, fog)}</g>`;
  fog.tokens.forEach(tk => {
    const pos = parseCoord(tk.coord, grid);
    if (!pos) return;
    const cx = pos.c * cell + cell / 2;
    const cy = pos.r * cell + cell / 2;
    const fill = tk.kind === "enemy" ? "#cf3d4e" : tk.kind === "player" ? "#34b378" : "#dfb052";
    const init = escapeHtml((tk.name || "?").slice(0, 2).toUpperCase());
    rects += `<circle cx="${cx}" cy="${cy}" r="${cell * 0.36}" fill="${fill}" stroke="#0d0b10" stroke-width="1.5"/>`;
    rects += `<text x="${cx}" y="${cy + 3}" text-anchor="middle" fill="#fff" font-size="8" font-weight="700" font-family="sans-serif">${init}</text>`;
  });
  return `<svg class="inline-grid-thumb" viewBox="0 0 ${w} ${h}" preserveAspectRatio="xMidYMid meet">${rects}</svg>`;
}

async function startSession() {
  stopSpeech();
  const btn = document.getElementById("btnStartSession");
  btn.disabled = true;
  btn.textContent = "Loading...";
  const left = watchCampaign();
  const viewer = getActiveSpeaker();
  try {
    const data = await apiFetch(campaignPath(`/session/start?viewer=${encodeURIComponent(viewer)}`), "POST");
    if (left() || viewer !== getActiveSpeaker()) return;
    if (data.state?.campaign?.sync_version) {
      lastSyncVersion = Number(data.state.campaign.sync_version);
    }
    applyState(data.state);

    if (data.recap_image && data.recap_image.art_id && data.recap_image.image_data_url) {
      galleryImageCache[data.recap_image.art_id] = data.recap_image.image_data_url;
    }

    const feed = document.getElementById("chatFeed");
    feed.innerHTML = "";
    const msgs = data.recent_messages || [];
    openingPainting = { campaignId: config.campaignId, session: data.session_number, image: data.recap_image || null };
    // Before anyone has played, the opening is already the first message
    const unplayed = msgs.some(m => m.msg_id === OPENING_ID && m.text === data.recap);
    let recapCard = unplayed ? null : appendMessage("model", data.recap, [], "recap", null, data.recap_image || null);
    msgs.forEach(m => {
      if (m.msg_id === OPENING_ID) {
        const card = appendOpening(m);
        if (unplayed) recapCard = card;
        return;
      }
      appendMessage(m.role, m.text, m.actions_taken || [], "", null, null, m);
      if (Array.isArray(m.visual_requests) && m.visual_requests.length) {
        m.visual_requests.forEach(v => appendInlineVisualCard(v, false, m.visibility === "whisper"));
      }
      appendOfferCards(m.offers);
      appendBargainCards(m.bargains);
    });
    lastMessagesFingerprint = _messagesFingerprint(msgs);
    warmPendingVisualCards(data.state?.recent_art || []);
    switchView("chat");
    showToast(`Session ${data.session_number} ready!`);
    checkStaleSession(data.session_meta || data.state?.session_meta);
    if (prefs.autoReadDm && recapCard) {
      const readBtn = recapCard.querySelector("button");
      speakText(data.recap, readBtn);
    }
  } catch (e) {
    showToast(`Preload error: ${e.message}`, 4500);
  } finally {
    btn.disabled = false;
    btn.textContent = "Start / Recap";
  }
}

// Use this whenever the app changes the message box, so the box resizes and shows the newest words
function setChatText(text) {
  const input = document.getElementById("chatInput");
  input.value = text;
  fitChatInput();
  input.scrollTop = input.scrollHeight;
}

// Grows the message box with its text. CSS holds it between 2 and 10 lines; it also stays under half
// of what's visible, because an iPhone's keyboard covers much of the screen. After that it scrolls.
function fitChatInput() {
  const input = document.getElementById("chatInput");
  if (!input.offsetWidth) return; // hidden behind another tab: it's fitted when it comes back
  const feed = document.getElementById("chatFeed");
  const feedAtEnd = feed.scrollHeight - feed.scrollTop - feed.clientHeight < 40;
  const scrolled = input.scrollTop;
  const view = window.visualViewport;
  const room = (view ? view.height * view.scale : window.innerHeight) / 2;

  input.style.height = "auto";
  const borders = input.offsetHeight - input.clientHeight;
  input.style.height = `${Math.min(input.scrollHeight + borders, room)}px`;
  input.scrollTop = scrolled;
  if (feedAtEnd) feed.scrollTop = feed.scrollHeight;
}

function setupChatInput() {
  const input = document.getElementById("chatInput");
  input.addEventListener("input", fitChatInput);
  (window.visualViewport || window).addEventListener("resize", fitChatInput); // keyboard opens or closes
  // Rotating the phone or coming back to this tab changes the width, and so the number of lines
  let width = 0;
  new ResizeObserver(() => {
    if (input.offsetWidth === width) return;
    width = input.offsetWidth;
    fitChatInput();
  }).observe(input);
}

function fillPrompt(text) {
  setChatText(text);
  document.getElementById("chatInput").focus();
}

function handleChatKey(e) {
  if (e.key === "Enter" && !e.shiftKey && window.innerWidth > 768) {
    e.preventDefault();
    sendChat();
  }
}

/* ---- Stopping the DM ---- */

const STOP_AFTER_MS = 700; // so a double tap on Send doesn't stop the message it has just sent
let myTurnId = "";     // the message this page is waiting for an answer to
let stoppingTurn = ""; // the one it has asked the server to stop

// The words of the last message sent, until it's answered. They outlive a dropped connection or a reload.
const sentKey = () => `aidm_sent_${config.campaignId}`;

function pressSend() {
  if (localTurnInFlight) stopDm(myTurnId);
  else sendChat();
}

function showSendButton() {
  const btn = document.getElementById("btnSend");
  const canStop = localTurnInFlight && myTurnId && stoppingTurn !== myTurnId;
  btn.classList.toggle("danger", localTurnInFlight);
  btn.classList.toggle("primary", !localTurnInFlight);
  btn.disabled = localTurnInFlight ? !canStop : remoteDmBusy;
  if (localTurnInFlight) btn.textContent = canStop ? "■ Stop" : stoppingTurn ? "Stopping..." : "...";
  else updateWhisperUi();
}

// The server puts back everything the DM had changed, then ends the message's own request with a 410
async function stopDm(turnId) {
  if (!turnId || stoppingTurn === turnId) return;
  stoppingTurn = turnId;
  const isMine = localTurnInFlight && turnId === myTurnId;
  if (isMine) showSendButton();
  try {
    const res = await apiFetch(campaignPath("/chat/stop"), "POST", { turn_id: turnId });
    if (!res.stopping) {
      showToast("Too late to stop it, because the reply is already here. Undo takes it back.", 5000);
    } else if (!isMine) {
      const sent = JSON.parse(sessionStorage.getItem(sentKey()) || "null");
      if (sent?.turnId === turnId) giveWordsBack(sent);
      showToast("The DM has been stopped.");
    }
  } catch (e) {
    stoppingTurn = "";
    showToast(`Couldn't stop the DM: ${e.message}`, 4500);
    if (localTurnInFlight) showSendButton();
  }
}

// Puts an unanswered message back in the box, in front of anything typed since. Returns whether it did.
function giveWordsBack({ msg, speaker, whisper }) {
  sessionStorage.removeItem(sentKey());
  if (!msg) return false;
  if (whisper) {
    // Someone else may be at this device now, so a whisper only goes back to the hero who wrote it
    if (getActiveSpeaker() !== speaker) return false;
    toggleWhisperMode(true);
  }
  const input = document.getElementById("chatInput");
  setChatText([msg, input.value.trim()].filter(Boolean).join(" "));
  input.focus();
  return true;
}

const shimmerHtml = words => `<span class="shimmer-text">${escapeHtml(words)}...</span>`;
const STEP_EVERY_MS = 2000;

// Shows what the DM is doing on its waiting line, until the line is taken away
function followDmStep(line, viewer) {
  const look = async () => {
    if (!line.isConnected) return;
    try {
      const { dm_step } = await apiFetch(campaignPath(`/dm-step?viewer=${encodeURIComponent(viewer)}`));
      const words = line.querySelector(".shimmer-text");
      if (dm_step && words.textContent !== `${dm_step}...`) words.textContent = `${dm_step}...`;
    } catch (e) {
      if (e.status) return; // the server can't say. A dropped connection has no status, so try that again
    }
    setTimeout(look, STEP_EVERY_MS);
  };
  setTimeout(look, STEP_EVERY_MS);
}

// keepWords: someone typed this message, so it goes back in the box if it isn't answered
async function sendChat(overrideMsg = null, overrideSpeaker = null, overrideWhisper = null, sendRolls = false, keepWords = overrideMsg === null) {
  if (localTurnInFlight) {
    showToast("The DM is still answering. Press Stop to take your message back.", 3500);
    return;
  }
  if (remoteDmBusy) {
    showToast("Wait a moment — the DM is answering another player.", 3500);
    return;
  }
  stopSpeech();
  cancelVoiceInput();
  const input = document.getElementById("chatInput");
  const msg = (overrideMsg !== null ? overrideMsg : input.value).trim();
  if (!msg) return;
  const speaker = overrideSpeaker || getActiveSpeaker();
  const spokenAs = findHeroByName(speaker);
  if (!sendRolls && heroControl(spokenAs) === "other") {
    return askToTake(spokenAs, () => sendChat(overrideMsg, overrideSpeaker, overrideWhisper, false, keepWords));
  }
  const isWhisper = overrideWhisper !== null ? overrideWhisper : whisperMode;
  const turnMeta = isWhisper ? { visibility: "whisper", visible_to: [speaker] } : null;
  const turnId = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const sent = { turnId, msg: keepWords ? msg : "", speaker, whisper: isWhisper };
  const sentAt = sentKey();
  const left = watchCampaign();
  const viewer = getActiveSpeaker();
  const newViewer = () => getActiveSpeaker() !== viewer; // someone else may be at this device by the time the DM answers

  if (overrideMsg === null) setChatText("");
  const userCard = appendMessage("user", `[${speaker}]: ${msg}`, [], "", null, null, turnMeta);
  localTurnInFlight = true;
  rollsOnTheirWay = isWhisper ? "whisper" : "public";
  renderRollBar();
  sessionStorage.setItem(sentAt, JSON.stringify(sent));
  showSendButton();
  const stopSoon = setTimeout(() => { myTurnId = turnId; showSendButton(); }, STOP_AFTER_MS);
  setSyncDot("busy", "DM thinking...");

  const feed = document.getElementById("chatFeed");
  const thinking = document.createElement("div");
  thinking.className = "msg model";
  thinking.innerHTML = `<div class="msg-label">Dungeon Master</div><div class="meta-line" role="status">${shimmerHtml("Thinking")}</div>`;
  feed.appendChild(thinking);
  followDmStep(thinking, speaker);
  feed.scrollTop = feed.scrollHeight;

  try {
    const data = await apiFetch(campaignPath("/chat"), "POST", {
      speaker,
      message: msg,
      is_whisper: isWhisper,
      send_rolls: sendRolls,
      turn_id: turnId
    });
    thinking.remove();
    sessionStorage.removeItem(sentAt);
    if (left() || (isWhisper && newViewer())) {
      syncForcePending = true;
      return;
    }
    // The server adds any dice results that were waiting to go
    if (data.player_message && data.player_message !== msg) {
      userCard.dataset.rawText = `[${speaker}]: ${data.player_message}`;
      userCard.querySelector(".msg-body").innerHTML = renderMarkdown(userCard.dataset.rawText);
    }
    // Secret notes the DM slipped to this character during a public turn
    (newViewer() ? [] : data.private_whispers || []).forEach(w => {
      appendMessage("model", w.text, [], "", null, null, { msg_id: w.msg_id, visibility: "whisper", visible_to: [w.recipient] });
      appendBargainCards(w.bargains);
    });
    const dmCard = appendMessage(
      "model", data.dm_reply, data.actions_taken || [], "", data.state?.active_grid || null, null, { ...turnMeta, msg_id: data.msg_id, sounds: data.sounds, arrivals: data.arrivals }
    );
    rollsOnTheirWay = "";
    helperMessageSent(speaker, msg); // before the new state, while it's still the turn they acted on
    if (newViewer()) syncForcePending = true; // this state is what the last character may see
    else if (data.state) {
      lastSyncVersion = Number(data.state.campaign?.sync_version || lastSyncVersion);
      applyState(data.state);
    }

    // Trigger inline NPC encounter cards & auto-portraits
    (data.npc_updates || []).forEach(u => {
      if (u.is_new || u.needs_portrait) {
        appendInlineNpcCard(u, true, isWhisper);
      }
    });

    // Stage 12: Trigger inline visual cards (special items, handouts, landmarks, player requests)
    (data.visual_requests || []).forEach(v => {
      appendInlineVisualCard(v, true, isWhisper);
    });
    appendOfferCards(data.offers);
    appendBargainCards(data.bargains);

    if (prefs.autoReadDm && dmCard && !isWhisper) {
      const readBtn = dmCard.querySelector("button");
      speakText(data.dm_reply, readBtn);
    }
    setSyncDot("live", `Live Co-Op Sync v${lastSyncVersion}`);
  } catch (e) {
    thinking.remove();
    if (left()) {
      if (e.status) sessionStorage.removeItem(sentAt);
      syncForcePending = true;
      return;
    }
    // The server keeps nothing from a turn that failed, so give the words back. With no status the connection dropped,
    // and the DM may still be answering: the next sync shows it.
    const stopped = e.status === 410;
    let gaveBack = false;
    if (e.status) {
      userCard.remove();
      gaveBack = giveWordsBack(sent);
      syncForcePending = true;
    }
    if (sendRolls) {
      userCard.remove();
      // The DM is busy, or another device sent them first. The next sync tells which.
      if (e.status === 409) rollsToSend = { speaker, whisper: isWhisper };
      syncForcePending = true;
    }
    if (stopped) {
      showToast(sendRolls ? "Stopped. Your dice results are still waiting to be sent."
        : gaveBack ? "Stopped. Your message is back in the box, and nothing from it counted." : "Stopped. Nothing from that message counted.", 5000);
    } else if (!sendRolls || e.status !== 409) showToast(`DM turn failed: ${e.message}`, 5000);
    setSyncDot("live", "Live Co-Op Sync active");
  } finally {
    localTurnInFlight = false;
    rollsOnTheirWay = "";
    renderRollBar(); // if it failed or was stopped, the results are still here to send
    clearTimeout(stopSoon);
    myTurnId = stoppingTurn = "";
    showSendButton();
    _runPendingSync();
  }
}

function _stripLastTurnFromFeed() {
  const feed = document.getElementById("chatFeed");
  const nodes = [...feed.querySelectorAll(".msg:not(.recap), .inline-npc-card, .inline-visual-card, .inline-offer-card")];
  for (let i = nodes.length - 1; i >= 0; i--) {
    const role = nodes[i].dataset.role;
    nodes[i].remove();
    if (role === "user") break;
  }
}

function _parseSpeakerMessage(raw) {
  const m = /^\[([^\]]+)\]:\s*([\s\S]*)$/.exec(String(raw || "").trim());
  if (m) return { speaker: m[1].trim(), text: m[2].trim() };
  return { speaker: "Party", text: String(raw || "").trim() };
}

async function undoLastTurn(reroll = false) {
  stopSpeech();
  const promptText = reroll
    ? "Take back the DM's last reply and ask for a new one? Everything it changed goes back first, such as HP, gold and spell slots."
    : "Take back the last message and the DM's reply? Everything the DM changed goes back too, such as HP, gold and spell slots.";
  if (!confirm(promptText)) return;

  try {
    const res = await apiFetch(campaignPath(`/chat/undo?viewer=${encodeURIComponent(getActiveSpeaker())}`), "POST");
    const userCards = document.querySelectorAll("#chatFeed .msg.user");
    const lastCardWasWhisper = Boolean(userCards[userCards.length - 1]?.classList.contains("whisper"));
    _stripLastTurnFromFeed();
    if (!reroll) helperTurnUndone();
    if (res.state?.campaign?.sync_version) {
      lastSyncVersion = Number(res.state.campaign.sync_version);
    }
    if (res.state) applyState(res.state);

    const removedUser = (res.removed || []).find(r => r.role === "user");
    const parsed = removedUser ? _parseSpeakerMessage(removedUser.text) : null;
    // A rerolled whisper must stay a whisper
    const wasWhisper = removedUser?.visibility ? removedUser.visibility === "whisper" : lastCardWasWhisper;

    if (reroll && parsed && parsed.text) {
      showToast("Rerolling DM response...");
      await sendChat(parsed.text, parsed.speaker, wasWhisper, false, true);
    } else {
      if (parsed && parsed.text) {
        setChatText(parsed.text);
        if (wasWhisper && parsed.speaker === getActiveSpeaker()) toggleWhisperMode(true);
        document.getElementById("chatInput").focus();
      }
      showToast(res.put_back
        ? "Undone, and everything the DM changed is back as it was. Your words are in the box."
        : "Undone, and your words are in the box. That turn was too old or too big to put HP, gold and spell slots back, so check them on the Party tab.", res.put_back ? 4500 : 9000);
    }
  } catch (e) {
    showToast(`Undo failed: ${e.message}`, 4500);
  }
}

async function endSession(skipConfirm = false) {
  if (!skipConfirm && !confirm("End the current session, archive a Markdown recap + closing scene painting to Google Drive, and advance to the next session?")) {
    return false;
  }
  stopSpeech();
  const btn = document.getElementById("btnEndSession");
  btn.disabled = true;
  btn.textContent = "Archiving & Painting...";
  showToast("Archiving session log & painting closing scene...", 10000);
  const left = watchCampaign();
  try {
    const data = await apiFetch(campaignPath("/session/end"), "POST", {
      made_at: backupStamp()
    });
    if (left()) return false;
    lastMessagesFingerprint = "";
    await refreshState(true);

    if (data.recap_art && data.recap_art.image_data_url) {
      galleryImageCache[data.recap_art.art_id] = data.recap_art.image_data_url;
      const feed = document.getElementById("chatFeed");
      const finale = document.createElement("div");
      finale.className = "msg model recap";
      const capTitle = data.recap_art.title || `Session ${data.archived_session} Finale`;
      finale.innerHTML = `
        <div class="msg-label">📜 Archived Session ${data.archived_session} — ${escapeHtml(data.session_title)}</div>
        <div class="recap-hero-wrap">
          <img src="${data.recap_art.image_data_url}" alt="${escapeHtml(capTitle)}" data-title="${escapeHtml(capTitle)}" data-filename="${escapeHtml(data.recap_art.filename || "session_recap.png")}" onclick="openLightboxFromImg(this)" />
          <div class="recap-hero-cap">
            <span>🖼 Saved to Drive/Art/Recaps • Ready for Session ${data.next_session} Start / Recap</span>
          </div>
        </div>
      `;
      feed.appendChild(finale);
      feed.scrollTop = feed.scrollHeight;
    }

    showToast(`Archived Session ${data.archived_session}: "${data.session_title}"!${data.letter_sent ? " Someone has a message waiting." : ""}${data.world_turn_error ? ` ${data.world_turn_error}` : ""}${
      !data.backup ? "" : data.backup.ok ? " Backed up to Drive." : " The backup didn't finish, so press Back up in Settings."}`, 5500);
    return true;
  } catch (e) {
    showToast(`Archive failed: ${e.message}`, 5000);
    return false;
  } finally {
    btn.disabled = false;
    btn.textContent = "End & Archive";
  }
}

/* --------------------------------------------------------------------------
   Digital Dice Tray
-------------------------------------------------------------------------- */

function openDiceTray() {
  renderDiceTray();
  document.getElementById("diceModal").classList.add("open");
}

function closeDiceTray() {
  document.getElementById("diceModal").classList.remove("open");
}

function selectDie(sides) {
  diceState.sides = sides;
  renderDiceTray();
}

function setDiceMode(mode) {
  diceState.mode = mode;
  renderDiceTray();
}

function renderDiceTray() {
  document.querySelectorAll(".dice-btn").forEach(b => {
    b.classList.toggle("selected", Number(b.dataset.sides) === diceState.sides);
  });
  document.querySelectorAll(".dice-mode-btn").forEach(b => {
    b.classList.toggle("gold", b.dataset.mode === diceState.mode);
  });
  document.getElementById("diceCount").value = String(diceState.count);
  document.getElementById("diceMod").value = String(diceState.mod);
  const canAdv = diceState.sides === 20 && diceState.count === 1;
  document.getElementById("diceModeRow").style.opacity = canAdv ? "1" : "0.45";
}

function rollDigitalDice() {
  diceState.count = Math.max(1, Math.min(20, parseInt(document.getElementById("diceCount").value, 10) || 1));
  diceState.mod = Math.max(-30, Math.min(50, parseInt(document.getElementById("diceMod").value, 10) || 0));
  const reason = document.getElementById("diceReason").value.trim();

  const useAdvDis = diceState.sides === 20 && diceState.count === 1 && diceState.mode !== "normal";
  const rand = s => Math.floor(Math.random() * s) + 1;
  let rolls = [];
  let base = 0;

  if (useAdvDis) {
    const r1 = rand(20), r2 = rand(20);
    rolls = [r1, r2];
    base = diceState.mode === "adv" ? Math.max(r1, r2) : Math.min(r1, r2);
  } else {
    for (let i = 0; i < diceState.count; i++) rolls.push(rand(diceState.sides));
    base = rolls.reduce((a, b) => a + b, 0);
  }

  const total = base + diceState.mod;
  const modStr = diceState.mod ? fmtSigned(diceState.mod) : "";
  const modeTag = useAdvDis ? ` ${diceState.mode.toUpperCase()}` : "";
  const formula = `${diceState.count}d${diceState.sides}${modStr}${modeTag}`;
  const natNote = (diceState.sides === 20 && diceState.count === 1)
    ? (base === 20 ? " — NAT 20!" : base === 1 ? " — NAT 1!" : "")
    : "";

  diceState.lastFormatted = `[Digital Roll${reason ? ` — ${reason}` : ""}: ${formula} → [${rolls.join(", ")}]${modStr} = ${total}${natNote}]`;

  document.getElementById("diceResultBox").innerHTML = `
    <div class="dice-total">${total}</div>
    <div class="meta-line" style="white-space:normal;">${escapeHtml(formula)} • Rolls: [${rolls.join(", ")}]${escapeHtml(natNote)}</div>
  `;
  document.getElementById("btnDiceInsert").disabled = false;
  document.getElementById("btnDiceSend").disabled = false;
}

function insertDiceRoll() {
  if (!diceState.lastFormatted) rollDigitalDice();
  const input = document.getElementById("chatInput");
  setChatText((input.value.trim() ? `${input.value.trim()} ` : "") + diceState.lastFormatted);
  closeDiceTray();
  switchView("chat");
  input.focus();
}

async function sendDiceRollNow() {
  if (!diceState.lastFormatted) rollDigitalDice();
  const payload = diceState.lastFormatted;
  closeDiceTray();
  switchView("chat");
  await sendChat(payload, null, null, false, true);
}

/* --------------------------------------------------------------------------
   Art & Handouts Gallery (With Category Filter Pills) + Fullscreen Lightbox
-------------------------------------------------------------------------- */

function setGalleryFilter(filter) {
  currentGalleryFilter = filter || "all";
  document.querySelectorAll("#galleryFilterBar button").forEach(b => {
    b.classList.toggle("active", b.dataset.filter === currentGalleryFilter);
  });
  renderGallery();
}

function _galleryKindLabel(kind) {
  const map = {
    portrait: "Party Portrait",
    npc_portrait: "NPC Portrait",
    item: "Special Item",
    handout: "Handout",
    landmark: "Landmark",
    session_recap: "Session Recap",
    local_map: "Street Map",
    world_map: "World Map",
    scene: "Scene Art",
    boss: "Boss Entrance"
  };
  return map[kind] || "Artwork";
}

function _matchesGalleryFilter(item) {
  if (currentGalleryFilter === "all") return true;
  const k = item.kind || "scene";
  if (currentGalleryFilter === "item") return k === "item";
  if (currentGalleryFilter === "handout") return k === "handout";
  if (currentGalleryFilter === "landmark") return k === "landmark";
  if (currentGalleryFilter === "scenes") return k === "scene" || k === "session_recap" || k === "boss";
  if (currentGalleryFilter === "characters") return k === "portrait" || k === "npc_portrait";
  if (currentGalleryFilter === "maps") return k === "world_map" || k === "local_map";
  return true;
}

async function loadGallery() {
  const listEl = document.getElementById("galleryList");
  const viewer = getActiveSpeaker();
  const left = watchCampaign();
  listEl.innerHTML = `<div class="empty">Loading campaign artwork index...</div>`;
  try {
    const res = await apiFetch(campaignPath(`/art${viewerQuery()}`));
    if (left() || viewer !== getActiveSpeaker()) return;
    galleryItems = res.items || [];
    renderGallery();
  } catch (e) {
    listEl.innerHTML = `<div class="empty">Could not load gallery: ${escapeHtml(e.message)}</div>`;
  }
}

function renderGallery() {
  const listEl = document.getElementById("galleryList");
  const filtered = galleryItems.filter(_matchesGalleryFilter);
  if (!filtered.length) {
    listEl.innerHTML = `<div class="empty">No archived artwork in this category yet.</div>`;
    return;
  }

  listEl.innerHTML = filtered.map(item => {
    const cached = galleryImageCache[item.art_id];
    const kindLabel = _galleryKindLabel(item.kind);
    const dateStr = item.created_at ? fmtDateUK(item.created_at) : "";
    const thumbHtml = cached
      ? `<img src="${cached}" alt="${escapeHtml(item.title)}" />`
      : `<span>🖼 Tap to load from Drive</span>`;
    return `
      <div class="card">
        <div class="gallery-thumb" onclick="openGalleryArt('${escapeHtml(item.art_id)}')">${thumbHtml}</div>
        <div class="row-wrap between">
          <strong style="color:var(--gold); font-size:0.86rem;">${escapeHtml(item.title || item.filename)}${privateBadge(item.visible_to?.length)}</strong>
          <span class="badge">${kindLabel}</span>
        </div>
        <div class="row-wrap between">
          <span class="meta-line">${dateStr}${item.session_number ? ` • S${item.session_number}` : ""}</span>
          <button class="sm gold" onclick="openGalleryArt('${escapeHtml(item.art_id)}')">${cached ? "Fullscreen" : "Load & View"}</button>
        </div>
      </div>
    `;
  }).join("");
}

async function openGalleryArt(artId) {
  const item = galleryItems.find(x => x.art_id === artId) || { art_id: artId, title: "Artwork" };
  let dataUrl = galleryImageCache[artId];
  if (!dataUrl) {
    showToast("Fetching full-res image from Google Drive...", 6000);
    try {
      const res = await apiFetch(campaignPath(`/art/${encodeURIComponent(artId)}/image${viewerQuery()}`));
      dataUrl = res.image_data_url;
      galleryImageCache[artId] = dataUrl;
      renderGallery();
    } catch (e) {
      showToast(`Load failed: ${e.message}`, 4500);
      return;
    }
  }
  openLightbox(dataUrl, item.title || "Campaign Artwork", item.filename || "artwork.png");
}

function openLightboxFromImg(imgEl) {
  if (!imgEl || !imgEl.src) return;
  openLightbox(imgEl.src, imgEl.dataset.title || imgEl.alt || "Campaign Artwork", imgEl.dataset.filename || "artwork.png");
}

function openLightbox(dataUrl, title, filename = "artwork.png") {
  document.getElementById("lightboxTitle").textContent = title;
  document.getElementById("lightboxImg").src = dataUrl;
  const dl = document.getElementById("lightboxDownload");
  dl.href = dataUrl;
  dl.download = filename;
  document.getElementById("lightboxModal").classList.add("open");
}

function closeLightbox() {
  document.getElementById("lightboxModal").classList.remove("open");
}

/* --------------------------------------------------------------------------
   Zoomable Square Battle Grid (Micro Scale)
-------------------------------------------------------------------------- */

// Squares are named to match the real grids: X0 Y0 is the centre, X rises to the right and Y rises upwards.
// The server sends the edges of the grid (min_x, max_y and so on). c and r count across and down from the top left.
function squareName(grid, c, r) {
  return `X${grid.min_x + c} Y${grid.max_y - r}`;
}

// Reads X3 Y-2, and the quicker x3y-2 or 3,-2
function parseCoord(coord, grid = currentState?.active_grid) {
  const m = /^(?:X\s*(-?\d+)\s*,?\s*Y\s*(-?\d+)|\(?\s*(-?\d+)\s*,\s*(-?\d+)\s*\)?)$/i.exec(String(coord || "").trim().replace(/[\u2212\u2013]/g, "-"));
  if (!m || !grid) return null;
  return { c: Number(m[1] ?? m[3]) - grid.min_x, r: grid.max_y - Number(m[2] ?? m[4]) };
}

// X0 Y0, counted from the top left, or null if this grid doesn't reach it
function originSquare(grid) {
  const pos = parseCoord("X0 Y0", grid);
  return pos && pos.c >= 0 && pos.r >= 0 && pos.c < grid.width && pos.r < grid.height ? pos : null;
}

function terrainClass(type) {
  const t = String(type || "").toLowerCase();
  if (t === "solid") return "ter-solid"; // rock, or the thickness of a wall, on a grid copied from the book
  if (t.includes("wall")) return "ter-wall";
  if (/door|\barch|gate/.test(t)) return "ter-door";
  if (t.includes("bar") || t.includes("counter")) return "ter-bar";
  if (t.includes("table") || t.includes("chair") || t.includes("furniture")) return "ter-table";
  if (t.includes("pillar") || t.includes("column")) return "ter-pillar";
  if (t.includes("water") || t.includes("river") || t.includes("pool")) return "ter-water";
  if (t.includes("fire") || t.includes("hearth") || t.includes("brazier")) return "ter-fire";
  if (t.includes("lava") || t.includes("magma")) return "ter-lava";
  if (t.includes("stair")) return "ter-stairs";
  return "ter-other";
}

function terrainColorHex(type) {
  const cls = terrainClass(type);
  const map = {
    "ter-solid": "#35303f",
    "ter-wall": "#504a59",
    "ter-door": "#9e6b37",
    "ter-bar": "#855834",
    "ter-table": "#694b34",
    "ter-pillar": "#6a6778",
    "ter-water": "#2a5d8a",
    "ter-fire": "#c94b28",
    "ter-lava": "#d64524",
    "ter-stairs": "#554c73",
    "ter-other": "#6b5785"
  };
  return map[cls] || "#6b5785";
}

function setBattleZoom(newSize) {
  battleTileSize = Math.max(10, Math.min(124, Math.round(newSize)));
  document.documentElement.style.setProperty("--tile-size", `${battleTileSize}px`);
  // Zoomed right out there's only room for the colours and the creatures
  document.documentElement.classList.toggle("tiny-tiles", battleTileSize < 36);
  const pct = Math.round((battleTileSize / 62) * 100);
  const lbl = document.getElementById("gridZoomLbl");
  if (lbl) lbl.textContent = `${pct}%`;
  requestAnimationFrame(() => renderGridSvgOverlay());
}

function fitBattleGrid() {
  const grid = shownPart(currentState?.active_grid);
  const vp = document.getElementById("battleViewport");
  if (!grid || !vp) return;
  // The row names and edges take 80px, and there's a 2px gap beside each square
  setBattleZoom(Math.min(96, Math.floor((vp.clientWidth - 80) / grid.width) - 2));
}

function renderBattleGrid(whole) {
  const grid = shownPart(whole);
  fetchBookMap(whole);
  const vp = document.getElementById("battleViewport");
  const titleEl = document.getElementById("gridTitle");
  const subEl = document.getElementById("gridSub");

  if (!grid || !grid.width || !grid.height) {
    titleEl.textContent = "Battle Grid";
    subEl.textContent = "No active encounter map yet.";
    document.getElementById("gridKey").innerHTML = "";
    vp.innerHTML = `<div class="empty" style="padding:20px; text-align:center;">No active battle grid yet. Ask the DM to set up a grid when exploring a room or starting combat.</div>`;
    closeTileInspector();
    clearGridOverlay(false);
    gridOverlayRoomKey = "";
    updateGridToolsUi();
    return;
  }

  titleEl.textContent = `${grid.room_name || "Active Encounter"}`;
  subEl.textContent = `${grid.width}×${grid.height} squares (${grid.width * 5}ft × ${grid.height * 5}ft) • N↑${grid.fog_enabled ? " • 🌫 Fog of War" : ""}${grid.book_layout ? " • 📖 From the book" : ""}`;

  // A ruler or spell template from the last room means nothing in a new one
  const roomKey = `${whole.room_name}|${whole.width}|${whole.height}`;
  if (gridOverlayRoomKey && gridOverlayRoomKey !== roomKey) clearGridOverlay(false);
  gridOverlayRoomKey = roomKey;
  updateGridToolsUi();
  const fog = fogView(grid);
  const under = bookView(grid, fog);

  const terrainMap = {};
  fog.terrain.forEach(t => { terrainMap[String(t.coord || "").toUpperCase()] = t; });
  const tokenMap = {};
  fog.tokens.forEach(tk => {
    const key = String(tk.coord || "").toUpperCase();
    if (!tokenMap[key]) tokenMap[key] = [];
    tokenMap[key].push(tk);
  });

  const areas = areaMarks(grid, fog, tokenMap);

  const stage = document.createElement("div");
  stage.className = `battle-stage${under ? " on-book" : ""}`;
  stage.style.gridTemplateColumns = `36px repeat(${grid.width}, var(--tile-size))`;
  stage.style.gridTemplateRows = `auto repeat(${grid.height}, var(--tile-size))`;

  let html = under ? `<div class="grid-book" aria-hidden="true"><img src="${under.url}" alt="" style="left:${under.x / grid.width * 100}%; top:${under.y / grid.height * 100}%; width:${under.width / grid.width * 100}%; height:${under.height / grid.height * 100}%;" /></div>` : "";
  html += `<div class="grid-hdr hdr-top hdr-left" title="North is Up">N↑</div>`;
  for (let c = 0; c < grid.width; c++) {
    html += `<div class="grid-hdr hdr-top${(grid.min_x + c) % 5 ? " hdr-minor" : ""}">X${grid.min_x + c}</div>`;
  }

  for (let r = 0; r < grid.height; r++) {
    html += `<div class="grid-hdr hdr-left${(grid.max_y - r) % 5 ? " hdr-minor" : ""}">Y${grid.max_y - r}</div>`;
    for (let c = 0; c < grid.width; c++) {
      const coord = squareName(grid, c, r);
      const ter = terrainMap[coord];
      const tks = tokenMap[coord] || [];
      const printed = under && !under.plain.has(coord); // the book's own picture of this square shows
      const terCls = printed ? "printed" : ter ? terrainClass(ter.type) : under && !fog.isHidden(coord) ? "cleared" : "";
      const selCls = selectedTileCoord === coord ? "selected" : "";
      const hidden = fog.isHidden(coord);
      const veilHtml = hidden && !tks.length ? `<span class="fog-veil-icon">?</span>` : "";

      const terHtml = ter && !printed && !tks.length && terCls !== "ter-solid"
        ? `<span class="tile-ter-lbl">${escapeHtml(ter.label || ter.type)}</span>`
        : "";

      const tkHtml = tks.length
        ? `<div class="tile-tokens">` + tks.map(tk => {
            const kindCls = tk.kind === "enemy" ? "kind-enemy" : tk.kind === "player" ? "kind-player" : "kind-npc";
            const multiCls = tks.length > 1 ? "multi" : "";
            const portrait = tokenPortrait(tk);
            const initials = escapeHtml((tk.name || "?").slice(0, 2).toUpperCase());
            const health = healthOf(tk.token_id);
            const bar = health ? `<div class="token-hp">${healthBarHtml(health)}<span>${health.hp}${multiCls ? "" : `/${health.max}`}</span></div>` : "";
            return `<div class="token-stack ${multiCls}${health?.hp === 0 ? " down" : ""}" title="${escapeHtml(tk.name)}${health ? `, HP ${health.hp}/${health.max}` : ""}">
              <div class="mini-token ${kindCls} ${multiCls}">${portrait ? `<img src="${portrait}" alt="" />` : initials}</div>${bar}</div>`;
          }).join("") + `</div>`
        : "";

      html += `
        <div class="grid-tile ${terCls}${ter?.in_water && !printed ? " in-water" : ""} ${selCls} ${hidden ? "fog-hidden" : ""}${coord === "X0 Y0" ? " origin" : ""}" data-coord="${coord}" onclick="handleTileTap('${coord}')">
          <span class="tile-coord">${coord}</span>
          ${tkHtml || terHtml || veilHtml}${areas[coord] || ""}
        </div>
      `;
    }
  }

  const lines = linesSvg(grid, fog, under);
  if (lines) html += `<svg class="grid-lines" viewBox="0 0 ${grid.width} ${grid.height}" preserveAspectRatio="none" aria-hidden="true">${lines}</svg>`;
  stage.innerHTML = html;
  vp.innerHTML = "";
  vp.appendChild(stage);
  document.getElementById("gridKey").innerHTML = gridKeyHtml(grid, under);
  if (selectedTileCoord) renderTileInspector(selectedTileCoord);
  renderGridTools();
}

/* --------------------------------------------------------------------------
   Stage 13: Tactical Grid Tools (Ruler, Spell AoE Templates & Fog of War)
-------------------------------------------------------------------------- */

// What the party can see. Player tokens stay visible even on a shrouded square.
function fogView(grid) {
  const terrain = grid?.terrain || [];
  const tokens = grid?.tokens || [];
  if (!grid?.fog_enabled) {
    return { isHidden: () => false, hiddenCells: [], terrain, tokens };
  }
  const revealed = new Set((grid.revealed_coords || []).map(c => String(c).toUpperCase()));
  const isHidden = coord => !revealed.has(String(coord || "").toUpperCase());
  const hiddenCells = [];
  for (let r = 0; r < grid.height; r++) {
    for (let c = 0; c < grid.width; c++) {
      if (isHidden(squareName(grid, c, r))) hiddenCells.push({ c, r });
    }
  }
  return {
    isHidden,
    hiddenCells,
    terrain: terrain.filter(t => !isHidden(t.coord)),
    tokens: tokens.filter(tk => tk.kind === "player" || !isHidden(tk.coord))
  };
}

// A grid copied from the book can be the whole dungeon, so only the part they've explored is drawn, with a few squares round it.
// The names of the squares stay the same. The build guide needs the whole grid, or their real grids would move about.
function shownPart(grid) {
  if (!grid?.book_layout || !grid.fog_enabled || Math.max(grid.width, grid.height) <= 20) return grid;
  const seen = [...(grid.revealed_coords || []), ...(grid.tokens || []).filter(tk => tk.kind === "player").map(tk => tk.coord)]
    .map(coord => parseCoord(coord, grid)).filter(Boolean);
  if (!seen.length) return grid;
  const span = (key, size) => {
    const all = seen.map(pos => pos[key]);
    let [from, to] = [all.reduce((a, b) => Math.min(a, b)) - 3, all.reduce((a, b) => Math.max(a, b)) + 3];
    const short = Math.max(0, 16 - (to - from + 1)); // never a sliver
    from = Math.max(0, from - Math.floor(short / 2));
    to = Math.min(size - 1, to + Math.ceil(short / 2));
    return [from, to];
  };
  const [left, right] = span("c", grid.width);
  const [top, bottom] = span("r", grid.height);
  return {
    ...grid, width: right - left + 1, height: bottom - top + 1,
    min_x: grid.min_x + left, max_x: grid.min_x + right, max_y: grid.max_y - top, min_y: grid.max_y - bottom
  };
}

// How each thing on a line between two squares is drawn. Anything open is drawn with a gap.
function lineKind(edge) {
  const words = `${edge.type} ${edge.label}`.toLowerCase();
  if (/window/.test(words)) return "window";
  if (/bars|portcullis|grate/.test(words)) return "bars";
  if (/railing/.test(words)) return "railing";
  if (/curtain/.test(words)) return "curtain";
  if (/door|gate/.test(words)) return /\b(open|opened|ajar|broken|smashed|destroyed)\b/.test(words) ? "open" : /double/.test(words) ? "double" : "door";
  if (/\barch|gap|breach|hole/.test(words)) return "gap";
  return /wall|rock|stone/.test(words) ? "wall" : "other";
}

const LINE_LOOKS = { // colour, thickness (in squares) and dashes
  wall: ["#b7abc9", 0.13], door: ["#d08f47", 0.3], window: ["#74b9e8", 0.1], bars: ["#b7abc9", 0.12, "0.08 0.1"], curtain: ["#b46fc0", 0.12], railing: ["#c9a06a", 0.07], other: ["#d08f47", 0.09, "0.2 0.1"]
};

// Squares with a corner cut off by a slanting wall, as far as anyone has seen: [{ c, r, corner: "NE" }]. They count as whole squares.
function cutSquares(grid, fog) {
  return (grid.cuts || []).flatMap(({ coord, corner }) => {
    const pos = parseCoord(coord, grid);
    const filled = fog.terrain.some(t => t.type === "solid" && String(t.coord).toUpperCase() === coord);
    return pos && !filled && !fog.isHidden(coord) && pos.c >= 0 && pos.r >= 0 && pos.c < grid.width && pos.r < grid.height ? [{ ...pos, corner }] : [];
  });
}

// The three points of the corner that's rock. The slanting wall runs from the first to the last.
function cutPoints({ c, r, corner }) {
  const at = { NW: [c, r], NE: [c + 1, r], SE: [c + 1, r + 1], SW: [c, r + 1] };
  return { NE: ["NW", "NE", "SE"], SE: ["NE", "SE", "SW"], SW: ["SE", "SW", "NW"], NW: ["SW", "NW", "NE"] }[corner].map(k => at[k]);
}

// Masts and pillars that stand where four squares meet, as far as anyone has seen: [{ x, y, label }], with a square as 1.
// They're kept as the top right corner of a square.
function cornerPosts(grid, fog) {
  return (grid.posts || []).flatMap(({ coord, label }) => {
    const pos = parseCoord(coord, grid);
    if (!pos) return [];
    const [x, y] = [pos.c + 1, pos.r];
    const seen = [[x - 1, y - 1], [x, y - 1], [x - 1, y], [x, y]].some(([c, r]) =>
      c >= 0 && r >= 0 && c < grid.width && r < grid.height && !fog.isHidden(squareName(grid, c, r)));
    return seen ? [{ x, y, label }] : [];
  });
}

const POST_LOOK = { fill: "#8a6a4a", edge: "#f0dcb8", size: 0.27 };

const CORNER_NAMES = { NE: "top right", SE: "bottom right", SW: "bottom left", NW: "top left" };

// The walls and doors on the lines between squares, as far as anyone has seen. A square is `c` across and `r` down, and the line is on
// its right ("E") or above it ("N"). There's also a wall wherever open floor meets solid rock.
function gridLines(grid, fog = fogView(grid)) {
  const out = [];
  const inside = (c, r) => c >= 0 && r >= 0 && c < grid.width && r < grid.height;
  const taken = new Set();
  for (const e of grid.edges || []) {
    const pos = parseCoord(e.coord, grid);
    if (!pos) continue;
    const beside = e.side === "E" ? [pos.c + 1, pos.r] : [pos.c, pos.r - 1];
    const seen = [[pos.c, pos.r], beside].some(([c, r]) => inside(c, r) && !fog.isHidden(squareName(grid, c, r)));
    if (!seen) continue;
    taken.add(`${pos.c},${pos.r},${e.side}`);
    out.push({ ...pos, side: e.side, kind: lineKind(e), label: e.label || e.type });
  }
  const ground = {};
  fog.terrain.forEach(t => { ground[String(t.coord).toUpperCase()] = terrainClass(t.type); });
  if (!Object.values(ground).includes("ter-solid")) return out;
  // Where a slanting wall cuts off a corner, there's no wall along the two sides of that corner
  for (const { c, r, corner } of cutSquares(grid, fog)) {
    taken.add(corner.includes("E") ? `${c},${r},E` : `${c - 1},${r},E`);
    taken.add(corner.includes("N") ? `${c},${r},N` : `${c},${r + 1},N`);
    out.push({ c, r, side: corner, kind: "wall", label: "Slanting wall" });
  }
  const state = (c, r) => {
    if (!inside(c, r)) return "";
    const name = squareName(grid, c, r);
    return fog.isHidden(name) ? "" : ground[name] === "ter-solid" ? "solid" : ground[name] === "ter-wall" ? "" : "open";
  };
  for (let r = 0; r < grid.height; r++) for (let c = 0; c < grid.width; c++) {
    const here = state(c, r);
    if (!here) continue;
    for (const [side, next] of [["E", state(c + 1, r)], ["N", state(c, r - 1)]]) {
      if (next && next !== here && !taken.has(`${c},${r},${side}`)) out.push({ c, r, side, kind: "wall", label: "Wall" });
    }
  }
  return out;
}

// The strokes that draw them, one list for each look, with a square as 1: { wall: [[x1, y1, x2, y2], ...] }
function lineStrokes(lines) {
  const out = {};
  for (const { c, r, side, kind } of lines) {
    if (side.length === 2) { const [from, , to] = cutPoints({ c, r, corner: side }); (out.wall ||= []).push([...from, ...to]); continue; }
    const add = (look, from, to) => (out[look] ||= []).push(side === "E" ? [c + 1, r + from, c + 1, r + to] : [c + from, r, c + to, r]);
    if (["wall", "bars", "window", "curtain", "railing", "other"].includes(kind)) { add(kind, 0, 1); continue; }
    add("wall", 0, 0.16);
    add("wall", 0.84, 1);
    if (kind === "door") add("door", 0.18, 0.82);
    if (kind === "double") { add("door", 0.16, 0.47); add("door", 0.53, 0.84); }
    // An open door stands at right angles to its wall
    if (kind === "open") (out.leaf ||= []).push(side === "E" ? [c + 1, r + 0.18, c + 1.5, r + 0.18] : [c + 0.18, r, c + 0.18, r + 0.5]);
  }
  return out;
}

const lineLook = look => look === "leaf" ? [LINE_LOOKS.door[0], 0.13] : LINE_LOOKS[look];

// Over the book's own map (under, from bookView) only what it doesn't show is drawn
function linesSvg(grid, fog, under = null) {
  const shows = (c, r) => !under || under.plain.has(squareName(grid, c, r));
  const lines = gridLines(grid, fog).filter(l => !under || under.changed(l));
  const posts = cornerPosts(grid, fog).filter(({ x, y }) => [[x - 1, y - 1], [x, y - 1], [x - 1, y], [x, y]].some(([c, r]) => shows(c, r)));
  // Something pale hides the printed door or wall that has changed
  const patch = (under?.patches || []).map(({ c, r, side }) => side === "E" ? `M${c + 1} ${r + 0.08}V${r + 0.92}` : `M${c + 0.08} ${r}H${c + 0.92}`).join("");
  const corners = cutSquares(grid, fog).filter(({ c, r }) => shows(c, r)).map(cut => `M${cutPoints(cut).map(p => p.join(" ")).join("L")}Z`).join("");
  return (patch && `<path d="${patch}" fill="none" stroke="#efe8dc" stroke-width="0.42"/>`) + (corners && `<path d="${corners}" fill="${terrainColorHex("solid")}"/>`) + Object.entries(lineStrokes(lines)).map(([look, strokes]) => {
    const [usual, thick, dashes] = lineLook(look);
    const colour = under && look === "wall" ? "#4a2436" : usual; // the pale one is lost on the book's paper
    const d = strokes.map(([x1, y1, x2, y2]) => `M${+x1.toFixed(2)} ${+y1.toFixed(2)}L${+x2.toFixed(2)} ${+y2.toFixed(2)}`).join("");
    return `<path d="${d}" fill="none" stroke="${colour}" stroke-width="${thick}" stroke-linecap="${look === "wall" ? "square" : "butt"}"${dashes ? ` stroke-dasharray="${dashes}"` : ""}/>`;
  }).join("") + posts.map(({ x, y }) => `<circle cx="${x}" cy="${y}" r="${POST_LOOK.size}" fill="${POST_LOOK.fill}" stroke="${POST_LOOK.edge}" stroke-width="0.05"/>`).join("");
}

// A faint line round each area the DM names, such as D7. The server only sends squares they've explored.
// Where an area carries on under the fog there's no line, because nobody knows where it ends.
function areaMarks(grid, fog, tokenMap) {
  const owner = {};
  (currentState?.grid_areas || []).forEach((a, i) => a.squares.forEach(sq => { owner[sq] = i; }));
  const marks = {};
  for (const sq in owner) {
    const pos = parseCoord(sq, grid);
    if (!pos || fog.isHidden(sq)) continue;
    const sides = [["t", 0, -1], ["r", 1, 0], ["b", 0, 1], ["l", -1, 0]].filter(([, dc, dr]) => {
      const c = pos.c + dc, r = pos.r + dr;
      if (c < 0 || r < 0 || c >= grid.width || r >= grid.height) return true;
      const next = squareName(grid, c, r);
      return owner[next] !== owner[sq] && !fog.isHidden(next);
    }).map(([side]) => side);
    if (sides.length) marks[sq] = `<i class="area-edge ${sides.join(" ")}"></i>`;
  }
  (currentState?.grid_areas || []).forEach(a => {
    const open = a.squares.filter(sq => !fog.isHidden(sq));
    const at = open.find(sq => !tokenMap[sq]) || open[0];
    if (at) marks[at] = `${marks[at] || ""}<b class="area-name">${escapeHtml(a.name)}</b>`;
  });
  return marks;
}

/* --- The book's own map under the grid --- */

// The server only sends squares that are out of the fog, from a copy made for players, and only for maps that have one.
// `book` is what the book has on those squares, so anything that has changed since can be drawn on top.
const bookMap = { place: "", key: "", data: null, img: null, seen: null, asking: "", again: 0, has: false };

const bookMapPlace = grid => `${config.campaignId}|${grid.book_layout}|${grid.made_at || ""}`;

function fetchBookMap(grid) {
  const place = grid?.book_layout ? bookMapPlace(grid) : "";
  if (bookMap.place !== place) Object.assign(bookMap, { place, key: "", data: null, img: null, seen: null, again: 0, has: false });
  showBookMapButton();
  if (!place || (!prefs.bookMap && bookMap.key)) return; // once it's known whether there is one, a plain grid needs nothing more
  const key = `${place}|${grid.fog_enabled ? (grid.revealed_coords || []).join() : "all"}`;
  if (bookMap.key === key || bookMap.asking || Date.now() < bookMap.again) return;
  bookMap.asking = key;
  const seen = grid.fog_enabled ? new Set((grid.revealed_coords || []).map(c => String(c).toUpperCase())) : null;
  const load = async () => {
    try {
      const data = await apiFetch(campaignPath("/grid/book-map"));
      const img = data.image_data_url ? new Image() : null;
      if (img) { img.src = data.image_data_url; await img.decode(); }
      if (bookMap.place === place && (!data.available || data.book_layout === grid.book_layout)) {
        Object.assign(bookMap, { key, data: data.image_data_url ? data : null, img, seen, has: data.available });
      }
    } catch {
      bookMap.again = Date.now() + 60000; // the plain grid does until then
    }
    bookMap.asking = "";
    renderBattleGrid(currentState?.active_grid); // asks again if more was explored meanwhile
    if (tvMode) renderTv();
  };
  load();
}

function showBookMapButton() {
  const btn = document.getElementById("btnBookMap");
  btn.style.display = bookMap.has ? "" : "none";
  btn.textContent = prefs.bookMap ? "📖 Book map: ON" : "📖 Book map: OFF";
  btn.classList.toggle("emerald", prefs.bookMap);
}

// For this device only. The TV has its own.
function toggleBookMap() {
  prefs.bookMap = !prefs.bookMap;
  localStorage.setItem("aidm_book_map", String(prefs.bookMap));
  renderBattleGrid(currentState?.active_grid);
  if (tvMode) renderTv();
}

// Where the book's picture goes on this grid, in squares, and what has to be drawn over it. null for the plain grid.
// plain: squares drawn the app's way, because something on them has changed or the picture hasn't caught up with them yet.
// patches: lines where the book prints something that isn't there any more. changed: whether a line has to be drawn.
function bookView(grid, fog) {
  const { data, seen } = bookMap;
  if (!prefs.bookMap || !data || !grid?.book_layout || bookMapPlace(grid) !== bookMap.place) return null;
  const look = t => t ? `${t.type}|${t.label}`.toLowerCase() : "";
  const byCoord = list => Object.fromEntries(list.map(t => [String(t.coord).toUpperCase(), t]));
  const [was, now] = [byCoord(data.book.terrain), byCoord(fog.terrain)];
  const plain = new Set();
  const late = new Set();
  for (let r = 0; r < grid.height; r++) for (let c = 0; c < grid.width; c++) {
    const name = squareName(grid, c, r);
    if (fog.isHidden(name)) continue;
    if (seen && !seen.has(name)) { late.add(name); plain.add(name); } else if (look(was[name]) !== look(now[name])) plain.add(name);
  }
  const sideKey = e => { const pos = parseCoord(e.coord, grid); return pos && `${pos.c},${pos.r},${e.side}`; };
  const bySide = list => Object.fromEntries(list.map(e => [sideKey(e), e]));
  const [wasOn, nowOn] = [bySide(data.book.edges), bySide(grid.edges || [])];
  const beside = ({ c, r, side }) => [[c, r], side === "E" ? [c + 1, r] : side === "N" ? [c, r - 1] : [c, r]].map(([a, b]) => squareName(grid, a, b));
  const moved = new Set([...Object.keys(wasOn), ...Object.keys(nowOn)].filter(k => look(wasOn[k]) !== look(nowOn[k])));
  const patches = [...moved].map(k => { const [c, r, side] = k.split(","); return { c: Number(c), r: Number(r), side }; }).filter(line => {
    const names = beside(line);
    return names.some(n => !fog.isHidden(n)) && !names.some(n => late.has(n)) && line.c >= 0 && line.r >= 0 && line.c < grid.width && line.r < grid.height;
  });
  const rock = t => terrainClass(t?.type) === "ter-solid";
  const changed = line => moved.has(`${line.c},${line.r},${line.side}`) || beside(line).some(n => late.has(n) || (plain.has(n) && rock(was[n]) !== rock(now[n])));
  return { url: data.image_data_url, img: bookMap.img, x: data.min_x - grid.min_x, y: grid.max_y - data.max_y, width: data.width, height: data.height, plain, patches, changed };
}

// What the drawing on the grid means. Walls and squares nobody has seen are both dark, and players mixed them up.
function gridKeyHtml(grid, under = null) {
  const fog = fogView(grid);
  if (under) return `<div class="grid-key"><span>📖 This is the book's own map. Tap a square to see what's on it.</span>
    ${under.plain.size || under.patches.length ? `<span><i class="key-other"></i>Changed since, so it's drawn on top</span>` : ""}
    ${currentState?.grid_areas?.length ? `<span><i class="key-area"></i>Explored area, with its name</span>` : ""}
    ${fog.hiddenCells.length ? `<span><i class="key-fog">?</i>Not explored yet, so it could be anything</span>` : ""}</div>`;
  const has = cls => fog.terrain.some(t => terrainClass(t.type) === cls);
  const kinds = new Set(gridLines(grid, fog).map(l => l.kind));
  const parts = [
    has("ter-wall") ? `<span><i class="key-wall"></i>Wall</span>` : "",
    kinds.has("wall") ? `<span><i class="key-line"></i>Wall, on the line between squares</span>` : "",
    has("ter-solid") ? `<span><i class="key-solid"></i>Solid rock or wall</span>` : "",
    has("ter-water") || fog.terrain.some(t => t.in_water) ? `<span><i class="key-water"></i>Water</span>` : "",
    cutSquares(grid, fog).length ? `<span><i class="key-cut"></i>Half rock, but you can still stand there</span>` : "",
    ...[...new Set(cornerPosts(grid, fog).map(p => p.label))].map(name => `<span><i class="key-post"></i>${escapeHtml(name)}. You can stand in the squares round it</span>`),
    kinds.has("door") || kinds.has("double") ? `<span><i class="key-line shut"></i>Door, shut</span>` : "",
    kinds.has("open") || kinds.has("gap") ? `<span><i class="key-line open"></i>Open door or archway</span>` : "",
    kinds.has("bars") ? `<span><i class="key-line bars"></i>Bars</span>` : "",
    kinds.has("railing") ? `<span><i class="key-line railing"></i>Railing. You can see over it</span>` : "",
    kinds.has("curtain") ? `<span><i class="key-line curtain"></i>Curtain</span>` : "",
    kinds.has("window") ? `<span><i class="key-line window"></i>Window</span>` : "",
    has("ter-door") ? `<span><i class="key-door"></i>Door or archway</span>` : "",
    currentState?.grid_areas?.length ? `<span><i class="key-area"></i>Explored area, with its name</span>` : "",
    fog.hiddenCells.length ? `<span><i class="key-fog">?</i>Not explored yet, so it could be anything</span>` : ""
  ].join("");
  return parts && `<div class="grid-key">${parts}</div>`;
}

function handleTileTap(coord) {
  if (gridToolMode === "ruler") return tapRuler(coord);
  if (gridToolMode === "aoe") return tapAoe(coord);
  if (gridToolMode === "fog") return tapFogBrush(coord);
  inspectTile(coord);
}

function setGridToolMode(mode) {
  gridToolMode = mode;
  if (mode !== "inspect") closeTileInspector();
  updateGridToolsUi();
  renderGridTools();
}

function updateGridToolsUi() {
  const markActive = (selector, key, value) => {
    document.querySelectorAll(selector).forEach(b => b.classList.toggle("gold", b.dataset[key] === value));
  };
  markActive(".grid-mode-btn", "mode", gridToolMode);
  markActive(".aoe-shape-btn", "shape", aoeState.shape);
  markActive(".fog-brush-btn", "brush", fogBrushMode);
  document.getElementById("aoeControlsBar").style.display = gridToolMode === "aoe" ? "flex" : "none";
  document.getElementById("fogControlsBar").style.display = gridToolMode === "fog" ? "flex" : "none";

  const fogOn = Boolean(currentState?.active_grid?.fog_enabled);
  const fogBtn = document.getElementById("btnFogToggle");
  fogBtn.textContent = fogOn ? "🌫 Fog: ON" : "🌫 Fog: OFF";
  fogBtn.classList.toggle("emerald", fogOn);
}

function clearGridOverlay(rerender = true) {
  rulerState = { from: null, to: null };
  aoeState.origin = null;
  aoeState.target = null;
  if (rerender) renderGridTools();
}

/* --- Ruler --- */

function tapRuler(coord) {
  if (!rulerState.from || rulerState.to) {
    rulerState = { from: coord, to: null };
  } else {
    rulerState.to = coord;
  }
  renderGridTools();
}

function gridDistances(fromCoord, toCoord) {
  const a = parseCoord(fromCoord);
  const b = parseCoord(toCoord);
  const dx = Math.abs(a.c - b.c);
  const dy = Math.abs(a.r - b.r);
  return {
    gridFt: Math.max(dx, dy) * 5, // 5e default: a diagonal step costs 5 ft
    straightFt: Math.round(Math.hypot(dx, dy) * 5)
  };
}

/* --- Spell AoE templates --- */

function aoeNeedsDirection() {
  return aoeState.shape === "cone" || aoeState.shape === "line";
}

function setAoeShape(shape) {
  aoeState.shape = shape;
  aoeState.target = null;
  updateGridToolsUi();
  renderGridTools();
}

function setAoeSize(value) {
  aoeState.sizeFt = parseInt(value, 10) || 20;
  renderGridTools();
}

function tapAoe(coord) {
  if (!aoeNeedsDirection() || !aoeState.origin) {
    aoeState.origin = coord;
    aoeState.target = null;
  } else if (coord === aoeState.origin) {
    clearGridOverlay(false);
  } else {
    aoeState.target = coord;
  }
  renderGridTools();
}

// Squares whose centre falls inside the template. Cones and lines leave out the caster's own square.
function aoeCoords(grid) {
  const { shape, sizeFt, origin, target } = aoeState;
  const o = parseCoord(origin);
  const t = parseCoord(target);
  if (!o || (aoeNeedsDirection() && !t)) return [];

  const size = sizeFt / 5;
  const eps = 1e-6;
  const lo = Math.floor((size - 1) / 2);
  const len = t ? Math.hypot(t.c - o.c, t.r - o.r) : 1;
  const ux = t ? (t.c - o.c) / len : 0;
  const uy = t ? (t.r - o.r) / len : 0;

  const inside = (dx, dy) => {
    if (shape === "sphere") return Math.hypot(dx, dy) <= size + eps;
    if (shape === "cube") return dx >= -lo && dx < size - lo && dy >= -lo && dy < size - lo;
    const along = dx * ux + dy * uy;
    const across = Math.abs(dx * uy - dy * ux);
    if (along <= eps || along > size + eps) return false;
    // 5e: a cone is as wide as its distance from the caster; a line is 5 ft wide
    return across <= (shape === "cone" ? along / 2 : 0.5) + eps;
  };

  const out = [];
  for (let r = 0; r < grid.height; r++) {
    for (let c = 0; c < grid.width; c++) {
      if (inside(c - o.c, r - o.r)) out.push(squareName(grid, c, r));
    }
  }
  return out;
}

/* --- Drawing the overlay and the readout --- */

function renderGridTools() {
  const grid = currentState?.active_grid;
  const coords = grid && gridToolMode === "aoe" ? new Set(aoeCoords(grid)) : new Set();
  const ruler = gridToolMode === "ruler" ? rulerState : { from: null, to: null };
  const aoeOrigin = gridToolMode === "aoe" ? aoeState.origin : null;

  document.querySelectorAll("#battleViewport .grid-tile").forEach(el => {
    const coord = el.dataset.coord;
    el.classList.toggle("tile-ruler-a", coord === ruler.from);
    el.classList.toggle("tile-ruler-b", coord === ruler.to);
    el.classList.toggle("tile-aoe", coords.has(coord));
    el.classList.toggle("tile-aoe-origin", coord === aoeOrigin);
  });
  renderGridReadout(grid, coords);
  renderGridSvgOverlay();
  if (tvMode) renderTvTools();
}

function renderGridReadout(grid, aoeSet) {
  const box = document.getElementById("gridToolReadout");
  let html = "";
  if (grid && gridToolMode === "ruler") {
    const { from, to } = rulerState;
    if (from && to) {
      const d = gridDistances(from, to);
      html = `<span>📏 <strong>${from} → ${to}</strong>: <strong>${d.gridFt} ft</strong> on the grid • ${d.straightFt} ft straight line</span>
        <button class="xs" onclick="clearGridOverlay()">Clear</button>`;
    } else {
      html = from ? `<span>📏 From <strong>${from}</strong>. Tap the end square.</span>` : `<span>📏 Tap the start square.</span>`;
    }
  } else if (grid && gridToolMode === "aoe") {
    const { shape, sizeFt, origin, target } = aoeState;
    if (!origin) {
      html = `<span>🔥 ${aoeNeedsDirection() ? "Tap the caster's square." : "Tap the centre of the spell."}</span>`;
    } else if (aoeNeedsDirection() && !target) {
      html = `<span>🔥 From <strong>${origin}</strong>. Tap a square to aim the ${shape}.</span>`;
    } else {
      const caught = fogView(grid).tokens.filter(tk => aoeSet.has(String(tk.coord || "").toUpperCase()));
      const names = caught.length
        ? caught.map(tk => `<span class="badge ${tk.kind === "enemy" ? "cond" : "gold"}">${escapeHtml(tk.name)} (${escapeHtml(tk.coord)})</span>`).join(" ")
        : `<span class="meta-line">No visible creatures caught.</span>`;
      html = `<span>🔥 <strong>${sizeFt} ft ${shape === "sphere" ? "radius " : ""}${shape}</strong> ${target ? `${origin} → ${target}` : `at ${origin}`} • Caught ${caught.length}</span>
        <div class="row-wrap">${names}</div>`;
    }
  } else if (grid && gridToolMode === "fog") {
    html = grid.fog_enabled
      ? `<span>🌫 Tap squares to ${fogBrushMode === "hide1" ? "hide" : "reveal"} them. Everyone at the table sees the change.</span>`
      : `<span>🌫 Fog is off. Turn it on with the Fog button first.</span>`;
  }
  box.innerHTML = html;
  box.classList.toggle("active", Boolean(html));
}

function renderGridSvgOverlay() {
  const stage = document.querySelector("#battleViewport .battle-stage");
  if (!stage) return;
  stage.querySelector(".grid-overlay-svg")?.remove();

  const centre = coord => {
    const el = coord && stage.querySelector(`.grid-tile[data-coord="${coord}"]`);
    return el ? { x: el.offsetLeft + el.offsetWidth / 2, y: el.offsetTop + el.offsetHeight / 2 } : null;
  };
  const isRuler = gridToolMode === "ruler";
  const isAim = gridToolMode === "aoe" && aoeNeedsDirection();
  if (!isRuler && !isAim) return;
  const a = centre(isRuler ? rulerState.from : aoeState.origin);
  const b = centre(isRuler ? rulerState.to : aoeState.target);
  if (!a || !b || !stage.clientWidth) return;

  const colour = isRuler ? "#5098e6" : "#ffd166";
  const label = isRuler ? `${gridDistances(rulerState.from, rulerState.to).gridFt} ft` : "";
  const mx = (a.x + b.x) / 2;
  const my = (a.y + b.y) / 2;
  stage.insertAdjacentHTML("beforeend", `
    <svg class="grid-overlay-svg" viewBox="0 0 ${stage.clientWidth} ${stage.clientHeight}">
      <line x1="${a.x}" y1="${a.y}" x2="${b.x}" y2="${b.y}" stroke="${colour}" stroke-width="3" stroke-dasharray="8 5" stroke-linecap="round"/>
      <circle cx="${a.x}" cy="${a.y}" r="5" fill="${colour}"/>
      <circle cx="${b.x}" cy="${b.y}" r="5" fill="${colour}"/>
      ${label ? `<rect x="${mx - 28}" y="${my - 12}" width="56" height="24" rx="8" fill="#0d0b10" stroke="${colour}"/>
      <text x="${mx}" y="${my + 5}" text-anchor="middle" fill="#fff" font-size="13" font-weight="700" font-family="sans-serif">${label}</text>` : ""}
    </svg>
  `);
}

/* --- Fog of War --- */

// Requests run one at a time: the backend rewrites the whole grid, so parallel taps would undo each other
function patchGridFog(payload) {
  const campaignId = config.campaignId;
  fogRequestQueue = fogRequestQueue.then(async () => {
    try {
      const grid = await apiFetch(`/campaigns/${encodeURIComponent(campaignId)}/grid/fog`, "PATCH", payload);
      if (currentState && config.campaignId === campaignId) {
        currentState.active_grid = grid;
        renderBattleGrid(grid);
        if (tvMode) renderTv();
      }
    } catch (e) {
      showToast(`Fog error: ${e.message}`, 4000);
    }
  });
  return fogRequestQueue;
}

function _hasGridForFog() {
  if (currentState?.active_grid) return true;
  showToast("No active battle grid yet.");
  return false;
}

function toggleGridFogEnabled() {
  if (!_hasGridForFog()) return;
  if (tvMode && currentState.active_grid.fog_enabled) return askTvReveal("off");
  patchGridFog({ fog_enabled: !currentState.active_grid.fog_enabled });
}

function setFogBrush(brush) {
  fogBrushMode = brush;
  updateGridToolsUi();
  renderGridTools();
}

function tapFogBrush(coord) {
  const grid = currentState?.active_grid;
  if (!grid?.fog_enabled) {
    showToast("Fog of War is off. Turn it on with the Fog button first.");
    return;
  }
  if (fogBrushMode === "hide1") return patchGridFog({ hide_areas: [coord] });
  if (fogBrushMode === "reveal1") return patchGridFog({ reveal_areas: [coord] });
  const { c, r } = parseCoord(coord, grid);
  const from = squareName(grid, Math.max(0, c - 1), Math.max(0, r - 1));
  const to = squareName(grid, Math.min(grid.width - 1, c + 1), Math.min(grid.height - 1, r + 1));
  return patchGridFog({ reveal_areas: [`${from}:${to}`] });
}

/* --- Extending the grid --- */

const GRID_SIDES = { up: "Top", left: "Left", right: "Right", down: "Bottom" };

function openExtendGrid() {
  const grid = currentState?.active_grid;
  if (!grid?.width) return showToast("There's no battle grid yet. Ask the DM to set one up.");
  if (currentState.campaign?.archived) return showToast("This campaign is archived, so its grid can't change.");
  if (grid.book_layout) return showToast("This grid is the book's whole map already, so there's nothing to add. More of it shows as you explore.", 5000);
  openTablePopup("Extend the grid", { kind: "grid-extend" }, `
    <div>Adds squares to the edges for everyone. Every square there now keeps its name, so you only need to add to your real table.${grid.fog_enabled ? " The new squares start hidden by the fog." : ""}</div>
    <div class="number-grid">${Object.entries(GRID_SIDES).map(([side, name]) => `
      <div class="field"><label for="extend_${side}">${name}</label><input id="extend_${side}" type="number" min="0" max="59" inputmode="numeric" placeholder="0" oninput="previewExtendGrid()" /></div>`).join("")}
    </div>
    <div id="extendPreview" class="popup-note"></div>
    <button class="primary" onclick="submitExtendGrid()">Extend it</button>
    <div class="popup-note">The DM can also do this, and fill in what's there, when you explore past the edge.</div>`);
  previewExtendGrid();
}

function extendSizes() {
  return Object.fromEntries(Object.keys(GRID_SIDES).map(side => [side, parseInt(document.getElementById(`extend_${side}`).value, 10) || 0]));
}

function previewExtendGrid() {
  const grid = currentState.active_grid;
  const add = extendSizes();
  document.getElementById("extendPreview").textContent =
    `X will go from ${grid.min_x - add.left} to ${grid.max_x + add.right}, and Y from ${grid.min_y - add.down} to ${grid.max_y + add.up}. The most is 61 squares each way.`;
}

async function submitExtendGrid() {
  const res = await runTableAction(() => apiFetch(campaignPath("/grid/extend"), "POST", extendSizes()));
  if (!res) return;
  closeTablePopup();
  showToast(`The grid is now ${res.width}×${res.height} squares.`);
}

function fogRevealOrHideAll(reveal) {
  if (!_hasGridForFog()) return;
  if (tvMode && reveal) return askTvReveal("all");
  patchGridFog(reveal ? { reveal_all: true } : { fog_enabled: true, hide_all: true });
}

function inspectTile(coord) {
  selectedTileCoord = coord;
  document.querySelectorAll(".grid-tile").forEach(el => {
    el.classList.toggle("selected", el.dataset.coord === coord);
  });
  renderTileInspector(coord);
}

function closeTileInspector() {
  selectedTileCoord = null;
  document.getElementById("tileInspector").classList.remove("open");
  document.querySelectorAll(".grid-tile.selected").forEach(el => el.classList.remove("selected"));
}

// What's on the edges of a square, such as "Right: Oak door". Solid rock has walls all round, so it says nothing.
function sidesOf(grid, coord, fog) {
  const pos = parseCoord(coord, grid);
  if (!pos || fog.terrain.some(t => t.type === "solid" && String(t.coord).toUpperCase() === coord)) return [];
  const posts = cornerPosts(grid, fog).filter(({ x, y }) => (x === pos.c || x === pos.c + 1) && (y === pos.r || y === pos.r + 1)).map(({ x, y, label }) =>
    `${label} on the ${CORNER_NAMES[(y === pos.r ? "N" : "S") + (x === pos.c ? "W" : "E")]} corner. There's room to stand here, but nobody can move diagonally past it. It gives half cover.`);
  return posts.concat(gridLines(grid, fog).flatMap(({ c, r, side, label }) => side.length === 2
    ? (c === pos.c && r === pos.r ? [`A slanting wall cuts off the ${CORNER_NAMES[side]} corner. There's still room to stand here, so it counts as a whole square.`] : [])
    : c === pos.c && r === pos.r ? [`${side === "E" ? "Right" : "Top"}: ${label}`]
      : side === "E" && c === pos.c - 1 && r === pos.r ? [`Left: ${label}`]
        : side === "N" && c === pos.c && r === pos.r + 1 ? [`Bottom: ${label}`] : []));
}

function renderTileInspector(coord) {
  const grid = currentState?.active_grid;
  const box = document.getElementById("tileInspector");
  if (!grid) return closeTileInspector();

  // Only what the party can see: fogged terrain and creatures are left out
  const fog = fogView(grid);
  const hidden = fog.isHidden(coord);
  const ter = fog.terrain.find(t => String(t.coord || "").toUpperCase() === coord);
  const allTokens = fog.tokens;
  const tks = allTokens.filter(tk => String(tk.coord || "").toUpperCase() === coord);

  let body = `
    <div class="row-wrap between">
      <strong style="color:var(--gold);">Square ${escapeHtml(coord)} ${ter ? `• ${escapeHtml(ter.label || ter.type)}${ter.in_water ? ", in water" : ""}` : hidden ? "• 🌫 Unexplored" : "• Open Floor"}</strong>
      <button class="sm" onclick="closeTileInspector()">✕</button>
    </div>
  `;

  if (tks.length) {
    body += tks.map(tk => {
      const health = healthOf(tk.token_id);
      return `
        <div class="card" style="padding:10px;">
          <div class="row-wrap between">
            <strong>${escapeHtml(tk.name)} <span class="badge">${escapeHtml(tk.kind)}</span></strong>
            <span class="meta-line">${health ? `HP ${health.hp}/${health.max}` : "No HP tracked"}</span>
          </div>
          ${health ? healthBarHtml(health) : ""}
          <div class="row-wrap">
            <button class="sm gold" data-token="${escapeHtml(tk.token_id)}" data-name="${escapeHtml(tk.name)}" onclick="quickMoveToken(this.dataset.token, this.dataset.name, '${coord}')">Move</button>
            <button class="sm" data-token="${escapeHtml(tk.token_id)}" onclick="nudgeToken(this.dataset.token, -5)">-5 HP</button>
            <button class="sm" data-token="${escapeHtml(tk.token_id)}" onclick="nudgeToken(this.dataset.token, -1)">-1</button>
            <button class="sm" data-token="${escapeHtml(tk.token_id)}" onclick="nudgeToken(this.dataset.token, 5)">+5 HP</button>
            <button class="sm primary" data-token="${escapeHtml(tk.token_id)}" data-name="${escapeHtml(tk.name)}" onclick="removeGridToken(this.dataset.token, this.dataset.name)">Remove</button>
          </div>
        </div>
      `;
    }).join("");
  } else {
    body += `<div class="meta-line">${hidden ? "Nobody has seen this square yet. It could be a wall, a room or anything else." : `No miniatures on ${escapeHtml(coord)}.`}</div>`;
  }
  const sides = sidesOf(grid, coord, fog);
  if (sides.length && !hidden) body += `<div class="meta-line">${escapeHtml(sides.join(" • "))}</div>`;

  if (allTokens.length) {
    const opts = allTokens.map(tk => `<option value="${escapeHtml(tk.token_id)}">${escapeHtml(tk.name)} (${escapeHtml(tk.coord)})</option>`).join("");
    body += `
      <div class="row-wrap" style="border-top:1px solid var(--border); padding-top:8px;">
        <select id="moveHereSelect" style="flex:1; padding:6px 8px; font-size:0.84rem;">${opts}</select>
        <button class="sm gold" onclick="moveSelectedTokenHere('${coord}')">Move Here → ${escapeHtml(coord)}</button>
      </div>
    `;
  }

  box.innerHTML = body;
  box.classList.add("open");
}

// A hero's HP lives on their sheet, so it changes there
async function nudgeToken(tokenId, amount) {
  const hero = heroOfToken((currentState?.active_grid?.tokens || []).find(t => t.token_id === tokenId));
  if (hero) await nudgeChar(hero.char_id, { hp_delta: amount });
  else await patchGridToken(tokenId, { hp_delta: amount });
}

async function patchGridToken(tokenId, payload) {
  const left = watchCampaign();
  const before = currentState?.active_grid;
  try {
    await apiFetch(campaignPath("/grid/token"), "PATCH", {
      token_id: tokenId,
      ...payload
    });
    await refreshState(true);
    if (left()) return;
    const found = newlySeen(before, currentState?.active_grid);
    showToast(found.length ? found.map(tk => `You notice ${tk.name} at ${tk.coord}. Use ${tk.mini || "any spare miniature"}.`).join(" ") : "Grid updated.", found.length ? 9000 : 3200);
  } catch (e) {
    showToast(`Grid error: ${e.message}`, 4000);
  }
}

async function quickMoveToken(tokenId, name, currentCoord) {
  const target = prompt(`Move ${name} from ${currentCoord} to which square? (e.g. X3 Y-2)`, currentCoord);
  if (!target || !target.trim()) return;
  const pos = parseCoord(target);
  if (!pos) return showToast("Write the square like X3 Y-2. X0 Y0 is the centre.", 4000);
  const nextCoord = squareName(currentState.active_grid, pos.c, pos.r);
  selectedTileCoord = nextCoord;
  await patchGridToken(tokenId, { coord: nextCoord, hp_delta: 0, remove: false });
}

async function moveSelectedTokenHere(coord) {
  const sel = document.getElementById("moveHereSelect");
  if (!sel || !sel.value) return;
  await patchGridToken(sel.value, { coord, hp_delta: 0, remove: false });
}

async function removeGridToken(tokenId, name) {
  if (!confirm(`Remove ${name} from the battle grid?`)) return;
  await patchGridToken(tokenId, { remove: true });
}

function downloadGridPng() {
  const grid = shownPart(currentState?.active_grid);
  if (!grid || !grid.width || !grid.height) return showToast("No active grid to export.");

  const cell = Math.min(76, Math.floor(3900 / Math.max(grid.width, grid.height))); // iPhones can't save a bigger picture
  const padL = 50, padT = 66, padR = 24, padB = 24;
  const canvas = document.createElement("canvas");
  canvas.width = padL + grid.width * cell + padR;
  canvas.height = padT + grid.height * cell + padB;
  const ctx = canvas.getContext("2d");

  ctx.fillStyle = "#120f17";
  ctx.fillRect(0, 0, canvas.width, canvas.height);

  ctx.fillStyle = "#dfb052";
  ctx.font = "bold 20px sans-serif";
  ctx.fillText(`${grid.room_name || "Battle Grid"} (${grid.width}×${grid.height} • 5ft/sq • N↑)`, padL, 30);

  ctx.font = "bold 14px sans-serif";
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";

  for (let c = 0; c < grid.width; c++) {
    ctx.fillStyle = "#dfb052";
    ctx.fillText(`X${grid.min_x + c}`, padL + c * cell + cell / 2, padT - 14);
  }
  for (let r = 0; r < grid.height; r++) {
    ctx.fillStyle = "#dfb052";
    ctx.fillText(`Y${grid.max_y - r}`, padL / 2, padT + r * cell + cell / 2);
    for (let c = 0; c < grid.width; c++) {
      const x = padL + c * cell;
      const y = padT + r * cell;
      ctx.fillStyle = "#1b1724";
      ctx.fillRect(x, y, cell, cell);
      ctx.strokeStyle = "#39304a";
      ctx.lineWidth = 1.5;
      ctx.strokeRect(x, y, cell, cell);
    }
  }

  const fog = fogView(grid);
  const under = bookView(grid, fog);
  if (under) {
    ctx.save();
    ctx.beginPath();
    ctx.rect(padL, padT, grid.width * cell, grid.height * cell);
    ctx.clip();
    ctx.drawImage(under.img, padL + under.x * cell, padT + under.y * cell, under.width * cell, under.height * cell);
    ctx.fillStyle = "#efe8dc";
    under.plain.forEach(name => { const pos = parseCoord(name, grid); ctx.fillRect(padL + pos.c * cell, padT + pos.r * cell, cell, cell); });
    ctx.restore();
  }
  fog.hiddenCells.forEach(({ c, r }) => {
    ctx.fillStyle = "#07060a";
    ctx.fillRect(padL + c * cell + 1, padT + r * cell + 1, cell - 2, cell - 2);
    ctx.fillStyle = "#6f6480";
    ctx.font = "bold 20px sans-serif";
    ctx.fillText("?", padL + (c + 0.5) * cell, padT + (r + 0.5) * cell);
  });

  fog.terrain.forEach(t => {
    const pos = parseCoord(t.coord, grid);
    if (!pos || (under && !under.plain.has(String(t.coord).toUpperCase()))) return;
    const x = padL + pos.c * cell + 3;
    const y = padT + pos.r * cell + 3;
    ctx.fillStyle = terrainColorHex(t.type);
    ctx.fillRect(x, y, cell - 6, cell - 6);
    if (t.type === "solid") return;
    ctx.fillStyle = "#f5efe6";
    ctx.font = "bold 11px sans-serif";
    ctx.fillText((t.label || t.type || "").slice(0, 11), x + (cell - 6) / 2, y + (cell - 6) / 2);
  });

  cutSquares(grid, fog).filter(({ c, r }) => !under || under.plain.has(squareName(grid, c, r))).forEach(cut => {
    ctx.fillStyle = terrainColorHex("solid");
    ctx.beginPath();
    cutPoints(cut).forEach(([x, y]) => ctx.lineTo(padL + x * cell, padT + y * cell));
    ctx.fill();
  });

  (under?.patches || []).forEach(({ c, r, side }) => {
    ctx.fillStyle = "#efe8dc";
    if (side === "E") ctx.fillRect(padL + (c + 0.79) * cell, padT + (r + 0.08) * cell, cell * 0.42, cell * 0.84);
    else ctx.fillRect(padL + (c + 0.08) * cell, padT + (r - 0.21) * cell, cell * 0.84, cell * 0.42);
  });

  Object.entries(lineStrokes(gridLines(grid, fog).filter(l => !under || under.changed(l)))).forEach(([look, strokes]) => {
    const [colour, thick, dashes] = lineLook(look);
    ctx.save();
    ctx.strokeStyle = under && look === "wall" ? "#4a2436" : colour;
    ctx.lineWidth = thick * cell;
    ctx.lineCap = look === "wall" ? "square" : "butt";
    if (dashes) ctx.setLineDash(dashes.split(" ").map(n => n * cell));
    ctx.beginPath();
    strokes.forEach(([x1, y1, x2, y2]) => {
      ctx.moveTo(padL + x1 * cell, padT + y1 * cell);
      ctx.lineTo(padL + x2 * cell, padT + y2 * cell);
    });
    ctx.stroke();
    ctx.restore();
  });

  cornerPosts(grid, fog).filter(({ x, y }) => !under || [[x - 1, y - 1], [x, y - 1], [x - 1, y], [x, y]].some(([c, r]) => under.plain.has(squareName(grid, c, r)))).forEach(({ x, y }) => {
    ctx.beginPath();
    ctx.arc(padL + x * cell, padT + y * cell, POST_LOOK.size * cell, 0, Math.PI * 2);
    ctx.fillStyle = POST_LOOK.fill;
    ctx.fill();
    ctx.lineWidth = 3;
    ctx.strokeStyle = POST_LOOK.edge;
    ctx.stroke();
  });

  const origin = originSquare(grid);
  if (origin) {
    ctx.save();
    ctx.strokeStyle = "#ffd166";
    ctx.lineWidth = 3;
    ctx.setLineDash([7, 5]);
    ctx.strokeRect(padL + origin.c * cell + 3, padT + origin.r * cell + 3, cell - 6, cell - 6);
    ctx.restore();
  }

  fog.tokens.forEach(tk => {
    const pos = parseCoord(tk.coord, grid);
    if (!pos) return;
    const cx = padL + pos.c * cell + cell / 2;
    const cy = padT + pos.r * cell + cell / 2;
    const rad = cell * 0.36;
    ctx.beginPath();
    ctx.arc(cx, cy, rad, 0, Math.PI * 2);
    ctx.fillStyle = tk.kind === "enemy" ? "#a82434" : tk.kind === "player" ? "#217d52" : "#9c7021";
    ctx.fill();
    ctx.lineWidth = 3;
    ctx.strokeStyle = "#f2d28b";
    ctx.stroke();

    ctx.fillStyle = "#ffffff";
    ctx.font = "bold 13px sans-serif";
    ctx.fillText((tk.name || "?").slice(0, 8), cx, cy - 3);
    const health = healthOf(tk.token_id);
    if (health) {
      const wide = cell - 14;
      ctx.fillStyle = "#0d0b10";
      ctx.fillRect(cx - wide / 2 - 1, cy + 13, wide + 2, 16);
      ctx.fillStyle = HEALTH_COLOURS[health.level];
      ctx.fillRect(cx - wide / 2, cy + 14, wide * health.pct / 100, 14);
      ctx.fillStyle = "#ffffff";
      ctx.font = "bold 11px sans-serif";
      ctx.fillText(`${health.hp}/${health.max}`, cx, cy + 21);
    }
  });

  const a = document.createElement("a");
  a.download = `${(grid.room_name || "battle_grid").replace(/[^a-z0-9]+/gi, "_")}.png`;
  a.href = canvas.toDataURL("image/png");
  a.click();
  showToast("Battle map PNG saved!");
}

/* --------------------------------------------------------------------------
   Party Overview Cards + Full Live 5e Character Sheet Modal
-------------------------------------------------------------------------- */

function renderParty(chars) {
  const el = document.getElementById("partyList");
  if (!chars.length) {
    el.innerHTML = `<div class="empty">No characters yet. Tap <strong>+ Add Character</strong> to add your party.</div>`;
    return;
  }

  el.innerHTML = chars.map(c => {
    const pct = Math.max(0, Math.min(100, Math.round((c.hp / Math.max(1, c.max_hp)) * 100)));
    const hpClass = pct <= 25 ? "low" : pct <= 55 ? "mid" : "";
    const portrait = portraitCache[c.char_id];
    const initials = escapeHtml((c.name || "?").slice(0, 2).toUpperCase());
    const slots = Object.entries(c.spell_slots || {}).sort(([a], [b]) => Number(a) - Number(b))
      .map(([lvl, s]) => `<span class="badge">L${lvl}: ${s.current}/${s.max}</span>`).join(" ");
    const conds = [concentrationBadges(c), condBadges(c)].filter(Boolean).join(" ");

    return `
      <div class="card party-card" onclick="openCharacterSheet('${escapeHtml(c.char_id)}')">
        <div class="party-top">
          <div class="avatar-thumb">${portrait ? `<img src="${portrait}" alt="${escapeHtml(c.name)}" />` : initials}</div>
          <div style="min-width:0; flex:1;">
            <div class="row-wrap between">
              <strong style="color:var(--gold); font-size:1rem;">${escapeHtml(c.name)}</strong>
              <span class="badge">Lvl ${c.level || 1}</span>
            </div>
            <div class="meta-line">${escapeHtml([c.race, c.char_class, c.subclass].filter(Boolean).join(" • "))}</div>
            <div class="row-wrap" style="font-size:0.8rem; margin-top:4px;">
              <span><strong>HP</strong> ${c.hp}/${c.max_hp}${c.temp_hp ? ` <span class="badge gold">+${c.temp_hp} temp</span>` : ""}</span>
              <span><strong>AC</strong> ${c.ac || 10}</span>
              <span><strong>Gold</strong> ${c.gold || 0}</span>
            </div>
          </div>
        </div>
        <div class="hp-bar-wrap"><div class="hp-bar-fill ${hpClass}" style="width:${pct}%"></div></div>
        ${slots ? `<div class="row-wrap">${slots}</div>` : ""}
        ${conds ? `<div class="row-wrap">${conds}</div>` : ""}
        ${c.hp <= 0 ? `<div class="row-wrap"><span class="badge cond">${escapeHtml(deathText(c))}</span></div>` : ""}
        ${c.ai_played ? `<div class="row-wrap">${controlBadge(c)}</div>` : ""}
        <div class="row-wrap" onclick="event.stopPropagation()">
          ${canPlay(c.char_id) ? `
          <button class="sm" onclick="nudgeChar('${escapeHtml(c.char_id)}', {hp_delta:-5})">-5 HP</button>
          <button class="sm" onclick="nudgeChar('${escapeHtml(c.char_id)}', {hp_delta:-1})">-1</button>
          <button class="sm" onclick="nudgeChar('${escapeHtml(c.char_id)}', {hp_delta:5})">+5 HP</button>
          <button class="sm" onclick="promptHp('${escapeHtml(c.char_id)}')">± HP</button>
          <button class="sm" onclick="openShortRest('${escapeHtml(c.char_id)}')">Short Rest</button>
          <button class="sm gold" onclick="takeLongRest('${escapeHtml(c.char_id)}')">Long Rest</button>
          ${c.level_up_available ? `<button class="sm emerald" onclick="openLevelUp('${escapeHtml(c.char_id)}')">⬆ Level Up</button>` : ""}` : ""}
          ${controlButtons(c)}
          <button class="sm" onclick="openCharacterSheet('${escapeHtml(c.char_id)}')">Full Sheet →</button>
        </div>
      </div>
    `;
  }).join("");
}

/* Death saves. The server counts them, and only keeps them at 0 HP. */

function deathText(c) {
  const { successes = 0, failures = 0 } = c.death_saves || {};
  if (failures >= 3) return "Dead";
  if (successes >= 3) return "Stable at 0 HP";
  return `Dying: ${successes} of 3 saves made, ${failures} failed`;
}

function deathSavesHtml(c) {
  if (c.hp > 0) return "";
  const row = (key, label, cls) => {
    const n = c.death_saves?.[key] || 0;
    return `<div class="death-row"><span>${label}</span>${[1, 2, 3].map(i => `
      <button class="death-pip ${cls}${i <= n ? " on" : ""}" ${canPlay(c.char_id) ? "" : "disabled"} data-char="${escapeHtml(c.char_id)}"
        onclick="nudgeChar(this.dataset.char, { death_${key}: ${i === n ? i - 1 : i} })" aria-label="${label}: ${i} of 3" aria-pressed="${i <= n}"></button>`).join("")}</div>`;
  };
  return `
    <div class="sheet-section death-saves">
      <h4>Death saves: ${escapeHtml(deathText(c))}</h4>
      ${row("successes", "Successes", "good")}
      ${row("failures", "Failures", "bad")}
      <div class="meta-line" style="white-space:normal;">The app counts these from your rolls, and from any damage at 0 HP. Tap a circle to put it right. Any healing clears them.</div>
    </div>`;
}

function openCharacterSheet(charId) {
  const c = (currentState?.characters || []).find(x => x.char_id === charId);
  if (!c) return;
  const modal = document.getElementById("sheetModal");
  modal.dataset.charId = charId;
  renderFullSheet(c);
  modal.classList.add("open");
}

function closeCharacterSheet() {
  document.getElementById("sheetModal").classList.remove("open");
}

function renderFullSheet(c) {
  const portrait = portraitCache[c.char_id];
  const initials = escapeHtml((c.name || "?").slice(0, 2).toUpperCase());
  const pct = Math.max(0, Math.min(100, Math.round((c.hp / Math.max(1, c.max_hp)) * 100)));
  const hpClass = pct <= 25 ? "low" : pct <= 55 ? "mid" : "";

  const abilityOrder = ["STR", "DEX", "CON", "INT", "WIS", "CHA"];
  const abilitiesHtml = abilityOrder.map(ab => {
    const score = c.abilities?.[ab] ?? 10;
    const mod = c.ability_mods?.[ab] ?? Math.floor((score - 10) / 2);
    const sv = c.saving_throws?.[ab] || { proficient: false, bonus: mod };
    return `
      <div class="stat-box">
        <div class="lbl">${ab}</div>
        <div class="val">${fmtSigned(mod)}</div>
        <div class="sub">${score}</div>
        <div class="meta-line" style="font-size:0.66rem;">Save ${sv.proficient ? "●" : "○"} ${fmtSigned(sv.bonus)}</div>
      </div>
    `;
  }).join("");

  const skillsHtml = Object.entries(c.skills || {})
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([name, s]) => {
      const pip = s.expertise ? "◆" : (s.proficient ? "●" : "○");
      const cls = s.proficient || s.expertise ? "prof" : "";
      return `<div class="skill-row ${cls}"><span>${pip} ${escapeHtml(name)} <span style="color:var(--muted); font-size:0.7rem;">(${escapeHtml(s.ability)})</span></span><span class="mod">${fmtSigned(s.bonus)}</span></div>`;
    }).join("");

  const slotBtns = Object.entries(c.spell_slots || {})
    .sort(([a], [b]) => Number(a) - Number(b))
    .map(([lvl, s]) => `
      <button class="slot-pip-btn ${s.current > 0 ? "gold" : ""}" onclick="nudgeChar('${escapeHtml(c.char_id)}', {spend_slot_level:${Number(lvl)}})" ${s.current <= 0 || !canPlay(c.char_id) ? "disabled" : ""} title="Tap to spend one Level ${lvl} slot">
        L${lvl}: ${"●".repeat(s.current)}${"○".repeat(Math.max(0, s.max - s.current))} (${s.current}/${s.max})
      </button>
    `).join("") || `<span class="meta-line">No spell slots</span>`;

  const attacksHtml = (c.attacks || []).length
    ? c.attacks.map(a => `<button class="attack-row" ${aboutAttrs("weapon", a.name, c.char_id)}><strong>${escapeHtml(a.name)}</strong><span><span class="badge gold">${escapeHtml(a.attack_bonus || "")}</span> ${escapeHtml(a.damage || "")}</span></button>`).join("")
    : `<div class="meta-line">No weapon attacks logged yet.</div>`;

  const badgeList = arr => (arr && arr.length)
    ? `<div class="row-wrap">${arr.map(x => `<span class="badge">${escapeHtml(x)}</span>`).join("")}</div>`
    : `<div class="meta-line">None</div>`;

  // Spells and items open a pop-up that says what they are
  const tapList = (arr, kind, cls = "") => (arr && arr.length)
    ? `<div class="row-wrap">${arr.map(x => `<button class="badge tap ${cls}" ${aboutAttrs(kind, x, c.char_id)}>${escapeHtml(x)}</button>`).join("")}</div>`
    : badgeList(arr);

  const defaultFolder = c.drive_folder_subpath || `${driveFolder(openCampaign())}/Characters/${c.name}`;

  // A player can read everyone's sheet, but only change their own
  document.getElementById("sheetContent").classList.toggle("read-only", !canPlay(c.char_id));
  document.getElementById("sheetContent").innerHTML = `
    <div class="sheet-hero">
      <div class="sheet-portrait">
        ${portrait
          ? `<img src="${portrait}" alt="${escapeHtml(c.name)}" style="cursor:pointer;" data-title="${escapeHtml(c.name)}" data-filename="portrait_${escapeHtml(c.char_id)}.png" onclick="openLightboxFromImg(this)" />`
          : initials}
      </div>
      <div style="flex:1; min-width:200px;">
        <div class="row-wrap between">
          <h2 style="color:var(--gold); font-size:1.3rem;">${escapeHtml(c.name)}</h2>
          <button class="sm" onclick="closeCharacterSheet()">✕ Close</button>
        </div>
        <div class="meta-line" style="font-size:0.86rem; white-space:normal;">
          Level ${c.level || 1} ${escapeHtml([c.race, c.char_class, c.subclass ? `(${c.subclass})` : ""].filter(Boolean).join(" "))}
          ${c.background ? `• ${escapeHtml(c.background)}` : ""} ${c.alignment ? `• ${escapeHtml(c.alignment)}` : ""}
        </div>
        <div class="row-wrap sheet-actions" style="margin-top:8px;">
          <button class="sm gold admin-only" data-char="${escapeHtml(c.char_id)}" data-folder="${escapeHtml(defaultFolder)}" onclick="syncCharacterDrive(this.dataset.char, this.dataset.folder)">☁ Sync Sheet &amp; Art from Drive</button>
          <button class="sm not-practice" data-char="${escapeHtml(c.char_id)}" onclick="openEditSheet(this.dataset.char)">✏ Edit Sheet</button>
          <button class="sm not-practice" data-char="${escapeHtml(c.char_id)}" data-name="${escapeHtml(c.name)}" onclick="generatePortrait(this.dataset.char, this.dataset.name)">🎨 Paint Portrait</button>
          <button class="sm not-practice" onclick="document.getElementById('sheetPicture').click()">🖼 Use My Own Portrait</button>
          <input id="sheetPicture" type="file" accept="image/*" hidden data-char="${escapeHtml(c.char_id)}" data-name="${escapeHtml(c.name)}" onchange="uploadPortrait(this)" />
          <button class="sm not-practice" onclick="document.getElementById('sheetPdf').click()">📄 ${c.sheet_pdf_file_id ? "Replace" : "Keep"} Original PDF</button>
          <input id="sheetPdf" type="file" accept="application/pdf,.pdf" hidden data-char="${escapeHtml(c.char_id)}" data-name="${escapeHtml(c.name)}" onchange="uploadSheetPdf(this)" />
          <button class="sm" onclick="openShortRest('${escapeHtml(c.char_id)}')">🔥 Short Rest</button>
          <button class="sm" onclick="takeLongRest('${escapeHtml(c.char_id)}')">⛺ Long Rest</button>
          ${(c.level || 1) < 20 ? `<button class="sm not-practice ${c.level_up_available ? "emerald" : ""}" onclick="openLevelUp('${escapeHtml(c.char_id)}')">⬆ Level Up</button>` : ""}
          ${controlButtons(c)}
        </div>
        ${c.ai_played ? `<div class="row-wrap" style="margin-top:8px;">${controlBadge(c)}</div>` : ""}
      </div>
    </div>

    <div class="hp-bar-wrap"><div class="hp-bar-fill ${hpClass}" style="width:${pct}%"></div></div>
    <div class="row-wrap between sheet-actions">
      <div class="row-wrap">
        <button class="sm" onclick="nudgeChar('${escapeHtml(c.char_id)}',{hp_delta:-5})">-5 HP</button>
        <button class="sm" onclick="nudgeChar('${escapeHtml(c.char_id)}',{hp_delta:-1})">-1</button>
        <button class="sm" onclick="nudgeChar('${escapeHtml(c.char_id)}',{hp_delta:1})">+1</button>
        <button class="sm" onclick="nudgeChar('${escapeHtml(c.char_id)}',{hp_delta:5})">+5 HP</button>
        <button class="sm" onclick="promptHp('${escapeHtml(c.char_id)}')">± HP</button>
        <button class="sm" onclick="promptTempHp('${escapeHtml(c.char_id)}')">+ Temp HP</button>
      </div>
      <div class="row-wrap">
        <button class="sm" onclick="promptGold('${escapeHtml(c.char_id)}')">± Gold (${c.gold || 0} gp)</button>
        <button class="sm" onclick="promptAddItem('${escapeHtml(c.char_id)}')">+ Item</button>
      </div>
    </div>

    ${deathSavesHtml(c)}

    <div class="stat-strip">
      <div class="stat-box"><div class="lbl">HP</div><div class="val">${c.hp}/${c.max_hp}</div>${c.temp_hp ? `<div class="sub">+${c.temp_hp} temp</div>` : ""}</div>
      <div class="stat-box"><div class="lbl">AC</div><div class="val">${c.ac || 10}</div></div>
      <div class="stat-box"><div class="lbl">Init</div><div class="val">${fmtSigned(c.initiative_bonus)}</div></div>
      <div class="stat-box"><div class="lbl">Speed</div><div class="val" style="font-size:0.95rem;">${escapeHtml(c.speed || "30 ft")}</div></div>
      <div class="stat-box"><div class="lbl">Prof</div><div class="val">${fmtSigned(c.proficiency_bonus)}</div></div>
      <div class="stat-box"><div class="lbl">Pass. Perc</div><div class="val">${c.passive_perception || 10}</div></div>
      <div class="stat-box"><div class="lbl">Hit Dice</div><div class="val" style="font-size:0.95rem;">${escapeHtml(hitDiceText(c))}</div></div>
      <div class="stat-box"><div class="lbl">XP</div><div class="val" style="font-size:0.95rem;">${c.xp || 0}</div>${c.xp_for_next_level ? `<div class="sub">next ${c.xp_for_next_level}</div>` : ""}</div>
    </div>

    <div class="ability-grid">${abilitiesHtml}</div>

    <div class="sheet-section">
      <h4>Skills (● Proficient • ◆ Expertise)</h4>
      <div class="skill-list">${skillsHtml}</div>
    </div>

    <div class="sheet-cols">
      <div class="sheet-section">
        <h4>Attacks &amp; Combat</h4>
        ${(c.attacks || []).length ? `<div class="meta-line">Tap an attack, spell or item to see what it does.</div>` : ""}
        ${attacksHtml}
        <h4 style="margin-top:6px;">Active Conditions</h4>
        <div class="row-wrap">${condBadges(c)}<button class="xs sheet-actions" onclick="openConditionList('${escapeHtml(c.char_id)}')">+ Condition</button></div>
        <h4 style="margin-top:6px;">Concentration</h4>
        <div class="row-wrap">${concentrationBadges(c)}<button class="xs sheet-actions" onclick="openConcentration('${escapeHtml(c.char_id)}')">${c.concentration ? "Change" : "Concentrate on a spell"}</button></div>
      </div>

      <div class="sheet-section">
        <h4>Spellcasting ${c.spellcasting_ability ? `(${escapeHtml(c.spellcasting_ability)} • DC ${c.spell_save_dc || "—"} • Atk ${fmtSigned(c.spell_attack_bonus)})` : ""}</h4>
        <div class="meta-line sheet-actions">Tap a slot level to spend one:</div>
        <div class="row-wrap">${slotBtns}</div>
        <div style="font-size:0.8rem; margin-top:4px;"><strong>Cantrips:</strong></div>
        ${tapList(c.cantrips, "spell")}
        <div style="font-size:0.8rem; margin-top:4px;"><strong>Prepared / Equipped:</strong></div>
        ${tapList(c.spells_prepared, "spell", "gold")}
        <div style="font-size:0.8rem; margin-top:4px;"><strong>Spells Known:</strong></div>
        ${tapList(c.spells_known, "spell")}
      </div>
    </div>

    <div class="sheet-cols">
      <div class="sheet-section">
        <h4>Inventory &amp; Gear</h4>
        ${tapList(c.inventory, "item")}
        <h4 style="margin-top:6px;">Features &amp; Traits</h4>
        ${badgeList(c.features_traits)}
        <h4 style="margin-top:6px;">Proficiencies &amp; Languages</h4>
        ${badgeList(c.proficiencies_languages)}
      </div>

      <div class="sheet-section">
        <h4>Appearance, Story &amp; Motivations</h4>
        <div style="font-size:0.83rem;"><strong>Appearance:</strong> ${escapeHtml(c.visual_description || "—")}</div>
        <div style="font-size:0.83rem;"><strong>Backstory:</strong> ${escapeHtml(c.backstory || "—")}</div>
        <div style="font-size:0.83rem;"><strong>Motivations:</strong> ${escapeHtml(c.motivations || "—")}</div>
        ${c.personality_traits ? `<div style="font-size:0.82rem;"><strong>Personality:</strong> ${escapeHtml(c.personality_traits)}</div>` : ""}
        ${c.ideals ? `<div style="font-size:0.82rem;"><strong>Ideals:</strong> ${escapeHtml(c.ideals)}</div>` : ""}
        ${c.bonds ? `<div style="font-size:0.82rem;"><strong>Bonds:</strong> ${escapeHtml(c.bonds)}</div>` : ""}
        ${c.flaws ? `<div style="font-size:0.82rem;"><strong>Flaws:</strong> ${escapeHtml(c.flaws)}</div>` : ""}
      </div>
    </div>

    ${styleHtml(c)}

    ${heroVoiceHtml(c)}

    <div class="row-wrap sheet-housekeeping admin-only">
      <button class="sm not-practice" data-char="${escapeHtml(c.char_id)}" onclick="openResetCharacter(this.dataset.char)">♻ Reset Character</button>
      <button class="sm danger not-practice" data-char="${escapeHtml(c.char_id)}" onclick="openDeleteCharacter(this.dataset.char)">🗑 Delete Character</button>
    </div>
  `;
  fillVoice("hero", c.char_id);
}

async function syncCharacterDrive(charId, defaultFolder) {
  const folder = prompt("Google Drive folder inside AI_DM_Vault containing this character's portrait, bio, and sheet:", defaultFolder);
  if (!folder || !folder.trim()) return;
  showToast("Reading Drive folder & parsing sheet with Gemini...", 9000);
  try {
    const res = await apiFetch(campaignPath(`/characters/${encodeURIComponent(charId)}/sync-drive`), "POST", {
      folder_subpath: folder.trim(),
      overwrite_live_stats: false
    });
    delete portraitCache[charId];
    delete portraitFileIdCache[charId];
    await refreshState(true);
    showToast(`Synced! Portrait: ${res.portrait_linked || "none"} • Parsed: ${(res.parsed_files || []).length} file(s)`, 5000);
  } catch (e) {
    showToast(`Drive sync failed: ${e.message}`, 5500);
  }
}

async function nudgeChar(charId, delta) {
  try {
    await apiFetch(campaignPath(`/characters/${encodeURIComponent(charId)}`), "PATCH", delta);
    await refreshState(true);
  } catch (e) {
    showToast(`Update failed: ${e.message}`, 4000);
  }
}

async function promptGold(charId) {
  const val = prompt("Gold change (e.g. +25 for loot or -10 for spending):", "0");
  if (val === null) return;
  const delta = parseInt(val, 10);
  if (!delta) return;
  await nudgeChar(charId, { gold_delta: delta });
}

async function promptAddItem(charId) {
  const item = prompt("Item name to add to inventory:", "");
  if (!item || !item.trim()) return;
  await nudgeChar(charId, { add_items: [item.trim()] });
}

/* ---- Adding and editing a hero ---- */

const ABILITY_NAMES = { STR: "Strength", DEX: "Dexterity", CON: "Constitution", INT: "Intelligence", WIS: "Wisdom", CHA: "Charisma" };
const SKILL_ABILITIES = {
  Acrobatics: "DEX", "Animal Handling": "WIS", Arcana: "INT", Athletics: "STR", Deception: "CHA", History: "INT", Insight: "WIS",
  Intimidation: "CHA", Investigation: "INT", Medicine: "WIS", Nature: "INT", Perception: "WIS", Performance: "CHA", Persuasion: "CHA",
  Religion: "INT", "Sleight of Hand": "DEX", Stealth: "DEX", Survival: "WIS"
};
// [field, label, example]
const SHEET_NUMBERS = [
  ["level", "Level"], ["max_hp", "Max HP"], ["ac", "Armour class (AC)"], ["initiative_bonus", "Initiative bonus"],
  ["proficiency_bonus", "Proficiency bonus"], ["passive_perception", "Passive perception"], ["gold", "Gold (gp)"], ["xp", "XP"]
];
const SHEET_LISTS = [
  ["features_traits", "Features and traits"], ["proficiencies_languages", "Proficiencies and languages"], ["inventory", "Inventory"]
];
const SPELL_LISTS = [["cantrips", "Cantrips"], ["spells_known", "Spells known"], ["spells_prepared", "Spells prepared"]];
const SHEET_STORY = [
  ["visual_description", "Appearance (used for portraits and scene art)"], ["backstory", "Backstory"], ["motivations", "Motivations"],
  ["personality_traits", "Personality"], ["ideals", "Ideals"], ["bonds", "Bonds"], ["flaws", "Flaws"]
];

const portraitTickHtml = on => `
  <label class="split-name"><input id="heroPortrait" type="checkbox" ${on === false || heroPicture ? "" : "checked"} /> Paint a portrait too</label>
  <button type="button" onclick="document.getElementById('heroPicture').click()">🖼 Use my own portrait</button>
  <input id="heroPicture" type="file" accept="image/*" hidden onchange="chooseHeroPicture(this)" />
  <div class="popup-small" id="heroPictureName">${heroPicture ? `Using ${escapeHtml(heroPicture.name)}` : ""}</div>`;
let heroPicture = null; // a picture chosen for the hero being added, sent once they're saved

function chooseHeroPicture(input) {
  if (!input.files[0]) return;
  heroPicture = input.files[0];
  document.getElementById("heroPictureName").textContent = `Using ${heroPicture.name}`;
  document.getElementById("heroPortrait").checked = false;
}

const portraitTicked = () => document.getElementById("heroPortrait")?.checked;

const fieldValue = id => document.getElementById(id)?.value.trim() || "";

function openAddCharacter(start = {}) {
  if (isPlayer() && account.mine.length) return showToast("You already have a hero here. Ask an admin if you'd like to change.", 4500);
  if (!Object.keys(start).length) heroPicture = null; // a new hero, not a step back from another form
  openTablePopup("Add a character", { kind: "add-char", keepOpen: true }, `
    <div class="popup-note">Fill in as much or as little as you like. The AI fills in whatever you leave out, including the stats and backstory.</div>
    <div class="field"><label for="heroName">Name</label><input id="heroName" maxlength="80" autocomplete="off" placeholder="e.g. Lyra" value="${escapeHtml(start.name || "")}" /></div>
    <div class="field"><label for="heroRace">Race</label><input id="heroRace" maxlength="80" autocomplete="off" placeholder="e.g. Elf" value="${escapeHtml(start.race || "")}" /></div>
    <div class="field"><label for="heroClass">Class</label><input id="heroClass" maxlength="80" autocomplete="off" placeholder="e.g. Paladin" value="${escapeHtml(start.char_class || "")}" /></div>
    <div class="field"><label for="heroAbout">Description</label>
      <textarea id="heroAbout" rows="6" maxlength="12000" placeholder="Anything you know about them: looks, personality, backstory, level, stats, gear or spells">${escapeHtml(start.about || "")}</textarea></div>
    <div class="popup-note">They start at level 1 unless you say otherwise. Any numbers you give are kept.</div>
    ${portraitTickHtml(start.portrait)}
    <button id="heroCreate" class="primary" onclick="submitAiCharacter()">✨ Create character</button>
    <button onclick="openManualCharacter()">📝 Character sheet manual entry</button>
    <button id="heroImport" onclick="document.getElementById('heroPdf').click()">📄 Import a character sheet PDF</button>
    <input id="heroPdf" type="file" accept="application/pdf,.pdf" hidden onchange="importCharacterPdf(this)" />
    <button class="admin-only" onclick="openBringHeroes()">🧳 Bring in heroes from other campaigns</button>
    <div class="popup-small">On D&amp;D Beyond's website, open the character, click Manage near their name, then Export to PDF. You can check everything before it's saved.</div>
  `);
}

// Reads the PDF into the manual form. Nothing is saved until they press Save there.
async function importCharacterPdf(input) {
  const file = input.files[0];
  input.value = ""; // so the same file can be chosen again
  if (!file) return;
  const popup = tablePopup;
  const campaignId = config.campaignId;
  const portrait = portraitTicked();
  const button = document.getElementById("heroImport");
  button.textContent = "📄 Reading the PDF, this can take up to a minute...";
  const found = await runTableAction(async () => {
    const res = await fetch(`${config.apiUrl}${campaignPath("/characters/read-pdf")}`, {
      method: "POST", headers: { "Content-Type": "application/pdf", ...authHeaders() }, body: file
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.detail || `HTTP ${res.status}`);
    return data;
  });
  button.textContent = "📄 Import a character sheet PDF";
  if (found && tablePopup === popup && config.campaignId === campaignId) openImportedCharacter(found, portrait, file);
}

function openImportedCharacter({ name, sheet, notes }, portrait, pdf) {
  const start = {
    ...sheet,
    saving_throws: Object.fromEntries((sheet.saving_throws || []).map(ab => [ab, { proficient: true }])),
    skills: Object.fromEntries(Object.entries(sheet.skills || {}).map(([k, how]) => [k, { proficient: true, expertise: how === "expertise" }])),
    spell_slots: Object.fromEntries(Object.entries(sheet.spell_slots || {}).map(([k, max]) => [k, { max }]))
  };
  openTablePopup("Check your imported hero", { kind: "manual-char", keepOpen: true, extras: sheet.bonus_extras, pdf }, `
    <div class="popup-note">This is what the PDF says. Nothing is saved yet, so change anything that's wrong, then press Save at the bottom.</div>
    ${notes.length ? `<div class="popup-section"><h4>Worth checking</h4><ul class="import-notes">${notes.map(n => `<li>${escapeHtml(n)}</li>`).join("")}</ul></div>` : ""}
    <div class="field"><label for="heroName">Name</label><input id="heroName" maxlength="80" autocomplete="off" value="${escapeHtml(name)}" /></div>
    ${sheetFormHtml(start)}
    ${portraitTickHtml(portrait)}
    <button class="primary" onclick="submitManualCharacter()">Save character</button>
    <button onclick="openAddCharacter()">Start again</button>
  `);
}

async function submitAiCharacter() {
  const body = {
    name: fieldValue("heroName"), race: fieldValue("heroRace"), char_class: fieldValue("heroClass"),
    description: fieldValue("heroAbout")
  };
  if (!body.name && !body.race && !body.char_class && !body.description) return showToast("Fill in at least one box first.");
  const button = document.getElementById("heroCreate");
  button.textContent = "✨ Creating your hero, this can take up to a minute...";
  await addCharacter("create", body);
  button.textContent = "✨ Create character";
}

// Used by every way of adding a hero. Opens the finished sheet, unless they've moved on to something else.
async function addCharacter(route, body) {
  const popup = tablePopup;
  const campaignId = config.campaignId;
  const paint = portraitTicked();
  const picture = paint ? null : heroPicture; // ticking the box again after choosing a picture means paint one
  const res = await runTableAction(() => apiFetch(campaignPath(`/characters/${route}`), "POST", body));
  if (!res || config.campaignId !== campaignId) return;
  if (isPlayer()) await loadMyHeroes();
  showToast(`${res.character.name} has joined the party!${paint ? " Painting their portrait..." : picture ? " Saving their portrait..." : ""}`, 6000);
  if (paint) paintNewHero(res.character);
  else if (picture) sendPortrait(res.character.char_id, res.character.name, picture);
  if (popup.pdf) keepSheetPdf(res.character.char_id, res.character.name, popup.pdf);
  heroPicture = null;
  if (tablePopup !== popup) return;
  closeTablePopup();
  openCharacterSheet(res.character.char_id);
}

// A picture made outside the app. It's made smaller here first, so it sends and loads quickly.
async function sendPortrait(charId, name, file) {
  const campaignId = config.campaignId;
  const url = URL.createObjectURL(file);
  try {
    const image = await shrinkPicture(url, 1024).catch(() => { throw new Error("that picture couldn't be opened. Use a JPG or PNG."); });
    const data = await apiFetch(charPath(charId, "/portrait"), "POST", { image });
    if (config.campaignId !== campaignId) return;
    portraitCache[charId] = data.image_data_url;
    portraitFileIdCache[charId] = data.art_id;
    galleryImageCache[data.art_id] = data.image_data_url;
    await refreshState(true);
    showToast(`${name}'s portrait is ready!`);
  } catch (e) {
    if (config.campaignId === campaignId) showToast(`${name}'s portrait wasn't saved: ${e.message}`, 7000);
  } finally {
    URL.revokeObjectURL(url);
  }
}

function uploadPortrait(input) {
  const file = input.files[0];
  input.value = ""; // so the same file can be chosen again
  if (!file) return;
  showToast("Saving the portrait...", 8000);
  sendPortrait(input.dataset.char, input.dataset.name, file);
}

// Paints in the background, so the new sheet can be read meanwhile. A failure never affects the saved hero.
async function paintNewHero({ char_id: charId, name }) {
  const campaignId = config.campaignId;
  try {
    const data = await apiFetch(campaignPath(`/art/portrait/${encodeURIComponent(charId)}`), "POST", {
      aspect_ratio: "1:1"
    });
    if (config.campaignId !== campaignId) return;
    portraitCache[charId] = data.image_data_url;
    portraitFileIdCache[charId] = data.art_id || "painted";
    galleryImageCache[data.art_id] = data.image_data_url;
    await refreshState(true);
    showToast(`${name}'s portrait is ready!`);
  } catch (e) {
    if (config.campaignId === campaignId) showToast(`${name} is saved, but the portrait failed. Try Paint Portrait on their sheet.`, 7000);
  }
}

function openManualCharacter() {
  const start = {
    name: fieldValue("heroName"), race: fieldValue("heroRace"), char_class: fieldValue("heroClass"), backstory: fieldValue("heroAbout"),
    portrait: portraitTicked()
  };
  openTablePopup("Character sheet manual entry", { kind: "manual-char", keepOpen: true }, `
    <div class="popup-note">Only the name is needed. Any number you leave blank is worked out from the rules. The AI doesn't add anything here.</div>
    <div class="field"><label for="heroName">Name</label><input id="heroName" maxlength="80" autocomplete="off" value="${escapeHtml(start.name)}" /></div>
    ${sheetFormHtml(start)}
    ${portraitTickHtml(start.portrait)}
    <div class="popup-small">The portrait uses the Appearance box above, or their race, class and gear if it's empty.</div>
    <button class="primary" onclick="submitManualCharacter()">Save character</button>
    <button onclick="backToAiCharacter()">Back to the quick form (keeps name, race, class and story)</button>
  `);
}

function backToAiCharacter() {
  openAddCharacter({ name: fieldValue("heroName"), race: fieldValue("sf_race"), char_class: fieldValue("sf_char_class"), about: fieldValue("sf_backstory"), portrait: portraitTicked() });
}

async function submitManualCharacter() {
  const name = fieldValue("heroName");
  if (!name) return showToast("Give your hero a name first.");
  // Leave blanks out, so the server knows to work them out
  const sheet = Object.fromEntries(Object.entries(readSheetForm()).filter(([, v]) =>
    v !== null && v !== "" && (typeof v !== "object" || Object.keys(v).length)));
  if (tablePopup.extras) sheet.bonus_extras = tablePopup.extras; // what a magic item adds to a save or skill has no box on the form
  await addCharacter("manual", { name, sheet });
}

function openEditSheet(charId) {
  const c = findChar(charId);
  if (!c) return;
  openTablePopup(`✏ Edit ${charLabel(c)}`, { kind: "edit-char", charId, keepOpen: true }, `
    <div class="popup-note">Only what you change here is saved. The name stays the same, because whispers, letters and tokens are tied to it.
      Raising the level here doesn't add HP. Use Level Up for that, or type the new Max HP.</div>
    ${sheetFormHtml(c)}
    <button class="primary" onclick="submitEditSheet()">Save changes</button>
  `);
  tablePopup.before = readSheetForm();
}

async function submitEditSheet() {
  const { charId, before } = tablePopup;
  const now = readSheetForm();
  // Send only what was changed, so gold or items gained while the form was open aren't undone
  const changed = Object.fromEntries(Object.entries(now).filter(([k, v]) => JSON.stringify(v) !== JSON.stringify(before[k])));
  const emptied = [...SHEET_NUMBERS, ["spell_save_dc", "Spell save DC"], ["spell_attack_bonus", "Spell attack bonus"]].find(([k]) => changed[k] === null);
  if (emptied) return showToast(`${emptied[1]} needs a number.`);
  if (Object.values(changed.abilities || {}).includes(null)) return showToast("Every ability score needs a number.");
  if (!Object.keys(changed).length) return showToast("Nothing has changed yet.");
  const res = await runTableAction(() => apiFetch(charPath(charId, "/sheet"), "PATCH", changed));
  if (!res) return;
  closeTablePopup();
  showToast(`Saved ${res.character.name}.`);
}

function sheetFormHtml(c) {
  const editing = Boolean(c.char_id);
  const text = (key, label, hint = "") => `<div class="field"><label for="sf_${key}">${label}</label><input id="sf_${key}" autocomplete="off" placeholder="${hint}" value="${escapeHtml(c[key] || "")}" /></div>`;
  const num = (id, label, value, hint = "") => `<div class="field"><label for="${id}">${label}</label><input id="${id}" type="number" placeholder="${hint}" value="${escapeHtml(value ?? "")}" /></div>`;
  const area = (key, label, value, rows = 3) => `<div class="field"><label for="sf_${key}">${label}</label><textarea id="sf_${key}" rows="${rows}">${escapeHtml(value || "")}</textarea></div>`;
  const list = ([key, label]) => area(key, `${label}, one per line`, (c[key] || []).join("\n"));
  const auto = editing ? "" : "Auto";
  const casting = String(c.spellcasting_ability || "").slice(0, 3).toUpperCase();

  return `
    <div class="popup-section">
      <h4>The basics</h4>
      <div class="sheet-form-pair">
        ${text("race", "Race", "e.g. Wood Elf")}${text("char_class", "Class", "e.g. Paladin")}
        ${text("subclass", "Subclass")}${text("background", "Background", "e.g. Sailor")}
        ${text("alignment", "Alignment", "e.g. Neutral Good")}${text("speed", "Speed", "30 ft")}
      </div>
      <div class="number-grid">${SHEET_NUMBERS.map(([key, label]) =>
        num(`sf_${key}`, label, c[key], editing ? "" : key === "level" ? "1" : key === "gold" ? "0" : "Auto")).join("")}</div>
    </div>
    <div class="popup-section">
      <h4>Ability scores</h4>
      <div class="popup-note">The full score, such as 16, not the +3.</div>
      <div class="number-grid">${Object.entries(ABILITY_NAMES).map(([ab, label]) =>
        num(`sf_ab_${ab}`, label, c.abilities?.[ab], editing ? "" : "10")).join("")}</div>
    </div>
    <div class="popup-section">
      <h4>Saving throws</h4>
      <div class="popup-note">Tick the ones they're proficient in.${editing ? "" : " Leave them all empty to use the class's own."}</div>
      <div class="choice-grid">${Object.entries(ABILITY_NAMES).map(([ab, label]) =>
        `<label class="split-name"><input id="sf_save_${ab}" type="checkbox" ${c.saving_throws?.[ab]?.proficient ? "checked" : ""} /> ${label}</label>`).join("")}</div>
    </div>
    <div class="popup-section">
      <h4>Skills</h4>
      <div class="sheet-form-pair">${Object.entries(SKILL_ABILITIES).map(([name, ab]) => {
        const s = c.skills?.[name] || {};
        const now = s.expertise ? "expertise" : s.proficient ? "proficient" : "";
        const id = `sf_skill_${name.replace(/ /g, "_")}`;
        return `<div class="skill-choice"><label for="${id}">${name} (${ab})</label><select id="${id}">${
          [["", "Not trained"], ["proficient", "Proficient"], ["expertise", "Expertise"]].map(([v, t]) =>
            `<option value="${v}" ${v === now ? "selected" : ""}>${t}</option>`).join("")}</select></div>`;
      }).join("")}</div>
    </div>
    <div class="popup-section">
      <h4>Attacks</h4>
      ${area("attacks", "One per line, as: name, bonus to hit, damage", (c.attacks || []).map(a => [a.name, a.attack_bonus, a.damage].map(x => x || "").join(", ").replace(/[, ]+$/, "")).join("\n"))}
      <div class="popup-small">For example: Longsword, +5, 1d8+3 slashing</div>
    </div>
    <div class="popup-section">
      <h4>Spellcasting</h4>
      <div class="field"><label for="sf_spellcasting_ability">Spellcasting ability</label><select id="sf_spellcasting_ability">
        <option value="">${editing ? "None" : "Auto, from the class"}</option>${Object.entries(ABILITY_NAMES).map(([ab, label]) =>
          `<option value="${ab}" ${ab === casting ? "selected" : ""}>${label}</option>`).join("")}</select></div>
      <div class="number-grid">${num("sf_spell_save_dc", "Spell save DC", c.spell_save_dc, auto)}${num("sf_spell_attack_bonus", "Spell attack bonus", c.spell_attack_bonus, auto)}</div>
      <div class="popup-note">Most spell slots of each level.${editing ? "" : " Leave them all empty to use the class's own."}</div>
      <div class="slot-grid">${[1, 2, 3, 4, 5, 6, 7, 8, 9].map(n =>
        num(`sf_slot_${n}`, `Level ${n}`, c.spell_slots?.[n]?.max, editing ? "0" : auto)).join("")}</div>
      ${SPELL_LISTS.map(list).join("")}
    </div>
    <div class="popup-section"><h4>Features and gear</h4>${SHEET_LISTS.map(list).join("")}</div>
    <div class="popup-section"><h4>Appearance and story</h4>${SHEET_STORY.map(([key, label]) => area(key, label, c[key], key === "backstory" ? 6 : 2)).join("")}</div>`;
}

// What the form says now, in the shape the server takes. A blank number is null.
function readSheetForm() {
  const num = id => { const n = parseInt(fieldValue(id), 10); return Number.isNaN(n) ? null : n; };
  const out = {};
  ["race", "char_class", "subclass", "background", "alignment", "speed", "spellcasting_ability", ...SHEET_STORY.map(([k]) => k)]
    .forEach(k => { out[k] = fieldValue(`sf_${k}`); });
  [...SHEET_NUMBERS.map(([k]) => k), "spell_save_dc", "spell_attack_bonus"].forEach(k => { out[k] = num(`sf_${k}`); });
  [...SHEET_LISTS, ...SPELL_LISTS].forEach(([k]) => { out[k] = fieldValue(`sf_${k}`).split("\n").map(x => x.trim()).filter(Boolean); });
  out.abilities = {};
  Object.keys(ABILITY_NAMES).forEach(ab => {
    const n = num(`sf_ab_${ab}`);
    if (n !== null || tablePopup.kind === "edit-char") out.abilities[ab] = n;
  });
  out.saving_throws = Object.keys(ABILITY_NAMES).filter(ab => document.getElementById(`sf_save_${ab}`).checked);
  out.skills = {};
  Object.keys(SKILL_ABILITIES).forEach(name => {
    const how = fieldValue(`sf_skill_${name.replace(/ /g, "_")}`);
    if (how) out.skills[name] = how;
  });
  out.spell_slots = {};
  for (let n = 1; n <= 9; n++) if (num(`sf_slot_${n}`) !== null) out.spell_slots[n] = num(`sf_slot_${n}`);
  out.attacks = fieldValue("sf_attacks").split("\n").map(line => line.trim()).filter(Boolean).map(line => {
    const [name, bonus, ...damage] = line.split(",").map(x => x.trim());
    return { name, attack_bonus: bonus || "", damage: damage.join(", ") };
  });
  return out;
}

/* --------------------------------------------------------------------------
   Dual-Scale Maps (🌍 World / Region + 🏘 Mid-Scale Street / District)
-------------------------------------------------------------------------- */

function getActiveMapObj() {
  return activeMapScale === "local" ? currentState?.local_map : currentState?.world_map;
}

function setMapScale(scale) {
  activeMapScale = scale === "local" ? "local" : "macro";
  worldPlaceMode = false;
  const placeBtn = document.getElementById("btnPlaceFlag");
  if (placeBtn) {
    placeBtn.classList.remove("active-toggle");
    placeBtn.textContent = "🚩 Move Flag / Pin";
  }

  document.querySelectorAll("#mapScaleTabs button").forEach(b => {
    b.classList.toggle("active", b.dataset.scale === activeMapScale);
  });

  const vp = document.getElementById("worldViewport");
  if (vp) vp.classList.toggle("scale-local", activeMapScale === "local");

  const paintBtn = document.getElementById("btnGenWorldMap");
  if (paintBtn) {
    paintBtn.textContent = activeMapScale === "local" ? "🏘 Paint Street Map" : "🗺 Paint World Map";
  }

  loadMapView(false);
}

function setWorldZoom(z) {
  const cache = mapCache[activeMapScale];
  cache.zoom = Math.max(0.6, Math.min(3.0, Number(z)));
  const stage = document.getElementById("worldStage");
  if (stage) {
    const vp = document.getElementById("worldViewport");
    const baseW = Math.max(300, (vp?.clientWidth || 600) - 24);
    stage.style.width = `${Math.round(baseW * cache.zoom)}px`;
  }
  const lbl = document.getElementById("worldZoomLbl");
  if (lbl) lbl.textContent = `${Math.round(cache.zoom * 100)}%`;
}

function toggleWorldPlaceMode() {
  worldPlaceMode = !worldPlaceMode;
  const btn = document.getElementById("btnPlaceFlag");
  btn.classList.toggle("active-toggle", worldPlaceMode);
  btn.textContent = worldPlaceMode ? "🚩 Tap Map Now..." : "🚩 Move Flag / Pin";
  const stage = document.getElementById("worldStage");
  if (stage) stage.classList.toggle("placing", worldPlaceMode);
  if (worldPlaceMode) {
    const label = activeMapScale === "local" ? "street/district map" : "world map";
    showToast(`Tap anywhere on the ${label} to plant the party flag.`);
  }
}

async function loadMapView(forceReload = false) {
  const scale = activeMapScale;
  const cache = mapCache[scale];
  const wm = getActiveMapObj();
  const isLocal = scale === "local";
  const left = watchCampaign();
  const movedOn = () => left() || activeMapScale !== scale;

  document.getElementById("worldTitle").textContent =
    wm?.map_name || (isLocal ? "Street & District Map (Mid-Scale)" : "Parchment World Map (Macro)");
  document.getElementById("worldSub").textContent = wm?.location_label
    ? `Party at: ${wm.location_label} (${wm.party_x}%, ${wm.party_y}%)`
    : isLocal
      ? "Drop street/neighbourhood maps into Drive/Maps/Local/ or tap Paint Street Map."
      : "Drop regional maps into Drive/Maps/ or tap Paint World Map.";

  try {
    const listRes = await apiFetch(
      campaignPath(`/world-map/files?scale=${scale}`)
    );
    if (movedOn()) return;
    cache.files = listRes.files || [];
    const sel = document.getElementById("worldMapSelect");
    const folderLabel = isLocal ? "Street Maps" : "World Maps";
    sel.innerHTML = `<option value="">-- Select ${folderLabel} (${cache.files.length}) --</option>` +
      cache.files.map(f => `<option value="${escapeHtml(f.file_id)}" ${wm?.drive_file_id === f.file_id ? "selected" : ""}>${escapeHtml(f.name)}</option>`).join("");
  } catch { /* the map itself can still load */ }
  if (movedOn()) return;

  const activeFileId = wm?.drive_file_id || "";
  if (!activeFileId) {
    document.getElementById("worldViewport").innerHTML = isLocal
      ? `<div class="empty" style="padding:24px; text-align:center;">No street or neighbourhood map loaded yet. Select an uploaded map from <code>Maps/Local/</code> above or tap <strong>🏘 Paint Street Map</strong>.</div>`
      : `<div class="empty" style="padding:24px; text-align:center;">No world map bound yet. Select an uploaded map from <code>Maps/</code> above or tap <strong>🗺 Paint World Map</strong>.</div>`;
    renderMapOverlay();
    return;
  }

  if (!forceReload && cache.dataUrl && cache.fileId === activeFileId) {
    renderMapStage();
    return;
  }

  document.getElementById("worldViewport").innerHTML = `<div class="empty" style="padding:24px; text-align:center;">Unrolling ${isLocal ? "street" : "parchment"} map from Google Drive...</div>`;
  try {
    const res = await apiFetch(campaignPath(`/world-map/image?scale=${scale}`));
    if (movedOn()) return;
    if (!res.has_map) {
      document.getElementById("worldViewport").innerHTML = `<div class="empty" style="padding:20px;">Map file not found in Drive.</div>`;
      return;
    }
    cache.dataUrl = res.image_data_url;
    cache.fileId = res.drive_file_id;
    renderMapStage();
  } catch (e) {
    if (movedOn()) return;
    document.getElementById("worldViewport").innerHTML = `<div class="empty" style="padding:20px;">Could not load map: ${escapeHtml(e.message)}</div>`;
  }
}

function renderMapStage() {
  const cache = mapCache[activeMapScale];
  if (!cache.dataUrl) return;
  const vp = document.getElementById("worldViewport");
  vp.innerHTML = `
    <div id="worldStage" class="world-stage ${worldPlaceMode ? "placing" : ""}" onclick="handleMapClick(event)">
      <img src="${cache.dataUrl}" alt="Campaign Map" />
      <svg id="worldTrailSvg" class="world-trail-svg" viewBox="0 0 100 100" preserveAspectRatio="none"></svg>
      <div id="worldOverlays"></div>
    </div>
  `;
  setWorldZoom(cache.zoom);
  renderMapOverlay();
}

function renderMapOverlay() {
  const wm = getActiveMapObj();
  const isLocal = activeMapScale === "local";
  const overlays = document.getElementById("worldOverlays");
  const svg = document.getElementById("worldTrailSvg");

  document.getElementById("worldTitle").textContent =
    wm?.map_name || (isLocal ? "Street & District Map (Mid-Scale)" : "Parchment World Map (Macro)");
  document.getElementById("worldSub").textContent = wm?.location_label
    ? `Party at: ${wm.location_label} (${wm.party_x}%, ${wm.party_y}%)`
    : "Tap 'Move Flag / Pin' to place the party on the map.";

  const pinCards = document.getElementById("worldPinList");
  if (pinCards) {
    pinCards.innerHTML = (wm?.pins || []).length
      ? (wm.pins || []).map(p => `
          <div class="card" style="padding:10px;">
            <div class="row-wrap between">
              <strong style="color:var(--gold);">✦ ${escapeHtml(p.label)}</strong>
              <button class="sm" data-label="${escapeHtml(p.label)}" data-notes="${escapeHtml(p.notes || "")}" onclick="moveFlagToCoord(${p.x}, ${p.y}, this.dataset.label, this.dataset.notes)">Move Flag Here</button>
            </div>
            ${p.notes ? `<div class="meta-line" style="white-space:normal;">${escapeHtml(p.notes)}</div>` : ""}
          </div>
        `).join("")
      : `<div class="empty">No landmarks pinned on this ${isLocal ? "street" : "world"} map yet.</div>`;
  }

  if (!wm || !overlays || !svg) return;

  const trail = wm.trail || [];
  if (trail.length >= 2) {
    const pts = trail.map(p => `${p.x},${p.y}`).join(" ");
    svg.innerHTML = `<polyline points="${pts}" fill="none" stroke="#cf3d4e" stroke-width="0.65" stroke-dasharray="1.4 1.1" stroke-linecap="round" opacity="0.85" />`;
  } else {
    svg.innerHTML = "";
  }

  let html = "";
  (wm.pins || []).forEach(pin => {
    html += `<div class="map-pin" style="left:${pin.x}%; top:${pin.y}%;" title="${escapeHtml(pin.label)}" onclick="inspectMapPin(event, '${escapeHtml(pin.pin_id)}')">✦</div>`;
  });

  if (wm.party_x != null && wm.party_y != null) {
    html += `
      <div class="party-flag" style="left:${wm.party_x}%; top:${wm.party_y}%;" data-place="${escapeHtml(wm.location_label || "Current position")}" onclick="event.stopPropagation(); showToast('Party is at: ' + this.dataset.place)">
        <div class="party-flag-badge">🚩 ${escapeHtml(wm.location_label || "Party")}</div>
        <div class="party-flag-stem"></div>
      </div>
    `;
  }
  overlays.innerHTML = html;
}

async function handleMapClick(event) {
  if (!worldPlaceMode) return;
  const stage = document.getElementById("worldStage");
  const rect = stage.getBoundingClientRect();
  const x = Math.max(0, Math.min(100, ((event.clientX - rect.left) / rect.width) * 100));
  const y = Math.max(0, Math.min(100, ((event.clientY - rect.top) / rect.height) * 100));

  const label = prompt(`Location name at (${x.toFixed(1)}%, ${y.toFixed(1)}%):`, currentState?.campaign?.active_location || "");
  if (label === null) return;
  const notes = prompt("Optional short note for this landmark pin:", "") || "";

  toggleWorldPlaceMode();
  await moveFlagToCoord(x, y, label.trim() || "Marked Spot", notes.trim());
}

async function moveFlagToCoord(x, y, label, notes = "") {
  try {
    await apiFetch(campaignPath("/world-map/position"), "PATCH", {
      x: Number(x.toFixed(2)),
      y: Number(y.toFixed(2)),
      location_label: label,
      pin_notes: notes,
      add_pin: true,
      scale: activeMapScale
    });
    await refreshState(true);
    showToast(`Party flag moved to ${label}!`);
  } catch (e) {
    showToast(`Map update failed: ${e.message}`, 4500);
  }
}

function inspectMapPin(event, pinId) {
  event.stopPropagation();
  const wm = getActiveMapObj();
  const pin = (wm?.pins || []).find(p => p.pin_id === pinId);
  if (!pin) return;
  const move = confirm(`✦ ${pin.label}\n${pin.notes || "No notes recorded."}\n\nMove the party's crimson flag here?`);
  if (move) moveFlagToCoord(pin.x, pin.y, pin.label, pin.notes || "");
}

async function selectDriveMap() {
  const sel = document.getElementById("worldMapSelect");
  const fileId = sel.value;
  if (!fileId) return;
  const cache = mapCache[activeMapScale];
  const fileObj = cache.files.find(f => f.file_id === fileId);
  const mapName = (fileObj?.name || "Campaign Map").replace(/\.[^.]+$/, "").replace(/_/g, " ");
  const existing = getActiveMapObj();
  const scale = activeMapScale;
  try {
    await apiFetch(campaignPath("/world-map"), "PUT", {
      map_name: mapName,
      drive_file_id: fileId,
      party_x: existing?.party_x ?? 50,
      party_y: existing?.party_y ?? 50,
      location_label: existing?.location_label || currentState?.campaign?.active_location || mapName,
      scale
    });
    await refreshState(true);
    await loadMapView(true);
    showToast(`Switched map to ${mapName}`);
  } catch (e) {
    showToast(`Switch map failed: ${e.message}`, 4500);
  }
}

async function generateScaleMap() {
  const scale = activeMapScale; // they may look at the other map while this one's painted
  const isLocal = scale === "local";
  const left = watchCampaign();
  const region = prompt(
    isLocal
      ? "Street, neighbourhood, village square, or dungeon wing to paint:"
      : "Region or city to paint as an aged parchment world map:",
    isLocal
      ? "Elfsong Tavern Street & Heapside Alleyways"
      : "Baldur's Gate — Lower City & Outer City"
  );
  if (!region || !region.trim()) return;
  const lmRaw = prompt(
    isLocal
      ? "Specific buildings, alleys, or street landmarks to label (comma-separated, optional):"
      : "Key regional landmarks to label (comma-separated, optional):",
    isLocal
      ? "Elfsong Tavern, Cobblestone Main Street, Back Alley, Flaming Fist Watch Post, Market Stalls, Sewer Grate"
      : "Basilisk Gate, Elfsong Tavern, Gray Harbor, Heapside"
  );
  const landmarks = (lmRaw || "").split(",").map(s => s.trim()).filter(Boolean);
  const btn = document.getElementById("btnGenWorldMap");
  const prevTxt = btn.textContent;
  btn.disabled = true;
  btn.textContent = "🎨 Painting...";
  try {
    const res = await apiFetch(campaignPath("/art/world-map"), "POST", {
      region_name: region.trim(),
      landmarks,
      aspect_ratio: "16:9",
      bind_as_active: true,
      scale
    });
    if (left()) return;
    mapCache[scale].dataUrl = res.image_data_url;
    mapCache[scale].fileId = res.drive_file_id;
    if (res.art_id) galleryImageCache[res.art_id] = res.image_data_url;
    await refreshState(true);
    if (activeMapScale === scale) renderMapStage();
    showToast((isLocal ? "Street map painted & saved to Drive/Maps/Local!" : "World map painted & saved to Drive/Maps!") + (res.used_book_map ? " It follows the book's own map." : ""));
  } catch (e) {
    showToast(`Map generation failed: ${e.message}`, 5000);
  } finally {
    btn.disabled = false;
    btn.textContent = prevTxt;
  }
}

/* --------------------------------------------------------------------------
   Pinch-to-Zoom Touch Support
-------------------------------------------------------------------------- */

function attachPinchZoom(elementId, onScale) {
  const el = document.getElementById(elementId);
  if (!el) return;
  let startDist = 0;
  el.addEventListener("touchstart", e => {
    if (e.touches.length === 2) {
      startDist = Math.hypot(
        e.touches[0].clientX - e.touches[1].clientX,
        e.touches[0].clientY - e.touches[1].clientY
      );
    }
  }, { passive: true });

  el.addEventListener("touchmove", e => {
    if (e.touches.length === 2 && startDist > 0) {
      e.preventDefault();
      const dist = Math.hypot(
        e.touches[0].clientX - e.touches[1].clientX,
        e.touches[0].clientY - e.touches[1].clientY
      );
      const ratio = dist / startDist;
      if (Math.abs(ratio - 1) > 0.04) {
        onScale(ratio);
        startDist = dist;
      }
    }
  }, { passive: false });
}

/* --------------------------------------------------------------------------
   Lore Sub-Tabs, Book Search & Scene/Portrait Art Triggers
-------------------------------------------------------------------------- */

function renderLore(state) {
  renderNpcDirectory(state.npcs || []);

  const quests = state.quests || [];
  const qBadge = document.getElementById("questCountBadge");
  if (qBadge) qBadge.textContent = quests.length ? ` (${quests.length})` : "";
  document.getElementById("questList").innerHTML = quests.length
    ? quests.map(q => `
        <div class="card" style="padding:11px;">
          <div class="row-wrap between">
            <strong style="color:var(--gold);">${escapeHtml(q.name || q.entity_id)}${privateBadge(q.is_private)}</strong>
            <span class="badge gold">${escapeHtml(q.status || "Active")}</span>
          </div>
          ${q.notes || !q.private_notes ? `<div style="font-size:0.86rem;">${escapeHtml(q.notes || "No quest notes yet.")}</div>` : ""}
          ${q.private_notes ? `<div class="private-note">🤫 ${escapeHtml(q.private_notes)}</div>` : ""}
        </div>
      `).join("")
    : `<div class="empty">No quests logged yet.</div>`;

  renderThreads(state);

  const summary = state.campaign?.master_summary;
  document.getElementById("masterSummary").innerHTML = summary ? renderMarkdown(summary) : "No rolling summary recorded yet.";
}

async function searchBooks() {
  const query = document.getElementById("bookQuery").value.trim();
  if (!query) return;
  const scope = document.getElementById("bookScope").value;
  const btn = document.getElementById("btnSearchBooks");
  const out = document.getElementById("bookAnswer");
  btn.disabled = true;
  out.textContent = "Searching indexed D&D library...";
  try {
    const data = await apiFetch(campaignPath("/search-books"), "POST", { query, scope });
    const srcs = (data.sources || []).map(s => `<span class="badge">${escapeHtml(s)}</span>`).join(" ");
    out.innerHTML = `<div class="msg-body">${renderMarkdown(data.answer || "No answer returned.")}</div>` +
      (srcs ? `<div class="row-wrap" style="margin-top:8px;">${srcs}</div>` : "");
  } catch (e) {
    out.textContent = `Search failed: ${e.message}`;
  } finally {
    btn.disabled = false;
  }
}

async function generateSceneArt() {
  const custom = prompt("Leave blank to illustrate the latest DM scene automatically (matching party & NPC portraits + room grid), or enter a custom scene prompt:", "");
  if (custom === null) return;
  const btn = document.getElementById("btnSceneArt");
  btn.disabled = true;
  btn.textContent = "🎨 Painting...";
  const left = watchCampaign();
  try {
    const data = await apiFetch(campaignPath("/art/scene"), "POST", {
      prompt: custom.trim(),
      aspect_ratio: "16:9",
      include_party: true,
      use_grid_layout: true
    });
    if (left()) return;
    galleryImageCache[data.art_id] = data.image_data_url;
    const feed = document.getElementById("chatFeed");
    const card = document.createElement("div");
    card.className = "msg model";
    const metaBadges = [
      data.used_grid_layout ? "Grid-matched" : null,
      (data.reference_characters || []).length ? `Refs: ${data.reference_characters.length}` : null,
      data.drive_saved ? "Saved to Drive" : "Drive warning"
    ].filter(Boolean).join(" • ");
    card.innerHTML = `
      <div class="msg-label">🎨 Scene Art — ${escapeHtml(data.title)}</div>
      <img src="${data.image_data_url}" alt="${escapeHtml(data.title)}" data-title="${escapeHtml(data.title)}" data-filename="${escapeHtml(data.filename || "scene.png")}" style="width:100%; border-radius:8px; margin:6px 0; cursor:pointer;" onclick="openLightboxFromImg(this)" />
      <div class="meta-line">${escapeHtml(metaBadges)} • Tap image for fullscreen</div>
    `;
    feed.appendChild(card);
    feed.scrollTop = feed.scrollHeight;
    showToast("Scene painted & archived to Drive!");
  } catch (e) {
    showToast(`Art failed: ${e.message}`, 5000);
  } finally {
    btn.disabled = false;
    btn.textContent = "🎨 Illustrate";
  }
}

async function generatePortrait(charId, charName) {
  const left = watchCampaign();
  showToast(`Painting portrait for ${charName}...`, 8000);
  try {
    const data = await apiFetch(campaignPath(`/art/portrait/${encodeURIComponent(charId)}`), "POST", {
      aspect_ratio: "1:1"
    });
    if (left()) return;
    portraitCache[charId] = data.image_data_url;
    portraitFileIdCache[charId] = data.art_id || "painted";
    galleryImageCache[data.art_id] = data.image_data_url;
    await refreshState(true);
    switchView("chat");
    const feed = document.getElementById("chatFeed");
    const card = document.createElement("div");
    card.className = "msg model";
    card.innerHTML = `
      <div class="msg-label">🎨 Character Portrait — ${escapeHtml(charName)}</div>
      <img src="${data.image_data_url}" alt="${escapeHtml(charName)}" data-title="${escapeHtml(charName)} — Portrait" data-filename="${escapeHtml(data.filename || "portrait.png")}" style="width:100%; max-width:340px; border-radius:8px; margin:6px 0; cursor:pointer;" onclick="openLightboxFromImg(this)" />
      <div class="meta-line">${data.drive_saved ? "Saved to Drive/Art/Portraits" : escapeHtml(data.drive_error)}</div>
    `;
    feed.appendChild(card);
    feed.scrollTop = feed.scrollHeight;
    showToast(`${charName}'s portrait updated!`);
  } catch (e) {
    showToast(`Portrait failed: ${e.message}`, 5000);
  }
}

/* --------------------------------------------------------------------------
   Stage 14: Shared Pop-up for Rules, Rests, Level-Ups, Shops, Loot & Ambience
-------------------------------------------------------------------------- */

let tablePopup = null; // { kind, ...details } while the pop-up is open
let tableActionInFlight = false;
let conditionRules = null;
let seenConcentrationChecks = new Set();

function openTablePopup(title, popup, bodyHtml) {
  tablePopup = popup;
  document.getElementById("tablePopup").classList.remove("wide");
  document.getElementById("tablePopup").classList.toggle("defeat", ["defeat", "return"].includes(popup.kind));
  document.getElementById("tablePopupTitle").textContent = title;
  const body = document.getElementById("tablePopupBody");
  body.innerHTML = bodyHtml;
  body.scrollTop = 0;
  document.getElementById("tablePopup").classList.add("open");
}

// The player pressed Close. A roll or save they've put off waits in the bar above the message box, and doesn't open again by itself.
function dismissTablePopup() {
  if (tablePopup?.kind === "roll") laterRolls.add(tablePopup.rollId);
  if (tablePopup?.kind === "save") seenConcentrationChecks.add(tablePopup.checkId);
  closeTablePopup();
}

function setTablePopupBody(html) {
  document.getElementById("tablePopupBody").innerHTML = html;
}

function closeTablePopup() {
  tablePopup = null;
  document.getElementById("tablePopup").classList.remove("open");
  // It may have held something private
  document.getElementById("tablePopupTitle").textContent = "";
  setTablePopupBody("");
  clearChroniclePrint();
  askForRolls();
}

function findChar(charId) {
  return (currentState?.characters || []).find(c => c.char_id === charId);
}

function findNpc(npcId) {
  return (currentState?.npcs || []).find(n => (n.npc_id || n.entity_id) === npcId);
}

// Two characters can share a name, so add the id when it's needed to tell them apart
function charLabel(c) {
  const twins = (currentState?.characters || []).filter(x => x.name === c.name).length > 1;
  return twins ? `${c.name} (${c.char_id})` : c.name;
}

function charPath(charId, tail = "") {
  return campaignPath(`/characters/${encodeURIComponent(charId)}${tail}`);
}

// Runs one save at a time, so a double tap can't buy or roll twice
async function runTableAction(work) {
  if (tableActionInFlight) return null;
  tableActionInFlight = true;
  document.getElementById("tablePopup").classList.add("busy");
  try {
    const res = await work();
    await refreshState(true);
    return res;
  } catch (e) {
    showToast(e.message, 5000);
    return null;
  } finally {
    tableActionInFlight = false;
    document.getElementById("tablePopup").classList.remove("busy");
  }
}

// Called after every sync. Forms are left alone so nobody loses what they're typing.
function refreshStage14(state) {
  renderDefeatBar();
  renderOpenOffers(state.offers || []);
  document.querySelectorAll("#chatFeed .inline-offer-card").forEach(fillOfferCard);
  if (tablePopup?.kind === "offer") renderOfferPopup();
  if (tablePopup?.kind === "save" && !findConcentrationCheck(tablePopup.charId, tablePopup.checkId)) closeTablePopup();
  else if (tablePopup?.kind === "roll" && !waitingRolls().some(r => r.roll_id === tablePopup.rollId)) closeTablePopup();
  else askForRolls();
  renderRollBar();
}

/* ---- My actions: what the hero on this device can do. The server works it out from their sheet. ---- */

let lastActionStart = ""; // the last sentence start put in the message box

async function openActions() {
  const chars = (currentState?.characters || []).filter(c => canPlay(c.char_id));
  if (!chars.length) return isPlayer() ? openPickHero() : showToast("Add a character on the Party tab first.", 3800);
  const me = chars.find(c => c.name === getActiveSpeaker());
  if (!me) {
    return openTablePopup("⚔ My actions", { kind: "actions" }, `
      <div class="popup-note">Who are you playing? This also sets the name beside the message box.</div>
      <div class="choice-grid">${chars.map(c =>
        `<button data-name="${escapeHtml(c.name)}" onclick="openActionsAs(this.dataset.name)">${escapeHtml(charLabel(c))}</button>`).join("")}</div>`);
  }
  const popup = { kind: "actions", tab: currentState.combat?.active ? "combat" : "general" };
  openTablePopup(`⚔ ${me.name}'s actions`, popup, `<div class="popup-note">Reading the character sheet...</div>`);
  try {
    popup.data = await apiFetch(charPath(me.char_id, "/actions"));
    if (tablePopup === popup) renderActions();
  } catch (e) {
    if (tablePopup === popup) setTablePopupBody(`<div class="popup-note">Couldn't load the actions: ${escapeHtml(e.message)}</div>`);
  }
}

function openActionsAs(name) {
  document.getElementById("speakerSelect").value = name;
  onSpeakerChange();
  openActions();
}

function setActionsTab(tab) {
  tablePopup.tab = tab;
  renderActions();
  document.getElementById("tablePopupBody").scrollTop = 0;
}

function renderActions() {
  const { data, tab } = tablePopup;
  const tabButton = (key, label) =>
    `<button class="${tab === key ? "active" : ""}" aria-pressed="${tab === key}" onclick="setActionsTab('${key}')">${label}</button>`;
  setTablePopupBody(`
    <div class="subtab-bar">${tabButton("general", "🧭 General")}${tabButton("combat", "⚔ Combat")}</div>
    ${data.warnings.map(w => `<div class="popup-warning">${escapeHtml(w)}</div>`).join("")}
    <div class="popup-note">Tap one to start your message, then finish the sentence and send it. Tap ⓘ to see what it does.</div>
    ${actionGroupsHtml(data[tab], data.char_id, "useAction")}`);
}

// Groups of things to tap. `use` is the function that gets the start of the sentence.
function actionGroupsHtml(groups, charId, use) {
  return groups.map(g => `
    <div class="popup-section">
      <h4>${escapeHtml(g.title)}</h4>
      ${g.note ? `<div class="popup-small">${escapeHtml(g.note)}</div>` : ""}
      <div class="action-grid">${g.options.map(o => `<div class="action-cell">
        <button class="action-option${o.used_up ? " used-up" : ""}" data-start="${escapeHtml(o.prompt)}" onclick="${use}(this.dataset.start)">
          <strong>${escapeHtml(o.label)}</strong>
          ${o.detail ? `<span>${escapeHtml(o.detail)}</span>` : ""}
          ${o.hint ? `<span class="action-hint">${escapeHtml(o.hint)}</span>` : ""}
        </button>
        ${o.about ? `<button class="action-info" ${aboutAttrs(o.about.kind, o.about.name, charId, true)} aria-label="What is ${escapeHtml(o.label)}?">ⓘ</button>` : ""}
      </div>`).join("")}</div>
    </div>`).join("");
}

// Changing your mind swaps the start. Anything you've written yourself is kept, and the new start goes after it.
function useAction(start) {
  let written = document.getElementById("chatInput").value;
  if (lastActionStart && written.trimEnd().endsWith(lastActionStart.trimEnd())) {
    written = written.trimEnd().slice(0, -lastActionStart.trimEnd().length);
  }
  written = written.trim();
  lastActionStart = start;
  closeTablePopup();
  switchView("chat");
  fillPrompt(written ? `${written} ${start}` : start);
  const input = document.getElementById("chatInput");
  input.setSelectionRange(input.value.length, input.value.length);
}

/* ---- What a spell, weapon or item is. The server looks it up, and never sends a curse or the DM's notes. ---- */

// Seen from above: where the caster stands (the dot) and what the spell or attack covers
const SHAPES = {
  single: ["One target", `<circle cx="8" cy="20" r="3"/><path d="M14 20h26" class="aim"/><circle cx="49" cy="20" r="6" class="hit"/>`],
  multi: ["Several targets", `<circle cx="8" cy="20" r="3"/><path d="M14 18 38 8M14 20h24M14 22l24 10" class="aim"/><circle cx="46" cy="7" r="4.5" class="hit"/><circle cx="49" cy="20" r="4.5" class="hit"/><circle cx="46" cy="33" r="4.5" class="hit"/>`],
  self: ["You", `<circle cx="30" cy="20" r="11" class="hit"/><circle cx="30" cy="20" r="3"/>`],
  cone: ["Cone", `<path d="M10 20 52 3v34z" class="hit"/><circle cx="7" cy="20" r="3"/>`],
  line: ["Straight line", `<path d="M12 16h44v8H12z" class="hit"/><circle cx="7" cy="20" r="3"/>`],
  sphere: ["Sphere", `<circle cx="32" cy="20" r="17" class="hit"/>`],
  cube: ["Cube", `<path d="M16 4h32v32H16z" class="hit"/>`],
  cylinder: ["Cylinder", `<path d="M18 9v22c0 7 28 7 28 0V9" class="hit"/><ellipse cx="32" cy="9" rx="14" ry="5" class="hit"/>`],
  wall: ["Wall", `<path d="M6 12h52v16H6zM6 20h52M23 12v8M41 12v8M14 20v8M32 20v8M50 20v8" class="hit"/>`],
  area: ["Area", `<path d="M12 12 30 4l22 9-4 18-20 6-18-9z" class="hit"/>`],
  object: ["Object or place", `<path d="M20 12 32 6l12 6v15l-12 7-12-7zM20 12l12 6 12-6M32 18v16" class="hit"/>`],
  summon: ["Helper", `<circle cx="32" cy="12" r="7" class="hit"/><path d="M18 36c0-18 28-18 28 0z" class="hit"/>`]
};

function aboutAttrs(kind, name, charId, fromActions = false) {
  return `data-kind="${kind}" data-name="${escapeHtml(name)}" data-char="${escapeHtml(charId)}"${fromActions ? ` data-back="1"` : ""} onclick="openAbout(this.dataset)"`;
}

async function openAbout({ kind, name, char: charId, back }) {
  const popup = { kind: "about", back: back ? tablePopup : null };
  const backButton = back ? `<button onclick="backToActions()">← Back to actions</button>` : "";
  openTablePopup(name, popup, `<div class="popup-note">Looking it up...</div>${backButton}`);
  try {
    const query = `${viewerQuery()}&kind=${encodeURIComponent(kind)}&name=${encodeURIComponent(name)}`;
    const about = await apiFetch(charPath(charId, `/describe${query}`));
    if (tablePopup !== popup) return;
    document.getElementById("tablePopupTitle").textContent = about.title;
    setTablePopupBody(aboutHtml(about, charId) + backButton);
  } catch (e) {
    if (tablePopup === popup) setTablePopupBody(`<div class="popup-note">Couldn't look that up: ${escapeHtml(e.message)}</div>${backButton}`);
  }
}

function backToActions() {
  const actions = tablePopup.back;
  if (actions.kind === "step") {
    openTablePopup(stepTitle(actions.step), actions, "");
    return renderStep();
  }
  openTablePopup(`⚔ ${actions.data.name}'s actions`, actions, "");
  renderActions();
}

function aboutHtml(a, charId) {
  const target = a.facts.find(([label]) => label === "Who it hits" || label === "Affects");
  const [shapeName, drawing] = SHAPES[a.shape] || SHAPES.object;
  const mine = findChar(charId)?.name === getActiveSpeaker();
  const isSpell = a.facts.some(([label]) => label === "Concentration"); // an attack or a scroll can be a spell too
  return `
    <div class="popup-note">${escapeHtml(a.type)}</div>
    ${target ? `<div class="about-shape">
      <svg viewBox="0 0 64 40" aria-hidden="true">${drawing}</svg>
      <div><strong>${shapeName}</strong><div>${escapeHtml(target[1])}</div></div>
    </div>` : ""}
    ${a.told ? `<div class="popup-section"><h4>What you were told</h4><div>${escapeHtml(a.told)}</div></div>` : ""}
    ${a.summary ? `<div>${escapeHtml(a.summary)}</div>` : ""}
    ${a.facts.length ? `<dl class="about-facts">${a.facts.filter(f => f !== target).map(([label, value]) =>
      `<div><dt>${escapeHtml(label)}</dt><dd>${escapeHtml(value)}</dd></div>`).join("")}</dl>` : ""}
    ${a.text.length ? `<details class="about-rules" ${isSpell || a.text.join("").length > 500 ? "" : "open"}><summary>More rules</summary>
      ${a.text.map(t => `<p>${escapeHtml(t)}</p>`).join("")}</details>` : ""}
    ${a.note ? `<div class="popup-note">${escapeHtml(a.note)}</div>` : ""}
    ${mine && a.note.includes("DM") ? `<button data-start="${escapeHtml(`I take a closer look at my ${a.entry}. What do I know about it?`)}" onclick="askAboutThis(this.dataset.start)">💬 Ask the DM about it</button>` : ""}
    ${a.source ? `<div class="popup-small">${escapeHtml(a.source)}</div>` : ""}`;
}

function askAboutThis(start) {
  closeCharacterSheet();
  useAction(start);
}

/* ---- Conditions ---- */

async function loadConditionRules() {
  if (!conditionRules) conditionRules = await apiFetch("/rules/conditions");
  return conditionRules.conditions;
}

function condBadges(c) {
  return (c.conditions || []).map(x =>
    `<button class="badge cond tap" data-cond="${escapeHtml(x)}" data-char="${escapeHtml(c.char_id)}" onclick="event.stopPropagation(); openCondition(this.dataset.cond, this.dataset.char)">${escapeHtml(x)}</button>`
  ).join(" ");
}

// "Exhaustion 2", "poisoned (1 hour)" and "Paralysed" all find their rule
function matchCondition(rules, name) {
  const words = String(name).toLowerCase().replace(/paralysed/g, "paralyzed").match(/[a-z]+/g) || [];
  return Object.keys(rules).find(k => words.includes(k.toLowerCase()));
}

async function openCondition(name, charId) {
  let rules;
  try {
    rules = await loadConditionRules();
  } catch (e) {
    return showToast(`Couldn't load the rules: ${e.message}`, 4000);
  }
  const key = matchCondition(rules, name);
  const c = findChar(charId);
  const active = (c?.conditions || []).includes(name);
  const text = key
    ? `<ul class="rule-list">${rules[key].map(r => `<li>${escapeHtml(r)}</li>`).join("")}</ul>`
    : `<div class="popup-note">This isn't one of the standard conditions, so ask the DM what it does.</div>`;
  openTablePopup(name, { kind: "condition" }, `
    ${text}
    ${c && !tvMode ? `<button class="${active ? "" : "primary"}" data-cond="${escapeHtml(name)}" data-char="${escapeHtml(charId)}" onclick="setCondition(this.dataset.char, this.dataset.cond, ${!active})">${active ? "Remove from" : "Add to"} ${escapeHtml(charLabel(c))}</button>` : ""}
    <div class="popup-small">${escapeHtml(conditionRules.attribution)}</div>
  `);
}

async function openConditionList(charId) {
  try {
    const rules = await loadConditionRules();
    openTablePopup("Conditions", { kind: "condition" }, `
      <div class="popup-note">Tap one to read its rules, then add it.</div>
      <div class="choice-grid">${Object.keys(rules).map(k =>
        `<button data-cond="${escapeHtml(k)}" data-char="${escapeHtml(charId)}" onclick="openCondition(this.dataset.cond, this.dataset.char)">${escapeHtml(k)}</button>`).join("")}</div>
    `);
  } catch (e) {
    showToast(`Couldn't load the rules: ${e.message}`, 4000);
  }
}

async function setCondition(charId, name, add) {
  const res = await runTableAction(() => apiFetch(charPath(charId), "PATCH", add ? { add_conditions: [name] } : { remove_conditions: [name] }));
  if (res) closeTablePopup();
}

/* ---- Concentration ---- */

function findConcentrationCheck(charId, checkId) {
  return (findChar(charId)?.concentration_checks || []).find(k => k.check_id === checkId);
}

function concentrationBadges(c) {
  if (tvMode) return c.concentration ? `<span class="badge conc">🧠 ${escapeHtml(c.concentration.spell)}</span>` : "";
  const id = escapeHtml(c.char_id);
  const spell = c.concentration
    ? `<button class="badge conc tap" data-char="${id}" onclick="event.stopPropagation(); openConcentration(this.dataset.char)">🧠 ${escapeHtml(c.concentration.spell)}</button>` : "";
  const checks = c.concentration_checks || [];
  const save = checks.length
    ? `<button class="badge cond tap" data-char="${id}" onclick="event.stopPropagation(); openConcentrationSave(this.dataset.char)">⚠ CON save DC ${Number(checks[0].dc)}${checks.length > 1 ? ` (+${checks.length - 1} more)` : ""}</button>` : "";
  return [spell, save].filter(Boolean).join(" ");
}

function openConcentration(charId) {
  const c = findChar(charId);
  if (!c) return;
  const id = escapeHtml(charId);
  const spells = [...new Set([...(c.spells_prepared || []), ...(c.spells_known || []), ...(c.cantrips || [])])];
  const sources = [...new Set([...(c.inventory || []), ...(c.features_traits || [])])];
  openTablePopup(`🧠 ${c.name}'s concentration`, { kind: "concentration" }, `
    ${c.concentration ? `
      <div>Concentrating on <strong>${escapeHtml(c.concentration.spell)}</strong>.</div>
      <button data-char="${id}" onclick="sendConcentration(this.dataset.char, { action: 'end' })">End concentration</button>` : ""}
    <div class="field">
      <label for="concSpell">${c.concentration ? "Switch to another spell" : "Which spell?"}</label>
      <select id="concSpell" onchange="showConcentrationSource()">
        ${spells.map(s => `<option value="${escapeHtml(s)}">${escapeHtml(s)}</option>`).join("")}
        <option value="">Another spell, from an item or feature</option>
      </select>
    </div>
    <div id="concOther" class="field-stack" ${spells.length ? "hidden" : ""}>
      <div class="field">
        <label for="concOtherSpell">Spell name</label>
        <input id="concOtherSpell" autocomplete="off" />
      </div>
      <div class="field">
        <label for="concSource">What lets ${escapeHtml(c.name)} cast it?</label>
        <select id="concSource">
          <option value="">Choose from the sheet</option>
          ${sources.map(s => `<option value="${escapeHtml(s)}">${escapeHtml(s)}</option>`).join("")}
        </select>
      </div>
    </div>
    <button class="primary" data-char="${id}" onclick="startConcentration(this.dataset.char)">Start concentrating</button>
    <div class="popup-note">You can only concentrate on one spell at a time. If a spell or item is missing here, add it with Edit Sheet.</div>
  `);
}

function showConcentrationSource() {
  document.getElementById("concOther").hidden = !!document.getElementById("concSpell").value;
}

function startConcentration(charId) {
  const known = document.getElementById("concSpell").value;
  if (known) return sendConcentration(charId, { action: "start", spell: known });
  const spell = document.getElementById("concOtherSpell").value.trim();
  const source = document.getElementById("concSource").value;
  if (!spell || !source) return showToast("Enter the spell, and choose what lets them cast it.", 4500);
  sendConcentration(charId, { action: "start", spell, granted_by: source });
}

async function sendConcentration(charId, body) {
  const res = await runTableAction(() => apiFetch(charPath(charId, "/concentration"), "POST", body));
  if (!res) return;
  if (body.check_id) seenConcentrationChecks.add(body.check_id);
  closeTablePopup();
  showToast((res.changes || []).join(" • ") || "Updated.", 4500);
}

// Pops up on the device playing that character, or on a shared device set to "Party"
function maybeAskConcentrationSave() {
  if (tvMode || tablePopup || tourHolds()) return;
  for (const c of currentState?.characters || []) {
    if (!rollsAreMine(c.char_id, c.name)) continue;
    const check = (c.concentration_checks || []).find(k => !seenConcentrationChecks.has(k.check_id));
    if (check) return openConcentrationSave(c.char_id, check.check_id);
  }
}

function openConcentrationSave(charId, checkId = "") {
  const c = findChar(charId);
  const checks = c?.concentration_checks || [];
  const check = checks.find(k => k.check_id === checkId) || checks[0];
  if (!check) return;
  openTablePopup(`⚠ ${c.name}: keep concentrating?`, { kind: "save", charId, checkId: check.check_id, keepOpen: true }, `
    <div class="save-dc"><span>CON save</span><strong>DC ${Number(check.dc)}</strong></div>
    <div>${escapeHtml(c.name)} took <strong>${Number(check.damage)}</strong> damage while concentrating on <strong>${escapeHtml(check.spell)}</strong>.</div>
    ${checks.length > 1 ? `<div class="popup-note">${checks.length} saves are waiting, one for each hit. If several were really the same hit, skip the extras.</div>` : ""}
    <div class="field">
      <div>🎲 Roll <strong>1x D20</strong>, then ${bonusText(check.save_bonus)}.</div>
      <label for="concTotal">Your total</label>
      <div class="row-wrap">
        <input id="concTotal" type="number" inputmode="numeric" style="width:110px;" />
        <button onclick="rollConcentrationSave(${Number(check.save_bonus)})">🎲 Roll for me</button>
      </div>
    </div>
    <div id="concRollNote" class="popup-note"></div>
    <div class="row-wrap">
      <button class="primary" onclick="submitConcentrationSave()">Settle save</button>
      <button onclick="sendConcentration(tablePopup.charId, { action: 'dismiss', check_id: tablePopup.checkId })">Skip, no save needed</button>
    </div>
  `);
}

// The bonus on a roll, in words: "add 3" or "take away 1"
function bonusText(bonus) {
  const n = Number(bonus) || 0;
  return n < 0 ? `take away ${-n}` : `add ${n}`;
}

function rollConcentrationSave(bonus) {
  const roll = Math.floor(Math.random() * 20) + 1;
  document.getElementById("concTotal").value = roll + bonus;
  document.getElementById("concRollNote").textContent = `Rolled ${roll} on the d20, ${fmtSigned(bonus)} = ${roll + bonus}`;
}

function submitConcentrationSave() {
  const total = parseInt(document.getElementById("concTotal").value, 10);
  if (Number.isNaN(total)) return showToast("Enter your save total first.");
  sendConcentration(tablePopup.charId, { action: "save", save_total: total, check_id: tablePopup.checkId });
}

/* ---- Rolls the DM asks for ---- */

let laterRolls = new Set(); // ones this player has closed or already answered. Anything else still waiting keeps asking.
let rollsToSend = null; // { speaker, whisper } when this device has results to send as soon as the DM is free
let rollsOnTheirWay = ""; // "public" or "whisper" while a message is with the DM, because it takes the results that are in with it

function askForRolls() {
  maybeAskConcentrationSave();
  if (tvMode || tablePopup || tourHolds() || currentState?.campaign?.archived) return;
  if (maybeShowDefeat()) return;
  const next = myRolls().find(r => !laterRolls.has(r.roll_id));
  if (next) openRoll(next.roll_id);
}

function waitingRolls() {
  return (currentState?.roll_requests || []).filter(r => r.status === "waiting");
}

// A shared device set to "Party" rolls for everyone
function myRolls() {
  return waitingRolls().filter(r => rollsAreMine(r.char_id, r.char_name));
}

function rollDiceText(r) {
  return r.dice.map(d => `${d.count}x D${d.sides}`).join(" and ");
}

function rollSides(r) {
  return r.dice.flatMap(d => Array(d.count).fill(d.sides));
}

function openRoll(rollId) {
  const r = waitingRolls().find(x => x.roll_id === rollId);
  if (!r) return showToast("That roll isn't needed any more.");
  const keep = r.mode ? ` and keep the ${r.mode === "adv" ? "higher" : "lower"}` : "";
  openTablePopup(`🎲 ${r.char_name}: ${r.label}`, { kind: "roll", rollId, roll: r, keepOpen: true }, `
    ${r.visible_to.length ? `<div><span class="badge whisper">🤫 Private: only you and the DM</span></div>` : ""}
    <div class="roll-ask">Roll <strong>${rollDiceText(r)}</strong>${keep}</div>
    <div class="popup-note">Type what ${rollSides(r).length > 1 ? "each die" : "your die"} landed on, or let the app roll.${r.bonus ? ` The app will ${bonusText(r.bonus)} for you.` : ""}</div>
    <div class="row-wrap">${rollSides(r).map((sides, i) => `
      <label class="die-box">D${sides}<input class="roll-die" type="number" inputmode="numeric" min="1" max="${sides}" aria-label="Die ${i + 1}, a D${sides}" oninput="previewRoll()" /></label>`).join("")}</div>
    <button onclick="rollForMe()">🎲 Roll digital dice for me</button>
    <div class="field">
      <label for="rollExtra">Anything extra, such as Bless or Guidance (optional)</label>
      <input id="rollExtra" type="number" min="-100" max="100" placeholder="0" oninput="previewRoll()" />
    </div>
    <div class="save-dc"><span id="rollSum">Your total</span><strong id="rollTotal">–</strong></div>
    <div class="row-wrap">
      <button class="primary" onclick="submitRoll()">Send my roll</button>
      <button onclick="skipRoll()">Skip, not needed</button>
    </div>
  `);
}

function rollForMe() {
  document.querySelectorAll(".roll-die").forEach(el => { el.value = Math.floor(Math.random() * Number(el.max)) + 1; });
  previewRoll();
}

// What's typed in, or null while a die is missing or impossible
function readRoll() {
  const boxes = [...document.querySelectorAll(".roll-die")];
  const faces = boxes.map(el => Number(el.value));
  const extra = Number(document.getElementById("rollExtra").value || 0);
  if (!faces.every((n, i) => Number.isInteger(n) && n >= 1 && n <= Number(boxes[i].max))) return null;
  return Number.isInteger(extra) && Math.abs(extra) <= 100 ? { faces, extra } : null;
}

function previewRoll() {
  const { roll } = tablePopup;
  const typed = readRoll();
  const boxes = [...document.querySelectorAll(".die-box")];
  let kept = 0;
  if (typed) kept = roll.mode ? Math[roll.mode === "adv" ? "max" : "min"](...typed.faces) : typed.faces.reduce((a, b) => a + b, 0);
  const keptAt = typed && roll.mode ? typed.faces.indexOf(kept) : -1;
  boxes.forEach((el, i) => el.classList.toggle("dropped", keptAt >= 0 && i !== keptAt));
  const added = typed ? [roll.bonus, typed.extra].filter(Boolean).map(n => ` ${n < 0 ? "−" : "+"} ${Math.abs(n)}`).join("") : "";
  document.getElementById("rollSum").textContent = added ? `${kept}${added}` : "Your total";
  document.getElementById("rollTotal").textContent = typed ? kept + roll.bonus + typed.extra : "–";
}

function submitRoll() {
  const typed = readRoll();
  if (!typed) return showToast("Enter a number each die can land on first.");
  return settleRoll("", typed);
}

function skipRoll() {
  return settleRoll("/skip", {});
}

async function settleRoll(tail, body) {
  const { rollId, roll } = tablePopup;
  const speaker = getActiveSpeaker();
  const res = await runTableAction(() => apiFetch(
    campaignPath(`/rolls/${encodeURIComponent(rollId)}${tail}?viewer=${encodeURIComponent(speaker)}`), "POST", body));
  if (res) laterRolls.add(rollId);
  if (!res || speaker !== getActiveSpeaker()) return;
  if (tablePopup?.rollId === rollId) closeTablePopup();
  if (res.waiting_for.length) return showToast(`${tail ? "Skipped." : "Saved."} Waiting for ${res.waiting_for.join(", ")} to roll.`, 4500);
  if (res.ready) sendRollResults(roll.visible_to.length > 0);
}

function sendRollResults(whisper) {
  rollsToSend = { speaker: getActiveSpeaker(), whisper };
  sendRollsWhenFree();
  renderRollBar();
}

function sendRollsWhenFree() {
  if (!rollsToSend || remoteDmBusy || localTurnInFlight) return;
  const { speaker, whisper } = rollsToSend;
  rollsToSend = null;
  renderRollBar();
  const ready = (currentState?.roll_requests || []).some(r => r.status === "ready" && (r.visible_to.length > 0) === whisper);
  if (ready && speaker === getActiveSpeaker()) sendChat("🎲 Sending the dice results...", speaker, whisper, true);
}

function renderRollBar() {
  const bar = document.getElementById("rollBar");
  if (tvMode || !bar) return;
  const mine = myRolls();
  const theirs = waitingRolls().filter(r => !mine.includes(r));
  // A hero you're allowed to play, but aren't speaking as. Their player may be here, so it's offered without a pop-up.
  const spare = theirs.filter(r => canPlay(r.char_id) && heroControl(findChar(r.char_id)) !== "other");
  const others = [...new Set(theirs.map(r => r.char_name))];
  // Gone from the bar as soon as they're sent, or waiting their turn to be. If sending fails, they come back.
  const going = secret => remoteDmBusy || rollsOnTheirWay === (secret ? "whisper" : "public") || rollsToSend?.whisper === secret;
  const ready = secret => going(secret) ? 0 : (currentState?.roll_requests || []).filter(r => r.status === "ready" && (r.visible_to.length > 0) === secret).length;
  const send = (n, secret) => n ? `<button class="${secret ? "whisper-active" : "primary"}" onclick="sendRollResults(${secret})">${secret ? "🤫 " : ""}Send ${n} dice result${n === 1 ? "" : "s"} to the DM</button>` : "";
  bar.innerHTML = mine.map(r => `
    <button class="${r.visible_to.length ? "whisper-active" : "gold"}" data-roll="${escapeHtml(r.roll_id)}" onclick="openRoll(this.dataset.roll)">🎲 ${escapeHtml(r.char_name)}: ${escapeHtml(r.label)}, ${rollDiceText(r)}</button>`).join("")
    + (others.length ? `<span class="meta-line" style="white-space:normal;">Waiting for ${escapeHtml(others.join(", "))} to roll</span>` : "")
    + spare.map(r => `<button class="sm" data-roll="${escapeHtml(r.roll_id)}" onclick="openRoll(this.dataset.roll)">🎲 Roll for ${escapeHtml(r.char_name)}: ${escapeHtml(r.label)}</button>`).join("")
    + send(ready(false), false) + send(ready(true), true);
}

/* ---- HP ---- */

async function promptHp(charId) {
  const val = prompt("Damage or healing, as one hit (e.g. -12 for damage, +8 for healing):", "-");
  const delta = parseInt(val, 10);
  if (delta) await nudgeChar(charId, { hp_delta: delta });
}

async function promptTempHp(charId) {
  const amount = parseInt(prompt("Temporary HP gained. It doesn't stack, so the higher amount is kept:", ""), 10);
  if (amount > 0) await nudgeChar(charId, { grant_temp_hp: amount });
}

function hitDiceText(c) {
  return (c.hit_dice_pools || []).map(p => `${p.current}/${p.max} d${p.die}`).join(", ") || c.hit_dice || `${c.level || 1}d8`;
}

/* ---- Rests ---- */

async function takeLongRest(charId) {
  const c = findChar(charId);
  if (!c || !confirm(`Finish a long rest for ${charLabel(c)}? This restores HP, spell slots and half their hit dice.`)) return;
  const res = await runTableAction(() => apiFetch(charPath(charId, "/rest/long"), "POST", {}));
  if (res) showToast((res.changes || []).join(" • ") || "Already fully rested.", 5000);
}

async function openShortRest(charId) {
  let o;
  try {
    o = await apiFetch(charPath(charId, "/rest"));
  } catch (e) {
    return showToast(`Couldn't open the rest: ${e.message}`, 4500);
  }
  const pools = o.hit_dice_pools.filter(p => p.current > 0);
  const rec = o.slot_recovery;
  const missing = Object.entries(rec?.slots_missing || {});

  let dice = `<div class="popup-note">No hit dice left. A long rest brings some back.</div>`;
  if (o.hp >= o.max_hp) dice = `<div class="popup-note">Already at full HP, so there's no need to spend hit dice.</div>`;
  else if (pools.length) dice = `
    <div class="row-wrap">
      <div class="field"><label for="restDie">Die</label>
        <select id="restDie" onchange="fillRestCounts()">${pools.map(p => `<option value="${p.die}">d${p.die} (${p.current} of ${p.max} left)</option>`).join("")}</select></div>
      <div class="field"><label for="restCount">How many?</label><select id="restCount" onchange="renderRestRolls()"></select></div>
    </div>
    <div id="restDice"></div>
    <div id="restRolls" class="row-wrap"></div>
    <div id="restPreview" class="popup-note"></div>`;

  let recovery = "";
  if (rec && !rec.available) recovery = `<div class="popup-note">${escapeHtml(rec.name)} is already used until the next long rest.</div>`;
  else if (rec && missing.length) recovery = `
    <div class="popup-note">Restore spent slots worth up to ${rec.slot_levels_total} level${rec.slot_levels_total === 1 ? "" : "s"} in total, once per long rest.</div>
    <div class="row-wrap">${missing.map(([lvl, n]) => `
      <div class="field"><label for="restSlot${escapeHtml(lvl)}">Level ${escapeHtml(lvl)}</label>
        <select class="rest-slot" id="restSlot${escapeHtml(lvl)}" data-level="${escapeHtml(lvl)}">${Array.from({ length: n + 1 }, (_, i) => `<option>${i}</option>`).join("")}</select></div>`).join("")}</div>`;
  else if (rec) recovery = `<div class="popup-note">${escapeHtml(rec.name)}: no spent slots to restore.</div>`;

  openTablePopup(`🔥 Short rest: ${o.name}`, { kind: "rest", charId, options: o }, `
    <div class="popup-section"><h4>Hit dice (HP ${o.hp}/${o.max_hp})</h4>${dice}</div>
    ${rec ? `<div class="popup-section"><h4>${escapeHtml(rec.name)}</h4>${recovery}</div>` : ""}
    ${o.features_refreshed.length ? `<div class="popup-section"><h4>Also refreshed</h4><div>${o.features_refreshed.map(escapeHtml).join(", ")}</div></div>` : ""}
    <button class="primary" onclick="submitShortRest()">Finish short rest</button>
  `);
  fillRestCounts();
}

function fillRestCounts() {
  const dieSel = document.getElementById("restDie");
  if (!dieSel) return;
  const pool = tablePopup.options.hit_dice_pools.find(p => p.die === Number(dieSel.value));
  document.getElementById("restCount").innerHTML = Array.from({ length: pool.current + 1 }, (_, i) => `<option>${i}</option>`).join("");
  renderRestRolls();
}

function renderRestRolls() {
  const count = Number(document.getElementById("restCount").value);
  const die = Number(document.getElementById("restDie").value);
  document.getElementById("restDice").innerHTML = count
    ? `🎲 Roll <strong>${count}x D${die}</strong>` : "";
  document.getElementById("restRolls").innerHTML = Array.from({ length: count }, (_, i) =>
    `<input class="rest-roll" type="number" inputmode="numeric" min="1" max="${die}" aria-label="Roll ${i + 1}" placeholder="d${die}" oninput="previewRest()" />`
  ).join("") + (count ? `<button onclick="rollRestDice()">🎲 Roll for me</button>` : "");
  previewRest();
}

function rollRestDice() {
  const die = Number(document.getElementById("restDie").value);
  document.querySelectorAll(".rest-roll").forEach(el => { el.value = Math.floor(Math.random() * die) + 1; });
  previewRest();
}

function previewRest() {
  const { con_mod: con, hp, max_hp: max } = tablePopup.options;
  const boxes = [...document.querySelectorAll(".rest-roll")];
  const healed = boxes.reduce((sum, el) => sum + (el.value ? Math.max(0, Number(el.value) + con) : 0), 0);
  document.getElementById("restPreview").textContent = boxes.length
    ? `Enter what each die shows. CON (${fmtSigned(con)} each) is added for you. HP ${hp} → ${Math.min(max, hp + healed)}`
    : "Choose how many hit dice to spend.";
}

async function submitShortRest() {
  const boxes = [...document.querySelectorAll(".rest-roll")];
  if (boxes.some(el => !el.value)) return showToast("Enter a roll for each hit die first.");
  const { charId } = tablePopup;
  const body = {
    hit_dice_rolls: boxes.map(el => Number(el.value)),
    recover_slots: [...document.querySelectorAll(".rest-slot")].flatMap(el => Array(Number(el.value)).fill(Number(el.dataset.level)))
  };
  if (boxes.length) body.die = Number(document.getElementById("restDie").value);
  const res = await runTableAction(() => apiFetch(charPath(charId, "/rest/short"), "POST", body));
  if (!res) return;
  closeTablePopup();
  showToast((res.changes || []).join(" • ") || "Short rest finished.", 5000);
}

/* ---- Level-Up ---- */

const ABILITIES = ["STR", "DEX", "CON", "INT", "WIS", "CHA"];

async function openLevelUp(charId, className = "") {
  let p;
  try {
    p = await apiFetch(charPath(charId, `/level-up?class_name=${encodeURIComponent(className)}`));
  } catch (e) {
    return showToast(e.message, 5000);
  }
  const c = findChar(charId);
  if (!c) return;
  const title = `⬆ ${p.name}: level ${p.new_level}`;

  if (!p.available) {
    return openTablePopup(title, { kind: "level", charId }, `
      <div>${escapeHtml(p.name)} has <strong>${p.xp}</strong> XP and needs <strong>${p.xp_needed}</strong> for level ${p.new_level}.</div>
      <div class="popup-note admin-only">If your table levels up at story milestones instead, you can allow it now.</div>
      <button class="admin-only" onclick="allowMilestone()">Allow a milestone level</button>
    `);
  }

  const slotText = Object.entries(p.spell_slots.after).map(([l, s]) => `L${escapeHtml(l)}: ${s.max}`).join(", ");
  const slotsChanged = JSON.stringify(p.spell_slots.before) !== JSON.stringify(p.spell_slots.after);
  const prof = p.proficiency_bonus;
  const abilityOptions = first => `<option value="">${first}</option>` + ABILITIES.map(a => `<option value="${a}">${a} (${Number(c.abilities?.[a] ?? 10)})</option>`).join("");

  openTablePopup(title, { kind: "level", charId, plan: p }, `
    ${p.class_options.length ? `
      <div class="field"><label for="lvlClass">Class to level</label>
        <select id="lvlClass" onchange="openLevelUp(tablePopup.charId, this.value)">${p.class_options.map(n => `<option ${n === p.class_name ? "selected" : ""}>${escapeHtml(n)}</option>`).join("")}</select></div>` : ""}
    ${p.notes.map(n => `<div class="popup-note">${escapeHtml(n)}</div>`).join("")}

    <div class="popup-section"><h4>Done for you</h4>
      <div>${escapeHtml(p.class_name)} level ${p.class_level}${prof.after !== prof.before ? `. Proficiency bonus ${fmtSigned(prof.after)}` : ""}${slotsChanged ? `. Spell slots ${slotText}` : ""}.</div></div>

    <div class="popup-section"><h4>Hit points</h4>
      <div class="field"><div>🎲 Roll <strong>1x D${p.hit_die}</strong>, or leave this empty for the average (${p.average_hp_roll}).</div>
        <label for="lvlHp">Your roll</label>
        <div class="row-wrap"><input id="lvlHp" type="number" inputmode="numeric" min="1" max="${p.hit_die}" style="width:110px;" />
          <button onclick="document.getElementById('lvlHp').value = Math.floor(Math.random() * ${p.hit_die}) + 1">🎲 Roll for me</button></div></div>
      <div class="popup-note">CON (${fmtSigned(p.con_mod)}) is added for you.</div></div>

    ${p.ability_score_improvement ? `
      <div class="popup-section"><h4>Ability scores or a feat</h4>
        <div class="popup-note">Raise two abilities by 1, or pick the same one twice for +2. Or choose a feat instead.</div>
        <div class="row-wrap"><select id="lvlAb1" aria-label="First ability">${abilityOptions("+1 to...")}</select><select id="lvlAb2" aria-label="Second ability">${abilityOptions("+1 to...")}</select></div>
        <div class="field"><label for="lvlFeat">Feat instead</label>
          ${levelSelectOrType("lvlFeat", "No feat", p.choices.feats.map(f => f.name), "showFeatNote()")}
          <div id="lvlFeatNote" class="popup-note"></div></div></div>` : ""}

    ${p.choose_subclass ? `
      <div class="popup-section"><h4>Subclass</h4>
        <div class="field"><label for="lvlSubclass">Choose one</label>
          ${levelSelectOrType("lvlSubclass", "Choose...", p.choices.subclass_options, "reloadLevelChoices()")}</div></div>` : ""}

    <div class="popup-section"><h4>New features and spells</h4>
      <div id="lvlChoices" class="field-stack">${levelChoicesHtml(p.choices)}</div>
      <details id="lvlTyped" ${p.choices.listed ? "" : "open"}><summary>Add something that isn't listed</summary>
        <div class="field-stack">
          <div class="field"><label for="lvlFeatures">Other features, one per line</label><textarea id="lvlFeatures" rows="2"></textarea></div>
          <div class="field"><label for="lvlSpells">Other spells, one per line</label><textarea id="lvlSpells" rows="2"></textarea></div>
          <div class="field"><label for="lvlCantrips">Other cantrips, one per line</label><textarea id="lvlCantrips" rows="1"></textarea></div></div></details>
      <button id="btnLvlRules" class="gold" onclick="lookUpLevelRules()">📖 Look up what this level gives</button>
      <div id="lvlRules" class="msg-body"></div></div>

    <button class="primary" onclick="submitLevelUp()">Level up to ${p.new_level}</button>
  `);
}

/* The dropdowns. The server decides how many there are and what's in them. */

const TYPE_IT = "__type__";

// A dropdown whose last option opens a box for typing something that isn't in it. Read it with levelPick.
function levelSelectOrType(id, first, names, onPick) {
  return `<select id="${id}" onchange="showLevelTypeBox('${id}'); ${onPick}"><option value="">${first}</option>
      ${names.map(n => `<option>${escapeHtml(n)}</option>`).join("")}<option value="${TYPE_IT}">Something else (type it)</option></select>
    <input id="${id}Typed" aria-label="Type it here" placeholder="Type its name" onchange="${onPick}" hidden />`;
}

function showLevelTypeBox(id) {
  document.getElementById(`${id}Typed`).hidden = document.getElementById(id).value !== TYPE_IT;
}

function levelPick(id) {
  const picked = fieldValue(id);
  return picked === TYPE_IT ? fieldValue(`${id}Typed`) : picked;
}

function showFeatNote() {
  const feat = tablePopup.plan.choices.feats.find(f => f.name === levelPick("lvlFeat"));
  document.getElementById("lvlFeatNote").textContent = !feat ? ""
    : feat.raises.length ? `This feat also gives +1 to ${feat.raises.length === ABILITIES.length ? "any one ability" : feat.raises.join(" or ")}. Pick it in the first ability box above.`
    : "This feat doesn't raise an ability, so leave the ability boxes empty.";
}

const levelOptionValue = o => o.value || o.name;

function levelOptionsHtml(group) {
  const option = o => `<option value="${escapeHtml(levelOptionValue(o))}">${escapeHtml(o.name)}${o.note ? ` (${escapeHtml(o.note)})` : ""}</option>`;
  const spellLevels = [...new Set(group.options.map(o => o.level))].filter(l => l !== undefined);
  if (spellLevels.length < 2) return group.options.map(option).join("");
  return spellLevels.map(l => `<optgroup label="${l ? `Level ${l}` : "Cantrips"}">${group.options.filter(o => o.level === l).map(option).join("")}</optgroup>`).join("");
}

function levelChoicesHtml(choices) {
  const gained = [...choices.automatic, ...choices.automatic_cantrips.map(s => `${s} (cantrip)`), ...choices.automatic_spells.map(s => `${s} (spell)`)];
  const box = (g, i) => `
    <select data-group="${escapeHtml(g.key)}" aria-label="${escapeHtml(g.label)}, ${i + 1} of ${g.count}" onchange="levelChoiceChanged()">
      <option value="">${g.count > 1 ? `Choice ${i + 1} of ${g.count}` : "Choose..."}</option>${levelOptionsHtml(g)}</select>
    <div class="popup-note" hidden></div>`;
  return `
    ${choices.notes.map(n => `<div class="popup-note">${escapeHtml(n)}</div>`).join("")}
    ${gained.length ? `<div><strong>You gain these, added for you:</strong> ${gained.map(escapeHtml).join(", ")}.</div>` : ""}
    ${choices.groups.map(g => `${g.forget ? `
      <div class="field"><label for="lvlForget">Swap a spell you know (optional)</label>
        <select id="lvlForget" onchange="levelChoiceChanged()"><option value="">Keep them all</option>
          ${g.forget.map(f => `<option value="${escapeHtml(f.name)}">Forget ${escapeHtml(f.name)}</option>`).join("")}</select></div>` : ""}
      <div class="field level-choice" data-choice="${escapeHtml(g.key)}" ${g.when || g.forget ? "hidden" : ""}>
        <strong>${escapeHtml(g.label)}</strong>
        ${g.note ? `<div class="popup-note">${escapeHtml(g.note)}</div>` : ""}
        ${Array.from({ length: g.count }, (_, i) => box(g, i)).join("")}</div>`).join("")}
    ${choices.listed && !gained.length && !choices.groups.length ? `<div>This level has no new features or spells to choose.</div>` : ""}`;
}

const levelChoiceBoxes = () => [...document.querySelectorAll("#lvlChoices select[data-group]")].filter(s => !s.closest(".level-choice").hidden);

// [{ group, option }] for every dropdown with something chosen
function levelChosen() {
  const { groups } = tablePopup.plan.choices;
  return levelChoiceBoxes().filter(s => s.value).map(s => {
    const group = groups.find(g => g.key === s.dataset.group);
    return { group, option: group.options.find(o => levelOptionValue(o) === s.value) };
  });
}

// Explains each choice, and stops the same thing being picked twice
function levelChoiceChanged() {
  const { groups } = tablePopup.plan.choices;
  const all = [...document.querySelectorAll("#lvlChoices select[data-group]")];
  groups.filter(g => g.when).forEach(g => {
    document.querySelector(`#lvlChoices [data-choice="${g.key}"]`).hidden = !all.some(s => s.value === g.when);
  });
  const swap = groups.find(g => g.forget);
  const forgotten = swap?.forget.find(f => f.name === fieldValue("lvlForget"));
  if (swap) document.querySelector('#lvlChoices [data-choice="swap"]').hidden = !forgotten;
  const boxes = levelChoiceBoxes();
  boxes.forEach(s => {
    const taken = new Set(boxes.filter(x => x !== s && x.value).map(x => x.value));
    // Some fighters and rogues can only take a spell from outside their schools in place of another one from outside
    const barred = new Set(s.dataset.group === "swap" && !forgotten.outside ? swap.options.filter(o => o.outside).map(levelOptionValue) : []);
    if (barred.has(s.value)) s.value = "";
    [...s.options].forEach(o => { o.disabled = taken.has(o.value) || barred.has(o.value); });
    const hint = groups.find(g => g.key === s.dataset.group).options.find(o => levelOptionValue(o) === s.value)?.hint || "";
    s.nextElementSibling.textContent = hint;
    s.nextElementSibling.hidden = !hint;
  });
}

// A subclass changes what the level gives. Anything already chosen that still fits is kept.
async function reloadLevelChoices() {
  const popup = tablePopup;
  const subclass = levelPick("lvlSubclass");
  popup.wantedSubclass = subclass;
  let p;
  try {
    p = await apiFetch(charPath(popup.charId, `/level-up?class_name=${encodeURIComponent(popup.plan.class_options.length ? popup.plan.class_name : "")}&subclass=${encodeURIComponent(subclass)}`));
  } catch (e) {
    return showToast(e.message, 5000);
  }
  if (tablePopup !== popup || popup.wantedSubclass !== subclass) return; // closed, or changed again while it was loading
  const forget = fieldValue("lvlForget");
  const before = {};
  levelChoiceBoxes().filter(s => s.value).forEach(s => (before[s.dataset.group] ||= []).push(s.value));
  popup.plan = p;
  document.getElementById("lvlChoices").innerHTML = levelChoicesHtml(p.choices);
  document.querySelectorAll("#lvlChoices select[data-group]").forEach(s => {
    const kept = (before[s.dataset.group] || []).shift();
    if (kept && [...s.options].some(o => o.value === kept)) s.value = kept;
  });
  const forgetBox = document.getElementById("lvlForget");
  if (forgetBox && [...forgetBox.options].some(o => o.value === forget)) forgetBox.value = forget;
  levelChoiceChanged();
}

async function allowMilestone() {
  const { charId } = tablePopup;
  const res = await runTableAction(() => apiFetch(charPath(charId, "/milestone"), "POST", {}));
  if (res) await openLevelUp(charId);
}

async function lookUpLevelRules() {
  const popup = tablePopup;
  const btn = document.getElementById("btnLvlRules");
  const sub = levelPick("lvlSubclass") || findChar(popup.charId)?.subclass || "";
  btn.disabled = true;
  btn.textContent = "Reading the Player's Handbook...";
  let html;
  try {
    const p = await apiFetch(charPath(popup.charId, `/level-up?include_rules=true&class_name=${encodeURIComponent(popup.plan.class_options.length ? popup.plan.class_name : "")}&subclass=${encodeURIComponent(sub)}`));
    html = p.rules?.answer ? renderMarkdown(p.rules.answer) : `<div class="popup-note">${escapeHtml(p.rules?.error || "Nothing found.")}</div>`;
  } catch (e) {
    html = `<div class="popup-note">${escapeHtml(e.message)}</div>`;
  }
  if (tablePopup !== popup) return; // closed or changed class while it was loading
  document.getElementById("lvlRules").innerHTML = html;
  btn.disabled = false;
  btn.textContent = "📖 Look it up again";
}

async function submitLevelUp() {
  const { charId, plan } = tablePopup;
  const val = id => document.getElementById(id)?.value.trim() || "";
  const lines = id => val(id).split("\n").map(s => s.trim()).filter(Boolean);
  const { choices } = plan;
  const chosen = levelChosen();
  const typed = { feature: lines("lvlFeatures"), spell: lines("lvlSpells"), cantrip: lines("lvlCantrips") };

  const forget = val("lvlForget");
  if (forget && !chosen.some(c => c.group.forget)) return showToast(`Choose the spell to learn in place of ${forget}, or keep them all.`, 5000);

  // Anything typed in counts towards the empty boxes of its kind. Going ahead anyway takes a second tap.
  const empty = {};
  levelChoiceBoxes().filter(s => !s.value).forEach(s => {
    const g = choices.groups.find(x => x.key === s.dataset.group);
    if (!g.optional) empty[g.kind] = (empty[g.kind] || 0) + 1;
  });
  const missing = Object.entries(empty).map(([kind, n]) => [kind, n - typed[kind].length]).filter(([, n]) => n > 0)
    .map(([kind, n]) => `${n} ${kind}${n === 1 ? "" : "s"}`);
  if (plan.choose_subclass && !levelPick("lvlSubclass")) missing.unshift("a subclass");
  if (missing.length && tablePopup.warned !== missing.join()) {
    tablePopup.warned = missing.join();
    return showToast(`Still to choose: ${missing.join(", ")}. Tap again to level up without.`, 6000);
  }

  // Magical Secrets can be a cantrip, and a druid's land brings its own spells
  const isCantrip = c => c.group.kind === "cantrip" || (c.group.kind === "spell" && c.option.level === 0);
  const pick = test => chosen.filter(test).map(c => levelOptionValue(c.option));
  const increases = {};
  [val("lvlAb1"), val("lvlAb2")].filter(Boolean).forEach(a => { increases[a] = (increases[a] || 0) + 1; });
  const res = await runTableAction(() => apiFetch(charPath(charId, "/level-up"), "POST", {
    class_name: plan.class_options.length ? plan.class_name : "",
    hp_roll: val("lvlHp") ? parseInt(val("lvlHp"), 10) : null,
    subclass: levelPick("lvlSubclass"),
    forget_spell: forget,
    ability_increases: increases,
    feat: levelPick("lvlFeat"),
    add_features: [...choices.automatic, ...pick(c => c.group.kind === "feature"), ...typed.feature],
    add_spells: [...choices.automatic_spells, ...chosen.flatMap(c => c.option.grants || []), ...pick(c => c.group.kind === "spell" && !isCantrip(c)), ...typed.spell],
    add_cantrips: [...choices.automatic_cantrips, ...pick(isCantrip), ...typed.cantrip]
  }));
  if (!res) return;
  openTablePopup(`🎉 ${res.character.name} is level ${res.character.level}!`, { kind: "level-done" },
    `<ul class="rule-list">${res.changes.map(x => `<li>${escapeHtml(x)}</li>`).join("")}</ul><button class="primary" onclick="closeTablePopup()">Done</button>`);
}

/* ---- Shops & Loot ---- */

function findOffer(offerId) {
  return (currentState?.offers || []).find(o => o.offer_id === offerId);
}

function offerPath(offerId, action) {
  return campaignPath(`/offers/${encodeURIComponent(offerId)}/${action}?viewer=${encodeURIComponent(getActiveSpeaker())}`);
}

function offerSummary(o) {
  if (o.kind === "shop") return `${o.merchant ? `${o.merchant} • ` : ""}${o.items.length} item${o.items.length === 1 ? "" : "s"} for sale`;
  const left = o.items.filter(i => !i.claimed_by).length;
  return [o.gold ? `${o.gold} gp` : "", left ? `${left} item${left === 1 ? "" : "s"}` : ""].filter(Boolean).join(" and ") + " to share";
}

function appendOfferCards(offers) {
  const feed = document.getElementById("chatFeed");
  (offers || []).forEach(o => {
    const card = document.createElement("div");
    card.className = "inline-offer-card";
    card.dataset.offerId = o.offer_id;
    card.dataset.kind = o.kind;
    card.dataset.title = o.title;
    feed.appendChild(card);
    fillOfferCard(card);
  });
  if (offers?.length) feed.scrollTop = feed.scrollHeight;
}

function fillOfferCard(card) {
  if (card.dataset.kind === "deal") return fillBargainCard(card);
  const o = findOffer(card.dataset.offerId);
  const isPrivate = Boolean(o?.visible_to?.length);
  card.classList.toggle("private", isPrivate);
  card.innerHTML = `
    <div class="offer-icon">${card.dataset.kind === "shop" ? "🛒" : "💰"}</div>
    <div class="offer-text">
      <strong>${escapeHtml(card.dataset.title)}</strong>${isPrivate ? ` <span class="badge whisper">🤫 Private</span>` : ""}
      <div class="popup-note">${o ? escapeHtml(offerSummary(o)) : card.dataset.kind === "shop" ? "This shop has closed." : "All shared out."}</div>
    </div>
    ${o ? `<button class="gold" data-offer="${escapeHtml(o.offer_id)}" onclick="openOffer(this.dataset.offer)">${o.kind === "shop" ? "Browse" : "Share out"}</button>` : ""}
  `;
}

function renderOpenOffers(offers) {
  const deals = (currentState?.bargains || []).filter(b => b.status === "offered").map(b => `
    <button class="whisper-active" data-bargain="${escapeHtml(b.bargain_id)}" onclick="openBargain(this.dataset.bargain)">📜 ${escapeHtml(b.title)}</button>`).join("");
  document.getElementById("openOffers").innerHTML = deals + offers.map(o => `
    <button class="${o.visible_to.length ? "whisper-active" : "gold"}" data-offer="${escapeHtml(o.offer_id)}" onclick="openOffer(this.dataset.offer)">${o.kind === "shop" ? "🛒" : "💰"} ${escapeHtml(o.title)}</button>`).join("");
}

function openOffer(offerId) {
  const o = findOffer(offerId);
  if (!o) return showToast("That has closed.");
  const who = offerCharacters(o);
  const me = who.find(c => c.name === getActiveSpeaker()) || who[0];
  openTablePopup(`${o.kind === "shop" ? "🛒" : "💰"} ${o.title}`, {
    kind: "offer", offerId, charId: me?.char_id || "", skipSplit: new Set()
  }, "");
  renderOfferPopup();
}

function offerCharacters(o) {
  const allowed = (o.visible_to || []).map(n => n.trim().toLowerCase());
  return (currentState?.characters || []).filter(c => canPlay(c.char_id)).filter(c => !allowed.length || allowed.includes(c.name.trim().toLowerCase()));
}

function renderOfferPopup() {
  const o = findOffer(tablePopup.offerId);
  if (!o) return setTablePopupBody(`<div class="popup-note">Nothing left here.</div><button onclick="closeTablePopup()">Done</button>`);
  const who = offerCharacters(o);
  const me = who.find(c => c.char_id === tablePopup.charId) || who[0];
  if (!me) return setTablePopupBody(`<div class="popup-note">Add a character on the Party tab first.</div>`);
  tablePopup.charId = me.char_id;

  const picker = `
    <div class="field"><label for="offerChar">${o.kind === "shop" ? "Buying for" : "Claiming for"}</label>
      <select id="offerChar" onchange="tablePopup.charId = this.value; renderOfferPopup()">${who.map(c =>
        `<option value="${escapeHtml(c.char_id)}" ${c === me ? "selected" : ""}>${escapeHtml(charLabel(c))}: ${c.gold} gp</option>`).join("")}</select></div>`;

  const items = o.items.map(i => {
    let button;
    let note = "";
    if (o.kind === "shop") {
      const soldOut = i.stock === 0;
      note = i.stock === null ? "" : soldOut ? "Sold out" : `${i.stock} left`;
      button = `<button class="gold" data-item="${escapeHtml(i.item_id)}" onclick="buyOfferItem(this.dataset.item)" ${soldOut || me.gold < i.price_gp ? "disabled" : ""}>${i.price_gp} gp</button>`;
    } else {
      button = i.claimed_by
        ? `<span class="badge">${escapeHtml(i.claimed_by)}</span>`
        : `<button class="gold" data-item="${escapeHtml(i.item_id)}" onclick="claimOffer({ item_id: this.dataset.item })">Claim</button>`;
    }
    return `<div class="offer-row"><div class="offer-text"><strong>${escapeHtml(i.name)}</strong>
      ${i.description ? `<div class="popup-note">${escapeHtml(i.description)}</div>` : ""}${note ? `<div class="popup-small">${note}</div>` : ""}</div>${button}</div>`;
  }).join("");

  let gold = "";
  if (o.kind === "loot" && o.gold > 0) {
    const sharing = who.filter(c => !tablePopup.skipSplit.has(c.char_id));
    const share = sharing.length ? Math.floor(o.gold / sharing.length) : 0;
    const left = o.gold - share * sharing.length;
    gold = `<div class="popup-section"><h4>${o.gold} gp</h4>
      <div class="row-wrap">${who.map(c => `<label class="split-name"><input type="checkbox" value="${escapeHtml(c.char_id)}" onchange="toggleSplit(this.value)" ${tablePopup.skipSplit.has(c.char_id) ? "" : "checked"} /> ${escapeHtml(charLabel(c))}</label>`).join("")}</div>
      <div class="row-wrap">
        <button class="primary" onclick="splitOfferGold()" ${share ? "" : "disabled"}>${share ? `Split: ${share} gp each${left ? ` (${left} left over)` : ""}` : "Too little to split"}</button>
        <button onclick="claimOffer({ gold: ${Number(o.gold)} })">All to ${escapeHtml(charLabel(me))}</button>
      </div></div>`;
  }

  setTablePopupBody(`
    ${o.visible_to.length ? `<div class="popup-note">🤫 Only ${escapeHtml(o.visible_to.join(", "))} can see this.</div>` : ""}
    ${o.merchant ? `<div class="popup-note">Run by ${escapeHtml(o.merchant)}</div>` : ""}
    ${gold}${picker}${items}
    ${o.log.length ? `<div class="popup-section"><h4>So far</h4>${o.log.slice(-6).reverse().map(l => `<div class="popup-note">${escapeHtml(l.text)}</div>`).join("")}</div>` : ""}
    <button class="sm" onclick="closeOffer()">${o.kind === "shop" ? "Leave the shop" : "Leave the rest behind"}</button>
  `);
}

function toggleSplit(charId) {
  const skip = tablePopup.skipSplit;
  if (!skip.delete(charId)) skip.add(charId);
  renderOfferPopup();
}

async function useOffer(action, body) {
  const { offerId } = tablePopup;
  const res = await runTableAction(() => apiFetch(offerPath(offerId, action), "POST", body));
  if (res?.changes) showToast(res.changes.join(" • "), 4000);
  return res;
}

function buyOfferItem(itemId) {
  return useOffer("buy", { char_id: tablePopup.charId, item_id: itemId });
}

function claimOffer(what) {
  return useOffer("claim", { char_id: tablePopup.charId, ...what });
}

function splitOfferGold() {
  const o = findOffer(tablePopup.offerId);
  if (!o) return;
  return useOffer("split", { char_ids: offerCharacters(o).map(c => c.char_id).filter(id => !tablePopup.skipSplit.has(id)) });
}

async function closeOffer() {
  if (!confirm("Close this for everyone who can see it?")) return;
  if (await useOffer("close", {})) closeTablePopup();
}

/* --------------------------------------------------------------------------
   Stage 16: Devil's Bargains, Consequences & Rumours
-------------------------------------------------------------------------- */

const BARGAIN_STATUS = {
  offered: "Unsigned", signed: "Signed", called_in: "Called in", fulfilled: "Paid in full",
  broken: "Broken", escaped: "Escaped", refused: "Refused", withdrawn: "Withdrawn"
};
const CONSEQUENCE_KINDS = {
  promise: ["🤝", "Promise"], grudge: ["🗡", "Grudge"], choice: ["🔀", "Choice"], debt: ["⚖️", "Debt"]
};

function privateBadge(show, text = "Private") {
  return show ? ` <span class="badge whisper">🤫 ${escapeHtml(text)}</span>` : "";
}

function findBargain(bargainId) {
  return (currentState?.bargains || []).find(b => b.bargain_id === bargainId);
}

function appendBargainCards(bargains) {
  const feed = document.getElementById("chatFeed");
  (bargains || []).forEach(b => {
    const card = document.createElement("div");
    card.className = "inline-offer-card private";
    card.dataset.kind = "deal";
    card.dataset.bargainId = b.bargain_id;
    card.dataset.title = b.title;
    card.dataset.devil = b.devil || "";
    feed.appendChild(card);
    fillBargainCard(card);
  });
  if (bargains?.length) feed.scrollTop = feed.scrollHeight;
}

function fillBargainCard(card) {
  const b = findBargain(card.dataset.bargainId);
  card.innerHTML = `
    <div class="offer-icon">📜</div>
    <div class="offer-text">
      <strong>${escapeHtml(card.dataset.title)}</strong>${privateBadge(true)}
      <div class="popup-note">${b ? `${escapeHtml(b.devil)} • ${BARGAIN_STATUS[b.status] || escapeHtml(b.status)}` : "This contract is gone."}</div>
    </div>
    ${b ? `<button class="gold" data-bargain="${escapeHtml(b.bargain_id)}" onclick="openBargain(this.dataset.bargain)">${b.status === "offered" ? "Read it" : "View"}</button>` : ""}
  `;
}

function openBargain(bargainId) {
  const b = findBargain(bargainId);
  if (!b) return showToast("That contract is gone.");
  const gets = [b.gold ? `${b.gold} gp` : "", b.item].filter(Boolean);
  const open = b.status === "offered";
  const live = open || b.status === "signed" || b.status === "called_in";
  const canAct = !currentState?.campaign?.archived;
  openTablePopup(`📜 ${b.title}`, { kind: "bargain", bargainId }, `
    <div class="popup-note">🤫 Offered by ${escapeHtml(b.devil)}. Only ${escapeHtml(b.char_name)} can see this.</div>
    <div class="contract">
      <h4>You receive</h4>
      <p>${escapeHtml(b.perk)}</p>
      ${gets.length ? `<p><strong>${open ? "On signing" : "Paid on signing"}:</strong> ${escapeHtml(gets.join(" and "))}</p>` : ""}
      <h4>In return</h4>
      <p>${escapeHtml(b.price)}</p>
      ${b.revealed ? `<h4>The small print</h4><p class="contract-small-print">${escapeHtml(b.revealed)}</p>` : ""}
      <p class="contract-seal">${BARGAIN_STATUS[b.status] || escapeHtml(b.status)}</p>
    </div>
    ${live && canAct ? `<button onclick="studyBargain()">🔍 Study it for tricks</button>` : ""}
    ${open && canAct ? `
      <div class="popup-section">
        <div class="popup-note">Signing can't be taken back, even with Undo.</div>
        ${confirmFieldHtml(b.char_name, "✍ Sign the contract", "answerBargain(true)")}
      </div>
      <button onclick="answerBargain(false)">Refuse the offer</button>` : ""}
    ${b.log?.length ? `<div class="popup-section"><h4>So far</h4>${b.log.map(l => `<div class="popup-note">Session ${Number(l.session)}: ${escapeHtml(l.text)}</div>`).join("")}</div>` : ""}
  `);
}

// Contracts are private, so anything said about one starts as a whisper
function whisperPrompt(text) {
  closeTablePopup();
  switchView("chat");
  toggleWhisperMode(true);
  fillPrompt(text);
}

function studyBargain() {
  const b = findBargain(tablePopup.bargainId);
  if (b) whisperPrompt(`I study "${b.title}" closely, looking for anything hidden in the wording. What do I roll?`);
}

async function answerBargain(sign) {
  const b = findBargain(tablePopup.bargainId);
  if (!b) return showToast("That contract is gone.");
  if (!sign && !confirm("Refuse this contract? The offer will be gone.")) return;
  const res = await runTableAction(() => apiFetch(
    campaignPath(`/bargains/${encodeURIComponent(b.bargain_id)}/${sign ? "sign" : "refuse"}${viewerQuery()}`),
    "POST", sign ? { signature: typedName() } : {}
  ));
  if (!res) return;
  showToast(sign ? ["Signed", ...res.changes].join(" • ") : "Offer refused", 4500);
  whisperPrompt(sign ? `I sign "${b.title}".` : `I refuse "${b.title}".`);
}

function renderThreads(state) {
  const deals = state.bargains || [];
  const threads = state.consequences || [];
  const rumours = state.rumours || [];
  const open = threads.filter(c => c.status === "open");
  const settled = threads.filter(c => c.status !== "open");
  const canAct = !state.campaign?.archived;

  const live = open.length + deals.filter(b => ["offered", "signed", "called_in"].includes(b.status)).length;
  document.getElementById("threadCountBadge").textContent = live ? ` (${live})` : "";

  document.getElementById("bargainSection").style.display = deals.length ? "" : "none";
  document.getElementById("bargainList").innerHTML = deals.map(b => `
    <div class="card thread-card private">
      <div class="row-wrap between">
        <strong>📜 ${escapeHtml(b.title)}</strong>
        <span class="badge ${b.status === "called_in" ? "cond" : "gold"}">${BARGAIN_STATUS[b.status] || escapeHtml(b.status)}</span>
      </div>
      <div class="meta-line">With ${escapeHtml(b.devil)}</div>
      <button class="sm" data-bargain="${escapeHtml(b.bargain_id)}" onclick="openBargain(this.dataset.bargain)">Read the contract</button>
    </div>`).join("");

  const card = c => {
    const [icon, label] = CONSEQUENCE_KINDS[c.kind] || CONSEQUENCE_KINDS.choice;
    return `
      <div class="card thread-card${c.is_private ? " private" : ""}">
        <div class="row-wrap between">
          <strong>${icon} ${escapeHtml(c.title)}${privateBadge(c.is_private)}</strong>
          <span class="badge">${label}</span>
        </div>
        ${c.details ? `<div class="thread-text">${escapeHtml(c.details)}</div>` : ""}
        ${c.outcome ? `<div class="thread-text"><strong>Outcome:</strong> ${escapeHtml(c.outcome)}</div>` : ""}
        <div class="row-wrap between">
          <span class="meta-line">${escapeHtml([c.who, `Session ${c.created_session}`].filter(Boolean).join(" • "))}</span>
          ${c.status === "open" && canAct ? `<button class="sm" data-thread="${escapeHtml(c.consequence_id)}" onclick="openSettleThread(this.dataset.thread)">Settled</button>` : ""}
        </div>
      </div>`;
  };
  document.getElementById("btnAddThread").style.display = canAct ? "" : "none";
  document.getElementById("threadList").innerHTML = open.length
    ? open.map(card).join("")
    : `<div class="empty">Nothing hanging over you yet. Promises, grudges and big choices appear here, and may come back to you in a later session.</div>`;
  const settledWasOpen = document.querySelector("#settledThreads details")?.open;
  document.getElementById("settledThreads").innerHTML = settled.length
    ? `<details ${settledWasOpen ? "open" : ""}><summary>Settled (${settled.length})</summary><div class="card-grid">${settled.map(card).join("")}</div></details>` : "";

  document.getElementById("rumourList").innerHTML = rumours.length
    ? rumours.map(r => `
      <div class="card thread-card">
        <div class="thread-text">“${escapeHtml(r.text)}”</div>
        <span class="meta-line">${escapeHtml([`Session ${r.session_number}`, r.faction].filter(Boolean).join(" • "))}</span>
      </div>`).join("")
    : `<div class="empty">No rumours yet. The world moves on between sessions, so listen out after you press End &amp; Archive.</div>`;
}

function openAddThread() {
  const me = getActiveSpeaker();
  openTablePopup("Add a promise, grudge or choice", { kind: "thread-form" }, `
    <div class="popup-note">The DM logs the big ones. Add anything it missed, and it can bring it back later.</div>
    <div class="field"><label for="threadTitle">Short title</label><input id="threadTitle" maxlength="100" placeholder="e.g. Promised Tarina a rescue" /></div>
    <div class="field"><label for="threadKind">Type</label>
      <select id="threadKind">${Object.entries(CONSEQUENCE_KINDS).map(([k, [icon, label]]) => `<option value="${k}">${icon} ${label}</option>`).join("")}</select></div>
    <div class="field"><label for="threadWho">Who it involves (optional)</label><input id="threadWho" maxlength="120" /></div>
    <div class="field"><label for="threadDetails">What happened (optional)</label><textarea id="threadDetails" rows="3" maxlength="600"></textarea></div>
    ${me === "Party" ? "" : `<label class="split-name"><input id="threadPrivate" type="checkbox" /> Only ${escapeHtml(me)} and the DM can see it</label>`}
    <button class="primary" onclick="submitThread()">Add it</button>
  `);
}

async function submitThread() {
  const value = id => document.getElementById(id).value.trim();
  if (!value("threadTitle")) return showToast("Give it a short title.");
  const res = await runTableAction(() => apiFetch(campaignPath(`/consequences${viewerQuery()}`), "POST", {
    title: value("threadTitle"), kind: value("threadKind"), who: value("threadWho"), details: value("threadDetails"),
    private: Boolean(document.getElementById("threadPrivate")?.checked)
  }));
  if (res) closeTablePopup();
}

function openSettleThread(id) {
  const c = (currentState?.consequences || []).find(x => x.consequence_id === id);
  if (!c) return;
  openTablePopup("Settle this?", { kind: "thread-form", threadId: id }, `
    <div><strong>${escapeHtml(c.title)}</strong></div>
    <div class="popup-note">The DM does this when it's settled in the story. Settle it yourself if it's a mistake or no longer matters. The DM will stop bringing it back.</div>
    <div class="field"><label for="threadOutcome">How it ended (optional)</label><input id="threadOutcome" maxlength="600" /></div>
    <button class="primary" onclick="submitSettleThread()">Settled</button>
  `);
}

async function submitSettleThread() {
  const outcome = document.getElementById("threadOutcome").value.trim();
  const path = campaignPath(`/consequences/${encodeURIComponent(tablePopup.threadId)}/resolve${viewerQuery()}`);
  if (await runTableAction(() => apiFetch(path, "POST", { outcome }))) closeTablePopup();
}

/* --------------------------------------------------------------------------
   Stage 14: Ambient Soundscapes (made on this device, never sent to anyone)
-------------------------------------------------------------------------- */

const AMBIENCE_LAYERS = {
  hearth: { name: "🍺 Tavern hearth", build: buildHearth },
  rain: { name: "🌧 Rain", build: buildRain },
  wind: { name: "🌬 Dungeon wind", build: buildWind },
  embers: { name: "🔥 Infernal embers", build: buildEmbers },
  drums: { name: "🥁 Combat drums", build: buildDrums }
};

const ambience = { ctx: null, master: null, noise: {}, layers: {}, timer: null, volume: loadAmbienceVolume() };

function loadAmbienceVolume() {
  const saved = parseFloat(localStorage.getItem("aidm_ambience_vol"));
  return saved >= 0 && saved <= 1 ? saved : 0.4;
}

function openAmbience() {
  openTablePopup("🎵 Ambience", { kind: "ambience" }, `
    <div class="popup-note">Plays on this device only. On a video call, use headphones so your microphone doesn't pick it up.</div>
    <div class="choice-grid" id="ambienceChoices"></div>
    <div class="popup-section" id="storySounds"></div>
    <div class="field"><label for="ambienceVol">Volume</label>
      <input id="ambienceVol" type="range" min="0" max="1" step="0.05" value="${ambience.volume}" oninput="setAmbienceVolume(this.value)" style="padding:0;" /></div>
    <button onclick="stopAmbience()">Stop the background</button>
    <div class="popup-section">
      <label class="toggle-row"><span><strong>Sound effects</strong><br />Now and then the DM adds a ▶ button to its message. Tap it when you reach that part</span>
        <input type="checkbox" ${prefs.effects ? "checked" : ""} onchange="setEffectsOn(this.checked)" /></label>
      <div class="field"><label for="effectsVol">Effects volume</label>
        <input id="effectsVol" type="range" min="0" max="1" step="0.05" value="${effects.volume}" oninput="setEffectsVolume(this.value)" style="padding:0;" /></div>
      <details><summary>Play one yourself (${Object.keys(EFFECTS).length})</summary>
        <div class="choice-grid" style="margin-top:8px;">${Object.keys(EFFECTS).map(id => effectButtonHtml(id, "")).join("")}</div></details>
    </div>
    <div class="popup-note">No sound on iPhone? Check the silent switch and the volume. The background pauses while the microphone listens, and goes quieter while the DM reads aloud or an effect plays.</div>
  `);
  updateAmbienceUi();
}

function updateAmbienceUi() {
  const grid = document.getElementById("ambienceChoices");
  if (grid) grid.innerHTML = Object.entries(AMBIENCE_LAYERS).map(([id, l]) =>
    `<button class="${ambience.layers[id] ? "emerald" : ""}" aria-pressed="${Boolean(ambience.layers[id])}" onclick="toggleAmbience('${id}')">${l.name}</button>`).join("");
  const story = document.getElementById("storySounds");
  if (story) story.innerHTML = storySoundsHtml();
  document.getElementById("btnAmbience").classList.toggle("emerald", Object.keys(ambience.layers).length > 0);
}

// "ambient" lets iPhones mix this with a call or music. Safari only.
function setAudioSession(type) {
  try { if (navigator.audioSession) navigator.audioSession.type = type; } catch { /* not supported */ }
}

// Everything the app plays itself goes through here: the background and the sound effects. Call it from a tap.
function openAudio() {
  const Ctx = window.AudioContext || window.webkitAudioContext;
  if (!Ctx) {
    showToast("This browser can't play sounds.");
    return false;
  }
  setAudioSession("ambient");
  if (!ambience.ctx) {
    ambience.ctx = new Ctx();
    ambience.master = ambience.ctx.createGain();
    ambience.master.gain.value = 0;
    // The compressor stops several loud layers together from distorting
    ambience.out = ambience.ctx.createDynamicsCompressor();
    ambience.master.connect(ambience.out).connect(ambience.ctx.destination);
    ambience.noise = { white: makeNoise(ambience.ctx, false), brown: makeNoise(ambience.ctx, true) };
  }
  if (!voiceListening) ambience.ctx.resume();
  return true;
}

function toggleAmbience(id) {
  if (ambience.layers[id]) {
    stopAmbienceLayer(id);
    if (!Object.keys(ambience.layers).length) stopAmbience();
    return updateAmbienceUi();
  }
  const build = ambienceBuilder(id);
  if (!build || !openAudio()) return;

  const out = ambience.ctx.createGain();
  out.gain.setValueAtTime(0, ambience.ctx.currentTime);
  out.gain.linearRampToValueAtTime(1, ambience.ctx.currentTime + 1.5);
  out.connect(ambience.master);
  const layer = { out, sources: [], tick: null, next: ambience.ctx.currentTime + 0.2 };
  build(layer);
  ambience.layers[id] = layer;
  if (!ambience.timer) ambience.timer = setInterval(tickAmbience, 400);
  tickAmbience();
  updateAmbienceUi();
}

function stopAmbienceLayer(id) {
  const layer = ambience.layers[id];
  if (!layer) return;
  delete ambience.layers[id];
  const now = ambience.ctx.currentTime;
  layer.out.gain.cancelScheduledValues(now);
  layer.out.gain.setTargetAtTime(0, now, 0.2);
  layer.sources.forEach(s => s.stop(now + 1.2));
  setTimeout(() => layer.out.disconnect(), 1500);
}

function stopAmbience() {
  Object.keys(ambience.layers).forEach(stopAmbienceLayer);
  clearInterval(ambience.timer);
  ambience.timer = null;
  setAudioSession("auto");
  updateAmbienceUi();
}

function setAmbienceVolume(v) {
  ambience.volume = Number(v);
  localStorage.setItem("aidm_ambience_vol", String(ambience.volume));
  applyAmbienceVolume();
}

function applyAmbienceVolume() {
  if (!ambience.ctx) return;
  const speaking = "speechSynthesis" in window && window.speechSynthesis.speaking;
  ambience.master.gain.setTargetAtTime(ambience.volume * (speaking || aiReading?.playing || effects.playing ? 0.3 : 1), ambience.ctx.currentTime, 0.15);
}

// The microphone needs the audio session to itself on iPhone
function pauseAmbienceForMic(paused) {
  if (paused) stopEffect();
  if (!ambience.ctx || !Object.keys(ambience.layers).length) return;
  setAudioSession(paused ? "auto" : "ambient");
  if (paused) ambience.ctx.suspend();
  else ambience.ctx.resume();
}

// Schedules crackles and drum beats a little ahead, and turns down for DM read-aloud
function tickAmbience() {
  applyAmbienceVolume();
  const now = ambience.ctx.currentTime;
  Object.values(ambience.layers).forEach(layer => {
    if (!layer.tick) return;
    if (layer.next < now) layer.next = now + 0.05; // the tab was asleep
    while (layer.next < now + 1.5) layer.next += layer.tick(layer.next);
  });
}

function makeNoise(ctx, brown) {
  const len = ctx.sampleRate * 6;
  const fade = ctx.sampleRate;
  const raw = new Float32Array(len + fade);
  let last = 0;
  for (let i = 0; i < raw.length; i++) {
    const w = Math.random() * 2 - 1;
    last = (last + 0.02 * w) / 1.02;
    raw[i] = brown ? last * 3.5 : w;
  }
  const buf = ctx.createBuffer(1, len, ctx.sampleRate);
  const data = buf.getChannelData(0);
  data.set(raw.subarray(0, len));
  // Fade the end into the start so the loop has no click
  for (let i = 0; i < fade; i++) {
    const t = i / fade;
    data[i] = raw[i] * Math.sqrt(t) + raw[len + i] * Math.sqrt(1 - t);
  }
  return buf;
}

function addNoise(layer, colour, filterType, freq, q, gain) {
  const { ctx } = ambience;
  const src = ctx.createBufferSource();
  src.buffer = ambience.noise[colour];
  src.loop = true;
  const filter = ctx.createBiquadFilter();
  filter.type = filterType;
  filter.frequency.value = freq;
  filter.Q.value = q;
  const g = ctx.createGain();
  g.gain.value = gain;
  src.connect(filter).connect(g).connect(layer.out);
  src.start(0, Math.random() * 5);
  layer.sources.push(src);
  return { filter, g };
}

function addWobble(layer, param, rate, depth) {
  const lfo = ambience.ctx.createOscillator();
  const g = ambience.ctx.createGain();
  lfo.frequency.value = rate;
  g.gain.value = depth;
  lfo.connect(g).connect(param);
  lfo.start();
  layer.sources.push(lfo);
}

function playCrackle(layer, at, low, high, loud) {
  const { ctx } = ambience;
  const src = ctx.createBufferSource();
  src.buffer = ambience.noise.white;
  const band = ctx.createBiquadFilter();
  band.type = "bandpass";
  band.frequency.value = low + Math.random() * (high - low);
  band.Q.value = 2;
  const g = ctx.createGain();
  g.gain.setValueAtTime(loud * (0.3 + Math.random() * 0.7), at);
  g.gain.exponentialRampToValueAtTime(0.0001, at + 0.02 + Math.random() * 0.05);
  src.connect(band).connect(g).connect(layer.out);
  src.start(at, Math.random() * 5, 0.1);
}

function buildHearth(layer) {
  addNoise(layer, "brown", "lowpass", 220, 0.5, 0.45);
  const murmur = addNoise(layer, "brown", "bandpass", 420, 1.4, 0.5); // distant voices
  addWobble(layer, murmur.g.gain, 0.23, 0.2);
  addWobble(layer, murmur.filter.frequency, 0.61, 110);
  layer.tick = at => { playCrackle(layer, at, 1200, 4500, 0.9); return 0.05 + Math.random() ** 2 * 0.9; };
}

function buildRain(layer) {
  addNoise(layer, "white", "bandpass", 3200, 0.4, 0.16);
  const body = addNoise(layer, "brown", "highpass", 250, 0.3, 0.5);
  addWobble(layer, body.g.gain, 0.09, 0.15);
  layer.tick = at => { playCrackle(layer, at, 2500, 6500, 0.25); return 0.02 + Math.random() * 0.12; };
}

function buildWind(layer) {
  const low = addNoise(layer, "brown", "bandpass", 320, 1.6, 1.1);
  addWobble(layer, low.filter.frequency, 0.07, 140);
  addWobble(layer, low.g.gain, 0.11, 0.55);
  const howl = addNoise(layer, "white", "bandpass", 720, 14, 0.3);
  addWobble(layer, howl.filter.frequency, 0.05, 210);
  addWobble(layer, howl.g.gain, 0.083, 0.22);
}

function buildEmbers(layer) {
  addNoise(layer, "brown", "lowpass", 140, 0.7, 0.8);
  [55, 82.7].forEach(freq => {
    const osc = ambience.ctx.createOscillator();
    const filter = ambience.ctx.createBiquadFilter();
    const g = ambience.ctx.createGain();
    osc.type = "sawtooth";
    osc.frequency.value = freq;
    filter.frequency.value = 190;
    g.gain.value = 0.13;
    osc.connect(filter).connect(g).connect(layer.out);
    osc.start();
    layer.sources.push(osc);
    addWobble(layer, g.gain, 0.06 + freq / 2000, 0.07);
  });
  layer.tick = at => { playCrackle(layer, at, 500, 2200, 1); return 0.1 + Math.random() ** 2 * 1.3; };
}

function buildDrums(layer) {
  const pattern = [1, 0, 0, 0.45, 0.8, 0, 0.45, 0, 1, 0, 0.5, 0.5, 0.8, 0, 0.35, 0.55];
  let step = 0;
  layer.tick = at => {
    const hit = pattern[step++ % pattern.length];
    if (hit) {
      const osc = ambience.ctx.createOscillator();
      const g = ambience.ctx.createGain();
      osc.frequency.setValueAtTime(hit > 0.7 ? 125 : 175, at);
      osc.frequency.exponentialRampToValueAtTime(hit > 0.7 ? 48 : 85, at + 0.13);
      g.gain.setValueAtTime(hit * 0.9, at);
      g.gain.exponentialRampToValueAtTime(0.0001, at + 0.42);
      osc.connect(g).connect(layer.out);
      osc.start(at);
      osc.stop(at + 0.45);
      playCrackle(layer, at, 180, 420, hit * 1.2); // the stick on the skin
    }
    return 0.17;
  };
}

/* --------------------------------------------------------------------------
   Stage 15: Campaign Housekeeping (Adventure Book, Archive, Reset & Delete)
-------------------------------------------------------------------------- */

// The campaign that's open. Before the first sync it can come from the saved list.
function openCampaign() {
  return currentState?.campaign || campaignsCache.find(c => c.campaign_id === config.campaignId) || null;
}

function driveFolder(camp) {
  return camp?.drive_subpath || `Campaigns/${camp?.campaign_id || config.campaignId}`;
}

// For replies that take a while. Call what it returns when one arrives: true means another campaign is open by then, so drop it.
function watchCampaign() {
  const campaignId = config.campaignId;
  return () => config.campaignId !== campaignId;
}

function campaignPath(tail = "") {
  return `/campaigns/${encodeURIComponent(config.campaignId)}${tail}`;
}

function renderManageCampaign() {
  const camp = openCampaign();
  document.getElementById("manageCampaign").style.display = camp ? "flex" : "none";
  if (!camp) return;
  document.getElementById("manageCampName").textContent = camp.name || config.campaignId;
  document.getElementById("manageCampArchived").style.display = camp.archived ? "" : "none";
  document.getElementById("btnArchiveCamp").textContent = camp.archived ? "↩ Restore" : "🗄 Archive";
  document.getElementById("btnResetCamp").style.display = camp.archived ? "none" : "";
  document.getElementById("btnReturnToStart").style.display = camp.archived ? "none" : "";
  document.getElementById("btnFightDifficulty").style.display = camp.archived ? "none" : "";
}

function showMissingCampaign() {
  setSyncDot("err", "This campaign wasn't found");
  if (missingCampaignId === config.campaignId) return;
  missingCampaignId = config.campaignId;
  if (syncPollTimer) clearInterval(syncPollTimer);
  syncPollTimer = null;
  currentState = null;
  clearCampaignCaches();
  closeTablePopup();
  document.getElementById("chatFeed").innerHTML =
    `<div class="empty">This campaign wasn't found. It may have been deleted. Choose another one in <strong>Settings</strong>.</div>`;
  campaignsCache = campaignsCache.filter(c => c.campaign_id !== config.campaignId);
  openSettings();
}

// Same rule as the server: capitals, extra spaces and curly apostrophes don't matter
// Few keyboards have an Ä, so accents are left out of it, as the server does
function plainName(s) {
  return String(s || "").normalize("NFKD").replace(/\p{M}/gu, "").replace(/[‘’]/g, "'").trim().replace(/\s+/g, " ").toLowerCase();
}

function sameName(a, b) {
  return plainName(a) !== "" && plainName(a) === plainName(b);
}

function confirmFieldHtml(name, buttonText, action) {
  return `
    <div class="field">
      <label for="confirmName">To confirm, type <strong>${escapeHtml(name)}</strong></label>
      <input id="confirmName" data-name="${escapeHtml(name)}" autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false"
        oninput="document.getElementById('btnConfirmName').disabled = !sameName(this.value, this.dataset.name)" />
    </div>
    <button id="btnConfirmName" class="danger" disabled onclick="${action}">${buttonText}</button>
  `;
}

function typedName() {
  return document.getElementById("confirmName").value;
}

// Like runTableAction, for changes to a whole campaign, which do their own refresh afterwards
async function runCampaignAction(work) {
  if (tableActionInFlight) return;
  tableActionInFlight = true;
  const popup = document.getElementById("tablePopup");
  popup.classList.add("busy");
  try {
    await work();
  } catch (e) {
    showToast(e.message, 6000);
  } finally {
    tableActionInFlight = false;
    popup.classList.remove("busy");
  }
}

/* ---- Adventure book ---- */

async function fillBookSelect(sel, selectedId, noneLabel) {
  sel.innerHTML = `<option value="">Loading books...</option>`;
  sel.disabled = true;
  let books = [];
  let failed = false;
  try {
    books = (await apiFetch("/adventure-books")).books || [];
  } catch {
    failed = true;
  }
  if (selectedId && !books.some(b => b.book_id === selectedId)) books.push({ book_id: selectedId, title: selectedId });
  sel.innerHTML = `<option value="">${escapeHtml(noneLabel)}</option>` + books.map(b =>
    `<option value="${escapeHtml(b.book_id)}" ${b.book_id === selectedId ? "selected" : ""}>${escapeHtml(b.title)}</option>`).join("");
  sel.disabled = false;
  if (failed) showToast("Couldn't load the list of adventure books.", 4500);
}

function openAdventureBook() {
  const camp = openCampaign();
  if (!camp) return;
  closeSettings();
  openTablePopup("📚 Adventure Book", { kind: "book" }, `
    <div>Which adventure should the DM look things up in for <strong>${escapeHtml(camp.name)}</strong>?</div>
    <div class="field"><label for="campBook">Adventure</label><select id="campBook"></select></div>
    <div class="popup-note">Several campaigns can share one book. The core rulebooks are always included.</div>
    <button class="gold" onclick="saveAdventureBook()">Save</button>
  `);
  fillBookSelect(document.getElementById("campBook"), camp.adventure_book_id || "", "Only a book added for this campaign");
}

function saveAdventureBook() {
  const sel = document.getElementById("campBook");
  if (sel.disabled) return;
  return runCampaignAction(async () => {
    await apiFetch(campaignPath(), "PATCH", { adventure_book_id: sel.value });
    closeTablePopup();
    await refreshState(true);
    showToast("Adventure book saved.");
  });
}

/* ---- Archive, reset and delete a campaign ---- */

function openArchiveCampaign() {
  const camp = openCampaign();
  if (!camp) return;
  closeSettings();
  if (camp.archived) {
    openTablePopup("↩ Restore Campaign", { kind: "archive" }, `
      <div>Bring <strong>${escapeHtml(camp.name)}</strong> back, so you can play it again?</div>
      <button class="gold" onclick="setCampaignArchived(false)">Restore</button>
    `);
    return;
  }
  openTablePopup("🗄 Archive Campaign", { kind: "archive" }, `
    <div>Put <strong>${escapeHtml(camp.name)}</strong> away for everyone?</div>
    <ul class="rule-list">
      <li>Nothing is deleted, and you can restore it at any time.</li>
      <li>You can still look at it and make its chronicle, but nobody can play it.</li>
      <li>It moves to the Archived part of the campaign list.</li>
    </ul>
    <button class="gold" onclick="setCampaignArchived(true)">Archive</button>
  `);
}

function setCampaignArchived(archived) {
  return runCampaignAction(async () => {
    const res = await apiFetch(campaignPath("/archive"), "POST", { archived });
    closeTablePopup();
    await refreshState(true);
    const missing = res.recaps_missing;
    showToast(!archived ? "Restored. You can play on."
      : missing ? `Archived. ${missing} recap${missing === 1 ? "" : "s"} couldn't be copied from Drive, so leave its Drive folder where it is.`
      : "Archived.", 6000);
  });
}

function openResetCampaign() {
  const camp = openCampaign();
  if (!camp) return;
  closeSettings();
  openTablePopup("♻ Reset Campaign", { kind: "reset" }, `
    <div>Take <strong>${escapeHtml(camp.name)}</strong> back to Session 1 for everyone. This can't be undone.</div>
    <ul class="rule-list">
      <li><strong>Cleared:</strong> chat, session history, NPCs, quests, maps, grid, shops, loot and the gallery.</li>
      <li><strong>Kept:</strong> the name, art style, adventure book and everything in Google Drive.</li>
    </ul>
    <label class="toggle-row"><span>Keep the heroes, fully healed, with their level, gold and items</span><input id="resetKeepHeroes" type="checkbox" checked /></label>
    ${confirmFieldHtml(camp.name, "Reset this campaign", "submitResetCampaign()")}
  `);
}

function submitResetCampaign() {
  return runCampaignAction(async () => {
    await apiFetch(campaignPath("/reset"), "POST", {
      confirm: typedName(),
      keep_characters: document.getElementById("resetKeepHeroes").checked
    });
    closeTablePopup();
    await refreshState(true);
    switchView("chat");
    showToast("Reset. You're back at Session 1.", 5000);
  });
}

function openDeleteCampaign() {
  const camp = openCampaign();
  if (!camp) return;
  closeSettings();
  openTablePopup("🗑 Delete Campaign", { kind: "delete" }, `
    <div>Delete <strong>${escapeHtml(camp.name)}</strong> for everyone? This can't be undone.</div>
    <ul class="rule-list">
      <li><strong>Deleted:</strong> its heroes, chat, NPCs, quests, maps and gallery list.</li>
      <li><strong>Kept:</strong> its recaps, pictures and sheets in Google Drive.</li>
    </ul>
    ${camp.archived ? "" : `<div class="popup-note">Might you want it again? Archive it instead.</div>
    <button onclick="openArchiveCampaign()">🗄 Archive instead</button>`}
    ${confirmFieldHtml(camp.name, "Delete this campaign", "submitDeleteCampaign()")}
  `);
}

function submitDeleteCampaign() {
  return runCampaignAction(async () => {
    const goneId = config.campaignId;
    const res = await apiFetch(`${campaignPath()}?confirm=${encodeURIComponent(typedName())}`, "DELETE");
    localStorage.removeItem(_speakerStorageKey());
    missingCampaignId = goneId; // so a sync that's already on its way doesn't report it as lost
    const list = (await apiFetch("/campaigns").catch(() => ({}))).campaigns || [];
    const next = list.find(c => !c.archived);
    if (next) {
      await switchCampaign(next.campaign_id);
      showToast(`Deleted "${res.name}". Now in "${next.name}".`, 6000);
    } else {
      missingCampaignId = "";
      showMissingCampaign();
      showToast(`Deleted "${res.name}".`, 5000);
    }
  });
}

/* ---- Reset and delete a character ---- */

function openResetCharacter(charId) {
  const c = findChar(charId);
  if (!c) return;
  openTablePopup(`♻ Reset ${charLabel(c)}`, { kind: "resetChar", charId }, `
    <div class="popup-section">
      <h4>Restore to full</h4>
      <div class="popup-note">Full HP, spell slots, hit dice and features, with no conditions. Level, gold, XP and items stay.</div>
      <button class="gold" onclick="submitResetCharacter(false)">Restore to full</button>
    </div>
    <div class="popup-section">
      <h4>Start over from the Drive sheet</h4>
      ${c.drive_folder_subpath
        ? `<div class="popup-note">Reads the sheet in <strong>${escapeHtml(c.drive_folder_subpath)}</strong> again. Level, gold, XP and items gained in play are lost.</div>
           ${confirmFieldHtml(c.name, "Start over", "submitResetCharacter(true)")}`
        : `<div class="popup-note">There's no Drive sheet linked. Use Sync Sheet &amp; Art from Drive first.</div>`}
    </div>
  `);
}

async function submitResetCharacter(fromDrive) {
  const c = findChar(tablePopup.charId);
  if (fromDrive) showToast("Reading the sheet from Drive...", 30000);
  const res = await runTableAction(() => apiFetch(charPath(c.char_id, "/reset"), "POST", {
    from_drive: fromDrive,
    confirm: fromDrive ? typedName() : ""
  }));
  if (!res) return;
  closeTablePopup();
  showToast(fromDrive ? `${c.name} is back to the Drive sheet.` : `${c.name} is fully restored.`);
}

function openDeleteCharacter(charId) {
  const c = findChar(charId);
  if (!c) return;
  openTablePopup(`🗑 Delete ${charLabel(c)}`, { kind: "deleteChar", charId }, `
    <div>Remove <strong>${escapeHtml(charLabel(c))}</strong>, Level ${c.level} ${escapeHtml(c.char_class)}, from this campaign? This can't be undone.</div>
    <div class="popup-note">Their token and turn in combat go too. Their portrait, sheet and bio stay in Google Drive.</div>
    ${confirmFieldHtml(c.name, "Delete this character", "submitDeleteCharacter()")}
  `);
}

async function submitDeleteCharacter() {
  const { charId } = tablePopup;
  const res = await runTableAction(() => apiFetch(charPath(charId, `?confirm=${encodeURIComponent(typedName())}`), "DELETE"));
  if (!res) return;
  closeTablePopup();
  showToast(`Deleted ${res.name}.`);
}

/* --------------------------------------------------------------------------
   Stage 15: Illustrated Campaign Chronicle
   Pictures load one at a time from Drive and are built into a single web page,
   so the saved file works offline and Drive stays private.
-------------------------------------------------------------------------- */

const CHRONICLE_PICTURE_PX = 1400;
const CHRONICLE_LOADS_AT_ONCE = 3;
const CHRONICLE_PDF_BYTES = 12e6; // the server refuses more than 13 MB
const CHRONICLE_PDF_PX = [1000, 700, 450]; // smaller pictures to try for the PDF when the book is too big
let chroniclePictures = { campaignId: "", images: {} }; // shrunk copies, so a second go is quick

const CHRONICLE_CSS = `
  .book { max-width: 780px; margin: 0 auto; padding: 24px 20px 60px; background: #fbf5e6; color: #2b2118;
    font: 17px/1.65 Georgia, "Iowan Old Style", "Times New Roman", serif; overflow-wrap: anywhere; }
  .book *, .book *::before { box-sizing: border-box; }
  .book h1, .book h2, .book h3, .book h4 { color: #6d1f24; line-height: 1.25; font-weight: 700; }
  .book h1 { font-size: 40px; margin: 20px 0 8px; }
  .book h2 { font-size: 28px; margin: 52px 0 14px; padding-bottom: 8px; border-bottom: 2px solid #c69a4a; }
  .book h3 { font-size: 21px; margin: 26px 0 8px; }
  .book h4 { font-size: 18px; margin: 20px 0 6px; }
  .book p, .book ul, .book ol, .book blockquote { margin: 0 0 14px; }
  .book ul, .book ol { padding-left: 24px; }
  .book blockquote { padding-left: 16px; border-left: 3px solid #c69a4a; font-style: italic; }
  .book hr { border: 0; border-top: 1px solid #d9c59a; margin: 22px 0; }
  .book .cover { text-align: center; padding: 28px 0 12px; }
  .book .cover img { margin: 0 0 24px; }
  .book .small { color: #75614a; font-size: 15px; }
  .book .chapter-no { display: block; font-size: 15px; letter-spacing: 1px; color: #96702a; }
  .book img { display: block; width: 100%; height: auto; border-radius: 6px; border: 1px solid #b99a62; }
  .book figure { margin: 22px 0; }
  .book figcaption { text-align: center; font-style: italic; color: #75614a; font-size: 15px; margin-top: 6px; }
  .book .plates { display: grid; grid-template-columns: repeat(auto-fit, minmax(240px, 1fr)); gap: 20px; align-items: start; margin: 22px 0; }
  .book .plates figure { margin: 0; }
  .book .person { display: flex; gap: 18px; align-items: flex-start; margin: 0 0 26px; }
  .book .person img { width: 150px; flex: none; }
  .book .person h3 { margin: 0 0 2px; }
  .book .person > div { min-width: 0; }
  @media (max-width: 480px) {
    .book { padding: 16px 16px 48px; }
    .book h1 { font-size: 32px; }
    .book .person img { width: 104px; }
  }
  @media print {
    .book { max-width: none; padding: 0; background: none; font-size: 11.5pt; }
    .book h2 { break-before: page; margin-top: 0; }
    .book h1, .book h2, .book h3, .book h4 { break-after: avoid; }
    .book figure, .book .person { break-inside: avoid; }
    .book figure img { max-height: 170mm; width: auto; max-width: 100%; margin: 0 auto; }
    .book .plates { display: block; }
    .book .plates figure { margin: 0 0 8mm; }
    .book .plates figure img { max-height: 105mm; }
  }
`;

function openChronicle() {
  const camp = openCampaign();
  if (!camp) return showToast("Connect to a campaign first.");
  closeSettings();
  openTablePopup("📖 Chronicle", { kind: "chronicle" }, `
    <div>Turn <strong>${escapeHtml(camp.name)}</strong> into an illustrated storybook, to keep, print or send to friends.</div>
    <div class="popup-note">It has every archived session, your heroes, the people you met, your quests and paintings. The session you're playing now joins once you press End &amp; Archive. Whispers are left out.</div>
    <div class="popup-note">A PDF copy is saved to Google Drive each time, with the date in its name.</div>
    <button class="gold" onclick="makeChronicle()">Make the Chronicle</button>
  `);
}

async function makeChronicle() {
  const popup = tablePopup;
  const stopped = () => tablePopup !== popup; // closed, or another pop-up opened
  const say = text => {
    const el = document.getElementById("chronicleStatus");
    if (el) el.textContent = text;
  };
  setTablePopupBody(`<div id="chronicleStatus" role="status">Gathering your story...</div><progress id="chronicleBar" max="1" value="0"></progress>
    <div class="popup-note">Pictures come from Google Drive, so this can take a few minutes. Keep this open.</div>`);
  try {
    const data = await apiFetch(campaignPath("/chronicle"));
    if (stopped()) return;
    const { images, failed } = await loadChroniclePictures(data, stopped, (done, total) => {
      say(`Loading pictures: ${done} of ${total}`);
      const bar = document.getElementById("chronicleBar");
      if (bar) bar.value = total ? done / total : 1;
    });
    if (stopped()) return;
    popup.name = data.campaign.name;
    popup.book = chronicleBookHtml(data, images);
    popup.notes = [
      data.sessions.length ? "" : "No session has been archived yet, so there are no story chapters. Press End & Archive after you play to add one.",
      data.recaps_missing ? `${data.recaps_missing} session recap${data.recaps_missing === 1 ? "" : "s"} couldn't be read from Drive.` : "",
      failed ? `${failed} picture${failed === 1 ? "" : "s"} couldn't be loaded. Make it again to retry.` : ""
    ].filter(Boolean);
    popup.path = campaignPath("/chronicle/pdf");
    popup.data = data;
    popup.images = { ...images };
    showChronicleReady();
    makeChroniclePdf();
  } catch (e) {
    if (stopped()) return;
    setTablePopupBody(`<div>Couldn't make the chronicle: ${escapeHtml(e.message)}</div><button class="gold" onclick="makeChronicle()">Try again</button>`);
  }
}

function showChronicleReady() {
  document.getElementById("tablePopup").classList.remove("wide");
  setTablePopupBody(`
    <div><strong>Your chronicle is ready.</strong></div>
    ${tablePopup.notes.map(n => `<div class="popup-note">⚠ ${escapeHtml(n)}</div>`).join("")}
    <button class="gold" onclick="readChronicle()">📖 Read it here</button>
    <button onclick="saveChronicle()">⬇ Save as a web page</button>
    <div id="chroniclePdf" class="chronicle-pdf" role="status">${chroniclePdfHtml()}</div>
    <div class="popup-note">The web page is one file that opens in any browser, even offline.</div>
  `);
}

// The server makes the PDF, because printing does nothing on an iPhone when the app is opened from the Home Screen
function chroniclePdfHtml() {
  const { state, file, savedAs, error } = tablePopup.pdf || {};
  const phone = matchMedia("(pointer: coarse)").matches;
  const print = phone ? "" : `<button onclick="printChronicle()">🖨 Print</button>`;
  if (state === "failed") return `${print}<div class="popup-note">⚠ Couldn't make the PDF: ${escapeHtml(error)}</div><button onclick="makeChroniclePdf()">Try the PDF again</button>`;
  if (state !== "ready") return `<button disabled>📄 Making the PDF...</button>${print}<div class="popup-note">A copy goes to Google Drive too. Keep the app open.</div>`;
  return `<button onclick="shareOrDownload(tablePopup.pdf.file)">📄 ${phone ? "Print, save or share the PDF" : "Save the PDF"}</button>${print}` + (error
    ? `<div class="popup-note">⚠ Couldn't save the PDF to Google Drive: ${escapeHtml(error)}</div><button onclick="makeChroniclePdf()">Try Google Drive again</button>`
    : `<div class="popup-note">✓ Saved to Google Drive as <strong>${escapeHtml(file.name)}</strong>, in ${escapeHtml(savedAs)}</div>`);
}

// Carries on if the pop-up is closed, and then says how it went in a toast
async function makeChroniclePdf() {
  const popup = tablePopup;
  const update = pdf => {
    popup.pdf = pdf;
    const el = document.getElementById("chroniclePdf");
    if (tablePopup === popup) { if (el) el.innerHTML = chroniclePdfHtml(); }
    else if (pdf.error) showToast(`Couldn't save the chronicle to Google Drive: ${pdf.error}`, 6000);
    else if (pdf.state === "ready") showToast("Chronicle saved to Google Drive.");
  };
  update({ state: "making" });
  try {
    popup.madeAt ||= chronicleStamp();
    const res = await apiFetch(popup.path, "POST", { html: await chroniclePageForPdf(popup), made_at: popup.madeAt });
    const bytes = Uint8Array.from(atob(res.pdf_base64), c => c.charCodeAt(0));
    update({
      state: "ready", file: new File([bytes], res.filename, { type: "application/pdf" }),
      savedAs: res.folder, error: res.saved_to_drive ? "" : res.drive_error || "unknown problem"
    });
  } catch (e) {
    update({ state: "failed", error: e.message });
  }
}

// The same book, with smaller pictures if it would be too big to send
async function chroniclePageForPdf(popup) {
  let page = chroniclePage(popup);
  for (const px of CHRONICLE_PDF_PX) {
    if (new Blob([page]).size <= CHRONICLE_PDF_BYTES) break;
    const images = {};
    for (const [key, url] of Object.entries(popup.images)) images[key] = await shrinkPicture(url, px);
    page = chroniclePage({ name: popup.name, book: chronicleBookHtml(popup.data, images) });
  }
  return page;
}

// "26-12-2026 15-30", because a file name can't have slashes or colons
function chronicleStamp() {
  const now = new Date();
  const two = n => String(n).padStart(2, "0");
  return `${fmtDateUK(now).replace(/\//g, "-")} ${two(now.getHours())}-${two(now.getMinutes())}`;
}

// Runs a few loads at a time. A picture that fails is left out, and counted.
async function loadChroniclePictures(data, stopped, onProgress) {
  if (chroniclePictures.campaignId !== config.campaignId) chroniclePictures = { campaignId: config.campaignId, images: {} };
  const { images } = chroniclePictures;
  const artIds = new Set([...data.sessions.map(s => s.recap_art_id), ...data.art.map(a => a.art_id)].filter(Boolean));
  const jobs = [
    ...data.characters.filter(c => c.has_portrait).map(c => ({ key: `char:${c.char_id}`, path: `/characters/${encodeURIComponent(c.char_id)}/portrait`, fresh: true })),
    ...data.npcs.filter(n => n.has_portrait).map(n => ({ key: `npc:${n.npc_id}`, path: `/npcs/${encodeURIComponent(n.npc_id)}/portrait`, fresh: true })),
    ...[...artIds].map(id => ({ key: `art:${id}`, path: `/art/${encodeURIComponent(id)}/image`, cached: galleryImageCache[id] }))
  ];
  let done = 0;
  let failed = 0;
  onProgress(0, jobs.length);
  const queue = [...jobs];
  const worker = async () => {
    while (queue.length && !stopped()) {
      const job = queue.shift();
      try {
        // A portrait can be repainted, so it's loaded again. Other pictures never change.
        if (job.fresh || !images[job.key]) {
          delete images[job.key];
          const url = job.cached || (await apiFetch(campaignPath(job.path))).image_data_url;
          if (!url) throw new Error("No picture");
          images[job.key] = await shrinkPicture(url);
        }
      } catch {
        failed += 1;
      }
      done += 1;
      if (!stopped()) onProgress(done, jobs.length);
    }
  };
  await Promise.all(Array.from({ length: CHRONICLE_LOADS_AT_ONCE }, worker));
  return { images, failed };
}

async function shrinkPicture(url, px = CHRONICLE_PICTURE_PX) {
  const img = new Image();
  img.src = url;
  await img.decode();
  const scale = Math.min(1, px / Math.max(img.naturalWidth, img.naturalHeight));
  const canvas = document.createElement("canvas");
  canvas.width = Math.round(img.naturalWidth * scale);
  canvas.height = Math.round(img.naturalHeight * scale);
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#fbf5e6"; // JPEG has no see-through parts
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
  return canvas.toDataURL("image/jpeg", 0.85);
}

// Recaps use headings and lists that the chat's renderMarkdown doesn't handle
function storyMarkdown(text) {
  const inline = s => escapeHtml(s)
    .replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>")
    .replace(/\*(.+?)\*/g, "<em>$1</em>");
  const out = [];
  let list = "";
  let para = [];
  const endPara = () => { if (para.length) out.push(`<p>${para.join("<br>")}</p>`); para = []; };
  const endList = () => { if (list) out.push(`</${list}>`); list = ""; };
  String(text || "").replace(/\r/g, "").split("\n").forEach(line => {
    const heading = line.match(/^\s*(#{1,6})\s+(.*)$/);
    const item = line.match(/^\s*(?:([-*•])|\d+[.)])\s+(.*)$/);
    if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) {
      endPara(); endList(); out.push("<hr>");
    } else if (heading) {
      endPara(); endList();
      const tag = heading[1].length <= 2 ? "h3" : "h4";
      out.push(`<${tag}>${inline(heading[2])}</${tag}>`);
    } else if (item) {
      endPara();
      const kind = item[1] ? "ul" : "ol";
      if (list !== kind) { endList(); out.push(`<${kind}>`); list = kind; }
      out.push(`<li>${inline(item[2])}</li>`);
    } else if (!line.trim()) {
      endPara(); endList();
    } else if (/^\s*>/.test(line)) {
      endPara(); endList(); out.push(`<blockquote>${inline(line.replace(/^\s*>\s?/, ""))}</blockquote>`);
    } else {
      endList(); para.push(inline(line.trim()));
    }
  });
  endPara();
  endList();
  return out.join("");
}

function chronicleBookHtml(data, images) {
  const camp = data.campaign;
  const esc = escapeHtml;
  const picture = (key, alt) => images[key] ? `<img src="${images[key]}" alt="${esc(alt)}">` : "";
  const plate = a => {
    const img = picture(`art:${a.art_id}`, a.title);
    return img ? `<figure>${img}<figcaption>${esc(a.title)}</figcaption></figure>` : "";
  };
  const plates = list => {
    const html = list.map(plate).join("");
    return html ? `<div class="plates">${html}</div>` : "";
  };
  const section = (title, html) => html ? `<section><h2>${title}</h2>${html}</section>` : "";

  const recapIds = new Set(data.sessions.map(s => s.recap_art_id).filter(Boolean));
  const chapters = new Set(data.sessions.map(s => s.session_number));
  const isMap = a => a.kind === "world_map" || a.kind === "local_map";
  const loose = data.art.filter(a => !isMap(a) && !recapIds.has(a.art_id) && !chapters.has(a.session_number));

  const coverId = [...data.sessions].reverse().map(s => s.recap_art_id).find(id => images[`art:${id}`]);
  const dates = data.sessions.length
    ? [data.sessions[0].started_at || data.sessions[0].ended_at, data.sessions.at(-1).ended_at].map(fmtDateUK)
    : [fmtDateUK(new Date())];

  const people = (list, prefix, id, describe) => list.map(x => `
    <div class="person">${picture(`${prefix}:${x[id]}`, x.name)}<div><h3>${esc(x.name)}</h3>${describe(x)}</div></div>`).join("");

  const sessionsHtml = data.sessions.map(s => `
    <section>
      <h2><span class="chapter-no">Session ${s.session_number}, ${fmtDateUK(s.ended_at)}</span>${esc(s.title || `Session ${s.session_number}`)}</h2>
      ${s.recap_markdown ? storyMarkdown(s.recap_markdown) : `<p class="small">The written recap for this session couldn't be found.</p>`}
      ${plates(data.art.filter(a => a.session_number === s.session_number && !isMap(a) && !recapIds.has(a.art_id)))}
      ${s.recap_art_id && s.recap_art_id !== coverId ? plate({ art_id: s.recap_art_id, title: "How the session ended" }) : ""}
    </section>`).join("");

  return `<main class="book">
    <header class="cover">
      ${coverId ? picture(`art:${coverId}`, camp.name) : ""}
      <h1>${esc(camp.name)}</h1>
      <p class="small">${[...new Set(dates)].join(" to ")}</p>
      ${data.characters.length ? `<p>The adventures of ${esc(data.characters.map(c => c.name).join(", ").replace(/, ([^,]*)$/, " and $1"))}</p>` : ""}
    </header>
    ${section("The Heroes", people(data.characters, "char", "char_id", c => `
      <p class="small">${esc([`Level ${c.level}`, c.race, c.char_class, c.subclass ? `(${c.subclass})` : ""].filter(Boolean).join(" "))}</p>
      ${c.visual_description ? `<p>${esc(c.visual_description)}</p>` : ""}${c.backstory ? `<p>${esc(c.backstory)}</p>` : ""}`))}
    ${sessionsHtml}
    ${section("The Story So Far", storyMarkdown(camp.master_summary))}
    ${section("People We Met", people(data.npcs, "npc", "npc_id", n => `
      <p class="small">${esc([n.role, n.location, n.status, n.friendliness_label].filter(Boolean).join(" • "))}</p>
      ${n.short_description ? `<p>${esc(n.short_description)}</p>` : ""}
      ${n.known_facts.length ? `<ul>${n.known_facts.map(f => `<li>${esc(f)}</li>`).join("")}</ul>` : ""}`))}
    ${section("Quests", data.quests.map(q => `<h3>${esc(q.name)}</h3>${q.status ? `<p class="small">${esc(q.status)}</p>` : ""}${q.notes ? `<p>${esc(q.notes)}</p>` : ""}`).join(""))}
    ${section("Promises, Grudges and Choices", (data.consequences || []).map(c => `<h3>${esc(c.title)}</h3><p class="small">${esc(`Session ${c.created_session}`)}${c.status === "open" ? "" : " • Settled"}</p>${c.details ? `<p>${esc(c.details)}</p>` : ""}${c.outcome ? `<p><em>${esc(c.outcome)}</em></p>` : ""}`).join(""))}
    ${section("Maps", plates(data.art.filter(isMap)))}
    ${section("More Paintings", plates(loose))}
  </main>`;
}

function chroniclePage({ name, book } = tablePopup) {
  return `<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1">` +
    `<title>${escapeHtml(name)}: Chronicle</title><style>html,body{margin:0;background:#fbf5e6}@page{size:A4;margin:15mm}@media print{html,body{background:none}}${CHRONICLE_CSS}</style></head><body>${book}</body></html>`;
}

function readChronicle() {
  document.getElementById("tablePopup").classList.add("wide");
  setTablePopupBody(`<div class="row-wrap"><button onclick="showChronicleReady()">← Back</button></div>
    <iframe class="chronicle-frame" title="Chronicle" sandbox=""></iframe>`);
  document.querySelector(".chronicle-frame").srcdoc = chroniclePage();
}

function saveChronicle() {
  const filename = `${tablePopup.name.replace(/[^\p{L}\p{N} _-]+/gu, "").trim() || "Campaign"} chronicle ${tablePopup.madeAt || chronicleStamp()}.html`;
  shareOrDownload(new File([chroniclePage()], filename, { type: "text/html" }));
}

async function shareOrDownload(file) {
  // On a phone the share sheet can print it, save to Files or send it on. A laptop just downloads it.
  if (matchMedia("(pointer: coarse)").matches && navigator.canShare?.({ files: [file] })) {
    try {
      await navigator.share({ files: [file] });
      return;
    } catch (e) {
      if (e.name === "AbortError") return;
    }
  }
  const link = document.createElement("a");
  link.href = URL.createObjectURL(file);
  link.download = file.name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 60000);
}

// Prints from this page, because iPhones can print the wrong thing from a frame.
// It has its own shadow root, so the app's styles and the book's can't mix.
async function printChronicle() {
  clearChroniclePrint();
  const holder = document.createElement("div");
  holder.id = "chroniclePrint";
  holder.attachShadow({ mode: "open" }).innerHTML = `<style>${CHRONICLE_CSS}</style>${tablePopup.book}`;
  document.body.appendChild(holder);
  await Promise.all([...holder.shadowRoot.querySelectorAll("img")].map(img => img.decode().catch(() => {})));
  if (holder.isConnected) window.print();
}

// It stays until the pop-up closes, because an iPhone may still be drawing the pages after print() returns
function clearChroniclePrint() {
  document.getElementById("chroniclePrint")?.remove();
}

/* --------------------------------------------------------------------------
   Boot
-------------------------------------------------------------------------- */

/* --------------------------------------------------------------------------
   Stage 17: Boss Moments, Chases, War Machines & Fight Difficulty
-------------------------------------------------------------------------- */

const FIGHT_DIFFICULTIES = {
  easy: ["Easy", "The heroes should win without much trouble."],
  medium: ["Medium", "A scare or two, but nobody should die. The usual choice."],
  hard: ["Hard", "Someone may drop, and careless play could be deadly."],
  deadly: ["Deadly", "Characters could die. Plan ahead or run."]
};
const RECENT_ENTRANCE_MS = 15 * 60 * 1000;

let bossPhases = {}; // the phase each boss was in at the last sync, so a change can be announced
let momentTimer = null;

function refreshStage17(state) {
  renderBossBar(state.bosses || []);
  renderChaseBar(state.chase);
  renderVehicles(state.vehicles || []);
  announceBosses(state.bosses || []);
  if (tablePopup?.kind === "vehicle") renderVehiclePopup();
}

function clearStage17() {
  bossPhases = {};
  closeMoment();
}

/* ---- Bosses ---- */

// "Seen" is kept on the device, so reopening the app doesn't replay an old entrance
function _seenBosses() {
  try { return JSON.parse(localStorage.getItem(`aidm_bosses_${config.campaignId}`)) || []; } catch { return []; }
}

function announceBosses(bosses) {
  const seen = _seenBosses();
  bosses.forEach(b => {
    const key = `${b.boss_id}@${b.created_at}`;
    const before = bossPhases[key];
    bossPhases[key] = b.phase;
    if (b.status !== "active") return;
    if (!seen.includes(key)) {
      localStorage.setItem(`aidm_bosses_${config.campaignId}`, JSON.stringify([...seen, key].slice(-20)));
      if (Date.now() - new Date(b.created_at).getTime() < RECENT_ENTRANCE_MS) {
        return showMoment({ artId: b.art_id, title: b.name, sub: b.epithet, text: b.entrance });
      }
    }
    if (before && b.phase > before) {
      showMoment({ artId: b.art_id, title: b.phase_name, sub: b.name, text: b.phase_text, seconds: 8 });
    }
  });
}

function showMoment({ artId, title, sub, text, seconds = tvMode ? 14 : 0 }) {
  const el = document.getElementById("bossMoment");
  clearTimeout(momentTimer);
  el.dataset.artId = artId || "";
  document.getElementById("bossMomentTitle").textContent = title;
  document.getElementById("bossMomentSub").textContent = sub || "";
  document.getElementById("bossMomentText").textContent = text || "";
  fillMomentPicture();
  el.classList.add("open");
  if (seconds) momentTimer = setTimeout(closeMoment, seconds * 1000);
}

// The painting usually arrives after the title, so this runs again whenever a picture loads
function fillMomentPicture() {
  const el = document.getElementById("bossMoment");
  const url = galleryImageCache[el.dataset.artId];
  const img = document.getElementById("bossMomentImg");
  if (url) img.src = url;
  else img.removeAttribute("src");
  el.classList.toggle("has-img", Boolean(url));
  // The book's pictures are often tall, so show all of one instead of filling the screen with its middle
  el.classList.toggle("from-book", Boolean((currentState?.recent_art || []).find(a => a.art_id === el.dataset.artId)?.book_picture));
}

function closeMoment() {
  clearTimeout(momentTimer);
  document.getElementById("bossMoment").classList.remove("open");
}

function bossHtml(b) {
  const pct = Math.max(0, Math.min(100, Math.round((b.hp / Math.max(1, b.max_hp)) * 100)));
  const art = galleryImageCache[b.art_id];
  const pips = Array.from({ length: b.legendary_max || 0 }, (_, i) => `<span class="${i < b.legendary_left ? "" : "used"}">◆</span>`).join("");
  const down = b.status === "defeated";
  return `
    <div class="boss-row${down ? " defeated" : ""}">
      ${art ? `<img src="${art}" alt="" data-title="${escapeHtml(b.name)}" onclick="openLightboxFromImg(this)" />` : ""}
      <div class="boss-info">
        <div class="row-wrap between">
          <strong>${down ? "☠" : "👑"} ${escapeHtml(b.name)}${b.phase_name && !down ? ` <span class="badge cond">${escapeHtml(b.phase_name)}</span>` : ""}</strong>
          <span class="boss-pips" title="Legendary actions left this round" aria-label="${Number(b.legendary_left)} legendary actions left">${down ? "" : pips}</span>
        </div>
        <div class="hp-bar-wrap"><div class="hp-bar-fill low" style="width:${pct}%"></div></div>
        <div class="meta-line">${down ? "Defeated" : `HP ${b.hp}/${b.max_hp}`}${b.epithet ? ` • ${escapeHtml(b.epithet)}` : ""}</div>
      </div>
    </div>`;
}

function renderBossBar(bosses) {
  // A beaten boss stays up until the fight ends
  bosses = bosses.filter(b => b.status === "active" || currentState?.combat?.active);
  const bar = document.getElementById("bossBar");
  bar.innerHTML = bosses.map(bossHtml).join("");
  bar.classList.toggle("active", bosses.length > 0);
  bosses.forEach(b => {
    const ready = (currentState?.recent_art || []).find(a => a.art_id === b.art_id && a.drive_file_id);
    if (ready && !galleryImageCache[b.art_id]) {
      fetchVisualArtifactImage(b.art_id, b.name, "boss").then(() => {
        if (galleryImageCache[b.art_id]) renderBossBar(currentState?.bosses || []);
      });
    }
  });
}

/* ---- Chases ---- */

function chaseGapText(chase) {
  if (chase.gap_ft == null) return "One side has stopped";
  if (chase.gap_ft <= 0) return "Caught up!";
  return `${chase.gap_ft} ft apart${chase.gap_ft >= chase.escape_ft ? " • getting away!" : ` • escapes at ${chase.escape_ft} ft`}`;
}

function chaseLanesHtml(chase) {
  const spots = chase.runners.map(r => r.position_ft);
  const start = Math.min(...spots);
  const span = Math.max(chase.escape_ft, Math.max(...spots) - start);
  return chase.runners.map(r => {
    const pct = Math.round(((r.position_ft - start) / span) * 100);
    const icon = r.kind === "vehicle" ? "🛞" : r.side === "quarry" ? "🏃" : r.kind === "player" ? "🗡" : "👹";
    const dashes = r.dashes_left == null ? "" : ` • ${r.dashes_left} dash${r.dashes_left === 1 ? "" : "es"} left`;
    return `
      <div class="chase-lane ${r.side}${r.running ? "" : " out"}">
        <div class="meta-line"><strong>${escapeHtml(r.name)}</strong> ${r.side === "quarry" ? "fleeing" : "chasing"}${r.running ? dashes : " • out"}</div>
        <div class="chase-track"><span style="left:${pct}%">${icon}</span></div>
      </div>`;
  }).join("");
}

function renderChaseBar(chase) {
  const bar = document.getElementById("chaseBar");
  bar.classList.toggle("active", Boolean(chase));
  if (!chase) {
    bar.innerHTML = "";
    return;
  }
  // Shut to begin with on a phone, where it would push the chat off the screen
  const open = bar.querySelector("details") ? bar.querySelector("details").open : window.innerWidth >= 900;
  const last = chase.log?.[chase.log.length - 1];
  bar.innerHTML = `
    <details ${open ? "open" : ""}>
      <summary>🏁 <strong>${escapeHtml(chase.title)}</strong> • Round ${Number(chase.round)} • ${escapeHtml(chaseGapText(chase))}</summary>
      ${chaseLanesHtml(chase)}
      ${last ? `<div class="popup-small">${escapeHtml(last.text)}</div>` : ""}
      <div class="row-wrap chase-prompts">
        <button class="xs" onclick="fillPrompt('I dash!')">Dash</button>
        <button class="xs" onclick="fillPrompt('I keep moving, and use my action to ')">Move and act</button>
        <button class="xs" onclick="fillPrompt('I try to lose them by ')">Lose them</button>
      </div>
    </details>`;
}

/* ---- War machines ---- */

function findVehicle(id) {
  return (currentState?.vehicles || []).find(v => v.vehicle_id === id);
}

function vehiclePath(id, tail = "") {
  return campaignPath(`/vehicles/${encodeURIComponent(id)}${tail}`);
}

function fmtHours(h) {
  return `${Math.round(Number(h) * 10) / 10} h`;
}

function soulCoins(c) {
  return (c?.inventory || []).reduce((n, item) => {
    if (!/\bsoul coins?\b/i.test(item)) return n;
    const count = /\d+/.exec(item);
    return n + (count ? Number(count[0]) : 1);
  }, 0);
}

function renderVehicles(vehicles) {
  document.getElementById("vehicleList").innerHTML = vehicles.map(v => {
    const pct = Math.max(0, Math.min(100, Math.round((v.hp / Math.max(1, v.max_hp)) * 100)));
    const crew = v.stations.filter(s => s.crew.name).map(s => `${s.crew.name} (${s.name})`);
    return `
      <div class="card vehicle-card${v.side === "enemy" ? " enemy" : ""}">
        <div class="row-wrap between">
          <strong>🛞 ${escapeHtml(v.name)}</strong>
          <span class="badge${v.status === "wrecked" || v.side === "enemy" ? " cond" : ""}">${v.status === "wrecked" ? "Wrecked" : v.side === "enemy" ? "Enemy" : escapeHtml(v.kind || "Vehicle")}</span>
        </div>
        <div class="hp-bar-wrap"><div class="hp-bar-fill ${pct <= 25 ? "low" : pct <= 55 ? "mid" : ""}" style="width:${pct}%"></div></div>
        <div class="row-wrap" style="font-size:0.8rem;">
          <span><strong>HP</strong> ${v.hp}/${v.max_hp}</span><span><strong>AC</strong> ${v.ac}</span><span><strong>Speed</strong> ${v.speed_ft} ft</span>
          ${v.uses_soul_coins ? `<span class="${v.fuel_hours > 0 ? "" : "fuel-empty"}"><strong>Fuel</strong> ${v.fuel_hours > 0 ? fmtHours(v.fuel_hours) : "empty"}</span>` : ""}
        </div>
        ${crew.length ? `<div class="popup-small">${escapeHtml(crew.join(", "))}</div>` : ""}
        ${v.mishaps.length ? `<div><span class="badge cond">⚠ ${v.mishaps.length} mishap${v.mishaps.length === 1 ? "" : "s"}</span></div>` : ""}
        <button class="sm" data-vehicle="${escapeHtml(v.vehicle_id)}" onclick="openVehicle(this.dataset.vehicle)">Crew, fuel &amp; repairs</button>
      </div>`;
  }).join("");
}

function openVehicle(id) {
  const v = findVehicle(id);
  if (!v) return showToast("That vehicle is gone.");
  const chars = currentState?.characters || [];
  const me = chars.find(c => c.name === getActiveSpeaker()) || chars[0];
  openTablePopup(`🛞 ${v.name}`, { kind: "vehicle", vehicleId: id, charId: me?.char_id || "" }, "");
  renderVehiclePopup();
}

function renderVehiclePopup() {
  const v = findVehicle(tablePopup.vehicleId);
  if (!v) return setTablePopupBody(`<div class="popup-note">This vehicle is gone.</div><button onclick="closeTablePopup()">Done</button>`);
  const chars = currentState?.characters || [];
  const me = chars.find(c => c.char_id === tablePopup.charId) || chars[0];
  const canAct = !currentState?.campaign?.archived;
  const canBoard = canAct && me && v.side !== "enemy";
  const isMe = seat => Boolean(me && seat.char_id === me.char_id);
  const aboard = v.stations.some(s => isMe(s.crew)) || v.passengers.some(isMe);
  const coins = soulCoins(me);

  const stations = v.stations.map(s => `
    <div class="offer-row">
      <div class="offer-text"><strong>${escapeHtml(s.name)}</strong>
        ${s.action ? `<div class="popup-note">${escapeHtml(s.action)}</div>` : ""}</div>
      ${s.crew.name ? `<span class="badge${isMe(s.crew) ? " gold" : ""}">${escapeHtml(s.crew.name)}</span>`
        : canBoard ? `<button data-station="${escapeHtml(s.station_id)}" onclick="seatVehicle(this.dataset.station)">Take it</button>` : `<span class="badge">Empty</span>`}
    </div>`).join("");

  setTablePopupBody(`
    ${v.description ? `<div>${escapeHtml(v.description)}</div>` : ""}
    <div class="stat-strip">
      <div class="stat-box"><div class="lbl">HP</div><div class="val">${v.hp}/${v.max_hp}</div></div>
      <div class="stat-box"><div class="lbl">AC</div><div class="val">${v.ac}</div></div>
      <div class="stat-box"><div class="lbl">Speed</div><div class="val">${v.speed_ft} ft</div></div>
      ${v.uses_soul_coins ? `<div class="stat-box"><div class="lbl">Fuel</div><div class="val">${fmtHours(v.fuel_hours)}</div></div>` : ""}
    </div>
    ${v.damage_threshold || v.mishap_threshold ? `<div class="popup-note">${[
      v.damage_threshold ? `Ignores any hit under ${v.damage_threshold} damage.` : "",
      v.mishap_threshold ? `A hit of ${v.mishap_threshold} or more breaks something.` : ""].filter(Boolean).join(" ")}</div>` : ""}
    ${canAct && chars.length ? `<div class="field"><label for="vehicleChar">Acting as</label>
      <select id="vehicleChar" onchange="tablePopup.charId = this.value; renderVehiclePopup()">${chars.map(c =>
        `<option value="${escapeHtml(c.char_id)}" ${c === me ? "selected" : ""}>${escapeHtml(charLabel(c))}</option>`).join("")}</select></div>` : ""}
    ${stations}
    ${v.passenger_seats || v.passengers.length ? `<div class="offer-row"><div class="offer-text"><strong>Passengers</strong>
      <div class="popup-note">${escapeHtml(v.passengers.map(p => p.name).join(", ") || "Nobody")} (${v.passengers.length} of ${v.passenger_seats})</div></div>
      ${canBoard && v.passengers.length < v.passenger_seats && !v.passengers.some(isMe) ? `<button onclick="seatVehicle('passenger')">Ride</button>` : ""}</div>` : ""}
    ${canBoard && aboard ? `<button class="sm" onclick="seatVehicle('')">${escapeHtml(me.name)} climbs out</button>` : ""}
    ${v.uses_soul_coins && canAct && me ? `<div class="popup-section"><h4>Furnace</h4>
      <div class="popup-note">Each soul coin burns for ${v.hours_per_coin} hours. ${escapeHtml(me.name)} has ${coins}.</div>
      <div class="row-wrap">
        <button class="gold" onclick="feedVehicle()" ${coins ? "" : "disabled"}>🪙 Feed in a soul coin</button>
        <button onclick="driveVehicle()" ${v.fuel_hours > 0 ? "" : "disabled"}>Use fuel...</button>
      </div></div>` : ""}
    ${v.mishaps.map(m => `<div class="offer-row"><div class="offer-text">⚠ ${escapeHtml(m.text)}</div>
      ${canAct ? `<button data-mishap="${escapeHtml(m.mishap_id)}" onclick="fixVehicle(this.dataset.mishap)">Fixed</button>` : ""}</div>`).join("")}
    ${canAct ? `<div class="row-wrap">
      <button onclick="hitVehicle(1)">Take damage...</button>
      <button class="emerald" onclick="hitVehicle(-1)">Repair...</button>
    </div>` : ""}
    ${v.log?.length ? `<div class="popup-section"><h4>So far</h4>${v.log.slice(-5).reverse().map(l => `<div class="popup-note">${escapeHtml(l.text)}</div>`).join("")}</div>` : ""}
    ${canAct ? `<div class="row-wrap">
      <button class="sm" onclick="openVehicleForm(tablePopup.vehicleId)">Edit</button>
      <button class="sm danger admin-only" onclick="openRemoveVehicle()">Remove</button>
    </div>` : ""}
  `);
}

async function useVehicle(tail, body) {
  const res = await runTableAction(() => apiFetch(vehiclePath(tablePopup.vehicleId, tail), "POST", body));
  if (res?.changes?.length) showToast(res.changes.join(" • "), 4000);
  return res;
}

function seatVehicle(stationId) {
  return useVehicle("/crew", { who: tablePopup.charId, station_id: stationId });
}

function feedVehicle() {
  return useVehicle("/soul-coin", { char_id: tablePopup.charId });
}

function _askNumber(question) {
  const typed = prompt(question);
  if (typed === null) return 0;
  const n = parseFloat(typed);
  if (n > 0) return n;
  showToast("Enter a number above 0.");
  return 0;
}

function driveVehicle() {
  const hours = _askNumber("How many hours did you drive?");
  if (hours) return useVehicle("/tend", { hours_driven: hours });
}

function fixVehicle(mishapId) {
  return useVehicle("/tend", { fix_mishap: mishapId });
}

async function hitVehicle(sign) {
  const amount = Math.round(_askNumber(sign > 0 ? "How much damage did this one hit do?" : "How many hit points were repaired?"));
  if (!amount) return;
  const res = await useVehicle("/damage", { amount: amount * sign });
  if (res?.mishap) fillPrompt(`${res.vehicle.name} took ${amount} damage in one hit. What breaks?`);
}

function openVehicleForm(id = "") {
  const v = id ? findVehicle(id) : null;
  const num = (field, label, value) => `<div class="field"><label for="${field}">${label}</label><input id="${field}" type="number" min="0" inputmode="numeric" value="${value}" /></div>`;
  openTablePopup(v ? `Edit ${v.name}` : "Add a vehicle", { kind: "vehicle-form", vehicleId: id }, `
    <div class="popup-note">The DM adds war machines when they turn up in the story. Use this to add one yourself or correct its numbers.</div>
    <div class="field"><label for="vehName">Name</label><input id="vehName" maxlength="80" value="${escapeHtml(v?.name || "")}" ${v ? "readonly" : ""} /></div>
    <div class="field"><label for="vehKind">Type (optional)</label><input id="vehKind" maxlength="80" value="${escapeHtml(v?.kind || "")}" /></div>
    <div class="number-grid">
      ${num("vehHp", "Max HP", v?.max_hp ?? 30)}${num("vehAc", "AC", v?.ac ?? 15)}${num("vehSpeed", "Speed (ft)", v?.speed_ft ?? 60)}
      ${num("vehDt", "Damage threshold", v?.damage_threshold ?? 0)}${num("vehMt", "Mishap threshold", v?.mishap_threshold ?? 0)}${num("vehSeats", "Passenger seats", v?.passenger_seats ?? 0)}
    </div>
    <label class="split-name"><input id="vehCoins" type="checkbox" ${v && !v.uses_soul_coins ? "" : "checked"} /> Runs on soul coins</label>
    ${num("vehHours", "Hours one soul coin lasts", v?.hours_per_coin ?? 24)}
    <div class="field"><label for="vehStations">Crew stations, one per line, as "Name: what they can do"</label>
      <textarea id="vehStations" rows="4">${escapeHtml(v ? v.stations.map(s => s.action ? `${s.name}: ${s.action}` : s.name).join("\n") : "Helm: Drive and steer")}</textarea></div>
    <button class="primary" onclick="submitVehicle()">Save</button>
  `);
}

async function submitVehicle() {
  const text = id => document.getElementById(id).value.trim();
  const num = id => Math.max(0, parseInt(text(id), 10) || 0);
  const old = findVehicle(tablePopup.vehicleId);
  if (!text("vehName") || !num("vehHp")) return showToast("Give it a name and hit points.");
  if (!old && (currentState?.vehicles || []).some(v => sameName(v.name, text("vehName")))) return showToast("There's already a vehicle with that name.");
  const res = await runTableAction(() => apiFetch(campaignPath("/vehicles"), "POST", {
    vehicle_id: old?.vehicle_id || "", name: text("vehName"), kind: text("vehKind"), description: old?.description || "",
    side: old?.side || "party",
    max_hp: num("vehHp"), ac: num("vehAc"), speed_ft: num("vehSpeed"), damage_threshold: num("vehDt"),
    mishap_threshold: num("vehMt"), passenger_seats: num("vehSeats"), hours_per_coin: Math.max(1, num("vehHours")),
    uses_soul_coins: document.getElementById("vehCoins").checked,
    stations: text("vehStations").split("\n").map(line => line.trim()).filter(Boolean).map(line => {
      const [name, ...rest] = line.split(":");
      return { name: name.trim(), action: rest.join(":").trim() };
    })
  }));
  if (res) openVehicle(res.vehicle_id);
}

function openRemoveVehicle() {
  const v = findVehicle(tablePopup.vehicleId);
  if (!v) return;
  openTablePopup(`Remove ${v.name}?`, { kind: "vehicle-remove", vehicleId: v.vehicle_id }, `
    <div>This removes the vehicle, its fuel and its crew list for everyone. The characters aboard, and their soul coins, are kept.</div>
    ${confirmFieldHtml(v.name, "Remove it", "submitRemoveVehicle()")}
  `);
}

async function submitRemoveVehicle() {
  const path = `${vehiclePath(tablePopup.vehicleId)}?confirm=${encodeURIComponent(typedName())}`;
  if (await runTableAction(() => apiFetch(path, "DELETE"))) closeTablePopup();
}

/* ---- How tough fights should be ---- */

function openFightDifficulty() {
  const camp = openCampaign();
  if (!camp) return;
  closeSettings();
  const now = camp.fight_difficulty || "medium";
  openTablePopup("⚔ Fight Difficulty", { kind: "difficulty" }, `
    <div class="popup-note">The DM checks each planned fight against your party before it starts, and aims for this. It can still go harder for a big moment, or if you pick a fight you shouldn't.</div>
    ${Object.entries(FIGHT_DIFFICULTIES).map(([id, [name, about]]) => `
      <button class="choice-wide ${id === now ? "gold" : ""}" aria-pressed="${id === now}" onclick="saveFightDifficulty('${id}')"><strong>${name}</strong><br />${about}</button>`).join("")}
  `);
}

function saveFightDifficulty(level) {
  return runCampaignAction(async () => {
    await apiFetch(campaignPath(), "PATCH", { fight_difficulty: level });
    closeTablePopup();
    await refreshState(true);
    showToast(`Fights will aim for ${FIGHT_DIFFICULTIES[level][0].toLowerCase()}.`);
  });
}

/* --------------------------------------------------------------------------
   Stage 18: NPC Voices, Letters, "What Do We Know?", Soundscapes & TV Screen
-------------------------------------------------------------------------- */

function refreshStage18(state) {
  renderLetters(state.letters || []);
  maybeShowLetter(state.letters || []);
  followStorySound();
  if (tablePopup?.kind === "tv") renderTvRemote();
  if (tablePopup?.kind === "ambience") updateAmbienceUi();
  if (tvMode) renderTv();
}

function clearStage18() {
  lettersOffered.clear();
  Object.keys(ambience.layers).filter(id => id.startsWith("story:")).forEach(stopAmbienceLayer);
  ambience.following = "";
  updateAmbienceUi();
  tvShown = "";
  tvJump = null;
  if (tvMode) closeTvDetails();
}

/* ---- NPC voices ---- */

const VOICE_PARTS = {
  tone: ["Voice", [["", "Either"], ["feminine", "Feminine"], ["masculine", "Masculine"]]],
  pitch: ["Pitch", [["", "Normal"], ["deep", "Deep"], ["high", "High"]]],
  pace: ["Pace", [["", "Normal"], ["slow", "Slow"], ["quick", "Quick"]]]
};
// Devices don't say which of their voices are which, so this goes by the names Apple, Google and Microsoft use
const FEMININE_VOICES = /female|kate|serena|martha|catherine|karen|moira|tessa|samantha|nicky|fiona|flo\b|sandy|shelley|grandma|kathy|stephanie|allison|ava\b|susan|victoria|zoe|hazel|libby|sonia|maisie|zira|aria|jenny|michelle|natasha|clara|emily|isha|veena|joelle|noelle/i;
const MASCULINE_VOICES = /\bmale|daniel|arthur|gordon|oliver|fred\b|rishi|aaron|reed|rocko|eddy|grandpa|martin|george|ryan|thomas|david|mark\b|guy\b|christopher|eric|james|william|liam|alex\b|tom\b|nathan|evan|lee\b|jamie/i;
const NOVELTY_VOICES = /albert|bad news|bahh|bells|boing|bubbles|cellos|good news|jester|organ|superstar|trinoids|whisper|wobble|zarvox|junior|ralph/i;

function narratorVoice() {
  return availableVoices.find(v => v.name === prefs.ttsVoiceName)
    || availableVoices.find(v => v.lang.toLowerCase().startsWith("en-gb"))
    || availableVoices.find(v => v.lang.toLowerCase().startsWith("en"))
    || null;
}

function _nameNumber(name) {
  let n = 7;
  for (const ch of String(name).toLowerCase()) n = (n * 31 + ch.codePointAt(0)) >>> 0;
  return n;
}

// The same name always gets the same voice on this device. Pitch and pace set apart those who have to share one.
function voiceFor(name, wanted = {}) {
  const number = _nameNumber(name);
  const narrator = narratorVoice();
  const usable = availableVoices.filter(v => v.lang.toLowerCase().startsWith("en") && !NOVELTY_VOICES.test(v.name) && v !== narrator);
  const isRight = { feminine: v => FEMININE_VOICES.test(v.name), masculine: v => MASCULINE_VOICES.test(v.name) && !/female/i.test(v.name) }[wanted.tone];
  const matching = isRight ? usable.filter(isRight) : usable;
  const british = matching.filter(v => /^en[-_](gb|ie|scotland)/i.test(v.lang));
  const pool = british.length > 2 ? british : matching;
  let pitch = 0.92 + (number % 5) * 0.04;
  if (isRight && !matching.length) pitch *= wanted.tone === "feminine" ? 1.25 : 0.8;
  if (wanted.pitch === "deep") pitch *= 0.72;
  if (wanted.pitch === "high") pitch *= 1.35;
  return {
    voice: pool.length ? pool[(number >>> 3) % pool.length] : narrator,
    pitch: Math.max(0.4, Math.min(1.8, pitch)),
    rate: speechRate() * ({ slow: 0.84, quick: 1.16 }[wanted.pace] || 1)
  };
}

// The DM writes an NPC's words as **Name:** "...", in a paragraph of their own
function speechParts(raw) {
  const plain = { voice: narratorVoice(), pitch: 1, rate: speechRate() };
  const parts = [];
  const say = (text, how) => {
    const clean = cleanTextForSpeech(text);
    if (/[\p{L}\p{N}]/u.test(clean)) splitSpeechChunks(clean).forEach(chunk => parts.push({ ...how, text: chunk }));
  };
  const text = String(raw || "").replace(/\*\*AVAILABLE[\s\S]*$/i, "");
  if (!prefs.npcVoices) {
    say(text, plain);
    return parts;
  }
  let narration = "";
  text.split(/\n+/).forEach(line => {
    const match = /^\s*\*\*([^*]{1,60}?):?\*\*\s*:?\s*(.*["“].*)$/.exec(line);
    if (!match) {
      narration += `${line}\n`;
      return;
    }
    say(narration, plain);
    narration = "";
    const name = match[1].trim();
    const npc = (currentState?.npcs || []).find(n => sameName(n.name, name));
    const theirs = voiceFor(npc?.name || name, npc?.voice || {});
    // Inside the quotes is the NPC. Anything between them, such as "she says, smiling", is the narrator.
    match[2].split(/(["“][^"”]*["”]?)/).forEach(bit => say(bit, /^["“]/.test(bit) ? theirs : plain));
  });
  say(narration, plain);
  return parts;
}

function npcVoiceHtml(n) {
  const id = escapeHtml(n.npc_id || n.entity_id);
  const voice = n.voice || {};
  const manner = `
      <div class="field"><label for="npcVoice_manner">How they talk (for the AI voices)</label>
        <input id="npcVoice_manner" maxlength="120" data-npc="${id}" value="${escapeHtml(voice.manner || "")}" placeholder="e.g. elderly, Scottish, gruff, impatient" onchange="saveNpcVoice(this.dataset.npc)" /></div>`;
  if (aiVoicesOn()) return aiVoiceHtml("npc", n.npc_id || n.entity_id, manner);
  const about = Object.entries(VOICE_PARTS).map(([part, [, choices]]) => voice[part] && choices.find(([value]) => value === voice[part])?.[1]).filter(Boolean);
  return `
    <div class="sheet-section">
      <div class="row-wrap between">
        <h4 style="border:none; padding:0;">Voice</h4>
        <button class="xs" data-npc="${id}" onclick="testNpcVoice(this.dataset.npc)">🔊 Test</button>
      </div>
      <div class="voice-about">${escapeHtml([about.join(", ").toLowerCase(), voice.manner].filter(Boolean).map(t => t[0].toUpperCase() + t.slice(1)).join(". ") || "Nothing set yet.")}</div>
      <div class="number-grid">${Object.entries(VOICE_PARTS).map(([part, [label, choices]]) => `
        <div class="field"><label for="npcVoice_${part}">${label}</label>
          <select id="npcVoice_${part}" data-npc="${id}" onchange="saveNpcVoice(this.dataset.npc)">${choices.map(([value, text]) =>
            `<option value="${value}" ${value === (voice[part] || "") ? "selected" : ""}>${text}</option>`).join("")}</select></div>`).join("")}
      </div>
      ${manner}
    </div>`;
}

function saveNpcVoice(npcId) {
  // With the AI voices on, the three device settings aren't there to read, so they stay as they are
  const old = findNpc(npcId)?.voice || {};
  const voice = Object.fromEntries(Object.keys(VOICE_PARTS).map(part => [part, document.getElementById(`npcVoice_${part}`)?.value ?? old[part] ?? ""]));
  voice.manner = document.getElementById("npcVoice_manner").value.trim();
  return patchNpcRecord(npcId, { voice });
}

function testNpcVoice(npcId) {
  const npc = findNpc(npcId);
  if (!npc) return;
  speakParts([{ ...voiceFor(npc.name, npc.voice || {}), text: `I am ${npc.name}. Choose your next words with care.` }]);
}

/* ---- Letters, dreams & omens ---- */

const LETTER_KINDS = {
  letter: ["✉️", "A letter"], dream: ["🌙", "A dream"], omen: ["🕯", "An omen"], message: ["💬", "A message"]
};
const lettersOffered = new Set(); // asked about once each time the app is opened

function isMyLetter(l) {
  return sameName(l.char_name, getActiveSpeaker());
}

function renderLetters(letters) {
  document.getElementById("letterSection").style.display = letters.length ? "" : "none";
  document.getElementById("letterList").innerHTML = letters.map(l => {
    const [icon, label] = LETTER_KINDS[l.kind] || LETTER_KINDS.letter;
    const unread = isMyLetter(l) && !l.read_at;
    return `
      <div class="card thread-card${l.is_private ? " private" : ""}">
        <div class="row-wrap between">
          <strong>${icon} ${escapeHtml(l.title)}${privateBadge(l.is_private)}</strong>
          ${unread ? `<span class="badge gold">New</span>` : ""}
        </div>
        <div class="meta-line">${escapeHtml([`${label} to ${l.char_name}`, `Session ${l.deliver_session}`].join(" • "))}</div>
        <button class="sm" data-letter="${escapeHtml(l.letter_id)}" onclick="openLetter(this.dataset.letter)">Open</button>
      </div>`;
  }).join("");
}

function maybeShowLetter(letters) {
  if (tvMode || tablePopup || tourHolds() || document.querySelector(".modal-backdrop.open")) return;
  const letter = letters.find(l => isMyLetter(l) && !l.read_at && !lettersOffered.has(l.letter_id));
  if (!letter) return;
  lettersOffered.add(letter.letter_id);
  const [icon, label] = LETTER_KINDS[letter.kind] || LETTER_KINDS.letter;
  // It doesn't open by itself, in case someone else is looking at this screen
  openTablePopup(`${icon} ${label} for ${letter.char_name}`, { kind: "letter-arrived" }, `
    <div>Something has reached ${escapeHtml(letter.char_name)}. Only you can read it, so open it when nobody is looking over your shoulder.</div>
    <button class="gold" data-letter="${escapeHtml(letter.letter_id)}" onclick="openLetter(this.dataset.letter)">Open it</button>
    <button onclick="closeTablePopup()">Later</button>
    <div class="popup-note">It's kept in Lore, under Threads.</div>
  `);
}

function openLetter(letterId) {
  const l = (currentState?.letters || []).find(x => x.letter_id === letterId);
  if (!l) return showToast("That message is gone.");
  const [icon, label] = LETTER_KINDS[l.kind] || LETTER_KINDS.letter;
  const canAct = isMyLetter(l) && !currentState?.campaign?.archived;
  openTablePopup(`${icon} ${l.title}`, { kind: "letter", letterId }, `
    <div class="letter-page ${escapeHtml(l.kind)}">
      ${escapeHtml(l.text).split(/\n+/).map(p => `<p>${p}</p>`).join("")}
      ${l.sender ? `<p class="letter-sender">${escapeHtml(l.sender)}</p>` : ""}
    </div>
    <div class="popup-note">${label} to ${escapeHtml(l.char_name)}. ${l.shared ? "Shared with the party." : "Only you can see this."}</div>
    ${canAct ? `<div class="row-wrap">
      <button class="private-btn" onclick="whisperAboutLetter()">🤫 Whisper to the DM about it</button>
      ${l.shared ? "" : `<button onclick="askShareLetter()">Show the party...</button>`}
    </div>` : ""}
  `);
  if (canAct && !l.read_at) {
    apiFetch(campaignPath(`/letters/${encodeURIComponent(letterId)}/read${viewerQuery()}`), "POST")
      .then(read => { l.read_at = read.read_at; renderLetters(currentState?.letters || []); })
      .catch(() => { /* it stays marked as new */ });
  }
}

function whisperAboutLetter() {
  const l = (currentState?.letters || []).find(x => x.letter_id === tablePopup.letterId);
  if (l) whisperPrompt(`About ${l.kind === "letter" ? "the" : "my"} ${l.kind} "${l.title}": `);
}

function askShareLetter() {
  const l = (currentState?.letters || []).find(x => x.letter_id === tablePopup.letterId);
  if (!l) return;
  openTablePopup("Show the party?", { kind: "letter-share", letterId: l.letter_id }, `
    <div>Everyone will be able to read "${escapeHtml(l.title)}". You can't take it back.</div>
    <button class="gold" onclick="shareLetter()">Show everyone</button>
    <button data-letter="${escapeHtml(l.letter_id)}" onclick="openLetter(this.dataset.letter)">Keep it private</button>
  `);
}

async function shareLetter() {
  const id = tablePopup.letterId;
  const done = await runTableAction(() => apiFetch(campaignPath(`/letters/${encodeURIComponent(id)}/share${viewerQuery()}`), "POST"));
  if (done) openLetter(id);
}

/* ---- What do we know about...? ---- */

const KNOW_KINDS = {
  npc: "🎭 Person", quest: "📜 Quest", promise: "🤝 Promise", grudge: "💢 Grudge", choice: "⚖️ Choice", debt: "💰 Debt",
  rumour: "👂 Rumour", contract: "🔥 Your contract", letter: "✉️ Letter", dream: "🌙 Dream", omen: "🕯 Omen", message: "💬 Message",
  picture: "🖼 Picture", place: "📍 Place", story: "📖 Story so far", recap: "📖 Recap", chat: "💬 At the table"
};

function openKnow(query = "") {
  openTablePopup("🔎 What do we know about...?", { kind: "know", query: "" }, `
    <form class="row-wrap" onsubmit="event.preventDefault(); searchKnown()">
      <input id="knowQuery" value="${escapeHtml(query)}" placeholder="A person, place or thing" enterkeyhint="search" style="flex:1; min-width:150px;" />
      <button class="gold">Search</button>
    </form>
    <div id="knowResults"><div class="popup-note">Searches everything ${escapeHtml(getActiveSpeaker() === "Party" ? "the party" : getActiveSpeaker())} has been told, in every session. It never looks in the adventure book.</div></div>
  `);
  if (query.trim()) searchKnown();
  else document.getElementById("knowQuery").focus();
}

function openKnowFromLore(event) {
  event.preventDefault();
  const box = document.getElementById("loreKnowQuery");
  openKnow(box.value);
  box.value = "";
}

// Only shows a reply if the same person is still looking at the same search
async function _askKnown(query, work) {
  const popup = tablePopup;
  const viewer = getActiveSpeaker();
  popup.query = query;
  try {
    const res = await work();
    return tablePopup === popup && popup.query === query && viewer === getActiveSpeaker() ? res : null;
  } catch (e) {
    if (tablePopup === popup && popup.query === query) document.getElementById("knowResults").innerHTML = `<div class="popup-note">${escapeHtml(e.message)}</div>`;
    return null;
  }
}

function markWords(text, query) {
  const words = [...new Set(query.toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) || [])]
    .filter(w => !/^(the|and|who|what|where|when|why|how|does|did|know|about|are|was|were|for|with|our|has|have)$/.test(w));
  if (!words.length) return escapeHtml(text);
  return String(text).split(new RegExp(`(${words.join("|")})`, "gi"))
    .map((bit, i) => i % 2 ? `<mark>${escapeHtml(bit)}</mark>` : escapeHtml(bit)).join("");
}

async function searchKnown() {
  const query = document.getElementById("knowQuery").value.trim();
  if (!query) return;
  document.getElementById("knowQuery").blur();
  document.getElementById("knowResults").innerHTML = `<div class="popup-note">Looking through your notes...</div>`;
  const found = await _askKnown(query, () => apiFetch(campaignPath(`/know${viewerQuery()}&q=${encodeURIComponent(query)}`)));
  if (!found) return;
  document.getElementById("knowResults").innerHTML = found.results.length ? `
    <div id="knowAnswer"><button class="gold" onclick="sumUpKnown()">✨ Sum it up</button></div>
    ${found.results.map(r => `
      <div class="know-result${r.is_private ? " private" : ""}">
        <div class="row-wrap between">
          <strong>${escapeHtml(r.title)}${privateBadge(r.is_private)}</strong>
          <span class="badge">${KNOW_KINDS[r.kind] || escapeHtml(r.kind)}${r.session && !["chat", "recap"].includes(r.kind) ? ` • S${Number(r.session)}` : ""}</span>
        </div>
        ${r.text ? `<div class="thread-text">${markWords(r.text.replace(/\*\*|^#+ /g, ""), query)}</div>` : ""}
        ${r.kind === "npc" ? `<button class="sm" data-npc="${escapeHtml(r.id)}" onclick="closeTablePopup(); openNpcDossier(this.dataset.npc)">Open dossier</button>` : ""}
        ${r.kind === "picture" ? `<button class="sm" data-art="${escapeHtml(r.id)}" onclick="openGalleryArt(this.dataset.art)">Look at it</button>` : ""}
      </div>`).join("")}
    ${found.more ? `<div class="popup-note">And ${found.more} more. Add another word to narrow it down.</div>` : ""}`
    : `<div class="popup-note">Nothing about that has come up yet. Try a different name or spelling.</div>`;
}

async function sumUpKnown() {
  const query = tablePopup.query;
  document.getElementById("knowAnswer").innerHTML = `<div class="popup-note">${shimmerHtml("Reading your notes")}</div>`;
  const found = await _askKnown(query, () => apiFetch(campaignPath(`/know/ask${viewerQuery()}`), "POST", { query }));
  const box = document.getElementById("knowAnswer");
  if (found && box) box.innerHTML = `<div class="know-answer">${renderMarkdown(found.answer)}</div>`;
}

/* ---- Soundscapes made for this story ---- */

const SOUND_TONE = { low: 0.6, mid: 1, high: 1.65 };
const SOUND_PACE = { slow: 0.55, normal: 1, fast: 1.7 };

function playTone(out, at, freq, seconds, loud, { type = "sine", to = freq, attack = 0.01 } = {}) {
  const osc = ambience.ctx.createOscillator();
  const g = ambience.ctx.createGain();
  osc.type = type;
  osc.frequency.setValueAtTime(freq, at);
  osc.frequency.exponentialRampToValueAtTime(to, at + seconds);
  g.gain.setValueAtTime(0.0001, at);
  g.gain.exponentialRampToValueAtTime(loud, at + attack);
  g.gain.exponentialRampToValueAtTime(0.0001, at + seconds);
  osc.connect(g).connect(out);
  osc.start(at);
  osc.stop(at + seconds + 0.05);
}

function addHum(part, freq, gain, type = "sawtooth", cutoff = 260) {
  const osc = ambience.ctx.createOscillator();
  const filter = ambience.ctx.createBiquadFilter();
  const g = ambience.ctx.createGain();
  osc.type = type;
  osc.frequency.value = freq;
  filter.frequency.value = cutoff;
  g.gain.value = gain;
  osc.connect(filter).connect(g).connect(part.out);
  osc.start();
  part.sources.push(osc);
  return g;
}

// Each builds one sound. t is how high it is, p how quick. A returned function plays one event and says how long to wait.
// The DM picks from these by name, so keep the names the same as SOUNDS in the backend's table_engine.py.
const SOUND_BLOCKS = {
  wind(part, t, p) {
    const n = addNoise(part, "brown", "bandpass", 340 * t, 1.4, 1.2);
    addWobble(part, n.filter.frequency, 0.08 * p, 150 * t);
    addWobble(part, n.g.gain, 0.11 * p, 0.6);
  },
  howl(part, t, p) {
    const n = addNoise(part, "white", "bandpass", 640 * t, 16, 1.1);
    addWobble(part, n.filter.frequency, 0.06 * p, 220 * t);
    addWobble(part, n.g.gain, 0.09 * p, 0.8);
  },
  water(part, t, p) {
    const n = addNoise(part, "white", "bandpass", 900 * t, 0.8, 0.22);
    addWobble(part, n.filter.frequency, 0.5 * p, 260 * t);
    addNoise(part, "brown", "lowpass", 300 * t, 0.4, 0.5);
    return at => { const f = (420 + Math.random() * 500) * t; playTone(part.out, at, f, 0.09, 0.09, { to: f * 1.5 }); return (0.05 + Math.random() * 0.35) / p; };
  },
  waves(part, t, p) {
    const n = addNoise(part, "white", "lowpass", 900 * t, 0.3, 0.2);
    addWobble(part, n.g.gain, 0.11 * p, 0.17);
    addWobble(part, n.filter.frequency, 0.11 * p, 550 * t);
    addNoise(part, "brown", "lowpass", 160 * t, 0.4, 0.6);
  },
  drips: (part, t, p) => at => {
    const f = (900 + Math.random() * 900) * t;
    playTone(part.out, at, f, 0.16, 0.35, { to: f * 0.6 });
    playTone(part.out, at + 0.19, f, 0.2, 0.09, { to: f * 0.6 }); // the echo
    return (0.5 + Math.random() * 3) / p;
  },
  rain(part, t, p) {
    addNoise(part, "white", "bandpass", 3000 * t, 0.4, 0.17);
    addNoise(part, "brown", "highpass", 260 * t, 0.3, 0.45);
    return at => { playCrackle(part, at, 2400 * t, 6000 * t, 0.25); return (0.02 + Math.random() * 0.12) / p; };
  },
  thunder: (part, t, p) => at => {
    const src = ambience.ctx.createBufferSource();
    const filter = ambience.ctx.createBiquadFilter();
    const g = ambience.ctx.createGain();
    src.buffer = ambience.noise.brown;
    filter.frequency.setValueAtTime(420 * t, at);
    filter.frequency.exponentialRampToValueAtTime(70 * t, at + 4);
    g.gain.setValueAtTime(0.0001, at);
    g.gain.exponentialRampToValueAtTime(0.9 + Math.random() * 0.8, at + 0.12 + Math.random() * 0.5);
    g.gain.exponentialRampToValueAtTime(0.0001, at + 4.5);
    src.connect(filter).connect(g).connect(part.out);
    src.start(at, Math.random() * 1.2, 4.6);
    return (9 + Math.random() * 22) / p;
  },
  fire(part, t, p) {
    addNoise(part, "brown", "lowpass", 230 * t, 0.5, 0.5);
    return at => { playCrackle(part, at, 1000 * t, 4200 * t, 0.9); return (0.05 + Math.random() ** 2 * 0.9) / p; };
  },
  rumble(part, t, p) {
    const n = addNoise(part, "brown", "lowpass", 95 * t, 0.7, 1.5);
    addWobble(part, n.g.gain, 0.13 * p, 0.7);
  },
  drone(part, t, p) {
    [55, 82.4, 110.6].forEach((f, i) => addWobble(part, addHum(part, f * t, 0.12).gain, (0.05 + i * 0.023) * p, 0.07));
  },
  birds: (part, t, p) => at => {
    const f = (2100 + Math.random() * 1500) * t;
    const notes = 2 + Math.floor(Math.random() * 4);
    for (let i = 0; i < notes; i++) playTone(part.out, at + i * 0.13 / p, f * (1 + Math.random() * 0.2), 0.1, 0.3, { to: f * (0.8 + Math.random() * 0.5) });
    return (1 + Math.random() * 4) / p;
  },
  insects(part, t, p) {
    const g = addHum(part, 4100 * t, 0.02, "triangle", 9000);
    addWobble(part, g.gain, 13 * p, 0.02);
    return at => { for (let i = 0; i < 4; i++) playTone(part.out, at + i * 0.055, 4600 * t, 0.04, 0.12); return (0.5 + Math.random() * 1.2) / p; };
  },
  crowd(part, t, p) {
    [380, 620, 900].forEach((f, i) => {
      const n = addNoise(part, "brown", "bandpass", f * t, 2, 0.7 - i * 0.15);
      addWobble(part, n.g.gain, (0.31 + i * 0.27) * p, 0.35 - i * 0.08);
      addWobble(part, n.filter.frequency, (0.7 + i * 0.4) * p, 90 * t);
    });
  },
  bells: (part, t, p) => at => {
    [1, 2.01, 2.76, 5.4].forEach((k, i) => playTone(part.out, at, 262 * t * k, 4.5 / (i + 1), 0.3 / (i + 1)));
    return (4 + Math.random() * 6) / p;
  },
  chains: (part, t, p) => at => {
    for (let i = 0, n = 4 + Math.floor(Math.random() * 6); i < n; i++) {
      const when = at + i * (0.05 + Math.random() * 0.05);
      playCrackle(part, when, 2600 * t, 5200 * t, 2);
      playTone(part.out, when, (1700 + Math.random() * 1500) * t, 0.12, 0.2, { type: "triangle" });
    }
    return (2.5 + Math.random() * 6) / p;
  },
  whispers(part, t, p) {
    [2300, 3400].forEach((f, i) => {
      const n = addNoise(part, "white", "bandpass", f * t, 5, 0.2);
      addWobble(part, n.g.gain, (2.3 + i * 1.4) * p, 0.17);
      addWobble(part, n.filter.frequency, (0.9 + i * 0.7) * p, 700 * t);
    });
  },
  heartbeat: (part, t, p) => at => {
    playTone(part.out, at, 62 * t, 0.2, 0.9, { to: 40 * t });
    playTone(part.out, at + 0.27 / p, 54 * t, 0.22, 0.65, { to: 36 * t });
    return 1.15 / p;
  },
  machinery(part, t, p) {
    addWobble(part, addHum(part, 46 * t, 0.2, "square", 190).gain, 3.1 * p, 0.1);
    return at => { playCrackle(part, at, 500 * t, 1100 * t, 1.1); playTone(part.out, at, 95 * t, 0.13, 0.5, { to: 50 * t }); return 0.62 / p; };
  },
  footsteps: (part, t, p) => at => {
    playTone(part.out, at, 85 * t, 0.11, 0.55, { to: 45 * t });
    playCrackle(part, at, 300 * t, 900 * t, 0.6);
    return (0.58 + Math.random() * 0.06) / p;
  },
  drums: (part, t, p) => {
    let step = 0;
    return at => {
      const hit = [1, 0, 0.5, 0, 0.8, 0, 0.5, 0.4][step++ % 8];
      if (hit) playTone(part.out, at, (hit > 0.7 ? 120 : 170) * t, 0.4, hit * 0.9, { to: (hit > 0.7 ? 46 : 80) * t });
      return 0.3 / p;
    };
  },
  choir(part, t, p) {
    [220, 277.2, 329.6].forEach((f, i) => {
      const g = addHum(part, f * t * (1 + i * 0.002), 0.07, "sawtooth", 750 * t);
      addWobble(part, g.gain, (0.07 + i * 0.03) * p, 0.05);
    });
  }
};

function buildSoundscape(layer, blocks) {
  const now = ambience.ctx.currentTime + 0.2;
  const events = [];
  blocks.forEach(b => {
    if (!SOUND_BLOCKS[b.sound]) return; // from a newer version of the DM than this page
    const out = ambience.ctx.createGain();
    out.gain.value = b.volume / 60;
    out.connect(layer.out);
    const play = SOUND_BLOCKS[b.sound]({ out, sources: layer.sources }, SOUND_TONE[b.tone] || 1, SOUND_PACE[b.pace] || 1);
    if (play) events.push({ play, next: now + Math.random() * 1.5 });
  });
  layer.tick = at => {
    events.forEach(e => {
      if (e.next < at - 2) e.next = at; // the tab was asleep
      while (e.next < at + 0.25) e.next += e.play(e.next);
    });
    return 0.25;
  };
}

/* ---- Sound effects ---- */

// The recordings in the sounds folder, by file name. The DM picks from these, so keep the names the same as EFFECTS in the
// backend's table_engine.py. Where each came from is in sounds/CREDITS.md: only add ones that are free to share and sell.
const EFFECTS = {
  "wolf-howl": "🐺 Wolf howl", "monster-roar": "👹 Monster roar", "dragon-roar": "🐉 Dragon roar", "undead-groan": "🧟 Undead groan",
  "rattling-bones": "💀 Rattling bones", "explosion": "💥 Explosion", "thunder": "⚡ Thunder", "cave-in": "🪨 Cave-in",
  "creaking-door": "🚪 Creaking door", "door-slam": "🚪 Door slam", "stone-door": "🗿 Stone door", "rattling-chains": "⛓ Rattling chains",
  "bell-toll": "🔔 Bell toll", "glass-smash": "🍷 Glass smash", "war-horn": "📯 War horn", "trumpet-fanfare": "🎺 Trumpet fanfare",
  "war-drums": "🥁 War drums", "heartbeat": "💓 Heartbeat", "heavy-footsteps": "👣 Heavy footsteps", "wing-beats": "🦇 Wing beats",
  "crows": "🐦 Crows", "owl-hoot": "🦉 Owl hoot", "horse-neigh": "🐴 Horse neigh", "insect-swarm": "🐝 Insect swarm",
  "splash": "🌊 Splash", "sword-clash": "⚔ Sword clash", "magic-surge": "✨ Magic surge", "cracking-ice": "🧊 Cracking ice",
  "choir": "😇 Choir", "ominous-organ": "🎹 Ominous organ", "applause": "👏 Applause"
};

const effects = { files: {}, playing: null, volume: loadEffectsVolume() };

function loadEffectsVolume() {
  const saved = parseFloat(localStorage.getItem("aidm_effects_vol"));
  return saved >= 0 && saved <= 1 ? saved : 0.8;
}

function effectButtonHtml(id, size = "xs") {
  return `<button class="effect-btn ${size}" data-effect="${id}" onclick="playEffect(this)">▶ ${EFFECTS[id]}</button>`;
}

// The DM's words, with a button where each sound belongs. The server took the DM's marks out, and says how far in each one goes.
function withEffects(text, sounds) {
  const ready = (sounds || []).filter(s => EFFECTS[s.sound]); // one that's missing is from a newer version of the DM than this page
  if (!ready.length) return renderMarkdown(text);
  let marked = text;
  [...ready].sort((a, b) => b.at - a.at).forEach(s => {
    marked = `${marked.slice(0, s.at)}\uE000${s.sound}\uE001${marked.slice(s.at)}`;
    loadEffect(s.sound).catch(() => {}); // so it's instant when tapped. A failed one is tried again then
  });
  return renderMarkdown(marked).replace(/\uE000([a-z-]+)\uE001/g, (_, id) => ` ${effectButtonHtml(id)}`);
}

function loadEffect(id) {
  effects.files[id] ||= fetch(`./sounds/${id}.mp3`).then(res => {
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.arrayBuffer();
  }).catch(e => {
    delete effects.files[id];
    throw e;
  });
  return effects.files[id];
}

// Plays on this device only. A second tap stops it, and starting another replaces it.
async function playEffect(btn) {
  const id = btn.dataset.effect;
  const again = effects.playing?.id === id;
  stopEffect();
  if (again) return;
  if (voiceListening) return showToast("Turn the microphone off first, then play the sound.");
  if (!openAudio()) return;
  const now = effects.playing = { id, source: null };
  showEffectButtons();
  try {
    const file = await loadEffect(id);
    // Decoding empties what it's given, so give it a copy
    const sound = await ambience.ctx.decodeAudioData(file.slice(0));
    if (effects.playing !== now) return;
    now.source = ambience.ctx.createBufferSource();
    now.gain = ambience.ctx.createGain();
    now.source.buffer = sound;
    now.gain.gain.value = effects.volume;
    now.source.connect(now.gain).connect(ambience.out);
    now.source.onended = () => { if (effects.playing === now) stopEffect(); };
    now.source.start();
    applyAmbienceVolume(); // the background dips underneath
  } catch {
    if (effects.playing !== now) return;
    stopEffect();
    showToast("That sound didn't load. Check the connection and tap it again.");
  }
}

function stopEffect() {
  const old = effects.playing;
  if (!old) return;
  effects.playing = null;
  if (old.source) old.source.stop();
  applyAmbienceVolume();
  if (!Object.keys(ambience.layers).length && !aiReading) setAudioSession("auto");
  showEffectButtons();
}

function showEffectButtons() {
  document.querySelectorAll(".effect-btn").forEach(b => {
    const on = effects.playing?.id === b.dataset.effect;
    b.textContent = `${on ? "⏹" : "▶"} ${EFFECTS[b.dataset.effect]}`;
    b.classList.toggle("active-toggle", on);
  });
}

function setEffectsVolume(v) {
  effects.volume = Number(v);
  localStorage.setItem("aidm_effects_vol", String(effects.volume));
  if (effects.playing?.gain) effects.playing.gain.gain.value = effects.volume;
}

// Off hides the DM's buttons on this device. The list in the Ambience pop-up still works.
function setEffectsOn(on) {
  prefs.effects = on;
  localStorage.setItem("aidm_effects", String(on));
  document.body.classList.toggle("no-effects", !on);
}

function storySound(id) {
  return (currentState?.soundscapes || []).find(s => `story:${s.sound_id}` === id);
}

function ambienceBuilder(id) {
  if (AMBIENCE_LAYERS[id]) return AMBIENCE_LAYERS[id].build;
  const sound = storySound(id);
  return sound ? layer => buildSoundscape(layer, sound.layers) : null;
}

function storySoundsHtml() {
  const sounds = currentState?.soundscapes || [];
  const now = currentState?.soundscape || {};
  return `
    <label class="toggle-row"><span><strong>Follow the story</strong><br />Changes by itself when the party reaches a new kind of place</span>
      <input type="checkbox" ${prefs.followSound ? "checked" : ""} onchange="setFollowSound(this.checked)" /></label>
    ${sounds.length ? `<div class="popup-note">Made for this campaign${now.name ? `. The party is at: ${escapeHtml(now.name)}` : ""}</div>
      <div class="choice-grid">${sounds.map(s => {
        const id = `story:${s.sound_id}`;
        return `<button class="${ambience.layers[id] ? "emerald" : ""}" aria-pressed="${Boolean(ambience.layers[id])}" data-sound="${escapeHtml(id)}" onclick="toggleAmbience(this.dataset.sound)">${s.sound_id === now.sound_id ? "📍 " : ""}${escapeHtml(s.name)}</button>`;
      }).join("")}</div>
      ${currentState?.campaign?.archived ? "" : `<button class="sm admin-only" onclick="openRemoveSound()">Remove one...</button>`}`
    : `<div class="popup-note">The DM makes a new sound for each new kind of place you reach. They'll be listed here.</div>`}`;
}

function setFollowSound(on) {
  prefs.followSound = on;
  localStorage.setItem("aidm_follow_sound", String(on));
  const playing = ambience.following;
  ambience.following = "";
  if (on) return followStorySound(true);
  if (playing && ambience.layers[playing]) toggleAmbience(playing);
}

// Browsers only allow sound to start from a tap, so after reopening the app it waits for the first one
function followStorySound(tapped = false) {
  if (!prefs.followSound || !currentState) return;
  const id = currentState.soundscape?.sound_id ? `story:${currentState.soundscape.sound_id}` : "";
  if (id === ambience.following) return;
  if (!tapped && !ambience.ctx && id) {
    if (!ambience.waiting) {
      ambience.waiting = true;
      document.addEventListener("click", () => { ambience.waiting = false; followStorySound(true); }, { once: true });
    }
    return;
  }
  const old = ambience.following;
  ambience.following = id;
  if (id && !ambience.layers[id]) toggleAmbience(id);
  if (old && ambience.layers[old]) toggleAmbience(old);
}

function openRemoveSound(soundId = "") {
  const sound = storySound(`story:${soundId}`);
  if (!sound) {
    return openTablePopup("Remove a soundscape", { kind: "sound-remove" }, `
      <div class="popup-note">The DM can make it again if you go back there.</div>
      ${(currentState?.soundscapes || []).map(s => `<button data-sound="${escapeHtml(s.sound_id)}" onclick="openRemoveSound(this.dataset.sound)">${escapeHtml(s.name)}</button>`).join("")}`);
  }
  openTablePopup(`Remove ${sound.name}?`, { kind: "sound-remove", soundId }, `
    <div>This removes the soundscape for everyone. Nothing else changes.</div>
    ${confirmFieldHtml(sound.name, "Remove it", "submitRemoveSound()")}`);
}

async function submitRemoveSound() {
  const id = tablePopup.soundId;
  const path = campaignPath(`/soundscapes/${encodeURIComponent(id)}?confirm=${encodeURIComponent(typedName())}`);
  if (await runTableAction(() => apiFetch(path, "DELETE"))) {
    if (ambience.layers[`story:${id}`]) toggleAmbience(`story:${id}`);
    openAmbience();
  }
}

/* ---- TV screen ----
   Opened with ?tv=1. It always asks the server as "Party", which is never sent anything private. */

const TV_VIEWS = {
  auto: ["✨ Automatic", "The grid in a fight, the track in a chase, or whatever is newest"],
  grid: ["⚔ Battle grid", ""], map: ["🌍 World map", ""], street: ["🏘 Street map", ""], party: ["🛡 The party", ""], blank: ["🌑 Blank", ""]
};
let tvShown = ""; // what's on the TV now, so a sync doesn't redraw it for nothing
let tvWordsShown = ""; // the DM's words on the TV now

function openTvRemote() {
  if (!currentState) return showToast("Connect to a campaign first.");
  closeSettings();
  openTablePopup("📺 TV Screen", { kind: "tv" }, "");
  renderTvRemote();
}

function renderTvRemote() {
  const tv = currentState?.tv || { view: "auto" };
  const canAct = !currentState?.campaign?.archived;
  const pictures = (currentState?.recent_art || []).filter(a => a.drive_file_id && !a.is_private).slice(0, 8);
  setTablePopupBody(`
    <div class="popup-note">Open the app on the big screen, or on a laptop plugged into it, and tap <strong>Use this device as the TV</strong>. Then choose what it shows from any phone. Whispers, contracts, letters and private pictures never appear on it.</div>
    <button class="gold" onclick="location.href = '?tv=1'">Use this device as the TV</button>
    ${canAct ? `<div class="popup-section"><h4>On the TV now</h4>
      <div class="choice-grid">${Object.entries(TV_VIEWS).map(([id, [name]]) =>
        `<button class="${tv.view === id ? "emerald" : ""}" aria-pressed="${tv.view === id}" onclick="setTv('${id}')">${name}</button>`).join("")}</div>
      <div class="popup-note">${TV_VIEWS.auto[0]} shows ${TV_VIEWS.auto[1].toLowerCase()}.</div></div>
    ${pictures.length ? `<div class="popup-section"><h4>Show a picture</h4>${pictures.map(a =>
      `<button class="choice-wide ${tv.view === "art" && tv.art_id === a.art_id ? "emerald" : ""}" data-art="${escapeHtml(a.art_id)}" onclick="setTv('art', this.dataset.art)">${visualCategoryMeta(a.kind).icon} ${escapeHtml(a.title)}</button>`).join("")}</div>` : ""}` : ""}
  `);
}

function setTv(view, artId = "") {
  return runTableAction(() => apiFetch(campaignPath("/tv"), "PUT", { view, art_id: artId }));
}

function startTv() {
  document.body.classList.add("tv");
  document.title = "AI DM: TV";
  Object.assign(prefs, { autoReadDm: false, autoPaintNpc: false, autoPaintDiscoveries: false, autoPaintPlaces: false, liveCoopSync: true });
  keepTvAwake();
  document.addEventListener("visibilitychange", keepTvAwake);
  document.addEventListener("keydown", e => {
    if (document.querySelector(".modal-backdrop.open")) return tvDetailsKey(e);
    if (e.key === "Escape") gridToolMode === "inspect" ? leaveTv() : setGridToolMode("inspect");
    else if (!e.ctrlKey && !e.metaKey && !e.altKey && "+=-0".includes(e.key)) zoomTv({ "-": 1 / 1.4, 0: 0 }[e.key] ?? 1.4);
    else scrollTvWords(e);
  });
  const words = document.getElementById("tvWords");
  setupTvZoom(words);
  // The app's own grid tools, which work the same here
  ["gridToolsBar", "aoeControlsBar", "fogControlsBar", "gridToolReadout"].forEach(id => document.getElementById("tvTools").append(document.getElementById(id)));
  words.addEventListener("scroll", markTvMore, { passive: true });
  if (window.ResizeObserver) new ResizeObserver(() => { markTvMore(); keepTvTurnInView(); }).observe(words);
}

/* The arrow keys, Page Up and Down, Home and End move the DM's words, or the sheet that's open over them. */
function scrollTvWords(e, words = document.getElementById("tvWords")) {
  if (e.ctrlKey || e.metaKey || e.altKey || e.target.closest?.("input, textarea, select")) return;
  const page = words.clientHeight * 0.85;
  const by = { ArrowDown: 80, ArrowUp: -80, PageDown: page, PageUp: -page, Home: -words.scrollHeight, End: words.scrollHeight }[e.key];
  if (!by) return;
  e.preventDefault();
  words.scrollBy({ top: by, behavior: e.repeat ? "auto" : "smooth" });
}

/* The words fade out at the bottom only while there are more to scroll to. */
function markTvMore() {
  const words = document.getElementById("tvWords");
  words.classList.toggle("more", words.scrollHeight - words.scrollTop - words.clientHeight > 4);
}

function leaveTv() {
  location.href = location.pathname; // a fresh start, so nothing carries over either way
}

async function keepTvAwake() {
  try { if (document.visibilityState === "visible") await navigator.wakeLock?.request("screen"); } catch { /* the screen may sleep */ }
}

/* ---- Jumping to something else ----
   The buttons on the TV only change this screen, and only until what it would normally show changes. Nothing is saved. */

let tvJump = null; // { view, art_id, stamp }

// Changes whenever the TV has something new to show by itself, or a phone picks something
function tvStamp(state) {
  const { view, art_id } = tvChoice(state);
  const about = { grid: state.active_grid?.updated_at, map: state.world_map?.updated_at, street: state.local_map?.updated_at, chase: state.chase }[view];
  return JSON.stringify([view, art_id || "", about || "", state.tv?.updated_at || ""]);
}

function tvScene(state) {
  const pictures = (state.recent_art || []).filter(a => a.drive_file_id && !a.is_private);
  return pictures.find(a => a.kind === "scene") || pictures.find(a => !/portrait/.test(a.kind || "")) || null;
}

function jumpTv(view) {
  if (!currentState) return;
  tvJump = view === "auto" ? null : { view, art_id: view === "art" ? tvScene(currentState)?.art_id : "", stamp: tvStamp(currentState) };
  renderTv();
}

function renderTvJumps(state, showing) {
  const picked = (state.tv?.view || "auto") !== "auto";
  const jumps = [
    ["auto", picked ? "📱 Phone's choice" : "✨ Auto", true], ["grid", "⚔ Grid", state.active_grid?.width], ["map", "🌍 World", state.world_map?.drive_file_id],
    ["street", "🏘 Street", state.local_map?.drive_file_id], ["art", "🎨 Scene", tvScene(state)], ["npcs", "👥 NPCs", (state.npcs || []).length], ["party", "🛡 Party", true]
  ];
  const html = jumps.map(([view, name, ready]) => {
    const on = view === (tvJump ? tvJump.view : "auto");
    return `<button class="sm${on ? " gold" : view === showing ? " showing" : ""}" aria-pressed="${on}" onclick="jumpTv('${view}')" ${ready ? "" : "disabled"}>${name}</button>`;
  }).join("");
  const bar = document.getElementById("tvJumps");
  if (bar.dataset.html === html) return; // so a sync can't take a button away mid-tap
  bar.innerHTML = html;
  bar.dataset.html = html;
}

/* ---- Looking closer at a hero or an NPC ----
   These are the app's own sheet and dossier, with nothing to change on them. Like a jump, they give way when there's something new. */

let tvSeen = ""; // the TV's stamp when it was last drawn

function openTvDetails(card) {
  if (card.dataset.hero) openCharacterSheet(card.dataset.hero);
  else openNpcDossier(card.dataset.npc);
}

function openTvPortrait(event, button) {
  event.stopPropagation(); // or its card would open too
  openLightboxFromImg(button.querySelector("img"));
}

function closeTvDetails() {
  closeLightbox();
  if (["about", "condition"].includes(tablePopup?.kind)) closeTablePopup();
  closeCharacterSheet();
  closeNpcDossier();
}

function tvDetailsKey(e) {
  const open = id => document.getElementById(id).classList.contains("open");
  if (e.key === "Escape") {
    if (open("lightboxModal")) closeLightbox();
    else if (open("tablePopup")) dismissTablePopup();
    else if (open("npcModal")) closeNpcDossier();
    else if (open("sheetModal")) closeCharacterSheet();
  } else if (open("tablePopup") && !open("lightboxModal")) {
    scrollTvWords(e, document.getElementById("tablePopupBody"));
  } else if (!open("lightboxModal")) {
    if (open("npcModal")) scrollTvWords(e, document.getElementById("npcModalContent"));
    else if (open("sheetModal")) scrollTvWords(e, document.getElementById("sheetContent"));
  }
}

/* ---- Planning on the TV's grid ----
   The ruler and spell areas are only drawn on this screen. Fog is the whole table's, so it's the one thing the TV can change. */

const tvGrid = () => document.querySelector("#tvStage > svg.big-grid");

// The square at a point on the stage, or "" if there isn't one
function tvSquareAt([px, py]) {
  const svg = tvGrid();
  const grid = shownPart(currentState?.active_grid);
  if (!svg || !grid) return "";
  const { width, height } = svg.viewBox.baseVal;
  const fit = Math.min(svg.clientWidth / width, svg.clientHeight / height);
  const c = Math.floor((((px - tvZoom.x) / tvZoom.z - (svg.clientWidth - width * fit) / 2) / fit - 40) / 60);
  const r = Math.floor((((py - tvZoom.y) / tvZoom.z - (svg.clientHeight - height * fit) / 2) / fit - 40) / 60);
  return c >= 0 && r >= 0 && c < grid.width && r < grid.height ? squareName(grid, c, r) : "";
}

function tapTvSquare(coord) {
  if (gridToolMode !== "inspect") return handleTileTap(coord);
  const here = fogView(currentState.active_grid).tokens.filter(tk => String(tk.coord).toUpperCase() === coord);
  if (!here.length) return;
  const hero = here.map(heroOfToken).find(Boolean);
  const npc = here.map(tk => findNpc(tk.token_id)).find(Boolean);
  if (hero) openCharacterSheet(hero.char_id);
  else if (npc) openNpcDossier(npc.npc_id || npc.entity_id);
  else showToast(`${here.map(tk => tk.name).join(", ")} at ${coord}`);
}

function renderTvTools() {
  const svg = tvGrid();
  const grid = shownPart(currentState?.active_grid);
  document.getElementById("tvTools").hidden = !svg;
  if (!svg || !grid) return;
  svg.querySelector(".tools")?.remove();
  const corner = coord => { const pos = parseCoord(coord, grid); return pos && [40 + pos.c * 60, 40 + pos.r * 60]; };
  const ruling = gridToolMode === "ruler";
  const aiming = gridToolMode === "aoe";
  if (!ruling && !aiming) return;
  const from = corner(ruling ? rulerState.from : aoeState.origin);
  if (!from) return;
  const to = corner(ruling ? rulerState.to : aoeNeedsDirection() ? aoeState.target : null);
  const ends = [from, to].filter(Boolean);
  const colour = ruling ? "#5098e6" : "#ffd166";
  let out = aiming ? aoeCoords(grid).map(coord => { const [x, y] = corner(coord); return `<rect class="aoe" x="${x}" y="${y}" width="60" height="60"/>`; }).join("") : "";
  out += ends.map(([x, y]) => `<rect x="${x + 2}" y="${y + 2}" width="56" height="56" rx="4" fill="none" stroke="${colour}" stroke-width="4"/>`).join("");
  if (to) {
    const [x1, y1, x2, y2] = [from[0] + 30, from[1] + 30, to[0] + 30, to[1] + 30];
    out += `<line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" stroke="${colour}" stroke-width="5" stroke-dasharray="12 8" stroke-linecap="round"/>`;
    if (ruling) {
      const size = Math.max(22, grid.width * 0.9);
      const [mx, my] = [(x1 + x2) / 2, (y1 + y2) / 2];
      out += `<rect x="${mx - size * 2}" y="${my - size * 0.9}" width="${size * 4}" height="${size * 1.8}" rx="${size / 2}" fill="#0d0b10" stroke="${colour}" stroke-width="2"/>
        <text x="${mx}" y="${my + size * 0.36}" font-size="${size}" font-weight="700" fill="#fff">${gridDistances(rulerState.from, rulerState.to).gridFt} ft</text>`;
    }
  }
  svg.querySelector(".names-x").insertAdjacentHTML("beforebegin", `<g class="tools">${out}</g>`);
}

// Everyone's looking at this screen, so one stray click mustn't give away what's hidden
function askTvReveal(how) {
  openTablePopup(how === "off" ? "Turn the fog off?" : "Reveal the whole grid?", { kind: "tv-fog" }, `
    <div>Everyone will see the whole grid, here and on their own devices, with any creatures and rooms you haven't found yet.</div>
    <button class="gold" onclick="tvReveal('${how}')">${how === "off" ? "Turn it off" : "Reveal it all"}</button>
    <button onclick="closeTablePopup()">Keep it hidden</button>
    ${how === "off" ? `<div class="popup-note">Turning it back on hides those parts again.</div>` : ""}`);
}

function tvReveal(how) {
  closeTablePopup();
  patchGridFog(how === "off" ? { fog_enabled: false } : { reveal_all: true });
}

/* ---- Zooming the TV's picture ---- */

const TV_ZOOM_MAX = 8;
const tvZoom = { key: "", z: 1, x: 0, y: 0 }; // x and y are how far the picture has moved, in pixels
const tvPicture = () => document.querySelector("#tvStage > svg, #tvStage > img");

// Scales by a factor about a point on the stage, or its middle. 0 goes back to the whole picture.
function zoomTv(by, px, py) {
  if (!tvPicture()) return;
  const stage = document.getElementById("tvStage");
  px ??= stage.clientWidth / 2;
  py ??= stage.clientHeight / 2;
  const z = by ? Math.max(1, Math.min(TV_ZOOM_MAX, tvZoom.z * by)) : 1;
  tvZoom.x = px - (px - tvZoom.x) * z / tvZoom.z;
  tvZoom.y = py - (py - tvZoom.y) * z / tvZoom.z;
  tvZoom.z = z;
  applyTvZoom();
}

function applyTvZoom() {
  const stage = document.getElementById("tvStage");
  const picture = tvPicture();
  document.getElementById("tvZoom").hidden = !picture;
  stage.classList.toggle("can-zoom", Boolean(picture));
  if (!picture) return;
  const { z } = tvZoom;
  tvZoom.x = Math.min(0, Math.max(stage.clientWidth * (1 - z), tvZoom.x));
  tvZoom.y = Math.min(0, Math.max(stage.clientHeight * (1 - z), tvZoom.y));
  picture.style.transform = z === 1 ? "" : `translate(${tvZoom.x}px, ${tvZoom.y}px) scale(${z})`;
  stage.classList.toggle("zoomed", z > 1);
  document.getElementById("tvZoomOut").disabled = z <= 1;
  document.getElementById("tvZoomIn").disabled = z >= TV_ZOOM_MAX;
  document.getElementById("tvZoomReset").textContent = `${Math.round(z * 100)}%`;
  if (picture.matches("svg.big-grid")) keepNamesInView(picture);
}

// Slides the X and Y names along with a zoomed grid, and shrinks them so they don't cover it
function keepNamesInView(svg) {
  const { z, x, y } = tvZoom;
  const { width, height } = svg.viewBox.baseVal;
  const [boxWide, boxHigh] = [svg.clientWidth, svg.clientHeight];
  const fit = Math.min(boxWide / width, boxHigh / height);
  if (!fit) return;
  const left = Math.max(0, (-x / z - (boxWide - width * fit) / 2) / fit);
  const top = Math.max(0, (-y / z - (boxHigh - height * fit) / 2) / fit);
  const small = z ** -0.65;
  const strip = 39 * small;
  const place = (group, from, side, at, textAt) => {
    const rect = group.querySelector(".strip");
    rect.setAttribute(at, from);
    rect.setAttribute(side, Math.max(39, from + strip) - from);
    group.querySelectorAll("text").forEach(t => {
      t.setAttribute(at, Math.max(39, from + strip) - textAt * small);
      t.style.fontSize = `${15 * small}px`;
    });
  };
  place(svg.querySelector(".names-x"), top, "height", "y", 12);
  place(svg.querySelector(".names-y"), left, "width", "x", 19);
}

function setupTvZoom(words) {
  const stage = document.getElementById("tvStage");
  const main = document.querySelector("#tvScreen main");
  const spot = e => { const box = stage.getBoundingClientRect(); return [e.clientX - box.left, e.clientY - box.top]; };
  // Over a picture the wheel zooms. Over the heroes or NPCs it scrolls the list, and over anything else the DM's words.
  main.addEventListener("wheel", e => {
    const by = e.deltaMode ? e.deltaY * 30 : e.deltaY;
    if (tvPicture()) {
      e.preventDefault();
      zoomTv(Math.exp(-Math.max(-150, Math.min(150, by)) * (e.ctrlKey ? 0.01 : 0.002)), ...spot(e)); // a trackpad's pinch arrives with ctrlKey
    } else if (!e.ctrlKey) {
      const list = e.target.closest(".tv-npcs");
      if (!list || list.scrollHeight <= list.clientHeight) words.scrollTop += by; // a list that all fits has nothing to scroll
    }
  }, { passive: false });
  const held = new Map(); // fingers, or the mouse, on the picture
  let tap = null; // where a press began, until it turns into a drag or a pinch
  const spread = () => { const [a, b] = [...held.values()]; return { px: (a[0] + b[0]) / 2, py: (a[1] + b[1]) / 2, far: Math.hypot(a[0] - b[0], a[1] - b[1]) }; };
  stage.addEventListener("pointerdown", e => {
    if (!tvPicture() || e.button || held.size > 1) return;
    e.preventDefault();
    held.set(e.pointerId, spot(e));
    tap = held.size === 1 && !e.target.closest(".names-x, .names-y") ? spot(e) : null;
    stage.setPointerCapture(e.pointerId);
  });
  stage.addEventListener("pointermove", e => {
    if (!held.has(e.pointerId)) return;
    const before = held.size === 2 ? spread() : null;
    const [was, now] = [held.get(e.pointerId), spot(e)];
    if (tap && Math.hypot(now[0] - tap[0], now[1] - tap[1]) < 7) return; // a hand isn't perfectly still
    tap = null;
    held.set(e.pointerId, now);
    if (before) {
      const after = spread();
      tvZoom.x += after.px - before.px;
      tvZoom.y += after.py - before.py;
      zoomTv(before.far ? after.far / before.far : 1, after.px, after.py);
    } else {
      tvZoom.x += now[0] - was[0];
      tvZoom.y += now[1] - was[1];
      applyTvZoom();
    }
  });
  ["pointerup", "pointercancel"].forEach(kind => stage.addEventListener(kind, e => {
    const coord = kind === "pointerup" && held.has(e.pointerId) && tap && tvSquareAt(tap);
    held.delete(e.pointerId);
    tap = null;
    if (coord) tapTvSquare(coord);
  }));
  if (window.ResizeObserver) new ResizeObserver(applyTvZoom).observe(stage);
}

// One card on the TV. Its portrait opens large, and the rest of it opens the details.
function tvCard(attrs, name, img, details) {
  const face = img
    ? `<button class="tv-npc-face" onclick="openTvPortrait(event, this)" aria-label="${escapeHtml(name)}'s portrait"><img src="${img}" alt="" data-title="${escapeHtml(name)}" /></button>`
    : `<div class="tv-npc-face">${escapeHtml((name || "?").slice(0, 2).toUpperCase())}</div>`;
  return `<div class="tv-npc" ${attrs} onclick="openTvDetails(this)">${face}<div><button class="tv-name">${escapeHtml(name)}</button>${details}</div></div>`;
}

function tvNpcsHtml(npcs) {
  return `<div class="tv-npcs">${npcs.map(n => {
    const id = n.npc_id || n.entity_id;
    const [quests, clues] = [(n.associated_quests || []).length, (n.known_facts || []).length];
    return tvCard(`data-npc="${escapeHtml(id)}"`, n.name, npcPortraitCache[id], `<div class="meta-line">${escapeHtml([n.role, n.location].filter(Boolean).join(" • "))}</div>
        <div class="row-wrap"><span class="badge ${friendlinessBadgeClass(n.friendliness_score)}">${escapeHtml(n.friendliness_label || "Neutral")}</span><span class="badge">${escapeHtml(n.status || "Alive")}</span>
          ${quests ? `<span class="badge gold">📜 ${quests} Quest${quests > 1 ? "s" : ""}</span>` : ""}${clues ? `<span class="badge">📝 ${clues} Clue${clues > 1 ? "s" : ""}</span>` : ""}</div>
        ${n.short_description ? `<p>${escapeHtml(n.short_description)}</p>` : ""}`);
  }).join("")}</div>`;
}

function tvHeroesHtml(chars) {
  return `<div class="tv-npcs tv-heroes">${chars.map(c => {
    const pct = Math.max(0, Math.min(100, Math.round((c.hp / Math.max(1, c.max_hp)) * 100)));
    const slots = Object.entries(c.spell_slots || {}).sort(([a], [b]) => Number(a) - Number(b))
      .map(([lvl, s]) => `<span class="badge">L${Number(lvl)}: ${Number(s.current)}/${Number(s.max)}</span>`).join("");
    const how = [concentrationBadges(c), condBadges(c), c.hp <= 0 ? `<span class="badge cond">${escapeHtml(deathText(c))}</span>` : "", c.ai_played ? controlBadge(c) : ""].filter(Boolean).join("");
    return tvCard(`data-hero="${escapeHtml(c.char_id)}"`, c.name, portraitCache[c.char_id], `<div class="meta-line">${escapeHtml([`Level ${c.level || 1}`, c.race, c.char_class, c.subclass].filter(Boolean).join(" • "))}</div>
        <div class="row-wrap tv-numbers"><span><strong>HP</strong> ${c.hp}/${c.max_hp}</span>${c.temp_hp ? `<span class="badge gold">+${c.temp_hp} temp</span>` : ""}<span><strong>AC</strong> ${c.ac || 10}</span><span><strong>Gold</strong> ${c.gold || 0}</span></div>
        <div class="hp-bar-wrap"><div class="hp-bar-fill ${pct <= 25 ? "low" : pct <= 55 ? "mid" : ""}" style="width:${pct}%"></div></div>
        ${slots ? `<div class="row-wrap">${slots}</div>` : ""}${how ? `<div class="row-wrap">${how}</div>` : ""}`);
  }).join("")}</div>`;
}

function tvChoice(state) {
  const tv = state.tv || { view: "auto" };
  if (tv.view !== "auto") return tv;
  if (state.chase) return { view: "chase" };
  if (state.combat?.active && state.active_grid) return { view: "grid" };
  const art = (state.recent_art || []).find(a => a.drive_file_id && !a.is_private);
  const newest = [
    ["art", art?.created_at], ["grid", state.active_grid?.updated_at],
    ["map", state.world_map?.drive_file_id && state.world_map.updated_at], ["street", state.local_map?.drive_file_id && state.local_map.updated_at]
  ].filter(x => x[1]).sort((a, b) => String(b[1]).localeCompare(String(a[1])))[0];
  return newest ? { view: newest[0], art_id: art?.art_id } : { view: "party" };
}

// A large, still picture of the grid. Fog is applied first, so nothing hidden is in the page at all.
function bigGridSvg(grid, showHealth = true, under = null) {
  const cell = 60;
  const edge = 40;
  const fog = fogView(grid);
  const at = coord => {
    const pos = parseCoord(coord, grid);
    return pos && { x: edge + pos.c * cell, y: edge + pos.r * cell };
  };
  const [wide, high] = [edge + grid.width * cell + 4, edge + grid.height * cell + 4];
  let out = "";
  let across = "";
  let down = "";
  for (let c = 0; c < grid.width; c++) across += `<text class="hdr" x="${edge + (c + 0.5) * cell}" y="27">X${grid.min_x + c}</text>`;
  for (let r = 0; r < grid.height; r++) {
    down += `<text class="hdr" x="20" y="${edge + (r + 0.5) * cell + 5}">Y${grid.max_y - r}</text>`;
    for (let c = 0; c < grid.width; c++) out += `<rect class="tile" x="${edge + c * cell}" y="${edge + r * cell}" width="${cell}" height="${cell}"/>`;
  }
  if (under) {
    const box = (c, r, cls) => `<rect class="${cls}" x="${edge + c * cell}" y="${edge + r * cell}" width="${cell}" height="${cell}"/>`;
    out += `<svg x="${edge}" y="${edge}" width="${grid.width * cell}" height="${grid.height * cell}"><image href="${under.url}" x="${under.x * cell}" y="${under.y * cell}" width="${under.width * cell}" height="${under.height * cell}" preserveAspectRatio="none"/></svg>`;
    for (let r = 0; r < grid.height; r++) for (let c = 0; c < grid.width; c++) {
      if (!fog.isHidden(squareName(grid, c, r))) out += box(c, r, under.plain.has(squareName(grid, c, r)) ? "cleared" : "printed");
    }
  }
  fog.terrain.forEach(t => {
    const p = at(t.coord);
    if (!p || (under && !under.plain.has(String(t.coord).toUpperCase()))) return;
    const label = t.type === "solid" ? "" : String(t.label || t.type || "");
    out += `<rect x="${p.x + 2}" y="${p.y + 2}" width="${cell - 4}" height="${cell - 4}" rx="5" fill="${terrainColorHex(t.type)}"/>
      <text class="ter" x="${p.x + cell / 2}" y="${p.y + cell / 2 + 4}">${escapeHtml(label.length > 10 ? `${label.slice(0, 9)}…` : label)}</text>`;
  });
  fog.hiddenCells.forEach(({ c, r }) => { out += `<rect x="${edge + c * cell}" y="${edge + r * cell}" width="${cell}" height="${cell}" fill="#050407"/><text class="unseen" x="${edge + (c + 0.5) * cell}" y="${edge + (r + 0.5) * cell + 8}">?</text>`; });
  out += `<g transform="translate(${edge} ${edge}) scale(${cell})">${linesSvg(grid, fog, under)}</g>`;
  const origin = originSquare(grid);
  if (origin) out += `<rect class="origin" x="${edge + origin.c * cell + 3}" y="${edge + origin.r * cell + 3}" width="${cell - 6}" height="${cell - 6}" rx="4"/>`;
  const together = {};
  fog.tokens.forEach(tk => {
    const p = at(tk.coord);
    if (!p) return;
    const nth = together[tk.coord] = (together[tk.coord] || 0) + 1;
    const x = p.x + cell / 2 + (nth - 1) * 9;
    const y = p.y + cell / 2 - 4 + (nth - 1) * 5;
    const portrait = tokenPortrait(tk);
    const colour = tk.kind === "enemy" ? "#cf3d4e" : tk.kind === "player" ? "#34b378" : "#dfb052";
    const health = showHealth ? healthOf(tk.token_id) : null;
    const clip = `tk${_nameNumber(tk.token_id)}`;
    out += `<circle cx="${x}" cy="${y}" r="21" fill="${colour}"/>` + (portrait
      ? `<clipPath id="${clip}"><circle cx="${x}" cy="${y}" r="18"/></clipPath><image href="${portrait}" x="${x - 18}" y="${y - 18}" width="36" height="36" preserveAspectRatio="xMidYMid slice" clip-path="url(#${clip})"/>`
      : `<text class="ini" x="${x}" y="${y + 5}">${escapeHtml((tk.name || "?").slice(0, 2).toUpperCase())}</text>`)
      + (health ? `<rect x="${x - 23}" y="${y + 13}" width="46" height="9" rx="3" fill="#0d0b10"/><rect x="${x - 22}" y="${y + 14}" width="${44 * health.pct / 100}" height="7" rx="2" fill="${{ "": "#34b378", mid: "#dfb052", low: "#cf3d4e" }[health.level]}"/>` : "")
      + `<text class="nam" x="${x}" y="${p.y + cell - 4}">${escapeHtml(String(tk.name || "").slice(0, 11))}</text>`;
  });
  // The names come last, each on a strip, so the TV can keep them in view over a zoomed grid (keepNamesInView)
  return `<svg class="big-grid" viewBox="0 0 ${wide} ${high}">${out}
    <g class="names-x"><rect class="strip" width="${wide}" height="${edge - 1}"/>${across}</g>
    <g class="names-y"><rect class="strip" width="${edge - 1}" height="${high}"/>${down}</g></svg>`;
}

function tvBar(label, hp, max, extra = "") {
  const pct = Math.max(0, Math.min(100, Math.round((hp / Math.max(1, max)) * 100)));
  return `<div class="tv-hero"><div class="row-wrap between"><strong>${escapeHtml(label)}</strong><span>${hp}/${max}</span></div>
    <div class="hp-bar-wrap"><div class="hp-bar-fill ${pct <= 25 ? "low" : pct <= 55 ? "mid" : ""}" style="width:${pct}%"></div></div>${extra}</div>`;
}

function renderTv() {
  const state = currentState;
  if (!state) return;
  const camp = state.campaign || {};
  document.getElementById("tvTitle").textContent = camp.name || "";
  document.getElementById("tvWhere").textContent = [camp.active_location, camp.world_clock].filter(Boolean).join(" • ");

  const order = state.combat?.active ? state.combat.combatants || [] : [];
  document.getElementById("tvOrder").innerHTML = order.length ? `<h3>Round ${Number(state.combat.round)}</h3>` + order.map((c, i) =>
    `<div class="tv-turn${i === state.combat.turn_index ? " now" : ""}"><span>${Number(c.initiative ?? 0)}</span>${escapeHtml(c.name)}</div>`).join("") : "";
  keepTvTurnInView();
  document.getElementById("tvBoss").innerHTML = (state.bosses || []).filter(b => b.status === "active").map(bossHtml).join("");
  document.getElementById("tvParty").innerHTML = (state.characters || []).map(c => tvBar(c.name, c.hp, c.max_hp,
    (c.conditions || []).length ? `<div class="meta-line">${escapeHtml(c.conditions.join(", "))}</div>` : "")).join("");
  renderTvStage(state);
}

/* A long turn order shrinks to leave room for the DM's words, so keep whoever is acting in the middle of it. */
function keepTvTurnInView() {
  const list = document.getElementById("tvOrder");
  const now = list.querySelector(".now");
  if (now) list.scrollTop += now.getBoundingClientRect().top - list.getBoundingClientRect().top - (list.clientHeight - now.offsetHeight) / 2;
}

function renderTvStage(state) {
  const stamp = tvStamp(state);
  if (tvJump && tvJump.stamp !== stamp) tvJump = null; // something new, so it takes over again
  if (tvSeen !== stamp) closeTvDetails();
  tvSeen = stamp;
  const choice = tvJump || tvChoice(state);
  renderTvJumps(state, choice.view);
  const stage = document.getElementById("tvStage");
  const caption = text => { document.getElementById("tvCaption").textContent = text || ""; };
  const about = { grid: [state.active_grid?.room_name, state.active_grid?.width, state.active_grid?.height, state.active_grid?.min_x, state.active_grid?.max_y],
    art: choice.art_id, map: state.world_map?.drive_file_id, street: state.local_map?.drive_file_id }[choice.view];
  const zoomKey = JSON.stringify([choice.view, about]);
  if (tvZoom.key !== zoomKey) Object.assign(tvZoom, { key: zoomKey, z: 1, x: 0, y: 0 }); // a creature moving keeps the zoom, a new picture doesn't
  const show = (key, html) => {
    if (tvShown === key) return;
    const scrolled = stage.querySelector(".tv-npcs")?.scrollTop || 0;
    stage.innerHTML = html;
    tvShown = key;
    const list = stage.querySelector(".tv-npcs");
    if (list) list.scrollTop = scrolled;
    renderTvTools();
    applyTvZoom();
  };
  const waiting = text => show(`wait:${text}`, `<div class="tv-wait">${escapeHtml(text)}</div>`);

  if (choice.view === "blank") { caption(""); return show("blank", ""); }
  if (choice.view === "chase" && state.chase) {
    caption(chaseGapText(state.chase));
    return show(`chase:${JSON.stringify(state.chase)}`, `<div class="tv-chase"><h2>${escapeHtml(state.chase.title)}</h2>${chaseLanesHtml(state.chase)}</div>`);
  }
  if (choice.view === "grid") {
    const unseen = fogView(state.active_grid).hiddenCells.length;
    caption([state.active_grid?.room_name, unseen ? "? means not explored yet" : ""].filter(Boolean).join(" • "));
    if (!state.active_grid?.width) return waiting("No battle grid yet");
    const grid = shownPart(state.active_grid);
    const svg = bigGridSvg(grid, true, bookView(grid, fogView(grid)));
    return show(`grid:${svg}`, svg);
  }
  if (choice.view === "art" && choice.art_id) {
    const known = (state.recent_art || []).find(a => a.art_id === choice.art_id);
    caption(known?.title || choice.title);
    const url = galleryImageCache[choice.art_id];
    if (!url) {
      fetchVisualArtifactImage(choice.art_id).then(() => { if (galleryImageCache[choice.art_id]) renderTv(); });
      return waiting("Unveiling the picture...");
    }
    return show(`art:${choice.art_id}:${url.length}`, `<img src="${url}" alt="" />`);
  }
  if (choice.view === "map" || choice.view === "street") {
    const scale = choice.view === "map" ? "macro" : "local";
    const map = scale === "macro" ? state.world_map : state.local_map;
    caption(map?.location_label || map?.map_name);
    if (!map?.drive_file_id) return waiting(`No ${choice.view} map yet`);
    if (mapCache[scale].fileId !== map.drive_file_id) {
      loadTvMap(scale, map.drive_file_id);
      return waiting("Unrolling the map...");
    }
    return show(`map:${JSON.stringify([map.drive_file_id, map.party_x, map.party_y, map.pins])}`, tvMapSvg(mapCache[scale], map));
  }
  caption("");
  if (choice.view === "npcs") {
    const html = tvNpcsHtml(state.npcs || []);
    return state.npcs?.length ? show(`npcs:${html}`, html) : waiting("No one worth remembering yet");
  }
  if (!state.characters?.length) return waiting("Waiting for heroes");
  const html = tvHeroesHtml(state.characters);
  show(`party:${html}`, html);
}

async function loadTvMap(scale, fileId) {
  if (mapCache[scale].loading === fileId) return;
  mapCache[scale].loading = fileId;
  try {
    const res = await apiFetch(campaignPath(`/world-map/image?scale=${scale}`));
    if (!res.has_map) return;
    const img = new Image();
    img.src = res.image_data_url;
    await img.decode();
    Object.assign(mapCache[scale], { dataUrl: res.image_data_url, fileId, width: img.naturalWidth, height: img.naturalHeight });
    renderTv();
  } catch { /* tried again at the next change */ } finally {
    mapCache[scale].loading = "";
  }
}

function tvMapSvg(cache, map) {
  const { width: w, height: h } = cache;
  const size = Math.max(w, h) / 45;
  const pins = (map.pins || []).map(p => `<circle cx="${p.x * w / 100}" cy="${p.y * h / 100}" r="${size / 3}" fill="#dfb052" stroke="#0d0b10" stroke-width="${size / 10}"/>
    <text x="${p.x * w / 100}" y="${p.y * h / 100 - size * 0.6}" font-size="${size * 0.8}">${escapeHtml(p.label || "")}</text>`).join("");
  return `<svg class="tv-map" viewBox="0 0 ${w} ${h}"><image href="${cache.dataUrl}" width="${w}" height="${h}"/>${pins}
    <text x="${map.party_x * w / 100}" y="${map.party_y * h / 100}" font-size="${size * 2}">🚩</text></svg>`;
}

function renderTvWords(messages) {
  const last = [...(messages || [])].reverse().find(m => m.role === "model" && m.visibility !== "whisper");
  const text = last ? last.text.replace(/\*\*AVAILABLE[\s\S]*$/i, "") : "";
  if (text === tvWordsShown) return; // a sync mustn't move someone who's halfway down
  tvWordsShown = text;
  const words = document.getElementById("tvWords");
  words.innerHTML = renderMarkdown(text);
  words.scrollTop = 0;
  markTvMore();
}

/* --------------------------------------------------------------------------
   Stage 19: Real-World Models, the Build Guide & Saved Layouts
-------------------------------------------------------------------------- */

const MODEL_KINDS = {
  building: "🏠 Building", wall: "🧱 Wall", door: "🚪 Door", furniture: "🪑 Furniture", terrain: "🌳 Scenery", other: "📦 Other", mini: "♟ Miniature"
};
let tableShelf = null; // { models, settings, layouts }, loaded when a models pop-up opens
let closedModelKinds = new Set(); // categories folded shut in the models list, until the page reloads
let builtPieces = new Set(); // ticked off in the build guide, on this device

function refreshStage19(state) {
  const on = Boolean(state.campaign?.use_table_models);
  document.getElementById("btnBuildGuide").style.display = on ? "" : "none";
  if (tablePopup?.kind === "build") on ? renderBuildGuide() : closeTablePopup();
}

function clearStage19() {
  builtPieces = new Set();
}

function sizeText(m) {
  return `${m.width}×${m.depth}`;
}

/* ---- The switch and the list ---- */

async function openTableModels() {
  closeSettings();
  openTablePopup("🏰 Real-World Models", { kind: "models" }, `<div class="popup-note">Opening the box...</div>`);
  const popup = tablePopup;
  try {
    tableShelf = await apiFetch("/table-models");
  } catch (e) {
    if (tablePopup === popup) setTablePopupBody(`<div class="popup-note">${escapeHtml(e.message)}</div>`);
    return;
  }
  if (tablePopup === popup) renderTableModels();
}

function countText(n, word) {
  return `${n} ${word}${n === 1 ? "" : "s"}`;
}

function pieceCount(models) {
  return models.reduce((sum, m) => sum + m.count, 0);
}

function modelGroupsHtml(models) {
  return Object.entries(MODEL_KINDS).map(([kind, title]) => {
    const group = models.filter(m => (MODEL_KINDS[m.kind] ? m.kind : "other") === kind);
    return group.length ? `
      <details class="model-group" data-kind="${kind}" ${closedModelKinds.has(kind) ? "" : "open"} ontoggle="noteModelGroup(this)">
        <summary>${title}<span>${countText(group.length, "model")}, ${countText(pieceCount(group), "piece")}</span></summary>
        ${group.map(m => `
        <div class="offer-row">
          <div class="offer-text"><strong>${escapeHtml(m.name)}</strong>
            <div class="popup-note">${sizeText(m)} squares • have ${m.count}</div>
            ${m.description ? `<div class="popup-note">${escapeHtml(m.description)}</div>` : ""}</div>
          <button data-model="${escapeHtml(m.model_id)}" onclick="openModelForm(this.dataset.model)">Edit</button>
        </div>`).join("")}
      </details>` : "";
  }).join("");
}

function noteModelGroup(el) {
  el.open ? closedModelKinds.delete(el.dataset.kind) : closedModelKinds.add(el.dataset.kind);
}

function modelsBackupHtml(b) {
  if (!b) return "";
  const when = b.saved_at ? new Date(b.saved_at).toLocaleString("en-GB", { day: "2-digit", month: "2-digit", year: "numeric", hour: "2-digit", minute: "2-digit" }) : "";
  return `<div class="popup-section"><h4>Copy in Google Drive</h4>
    <div class="popup-note">The app keeps your models and grids in one file you can read, ${escapeHtml(b.filename)}, in AI_DM_Vault, ${escapeHtml(b.folder)}. It updates by itself a few seconds after each change.</div>
    <div class="popup-small">${when ? `Last saved ${when}.${b.up_to_date ? "" : " Your latest changes aren't in it yet."}` : "Not saved yet."}</div>
    <div class="row-wrap">
      ${b.file_id ? `<a style="color:var(--gold);align-self:center" href="https://drive.google.com/file/d/${encodeURIComponent(b.file_id)}/view" target="_blank" rel="noopener">Open it</a>` : ""}
      <button onclick="backUpModels()">Save it now</button>
    </div></div>`;
}

async function backUpModels() {
  const res = await runTableAction(() => apiFetch("/table-models/backup", "POST"));
  if (!res) return;
  tableShelf = res;
  showToast(res.backup.up_to_date ? "Saved to Google Drive." : "There's nothing to save yet.");
  if (tablePopup?.kind === "models") renderTableModels();
}

function renderTableModels() {
  const camp = openCampaign();
  const { models, layouts, settings } = tableShelf;
  const canSwitch = camp && !camp.archived;
  setTablePopupBody(`
    ${canSwitch ? `<label class="toggle-row"><span><strong>Use real-world models</strong><br />Off when you're on the move. On when you're at the table with the models.</span>
      <input type="checkbox" ${camp.use_table_models ? "checked" : ""} onchange="setUseTableModels(this)" /></label>
    <div class="popup-note">When it's on, the DM still makes each place to suit the story, then uses any of the models below that fit it. 🏰 Build guide on the Grid tab shows where each one goes, and what it stands in for. Some places won't use any, so play those in the app. The switch is only for ${escapeHtml(camp.name || "this campaign")}, and starts off in each new campaign.</div>` : ""}
    <div class="popup-note"><strong>Your models, real grids and saved layouts below are shared by every campaign</strong>, so you only enter them once.</div>
    <div class="popup-section">
      <h4>Your models</h4>
      <div class="row-wrap">
        <button class="gold" onclick="openModelBulk()">+ Add several</button>
        <button onclick="openModelForm()">+ Add one</button>
      </div>
      ${models.length ? `<div class="popup-note">${countText(models.length, "model")}, ${countText(pieceCount(models), "piece")} in all. Tap a category to close or open it.</div>${modelGroupsHtml(models)}`
        : `<div class="popup-note">Nothing here yet.</div>`}
    </div>
    <div class="popup-section">
      <h4>Your real grids</h4>
      <div class="popup-note">Add each grid you can put on the table. The build guide picks the best one for a scene, or shows how to join several. The DM fits places to them when it can, but some need to be bigger.</div>
      ${(settings.grids || []).map(g => `
        <div class="offer-row"><div class="offer-text"><strong>${escapeHtml(g.name)}</strong>
          <div class="popup-note">${sizeText(g)} squares • have ${g.count} • ${g.numbered ? panelNumbersText(g) : "no numbers on it"}</div></div>
          <button data-grid="${escapeHtml(g.grid_id)}" onclick="openRealGridForm(this.dataset.grid)">Edit</button></div>`).join("")}
      <button class="gold" onclick="openRealGridForm()">+ Add a grid</button>
      <div class="number-grid">
        <div class="field"><label for="squareCm">One square (cm)</label><input id="squareCm" type="number" min="0" max="50" step="0.01" inputmode="decimal" value="${settings.square_cm || ""}" /></div>
      </div>
      <button onclick="saveTableSettings()">Save square size</button>
    </div>
    ${modelsBackupHtml(tableShelf.backup)}
    ${layouts.length ? `<div class="popup-section"><h4>Saved layouts</h4>${layouts.map(x => `
      <div class="offer-row"><div class="offer-text"><strong>${escapeHtml(x.name)}</strong>
        <div class="popup-note">${x.width}×${x.height} squares • ${x.pieces} model${x.pieces === 1 ? "" : "s"}</div></div>
        ${canSwitch ? `<button data-layout="${escapeHtml(x.layout_id)}" onclick="openUseLayout(this.dataset.layout)">Use</button>` : ""}
        <button data-layout="${escapeHtml(x.layout_id)}" onclick="openRemoveLayout(this.dataset.layout)">Remove</button>
      </div>`).join("")}</div>` : ""}
  `);
}

async function setUseTableModels(box) {
  box.disabled = true;
  const res = await runTableAction(() => apiFetch(campaignPath(), "PATCH", { use_table_models: box.checked }));
  if (tablePopup?.kind !== "models") return;
  if (res) showToast(res.use_table_models ? "The DM will use your models where they suit the story, from the next grid." : "Real-world models are off.", 4000);
  renderTableModels();
}

async function saveTableSettings() {
  const res = await runTableAction(() => apiFetch("/table-models/settings", "PUT", {
    square_cm: Number(document.getElementById("squareCm").value) || 0
  }));
  if (!res) return;
  showToast("Square size saved.");
  openTableModels();
}

/* ---- Real grids ---- */

// The numbers on its top-left square. Unless its corners were given, a grid counts from its own centre, the way the app does
function panelBounds(g) {
  if (g.min_x != null && g.max_y != null) return { minX: g.min_x, maxY: g.max_y };
  return { minX: -Math.floor((g.width - 1) / 2), maxY: g.depth - 1 - Math.floor((g.depth - 1) / 2) };
}

function panelNumbersText(g) {
  const { minX, maxY } = panelBounds(g);
  return `numbered X${minX} Y${maxY - g.depth + 1} to X${minX + g.width - 1} Y${maxY}`;
}

// Reads any two opposite corners, such as "X-16 Y-11 to X16 Y12" or "-16,-11 to 16,12"
function readCorners(text) {
  const found = [...text.replace(/[\u2212\u2013]/g, "-").matchAll(/(-?\d+)(?:\s*,\s*Y?|\s*Y)\s*(-?\d+)/gi)].map(m => [Number(m[1]), Number(m[2])]);
  if (found.length !== 2) return null;
  const [[x1, y1], [x2, y2]] = found;
  return { width: Math.abs(x1 - x2) + 1, depth: Math.abs(y1 - y2) + 1, min_x: Math.min(x1, x2), max_y: Math.max(y1, y2) };
}

function openRealGridForm(gridId = "") {
  const g = (tableShelf?.settings.grids || []).find(x => x.grid_id === gridId);
  const corners = g?.numbered ? panelNumbersText(g).replace("numbered ", "") : "";
  openTablePopup(g ? `Edit ${g.name}` : "Add a grid", { kind: "real-grid", gridId }, `
    <div class="field"><label for="realName">Name</label><input id="realName" maxlength="40" value="${escapeHtml(g?.name || "")}" placeholder="e.g. Big grid" /></div>
    <div class="field"><label for="realCorners">Two opposite corner squares, if it has numbers on it</label><input id="realCorners" maxlength="60" autocapitalize="characters" autocomplete="off" value="${corners}" oninput="useCorners()" placeholder="e.g. X-16 Y-11 to X16 Y12" /></div>
    <div class="popup-note">Or give its size instead:</div>
    <div class="number-grid">
      <div class="field"><label for="realWidth">X size (across)</label><input id="realWidth" type="number" min="2" max="100" inputmode="numeric" value="${g?.width || ""}" oninput="useRealSize()" /></div>
      <div class="field"><label for="realDepth">Y size (up and down)</label><input id="realDepth" type="number" min="2" max="100" inputmode="numeric" value="${g?.depth || ""}" oninput="useRealSize()" /></div>
      <div class="field"><label for="realCount">How many</label><input id="realCount" type="number" min="1" max="50" inputmode="numeric" value="${g?.count || 1}" /></div>
    </div>
    <label class="split-name"><input id="realNumbered" type="checkbox" ${!g || g.numbered ? "checked" : ""} onchange="showRealNumbers()" /> It has X and Y numbers on it</label>
    <div id="realNumbers" class="popup-note"></div>
    <button class="primary" onclick="submitRealGrid()">Save</button>
    <div class="row-wrap">
      <button onclick="openTableModels()">Back to the list</button>
      ${g ? `<button class="danger" onclick="openRemoveRealGrid()">Remove...</button>` : ""}
    </div>
  `);
  showRealNumbers();
}

function realGridInput() {
  const num = id => parseInt(document.getElementById(id).value, 10) || 0;
  return { name: document.getElementById("realName").value.trim(), width: num("realWidth"), depth: num("realDepth"), count: num("realCount") || 1, numbered: document.getElementById("realNumbered").checked, ...readCorners(document.getElementById("realCorners").value) };
}

// The corners fill in the size, and typing a size clears the corners
function useCorners() {
  const read = readCorners(document.getElementById("realCorners").value);
  if (read) {
    document.getElementById("realWidth").value = read.width;
    document.getElementById("realDepth").value = read.depth;
    document.getElementById("realNumbered").checked = true;
  }
  showRealNumbers();
}

function useRealSize() {
  document.getElementById("realCorners").value = "";
  showRealNumbers();
}

function showRealNumbers() {
  const g = realGridInput();
  const typed = document.getElementById("realCorners").value.trim();
  document.getElementById("realNumbers").textContent = !g.numbered ? "The build guide will count squares from its bottom-left corner instead."
    : typed && g.min_x == null ? "Type both corners, such as X-16 Y-11 to X16 Y12."
    : g.min_x != null ? `That's ${g.width} across and ${g.depth} up and down.`
    : g.width > 1 && g.depth > 1 ? `It should be ${panelNumbersText(g)}. If yours is different, type its corners above.` : "";
}

async function submitRealGrid() {
  const body = { ...realGridInput(), grid_id: tablePopup.gridId };
  if (document.getElementById("realCorners").value.trim() && body.min_x == null) return showToast("Type both corners, such as X-16 Y-11 to X16 Y12, or clear that box.", 4000);
  if (await runTableAction(() => apiFetch("/table-grids", "POST", body))) openTableModels();
}

function openRemoveRealGrid() {
  const g = tableShelf.settings.grids.find(x => x.grid_id === tablePopup.gridId);
  if (!g) return;
  openTablePopup(`Remove ${g.name}?`, { kind: "real-grid-remove", gridId: g.grid_id }, `
    <div>This takes the grid off the list for every campaign. Your models and battle grids are kept.</div>
    ${confirmFieldHtml(g.name, "Remove it", "submitRemoveRealGrid()")}
  `);
}

async function submitRemoveRealGrid() {
  const path = `/table-grids/${encodeURIComponent(tablePopup.gridId)}?confirm=${encodeURIComponent(typedName())}`;
  if (await runTableAction(() => apiFetch(path, "DELETE"))) openTableModels();
}

function openModelForm(modelId = "") {
  const m = (tableShelf?.models || []).find(x => x.model_id === modelId);
  openTablePopup(m ? `Edit ${m.name}` : "Add a model", { kind: "model-form", modelId }, `
    <div class="field"><label for="modelName">Name</label><input id="modelName" maxlength="60" value="${escapeHtml(m?.name || "")}" placeholder="e.g. Ruined stone wall" /></div>
    <div class="field"><label for="modelKind">What is it?</label><select id="modelKind">
      ${m ? "" : `<option value="">Work it out from the name</option>`}
      ${Object.entries(MODEL_KINDS).map(([id, name]) => `<option value="${id}" ${m?.kind === id ? "selected" : ""}>${name}</option>`).join("")}</select></div>
    <div class="number-grid">
      <div class="field"><label for="modelWidth">Squares wide</label><input id="modelWidth" type="number" min="1" max="30" inputmode="numeric" value="${m?.width || 1}" /></div>
      <div class="field"><label for="modelDepth">Squares deep</label><input id="modelDepth" type="number" min="1" max="30" inputmode="numeric" value="${m?.depth || 1}" /></div>
      <div class="field"><label for="modelCount">How many</label><input id="modelCount" type="number" min="1" max="200" inputmode="numeric" value="${m?.count || 1}" /></div>
    </div>
    <div class="field"><label for="modelAbout">Description (optional)</label><textarea id="modelAbout" rows="2" maxlength="300" placeholder="What it looks like, so the DM knows what it could stand in for. Add &quot;Stored in drawer 3&quot; and the build guide will say so">${escapeHtml(m?.description || "")}</textarea></div>
    <button class="primary" onclick="submitModel()">Save</button>
    <div class="row-wrap">
      <button onclick="openTableModels()">Back to the list</button>
      ${m ? `<button class="danger" onclick="openRemoveModel()">Remove...</button>` : ""}
    </div>
  `);
}

async function submitModel() {
  const val = id => document.getElementById(id).value.trim();
  const res = await runTableAction(() => apiFetch("/table-models", "POST", {
    model_id: tablePopup.modelId, name: val("modelName"), kind: val("modelKind"), description: val("modelAbout"),
    width: parseInt(val("modelWidth"), 10) || 0, depth: parseInt(val("modelDepth"), 10) || 0, count: parseInt(val("modelCount"), 10) || 1
  }));
  if (res) openTableModels();
}

function openRemoveModel() {
  const m = tableShelf.models.find(x => x.model_id === tablePopup.modelId);
  if (!m) return;
  openTablePopup(`Remove ${m.name}?`, { kind: "model-remove", modelId: m.model_id }, `
    <div>This takes it off the list for every campaign. Grids and layouts already built with it are kept.</div>
    ${confirmFieldHtml(m.name, "Remove it", "submitRemoveModel()")}
  `);
}

async function submitRemoveModel() {
  const path = `/table-models/${encodeURIComponent(tablePopup.modelId)}?confirm=${encodeURIComponent(typedName())}`;
  if (await runTableAction(() => apiFetch(path, "DELETE"))) openTableModels();
}

function openModelBulk() {
  openTablePopup("Add several models", { kind: "model-bulk" }, `
    <div>One model on each line: <strong>name, size, how many, description</strong>. Only the name and size are needed. Size is in grid squares, wide by deep.</div>
    <textarea id="modelLines" rows="9" aria-label="Models, one per line" placeholder="Stone wall, 2x1, 12, grey brick&#10;Dungeon door, 1x1, 4&#10;Dad's inn, 4x3, 1, two floors with a red roof&#10;Goblin, 1x1, 6"></textarea>
    <div id="modelProblems"></div>
    <button class="primary" onclick="submitModelBulk()">Add them</button>
    <button onclick="openTableModels()">Back to the list</button>
    <div class="popup-note">Using a name that's already on the list corrects it.</div>
  `);
}

async function submitModelBulk() {
  const text = document.getElementById("modelLines").value;
  const res = await runTableAction(() => apiFetch("/table-models/bulk", "POST", { text }));
  if (!res || tablePopup?.kind !== "model-bulk") return;
  showToast(`${res.saved.length} model${res.saved.length === 1 ? "" : "s"} saved.`);
  if (!res.problems.length) return openTableModels();
  // Leave only the lines that need fixing
  document.getElementById("modelLines").value = res.problems.map(p => p.replace(/: [^:]*$/, "")).join("\n");
  document.getElementById("modelProblems").innerHTML = `<strong>These need fixing:</strong>${res.problems.map(p => `<div class="popup-note">${escapeHtml(p)}</div>`).join("")}`;
}

/* ---- Build guide ---- */

// The squares of the grid under a model. A big one can hang over the edge, so this may be only part of it.
function modelSquares(p, grid) {
  const pos = parseCoord(p.coord, grid);
  const out = [];
  for (let r = 0; r < p.depth; r++) for (let c = 0; c < p.width; c++) {
    const [col, row] = [pos.c + c, pos.r + r];
    if (col >= 0 && row >= 0 && col < grid.width && row < grid.height) out.push(squareName(grid, col, row));
  }
  return out;
}

// What the party can see: a model shows once any part of it is out of the fog
function buildPlan(grid) {
  const fog = fogView(grid);
  const order = Object.keys(MODEL_KINDS);
  const pieces = (grid.models || []).map(p => ({ ...p, squares: modelSquares(p, grid) }))
    .filter(p => p.squares.some(sq => !fog.isHidden(sq)));
  pieces.sort((a, b) => order.indexOf(a.kind) - order.indexOf(b.kind) || parseCoord(a.coord).r - parseCoord(b.coord).r || parseCoord(a.coord).c - parseCoord(b.coord).c);
  const covered = new Set(pieces.flatMap(p => p.squares));
  const draw = {};
  fog.terrain.filter(t => t.type !== "solid" && !covered.has(String(t.coord).toUpperCase())).forEach(t => {
    const name = t.label || t.type;
    (draw[name] = draw[name] || []).push(t.coord);
  });
  return { pieces, draw, tokens: fog.tokens };
}

// Joins real grids edge to edge from one corner, without overlapping, to cover as much of the scene as they can
function joinPanels(width, height, stock, firstType, byColumn) {
  const left = stock.map(s => s.count);
  const covered = new Uint8Array(width * height);
  const placed = [];
  for (let i = 0; i < width * height && placed.length < 24; i++) {
    const [c, r] = byColumn ? [Math.floor(i / height), i % height] : [i % width, Math.floor(i / width)];
    if (covered[r * width + c]) continue;
    let best = null;
    stock.forEach((s, type) => {
      if (!left[type] || (!placed.length && type !== firstType)) return;
      // Turning a numbered grid would put its numbers sideways
      (s.numbered || s.width === s.depth ? [[s.width, s.depth]] : [[s.width, s.depth], [s.depth, s.width]]).forEach(([w, d]) => {
        if (placed.some(p => c < p.c + p.w && p.c < c + w && r < p.r + p.d && p.r < r + d)) return;
        const gain = Math.min(w, width - c) * Math.min(d, height - r);
        if (!best || gain > best.gain || (gain === best.gain && w * d < best.w * best.d)) best = { own: s, type, c, r, w, d, gain };
      });
    });
    if (!best) continue;
    left[best.type]--;
    placed.push(best);
    for (let y = r; y < Math.min(height, r + best.d); y++) covered.fill(1, y * width + c, y * width + Math.min(width, c + best.w));
  }
  return { placed, bare: covered.reduce((n, v) => n - v, width * height) };
}

// Which real grids to use for this scene and where each goes. Everyone's device works out the same answer.
let panelPlanMemo = { key: "", plan: null };
function panelPlan(grid, own) {
  const chosen = Object.fromEntries(Object.entries(grid.real_grids || {}).filter(([id]) => own.some(g => g.grid_id === id)));
  const key = JSON.stringify([grid.width, grid.height, grid.min_x, grid.max_y, own, chosen]);
  if (panelPlanMemo.key === key) return panelPlanMemo.plan;
  const picked = Object.keys(chosen).length > 0;
  const stock = own.map(g => ({ ...g, count: picked ? Math.min(g.count, chosen[g.grid_id] || 0) : g.count })).filter(g => g.count > 0);
  const { width, height } = grid;
  const one = stock.filter(g => g.width >= width && g.depth >= height).sort((a, b) => a.width * a.depth - b.width * b.depth)[0];
  let plan = { placed: [], bare: width * height };
  if (one) {
    // On a grid with the same numbers, the scene goes where the numbers match, if it fits there
    const { minX, maxY } = panelBounds(one);
    const [c, r] = [minX - grid.min_x, grid.max_y - maxY];
    const matches = one.numbered && c <= 0 && r <= 0 && c + one.width >= width && r + one.depth >= height;
    plan = { placed: [{ own: one, w: one.width, d: one.depth, c: matches ? c : 0, r: matches ? r : height - one.depth }], bare: 0, matches };
  } else {
    stock.forEach((_, type) => [false, true].forEach(byColumn => {
      const next = joinPanels(width, height, stock, type, byColumn);
      if (next.bare < plan.bare || (next.bare === plan.bare && next.placed.length < plan.placed.length)) plan = next;
    }));
  }
  // When it can't all fit, build the middle of the scene
  if (plan.bare && plan.placed.length) {
    const spare = [width - Math.max(...plan.placed.map(p => p.c + p.w)), height - Math.max(...plan.placed.map(p => p.r + p.d))].map(n => Math.max(0, n));
    const [first] = plan.placed;
    const { minX, maxY } = panelBounds(first.own);
    const [c, r] = [minX - grid.min_x, grid.max_y - maxY];
    const line = plan.placed.length === 1 && first.own.numbered; // so its numbers match the app's
    const across = line && c >= 0 && c <= spare[0] ? c : Math.floor(spare[0] / 2);
    const down = line && r >= 0 && r <= spare[1] ? r : Math.floor(spare[1] / 2);
    plan.placed.forEach(p => { p.c += across; p.r += down; });
    plan.matches = line && first.c === c && first.r === r;
  }
  plan.placed.forEach((p, i) => { p.letter = String.fromCharCode(65 + i); });
  plan.picked = picked;
  panelPlanMemo = { key, plan };
  return plan;
}

// The square on the real grid itself, such as "B X-9 Y2". A grid without numbers is counted from its bottom-left corner.
function panelSquare(sq, grid, plan) {
  const { c, r } = parseCoord(sq, grid);
  const p = plan.placed.find(x => c >= x.c && r >= x.r && c < x.c + x.w && r < x.r + x.d);
  if (!p) return "";
  const { minX, maxY } = panelBounds(p.own);
  return p.own.numbered ? `${p.letter} X${minX + c - p.c} Y${maxY - (r - p.r)}` : `${p.letter} ${c - p.c + 1} across, ${p.r + p.d - r} up`;
}

// Where something is on the real grids. Nothing to add when their numbers are the same as the app's.
function panelText(squares, grid, plan) {
  if (!plan.placed.length || !squares.length) return "";
  const ends = [...new Set([squares[0], squares[squares.length - 1]])].map(sq => panelSquare(sq, grid, plan));
  if (!ends.some(Boolean)) return "<br />Not on your grids, so only in the app";
  if (plan.matches && ends.every(Boolean)) return "";
  return `<br />On your grids: ${escapeHtml(ends.map(end => end || "past the edge").join(" to "))}`;
}

function panelsHtml(grid, own, plan, canAct) {
  if (!own.length) return "";
  const rows = plan.placed.map(p => {
    const from = squareName(grid, Math.max(0, p.c), Math.max(0, p.r));
    const to = squareName(grid, Math.min(grid.width, p.c + p.w) - 1, Math.min(grid.height, p.r + p.d) - 1);
    const numbers = plan.matches ? "Its numbers are the same as the app's here." : p.own.numbered
      ? `On its own numbers, that's ${panelSquare(from, grid, plan).slice(2)} to ${panelSquare(to, grid, plan).slice(2)}.` : p.w !== p.own.width ? "Turn it sideways." : "";
    return `<div class="popup-small"><strong>${p.letter}. ${escapeHtml(p.own.name)}</strong> (${sizeText(p.own)}): covers ${from} to ${to}. ${numbers}</div>`;
  });
  return `<div class="popup-section"><h4>Your real grids</h4>
    ${rows.join("")}
    ${plan.placed.length > 1 ? `<div class="popup-note">Put them edge to edge, as the blue lines show.</div>` : ""}
    ${plan.placed.some(p => !p.own.numbered) ? `<div class="popup-note">On one with no numbers, count from its bottom-left square, which is 1 across, 1 up.</div>` : ""}
    ${plan.bare ? `<div class="popup-warning">${countText(plan.bare, "square")} of this place won't fit on ${plan.picked ? "the grids you chose" : "your grids"}. Play that part in the app.</div>` : ""}
    ${canAct ? `<button onclick="openChoosePanels()">Choose grids</button>` : ""}</div>`;
}

function openChoosePanels() {
  const own = currentState.table_models.settings.grids;
  const now = currentState.active_grid.real_grids || {};
  openTablePopup("Choose grids", { kind: "real-grids-choose" }, `
    <div>How many of each are you using for this place? The guide works out how to join them.</div>
    ${own.map(g => `<div class="offer-row"><div class="offer-text"><strong>${escapeHtml(g.name)}</strong><div class="popup-note">${sizeText(g)} squares • have ${g.count}</div></div>
      <input class="panel-count" type="number" min="0" max="${g.count}" inputmode="numeric" style="width:72px" aria-label="How many of ${escapeHtml(g.name)}" data-grid="${escapeHtml(g.grid_id)}" value="${now[g.grid_id] || 0}" /></div>`).join("")}
    <button class="primary" onclick="submitPanels()">Use these</button>
    <div class="row-wrap"><button onclick="submitPanels(true)">Let the app choose</button><button onclick="openBuildGuide()">Back to the guide</button></div>
  `);
}

async function submitPanels(auto = false) {
  const chosen = auto ? {} : Object.fromEntries([...document.querySelectorAll(".panel-count")].map(el => [el.dataset.grid, parseInt(el.value, 10) || 0]).filter(([, n]) => n > 0));
  if (!auto && !Object.keys(chosen).length) return showToast("Pick at least one grid, or let the app choose.");
  if (await runTableAction(() => apiFetch(campaignPath("/grid/real-grids"), "PUT", { chosen }))) openBuildGuide();
}

function overhangText(p, grid) {
  const { c, r } = parseCoord(p.coord, grid);
  const past = [["left", -c], ["right", c + p.width - grid.width], ["top", -r], ["bottom", r + p.depth - grid.height]].filter(([, n]) => n > 0);
  return past.length ? `, hanging off the ${past.map(([side, n]) => `${side} by ${countText(n, "square")}`).join(" and the ")}` : "";
}

function pieceText(p, grid) {
  const squares = p.squares;
  const where = squares.length === 1 ? squares[0] : `${squares[0]} to ${squares[squares.length - 1]}`;
  const way = p.width > p.depth ? ", long side across" : p.depth > p.width ? ", long side up and down" : "";
  return `${where}${way}${overhangText(p, grid)}`;
}

// The miniature the server chose for each creature, which may be a similar one standing in. Without one, it goes by name.
function matchMinis(tokens, models) {
  const words = text => String(text).toLowerCase().match(/[a-z]{3,}/g) || [];
  const chosen = tk => models.find(m => tk.model_id && m.model_id === tk.model_id);
  const left = models.filter(m => m.kind === "mini")
    .map(m => ({ ...m, count: m.count - tokens.filter(tk => tk.model_id === m.model_id).length }));
  return tokens.map(tk => {
    if (chosen(tk)) return { token: tk, mini: chosen(tk) };
    const names = words(`${tk.name} ${tk.token_id}`).map(w => w.replace(/s$/, ""));
    const mini = left.find(m => m.count > 0 && words(m.name).some(w => names.includes(w.replace(/s$/, ""))));
    if (mini) mini.count--;
    return { token: tk, mini };
  });
}

// Creatures that have just come out of the fog, when they're using real models. The DM's next reply lists them for everyone else.
function newlySeen(before, now) {
  if (!currentState?.campaign?.use_table_models || !before || !now || before.made_at !== now.made_at) return [];
  const known = new Set(fogView(before).tokens.map(tk => tk.token_id));
  const models = currentState.table_models?.models || [];
  return fogView(now).tokens.filter(tk => tk.kind !== "player" && !known.has(tk.token_id))
    .map(tk => ({ ...tk, mini: models.find(m => m.model_id === tk.model_id)?.name }));
}

// Who the DM's reply brought onto the grid, and which miniature goes where. The server only sends these with real models on.
function arrivalsHtml(arrivals) {
  if (!arrivals?.length) return "";
  const { models = [], settings = {} } = currentState?.table_models || {};
  const grid = currentState?.active_grid;
  const row = a => {
    const mini = a.mini ? `<strong>${escapeHtml(a.mini)}</strong>${escapeHtml(storedText(models.find(m => m.model_id === a.model_id)))}` : "any spare miniature";
    const real = grid?.width && grid.room_name === a.place ? panelText([a.coord], grid, panelPlan(grid, settings.grids || [])) : "";
    const what = a.how === "here" ? `<strong>${escapeHtml(a.name)}</strong> is here.`
      : a.how === "entered" ? `<strong>${escapeHtml(a.name)}</strong> has entered${a.place ? ` ${escapeHtml(a.place)}` : ""}.` : `You notice <strong>${escapeHtml(a.name)}</strong>.`;
    return `<li class="${a.kind === "enemy" ? "enemy" : ""}">${what} Use ${mini} and place it at <strong>${escapeHtml(a.coord)}</strong>.${real}</li>`;
  };
  return `<div class="inline-grid-card arrivals"><strong>♟ Put on the table</strong><ul>${arrivals.map(row).join("")}</ul>
    <button class="sm gold" onclick="openBuildGuide()">🏰 Build guide</button></div>`;
}

// Where a model is kept, when its description says so, such as "Stored in drawer 28"
function storedText(model) {
  const place = (model?.description || "").match(/\b(?:stored|stores|kept)\s+in\s+([^.;\n]+)/i);
  return place ? ` (stored in ${place[1].trim()})` : "";
}

function planSvg(grid, pieces, panels) {
  const cell = 60;
  const edge = 40;
  const outlines = pieces.map((p, i) => {
    const pos = parseCoord(p.coord);
    const [left, top] = [Math.max(0, pos.c), Math.max(0, pos.r)];
    const across = Math.min(grid.width, pos.c + p.width) - left;
    const down = Math.min(grid.height, pos.r + p.depth) - top;
    const x = edge + left * cell;
    const y = edge + top * cell;
    const done = builtPieces.has(p.placement_id);
    return `<rect class="piece${done ? " done" : ""}" x="${x + 3}" y="${y + 3}" width="${across * cell - 6}" height="${down * cell - 6}" rx="7"/>
      <circle class="piece-dot${done ? " done" : ""}" cx="${x + 15}" cy="${y + 15}" r="12"/><text class="piece-no" x="${x + 15}" y="${y + 20}">${done ? "✓" : i + 1}</text>`;
  }).join("");
  const joins = panels.placed.length < 2 ? "" : panels.placed.map(p => {
    const [left, top] = [Math.max(0, p.c), Math.max(0, p.r)];
    const [right, bottom] = [Math.min(grid.width, p.c + p.w), Math.min(grid.height, p.r + p.d)];
    return `<rect x="${edge + left * cell}" y="${edge + top * cell}" width="${(right - left) * cell}" height="${(bottom - top) * cell}" fill="none" stroke="#7cc4ff" stroke-width="5"/>
      <text x="${edge + right * cell - 10}" y="${edge + bottom * cell - 10}" text-anchor="end" font-size="${Math.max(30, grid.width * 2)}" font-weight="700" fill="#7cc4ff">${p.letter}</text>`;
  }).join("");
  return bigGridSvg(grid, false).replace("</svg>", `${outlines}${joins}</svg>`);
}

function gridMiddleText(grid) {
  const [x, y] = [grid.min_x + grid.max_x, grid.min_y + grid.max_y];
  if (x === 0 && y === 0) return "<strong>X0 Y0</strong> is the centre.";
  if ((x === 0 || x === 1) && (y === 0 || y === 1)) return "<strong>X0 Y0</strong> is the middle, with the spare squares on the right or at the top.";
  return "<strong>X0 Y0</strong> is the centre of the part you started with.";
}

function openBuildGuide() {
  if (!currentState?.active_grid?.width) return showToast("There's no battle grid yet. Ask the DM to set one up.");
  openTablePopup("🏰 Build guide", { kind: "build" }, "");
  document.getElementById("tablePopup").classList.add("wide");
  renderBuildGuide();
}

function renderBuildGuide() {
  const grid = currentState?.active_grid;
  if (!grid?.width) return closeTablePopup();
  const { models, settings } = currentState.table_models || { models: [], settings: {} };
  const { pieces, draw, tokens } = buildPlan(grid);
  const canAct = !currentState.campaign?.archived && !isPlayer() && !tvMode;
  const cm = settings.square_cm;
  const ownGrids = settings.grids || [];
  const panels = panelPlan(grid, ownGrids);
  const minis = matchMinis(tokens, models);
  const hasMinis = models.some(m => m.kind === "mini");
  const drawn = Object.entries(draw);
  const miniRow = ({ token, mini }) =>
    `<div class="popup-small mini-row"><strong>${escapeHtml(token.coord)}</strong>: ${escapeHtml(token.name)}${mini ? `, use <strong>${escapeHtml(mini.name)}</strong>${escapeHtml(storedText(mini))}` : hasMinis ? ", use any spare miniature" : ""}${panelText([token.coord], grid, panels)}</div>`;
  const kindOf = tk => tk.kind === "player" || tk.kind === "enemy" ? tk.kind : "npc";
  const groups = [["player", "🟢 Heroes"], ["npc", "🟡 NPCs"], ["enemy", "🔴 Enemies"]]
    .map(([kind, title]) => [title, minis.filter(m => kindOf(m.token) === kind)]).filter(([, rows]) => rows.length);
  setTablePopupBody(`
    <div><strong>${escapeHtml(grid.room_name || "The grid")}</strong>: ${grid.width} squares across by ${grid.height} down${cm ? `, about ${Math.round(grid.width * cm)} × ${Math.round(grid.height * cm)} cm` : ""}. ${gridMiddleText(grid)} X goes from ${grid.min_x} to ${grid.max_x} (left to right) and Y from ${grid.min_y} to ${grid.max_y} (bottom to top). North is up.</div>
    <div class="plan-wrap">${planSvg(grid, pieces, panels)}</div>
    ${panelsHtml(grid, ownGrids, panels, canAct)}
    <div class="popup-section"><h4>Place these</h4>
      ${pieces.length ? pieces.map((p, i) => `
        <div class="offer-row">
          <label class="build-step"><input type="checkbox" ${builtPieces.has(p.placement_id) ? "checked" : ""} data-piece="${escapeHtml(p.placement_id)}" onchange="tickPiece(this)" />
            <span><strong>${i + 1}. ${escapeHtml(p.name)}</strong>${p.stands_for ? ` as ${escapeHtml(p.stands_for)}` : ""}<br /><span class="popup-note">${pieceText(p, grid)}${panelText(p.squares, grid, panels)}</span></span></label>
          ${canAct ? `<button data-piece="${escapeHtml(p.placement_id)}" data-name="${escapeHtml(p.name)}" onclick="liftPiece(this.dataset.piece, this.dataset.name)">Take off</button>` : ""}
        </div>`).join("") : `<div class="popup-note">${models.length ? "None of your models are on this grid, so play it in the app, or draw it on your real grid." : "Add your models in Settings, under Real-World Models."}</div>`}
      ${grid.fog_enabled ? `<div class="popup-note">🌫 More may appear here as you explore.</div>` : ""}
    </div>
    <div class="popup-section"><h4>Miniatures</h4>
      ${groups.map(([title, rows]) => `<div class="mini-group">${title}</div>${rows.map(miniRow).join("")}`).join("")}
      ${tokens.some(tk => tk.kind !== "player") ? "" : `<div class="popup-note">No NPCs or enemies in sight. They're added here as you notice them.</div>`}
    </div>
    ${gridLines(grid).length ? `<div class="popup-note">The pale lines are walls, on the lines between squares. Orange boxes on them are doors.</div>` : ""}
    ${drawn.length ? `<div class="popup-section"><h4>Only in the app, unless you draw them</h4>${drawn.map(([name, squares]) =>
      `<div class="popup-small"><strong>${escapeHtml(name)}</strong>: ${escapeHtml(squares.join(", "))}</div>`).join("")}</div>` : ""}
    ${canAct ? `<div class="row-wrap">
      ${models.length ? `<button class="gold" onclick="fitModels()">✨ Fit my models</button><button onclick="openPlaceModel()">+ Place one</button>` : ""}
      <button onclick="openSaveLayout()">💾 Save this layout</button>
      <button onclick="openTableModels()">Models and layouts</button>
    </div>` : ""}
  `);
}

function tickPiece(box) {
  box.checked ? builtPieces.add(box.dataset.piece) : builtPieces.delete(box.dataset.piece);
  renderBuildGuide();
}

async function fitModels() {
  const res = await runTableAction(() => apiFetch(campaignPath("/grid/models/auto"), "POST"));
  if (!res) return;
  const done = [res.placed && `Placed ${countText(res.placed, "more model")}.`, res.minis && `Chose ${countText(res.minis, "miniature")}.`].filter(Boolean);
  showToast(done.join(" ") || "No more of your models match what's on this grid.", 4000);
}

async function liftPiece(placementId, name) {
  const res = await runTableAction(() => apiFetch(campaignPath(`/grid/models/${encodeURIComponent(placementId)}`), "DELETE"));
  if (!res) return;
  builtPieces.delete(placementId);
  showToast(`Took off ${name}.`);
}

function openPlaceModel() {
  const { models } = currentState.table_models;
  const used = {};
  const { models: pieces, tokens } = currentState.active_grid;
  [...(pieces || []), ...(tokens || []).filter(tk => tk.model_id)].forEach(p => { used[p.model_id] = (used[p.model_id] || 0) + 1; });
  const free = models.filter(m => m.kind !== "mini" && m.count > (used[m.model_id] || 0));
  openTablePopup("Place a model", { kind: "model-place" }, free.length ? `
    <div class="field"><label for="placeModel">Model</label><select id="placeModel">${free.map(m =>
      `<option value="${escapeHtml(m.model_id)}">${escapeHtml(m.name)} (${sizeText(m)}, ${m.count - (used[m.model_id] || 0)} left)</option>`).join("")}</select></div>
    <div class="field"><label for="placeCoord">Its top-left square</label><input id="placeCoord" maxlength="12" autocapitalize="characters" autocomplete="off" placeholder="e.g. X3 Y-2" value="${escapeHtml(selectedTileCoord || "")}" /></div>
    <label class="split-name"><input id="placeTurned" type="checkbox" /> Turn it sideways</label>
    <button class="primary" onclick="submitPlaceModel()">Place it</button>
    <button onclick="openBuildGuide()">Back to the guide</button>
    <div class="popup-note">Empty squares under it will show it on everyone's grid too. A building or other large model can hang over the edge: give the top-left square it would have, even if that's off the grid, such as X${currentState.active_grid.min_x - 2} Y0.</div>`
    : `<div>Every model is already on the grid.</div><button onclick="openBuildGuide()">Back to the guide</button>`);
}

async function submitPlaceModel() {
  const res = await runTableAction(() => apiFetch(campaignPath("/grid/models"), "POST", {
    model_id: document.getElementById("placeModel").value, coord: document.getElementById("placeCoord").value.trim(),
    turned: document.getElementById("placeTurned").checked
  }));
  if (res) openBuildGuide();
}

/* ---- Saved layouts ---- */

function openSaveLayout() {
  openTablePopup("Save this layout", { kind: "layout-save" }, `
    <div>Keeps the scenery and where every model goes, so you can set the same table up for a new place. It works in any campaign.${currentState.active_grid.fog_enabled ? " Only the part you've explored is saved." : ""}</div>
    <div class="field"><label for="layoutName">Name</label><input id="layoutName" maxlength="60" placeholder="e.g. Two-room cellar" /></div>
    <button class="primary" onclick="submitSaveLayout()">Save</button>
    <button onclick="openBuildGuide()">Back to the guide</button>
  `);
}

async function submitSaveLayout() {
  const name = document.getElementById("layoutName").value.trim();
  const res = await runTableAction(() => apiFetch(campaignPath("/table-layouts"), "POST", { name }));
  if (!res) return;
  showToast(`Saved "${res.name}". The DM can use it again too.`, 4000);
  openBuildGuide();
}

function openUseLayout(layoutId) {
  const layout = tableShelf.layouts.find(x => x.layout_id === layoutId);
  if (!layout) return;
  const now = currentState?.active_grid;
  openTablePopup(`Use ${layout.name}`, { kind: "layout-use", layoutId }, `
    <div>${now?.width ? `This replaces <strong>${escapeHtml(now.room_name || "the current grid")}</strong> for everyone. The heroes come along. Other creatures on it are cleared.` : "This sets up a new battle grid for everyone."}</div>
    <div class="field"><label for="layoutRoom">What is this place called?</label><input id="layoutRoom" maxlength="80" value="${escapeHtml(layout.name)}" /></div>
    <button class="primary" onclick="submitUseLayout()">Set it up</button>
    <button onclick="openTableModels()">Cancel</button>
  `);
}

async function submitUseLayout() {
  const room_name = document.getElementById("layoutRoom").value.trim();
  const path = campaignPath(`/table-layouts/${encodeURIComponent(tablePopup.layoutId)}/use`);
  const res = await runTableAction(() => apiFetch(path, "POST", { room_name }));
  if (!res) return;
  switchView("grid");
  currentState?.campaign?.use_table_models ? openBuildGuide() : closeTablePopup();
}

function openRemoveLayout(layoutId) {
  const layout = tableShelf.layouts.find(x => x.layout_id === layoutId);
  if (!layout) return;
  openTablePopup(`Remove ${layout.name}?`, { kind: "layout-remove", layoutId }, `
    <div>This removes the saved layout for every campaign. Your models, and any grid already using it, are kept.</div>
    ${confirmFieldHtml(layout.name, "Remove it", "submitRemoveLayout()")}
  `);
}

async function submitRemoveLayout() {
  const path = `/table-layouts/${encodeURIComponent(tablePopup.layoutId)}?confirm=${encodeURIComponent(typedName())}`;
  if (await runTableAction(() => apiFetch(path, "DELETE"))) openTableModels();
}

window.addEventListener("DOMContentLoaded", () => {
  if (tvMode) startTv();
  setupChatInput();
  refreshHelper();
  updateWhisperUi();
  updateGridToolsUi();
  refreshVoices();
  if ("speechSynthesis" in window) {
    window.speechSynthesis.onvoiceschanged = refreshVoices;
  }

  attachPinchZoom("battleViewport", ratio => setBattleZoom(battleTileSize * ratio));
  attachPinchZoom("worldViewport", ratio => setWorldZoom(mapCache[activeMapScale].zoom * ratio));

  document.addEventListener("visibilitychange", () => {
    // iPhones pause sound when the app goes into the background
    if (document.visibilityState === "visible" && ambience.timer && !voiceListening) ambience.ctx.resume();
    if (document.visibilityState === "visible" && prefs.liveCoopSync && connected()) {
      pollCoopSync(false);
    }
  });

  setEffectsOn(prefs.effects);
  startAccount();
});
