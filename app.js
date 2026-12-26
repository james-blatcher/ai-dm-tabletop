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

function getActiveSpeaker() {
  const sel = document.getElementById("speakerSelect");
  const fromDom = sel ? sel.value : "";
  return fromDom || localStorage.getItem(_speakerStorageKey()) || "Party";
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
  return `${dd}/${mm}/${d.getFullYear()}`; }  function renderMarkdown(text) { let safe = escapeHtml(text); safe = safe.replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>"); safe = safe.replace(/\*(.+?)\*/g, "<em>$1</em>"); const blocks = safe.split(/\n{2,}/); return blocks.map(b => { const lines = b.split("\n"); if (lines.every(l => /^\s*[-*]\s+/.test(l))) { return "<ul>" + lines.map(l => `<li>${l.replace(/^\s*[-*]\s+/, "")}</li>`).join("") + "</ul>";
    }
    return `<p>${lines.join("<br>")}</p>`; }).join(""); }  async function apiFetch(path, method = "GET", body = null) { if (!config.apiPin) { openSettings(); throw new Error("Please enter your API PIN in Settings first."); } const opts = { method, headers: { "Content-Type": "application/json", "X-API-PIN": config.apiPin } }; if (body !== null) opts.body = JSON.stringify(body); const res = await fetch(`${config.apiUrl}${path}`, opts); const data = await res.json().catch(() => ({})); if (!res.ok) { const err = new Error(data.detail \vert{}\vert{} `HTTP ${res.status}`);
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
      ? `Whisper privately to the DM as ${speaker}...` : "Declare your action or ask 'What does ___ look like?'..."; } if (sendBtn && !localTurnInFlight) { sendBtn.textContent = whisperMode ? "🤫 Send" : "Send"; } }  function toggleWhisperMode(forceState = null) { const next = forceState !== null ? Boolean(forceState) : !whisperMode; if (next) { const speaker = getActiveSpeaker(); if (!speaker \vert{}\vert{} speaker === "Party") { showToast("Pick your character in the speaker dropdown first to whisper privately.", 3800); document.getElementById("speakerSelect")?.focus(); return; } } whisperMode = next; updateWhisperUi(); if (whisperMode) { document.getElementById("chatInput")?.focus(); } }  function onSpeakerChange() { const speaker = getActiveSpeaker(); localStorage.setItem(_speakerStorageKey(), speaker); if (speaker === "Party" && whisperMode) { whisperMode = false; } updateWhisperUi(); lastMessagesFingerprint = ""; if (config.apiPin) { pollCoopSync(true); } }  /* -------------------------------------------------------------------------- Stage 13: Push-to-Talk Voice Input (Web Speech API, en-GB) -------------------------------------------------------------------------- */  function _setVoiceUi(listening, previewText = "") { voiceListening = listening; const btn = document.getElementById("btnVoiceInput"); const banner = document.getElementById("voiceStatusBanner"); if (btn) { btn.classList.toggle("voice-listening", listening); btn.textContent = listening ? "⏹" : "🎙"; btn.title = listening ? "Stop listening" : "Push-to-Talk Voice Input (en-GB)"; } if (banner) { if (listening) { const liveTxt = previewText ? `“${escapeHtml(previewText)}”`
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
    const combinedSpoken = `${voiceFinalTranscript}${interim.trim()}`.trim();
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
    showToast(`Could not start microphone: ${e.message}`, 3500); } }  /* -------------------------------------------------------------------------- Real-Time Cross-Country Co-Op Sync Engine -------------------------------------------------------------------------- */  function setSyncDot(status, tooltip) { const dot = document.getElementById("syncDot"); if (!dot) return; dot.className = `sync-dot ${status || ""}`.trim();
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
  if (syncPollInFlight || localTurnInFlight || !config.apiPin) return;
  syncPollInFlight = true;
  try {
    const since = forceFull ? 0 : lastSyncVersion;
    const viewer = encodeURIComponent(getActiveSpeaker());
    const res = await apiFetch(
      `/campaigns/${encodeURIComponent(config.campaignId)}/sync?since_version=${since}&viewer=${viewer}`
    );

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
  }
}

function syncChatFeedFromServer(messages, activeGrid, announceNewDm = false) {
  const fp = messages.map(m => `${m.msg_id \vert{}\vert{} `${m.role}:${m.created_at}`}:${m.visibility || "public"}`).join("|");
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
      { visibility: m.visibility || "public", visible_to: m.visible_to || [] }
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
    p.classList.toggle("active", p.id === `lore-sub-${tab}`); }); if (tab === "npcs" && currentState) warmNpcPortraits(currentState.npcs \vert{}\vert{} []); }  function updateCoachUi() { const btn = document.getElementById("btnCoachToggle"); if (btn) { btn.textContent = prefs.actionCoach ? "🧭 Coach: ON" : "🧭 Coach: OFF"; btn.classList.toggle("emerald", prefs.actionCoach); } const chk = document.getElementById("cfgCoach"); if (chk) chk.checked = prefs.actionCoach; }  function toggleActionCoach() { prefs.actionCoach = !prefs.actionCoach; savePrefs(); showToast( prefs.actionCoach ? "Action Coach ON — DM will list remaining available actions." : "Action Coach OFF — classic tabletop mode (no action hints)." ); }  async function openSettings() { document.getElementById("cfgUrl").value = config.apiUrl; document.getElementById("cfgPin").value = config.apiPin; document.getElementById("cfgCamp").value = config.campaignId; document.getElementById("cfgDrive").value = config.driveSubpath; document.getElementById("cfgCoopSync").checked = prefs.liveCoopSync; document.getElementById("cfgCoach").checked = prefs.actionCoach; document.getElementById("cfgAutoRead").checked = prefs.autoReadDm; document.getElementById("cfgAutoPaintNpc").checked = prefs.autoPaintNpc; document.getElementById("cfgAutoPaintVis").checked = prefs.autoPaintDiscoveries; document.getElementById("cfgRate").value = String(prefs.ttsRate); document.getElementById("cfgRateVal").textContent = `${prefs.ttsRate.toFixed(2)}×`;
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
  const driveSubpath = `Campaigns/${campaignId}`;  try { await apiFetch("/campaigns", "POST", { campaign_id: campaignId, name, art_style_prompt: artStyle, drive_subpath: driveSubpath }); document.getElementById("cfgCamp").value = campaignId; document.getElementById("cfgDrive").value = driveSubpath; document.getElementById("newCampForm").style.display = "none"; showToast(`Created "${name}"! Tap Save & Connect to switch into it.`);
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
  const savedSpeaker = localStorage.getItem(_speakerStorageKey()) || sel.value || "Party";
  sel.innerHTML = `<option value="Party">Party</option>` +
    (state.characters || []).map(c => `<option value="${escapeHtml(c.name)}">${escapeHtml(c.name)}</option>`).join("");
  if ([...sel.options].some(o => o.value === savedSpeaker)) {
    sel.value = savedSpeaker;
  } else {
    sel.value = "Party";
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

function visualCategoryMeta
