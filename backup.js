/* --------------------------------------------------------------------------
   Backups: saving a campaign to its Google Drive folder, and starting a new
   campaign from one. A restore never changes the campaign it came from.
   Loads after app.js and uses its helpers.
-------------------------------------------------------------------------- */

// "26-12-2026 15-30-00". The seconds stop two backups sharing a name.
function backupStamp() {
  return `${chronicleStamp()}-${String(new Date().getSeconds()).padStart(2, "0")}`;
}

// "26-12-2026 15-30-00" as "26/12/2026 at 15:30"
function backupDate(stamp) {
  const [day, clock] = stamp.split(" ");
  return `${day.replace(/-/g, "/")} at ${clock.slice(0, 5).replace("-", ":")}`;
}

function openBackup() {
  const camp = openCampaign();
  if (!camp) return;
  closeSettings();
  openTablePopup("💾 Back up", { kind: "backup" }, `
    <div>Save a dated copy of <strong>${escapeHtml(camp.name)}</strong> in its Google Drive folder, under Backups.</div>
    <ul class="rule-list">
      <li><strong>Heroes:</strong> each one's sheet as a text file you can read and copy from, with their portrait and original PDF if there is one.</li>
      <li><strong>Full backup:</strong> the whole campaign in one file, for starting it again. It holds the DM's secrets and everyone's whispers. It's zipped so nobody reads it by accident, so don't unzip it.</li>
    </ul>
    <div class="popup-note">End &amp; Archive makes one of these by itself. Older backups are always kept.</div>
    <button class="gold" onclick="submitBackup()">Back up now</button>
  `);
}

function backupProblemsHtml(problems) {
  return problems.length
    ? `<div class="popup-note">⚠ Some of it wasn't saved:</div><ul class="rule-list">${problems.map(p => `<li>${escapeHtml(p)}</li>`).join("")}</ul>` : "";
}

function submitBackup() {
  return runCampaignAction(async () => {
    const popup = tablePopup;
    setTablePopupBody(`<div role="status">Saving to Google Drive. This can take a minute, so keep the app open.</div>`);
    let html;
    let done;
    try {
      const res = await apiFetch(campaignPath("/backup"), "POST", { made_at: backupStamp() });
      done = res.ok ? "Backed up to Google Drive." : "The backup is missing something. Try it again.";
      html = `
        <div><strong>${res.full_backup ? "✓ Full backup saved and checked." : "⚠ The full backup wasn't saved."}</strong></div>
        <div>${res.heroes_saved} hero${res.heroes_saved === 1 ? "" : "es"} saved as text files.</div>
        ${backupProblemsHtml(res.problems)}
        <div class="popup-note">In Google Drive: ${escapeHtml(res.folder)}</div>
        ${res.ok ? "" : `<button class="gold" onclick="submitBackup()">Try again</button>`}
        <button onclick="closeTablePopup()">Close</button>`;
    } catch (e) {
      done = `Backup failed: ${e.message}`;
      html = `<div>Couldn't back up: ${escapeHtml(e.message)}</div><button class="gold" onclick="submitBackup()">Try again</button>`;
    }
    if (tablePopup === popup) setTablePopupBody(html);
    else showToast(done, 6000);
  });
}

/* ---- A new campaign from a backup ---- */

