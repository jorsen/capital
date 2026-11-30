# Capital Records

Night Crows guild tracker: members, growth rates, loot, cave and boss
attendance, salaries. An Express app (`server.js` / `lib/app.js`) on a Neon
Postgres database, plus a Discord bot that reads attendance screenshots.

## Run it on a Windows PC (live database)

1. Install **Node.js 22+** (https://nodejs.org) and **Git**, then clone this
   repo.
2. Double-click **`Install Capital Records.exe`** (or `install.bat`, which it runs). It installs packages for the website and
   the bot, then asks for:
   - **the passphrase** for the shared settings. Ask the admin; it's
     shared privately, never in this repo. It unlocks `.env.local.enc`, the
     live database URL kept in git encrypted (AES-256). Without the
     passphrase, you paste the `DATABASE_URL` instead.
   - `DISCORD_BOT_TOKEN`: **only on the one PC that runs the bot.** Press
     Enter everywhere else.

   They're saved in `.env.local`, which git ignores. Keep it private. It
   tests both connections, then starts the website and the bot **in the
   background, with no windows**, and opens http://localhost:3000. From then
   on they start by themselves whenever you sign in to Windows, and restart
   by themselves if they crash.

That's all. Afterwards:

| | |
|---|---|
| **Capital Records** shortcut (desktop) | Opens the website, starting it first if needed |
| `logs\website.log`, `logs\bot.log` | What they're doing (there are no windows to watch) |
| `stop-all.bat` | Stops both until the next sign-in, or until the shortcut / `start-all.bat` is used |
| `uninstall.bat` | Stops both and removes the startup and desktop shortcuts |

**The local site uses the live database:** anything you change locally
changes the real data, and other PCs pointed at the same database see it
right away. Run the bot on **one PC only**, or every Discord post gets
answered twice.

To change the settings later, run `node scripts/setup-env.js --reset`.

**Changing the shared settings** (e.g. after resetting the database
password): update your `.env.local`, then run
`node scripts/env-secret.js encrypt` (it asks for a passphrase; a new one is
fine) and commit `.env.local.enc`. **Never commit `.env.local` itself:** the
repo is public.

## Public link (reach the site from anywhere)

The host PC (the one with the bot token) gives the website a public HTTPS
address with a free Cloudflare quick tunnel, so anyone can open it from
their phone or another network while that PC is on. No account or router
setup is needed.

- The address looks like `https://some-random-words.trycloudflare.com` and
  **changes whenever the host restarts**. The current one is always:
  - in the **#cave-attendance channel topic** ("🌐 Website: …"),
  - in the bot's Discord status,
  - in `logs\public-url.txt` on the host.
- It's the same site as `http://localhost:3000`, with the same logins.
- `PUBLIC_TUNNEL=off` in the host's `.env.local` turns it off.
- `cloudflared.exe` is downloaded into `tools\` the first time (not in git).

## Version

The bottom-right corner of every page shows the version and the code commit
the server runs (e.g. `v1.1.0 · 042c53a`; hover for the date). After an
update it shows the new commit, so it's easy to check that a PC is current.

## Updates (automatic)

Every PC keeps itself up to date. A hidden updater checks GitHub every 2
minutes. When new commits are pushed to the branch the PC tracks (normally
`main`), it pulls them, reinstalls packages if they changed, and restarts
the website and the bot. **To update every PC, push to `main`.** Each check
is logged in `logs\update.log`.

- A PC with local code changes (someone editing there) is **not** updated;
  the log says so. Commit or discard the changes and it catches up.
- `AUTO_UPDATE=off` in a PC's `.env.local` turns it off there.
- It needs Git on the PC (install.bat warns if it's missing).

## Scheduled jobs (no Vercel needed)

The bot runs the jobs Vercel Cron and GitHub Actions used to trigger, every
minute, on its own PC:

- **poll-cave-attendance** logs typed attendance lists posted in
  #cave-attendance.
- **poll-boss-kills** restarts boss timers from kills posted in Discord.
  Screenshot posts are skipped here; their kill time comes from the loot
  list when the Review is saved.
- **notify-spawns** ("boss spawning soon" pings) is **off** unless
  `NOTIFY_SPAWNS=on` is in `.env.local` (they had been off since October
  2026).

The jobs call the local website, so the bot's PC runs both (install.bat
does this). Lines appear in `logsot.log` only when something is logged or
fails.

## More

- Screenshot attendance bot: [discord-bot/README.md](discord-bot/README.md)
- Seed Night Crows items and icons: `node --env-file=.env.local scripts/seed-nightcrows-items.js` (dry run; add `--apply` to write)
- Test the OCR on a screenshot: `npm run read-names -- shot.png`
- Rebuild the installer and its icon: `node scripts/make-icon.js`, then `installer\build.bat`
