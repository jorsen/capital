# Capital Records

Night Crows guild tracker: members, growth rates, loot, cave and boss
attendance, salaries. An Express app (`server.js` / `lib/app.js`) on a Neon
Postgres database, plus a Discord bot that reads attendance screenshots.

## Run it on a Windows PC (live database)

1. Download **[Capital Records Setup.exe](https://github.com/jorsen/capital/raw/main/Capital%20Records%20Setup.exe)**
   and double-click it. Nothing needs installing first: it installs Node.js
   and Git if they're missing, downloads the app into
   `C:\Users\<you>\Capital Records`, and installs its components. Windows
   may show "Windows protected your PC". Click **More info** → **Run
   anyway** (the file isn't code-signed).
2. Answer its questions:
   - **Passphrase**: ask the admin (it's shared privately, never in this
     repo). It unlocks `.env.local.enc`, the live database address kept in
     git encrypted (AES-256). Typing is hidden.
   - **Is this PC the HOST?** Answer **Y on one PC only**: that PC runs the
     Discord bot and the public site https://nc-capital.pages.dev. The host
     is also asked for the **bot token** (checked with Discord on the spot)
     and logs in to Cloudflare once in the browser, and can be kept from
     sleeping. Answer **N** everywhere else.

   The settings are saved in `.env.local`, which git ignores. Keep it
   private. Setup then starts everything **in the background, with no
   windows**, creates the desktop shortcut and opens http://localhost:3000.
   From then on it starts by itself whenever you sign in to Windows,
   restarts itself if it crashes, and updates itself from GitHub.

Run Setup again any time to repair, or to switch a PC to or from being the
host. It keeps the existing settings. A full log of each run is saved in
`%TEMP%\capital-records-setup.log`.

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

## Public address: https://nc-capital.pages.dev

Anyone can open the site at **https://nc-capital.pages.dev** from any
phone or network while the host PC (the one with the bot token) is on. It's
the same site as `http://localhost:3000`, with the same logins. While the
host is off, the address shows a "Capital Records is offline" page that
checks again every 30 seconds.

How it works (all free):

- The host runs a Cloudflare quick tunnel (`scripts/tunnel.js`). It gets a
  random `*.trycloudflare.com` link that changes on every restart.
  `cloudflared.exe` is downloaded into `tools\` the first time (not in git).
- `nc-capital.pages.dev` is a Cloudflare Pages project
  (`cloudflare/functions/[[path]].js`) that forwards every visit to the
  current link, which is saved in a Cloudflare KV store. The host saves each
  new link there by itself, so the address never changes.
- The address is also in the **#cave-attendance channel topic** and the
  bot's Discord status, and in `logs\public-address.txt` on the host.
- `PUBLIC_TUNNEL=off` in the host's `.env.local` turns it off.

**Setting it up on a (new) host PC:** run `node scripts/setup-domain.js`
once. It opens the browser to log in to the Cloudflare account that owns
`nc-capital`, then deploys and saves the current link. Without that
login, the host still gets a working `trycloudflare.com` link, but the fixed
address isn't updated.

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
