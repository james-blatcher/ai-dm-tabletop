const DEFAULTS = {
  apiUrl: "https://james-niall-ai-dnd-287440827217.europe-west1.run.app",
  apiPin: "",
  campaignId: "descent_into_avernus_01",
  driveSubpath: "Campaigns/Descent_into_Avernus_01_Main"
};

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
let availableVoices = [];

let diceState = { sides: 20, count: 1, mod: 0, mode: "normal", lastFormatted: "" };

function loadConfig() {
  return {
    apiUrl: (localStorage.getItem("aidm_url") || DEFAULTS.apiUrl).replace(/\/+$/, ""),
    apiPin: localStorage.getItem("aidm_pin") || "",
    campaignId: localStorage.getItem("aidm_camp") || DEFAULTS.campaignId,
    driveSubpath: localStorage.getItem("aidm_drive") || DEFAULTS.driveSubpath
  };
}

function loadPrefs() {
  return {
    actionCoach: localStorage.getItem("aidm_coach") === "true",
    autoReadDm: localStorage.getItem("aidm_autoread") === "true",
    autoPaintNpc: localStorage.getItem("aidm_autopaint_npc") !== "false",
    autoPaintDiscoveries: localStorage.getItem("aidm_autopaint_vis") !== "false",
    liveCoopSync: localStorage.getItem("aidm_coop_sync") !== "false",
    ttsVoiceName: localStorage.getItem("aidm_voice") || "",
    ttsRate: parseFloat(localStorage.getItem("aidm_rate") || "1.0")
  };
}

function savePrefs() {
  localStorage.setItem("aidm_coach", String(prefs.actionCoach));
  localStorage.setItem("aidm_autoread", String(prefs.autoReadDm));
  localStorage.setItem("aidm_autopaint_npc", String(prefs.autoPaintNpc));
  localStorage.setItem("aidm_autopaint_vis", String(prefs.autoPaintDiscoveries));
  localStorage.setItem("aidm_coop_sync", String(prefs.liveCoopSync));
  localStorage.setItem("aidm_voice", prefs.ttsVoiceName);
  localStorage.setItem("aidm_rate", String(prefs.ttsRate));
  updateCoachUi();
  restartSyncLoop();
}

function _speakerStorageKey() {
  return `aidm_speaker_${config.campaignId}`;
}

// The saved choice wins: before the first sync the dropdown only holds "Party"
function getActiveSpeaker() {
  const sel = document.getElementById("speakerSelect");
  return localStorage.getItem(_speakerStorageKey()) || (sel ? sel.value : "") || "Party";
}

function showToast(msg, ms = 3200) {
  const el = document.getElementById("toast");
  el.textContent = msg;
  el.style.display = "block";
  clearTimeout(el._timer);
  el._timer = setTimeout(() => { el.style.display = "none"; }, ms);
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

async function apiFetch(path, method = "GET", body = null) {
  if (!config.apiPin) {
    openSettings();
    throw new Error("Please enter your API PIN in Settings first.");
  }
  const opts = {
    method,
    headers: {
      "Content-Type": "application/json",
      "X-API-PIN": config.apiPin
    }
  };
  if (body !== null) opts.body = JSON.stringify(body);
  const res = await fetch(`${config.apiUrl}${path}`, opts);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.detail || `HTTP ${res.status}`);
    err.status = res.status;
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
  whisperMode = false;
  updateWhisperUi();
  // Clear the previous character's private messages straight away, then reload as the new viewer
  document.querySelectorAll("#chatFeed .msg.whisper").forEach(el => el.remove());
  lastMessagesFingerprint = "";
  if (config.apiPin) pollCoopSync(true);
}

/* --------------------------------------------------------------------------
   Stage 13: Push-to-Talk Voice Input (Web Speech API, en-GB)
-------------------------------------------------------------------------- */

function _setVoiceUi(listening, previewText = "") {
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
    input.value = merged;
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
    _setVoiceUi(false);
  };

  rec.onend = () => {
    if (voiceFinalTranscript) {
      input.value = [voiceBaseText, voiceFinalTranscript].filter(Boolean).join(" ");
    }
    voiceRecognizer = null;
    _setVoiceUi(false);
    input.focus();
  };

  try {
    rec.start();
  } catch (e) {
    voiceRecognizer = null;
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

function updateCoopBusyBanner(isBusy, busyBy) {
  remoteDmBusy = Boolean(isBusy && !localTurnInFlight);
  const bar = document.getElementById("coopBusyBar");
  const sendBtn = document.getElementById("btnSend");
  if (bar) {
    if (remoteDmBusy) {
      bar.innerHTML = `<span>🎲 <strong>Dungeon Master</strong> is responding to <strong>${escapeHtml(busyBy || "another player")}</strong>...</span><span class="badge gold">Live</span>`;
      bar.classList.add("active");
    } else {
      bar.classList.remove("active");
    }
  }
  if (sendBtn && !localTurnInFlight) {
    sendBtn.disabled = remoteDmBusy;
  }
}

function restartSyncLoop() {
  if (syncPollTimer) {
    clearInterval(syncPollTimer);
    syncPollTimer = null;
  }
  if (!prefs.liveCoopSync || !config.apiPin) {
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
  if (!config.apiPin) return;
  if (syncPollInFlight || localTurnInFlight) {
    if (forceFull) syncForcePending = true;
    return;
  }
  syncPollInFlight = true;
  try {
    const since = forceFull ? 0 : lastSyncVersion;
    const viewer = getActiveSpeaker();
    const res = await apiFetch(
      `/campaigns/${encodeURIComponent(config.campaignId)}/sync?since_version=${since}&viewer=${encodeURIComponent(viewer)}`
    );
    // The player switched character mid-request: drop this reply, a fresh sync is already queued
    if (viewer !== getActiveSpeaker()) return;

    updateCoopBusyBanner(res.dm_busy, res.dm_busy_by);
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
      checkStaleSession(res.state.session_meta);

      if (prevSession && nextSession && prevSession !== nextSession) {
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
  } catch {
    setSyncDot("err", "Sync reconnecting...");
  } finally {
    syncPollInFlight = false;
    _runPendingSync();
  }
}

function _runPendingSync() {
  if (!syncForcePending || syncPollInFlight || localTurnInFlight) return;
  syncForcePending = false;
  pollCoopSync(true);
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
  const recapNode = feed.querySelector(".msg.recap");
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
    const card = appendMessage(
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
          appendInlineNpcCard(u, false);
        }
      });
    }
    if (Array.isArray(m.visual_requests) && m.visual_requests.length) {
      m.visual_requests.forEach(v => appendInlineVisualCard(v, false));
    }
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

function updateCoachUi() {
  const btn = document.getElementById("btnCoachToggle");
  if (btn) {
    btn.textContent = prefs.actionCoach ? "🧭 Coach: ON" : "🧭 Coach: OFF";
    btn.classList.toggle("emerald", prefs.actionCoach);
  }
  const chk = document.getElementById("cfgCoach");
  if (chk) chk.checked = prefs.actionCoach;
}

function toggleActionCoach() {
  prefs.actionCoach = !prefs.actionCoach;
  savePrefs();
  showToast(
    prefs.actionCoach
      ? "Action Coach ON — DM will list remaining available actions."
      : "Action Coach OFF — classic tabletop mode (no action hints)."
  );
}

async function openSettings() {
  document.getElementById("cfgUrl").value = config.apiUrl;
  document.getElementById("cfgPin").value = config.apiPin;
  document.getElementById("cfgCamp").value = config.campaignId;
  document.getElementById("cfgDrive").value = config.driveSubpath;
  document.getElementById("cfgCoopSync").checked = prefs.liveCoopSync;
  document.getElementById("cfgCoach").checked = prefs.actionCoach;
  document.getElementById("cfgAutoRead").checked = prefs.autoReadDm;
  document.getElementById("cfgAutoPaintNpc").checked = prefs.autoPaintNpc;
  document.getElementById("cfgAutoPaintVis").checked = prefs.autoPaintDiscoveries;
  document.getElementById("cfgRate").value = String(prefs.ttsRate);
  document.getElementById("cfgRateVal").textContent = `${prefs.ttsRate.toFixed(2)}×`;
  populateVoiceSelect();
  document.getElementById("settingsModal").classList.add("open");

  if (config.apiPin) loadCampaignList();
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
    sel.innerHTML = `<option value="">-- Switch Saved Campaign (${campaignsCache.length}) --</option>` +
      campaignsCache.map(c =>
        `<option value="${escapeHtml(c.campaign_id)}" ${c.campaign_id === config.campaignId ? "selected" : ""}>${escapeHtml(c.name)} (S${c.current_session || 1})</option>`
      ).join("");
  } catch {
    sel.innerHTML = `<option value="">(Connect with PIN to load campaigns)</option>`;
  }
}

