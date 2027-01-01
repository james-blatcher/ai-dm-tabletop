# AI Dungeon Master: frontend

The web page for a private D&D 5e app where Gemini plays the Dungeon Master. This repository is the frontend, published by GitHub Pages. The backend is a separate private repository, `james-niall-ai-dnd`.

## Read first

James keeps the project's reference files in Google Drive, at the top level of the folder "Dungeons and Dragons AI":

1. `AI_DM_Project_Intro.md`: what the project is and who it's for
2. `AI_DM_Project_Structure.md`: how every part is built and connected
3. `AI_DM_Upgrade_Stages.md`: what's done, in progress and planned

If you have Google Drive access, find them by name and read them before planning or changing anything. Their links change when they're updated, so don't save links to them. If you can't reach Drive, say so and work from this file and the code.

If those files disagree with the code, trust the code and tell James.

When your work changes the structure or finishes a stage, update the matching Drive file, or give James the exact text to add.

Never open or repeat any file there that holds a password or key.

## This repository

- `index.html` is the layout, `styles.css` the look, `app.js` all the behaviour. `manifest.json` and `icon-512.png` make it installable.
- `extractor.js` is the Book Extractor and the Book Maps pop-up. It loads after `app.js` and uses its helpers.
- `helper.js` is the Helper for new players: the "Your turn" strip in fights, the "What now?" button and the Player guide. It loads after `app.js`.
- `tour.js` is the guided tour: it opens once on a new device, and again from Settings. It loads after `helper.js`.
- `practice.js` is the practice adventure: picking a ready-made hero, the bar along the top, and the way out. It loads before `account.js`.
- `party.js` is the heroes the AI plays: the switch, "How they fight", and the bar above the message box for taking one over and handing them back. It loads before `account.js`.
- `heroes.js` is bringing heroes from other campaigns in at level 1, from the new campaign form and Add Character. It loads before `account.js`.
- `backup.js` is backing up a campaign to Google Drive, starting a new one from a backup, and keeping the PDF a hero was imported from. It loads before `account.js`.
- `defeat.js` is the red pop-up and bar when every hero is at 0 HP, and going back to the start of the session. It loads before `account.js`.
- `walk.js` is walking a hero, or the whole party behind a leader, by tapping the grid, and what shows when something stops them. It loads before `account.js`.
- `account.js` is signing in with Google, joining by invite, picking a hero, and the admin's People and invites page. It loads last.
- `narrator.js` is the AI narrator and NPC voices: fetching each part's sound, playing it, and its settings. It loads straight after `app.js`.
- `sounds/` holds the sound effects. `CREDITS.md` there says where each came from.
- `vendor/` holds two free libraries, copied in unchanged: pdf.js 4.10.38 (legacy build) draws PDF pages, and pdf-lib 1.17.1 splits them. They only load when the extractor runs.
- Plain HTML, CSS and JavaScript. There is no build step, package manager or test suite.
- `main` is the live site. Merging publishes it.

## Rules

