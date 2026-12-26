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

// Whispered pictures, NPCs and contracts only load for the character they belong to
function viewerQuery() {
  return `?viewer=${encodeURIComponent(getActiveSpeaker())}`;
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
  // An unsent whisper mustn't be left behind as an ordinary message
  if (whisperMode) document.getElementById("chatInput").value = "";
  whisperMode = false;
  updateWhisperUi();
  // Clear the previous character's private messages straight away, then reload as the new viewer
  document.querySelectorAll("#chatFeed .msg.whisper, #chatFeed .private").forEach(el => el.remove());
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
    renderOpenOffers(currentState.offers);
    renderLore(currentState);
  }
  galleryItems = [];
  if (currentSideTab === "gallery") loadGallery();
  closeTablePopup();
  lastMessagesFingerprint = "";
  if (config.apiPin) pollCoopSync(true);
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
    pauseAmbienceForMic(false); // it can fail before it ever starts listening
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
    if (e.status === 404) showMissingCampaign();
    else setSyncDot("err", "Sync reconnecting...");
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

  renderManageCampaign();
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
    const options = list => list.map(c =>
      `<option value="${escapeHtml(c.campaign_id)}" ${c.campaign_id === config.campaignId ? "selected" : ""}>${escapeHtml(c.name || c.campaign_id)} (S${c.current_session || 1})</option>`
    ).join("");
    const archived = campaignsCache.filter(c => c.archived);
    sel.innerHTML = `<option value="">-- Switch Saved Campaign (${campaignsCache.length}) --</option>` +
      options(campaignsCache.filter(c => !c.archived)) +
      (archived.length ? `<optgroup label="Archived">${options(archived)}</optgroup>` : "");
    renderManageCampaign();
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
  const opening = f.style.display === "none";
  f.style.display = opening ? "flex" : "none";
  if (!opening) return;
  const current = openCampaign();
  document.getElementById("newCampArchive").checked = false;
  document.getElementById("newCampArchiveRow").style.display = current && !current.archived ? "flex" : "none";
  document.getElementById("newCampArchiveName").textContent = current?.name || "";
  fillBookSelect(document.getElementById("newCampBook"), "", "None, I'll make up my own story");
}

async function createNewCampaign() {
  const name = document.getElementById("newCampName").value.trim();
  if (!name) return showToast("Enter a campaign name first.");
  const slug = s => s.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, "").slice(0, 60);
  const campaignId = slug(document.getElementById("newCampId").value) || slug(name) || `campaign_${Date.now()}`;
  const artStyle = document.getElementById("newCampStyle").value.trim() || "Dark atmospheric fantasy oil painting, dramatic lighting";
  const driveSubpath = `Campaigns/${campaignId}`;
  const archiveOld = document.getElementById("newCampArchive").checked;
  const oldId = config.campaignId;
  const btn = document.getElementById("btnCreateCamp");
  btn.disabled = true;

  try {
    await apiFetch("/campaigns", "POST", {
      campaign_id: campaignId,
      name,
      art_style_prompt: artStyle,
      drive_subpath: driveSubpath,
      adventure_book_id: document.getElementById("newCampBook").value
    });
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
    await switchCampaign(campaignId, driveSubpath);
    showToast(`"${name}" is open.${archiveNote}`, 6000);
  } catch (e) {
    showToast(`Create failed: ${e.message}`, 4500);
  } finally {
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
  clearGridOverlay(false);
  updateWhisperUi();
  closeCharacterSheet();
  closeNpcDossier();
  document.getElementById("staleSessionModal").classList.remove("open");
  document.getElementById("galleryList").innerHTML = `<div class="empty">Open Gallery to load your campaign artwork archive.</div>`;
}

function leaveOldCampaign() {
  currentState = null;
  clearCampaignCaches();
  lastSyncVersion = 0;
  missingCampaignId = "";
  document.getElementById("speakerSelect").value = "Party";
  closeTablePopup();
  document.getElementById("chatFeed").innerHTML =
    `<div class="empty">Switched campaign. Tap <strong>Start / Recap</strong> to load your opening.</div>`;
}

