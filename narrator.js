/* --------------------------------------------------------------------------
   Stage 24: the AI narrator. Reads a DM message with Google's voices, one for the narrator and one for each NPC, and plays the
   sound effects as it reaches them. Off by default, and the same for the whole party (PARTY_SETTINGS in app.js). It plays only on the device that was tapped.

   The server makes each part once and sends the sound as it's made. If anything goes wrong, the device's own voice reads
   the rest. It loads after app.js, and uses its openAudio.
-------------------------------------------------------------------------- */

const VOICE_RATE = 24000; // what the server sends: 16-bit, one channel
const READ_AHEAD = 12; // seconds of sound in hand before the next part is asked for, so a reading that's stopped wastes little
const PART_GAP = 0.3;
const EFFECT_ALONE = 2.5; // the most seconds an effect has to itself before the voice carries on over the end of it

let aiReading = null; // { msgId, abort, sources, out, end, playing }
let narratorChoices = null;

const aiVoicesOn = () => prefs.aiVoices && !practising(); // the practice adventure keeps to the device's voice

/* ---- Getting the sound ---- */

// Starts fetching at once, and keeps what arrives until it's played
function openVoicePart(path, signal) {
  const part = { kind: "", pieces: [], done: false, error: null, wake: () => {} };
  (async () => {
    try {
      const res = await fetch(`${config.apiUrl}${path}`, { headers: authHeaders(), signal });
      if (!res.ok) throw new Error((await res.json().catch(() => ({}))).detail || `HTTP ${res.status}`);
      part.kind = res.headers.get("Content-Type") || "";
      const reader = res.body.getReader();
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        part.pieces.push(value);
        part.wake();
      }
    } catch (e) {
      part.error = e;
    }
    part.done = true;
    part.wake();
  })();
  return part;
}

function joinBytes(pieces) {
  const all = new Uint8Array(pieces.reduce((n, p) => n + p.length, 0));
  let at = 0;
  pieces.forEach(p => { all.set(p, at); at += p.length; });
  return all;
}

function pcmBuffer(bytes) {
  const words = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
  const buffer = ambience.ctx.createBuffer(1, bytes.length / 2, VOICE_RATE);
  const out = buffer.getChannelData(0);
  for (let i = 0; i < out.length; i++) out[i] = words.getInt16(i * 2, true) / 32768;
  return buffer;
}

/* ---- Playing it ---- */

function queueVoice(reading, buffer) {
  const source = ambience.ctx.createBufferSource();
  source.buffer = buffer;
  source.connect(reading.out);
  const start = Math.max(ambience.ctx.currentTime + 0.05, reading.end);
  source.start(start);
  reading.end = start + buffer.duration;
  reading.sources.add(source);
  source.onended = () => reading.sources.delete(source);
  if (reading.playing) return;
  reading.playing = true;
  applyAmbienceVolume(); // the background dips underneath
  if (activeSpeakBtn) activeSpeakBtn.textContent = "⏹ Stop";
}

// Play one part. Resolves once all of it is lined up, not once it's been heard.
async function playVoicePart(reading, part) {
  let waiting = [];
  let first = true;
  for (;;) {
    while (!part.pieces.length && !part.done) await new Promise(wake => { part.wake = wake; });
    if (reading !== aiReading) return;
    waiting.push(...part.pieces.splice(0));
    if (part.error) throw part.error;
    if (part.kind.startsWith("audio/mpeg")) {
      if (!part.done) continue;
      const sound = await ambience.ctx.decodeAudioData(joinBytes(waiting).buffer);
      if (reading === aiReading) queueVoice(reading, sound);
      return;
    }
    const have = waiting.reduce((n, p) => n + p.length, 0);
    // A little in hand to start with, then bigger pieces, so there are few joins
    if (!part.done && have < VOICE_RATE * 2 * (first ? 0.5 : 1)) continue;
    const bytes = joinBytes(waiting);
    const whole = bytes.length - bytes.length % 2;
    if (whole) queueVoice(reading, pcmBuffer(bytes.subarray(0, whole)));
    waiting = whole < bytes.length ? [bytes.slice(whole)] : [];
    first = false;
    if (part.done && !part.pieces.length) return;
  }
}