async function openRestoreBackup() {
  closeSettings();
  openTablePopup("↩ Start from a backup", { kind: "restore-backup", keepOpen: true }, `<div role="status">Looking in Google Drive...</div>`);
  const popup = tablePopup;
  let found = [];
  let note = "";
  try {
    const res = await apiFetch("/backups");
    found = res.campaigns;
    if (res.unread) note = `${res.unread} campaign${res.unread === 1 ? "'s backups" : "s' backups"} couldn't be read. Close this and try again if yours is missing.`;
  } catch (e) {
    note = `Google Drive couldn't be searched: ${e.message}`;
  }
  if (tablePopup !== popup) return;
  popup.found = found;
  setTablePopupBody(`
    <div>This makes a <strong>new</strong> campaign that carries on from the backup. The old one isn't changed.</div>
    ${note ? `<div class="popup-note">⚠ ${escapeHtml(note)}</div>` : ""}
    ${found.length ? `
      <div class="field"><label for="restoreCampaign">Campaign</label>
        <select id="restoreCampaign" onchange="showCampaignBackups()">${found.map((c, i) => `<option value="${i}">${escapeHtml(c.name)}</option>`).join("")}</select></div>
      <div class="field"><label for="restoreBackup">Backup, newest first</label><select id="restoreBackup"></select></div>`
      : note ? "" : `<div>There are no backups in Google Drive yet. Make one with Back up in Settings.</div>`}
    <div class="field"><label for="restoreName">Name for the new campaign</label><input id="restoreName" maxlength="80" autocomplete="off" /></div>
    ${found.length ? `<button class="gold" onclick="submitRestore()">Start this campaign</button>` : ""}
    <div class="popup-note">Friends need a new invite for it, from People and invites. Anything played after the backup was made won't be there.</div>
    <button onclick="document.getElementById('restoreFile').click()">Use a backup file from this device</button>
    <input id="restoreFile" type="file" accept=".gz,application/gzip" hidden onchange="submitRestoreFile(this)" />
  `);
  if (found.length) showCampaignBackups();
}

function showCampaignBackups() {
  const camp = tablePopup.found[Number(document.getElementById("restoreCampaign").value)];
  document.getElementById("restoreBackup").innerHTML = camp.backups.map(b => `<option value="${escapeHtml(b.file_id)}">${backupDate(b.made_at)}</option>`).join("");
  document.getElementById("restoreName").value = camp.new_name;
}

function submitRestore() {
  return finishRestore(() => apiFetch("/backups/restore", "POST", { file_id: fieldValue("restoreBackup"), name: fieldValue("restoreName") }));
}

function submitRestoreFile(input) {
  const file = input.files[0];
  input.value = ""; // so the same file can be chosen again
  if (!file) return;
  // The name on show belongs to a backup in Drive, so only send one that's been typed
  const typed = fieldValue("restoreName");
  const name = (tablePopup.found || []).some(c => c.new_name === typed) ? "" : typed;
  return finishRestore(() => sendFile(`/backups/restore-file?name=${encodeURIComponent(name)}`, file, "application/gzip"));
}

function finishRestore(send) {
  return runCampaignAction(async () => {
    showToast("Building the new campaign. Keep the app open...", 60000);
    const res = await send();
    closeTablePopup();
    await switchCampaign(res.campaign_id, res.drive_subpath);
    showToast(`"${res.name}" is open, in Session ${res.current_session}${res.made_at ? `, as it was on ${backupDate(res.made_at)}` : ""}.`, 8000);
  });
}

/* ---- The PDF a hero was imported from ---- */

async function sendFile(path, file, type) {
  const res = await fetch(`${config.apiUrl}${path}`, { method: "POST", headers: { "Content-Type": type, ...authHeaders() }, body: file });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.detail || `HTTP ${res.status}`);
  return data;
}

// Runs in the background after an import. A failure never affects the saved hero.
async function keepSheetPdf(charId, name, file) {
  const campaignId = config.campaignId;
  try {
    await sendFile(charPath(charId, "/sheet-pdf"), file, "application/pdf");
    if (config.campaignId !== campaignId) return;
    await refreshState(true);
    showToast(`${name}'s PDF is saved in Google Drive.`);
  } catch (e) {
    if (config.campaignId === campaignId) showToast(`${name}'s PDF wasn't kept in Google Drive: ${e.message} Try Keep Original PDF on their sheet.`, 8000);
  }
}

function uploadSheetPdf(input) {
  const file = input.files[0];
  input.value = ""; // so the same file can be chosen again
  if (!file) return;
  showToast("Saving the PDF...", 8000);
  keepSheetPdf(input.dataset.char, input.dataset.name, file);
}
