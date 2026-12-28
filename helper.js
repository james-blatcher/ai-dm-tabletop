/* ==========================================================================
   Stage 20: the Helper, for new players. Loaded after app.js, and uses its helpers.

   One switch in Settings, off by default and saved on this device, turns on:
   - "Your turn", a strip in fights that ticks off each part of your turn
   - "What now?", prompts for when there's no fight
   The Player guide in Settings is always there.

   What a hero can do comes from the server (`turn` in its /actions route).
   The ticks are only a memory aid on this device. They never stop anything.
   ========================================================================== */

const TURN_STEPS = {
  move: ["🏃", "Move"],
  action: ["⚔", "Action"],
  bonus: ["✨", "Bonus"],
  free: ["💬", "Free"],
  reaction: ["⚡", "Reaction"]
};
const STEP_TITLES = { move: "your move", action: "your action", bonus: "your bonus action", free: "free extras", reaction: "your reaction" };

// The practice adventure always has it on, whatever this device's own choice is
const helperOn = () => prefs.helper || practising();

let startedSteps = []; // sentence starts tapped from the strip, ticked off once they're sent
let lastTicked = null; // what the last message ticked, so Undo can take it back

/* ---- Whose turn it is ---- */

// Null when there's nothing for the strip to show
function helperFight() {
  const combat = currentState?.combat;
  if (!helperOn() || tvMode || currentState?.campaign?.archived || !combat?.active || !combat.combatants?.length) return null;
  const list = combat.combatants;
  const now = Math.max(0, Math.min(Number(combat.turn_index) || 0, list.length - 1));
  const chars = (currentState.characters || []).filter(c => canPlay(c.char_id) && (c.name === getActiveSpeaker() || !["ai", "other"].includes(heroControl(c))));
  const isHero = (turn, c) => turn.id === c.char_id || (!findChar(turn.id) && sameName(turn.name, c.name));
  const me = chars.find(c => c.name === getActiveSpeaker()) || null;
  const mine = me ? list.findIndex(t => isHero(t, me)) : -1;
  const round = Number(combat.round) || 1;
  return {
    me, mine, list, now,
    myTurn: mine >= 0 && mine === now,
    wait: mine < 0 ? 0 : (mine - now + list.length) % list.length,
    // The round my latest turn began in. Everything I've used comes back when it changes.
    turnRound: mine >= 0 && now >= mine ? round : round - 1,
    other: chars.find(c => c !== me && isHero(list[now], c)) || null, // someone else this device can play
    key: `${config.campaignId}|${list.map(t => `${t.id}:${t.initiative}`).join()}`
  };
}

/* ---- What's been used, kept on this device ---- */

function readTicks() {
  try {
    return JSON.parse(localStorage.getItem("aidm_turn_ticks")) || {};
  } catch {
    return {};
  }
}

function usedSteps(fight) {
  const saved = readTicks();
  const hero = saved.key === fight.key ? saved.heroes?.[fight.me.char_id] : null;
  return hero?.round === fight.turnRound ? hero.used : {};
}

function tickStep(fight, step, on) {
  const saved = readTicks();
  const heroes = saved.key === fight.key ? saved.heroes || {} : {};
  heroes[fight.me.char_id] = { round: fight.turnRound, used: { ...usedSteps(fight), [step]: on } };
  localStorage.setItem("aidm_turn_ticks", JSON.stringify({ key: fight.key, heroes }));
}

// Called when the DM has answered a message
function helperMessageSent(speaker, message) {
  const fight = helperFight();
  const sent = startedSteps.filter(s => message.includes(s.start));
  startedSteps = startedSteps.filter(s => !sent.includes(s));
  lastTicked = null;
  if (!fight?.me || fight.mine < 0 || !sent.length || fight.me.name !== speaker) return;
  // The DM may have moved on to the next person in the same answer. That mustn't tick anything off a later turn.
  const steps = [...new Set(sent.filter(s => s.key === fight.key && s.round === fight.turnRound && s.hero === fight.me.char_id).map(s => s.step))]
    .filter(step => !usedSteps(fight)[step]);
  steps.forEach(step => tickStep(fight, step, true));
  lastTicked = { hero: fight.me.char_id, round: fight.turnRound, key: fight.key, steps };
  renderHelperBar();
}