function onSelectSavedCampaign() {
  const id = document.getElementById("cfgCampSelect").value;
  if (!id) return;
  const camp = campaignsCache.find(c => c.campaign_id === id);
  document.getElementById("cfgCamp").value = id;
  if (camp?.drive_subpath) {
    document.getElementById("cfgDrive").value = camp.drive_subpath;
  }
}

function toggleNewCampaignForm() {
  const f = document.getElementById("newCampForm");
  f.style.display = f.style.display === "none" ? "flex" : "none";
}

async function createNewCampaign() {
  const name = document.getElementById("newCampName").value.trim();
  if (!name) return showToast("Enter a campaign name first.");
  const rawId = document.getElementById("newCampId").value.trim();
  const campaignId = rawId || name.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, "");
  const artStyle = document.getElementById("newCampStyle").value.trim() || "Dark atmospheric fantasy oil painting, dramatic lighting";
  const driveSubpath = `Campaigns/${campaignId}`;

  try {
    await apiFetch("/campaigns", "POST", {
      campaign_id: campaignId,
      name,
      art_style_prompt: artStyle,
      drive_subpath: driveSubpath
    });
    document.getElementById("cfgCamp").value = campaignId;
    document.getElementById("cfgDrive").value = driveSubpath;
    document.getElementById("newCampForm").style.display = "none";
    showToast(`Created "${name}"! Tap Save & Connect to switch into it.`);
    await loadCampaignList();
  } catch (e) {
    showToast(`Create failed: ${e.message}`, 4500);
  }
}

async function saveSettings(event) {
  if (event) event.preventDefault();
  const prevCamp = config.campaignId;
  config = {
    apiUrl: document.getElementById("cfgUrl").value.trim().replace(/\/+$/, ""),
    apiPin: document.getElementById("cfgPin").value.trim(),
    campaignId: document.getElementById("cfgCamp").value.trim(),
    driveSubpath: document.getElementById("cfgDrive").value.trim()
  };
  localStorage.setItem("aidm_url", config.apiUrl);
  localStorage.setItem("aidm_pin", config.apiPin);
  localStorage.setItem("aidm_camp", config.campaignId);
  localStorage.setItem("aidm_drive", config.driveSubpath);

  prefs.liveCoopSync = document.getElementById("cfgCoopSync").checked;
  prefs.actionCoach = document.getElementById("cfgCoach").checked;
  prefs.autoReadDm = document.getElementById("cfgAutoRead").checked;
  prefs.autoPaintNpc = document.getElementById("cfgAutoPaintNpc").checked;
  prefs.autoPaintDiscoveries = document.getElementById("cfgAutoPaintVis").checked;
  prefs.ttsVoiceName = document.getElementById("cfgVoice").value;
  prefs.ttsRate = parseFloat(document.getElementById("cfgRate").value || "1.0");
  savePrefs();

  if (prevCamp !== config.campaignId) {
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
    lastSyncVersion = 0;
    lastMessagesFingerprint = "";
    dismissedStaleKey = null;
    whisperMode = false;
    document.getElementById("speakerSelect").value = "Party";
    clearGridOverlay(false);
    updateWhisperUi();
    document.getElementById("chatFeed").innerHTML =
      `<div class="empty">Switched campaign. Tap <strong>Start / Recap</strong> to load your opening.</div>`;
  }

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
  if (!("speechSynthesis" in window)) {
    showToast("Read-Aloud is not supported in this browser.");
    return;
  }
  if (btnEl && activeSpeakBtn === btnEl) {
    stopSpeech();
    return;
  }
  stopSpeech();

  const clean = cleanTextForSpeech(rawText);
  if (!clean) return;

  const chunks = splitSpeechChunks(clean);
  const voice = availableVoices.find(v => v.name === prefs.ttsVoiceName)
    || availableVoices.find(v => v.lang.toLowerCase().startsWith("en-gb"))
    || availableVoices.find(v => v.lang.toLowerCase().startsWith("en"))
    || null;

  if (btnEl) {
    activeSpeakBtn = btnEl;
    btnEl.textContent = "⏹ Stop";
    btnEl.classList.add("active-toggle");
  }

  let idx = 0;
  const speakNext = () => {
    if (idx >= chunks.length) {
      stopSpeech();
      return;
    }
    const u = new SpeechSynthesisUtterance(chunks[idx++]);
    if (voice) u.voice = voice;
    u.rate = prefs.ttsRate || 1.0;
    u.onend = speakNext;
    u.onerror = () => stopSpeech();
    window.speechSynthesis.speak(u);
  };
  speakNext();
}

function testTtsVoice() {
  prefs.ttsVoiceName = document.getElementById("cfgVoice").value;
  prefs.ttsRate = parseFloat(document.getElementById("cfgRate").value || "1.0");
  speakText("The rain lashes the cobblestones of Baldur's Gate as the heavy oak door of the Elfsong Tavern creaks open. Roll for initiative!");
}

/* --------------------------------------------------------------------------
   Stale-Session Failsafe Prompt
-------------------------------------------------------------------------- */

function checkStaleSession(sessionMeta) {
  if (!sessionMeta || !sessionMeta.started_at || !sessionMeta.message_count) return;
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
  try {
    const state = await apiFetch(`/campaigns/${encodeURIComponent(config.campaignId)}/state`);
    if (state.campaign?.sync_version) {
      lastSyncVersion = Number(state.campaign.sync_version);
    }
    applyState(state);
    checkStaleSession(state.session_meta);
    if (!silent) showToast("Campaign synced.");
  } catch (e) {
    showToast(`Sync failed: ${e.message}`, 4500);
  }
}

function applyState(state) {
  currentState = state;
  const camp = state.campaign || {};
  document.getElementById("campTitle").textContent = camp.name || config.campaignId;
  document.getElementById("campMeta").textContent =
    `S${camp.current_session || 1} • ${camp.active_location || "Unknown"} • ${camp.world_clock || "Day 1"}`;

  const sel = document.getElementById("speakerSelect");
  const savedSpeaker = getActiveSpeaker();
  sel.innerHTML = `<option value="Party">Party</option>` +
    (state.characters || []).map(c => `<option value="${escapeHtml(c.name)}">${escapeHtml(c.name)}</option>`).join("");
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
  }

  const openNpcId = document.getElementById("npcModal").dataset.npcId;
  if (openNpcId && document.getElementById("npcModal").classList.contains("open")) {
    const freshNpc = (state.npcs || []).find(n => (n.npc_id || n.entity_id) === openNpcId);
    if (freshNpc) renderNpcDossier(freshNpc);
  }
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

  const chips = list.map((c, idx) => {
    const activeCls = idx === activeIdx ? "active-turn" : "";
    const kindCls = c.kind === "enemy" ? "kind-enemy" : "kind-player";
    const hpStr = c.hp != null ? ` (${c.hp}${c.max_hp ? `/${c.max_hp}` : ""})` : "";
    return `<span class="init-chip ${kindCls} ${activeCls}">${idx === activeIdx ? "▶ " : ""}<strong>${c.initiative}</strong> ${escapeHtml(c.name)}${hpStr}</span>`;
  }).join("");

  bar.innerHTML = `
    <div class="row-wrap between">
      <strong style="color:var(--gold); font-size:0.8rem;">⚔ ROUND ${combat.round || 1} — ${escapeHtml(current.name)}'s Turn</strong>
      <div class="row-wrap">
        <button class="xs gold" onclick="nextCombatTurn()">Next Turn →</button>
        <button class="xs" onclick="endCombatNow()">End Combat</button>
      </div>
    </div>
    <div class="init-track">${chips}</div>
  `;
  bar.classList.add("active");
}