// Wait until there are only this many seconds left to play. False if the reading was stopped meanwhile.
async function voiceDownTo(reading, seconds) {
  while (reading === aiReading && reading.end - ambience.ctx.currentTime > seconds) await new Promise(r => setTimeout(r, 80));
  return reading === aiReading;
}

async function playStoryEffect(reading, id) {
  if (!prefs.effects || !EFFECTS[id]) return;
  stopEffect();
  const card = [...document.querySelectorAll("#chatFeed .msg")].find(c => c.dataset.msgId === reading.msgId);
  await playEffect(card?.querySelector(`.effect-btn[data-effect="${id}"]`) || { dataset: { effect: id } });
  const length = effects.playing?.id === id ? effects.playing.source?.buffer.duration || 0 : 0;
  if (reading === aiReading && length) reading.end = Math.max(reading.end, ambience.ctx.currentTime + Math.min(length * 0.8, EFFECT_ALONE));
}

// steps: [{ path } or { sound }]. rest(i) gives the device voice's parts from step i on, for when the AI voice fails.
async function playSteps(reading, steps, rest) {
  const opened = {};
  const open = i => steps[i]?.path && (opened[i] ||= openVoicePart(steps[i].path, reading.abort.signal));
  const left = watchCampaign();
  for (let i = 0; i < steps.length; i++) {
    if (left()) return stopSpeech();
    if (steps[i].sound) {
      open(i + 1); // so the words are ready when the sound has been heard
      if (!await voiceDownTo(reading, 0)) return;
      await playStoryEffect(reading, steps[i].sound);
      continue;
    }
    const before = reading.end;
    try {
      if (i) reading.end += PART_GAP;
      await playVoicePart(reading, open(i));
    } catch (e) {
      if (reading !== aiReading) return;
      // If some of this part was heard, starting it again would be worse than losing the end of it
      const heard = reading.end > before + PART_GAP;
      if (!await voiceDownTo(reading, 0)) return;
      showToast(`${e.message} This device's own voice is reading instead.`, 4500);
      return speakParts(rest(heard ? i + 1 : i), activeSpeakBtn);
    }
    if (!await voiceDownTo(reading, READ_AHEAD)) return;
  }
  if (await voiceDownTo(reading, 0)) stopSpeech();
}

// Call it from a tap. steps can be a promise.
async function startAiReading(steps, rest, btnEl, msgId = "") {
  stopSpeech();
  if (voiceListening) return showToast("Turn the microphone off first, then tap Read.");
  if (!openAudio()) return;
  const reading = aiReading = { msgId, abort: new AbortController(), sources: new Set(), out: ambience.ctx.createGain(), end: 0, playing: false };
  reading.out.connect(ambience.ctx.destination);
  if (btnEl) {
    activeSpeakBtn = btnEl;
    btnEl.textContent = "⏳ Stop";
    btnEl.classList.add("active-toggle");
  }
  // Browsers hold sound back until the page has been tapped, which matters when a message is read by itself
  if (ambience.ctx.state !== "running") await Promise.race([ambience.ctx.resume(), new Promise(r => setTimeout(r, 1000))]);
  if (reading !== aiReading) return;
  if (ambience.ctx.state !== "running") {
    stopSpeech();
    return showToast("Tap 🔊 Read to hear the DM.");
  }
  try {
    steps = await steps;
  } catch (e) {
    if (reading !== aiReading) return;
    showToast(`${e.message} This device's own voice is reading instead.`, 4500);
    return speakParts(rest(0), activeSpeakBtn);
  }
  if (reading === aiReading) await playSteps(reading, steps, rest);
}

// Called by stopSpeech
function stopAiReading() {
  const old = aiReading;
  if (!old) return;
  aiReading = null;
  old.abort.abort();
  old.sources.forEach(s => { s.onended = null; s.stop(); });
  old.out.disconnect();
  applyAmbienceVolume();
  if (!Object.keys(ambience.layers).length && !effects.playing) setAudioSession("auto");
}