async function switchCampaign(campaignId, driveSubpath) {
  config.campaignId = campaignId;
  config.driveSubpath = driveSubpath || `Campaigns/${campaignId}`;
  localStorage.setItem("aidm_camp", config.campaignId);
  localStorage.setItem("aidm_drive", config.driveSubpath);
  leaveOldCampaign();
  restartSyncLoop();
  await pollCoopSync(true);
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
  if (currentState?.campaign?.archived) return;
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
    const state = await apiFetch(`/campaigns/${encodeURIComponent(config.campaignId)}/state?viewer=${encodeURIComponent(getActiveSpeaker())}`);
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
  const camp = state.campaign || {};
  // Someone reset this campaign, here or on another device
  if (currentState && (currentState.campaign?.reset_at || "") !== (camp.reset_at || "")) {
    clearCampaignCaches();
    document.getElementById("chatFeed").innerHTML =
      `<div class="empty">This campaign was reset. Tap <strong>Start / Recap</strong> to begin again.</div>`;
  }
  currentState = state;
  document.body.classList.toggle("archived", Boolean(camp.archived));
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
    const hero = findChar(c.id); // a hero's HP changes on their sheet, not here
    const hp = hero ? hero.hp : c.hp;
    const hpStr = hp != null ? ` (${hp}${c.max_hp ? `/${c.max_hp}` : ""})` : "";
    return `<span class="init-chip ${kindCls} ${activeCls}">${idx === activeIdx ? "▶ " : ""}<strong>${c.initiative}</strong> ${escapeHtml(c.name)}${hpStr}</span>`;
  }).join("");

  bar.innerHTML = `
    <div class="row-wrap between">
      <strong style="color:var(--gold); font-size:0.8rem;">⚔ ROUND ${combat.round || 1} — ${escapeHtml(current.name)}'s Turn${FIGHT_DIFFICULTIES[combat.difficulty] ? ` <span class="badge">${FIGHT_DIFFICULTIES[combat.difficulty][0]} fight</span>` : ""}</strong>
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
      const res = await apiFetch(`/campaigns/${encodeURIComponent(config.campaignId)}/npcs/${encodeURIComponent(id)}/portrait${viewerQuery()}`);
      if (viewer !== getActiveSpeaker()) return;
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
  if (cat === "boss") return { icon: "👑", label: "Boss Entrance", folder: "Art/Bosses" };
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
  fillMomentPicture();
}

function appendInlineVisualCard(req, allowAutoPaint = true, isPrivate = false) {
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
  card.className = `inline-visual-card visual-cat-${cat}${isPrivate ? " private" : ""}`;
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
    const res = await apiFetch(`/campaigns/${encodeURIComponent(config.campaignId)}/art/visual/${encodeURIComponent(artId)}${viewerQuery()}`, "POST", {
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
    const res = await apiFetch(`/campaigns/${encodeURIComponent(config.campaignId)}/art/${encodeURIComponent(artId)}/image${viewerQuery()}`);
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
  if (!silentStart) showToast("Painting NPC environmental portrait...", 8000);

  document.querySelectorAll(`[data-npc-thumb="${npcId}"]`).forEach(el => {
    el.classList.add("shimmer-box");
    el.innerHTML = "Painting<br>portrait...";
  });

  try {
    const res = await apiFetch(`/campaigns/${encodeURIComponent(config.campaignId)}/art/npc/${encodeURIComponent(npcId)}${viewerQuery()}`, "POST", {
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
          ${privateBadge(n.is_private || n.has_secrets, n.is_private ? "Only you know them" : "You know more than the others")}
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
    const updated = await apiFetch(`/campaigns/${encodeURIComponent(config.campaignId)}/npcs/${encodeURIComponent(npcId)}${viewerQuery()}`, "PATCH", payload);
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
  if (extraClass === "recap") {
    const camp = currentState?.campaign || {};
    const isNew = camp.current_session === 1 && !camp.master_summary && !currentState?.session_meta?.message_count;
    label = isNew ? "The adventure begins..." : `Previously on Session ${camp.current_session || ""}...`;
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
      appendBargainCards(w.bargains);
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
    if (e.status === 409 || e.status === 423) {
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

    showToast(`Archived Session ${data.archived_session}: "${data.session_title}"!${data.world_turn_error ? ` ${data.world_turn_error}` : ""}`, 5500);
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
  listEl.innerHTML = `<div class="empty">Loading campaign artwork index...</div>`;
  try {
    const res = await apiFetch(`/campaigns/${encodeURIComponent(config.campaignId)}/art${viewerQuery()}`);
    if (viewer !== getActiveSpeaker()) return;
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
      const res = await apiFetch(`/campaigns/${encodeURIComponent(config.campaignId)}/art/${encodeURIComponent(artId)}/image${viewerQuery()}`);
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
        <div class="row-wrap" onclick="event.stopPropagation()">
          <button class="sm" onclick="nudgeChar('${escapeHtml(c.char_id)}', {hp_delta:-5})">-5 HP</button>
          <button class="sm" onclick="nudgeChar('${escapeHtml(c.char_id)}', {hp_delta:-1})">-1</button>
          <button class="sm" onclick="nudgeChar('${escapeHtml(c.char_id)}', {hp_delta:5})">+5 HP</button>
          <button class="sm" onclick="promptHp('${escapeHtml(c.char_id)}')">± HP</button>
          <button class="sm" onclick="openShortRest('${escapeHtml(c.char_id)}')">Short Rest</button>
          <button class="sm gold" onclick="takeLongRest('${escapeHtml(c.char_id)}')">Long Rest</button>
          ${c.level_up_available ? `<button class="sm emerald" onclick="openLevelUp('${escapeHtml(c.char_id)}')">⬆ Level Up</button>` : ""}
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
          <button class="sm" onclick="openShortRest('${escapeHtml(c.char_id)}')">🔥 Short Rest</button>
          <button class="sm" onclick="takeLongRest('${escapeHtml(c.char_id)}')">⛺ Long Rest</button>
          ${(c.level || 1) < 20 ? `<button class="sm ${c.level_up_available ? "emerald" : ""}" onclick="openLevelUp('${escapeHtml(c.char_id)}')">⬆ Level Up</button>` : ""}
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
        <button class="sm" onclick="promptHp('${escapeHtml(c.char_id)}')">± HP</button>
        <button class="sm" onclick="promptTempHp('${escapeHtml(c.char_id)}')">+ Temp HP</button>
      </div>
      <div class="row-wrap">
        <button class="sm" onclick="promptGold('${escapeHtml(c.char_id)}')">± Gold (${c.gold || 0} gp)</button>
        <button class="sm" onclick="promptAddItem('${escapeHtml(c.char_id)}')">+ Item</button>
      </div>
    </div>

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
        ${attacksHtml}
        <h4 style="margin-top:6px;">Active Conditions</h4>
        <div class="row-wrap">${condBadges(c)}<button class="xs" onclick="openConditionList('${escapeHtml(c.char_id)}')">+ Condition</button></div>
        <h4 style="margin-top:6px;">Concentration</h4>
        <div class="row-wrap">${concentrationBadges(c)}<button class="xs" onclick="openConcentration('${escapeHtml(c.char_id)}')">${c.concentration ? "Change" : "Concentrate on a spell"}</button></div>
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

    <div class="row-wrap sheet-housekeeping">
      <button class="sm" data-char="${escapeHtml(c.char_id)}" onclick="openResetCharacter(this.dataset.char)">♻ Reset Character</button>
      <button class="sm danger" data-char="${escapeHtml(c.char_id)}" onclick="openDeleteCharacter(this.dataset.char)">🗑 Delete Character</button>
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
   Stage 14: Shared Pop-up for Rules, Rests, Level-Ups, Shops, Loot & Ambience
-------------------------------------------------------------------------- */

let tablePopup = null; // { kind, ...details } while the pop-up is open
let tableActionInFlight = false;
let conditionRules = null;
let seenConcentrationChecks = new Set();

function openTablePopup(title, popup, bodyHtml) {
  tablePopup = popup;
  document.getElementById("tablePopup").classList.remove("wide");
  document.getElementById("tablePopupTitle").textContent = title;
  const body = document.getElementById("tablePopupBody");
  body.innerHTML = bodyHtml;
  body.scrollTop = 0;
  document.getElementById("tablePopup").classList.add("open");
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
  maybeAskConcentrationSave();
}

function findChar(charId) {
  return (currentState?.characters || []).find(c => c.char_id === charId);
}

// Two characters can share a name, so add the id when it's needed to tell them apart
function charLabel(c) {
  const twins = (currentState?.characters || []).filter(x => x.name === c.name).length > 1;
  return twins ? `${c.name} (${c.char_id})` : c.name;
}

function charPath(charId, tail = "") {
  return `/campaigns/${encodeURIComponent(config.campaignId)}/characters/${encodeURIComponent(charId)}${tail}`;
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
  renderOpenOffers(state.offers || []);
  document.querySelectorAll("#chatFeed .inline-offer-card").forEach(fillOfferCard);
  if (tablePopup?.kind === "offer") renderOfferPopup();
  if (tablePopup?.kind === "save" && !findConcentrationCheck(tablePopup.charId, tablePopup.checkId)) closeTablePopup();
  else maybeAskConcentrationSave();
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
    ${c ? `<button class="${active ? "" : "primary"}" data-cond="${escapeHtml(name)}" data-char="${escapeHtml(charId)}" onclick="setCondition(this.dataset.char, this.dataset.cond, ${!active})">${active ? "Remove from" : "Add to"} ${escapeHtml(charLabel(c))}</button>` : ""}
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
  openTablePopup(`🧠 ${c.name}'s concentration`, { kind: "concentration" }, `
    ${c.concentration ? `
      <div>Concentrating on <strong>${escapeHtml(c.concentration.spell)}</strong>.</div>
      <button data-char="${id}" onclick="sendConcentration(this.dataset.char, { action: 'end' })">End concentration</button>` : ""}
    <div class="field">
      <label for="concSpell">${c.concentration ? "Switch to another spell" : "Which spell?"}</label>
      <input id="concSpell" list="concSpellList" placeholder="e.g. Web" autocomplete="off" />
      <datalist id="concSpellList">${spells.map(s => `<option value="${escapeHtml(s)}"></option>`).join("")}</datalist>
    </div>
    <button class="primary" data-char="${id}" onclick="sendConcentration(this.dataset.char, { action: 'start', spell: document.getElementById('concSpell').value })">Start concentrating</button>
    <div class="popup-note">You can only concentrate on one spell at a time.</div>
  `);
}

async function sendConcentration(charId, body) {
  const res = await runTableAction(() => apiFetch(charPath(charId, "/concentration"), "POST", body));
  if (!res) return;
  closeTablePopup();
  showToast((res.changes || []).join(" • ") || "Updated.", 4500);
}

// Pops up on the device playing that character, or on a shared device set to "Party"
function maybeAskConcentrationSave() {
  if (tablePopup) return;
  const speaker = getActiveSpeaker();
  for (const c of currentState?.characters || []) {
    if (speaker !== "Party" && speaker !== c.name) continue;
    const check = (c.concentration_checks || []).find(k => !seenConcentrationChecks.has(k.check_id));
    if (check) return openConcentrationSave(c.char_id, check.check_id);
  }
}

function openConcentrationSave(charId, checkId = "") {
  const c = findChar(charId);
  const checks = c?.concentration_checks || [];
  const check = checks.find(k => k.check_id === checkId) || checks[0];
  if (!check) return;
  seenConcentrationChecks.add(check.check_id);
  openTablePopup(`⚠ ${c.name}: keep concentrating?`, { kind: "save", charId, checkId: check.check_id }, `
    <div class="save-dc"><span>CON save</span><strong>DC ${Number(check.dc)}</strong></div>
    <div>${escapeHtml(c.name)} took <strong>${Number(check.damage)}</strong> damage while concentrating on <strong>${escapeHtml(check.spell)}</strong>.</div>
    ${checks.length > 1 ? `<div class="popup-note">${checks.length} saves are waiting, one for each hit. If several were really the same hit, skip the extras.</div>` : ""}
    <div class="field">
      <label for="concTotal">Your total: d20 ${fmtSigned(check.save_bonus)}</label>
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
      <div class="popup-note">If your table levels up at story milestones instead, you can allow it now.</div>
      <button onclick="allowMilestone()">Allow a milestone level</button>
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
      <div class="field"><label for="lvlHp">Your d${p.hit_die} roll, or leave empty for the average (${p.average_hp_roll})</label>
        <div class="row-wrap"><input id="lvlHp" type="number" inputmode="numeric" min="1" max="${p.hit_die}" style="width:110px;" />
          <button onclick="document.getElementById('lvlHp').value = Math.floor(Math.random() * ${p.hit_die}) + 1">🎲 Roll for me</button></div></div>
      <div class="popup-note">CON (${fmtSigned(p.con_mod)}) is added for you.</div></div>

    ${p.ability_score_improvement ? `
      <div class="popup-section"><h4>Ability scores or a feat</h4>
        <div class="popup-note">Raise two abilities by 1, or pick the same one twice for +2. For a feat, type its name, and only pick an ability if the feat gives +1.</div>
        <div class="row-wrap"><select id="lvlAb1" aria-label="First ability">${abilityOptions("+1 to...")}</select><select id="lvlAb2" aria-label="Second ability">${abilityOptions("+1 to...")}</select></div>
        <input id="lvlFeat" placeholder="Feat instead (e.g. War Caster)" /></div>` : ""}

    ${p.choose_subclass ? `
      <div class="popup-section"><h4>Subclass</h4><input id="lvlSubclass" placeholder="e.g. School of Evocation" /></div>` : ""}

    <div class="popup-section"><h4>New features and spells</h4>
      <button id="btnLvlRules" class="gold" onclick="lookUpLevelRules()">📖 Look up what this level gives</button>
      <div id="lvlRules" class="msg-body"></div>
      <div class="field"><label for="lvlFeatures">Features, one per line</label><textarea id="lvlFeatures" rows="2"></textarea></div>
      <div class="field"><label for="lvlSpells">New spells, one per line</label><textarea id="lvlSpells" rows="2"></textarea></div>
      <div class="field"><label for="lvlCantrips">New cantrips, one per line</label><textarea id="lvlCantrips" rows="1"></textarea></div></div>

    <button class="primary" onclick="submitLevelUp()">Level up to ${p.new_level}</button>
  `);
}

async function allowMilestone() {
  const { charId } = tablePopup;
  const res = await runTableAction(() => apiFetch(charPath(charId, "/milestone"), "POST", {}));
  if (res) await openLevelUp(charId);
}

async function lookUpLevelRules() {
  const popup = tablePopup;
  const btn = document.getElementById("btnLvlRules");
  const sub = document.getElementById("lvlSubclass")?.value.trim() || findChar(popup.charId)?.subclass || "";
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
  const increases = {};
  [val("lvlAb1"), val("lvlAb2")].filter(Boolean).forEach(a => { increases[a] = (increases[a] || 0) + 1; });
  const res = await runTableAction(() => apiFetch(charPath(charId, "/level-up"), "POST", {
    class_name: plan.class_options.length ? plan.class_name : "",
    hp_roll: val("lvlHp") ? parseInt(val("lvlHp"), 10) : null,
    subclass: val("lvlSubclass"),
    ability_increases: increases,
    feat: val("lvlFeat"),
    add_features: lines("lvlFeatures"),
    add_spells: lines("lvlSpells"),
    add_cantrips: lines("lvlCantrips")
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
  return `/campaigns/${encodeURIComponent(config.campaignId)}/offers/${encodeURIComponent(offerId)}/${action}?viewer=${encodeURIComponent(getActiveSpeaker())}`;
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
  return (currentState?.characters || []).filter(c => !allowed.length || allowed.includes(c.name.trim().toLowerCase()));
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
    <div class="field"><label for="ambienceVol">Volume</label>
      <input id="ambienceVol" type="range" min="0" max="1" step="0.05" value="${ambience.volume}" oninput="setAmbienceVolume(this.value)" style="padding:0;" /></div>
    <button onclick="stopAmbience()">Stop all</button>
    <div class="popup-note">No sound on iPhone? Check the silent switch and the volume. It pauses while the microphone listens and goes quieter while the DM reads aloud.</div>
  `);
  updateAmbienceUi();
}