async function nextCombatTurn() {
  try {
    await apiFetch(`/campaigns/${encodeURIComponent(config.campaignId)}/combat/next-turn`, "POST");
    await refreshState(true);
  } catch (e) {
    showToast(`Turn advance failed: ${e.message}`, 4000);
  }
}

async function endCombatNow() {
  if (!confirm("Clear the active combat initiative tracker?")) return;
  try {
    await apiFetch(`/campaigns/${encodeURIComponent(config.campaignId)}/combat`, "DELETE");
    await refreshState(true);
    showToast("Combat ended.");
  } catch (e) {
    showToast(`End combat failed: ${e.message}`, 4000);
  }
}

async function warmPortraits(chars) {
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
      const res = await apiFetch(`/campaigns/${encodeURIComponent(config.campaignId)}/characters/${encodeURIComponent(c.char_id)}/portrait`);
      portraitCache[c.char_id] = res.has_portrait ? res.image_data_url : null;
      if (res.has_portrait) updated = true;
    } catch {
      portraitCache[c.char_id] = null;
    }
  }));
  if (updated && currentState) {
    renderParty(currentState.characters || []);
    renderBattleGrid(currentState.active_grid);
    const openId = document.getElementById("sheetModal").dataset.charId;
    if (openId && document.getElementById("sheetModal").classList.contains("open")) {
      const freshChar = (currentState.characters || []).find(c => c.char_id === openId);
      if (freshChar) renderFullSheet(freshChar);
    }
  }
}

async function warmNpcPortraits(npcs) {
  let updated = false;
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
      const res = await apiFetch(`/campaigns/${encodeURIComponent(config.campaignId)}/npcs/${encodeURIComponent(id)}/portrait`);
      npcPortraitCache[id] = res.has_portrait ? res.image_data_url : null;
      if (res.has_portrait) {
        updated = true;
        document.querySelectorAll(`[data-npc-thumb="${id}"]`).forEach(el => {
          el.classList.remove("shimmer-box");
          el.innerHTML = `<img src="${res.image_data_url}" alt="${escapeHtml(n.name)}" data-title="${escapeHtml(n.name)}" data-filename="npc_${escapeHtml(id)}.png" onclick="openLightboxFromImg(this)" />`;
        });
      }
    } catch {
      npcPortraitCache[id] = null;
    }
  }));
  if (updated && currentState) {
    renderNpcDirectory(currentState.npcs || []);
    renderBattleGrid(currentState.active_grid);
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
  return { icon: "🎨", label: "Visual Illustration", folder: "Art" };
}

function _applyVisualImageToDom(artId, dataUrl, title, filename, folderLabel) {
  document.querySelectorAll(`.inline-visual-card[data-visual-id="${artId}"]`).forEach(card => {
    card.dataset.visualStatus = "ready";
    const box = card.querySelector(".visual-media-box");
    if (box) {
      box.classList.remove("shimmer-box");
      box.classList.add("has-img");
      box.innerHTML = `<img src="${dataUrl}" alt="${escapeHtml(title)}" data-title="${escapeHtml(title)}" data-filename="${escapeHtml(filename || "artwork.png")}" onclick="openLightboxFromImg(this)" />`;
    }
    const foot = card.querySelector(".visual-card-footer");
    if (foot) {
      foot.innerHTML = `
        <span class="meta-line">Saved to Drive/${escapeHtml(folderLabel)} • Tap image for fullscreen</span>
        <button class="xs" onclick="repaintVisualArtifact('${escapeHtml(artId)}')">↻ Repaint</button>
      `;
    }
  });
}

