/* --------------------------------------------------------------------------
   Stage 24: the AI narrator. Reads a DM message with Google's voices, one for the narrator and one for each NPC, and plays the
   sound effects as it reaches them. Off by default, and the same for the whole party (PARTY_SETTINGS in app.js), like the speed. It plays only on the device that was tapped.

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

function pcmSamples(bytes) {
  const words = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
  const out = new Float32Array(bytes.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = words.getInt16(i * 2, true) / 32768;
  return out;
}

/* ---- Speed ---- */

// Makes speech faster or slower without changing its pitch: it takes short slices closer together or further apart, and
// joins each to the last where the two waves match best. Feed it as the sound arrives. The server's sound is always at
// normal speed, so changing the speed costs nothing.
function speechStretcher(rate, sampleRate) {
  const size = ms => Math.round(sampleRate * ms / 1000);
  const slice = size(60), join = size(12), seek = size(15), step = Math.max(1, Math.round(sampleRate / 12000));
  let held = new Float32Array(0);
  let tail = null; // the end of the last slice, waiting to be blended into the next
  let skip = 0; // how far on the next slice starts, with the fraction

  const bestPlace = from => {
    let best = 0, bestScore = -Infinity;
    for (let at = 0; at <= seek; at += step) {
      let same = 0, power = 1e-6;
      for (let i = 0; i < join; i += step) {
        const x = held[from + at + i];
        same += x * tail[i];
        power += x * x;
      }
      const score = same / Math.sqrt(power);
      if (score > bestScore) { bestScore = score; best = at; }
    }
    return from + best;
  };
  const blend = (at, out) => {
    for (let i = 0; i < join; i++) out[i] = tail[i] * (1 - i / join) + held[at + i] * (i / join);
  };

  return (samples, last = false) => {
    if (rate === 1) return samples;
    const all = new Float32Array(held.length + samples.length);
    all.set(held);
    all.set(samples, held.length);
    held = all;
    const pieces = [];
    let from = Math.floor(skip);
    while (held.length >= from + seek + slice) {
      const at = tail ? bestPlace(from) : from;
      const out = held.slice(at, at + slice - join);
      if (tail) blend(at, out);
      pieces.push(out);
      tail = held.slice(at + slice - join, at + slice);
      skip += rate * (slice - join);
      from = Math.floor(skip);
    }
    if (last) {
      if (tail && held.length >= from + join) {
        const out = held.slice(from);
        blend(from, out);
        pieces.push(out);
      } else if (tail) pieces.push(tail);
      else pieces.push(held.slice(Math.min(from, held.length)));
    }
    const drop = Math.min(from, held.length);
    held = held.slice(drop);
    skip -= drop;
    const joined = new Float32Array(pieces.reduce((n, p) => n + p.length, 0));
    let to = 0;
    pieces.forEach(p => { joined.set(p, to); to += p.length; });
    return joined;
  };
}

/* ---- Playing it ---- */