function updateAmbienceUi() {
  const grid = document.getElementById("ambienceChoices");
  if (grid) grid.innerHTML = Object.entries(AMBIENCE_LAYERS).map(([id, l]) =>
    `<button class="${ambience.layers[id] ? "emerald" : ""}" aria-pressed="${Boolean(ambience.layers[id])}" onclick="toggleAmbience('${id}')">${l.name}</button>`).join("");
  document.getElementById("btnAmbience").classList.toggle("emerald", Object.keys(ambience.layers).length > 0);
}

// "ambient" lets iPhones mix this with a call or music. Safari only.
function setAudioSession(type) {
  try { if (navigator.audioSession) navigator.audioSession.type = type; } catch { /* not supported */ }
}

function toggleAmbience(id) {
  if (ambience.layers[id]) {
    stopAmbienceLayer(id);
    if (!Object.keys(ambience.layers).length) stopAmbience();
    return updateAmbienceUi();
  }
  const Ctx = window.AudioContext || window.webkitAudioContext;
  if (!Ctx) return showToast("This browser can't play ambience.");
  setAudioSession("ambient");
  if (!ambience.ctx) {
    ambience.ctx = new Ctx();
    ambience.master = ambience.ctx.createGain();
    ambience.master.gain.value = 0;
    // The compressor stops several loud layers together from distorting
    ambience.master.connect(ambience.ctx.createDynamicsCompressor()).connect(ambience.ctx.destination);
    ambience.noise = { white: makeNoise(ambience.ctx, false), brown: makeNoise(ambience.ctx, true) };
  }
  if (!voiceListening) ambience.ctx.resume();

  const out = ambience.ctx.createGain();
  out.gain.setValueAtTime(0, ambience.ctx.currentTime);
  out.gain.linearRampToValueAtTime(1, ambience.ctx.currentTime + 1.5);
  out.connect(ambience.master);
  const layer = { out, sources: [], tick: null, next: ambience.ctx.currentTime + 0.2 };
  AMBIENCE_LAYERS[id].build(layer);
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
  ambience.master.gain.setTargetAtTime(ambience.volume * (speaking ? 0.3 : 1), ambience.ctx.currentTime, 0.15);
}