function appendInlineVisualCard(req, allowAutoPaint = true) {
  const feed = document.getElementById("chatFeed");
  const artId = req.art_id;
  if (!artId) return;

  const cat = String(req.category || req.kind || "item").toLowerCase();
  const meta = visualCategoryMeta(cat);
  const title = req.title || meta.label;
  const cachedImg = galleryImageCache[artId];
  const recentMeta = (currentState?.recent_art || []).find(a => a.art_id === artId);
  const alreadyReady = Boolean(recentMeta && recentMeta.status === "ready" && recentMeta.drive_file_id);
  const shouldAutoPaint = Boolean(
    allowAutoPaint && !cachedImg && !alreadyReady && (req.is_user_request || prefs.autoPaintDiscoveries)
  );

  const card = document.createElement("div");
  card.className = `inline-visual-card visual-cat-${cat}`;
  card.dataset.visualId = artId;
  card.dataset.visualCat = cat;
  card.dataset.visualTitle = title;
  card.dataset.visualStatus = cachedImg ? "ready" : "pending";

  const reqBadge = req.is_user_request
    ? `<span class="badge gold">Player Request</span>`
    : `<span class="badge">${escapeHtml(meta.label)}</span>`;

  let mediaCls = "visual-media-box";
  let mediaInner = "";
  let footerHtml = "";

  if (cachedImg) {
    mediaCls += " has-img";
    mediaInner = `<img src="${cachedImg}" alt="${escapeHtml(title)}" data-title="${escapeHtml(title)}" data-filename="${escapeHtml(recentMeta?.filename || `${cat}.png`)}" onclick="openLightboxFromImg(this)" />`;
    footerHtml = `
      <span class="meta-line">Saved to Drive/${escapeHtml(meta.folder)} • Tap image for fullscreen</span>
      <button class="xs" onclick="repaintVisualArtifact('${escapeHtml(artId)}')">↻ Repaint</button>
    `;
  } else if (alreadyReady) {
    mediaCls += " shimmer-box";
    mediaInner = `<span>${meta.icon} Loading ${escapeHtml(meta.label.toLowerCase())} from Google Drive...</span>`;
    footerHtml = `<span class="meta-line">Archived in Drive/${escapeHtml(meta.folder)}</span>`;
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
      <span class="meta-line">${meta.icon} Auto-paint for discoveries is turned OFF in Settings.</span>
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
    const res = await apiFetch(`/campaigns/${encodeURIComponent(config.campaignId)}/art/visual/${encodeURIComponent(artId)}`, "POST", {
      custom_prompt: customPrompt,
      force_repaint: forceRepaint,
      drive_subpath: config.driveSubpath
    });
    galleryImageCache[artId] = res.image_data_url;
    _applyVisualImageToDom(artId, res.image_data_url, res.title || title, res.filename, meta.folder);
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
    const res = await apiFetch(`/campaigns/${encodeURIComponent(config.campaignId)}/art/${encodeURIComponent(artId)}/image`);
    galleryImageCache[artId] = res.image_data_url;
    const meta = visualCategoryMeta(res.category || res.kind || fallbackCat);
    _applyVisualImageToDom(artId, res.image_data_url, res.title || fallbackTitle, res.filename, meta.folder);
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
      _applyVisualImageToDom(id, galleryImageCache[id], rec.title || card.dataset.visualTitle, rec.filename, meta.folder);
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

function appendInlineNpcCard(npcUpdate, allowAutoPaint = true) {
  const feed = document.getElementById("chatFeed");
  const npcId = npcUpdate.npc_id;
  const cachedImg = npcPortraitCache[npcId];
  const willAutoPaint = Boolean(allowAutoPaint && npcUpdate.needs_portrait && prefs.autoPaintNpc && !cachedImg);
  const initials = escapeHtml((npcUpdate.name || "?").slice(0, 2).toUpperCase());
  const dispCls = friendlinessBadgeClass(npcUpdate.friendliness_score);
  const headerTag = npcUpdate.is_new ? "🆕 New NPC Profile" : "🎭 NPC Updated";

  const card = document.createElement("div");
  card.className = "inline-npc-card";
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
  if (!silentStart) showToast("Painting NPC environmental portrait...", 8000);

  document.querySelectorAll(`[data-npc-thumb="${npcId}"]`).forEach(el => {
    el.classList.add("shimmer-box");
    el.innerHTML = "Painting<br>portrait...";
  });

  try {
    const res = await apiFetch(`/campaigns/${encodeURIComponent(config.campaignId)}/art/npc/${encodeURIComponent(npcId)}`, "POST", {
      custom_prompt: customPrompt,
      aspect_ratio: "1:1",
      drive_subpath: config.driveSubpath
    });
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
  const npc = (currentState?.npcs || []).find(n => (n.npc_id || n.entity_id) === npcId);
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
              <strong style="color:var(--gold); font-size:0.96rem;">${escapeHtml(n.name)}</strong>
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
  const npc = (currentState?.npcs || []).find(n => (n.npc_id || n.entity_id) === npcId);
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
          <button class="xs" onclick="removeNpcFact('${escapeHtml(id)}', ${idx})" title="Remove">✕</button>
        </div>
      `).join("")
    : `<div class="meta-line">No clues recorded yet.</div>`;

  const questsHtml = (n.associated_quests || []).length
    ? `<div class="row-wrap">` + (n.associated_quests || []).map((q, idx) => `
        <span class="badge gold" style="display:inline-flex; align-items:center; gap:5px;">
          📜 ${escapeHtml(q)}
          <span style="cursor:pointer; opacity:0.8;" onclick="removeNpcQuest('${escapeHtml(id)}', ${idx})" title="Unlink">✕</span>
        </span>
      `).join("") + `</div>`
    : `<div class="meta-line">No quests linked yet.</div>`;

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
          <button class="xs" onclick="promptNpcStatus('${escapeHtml(id)}')">Edit Status</button>
        </div>
        <div class="row-wrap" style="margin-top:8px;">
          <button class="sm gold" onclick="paintNpcPortrait('${escapeHtml(id)}', ${Boolean(img)})">${img ? "🎨 Repaint Portrait" : "🎨 Paint Portrait"}</button>
          ${img ? `<button class="sm" onclick="openLightbox(npcPortraitCache['${escapeHtml(id)}'], document.querySelector('#npcModalContent h2').textContent)">🔍 Fullscreen</button>` : ""}
        </div>
      </div>
    </div>

    <div class="sheet-section">
      <div class="row-wrap between">
        <h4 style="border:none; padding:0;">Friendliness: ${escapeHtml(n.friendliness_label || "Neutral")} (${score >= 0 ? "+" : ""}${score})</h4>
        <div class="row-wrap">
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
        <button class="xs gold" onclick="promptNpcAddFact('${escapeHtml(id)}')">+ Add Fact</button>
      </div>
      ${factsHtml}
    </div>

    <div class="sheet-section">
      <div class="row-wrap between">
        <h4 style="border:none; padding:0;">Associated Quests</h4>
        <button class="xs gold" onclick="promptNpcAddQuest('${escapeHtml(id)}')">+ Link Quest</button>
      </div>
      ${questsHtml}
    </div>
  `;
}

async function patchNpcRecord(npcId, payload) {
  try {
    const updated = await apiFetch(`/campaigns/${encodeURIComponent(config.campaignId)}/npcs/${encodeURIComponent(npcId)}`, "PATCH", payload);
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
  const npc = (currentState?.npcs || []).find(n => (n.npc_id || n.entity_id) === npcId);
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
  const npc = (currentState?.npcs || []).find(n => (n.npc_id || n.entity_id) === npcId);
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
  const npc = (currentState?.npcs || []).find(n => (n.npc_id || n.entity_id) === npcId);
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

  let label = role === "model" ? "Dungeon Master" : "Player";
  if (extraClass === "recap") label = `Previously on Session ${(currentState?.campaign?.current_session) || ""}...`;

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
  const touchedGrid = (actions || []).some(a => a.tool === "set_combat_grid" || a.tool === "move_grid_token");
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
    <div class="msg-body">${renderMarkdown(text)}</div>
    ${gridCardHtml}
    ${toolsHtml}
  `;
  feed.appendChild(div);
  feed.scrollTop = feed.scrollHeight;
  return div;
}

function speakMessageCard(btn) {
  const card = btn.closest(".msg");
  if (!card) return;
  speakText(card.dataset.rawText || card.textContent, btn);
}

function buildMiniGridSvg(grid) {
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
    const pos = parseCoord(t.coord);
    if (!pos) return;
    rects += `<rect x="${pos.c * cell + 2}" y="${pos.r * cell + 2}" width="${cell - 4}" height="${cell - 4}" rx="3" fill="${terrainColorHex(t.type)}"/>`;
  });
  fog.tokens.forEach(tk => {
    const pos = parseCoord(tk.coord);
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
  try {
    const data = await apiFetch(`/campaigns/${encodeURIComponent(config.campaignId)}/session/start?viewer=${encodeURIComponent(getActiveSpeaker())}`, "POST");
    if (data.state?.campaign?.sync_version) {
      lastSyncVersion = Number(data.state.campaign.sync_version);
    }
    applyState(data.state);

    if (data.recap_image && data.recap_image.art_id && data.recap_image.image_data_url) {
      galleryImageCache[data.recap_image.art_id] = data.recap_image.image_data_url;
    }

    const feed = document.getElementById("chatFeed");
    feed.innerHTML = "";
    const recapCard = appendMessage("model", data.recap, [], "recap", null, data.recap_image || null);
    const msgs = data.recent_messages || [];
    msgs.forEach(m => {
      appendMessage(m.role, m.text, m.actions_taken || [], "", null, null, m);
      if (Array.isArray(m.visual_requests) && m.visual_requests.length) {
        m.visual_requests.forEach(v => appendInlineVisualCard(v, false));
      }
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

function fillPrompt(text) {
  const input = document.getElementById("chatInput");
  input.value = text;
  input.focus();
}

function handleChatKey(e) {
  if (e.key === "Enter" && !e.shiftKey && window.innerWidth > 768) {
    e.preventDefault();
    sendChat();
  }
}

async function sendChat(overrideMsg = null, overrideSpeaker = null, overrideWhisper = null) {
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
  const isWhisper = overrideWhisper !== null ? overrideWhisper : whisperMode;
  const turnMeta = isWhisper ? { visibility: "whisper", visible_to: [speaker] } : null;
  const btn = document.getElementById("btnSend");

  if (overrideMsg === null) input.value = "";
  const userCard = appendMessage("user", `[${speaker}]: ${msg}`, [], "", null, null, turnMeta);
  localTurnInFlight = true;
  btn.disabled = true;
  btn.textContent = "...";
  setSyncDot("busy", "DM thinking...");

  const feed = document.getElementById("chatFeed");
  const thinking = document.createElement("div");
  thinking.className = "msg model";
  thinking.innerHTML = `<div class="msg-label">Dungeon Master</div><div class="meta-line">Consulting rulebooks &amp; updating the table...</div>`;
  feed.appendChild(thinking);
  feed.scrollTop = feed.scrollHeight;

  try {
    const data = await apiFetch(`/campaigns/${encodeURIComponent(config.campaignId)}/chat`, "POST", {
      speaker,
      message: msg,
      show_available_actions: prefs.actionCoach,
      is_whisper: isWhisper
    });
    thinking.remove();
    // Secret notes the DM slipped to this character during a public turn
    (data.private_whispers || []).forEach(w => {
      appendMessage("model", w.text, [], "", null, null, { visibility: "whisper", visible_to: [w.recipient] });
    });
    const dmCard = appendMessage(
      "model", data.dm_reply, data.actions_taken || [], "", data.state?.active_grid || null, null, turnMeta
    );
    if (data.state?.campaign?.sync_version) {
      lastSyncVersion = Number(data.state.campaign.sync_version);
    }
    if (data.state) applyState(data.state);

    // Trigger inline NPC encounter cards & auto-portraits
    (data.npc_updates || []).forEach(u => {
      if (u.is_new || u.needs_portrait) {
        appendInlineNpcCard(u, true);
      }
    });

    // Stage 12: Trigger inline visual cards (special items, handouts, landmarks, player requests)
    (data.visual_requests || []).forEach(v => {
      appendInlineVisualCard(v, true);
    });

    if (prefs.autoReadDm && dmCard && !isWhisper) {
      const readBtn = dmCard.querySelector("button");
      speakText(data.dm_reply, readBtn);
    }
    setSyncDot("live", `Live Co-Op Sync v${lastSyncVersion}`);
  } catch (e) {
    thinking.remove();
    if (e.status === 409) {
      userCard.remove();
      if (overrideMsg === null) input.value = msg;
    }
    showToast(`DM turn failed: ${e.message}`, 5000);
    setSyncDot("live", "Live Co-Op Sync active");
  } finally {
    localTurnInFlight = false;
    btn.disabled = remoteDmBusy;
    updateWhisperUi();
    _runPendingSync();
  }
}

function _stripLastTurnFromFeed() {
  const feed = document.getElementById("chatFeed");
  const nodes = [...feed.querySelectorAll(".msg:not(.recap), .inline-npc-card, .inline-visual-card")];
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
    ? "Undo the last DM reply and regenerate a fresh response for your last action?"
    : "Undo the last player message and DM reply from the session log?";
  if (!confirm(promptText)) return;

  try {
    const res = await apiFetch(`/campaigns/${encodeURIComponent(config.campaignId)}/chat/undo?viewer=${encodeURIComponent(getActiveSpeaker())}`, "POST");
    const userCards = document.querySelectorAll("#chatFeed .msg.user");
    const lastCardWasWhisper = Boolean(userCards[userCards.length - 1]?.classList.contains("whisper"));
    _stripLastTurnFromFeed();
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
      await sendChat(parsed.text, parsed.speaker, wasWhisper);
    } else {
      if (parsed && parsed.text) {
        document.getElementById("chatInput").value = parsed.text;
        if (wasWhisper && parsed.speaker === getActiveSpeaker()) toggleWhisperMode(true);
        document.getElementById("chatInput").focus();
      }
      showToast("Last turn undone — your text is back in the input box.", 4500);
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
  try {
    const data = await apiFetch(`/campaigns/${encodeURIComponent(config.campaignId)}/session/end`, "POST", {
      drive_subpath: config.driveSubpath
    });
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

    showToast(`Archived Session ${data.archived_session}: "${data.session_title}"!`, 5500);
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
  input.value = (input.value.trim() ? `${input.value.trim()} ` : "") + diceState.lastFormatted;
  closeDiceTray();
  switchView("chat");
  input.focus();
}

async function sendDiceRollNow() {
  if (!diceState.lastFormatted) rollDigitalDice();
  const payload = diceState.lastFormatted;
  closeDiceTray();
  switchView("chat");
  await sendChat(payload);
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
    scene: "Scene Art"
  };
  return map[kind] || "Artwork";
}

function _matchesGalleryFilter(item) {
  if (currentGalleryFilter === "all") return true;
  const k = item.kind || "scene";
  if (currentGalleryFilter === "item") return k === "item";
  if (currentGalleryFilter === "handout") return k === "handout";
  if (currentGalleryFilter === "landmark") return k === "landmark";
  if (currentGalleryFilter === "scenes") return k === "scene" || k === "session_recap";
  if (currentGalleryFilter === "characters") return k === "portrait" || k === "npc_portrait";
  if (currentGalleryFilter === "maps") return k === "world_map" || k === "local_map";
  return true;
}

async function loadGallery() {
  const listEl = document.getElementById("galleryList");
  listEl.innerHTML = `<div class="empty">Loading campaign artwork index...</div>`;
  try {
    const res = await apiFetch(`/campaigns/${encodeURIComponent(config.campaignId)}/art`);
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
          <strong style="color:var(--gold); font-size:0.86rem;">${escapeHtml(item.title || item.filename)}</strong>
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
      const res = await apiFetch(`/campaigns/${encodeURIComponent(config.campaignId)}/art/${encodeURIComponent(artId)}/image`);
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

function colLabel(idx) {
  let label = "";
  let n = idx;
  while (n >= 0) {
    label = String.fromCharCode(65 + (n % 26)) + label;
    n = Math.floor(n / 26) - 1;
  }
  return label;
}

function parseCoord(coord) {
  const m = /^([A-Z]+)(\d+)$/i.exec(String(coord || "").trim());
  if (!m) return null;
  let c = 0;
  for (const ch of m[1].toUpperCase()) c = c * 26 + (ch.charCodeAt(0) - 64);
  return { c: c - 1, r: parseInt(m[2], 10) - 1 };
}

function terrainClass(type) {
  const t = String(type || "").toLowerCase();
  if (t.includes("wall")) return "ter-wall";
  if (t.includes("door")) return "ter-door";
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
    "ter-wall": "#504a59",
    "ter-door": "#9e6b37",
    "ter-bar": "#855834",
    "ter-table": "#694b34",
    "ter-pillar": "#6a6778",
    "ter-water": "#2a5d8a",
    "ter-fire": "#c94b28",
    "ter-lava": "#d64524",
    "ter-stairs": "#554c73",
    "ter-other": "#453e52"
  };
  return map[cls] || "#453e52";
}

function setBattleZoom(newSize) {
  battleTileSize = Math.max(36, Math.min(124, Math.round(newSize)));
  document.documentElement.style.setProperty("--tile-size", `${battleTileSize}px`);
  const pct = Math.round((battleTileSize / 62) * 100);
  const lbl = document.getElementById("gridZoomLbl");
  if (lbl) lbl.textContent = `${pct}%`;
  requestAnimationFrame(() => renderGridSvgOverlay());
}

function fitBattleGrid() {
  const grid = currentState?.active_grid;
  const vp = document.getElementById("battleViewport");
  if (!grid || !vp) return;
  const availW = Math.max(260, vp.clientWidth - 64);
  const ideal = Math.floor(availW / Math.max(1, grid.width));
  setBattleZoom(Math.max(42, Math.min(96, ideal)));
}

function renderBattleGrid(grid) {
  const vp = document.getElementById("battleViewport");
  const titleEl = document.getElementById("gridTitle");
  const subEl = document.getElementById("gridSub");

  if (!grid || !grid.width || !grid.height) {
    titleEl.textContent = "Battle Grid";
    subEl.textContent = "No active encounter map yet.";
    vp.innerHTML = `<div class="empty" style="padding:20px; text-align:center;">No active battle grid yet. Ask the DM to set up a grid when exploring a room or starting combat.</div>`;
    closeTileInspector();
    clearGridOverlay(false);
    gridOverlayRoomKey = "";
    updateGridToolsUi();
    return;
  }

  titleEl.textContent = `${grid.room_name || "Active Encounter"}`;
  subEl.textContent = `${grid.width}×${grid.height} squares (${grid.width * 5}ft × ${grid.height * 5}ft) • N↑${grid.fog_enabled ? " • 🌫 Fog of War" : ""}`;

  // A ruler or spell template from the last room means nothing in a new one
  const roomKey = `${grid.room_name}|${grid.width}|${grid.height}`;
  if (gridOverlayRoomKey && gridOverlayRoomKey !== roomKey) clearGridOverlay(false);
  gridOverlayRoomKey = roomKey;
  updateGridToolsUi();
  const fog = fogView(grid);

  const terrainMap = {};
  fog.terrain.forEach(t => { terrainMap[String(t.coord || "").toUpperCase()] = t; });
  const tokenMap = {};
  fog.tokens.forEach(tk => {
    const key = String(tk.coord || "").toUpperCase();
    if (!tokenMap[key]) tokenMap[key] = [];
    tokenMap[key].push(tk);
  });

  const stage = document.createElement("div");
  stage.className = "battle-stage";
  stage.style.gridTemplateColumns = `26px repeat(${grid.width}, var(--tile-size))`;

  stage.innerHTML = `<div class="grid-hdr" title="North is Up">N↑</div>`;
  for (let c = 0; c < grid.width; c++) {
    stage.innerHTML += `<div class="grid-hdr">${colLabel(c)}</div>`;
  }

  for (let r = 1; r <= grid.height; r++) {
    stage.innerHTML += `<div class="grid-hdr">${r}</div>`;
    for (let c = 0; c < grid.width; c++) {
      const coord = `${colLabel(c)}${r}`;
      const ter = terrainMap[coord];
      const tks = tokenMap[coord] || [];
      const terCls = ter ? terrainClass(ter.type) : "";
      const selCls = selectedTileCoord === coord ? "selected" : "";
      const hidden = fog.isHidden(coord);
      const veilHtml = hidden && !tks.length ? `<span class="fog-veil-icon">🌫</span>` : "";

      const terHtml = ter && !tks.length
        ? `<span class="tile-ter-lbl">${escapeHtml(ter.label || ter.type)}</span>`
        : "";

      const tkHtml = tks.length
        ? `<div class="tile-tokens">` + tks.map(tk => {
            const kindCls = tk.kind === "enemy" ? "kind-enemy" : tk.kind === "player" ? "kind-player" : "kind-npc";
            const multiCls = tks.length > 1 ? "multi" : "";
            const portrait = portraitCache[tk.token_id] || npcPortraitCache[tk.token_id];
            const initials = escapeHtml((tk.name || "?").slice(0, 2).toUpperCase());
            const hpBadge = tk.hp !== null && tk.hp !== undefined ? `<span class="mini-hp-tag">${tk.hp}</span>` : "";
            return `<div class="mini-token ${kindCls} ${multiCls}" title="${escapeHtml(tk.name)}">${portrait ? `<img src="${portrait}" alt="" />` : initials}${hpBadge}</div>`;
          }).join("") + `</div>`
        : "";

      stage.innerHTML += `
        <div class="grid-tile ${terCls} ${selCls} ${hidden ? "fog-hidden" : ""}" data-coord="${coord}" onclick="handleTileTap('${coord}')">
          <span class="tile-coord">${coord}</span>
          ${tkHtml || terHtml || veilHtml}
        </div>
      `;
    }
  }

  vp.innerHTML = "";
  vp.appendChild(stage);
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
      if (isHidden(`${colLabel(c)}${r + 1}`)) hiddenCells.push({ c, r });
    }
  }
  return {
    isHidden,
    hiddenCells,
    terrain: terrain.filter(t => !isHidden(t.coord)),
    tokens: tokens.filter(tk => tk.kind === "player" || !isHidden(tk.coord))
  };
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
      if (inside(c - o.c, r - o.r)) out.push(`${colLabel(c)}${r + 1}`);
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
  const { c, r } = parseCoord(coord);
  const from = `${colLabel(Math.max(0, c - 1))}${Math.max(0, r - 1) + 1}`;
  const to = `${colLabel(Math.min(grid.width - 1, c + 1))}${Math.min(grid.height - 1, r + 1) + 1}`;
  return patchGridFog({ reveal_areas: [`${from}:${to}`] });
}

function fogRevealOrHideAll(reveal) {
  if (!_hasGridForFog()) return;
  patchGridFog(reveal ? { reveal_all: true } : { fog_enabled: true, hide_all: true });
}

function inspectTile(coord) {
  selectedTileCoord = coord;
  document.querySelectorAll(".grid-tile").forEach(el => {
    const c = el.querySelector(".tile-coord")?.textContent;
    el.classList.toggle("selected", c === coord);
  });
  renderTileInspector(coord);
}

function closeTileInspector() {
  selectedTileCoord = null;
  document.getElementById("tileInspector").classList.remove("open");
  document.querySelectorAll(".grid-tile.selected").forEach(el => el.classList.remove("selected"));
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
      <strong style="color:var(--gold);">Square ${escapeHtml(coord)} ${ter ? `• ${escapeHtml(ter.label || ter.type)}` : hidden ? "• 🌫 Unexplored" : "• Open Floor"}</strong>
      <button class="sm" onclick="closeTileInspector()">✕</button>
    </div>
  `;

  if (tks.length) {
    body += tks.map(tk => {
      const hpTxt = tk.hp !== null && tk.hp !== undefined ? `HP: ${tk.hp}` : "No HP tracked";
      return `
        <div class="card" style="padding:10px;">
          <div class="row-wrap between">
            <strong>${escapeHtml(tk.name)} <span class="badge">${escapeHtml(tk.kind)}</span></strong>
            <span class="meta-line">${hpTxt}</span>
          </div>
          <div class="row-wrap">
            <button class="sm gold" onclick="quickMoveToken('${escapeHtml(tk.token_id)}','${escapeHtml(tk.name)}','${coord}')">Move</button>
            <button class="sm" onclick="patchGridToken('${escapeHtml(tk.token_id)}', {hp_delta:-5})">-5 HP</button>
            <button class="sm" onclick="patchGridToken('${escapeHtml(tk.token_id)}', {hp_delta:-1})">-1</button>
            <button class="sm" onclick="patchGridToken('${escapeHtml(tk.token_id)}', {hp_delta:5})">+5 HP</button>
            <button class="sm primary" onclick="removeGridToken('${escapeHtml(tk.token_id)}','${escapeHtml(tk.name)}')">Remove</button>
          </div>
        </div>
      `;
    }).join("");
  } else {
    body += `<div class="meta-line">${hidden ? "Hidden by Fog of War." : `No miniatures on ${escapeHtml(coord)}.`}</div>`;
  }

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

async function patchGridToken(tokenId, payload) {
  try {
    await apiFetch(`/campaigns/${encodeURIComponent(config.campaignId)}/grid/token`, "PATCH", {
      token_id: tokenId,
      ...payload
    });
    await refreshState(true);
    showToast("Grid updated.");
  } catch (e) {
    showToast(`Grid error: ${e.message}`, 4000);
  }
}

async function quickMoveToken(tokenId, name, currentCoord) {
  const target = prompt(`Move ${name} from ${currentCoord} to which square? (e.g. D4)`, currentCoord);
  if (!target || !target.trim()) return;
  const nextCoord = target.trim().toUpperCase();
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
  const grid = currentState?.active_grid;
  if (!grid || !grid.width || !grid.height) return showToast("No active grid to export.");

  const cell = 76;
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
    ctx.fillText(colLabel(c), padL + c * cell + cell / 2, padT - 14);
  }
  for (let r = 0; r < grid.height; r++) {
    ctx.fillStyle = "#dfb052";
    ctx.fillText(String(r + 1), padL / 2, padT + r * cell + cell / 2);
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
  ctx.fillStyle = "#07060a";
  fog.hiddenCells.forEach(({ c, r }) => {
    ctx.fillRect(padL + c * cell + 1, padT + r * cell + 1, cell - 2, cell - 2);
  });

  fog.terrain.forEach(t => {
    const pos = parseCoord(t.coord);
    if (!pos) return;
    const x = padL + pos.c * cell + 3;
    const y = padT + pos.r * cell + 3;
    ctx.fillStyle = terrainColorHex(t.type);
    ctx.fillRect(x, y, cell - 6, cell - 6);
    ctx.fillStyle = "#f5efe6";
    ctx.font = "bold 11px sans-serif";
    ctx.fillText((t.label || t.type || "").slice(0, 11), x + (cell - 6) / 2, y + (cell - 6) / 2);
  });

  fog.tokens.forEach(tk => {
    const pos = parseCoord(tk.coord);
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
    if (tk.hp !== null && tk.hp !== undefined) {
      ctx.font = "11px sans-serif";
      ctx.fillStyle = "#ffe5a8";
      ctx.fillText(`HP ${tk.hp}`, cx, cy + 12);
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
    const conds = (c.conditions || []).map(x => `<span class="badge cond">${escapeHtml(x)}</span>`).join(" ");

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
              <span><strong>HP</strong> ${c.hp}/${c.max_hp}</span>
              <span><strong>AC</strong> ${c.ac || 10}</span>
              <span><strong>Gold</strong> ${c.gold || 0}</span>
            </div>
          </div>
        </div>
        <div class="hp-bar-wrap"><div class="hp-bar-fill ${hpClass}" style="width:${pct}%"></div></div>
        ${slots ? `<div class="row-wrap">${slots}</div>` : ""}
        ${conds ? `<div class="row-wrap">${conds}</div>` : ""}
        <div class="row-wrap" onclick="event.stopPropagation()">
          <button class="sm" onclick="nudgeChar('${escapeHtml(c.char_id)}', {hp_delta:-5})">-5 HP</button>
          <button class="sm" onclick="nudgeChar('${escapeHtml(c.char_id)}', {hp_delta:-1})">-1</button>
          <button class="sm" onclick="nudgeChar('${escapeHtml(c.char_id)}', {hp_delta:5})">+5 HP</button>
          <button class="sm gold" onclick="nudgeChar('${escapeHtml(c.char_id)}', {hp_delta:999, restore_all_slots:true})">Long Rest</button>
          <button class="sm" onclick="openCharacterSheet('${escapeHtml(c.char_id)}')">Full Sheet →</button>
        </div>
      </div>
    `;
  }).join("");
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
      <button class="slot-pip-btn ${s.current > 0 ? "gold" : ""}" onclick="nudgeChar('${escapeHtml(c.char_id)}', {spend_slot_level:${Number(lvl)}})" ${s.current <= 0 ? "disabled" : ""} title="Tap to spend one Level ${lvl} slot">
        L${lvl}: ${"●".repeat(s.current)}${"○".repeat(Math.max(0, s.max - s.current))} (${s.current}/${s.max})
      </button>
    `).join("") || `<span class="meta-line">No spell slots</span>`;

  const attacksHtml = (c.attacks || []).length
    ? c.attacks.map(a => `<div class="row-wrap between" style="font-size:0.84rem;"><strong>${escapeHtml(a.name)}</strong><span><span class="badge gold">${escapeHtml(a.attack_bonus || "")}</span> ${escapeHtml(a.damage || "")}</span></div>`).join("")
    : `<div class="meta-line">No weapon attacks logged yet.</div>`;

  const badgeList = (arr, cls = "") => (arr && arr.length)
    ? `<div class="row-wrap">${arr.map(x => `<span class="badge ${cls}">${escapeHtml(x)}</span>`).join("")}</div>`
    : `<div class="meta-line">None</div>`;

  const defaultFolder = c.drive_folder_subpath || `${config.driveSubpath}/Characters/${c.name}`;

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
        <div class="row-wrap" style="margin-top:8px;">
          <button class="sm gold" onclick="syncCharacterDrive('${escapeHtml(c.char_id)}','${escapeHtml(defaultFolder)}')">☁ Sync Sheet &amp; Art from Drive</button>
          <button class="sm" onclick="generatePortrait('${escapeHtml(c.char_id)}','${escapeHtml(c.name)}')">🎨 Paint Portrait</button>
          <button class="sm" onclick="nudgeChar('${escapeHtml(c.char_id)}',{hp_delta:999, restore_all_slots:true})">⛺ Long Rest</button>
        </div>
      </div>
    </div>

    <div class="hp-bar-wrap"><div class="hp-bar-fill ${hpClass}" style="width:${pct}%"></div></div>
    <div class="row-wrap between">
      <div class="row-wrap">
        <button class="sm" onclick="nudgeChar('${escapeHtml(c.char_id)}',{hp_delta:-5})">-5 HP</button>
        <button class="sm" onclick="nudgeChar('${escapeHtml(c.char_id)}',{hp_delta:-1})">-1</button>
        <button class="sm" onclick="nudgeChar('${escapeHtml(c.char_id)}',{hp_delta:1})">+1</button>
        <button class="sm" onclick="nudgeChar('${escapeHtml(c.char_id)}',{hp_delta:5})">+5 HP</button>
      </div>
      <div class="row-wrap">
        <button class="sm" onclick="promptGold('${escapeHtml(c.char_id)}')">± Gold (${c.gold || 0} gp)</button>
        <button class="sm" onclick="promptAddItem('${escapeHtml(c.char_id)}')">+ Item</button>
      </div>
    </div>

    <div class="stat-strip">
      <div class="stat-box"><div class="lbl">HP</div><div class="val">${c.hp}/${c.max_hp}</div></div>
      <div class="stat-box"><div class="lbl">AC</div><div class="val">${c.ac || 10}</div></div>
      <div class="stat-box"><div class="lbl">Init</div><div class="val">${fmtSigned(c.initiative_bonus)}</div></div>
      <div class="stat-box"><div class="lbl">Speed</div><div class="val" style="font-size:0.95rem;">${escapeHtml(c.speed || "30 ft")}</div></div>
      <div class="stat-box"><div class="lbl">Prof</div><div class="val">${fmtSigned(c.proficiency_bonus)}</div></div>
      <div class="stat-box"><div class="lbl">Pass. Perc</div><div class="val">${c.passive_perception || 10}</div></div>
      <div class="stat-box"><div class="lbl">Hit Dice</div><div class="val" style="font-size:0.95rem;">${escapeHtml(c.hit_dice || `${c.level || 1}d8`)}</div></div>
      <div class="stat-box"><div class="lbl">XP</div><div class="val" style="font-size:0.95rem;">${c.xp || 0}</div></div>
    </div>

    <div class="ability-grid">${abilitiesHtml}</div>

    <div class="sheet-section">
      <h4>Skills (● Proficient • ◆ Expertise)</h4>
      <div class="skill-list">${skillsHtml}</div>
    </div>

    <div class="sheet-cols">
      <div class="sheet-section">
        <h4>Attacks &amp; Combat</h4>
        ${attacksHtml}
        <h4 style="margin-top:6px;">Active Conditions</h4>
        ${badgeList(c.conditions, "cond")}
      </div>

      <div class="sheet-section">
        <h4>Spellcasting ${c.spellcasting_ability ? `(${escapeHtml(c.spellcasting_ability)} • DC ${c.spell_save_dc || "—"} • Atk ${fmtSigned(c.spell_attack_bonus)})` : ""}</h4>
        <div class="meta-line">Tap a slot level to spend one:</div>
        <div class="row-wrap">${slotBtns}</div>
        <div style="font-size:0.8rem; margin-top:4px;"><strong>Cantrips:</strong></div>
        ${badgeList(c.cantrips)}
        <div style="font-size:0.8rem; margin-top:4px;"><strong>Prepared / Equipped:</strong></div>
        ${badgeList(c.spells_prepared, "gold")}
        <div style="font-size:0.8rem; margin-top:4px;"><strong>Spells Known:</strong></div>
        ${badgeList(c.spells_known)}
      </div>
    </div>

    <div class="sheet-cols">
      <div class="sheet-section">
        <h4>Inventory &amp; Gear</h4>
        ${badgeList(c.inventory)}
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
  `;
}

async function syncCharacterDrive(charId, defaultFolder) {
  const folder = prompt("Google Drive folder inside AI_DM_Vault containing this character's portrait, bio, and sheet:", defaultFolder);
  if (!folder || !folder.trim()) return;
  showToast("Reading Drive folder & parsing sheet with Gemini...", 9000);
  try {
    const res = await apiFetch(`/campaigns/${encodeURIComponent(config.campaignId)}/characters/${encodeURIComponent(charId)}/sync-drive`, "POST", {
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
    await apiFetch(`/campaigns/${encodeURIComponent(config.campaignId)}/characters/${encodeURIComponent(charId)}`, "PATCH", delta);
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

function toggleAddChar() {
  const f = document.getElementById("addCharForm");
  f.style.display = f.style.display === "none" ? "flex" : "none";
}

async function saveCharacter() {
  const name = document.getElementById("cName").value.trim();
  if (!name) return showToast("Character name is required.");
  const charId = name.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, "");
  const maxHp = parseInt(document.getElementById("cHp").value, 10) || 10;
  const spellSlots = {};
  [["1", "cSlots1"], ["2", "cSlots2"], ["3", "cSlots3"]].forEach(([lvl, id]) => {
    const n = parseInt(document.getElementById(id).value, 10) || 0;
    if (n > 0) spellSlots[lvl] = { current: n, max: n };
  });
  const inv = document.getElementById("cInv").value.split(",").map(s => s.trim()).filter(Boolean);

  try {
    await apiFetch(`/campaigns/${encodeURIComponent(config.campaignId)}/characters`, "POST", {
      char_id: charId,
      name,
      race: document.getElementById("cRace").value.trim(),
      char_class: document.getElementById("cClass").value.trim() || "Adventurer",
      level: parseInt(document.getElementById("cLevel").value, 10) || 1,
      hp: maxHp,
      max_hp: maxHp,
      ac: parseInt(document.getElementById("cAc").value, 10) || 10,
      gold: parseInt(document.getElementById("cGold").value, 10) || 0,
      xp: 0,
      spell_slots: spellSlots,
      inventory: inv,
      conditions: [],
      visual_description: document.getElementById("cVis").value.trim(),
      drive_folder_subpath: `${config.driveSubpath}/Characters/${name}`
    });
    toggleAddChar();
    await refreshState(true);
    showToast(`Saved ${name}!`);
  } catch (e) {
    showToast(`Save failed: ${e.message}`, 4500);
  }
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

  document.getElementById("worldTitle").textContent =
    wm?.map_name || (isLocal ? "Street & District Map (Mid-Scale)" : "Parchment World Map (Macro)");
  document.getElementById("worldSub").textContent = wm?.location_label
    ? `Party at: ${wm.location_label} (${wm.party_x}%, ${wm.party_y}%)`
    : isLocal
      ? "Drop street/neighbourhood maps into Drive/Maps/Local/ or tap Paint Street Map."
      : "Drop regional maps into Drive/Maps/ or tap Paint World Map.";

  try {
    const listRes = await apiFetch(
      `/campaigns/${encodeURIComponent(config.campaignId)}/world-map/files?drive_subpath=${encodeURIComponent(config.driveSubpath)}&scale=${scale}`
    );
    cache.files = listRes.files || [];
    const sel = document.getElementById("worldMapSelect");
    const folderLabel = isLocal ? "Street Maps" : "World Maps";
    sel.innerHTML = `<option value="">-- Select ${folderLabel} (${cache.files.length}) --</option>` +
      cache.files.map(f => `<option value="${escapeHtml(f.file_id)}" ${wm?.drive_file_id === f.file_id ? "selected" : ""}>${escapeHtml(f.name)}</option>`).join("");
  } catch { /* ignore */ }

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
    const res = await apiFetch(`/campaigns/${encodeURIComponent(config.campaignId)}/world-map/image?scale=${scale}`);
    if (activeMapScale !== scale) return;
    if (!res.has_map) {
      document.getElementById("worldViewport").innerHTML = `<div class="empty" style="padding:20px;">Map file not found in Drive.</div>`;
      return;
    }
    cache.dataUrl = res.image_data_url;
    cache.fileId = res.drive_file_id;
    renderMapStage();
  } catch (e) {
    if (activeMapScale !== scale) return;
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
              <button class="sm" onclick="moveFlagToCoord(${p.x}, ${p.y}, '${escapeHtml(p.label)}', '${escapeHtml(p.notes || "")}')">Move Flag Here</button>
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
      <div class="party-flag" style="left:${wm.party_x}%; top:${wm.party_y}%;" onclick="event.stopPropagation(); showToast('Party is at: ${escapeHtml(wm.location_label || "Current position")}')">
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
    await apiFetch(`/campaigns/${encodeURIComponent(config.campaignId)}/world-map/position`, "PATCH", {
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
  try {
    await apiFetch(`/campaigns/${encodeURIComponent(config.campaignId)}/world-map`, "PUT", {
      map_name: mapName,
      drive_file_id: fileId,
      party_x: existing?.party_x ?? 50,
      party_y: existing?.party_y ?? 50,
      location_label: existing?.location_label || currentState?.campaign?.active_location || mapName,
      scale: activeMapScale
    });
    await refreshState(true);
    await loadMapView(true);
    showToast(`Switched map to ${mapName}`);
  } catch (e) {
    showToast(`Switch map failed: ${e.message}`, 4500);
  }
}

async function generateScaleMap() {
  const isLocal = activeMapScale === "local";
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
    const res = await apiFetch(`/campaigns/${encodeURIComponent(config.campaignId)}/art/world-map`, "POST", {
      region_name: region.trim(),
      landmarks,
      aspect_ratio: "16:9",
      bind_as_active: true,
      drive_subpath: config.driveSubpath,
      scale: activeMapScale
    });
    mapCache[activeMapScale].dataUrl = res.image_data_url;
    mapCache[activeMapScale].fileId = res.drive_file_id;
    if (res.art_id) galleryImageCache[res.art_id] = res.image_data_url;
    await refreshState(true);
    renderMapStage();
    showToast(isLocal ? "Street map painted & saved to Drive/Maps/Local!" : "World map painted & saved to Drive/Maps!");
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
            <strong style="color:var(--gold);">${escapeHtml(q.name || q.entity_id)}</strong>
            <span class="badge gold">${escapeHtml(q.status || "Active")}</span>
          </div>
          <div style="font-size:0.86rem;">${escapeHtml(q.notes || "No quest notes yet.")}</div>
        </div>
      `).join("")
    : `<div class="empty">No quests logged yet.</div>`;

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
    const data = await apiFetch(`/campaigns/${encodeURIComponent(config.campaignId)}/search-books`, "POST", { query, scope });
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
  try {
    const data = await apiFetch(`/campaigns/${encodeURIComponent(config.campaignId)}/art/scene`, "POST", {
      prompt: custom.trim(),
      aspect_ratio: "16:9",
      include_party: true,
      use_grid_layout: true,
      drive_subpath: config.driveSubpath
    });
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
  showToast(`Painting portrait for ${charName}...`, 8000);
  try {
    const data = await apiFetch(`/campaigns/${encodeURIComponent(config.campaignId)}/art/portrait/${encodeURIComponent(charId)}`, "POST", {
      aspect_ratio: "1:1",
      drive_subpath: config.driveSubpath
    });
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
   Boot
-------------------------------------------------------------------------- */

window.addEventListener("DOMContentLoaded", () => {
  updateCoachUi();
  updateWhisperUi();
  updateGridToolsUi();
  refreshVoices();
  if ("speechSynthesis" in window) {
    window.speechSynthesis.onvoiceschanged = refreshVoices;
  }

  attachPinchZoom("battleViewport", ratio => setBattleZoom(battleTileSize * ratio));
  attachPinchZoom("worldViewport", ratio => setWorldZoom(mapCache[activeMapScale].zoom * ratio));

  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible" && prefs.liveCoopSync && config.apiPin) {
      pollCoopSync(false);
    }
  });

  if (!config.apiPin) {
    openSettings();
  } else {
    pollCoopSync(true).then(() => restartSyncLoop());
  }
});