// The chat is drawn again whenever a message arrives, so the new card's button has to take over
function keepReadingButton(card) {
  if (!aiReading?.msgId || card.dataset.msgId !== aiReading.msgId) return;
  const btn = card.querySelector(".msg-header button");
  if (!btn) return;
  activeSpeakBtn = btn;
  btn.textContent = aiReading.playing ? "⏹ Stop" : "⏳ Stop";
  btn.classList.add("active-toggle");
}

/* ---- Messages, and trying a voice ---- */

function deviceParts(who, text) {
  const npc = who && (currentState?.npcs || []).find(n => sameName(n.name, who));
  const how = who ? voiceFor(npc?.name || who, npc?.voice || {}) : { voice: narratorVoice(), pitch: 1, rate: prefs.ttsRate || 1 };
  return splitSpeechChunks(cleanTextForSpeech(text)).map(chunk => ({ ...how, text: chunk }));
}

function readWithAi(msgId, rawText, btnEl) {
  const base = `/messages/${encodeURIComponent(msgId)}/reading`;
  const query = `${viewerQuery()}&npc_voices=${prefs.npcVoices}`;
  let parts = null;
  const steps = apiFetch(campaignPath(`${base}${query}`)).then(res => {
    parts = res.parts;
    return parts.map((p, i) => p.sound ? { sound: p.sound }
      : { path: campaignPath(`${base}/${i}${query}&narrator=${encodeURIComponent(prefs.narrator)}`) });
  });
  return startAiReading(steps, i => parts ? parts.slice(i).flatMap(p => p.say ? deviceParts(p.who, p.say) : []) : speechParts(rawText), btnEl, msgId);
}

function testNarrator(btnEl) {
  if (activeSpeakBtn === btnEl) return stopSpeech();
  if (!connected()) return showToast("Sign in first.");
  const path = `/narrators/sample?narrator=${encodeURIComponent(document.getElementById("cfgNarrator").value)}`;
  return startAiReading([{ path }], () => [], btnEl);
}

function testNpcAiVoice(npc) {
  const path = campaignPath(`/npcs/${encodeURIComponent(npc.npc_id || npc.entity_id)}/voice${viewerQuery()}`);
  return startAiReading([{ path }], () => deviceParts(npc.name, `I am ${npc.name}. Choose your next words with care.`));
}

async function anotherNpcVoice(btn) {
  const npc = findNpc(btn.dataset.npc);
  if (!npc) return;
  if (!openAudio()) return; // while it still counts as a tap
  btn.disabled = true;
  try {
    await apiFetch(campaignPath(`/npcs/${encodeURIComponent(btn.dataset.npc)}/voice/another${viewerQuery()}`), "POST");
    testNpcAiVoice(npc);
  } catch (e) {
    showToast(`Couldn't change the voice: ${e.message}`, 4000);
  } finally {
    btn.disabled = false;
  }
}

/* ---- Settings ---- */

function showNarratorSettings() {
  const on = document.getElementById("cfgAiVoices").checked;
  document.getElementById("narratorSettings").style.display = on ? "" : "none";
  if (on) loadNarrators();
}

async function loadNarrators() {
  const sel = document.getElementById("cfgNarrator");
  const draw = () => {
    const label = n => `${n.name}${n.about ? `: ${n.about}` : ""} (${n.gender})`;
    sel.innerHTML = (narratorChoices || []).map((n, i) =>
      `<option value="${i ? escapeHtml(n.id) : ""}">${escapeHtml(label(n))}${i ? "" : ", the usual one"}</option>`).join("")
      || `<option value="">The usual narrator</option>`;
    sel.value = prefs.narrator;
    if (sel.selectedIndex < 0) sel.value = "";
    if (partyShown) partyShown.narrator = sel.value; // so Save knows if it was changed
  };
  draw();
  if (narratorChoices || !connected()) return;
  try {
    narratorChoices = (await apiFetch("/narrators")).narrators;
    draw();
  } catch { /* the usual one still works */ }
}