- **This repository is public.** Never add PINs, keys, passwords, email addresses, Drive links or ids, or personal details.
- The server decides what each person may do. Here, give anything only admins can use the class `admin-only`, and check `canPlay(charId)` before offering a button that changes a hero. Use `connected()` and `authHeaders()`, never the PIN directly.
- Signing in must work when an iPhone's Home Screen app and Safari don't share storage. That's why the page Google returns to can show a code to type into the app. Don't use a Google pop-up.
- When `styles.css`, `app.js`, `extractor.js`, `helper.js`, `tour.js`, `practice.js`, `party.js`, `backup.js`, `heroes.js`, `narrator.js`, `defeat.js`, `walk.js` or `account.js` changes, raise its `?v=` number in `index.html`. Never rename the files.
- Before committing, run `node --check` on `app.js`, `extractor.js`, `helper.js`, `tour.js`, `practice.js`, `party.js`, `backup.js`, `heroes.js`, `narrator.js`, `defeat.js`, `walk.js` and `account.js`, and check the file wasn't cut short. A truncated upload has broken the live site before.
- Every pop-up must respect iPhone safe areas. Check phone and desktop widths.
- New pop-ups should use the shared one: `openTablePopup(title, details, html)`. Its Close button stays in view, and sync never wipes a form in it.
- Anything that deletes or resets asks for the name to be typed (`confirmFieldHtml`), and says what is kept.
- The chronicle is built in the browser. Its styles are in `CHRONICLE_CSS`, apart from the app's, because the saved file has to stand alone. The server turns it into a PDF and saves that to Drive. `window.print()` can't be relied on in the Home Screen app on an iPhone, so phones share the PDF instead.
- Put names and other text from the DM in `data-` attributes, not inside `onclick` code. An apostrophe would break it.
- Pass the active speaker as `viewer` when loading state or using shops and loot, or whispered ones stay hidden.
- Anything slow must check, when its answer arrives, that the same campaign is still open: take `const left = watchCampaign()` first and stop if `left()`. If it could be private, check the speaker hasn't changed too.
- Build a campaign's addresses with `campaignPath(...)`. The server decides its Drive folder, and `driveFolder` is only for showing it.
- Add `viewerQuery()` to any request for an NPC, picture or contract, and clear private items in `onSpeakerChange`.
- Rolls the DM asks for arrive as `roll_requests` and open one pop-up at a time (`askForRolls`). The server does the sum and writes the message, so send results with `sendRollResults`, never as typed chat. A roll's pop-up comes back until it's answered or the player presses Close (`dismissTablePopup`), so close pop-ups in code with `closeTablePopup`.
- `heroControl(c)` says who is playing a hero: "" (a player), "ai", "me" or "other". Use `rollsAreMine` before opening a roll or save, so nobody gets the pop-ups of a hero someone else has taken over. Messages sent for the table, not for a hero, must go as `Party`, or they'd take a hero over.
- While a message waits for its answer, Send is Stop (`pressSend`, `stopDm`). A 410 means it was stopped, and `giveWordsBack` puts the words in the box. Pass `keepWords` to `sendChat` for anything a person typed. A whisper only goes back to the hero who wrote it.
- The words on the DM's waiting line come from the server (`dm_step`), which decides what may be shown. Don't make steps up here. `shimmerHtml` is for waits on the AI with no known length; use a real progress bar when the number of steps is known.
- When Google's AI credit runs out, the server sends a 402 saying `OUT_OF_CREDIT`. `showToast` spots those words in any message and shows the short notice instead, with a top-up link for admins only. So show a failure's `e.message` in a toast, and don't reword it.
- A `visual_requests` entry with `arrival` is a new place the party has just reached. It paints by itself on the device that sent the message, unless "Auto-Paint New Places" (`autoPaintPlaces`) is off.
- A `visual_requests` entry with `book_picture` is the adventure book's own picture, ready from the start. It's never painted, so its card says where it's from, and only offers to paint one if a player asked to see it.
- Settings that affect the whole party (automatic painting, NPC voices, the AI voices and narrator) are saved with the campaign as `party_settings`, listed in `PARTY_SETTINGS`. Only admins change them, and `applyPartySettings` copies them into `prefs` on every device. Add a new one there and to `PartySettings` in the backend. What only makes sense on one device stays in `localStorage`: the Helper, live sync, reading aloud by itself, the device's own voice, and volumes.
- Undo's reply has `put_back`: false means only the messages went, so the toast must say to check HP, gold and slots.
- Death saves only show at 0 HP. The server counts them, and tapping a circle sends `death_successes` or `death_failures`.
- A portrait that doesn't load is tried again by `retryPortrait`, less and less often.
- The level-up page's dropdowns come from `choices` in the server's level-up plan. Don't list spells or features in this repository.
- A character sheet PDF is sent whole to the server's `read-pdf` route, which saves nothing. `openImportedCharacter` puts the answer in the manual form for the player to check and save.
- Players' own portraits are made smaller by `shrinkPicture`, then sent with `sendPortrait`. The session's opening is a saved message (`OPENING_ID`), drawn by `appendOpening`.
- ⚔ My actions (`openActions`) shows what the server's `/actions` route returns for the hero picked on this device. Tapping one only starts the message, and never sends it.
- Tapping an attack, spell or item on the sheet (or ⓘ in My actions) opens `openAbout`, which shows what the server's `/describe` route returns. The drawings of each shape are in `SHAPES`, and its names must match `shape` in the backend's `details_2014.json`.
- `?tv=1` turns the page into the shared TV screen. It always asks the server as `Party`. Never give it a way to load as a character, and never let it paint or save anything, apart from the fog (`patchGridFog`), which is the whole table's. The grid tools there are the app's own bars, moved into `tvTools` by `startTv`. Its jump buttons (`jumpTv`) change only that screen, and give way as soon as `tvStamp` changes. Anything new it can show by itself needs its own change in `tvStamp`. Clicking a hero or NPC there opens the app's own sheet or dossier with nothing to change on it: `canPlay` is always false on the TV, so give any new button on them that saves or paints the class `sheet-actions`.
- The names in `SOUND_BLOCKS` must match `SOUNDS` in the backend's `table_engine.py`.
- The names in `EFFECTS` must match `EFFECTS` in the backend's `table_engine.py`, and each needs its file in `sounds/`. Only add recordings that are public domain or free to sell, and list them in `sounds/CREDITS.md`. The server sends each sound's place in the DM's words, never a mark to find.
- Sounds the app makes go through `openAudio`, started by a tap. An effect plays only on the device that was tapped. The AI narrator plays them by itself when it reaches them.
- The AI voices are off by default (`ai_voices` in `PARTY_SETTINGS`), and play only on the device that was tapped. Reading goes through `speakText`, which uses them when the message has its id (`data-msg-id`), so pass `msg_id` in `meta` to `appendMessage`. Whatever fails, the device's own voice must read the rest. Google limits readings to about 100 a day for each model, so never fetch one before it's needed.
- The server keeps each hero's and NPC's voice. `aiVoiceHtml` shows it at the bottom of their sheet or dossier, and any player can change it there, for everyone. The speed (`speech_speed`, four settings in `SPEECH_SPEEDS`) is shared too, and also sets the device's own voice. `speechStretcher` changes the speed without changing the pitch, so never use `playbackRate` for speech.
- A campaign book is opened on the player's own device and sent to the server in parts, because it's too big for the Drive bridge. The app never saves the PDF, so the extractor shows the Drive folder to put it in (`bookFolder`), which must match the one in the backend's `maps_engine.py`. Books never go in a campaign's folder. Several PDFs are a queue of separate books unless someone says they're parts of one, and it must be able to run all night unwatched: one book failing never stops the rest, and `extractTry` waits out lost connections. The AI sometimes finds nothing in a whole batch of pages that has maps in it, so empty pages get a second look in groups of three, and `mapGaps` lists printed map numbers that were passed over. `openTidyBook` renames a book and removes bad pictures by page, without showing what they are. Nothing from a book ever goes in this repository. The players are the ones using it, so names and pictures from the book only show behind a spoilers button.
- The server picks the real miniature for each creature (`model_id` on its token) and says what a model stands in for (`stands_for`). The build guide only shows them.
- `arrivals` on a DM message says who has come into view, their square and miniature. `arrivalsHtml` draws it as "Put on the table". The server only sends it with real models on. `newlySeen` tells whoever uncovers a creature by moving a token.
- `panelPlan` works out how the players' real grids join up under a scene, from the list in the models settings and `real_grids` on the battle grid. It must give the same answer on every device, and never depend on where creatures are, or people would have to rebuild mid-fight. A real grid has its own printed numbers (`panelBounds`), so the guide gives its square as well as the app's.
- Rules text comes from the server. Don't copy rulebook pages into this repository.
- `nextCombatTurn` ends the turn that's showing, then `letDmPlay` asks the DM to play on if the next turn is a monster's or an AI hero's (`dmPlaysNow`). Send the round and turn that were showing, so two people pressing it only move it on once.
- Use `heroOfToken(token)` to find the hero a grid token stands for, never the token's id by itself. Their HP comes from their sheet (`healthOf`), not the token.
- Grid squares are named like `X3 Y-2`, to match the real grids: `X0 Y0` is the centre, X rises to the right and Y rises upwards. Use `squareName` and `parseCoord`, and never count from the top left in anything a player sees.
- Walls and doors on a grid copied from the book are lines, not squares: `edges` on the grid. `gridLines` works out every line anyone has seen, with one wherever floor meets `solid` rock, and `lineStrokes` turns them into strokes for the Grid tab, the TV, the small pictures and the saved one. Admins are sent the whole grid, so never draw `edges` without it.
- `cuts` on the grid are squares with one corner cut off by a slanting wall. `cutSquares` and `cutPoints` give the shape, and `gridLines` draws the slanting wall in place of the two sides of that corner. They count as whole squares.
- `posts` on the grid are masts and pillars standing where four squares meet. `cornerPosts` finds them, and they're drawn over the corner wherever `gridLines` are. Creatures can stand in all four squares.
- Something standing in water has `in_water` on its terrain, so the square still shows as water.
- "Book map" on the Grid tab shows the book's own picture under the grid (`fetchBookMap`, `bookView`), on maps whose players' copy is in Drive. The server sends only the squares out of the fog, as one picture, and what the book has on them. Whatever differs from that now is drawn on top, so a new way of changing the grid needs no change here unless it's kept somewhere new. Anything drawn on a grid takes `under` from `bookView`, which is null for the plain grid. The switch is for each device, and a failure just leaves the plain grid.
- Those grids can be a whole dungeon, so `shownPart` cuts them down to what's been explored before drawing. Square names don't change. The build guide uses the whole grid, or the real grids would move.
- `makeGrids` in `extractor.js` turns a book's maps into battle grids, one server step at a time, through the same queue as the extractor. It costs AI credit, so say so before it starts. Name pages, never places. `askCompareGrid` warns about spoilers before a map is shown beside its grid. Improve shows for a grid the server calls `improvable`, and goes through the same queue.
- Claude makes the books' battle grids by hand now, as files in Drive. "Load grids from Google Drive" in `openBookGrids` puts them in (`loadGrids`), at no AI cost. An import never makes grids, and the app's own way is folded away under "Have the app make them instead". A `railing` line stops movement but not sight.
- "Make all" runs on the server (`askGridJob`), so the app can be minimised. The pop-up only shows how it's getting on, and Stop conversion keeps what's done. James wants nothing else to run that way for now. One map, or Improve, still goes through the queue on the device.
- Squares under the fog show a `?`, on the Grid tab, the TV and the saved picture, because players took plain black for walls. `gridKeyHtml` explains it under the grid. Never hint at what's there.
- `grid_areas` in the state is the explored squares of each area the DM names, such as D7. `areaMarks` outlines them faintly, with no line where an area carries on under the fog. The server decides what's in it.
- The tour points at things by id and by `data-view` or `data-side` (`TOUR` in `tour.js`). If one of those moves or changes what it does, change its step too. A pop-up that opens by itself must check `tourHolds()` first.
- A practice is a campaign whose id starts "practice-" (`practising()`). Give anything that paints, saves to Drive or makes no sense there the class `not-practice`: the server refuses it anyway. Opening any other campaign must go through `leaveOldCampaign`, which has the server delete the practice (`forgetPractice`). The words in the bar come from `campaign.practice`, which the server works out.
- Physical dice are the default. The Helper is off by default and saved on each device. Its ticks are only a memory aid, and the options in each step come from `turn` in the server's `/actions` route.
- Move heroes with `walkTo`, never by patching a token's square. The server walks them and may stop them (`stopped`). Show its words as they are, and never guess at a reason: they're written to give nothing away. `grid_stops` are the heroes waiting for the DM, and the device that moved them asks the DM by itself (`askDmWhenFree`), once per stop.
- Show dates as DD/MM/YYYY.

## Working with James

- Stages are split into Part A (backend) and Part B (frontend). If both change, publish the backend first unless the change needs the other order.
- Don't leave pull requests for James to merge. He has asked for changes to go straight to `main` once they've been checked.
- `main` is live, so test first, then tell James what changed and what you couldn't test.
- Give complete files if James asks to paste code by hand.
