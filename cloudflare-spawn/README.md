# Spawn pings on Cloudflare

`worker.js` posts the "@everyone ⏰ *boss* spawns in 5 minutes" pings from a
Cloudflare Worker that runs every minute, so they keep going when every
host PC is off. The host PC's bot still pings too; each ping is claimed in
the database first, so it's posted once, by whichever gets there first.

Deploy (from this folder, on a PC logged in to Cloudflare):

    npx wrangler@4 deploy
    npx wrangler@4 secret put DATABASE_URL        # paste from .env.local
    npx wrangler@4 secret put DISCORD_BOT_TOKEN   # paste from .env.local

Watch it run: `npx wrangler@4 tail`. Turn it off: set `NOTIFY_SPAWNS = "off"`
in `wrangler.toml` and deploy again.