function helperTurnUndone() {
  const fight = helperFight();
  if (fight?.me && lastTicked?.key === fight.key && lastTicked.hero === fight.me.char_id && lastTicked.round === fight.turnRound) {
    lastTicked.steps.forEach(step => tickStep(fight, step, false));
  }
  lastTicked = null;
  renderHelperBar();
}

/* ---- The strip ---- */

function refreshHelper() {
  document.getElementById("btnWhatNow").style.display = helperOn() && !currentState?.combat?.active ? "" : "none";
  if (currentState && !currentState.combat?.active) localStorage.removeItem("aidm_turn_ticks");
  renderHelperBar();
}

function renderHelperBar() {
  const bar = document.getElementById("helperBar");
  const fight = helperFight();
  bar.classList.toggle("my-turn", Boolean(fight?.myTurn));
  bar.innerHTML = fight ? helperBarHtml(fight) : "";
}

function helperBarHtml(fight) {
  const { me, mine, myTurn, wait, other, list, now } = fight;
  const swap = other ? `<button class="xs gold" data-name="${escapeHtml(other.name)}" onclick="helperPlayAs(this.dataset.name)">Play ${escapeHtml(charLabel(other))}</button>` : "";
  const line = text => `<div class="helper-line"><span>${text}</span>${swap}</div>`;
  const turnNow = `${escapeHtml(list[now].name)}'s turn.`;
  if (!me) return line(`${turnNow} ${other ? "" : "Pick your hero beside the message box to see your own turn here."}`);
  if (mine < 0) return line(`${turnNow} ${escapeHtml(me.name)} isn't in the turn order.`);

  const used = usedSteps(fight);
  const tile = step => {
    const [icon, label] = TURN_STEPS[step];
    return `<button class="helper-step${used[step] ? " used" : ""}" onclick="openStep('${step}')" aria-label="${label}${used[step] ? ", used" : ""}">
      <span aria-hidden="true">${used[step] ? "✓" : icon}</span>${label}</button>`;
  };
  if (Number(me.hp) <= 0) {
    const { successes = 0, failures = 0 } = me.death_saves || {};
    if (Math.max(successes, failures) >= 3) {
      return line(`${myTurn ? "" : `${turnNow} `}<strong>${escapeHtml(me.name)} is ${failures >= 3 ? "dead" : "stable"}.</strong> ${failures >= 3 ? "Only magic can bring them back." : "No more death saves. Any healing wakes you up."}`)
        + (myTurn ? `<div class="helper-line"><button class="xs" onclick="nextCombatTurn()">End my turn →</button></div>` : "");
    }
    return line(myTurn
      ? `<strong>${escapeHtml(me.name)} is down.</strong> If you aren't stable, roll a death save: 1x D20, and 10 or more is a success. Any healing wakes you up.`
      : `${turnNow} ${escapeHtml(me.name)} is down. Any healing wakes you up.`)
      + (myTurn ? `<div class="helper-line"><button class="xs gold" onclick="useAction('I make a death saving throw.')">Death save</button>
        <button class="xs" onclick="nextCombatTurn()">End my turn →</button></div>` : "");
  }
  if (!myTurn) {
    return `<div class="helper-line"><span>${turnNow} ${wait === 1 ? "<strong>You're next.</strong>" : `You're in ${wait} turns.`}</span>${swap}${tile("reaction")}</div>`;
  }
  const done = used.move && used.action;
  return `
    <div class="helper-line"><strong>Your turn, ${escapeHtml(me.name)}</strong>
      <button class="xs${done ? " gold" : ""}" onclick="nextCombatTurn()">End my turn →</button></div>
    <div class="helper-steps">${Object.keys(TURN_STEPS).map(tile).join("")}</div>`;
}

function helperPlayAs(name) {
  document.getElementById("speakerSelect").value = name;
  onSpeakerChange();
}

/* ---- One step: what this hero can really do with it ---- */