// The microphone needs the audio session to itself on iPhone
function pauseAmbienceForMic(paused) {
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
function sameName(a, b) {
  const plain = s => String(s || "").replace(/[‘’]/g, "'").trim().replace(/\s+/g, " ").toLowerCase();
  return plain(a) !== "" && plain(a) === plain(b);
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
      await switchCampaign(next.campaign_id, next.drive_subpath);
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
    showChronicleReady();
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
    <button onclick="printChronicle()">🖨 Print or save as PDF</button>
    <div class="popup-note">The web page is one file that opens in any browser, even offline.</div>
  `);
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

async function shrinkPicture(url) {
  const img = new Image();
  img.src = url;
  await img.decode();
  const scale = Math.min(1, CHRONICLE_PICTURE_PX / Math.max(img.naturalWidth, img.naturalHeight));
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

function chroniclePage() {
  return `<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1">` +
    `<title>${escapeHtml(tablePopup.name)}: Chronicle</title><style>html,body{margin:0;background:#fbf5e6}${CHRONICLE_CSS}</style></head><body>${tablePopup.book}</body></html>`;
}

function readChronicle() {
  document.getElementById("tablePopup").classList.add("wide");
  setTablePopupBody(`<div class="row-wrap"><button onclick="showChronicleReady()">← Back</button></div>
    <iframe class="chronicle-frame" title="Chronicle" sandbox=""></iframe>`);
  document.querySelector(".chronicle-frame").srcdoc = chroniclePage();
}

async function saveChronicle() {
  const filename = `${tablePopup.name.replace(/[^\p{L}\p{N} _-]+/gu, "").trim() || "Campaign"} chronicle ${fmtDateUK(new Date()).replace(/\//g, "-")}.html`;
  const file = new File([chroniclePage()], filename, { type: "text/html" });
  // On a phone the share sheet can save to Files or send it on. A laptop just downloads it.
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
  link.download = filename;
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

function showMoment({ artId, title, sub, text, seconds = 0 }) {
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
      <button class="sm danger" onclick="openRemoveVehicle()">Remove</button>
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
    // iPhones pause sound when the app goes into the background
    if (document.visibilityState === "visible" && ambience.timer && !voiceListening) ambience.ctx.resume();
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
