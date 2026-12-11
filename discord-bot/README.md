# Capital cave attendance bot (screenshots → OCR → Review → Save)

Members can log a cave boss kill by posting **screenshots** in
`#cave-attendance` instead of typing the names:

1. Post one or more battle screenshots (up to 10) with the **boss name** in
   the message, e.g. `Frenzied Tigdal` or
   `Boss: Hotura` / `Time of Death: 8:35pm`. A date (`11/28`) is optional;
   without one, the date the post was made (PH time) is used.
2. This bot, running on a PC, reads the **blue (party), green (guild) and
   light-green (alliance)** nameplates with free local OCR and replies with a
   **Review**. Nothing is saved yet.
   - names it is sure of are ticked,
   - "not sure" guesses are unticked, showing what the screenshot read,
   - **➕ Add a missed member** searches the Members list (name or alias).
3. **Save** logs the ticked members as a cave session (it shows on the
   Caves page like a typed-list post), and the Review turns into the
   "✅ Logged Successfully" record. **Cancel** drops it. Only the poster or a
   Discord admin (Manage Messages / Manage Server / Administrator) can press
   them.

The post gets the bot's marks: 🔍 reading · 📝 Review posted · ✅ saved ·
❌ cancelled or unreadable.

## Boss timers from the game's boss list

Post a screenshot of the **in-game boss list** (the rows showing
`Hotura · 31 m left`) with no boss name in the message, or with a word like
`timer` / `spawn`. The bot reads each boss's countdown and sets its next
spawn to match the game (lib/bossListScan.js), then replies with the new
spawn times and marks the post ✅. If the boss's last logged kill is from
the same cycle, it also corrects that boss's respawn interval when it's off
by 2–60 minutes. A screenshot that isn't the boss list goes on to the
attendance reader as before.

Typed-list posts work exactly as before. A post with a typed attendee
list is always left to the website's own sync, even if a screenshot is
attached. Only posts with screenshots and **no** typed names are read
with OCR.

Save, Cancel and ➕ are answered by the website, so they work even while
this PC is off. Only the *reading* needs the PC, and only screenshots posted
**while the bot is running** are read. Older posts, and posts made while
the PC was off, are left alone; post them again to read them. To look back
on start instead, set `CAVE_OCR_CATCH_UP_DAYS` (e.g. `3`) in
`discord-bot/.env`.

The bot watches channel `1494021948915585272` (#cave-attendance).
`DISCORD_CAVE_ATTENDANCE_CHANNEL_ID` overrides it.

## One-time setup

### 1. Discord Developer Portal (Capital's existing bot)

- **Bot** tab → turn on **Message Content Intent** (the bot can't see post
  text or screenshots without it).
- In `#cave-attendance`, the bot needs **View Channel**, **Read Message
  History**, **Send Messages** and **Add Reactions**.
- The app's **Interactions Endpoint URL** must already point at
  `https://<capital site>/api/discord/interactions`. It does if `/growth`
  and the boss-kill Confirm button work.

### 2. The PC

**Easiest:** run `install.bat` at the top of the repo, then `start-all.bat`.
These set up and start the website and this bot together (see the main
README). The steps below run just the bot.

1. Install **Node.js 18+** and **Git**, and clone this repo.
2. Copy `discord-bot\.env.example` to `discord-bot\.env` and fill in
   `DATABASE_URL` and `DISCORD_BOT_TOKEN`. Use the same
   values as the Vercel project's environment variables. If the repo already
   has an `.env.local` with them, you can skip this step. Keep this file
   private: it holds the bot token and the database login.
3. Double-click **`start-bot.bat`**. It pulls the latest code, installs
   packages, starts the bot, and restarts it if it crashes. You should see
   `Logged in as … -- watching channel(s) …`.
4. Optional: **`install-autostart.bat`** starts it (minimized) whenever you
   sign in to Windows. **`remove-autostart.bat`** undoes it.

**Only one PC at a time.** Two running copies would both answer every post.

## Testing the reader without Discord

```
npm run read-names -- path\to\screenshot.png [more.png]
```

This prints every nameplate it read. If `DATABASE_URL` is set (in
`.env.local`), it also prints the sure / not-sure match against the Members
list. Set `ATTENDANCE_OCR_DEBUG=1` to see every text line found.

## How it works (for maintainers)

| File | Role |
| --- | --- |
| `discord-bot/index.js` | Gateway bot: hears new posts, queues them one at a time, catches up on start. |
| `lib/caveOcrScan.js` | PC only: picks which posts to read, downloads, runs OCR, matches members, posts the Review. |
| `lib/attendanceOcr.js` | Nameplate OCR (tesseract.js + sharp), copied from Sovereign. Language data in `ocr-data/`. |
| `lib/rosterMatch.js` | OCR-tolerant name matching, copied from Sovereign. |
| `lib/nameAliases.js` | Hand-kept "what OCR reads → member name" fixes. |
| `lib/lootOcr.js`, `lib/lootMatch.js` | Loot-list OCR and item-name completion, copied from Sovereign (`lib/bosses.js` gives them Capital's boss names). |
| `lib/caveOcrReview.js` | Builds the Review and answers its buttons on the website (no OCR). |
| `lib/caveText.js` | Boss name / date / Time of Death parsing, shared with the typed-list sync. |

The website never loads the OCR code, so tesseract.js and `ocr-data/` stay
out of the Vercel function and don't use Vercel CPU time.

**Loot:** a screenshot of the in-game loot list (Union Storage) can be posted
with the battle screenshots. `lib/lootOcr.js` reads each row's item, boss,
kill time and quantity badge. `buildLootGroups` in `lib/caveOcrScan.js`
completes cut-off names ("al of Advancement" -> Higher Seal of Advancement)
from the item names already on Capital's cave loot and item list. For this
boss's kill, the Review lists the loot, and the loot list's kill time sets
the Date and Time of Death. Save adds one loot record per item with its
total. Items marked ⚠️ are guesses and are saved. Items marked ❓ match no
Capital item and are not saved: add the item on the site, then post again.

Not ported from Sovereign yet: the trainer that learns from fixes, loot
icon learning, Rescan, and the OCR cache.