async function openStep(step) {
  const fight = helperFight();
  if (!fight?.me) return;
  const popup = { kind: "step", step, charId: fight.me.char_id };
  openTablePopup(stepTitle(step), popup, `<div class="popup-note">Reading the character sheet...</div>`);
  try {
    popup.data = await apiFetch(charPath(popup.charId, "/actions"));
    if (tablePopup === popup) renderStep();
  } catch (e) {
    if (tablePopup === popup) setTablePopupBody(`<div class="popup-note">Couldn't load this: ${escapeHtml(e.message)}</div>`);
  }
}

function stepTitle(step) {
  const title = STEP_TITLES[step];
  return `${TURN_STEPS[step][0]} ${title[0].toUpperCase()}${title.slice(1)}`;
}

function renderStep() {
  const { step, data, charId } = tablePopup;
  const fight = helperFight();
  if (fight?.me?.char_id !== charId || !data.turn) return closeTablePopup(); // the fight ended, or the hero changed
  const used = usedSteps(fight)[step];
  const { tip, groups } = data.turn[step];
  setTablePopupBody(`
    ${data.warnings.map(w => `<div class="popup-warning">${escapeHtml(w)}</div>`).join("")}
    ${used ? `<div class="popup-warning helper-used">✓ You've used this ${step === "reaction" ? "this round" : "this turn"}.</div>` : ""}
    <div>${escapeHtml(tip)}</div>
    <button onclick="setStepUsed(${!used})">${used ? "I haven't used it yet" : "✓ Tick it off"}</button>
    ${groups.length ? `<div class="popup-note">Or tap one to start your message. It's ticked off when you send it.</div>` : ""}
    ${actionGroupsHtml(groups, charId, "useStep")}`);
}

function setStepUsed(on) {
  const fight = helperFight();
  const step = tablePopup.step;
  closeTablePopup();
  if (!fight?.me) return;
  tickStep(fight, step, on);
  renderHelperBar();
}

function useStep(start) {
  const fight = helperFight();
  const step = tablePopup.step;
  if (fight?.me) startedSteps.push({ start: start.trim(), step, key: fight.key, round: fight.turnRound, hero: fight.me.char_id });
  useAction(start);
}

/* ---- What now? Prompts for when there's no fight ---- */

const WHAT_NOW = [
  ["Ask the DM", "", [
    ["Where are we?", "And how far is everything?", "Where are we, and how far is it to the places we know about? "],
    ["What can I see, hear and smell?", "Near and far.", "What can I see, hear and smell, near and far? "],
    ["What time is it?", "Light, dark and weather.", "What time of day is it, what's the weather like, and when does it get light or dark? "],
    ["Who's here?", "And what are they doing?", "Who else is here, and what are they doing? "]
  ]],
  ["Decide together", "Talk it over at the table, then tell the DM.", [
    ["What's our plan?", "What you want, and how you'll get it.", "Our plan is to "],
    ["Who does what?", "Don't wait to be asked.", "We split the jobs up like this: "],
    ["What's our marching order?", "Who's first, and who's last and looking back?", "Our marching order is: first "],
    ["Who's holding the torch?", "A torch lights 20 ft brightly, and 20 ft more dimly.", "The one holding the light is "],
    ["Who has the map and supplies?", "Food, water, rope and spare torches.", "The one looking after the map and supplies is "],
    ["What if we meet someone?", "Stop them, hide or talk?", "If we see someone, we will "]
  ]],
  ["Just you", "", [
    ["Is my weapon drawn?", "And what's in your other hand?", "In my hands I have "],
    ["What am I wearing?", "Armour, cloak, disguise?", "I'm wearing "],
    ["I try something", "If it might fail, the DM asks for a roll. High is good.", "I try to "],
    ["I talk to someone", "Say it in your hero's voice, if you like.", "I say to "]
  ]]
];

function openWhatNow() {
  openTablePopup("💡 What now?", { kind: "what-now" }, `
    <div class="popup-note">Tap one to start your message. Change it however you like, then send it.</div>
    ${actionGroupsHtml(WHAT_NOW.map(([title, note, prompts]) =>
      ({ title, note, options: prompts.map(([label, detail, prompt]) => ({ label, detail, prompt })) })), "", "useAction")}
    <button onclick="openGuide('before')">📘 Player guide</button>`);
}

/* ---- The Player guide, always in Settings. Three short screens. ---- */

const GUIDE = {
  before: ["Before you play", [
    ["Your character", ["Personality: how you behave, and why. Make it your own.", "Hit points (HP): how much hurt you can take.",
      "Armour Class (AC): what an enemy has to roll to hit you.", "Speed: 30 ft is 6 squares."]],
    ["Rolling dice", ["Roll 1x D20 and add your number. High is always good.", "Easy is 10, medium is 15, hard is 20. Equal is enough.",
      "You add your ability, and your proficiency if you're trained in it.", "Advantage: roll 2x D20 and keep the higher. Disadvantage: keep the lower."]],
    ["Your weapons", ["To hit: 1x D20 + Strength or Dexterity + proficiency.", "Damage: the weapon's dice + Strength or Dexterity. No proficiency.",
      "Melee usually uses Strength, ranged uses Dexterity, and finesse weapons use either."]],
    ["Your spells", ["Cantrips are free. Other spells use up a spell slot.", "Tap a spell on your sheet to see what it does.",
      "You can only concentrate on one spell at a time."]],
    ["Out of a fight", ["Ask the DM what you see, hear and smell.", "Decide who's first, who's last and who holds the light.",
      "Keep an eye on your HP, spell slots, gold and torches."]]
  ]],
  combat: ["Combat", [
    ["It starts", ["Everyone rolls initiative: 1x D20 + Dexterity. Highest goes first.",
      "If you're surprised, you can't move or act on your first turn, or react until it ends."]],
    ["Your turn", ["Move, and take 1 action. You can move before, after, or a bit of both.",
      "A bonus action only if a spell, class or weapon gives you one.", "Talking is free, and so is one easy thing, such as drawing a weapon."]],
    ["Your action: choose one", ["Attack, or cast a spell.", "Dash: move your speed again.", "Disengage: move away safely.",
      "Dodge: attacks against you have disadvantage.", "Help: give a friend advantage.", "Hide: a Stealth check, if there's somewhere to hide.",
      "Ready: \"If X happens, I do Y.\" It uses your reaction.", "Search, use an object, or steady a dying friend."]],
    ["Your reaction: one a round", ["Usually an opportunity attack, when an enemy moves out of your reach.", "It works the other way too: Disengage before you walk away."]],
    ["Hitting", ["Equal or beat their AC to hit.", "A 20 is a critical hit: roll all the damage dice twice. A 1 always misses.",
      "Shooting with an enemy within 5 ft gives you disadvantage."]],
    ["At 0 HP", ["You fall unconscious. At the start of each turn, roll 1x D20: 10 or more is a success.",
      "3 successes and you're stable. 3 failures and you die.", "A 20 gets you up with 1 HP. A 1 counts as two failures.", "Any healing wakes you up."]]
  ]],
  resting: ["Resting", [
    ["Short rest: 1 hour or more", ["Roll your Hit Dice to get HP back. Add your Constitution to each one.", "You have one Hit Die for each level. Each is used up until a long rest.",
      "Warlocks get their spell slots back."]],
    ["Long rest: 8 hours", ["You get back all your HP, all your spell slots, and half your Hit Dice.", "If your class prepares spells, you can change them.",
      "An hour or more of fighting or walking breaks it, and you start again.", "Only one every 24 hours."]],
    ["In this app", ["Open your hero on the Party tab and tap Short Rest or Long Rest. The app does the sums."]],
    ["Before you sleep", ["Is it safe here? Who keeps watch, and when?", "Tell the DM where and how you're resting."]]
  ]]
};

function openGuide(page) {
  closeSettings();
  const [title, sections] = GUIDE[page];
  openTablePopup(`📘 ${title}`, { kind: "guide" }, `
    <div class="subtab-bar">${Object.entries(GUIDE).map(([key, [label]]) =>
      `<button class="${key === page ? "active" : ""}" aria-pressed="${key === page}" onclick="openGuide('${key}')">${label}</button>`).join("")}</div>
    ${sections.map(([heading, lines]) => `
      <div class="popup-section"><h4>${escapeHtml(heading)}</h4>
        <ul class="rule-list">${lines.map(l => `<li>${escapeHtml(l)}</li>`).join("")}</ul></div>`).join("")}`);
}