function queueVoice(reading, samples, sampleRate) {
  if (!samples.length) return;
  const buffer = ambience.ctx.createBuffer(1, samples.length, sampleRate);
  buffer.copyToChannel(samples, 0);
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
  const stretch = speechStretcher(reading.rate, VOICE_RATE);
  for (;;) {
    while (!part.pieces.length && !part.done) await new Promise(wake => { part.wake = wake; });
    if (reading !== aiReading) return;
    waiting.push(...part.pieces.splice(0));
    if (part.error) throw part.error;
    if (part.kind.startsWith("audio/mpeg")) {
      if (!part.done) continue;
      const sound = await ambience.ctx.decodeAudioData(joinBytes(waiting).buffer);
      if (reading === aiReading) queueVoice(reading, speechStretcher(reading.rate, sound.sampleRate)(sound.getChannelData(0), true), sound.sampleRate);
      return;
    }
    const have = waiting.reduce((n, p) => n + p.length, 0);
    // A little in hand to start with, then bigger pieces, so there are few joins
    if (!part.done && have < VOICE_RATE * 2 * (first ? 0.5 : 1)) continue;
    const bytes = joinBytes(waiting);
    const whole = bytes.length - bytes.length % 2;
    const last = part.done && !part.pieces.length;
    queueVoice(reading, stretch(pcmSamples(bytes.subarray(0, whole)), last), VOICE_RATE);
    waiting = whole < bytes.length ? [bytes.slice(whole)] : [];
    first = false;
    if (last) return;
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
async function startAiReading(steps, rest, btnEl, msgId = "", rate = speechRate()) {
  stopSpeech();
  if (voiceListening) return showToast("Turn the microphone off first, then tap Read.");
  if (!openAudio()) return;
  const reading = aiReading = { msgId, rate, abort: new AbortController(), sources: new Set(), out: ambience.ctx.createGain(), end: 0, playing: false };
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
  const how = who ? voiceFor(npc?.name || who, npc?.voice || {}) : { voice: narratorVoice(), pitch: 1, rate: speechRate() };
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
  return startAiReading([{ path }], () => [], btnEl, "", speechRate(chosenSpeed()));
}

/* ---- Whose voice is whose ---- */

// The server keeps each person's voice, so it's the same on every device. Any player can change anyone's.
const voicesShown = {}; // "npc:zodge" and what the server said, so a sheet that's drawn again doesn't flicker
let voiceChoices = null;

const voicePath = (kind, id, tail = "") => campaignPath(`/voices/${kind}/${encodeURIComponent(id)}${tail}${viewerQuery()}`);
const voiceBox = (kind, id) => [...document.querySelectorAll(".voice-box")].find(el => el.dataset.kind === kind && el.dataset.who === id);

function aiVoiceHtml(kind, id, more = "") {
  const who = `data-kind="${kind}" data-who="${escapeHtml(id)}"`;
  return `
    <div class="sheet-section voice-box" ${who}>
      <div class="row-wrap between">
        <h4 style="border:none; padding:0;">Voice</h4>
        <div class="row-wrap">
          <button class="xs" ${who} onclick="changeVoice(this)">🎭 Try another</button>
          <button class="xs" ${who} onclick="testAiVoice(this.dataset.kind, this.dataset.who, this)">🔊 Test</button>
        </div>
      </div>
      <div class="voice-about">Finding their voice...</div>
      <div class="field"><label>Change it to<select ${who} onchange="changeVoice(this, this.value)" disabled><option>...</option></select></label></div>
      ${more}
      <div class="meta-line" style="white-space:normal;">The same for everyone. It only changes if a player changes it here.</div>
    </div>`;
}

const heroVoiceHtml = c => aiVoicesOn() && !tvMode ? aiVoiceHtml("hero", c.char_id) : "";

function drawVoice(kind, id, shown) {
  const box = voiceBox(kind, id);
  if (!box) return;
  box.querySelector(".voice-about").textContent = shown.about;
  const sel = box.querySelector("select");
  if (!voiceChoices || document.activeElement === sel) return;
  const accents = [...new Set(voiceChoices.map(v => v.accent))];
  sel.innerHTML = accents.map(accent => `<optgroup label="${escapeHtml(accent)}">${voiceChoices.filter(v => v.accent === accent).map(v =>
    `<option value="${escapeHtml(v.id)}">${escapeHtml(v.about)}</option>`).join("")}</optgroup>`).join("");
  sel.value = shown.voice;
  sel.disabled = false;
}

// Called whenever a sheet or dossier is drawn
async function fillVoice(kind, id) {
  if (!voiceBox(kind, id)) return;
  const viewer = getActiveSpeaker();
  const key = `${config.campaignId}:${viewer}:${kind}:${id}`;
  const left = watchCampaign();
  const old = voicesShown[key];
  if (old) drawVoice(kind, id, old);
  if (old && voiceChoices && old.sync === lastSyncVersion) return;
  const sync = lastSyncVersion;
  try {
    const [shown, all] = await Promise.all([apiFetch(voicePath(kind, id)), voiceChoices ? null : apiFetch("/voices")]);
    if (all) voiceChoices = all.voices;
    voicesShown[key] = { ...shown, sync };
    if (!left() && viewer === getActiveSpeaker()) drawVoice(kind, id, shown);
  } catch (e) {
    const box = !old && !left() && voiceBox(kind, id);
    if (box) box.querySelector(".voice-about").textContent = `Their voice couldn't be loaded: ${e.message}`;
  }
}

async function changeVoice(el, voice = "") {
  const { kind, who } = el.dataset;
  if (!openAudio()) return; // while it still counts as a tap
  const left = watchCampaign();
  const viewer = getActiveSpeaker();
  el.disabled = true;
  try {
    const shown = await apiFetch(voicePath(kind, who), "PUT", { voice });
    if (left() || viewer !== getActiveSpeaker()) return;
    voicesShown[`${config.campaignId}:${viewer}:${kind}:${who}`] = { ...shown, sync: -1 };
    el.blur();
    drawVoice(kind, who, shown);
    testAiVoice(kind, who);
  } catch (e) {
    showToast(`Couldn't change the voice: ${e.message}`, 4000);
    if (!left()) fillVoice(kind, who);
  } finally {
    el.disabled = false;
  }
}

function testAiVoice(kind, id, btnEl) {
  if (btnEl && activeSpeakBtn === btnEl) return stopSpeech();
  const person = kind === "hero" ? findChar(id) : findNpc(id);
  if (!person) return;
  return startAiReading([{ path: voicePath(kind, id, "/sample") }], () => deviceParts(person.name, `I am ${person.name}. Choose your next words with care.`));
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
