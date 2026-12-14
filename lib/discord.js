const { verifyKey, InteractionType, InteractionResponseType, InteractionResponseFlags } = require('discord-interactions');
const crypto = require('crypto');
const { sql, ensureSchema, getClasses } = require('./db');
const { isCaveOcrInteraction, handleCaveOcrInteraction } = require('./caveOcrReview');
const { renameMember, nameTaken } = require('./memberRename');

const DISCORD_PUBLIC_KEY = process.env.DISCORD_PUBLIC_KEY;
const GROWTH_EMBED_COLOR = 0xf2a93c;
const SITE_BASE_URL = process.env.SITE_BASE_URL || 'https://capital-records.vercel.app';
const SAMPLE_SCREENSHOT_URL = `${SITE_BASE_URL}/discord-assets/growth-sample.webp`;

function formatNumber(n) {
  return Number(n).toLocaleString('en-US');
}

async function verifyDiscordRequest(req) {
  if (!DISCORD_PUBLIC_KEY) return false;
  const signature = req.headers['x-signature-ed25519'];
  const timestamp = req.headers['x-signature-timestamp'];
  if (!signature || !timestamp || !req.rawBody) return false;
  return verifyKey(req.rawBody, signature, timestamp, DISCORD_PUBLIC_KEY);
}

function getDisplayName(member) {
  if (!member) return '';
  const name = member.nick || (member.user && (member.user.global_name || member.user.username)) || '';
  return name.trim();
}

function ephemeralMessage(content, { includeSample } = {}) {
  const data = { content, flags: InteractionResponseFlags.EPHEMERAL };
  if (includeSample) {
    data.embeds = [{ title: 'Example screenshot', image: { url: SAMPLE_SCREENSHOT_URL } }];
  }
  return {
    type: InteractionResponseType.CHANNEL_MESSAGE_WITH_SOURCE,
    data,
  };
}

// IGN typed in /growth -> member. Any script counts as letters (Korean,
// Thai...), and "Biyoo" finds "CAP | Biyoo": the full name, the part after
// the last "|" or guild tag ("Penelope" for "CAP | 자본丶Penelope"), or the
// alias, ignoring case, spaces and symbols.
const nameKey = (s) => String(s || '').normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}\p{M}]/gu, '');
const memberKeys = (m) => [m.name, String(m.name || '').split('|').pop(), String(m.name || '').split(/[|丶]/).pop(), m.alias].map(nameKey).filter(Boolean);

async function findMembersByIgn(ign) {
  const key = nameKey(ign);
  if (!key) return [];
  const { rows } = await sql`SELECT id, name, alias, class_name, guild, roster FROM members ORDER BY LOWER(name)`;
  return rows.filter((m) => memberKeys(m).includes(key));
}

// The alliance's guilds (same list as the website's Guild box), then any
// other guild a member already has.
const ALLIANCE_GUILDS = ['CAPITAL', '貓貓客棧', 'Helloシ', '巫女組', 'BUBBLEGANG'];
async function guildNames() {
  const { rows } = await sql`SELECT DISTINCT guild FROM members WHERE guild IS NOT NULL AND guild <> ''`;
  const seen = new Map();
  for (const g of [...ALLIANCE_GUILDS, ...rows.map((r) => r.guild)]) if (!seen.has(nameKey(g))) seen.set(nameKey(g), g);
  return [...seen.values()];
}
// The guild as typed, spelled like an existing one when it is one.
async function canonicalGuild(typed) {
  const t = String(typed || '').trim().replace(/\s+/g, ' ').slice(0, 40);
  if (!t) return '';
  return (await guildNames()).find((g) => nameKey(g) === nameKey(t)) || t;
}
const rosterForGuild = (guild) => (nameKey(guild) === 'capital' ? 'capital' : 'knight');

// Suggestions while typing the ign option: members whose name has what's
// typed so far (Discord shows up to 25).
async function handleGrowthAutocomplete(interaction) {
  const focused = (interaction.data.options || []).find((o) => o.focused);
  const key = nameKey(focused?.value);
  await ensureSchema();
  if (focused?.name === 'guild') {
    const guilds = await guildNames();
    const hits = key ? guilds.filter((g) => nameKey(g).includes(key)) : guilds;
    return { type: 8, data: { choices: hits.slice(0, 25).map((g) => ({ name: g.slice(0, 100), value: g.slice(0, 100) })) } };
  }
  const { rows } = await sql`SELECT name, alias FROM members ORDER BY LOWER(name)`;
  const hits = key ? rows.filter((m) => memberKeys(m).some((k) => k.includes(key))) : rows;
  return {
    type: 8, // APPLICATION_COMMAND_AUTOCOMPLETE_RESULT
    data: { choices: hits.slice(0, 25).map((m) => ({ name: m.name.slice(0, 100), value: m.name.slice(0, 100) })) },
  };
}

async function handleGrowthCommand(interaction) {
  const displayName = getDisplayName(interaction.member);
  const options = interaction.data.options || [];
  const ignOption = options.find((o) => o.name === 'ign');
  // Older registrations of /growth have no ign option: the nickname, as before.
  const ign = String(ignOption?.value || displayName || '').trim();
  const rateOption = options.find((o) => o.name === 'value');
  const classOption = options.find((o) => o.name === 'class');
  const screenshotOption = options.find((o) => o.name === 'screenshot');
  const guildOption = options.find((o) => o.name === 'guild');
  const rate = rateOption ? Number(rateOption.value) : NaN;

  if (!ign) {
    return ephemeralMessage('Type your in-game name (IGN) in the "ign" option.');
  }
  if (Number.isNaN(rate)) {
    return ephemeralMessage('Growth rate must be a number.');
  }

  const attachment =
    screenshotOption && interaction.data.resolved && interaction.data.resolved.attachments
      ? interaction.data.resolved.attachments[screenshotOption.value]
      : null;
  if (!attachment) {
    return ephemeralMessage('Please attach a screenshot of your growth rate. Here\'s an example:', {
      includeSample: true,
    });
  }
  if (!attachment.content_type || !attachment.content_type.startsWith('image/')) {
    return ephemeralMessage('The attached file must be an image (screenshot). Here\'s an example:', {
      includeSample: true,
    });
  }

  await ensureSchema();
  const classes = await getClasses();
  const found = await findMembersByIgn(ign);
  // An exact full-name match wins over a short-name match ("Biyoo" when
  // both "CAP | Biyoo" and "Biyoo" exist).
  const exact = found.filter((m) => nameKey(m.name) === nameKey(ign));
  if (found.length > 1 && exact.length !== 1) {
    return ephemeralMessage(
      `Several members match "${ign}": ${found.map((m) => m.name).join(', ')}. Run /growth again and pick your name from the list in the "ign" option.`
    );
  }
  let member = exact[0] || found[0];
  const typedGuild = await canonicalGuild(guildOption?.value);

  if (!member) {
    const className = classOption && classes.includes(classOption.value) ? classOption.value : null;
    if (!className) {
      return ephemeralMessage(
        `No guild member named "${ign}" was found in Capital Records. Check the spelling (pick it from the list in the "ign" option), or if you're new, run /growth again with the "class" option too and I'll add you to the roster.`
      );
    }
    const newId = crypto.randomUUID();
    // "CAP | ..." names go on the Capital Members list, anyone else on the
    // Knight Members list (other guilds) -- they still count in caves.
    // Their guild: the guild option, else CAPITAL for a "CAP | ..." name,
    // else the "Guild | Name" prefix, else blank (set on the site).
    const fromName = /^\s*CAP(ITAL)?\s*\|/i.test(ign) ? 'CAPITAL' : await canonicalGuild((/^\s*([^|]+?)\s*\|/.exec(ign) || [])[1]);
    const guild = typedGuild || fromName;
    const roster = guild ? rosterForGuild(guild) : 'knight';
    const { rows: createdRows } = await sql`
      INSERT INTO members (id, name, class_name, notes, roster, guild)
      VALUES (${newId}, ${ign}, ${className}, 'Added via Discord', ${roster}, ${guild})
      RETURNING id, name, class_name, guild, roster
    `;
    member = createdRows[0];
  } else {
    // A class or guild given for someone already on the list updates it
    // (the guild also decides Capital Members vs Knight Members).
    const nextClass = classOption && classes.includes(classOption.value) ? classOption.value : member.class_name;
    const nextGuild = typedGuild || member.guild || '';
    const nextRoster = typedGuild ? rosterForGuild(typedGuild) : member.roster;
    if (nextClass !== member.class_name || nextGuild !== (member.guild || '') || nextRoster !== member.roster) {
      const { rows: updatedRows } = await sql`
        UPDATE members SET class_name = ${nextClass}, guild = ${nextGuild}, roster = ${nextRoster} WHERE id = ${member.id}
        RETURNING id, name, class_name, guild, roster
      `;
      member = updatedRows[0];
    }
  }

  const id = crypto.randomUUID();
  const date = new Date().toISOString().slice(0, 10);
  await sql`
    INSERT INTO growth_entries (id, member_id, date, rate, note)
    VALUES (${id}, ${member.id}, ${date}, ${rate}, 'Reported via Discord')
  `;

  return {
    type: InteractionResponseType.CHANNEL_MESSAGE_WITH_SOURCE,
    data: {
      // IGN | Growth Rate | Guild, then the screenshot.
      embeds: [
        {
          title: member.class_name || undefined,
          fields: [
            { name: 'IGN', value: member.name, inline: true },
            { name: 'Growth Rate', value: formatNumber(rate), inline: true },
            { name: 'Guild', value: member.guild || (member.roster === 'knight' ? 'not set' : 'CAPITAL'), inline: true },
          ],
          color: GROWTH_EMBED_COLOR,
          image: { url: attachment.url },
        },
      ],
      allowed_mentions: { parse: [] },
    },
  };
}

// /rename: someone changed their in-game name. Renames the member on the
// Members list and in every record (lib/memberRename.js), and says so in
// the channel, so a wrong rename is seen (and undone the same way).
async function handleRenameCommand(interaction) {
  const options = interaction.data.options || [];
  const current = String(options.find((o) => o.name === 'member')?.value || '').trim();
  const typed = String(options.find((o) => o.name === 'new_ign')?.value || '').trim().replace(/\s+/g, ' ');
  const by = getDisplayName(interaction.member) || 'someone';
  if (!current || !typed) return ephemeralMessage('Fill in both: the member (pick from the list) and the new in-game name.');

  await ensureSchema();
  const found = await findMembersByIgn(current);
  const exact = found.filter((m) => nameKey(m.name) === nameKey(current));
  if (found.length > 1 && exact.length !== 1) {
    return ephemeralMessage(`Several members match "${current}": ${found.map((m) => m.name).join(', ')}. Pick the member from the list.`);
  }
  const member = exact[0] || found[0];
  if (!member) return ephemeralMessage(`No member named "${current}" -- pick the member from the list.`);

  // The guild tag stays: "CAP | Old" + "New" -> "CAP | New". A new name
  // typed with its own "|" is used as typed.
  const prefix = member.name.includes('|') ? member.name.slice(0, member.name.lastIndexOf('|')).trim() : '';
  const newName = typed.includes('|') || !prefix ? typed : `${prefix} | ${typed}`;
  if (newName.length > 80) return ephemeralMessage('That name is too long (80 characters at most).');
  if (newName === member.name) return ephemeralMessage(`${member.name} already has that name.`);
  const taken = await nameTaken(newName, member.id);
  if (taken) return ephemeralMessage(`"${typed}" is already the name of ${taken.name}. Nothing was changed.`);

  const { updated } = await renameMember(member, newName);
  const counts = Object.entries(updated).map(([what, n]) => `${what}: ${n}`);
  sql`
    INSERT INTO activity_log (id, user_id, username, role, action, entity_type, entity_id, description, before_data, after_data)
    VALUES (${crypto.randomUUID()}, NULL, ${`${by} (Discord)`}, 'discord', 'update', 'member', ${member.id},
      ${`Renamed member "${member.name}" to "${newName}" from Discord`}, ${JSON.stringify({ name: member.name })}, ${JSON.stringify({ name: newName, updated })})
  `.catch((err) => console.error('rename: activity log failed', err));

  return {
    type: InteractionResponseType.CHANNEL_MESSAGE_WITH_SOURCE,
    data: {
      embeds: [{
        title: '✏️ In-game name changed',
        description: `**${member.name}** → **${newName}**`,
        fields: [{ name: 'Records updated', value: counts.length ? counts.join('\n') : 'Members list (everything else follows by itself)' }],
        color: GROWTH_EMBED_COLOR,
        footer: { text: `changed by ${by}` },
      }],
      allowed_mentions: { parse: [] },
    },
  };
}

function updateMessage(content) {
  return { type: InteractionResponseType.UPDATE_MESSAGE, data: { content, components: [] } };
}

// Handles a click on the "Confirm <boss> kill" button posted by
// POST /api/loot/:id/submit-attendance (lib/app.js) — this is the actual
// trigger that restarts the boss's timer, so a raid officer confirms the
// kill from Discord rather than the web submit action restarting it
// unconditionally off a possibly-wrong name match.
async function handleConfirmBossKill(interaction) {
  const [, bossId, sessionId] = interaction.data.custom_id.split(':');
  await ensureSchema();

  const { rows: sessionRows } = await sql`SELECT * FROM loot_sessions WHERE id = ${sessionId}`;
  const session = sessionRows[0];
  if (!session) return updateMessage('This attendance session no longer exists.');

  const { rows: bossRows } = await sql`SELECT * FROM boss_timers WHERE id = ${bossId}`;
  const boss = bossRows[0];
  if (!boss) return updateMessage('This boss timer no longer exists.');

  if (session.boss_confirmed_at) {
    return updateMessage(`✅ **${boss.name}** kill already confirmed by ${session.boss_confirmed_by} — timer is running.`);
  }

  const displayName = getDisplayName(interaction.member) || 'someone';
  const now = new Date();
  await sql`
    UPDATE loot_sessions SET boss_confirmed_at = ${now.toISOString()}, boss_confirmed_by = ${displayName}
    WHERE id = ${sessionId}
  `;
  await sql`UPDATE boss_timers SET last_killed_at = ${now.toISOString()} WHERE id = ${bossId} AND type = 'interval'`;
  await sql`
    INSERT INTO boss_kill_history (id, boss_id, boss_name, killed_at, source, discord_author)
    VALUES (${crypto.randomUUID()}, ${boss.id}, ${boss.name}, ${now.toISOString()}, 'discord', ${displayName})
  `;

  return updateMessage(`✅ **${boss.name}** kill confirmed by ${displayName} — timer started!`);
}

async function handleInteraction(interaction) {
  if (interaction.type === InteractionType.PING) {
    return { type: InteractionResponseType.PONG };
  }
  if (interaction.type === InteractionType.APPLICATION_COMMAND_AUTOCOMPLETE && interaction.data && ['growth', 'rename'].includes(interaction.data.name)) {
    return handleGrowthAutocomplete(interaction);
  }
  if (interaction.type === InteractionType.APPLICATION_COMMAND && interaction.data && interaction.data.name === 'rename') {
    return handleRenameCommand(interaction);
  }
  if (interaction.type === InteractionType.APPLICATION_COMMAND && interaction.data && interaction.data.name === 'growth') {
    return handleGrowthCommand(interaction);
  }
  if (
    interaction.type === InteractionType.MESSAGE_COMPONENT &&
    interaction.data &&
    typeof interaction.data.custom_id === 'string' &&
    interaction.data.custom_id.startsWith('confirm_boss_kill:')
  ) {
    return handleConfirmBossKill(interaction);
  }
  // Review of a #cave-attendance screenshot post (lib/caveOcrReview.js):
  // ticks, ➕ search (button + form), Save, Cancel.
  if (isCaveOcrInteraction(interaction)) {
    return handleCaveOcrInteraction(interaction);
  }
  return ephemeralMessage('Unsupported interaction.');
}

// Discord command choices are fixed at registration time — there's no way
// for a slash command to read a live/dynamic list per-invocation. So the
// class list has to be baked in fresh every time this runs (called
// automatically whenever a class is added/removed — see POST/DELETE
// /api/classes in lib/app.js).
async function buildGrowthCommand() {
  const classes = await getClasses();
  // Discord hard-caps a STRING option at 25 choices; registering more than
  // that fails the whole command (not just the extra classes), so silently
  // truncating - with a log - is safer than raising for something outside
  // this function's control (an admin added too many classes) at request time.
  const choiceClasses = classes.slice(0, 25);
  if (classes.length > 25) {
    console.warn(`growth command: ${classes.length} classes exceeds Discord's 25-choice limit, truncating`);
  }

  return {
    name: 'growth',
    description: 'Report your current growth rate',
    // Typed in this order: IGN | Growth Rate | Screenshot (| Guild | Class).
    options: [
      {
        name: 'ign',
        description: 'Your in-game name -- pick it from the list',
        type: 3, // STRING
        required: true,
        autocomplete: true,
        max_length: 100,
      },
      {
        name: 'value',
        description: 'Your growth rate number',
        type: 4, // INTEGER
        required: true,
      },
      {
        name: 'screenshot',
        description: 'Screenshot proof of your growth rate',
        type: 11, // ATTACHMENT
        required: true,
      },
      {
        name: 'guild',
        description: 'Your guild -- pick it from the list (only needed the first time, or if you moved guild)',
        type: 3, // STRING
        required: false,
        autocomplete: true,
        max_length: 40,
      },
      {
        name: 'class',
        description: 'Your class (only needed the first time, to add you to the roster)',
        type: 3, // STRING
        required: false,
        choices: choiceClasses.map((name) => ({ name, value: name })),
      },
    ],
  };
}

const RENAME_COMMAND = {
  name: 'rename',
  description: 'Changed your in-game name? Update it on the website and in all records',
  options: [
    { name: 'member', description: 'The name as it is now -- pick it from the list', type: 3, required: true, autocomplete: true, max_length: 100 },
    { name: 'new_ign', description: 'The new in-game name (the guild tag like "CAP |" is kept)', type: 3, required: true, min_length: 2, max_length: 60 },
  ],
};

async function registerCommands() {
  const botToken = process.env.DISCORD_BOT_TOKEN;
  const guildId = process.env.DISCORD_GUILD_ID;
  // The application id is also the bot's user id: the token's first part.
  let applicationId = process.env.DISCORD_APPLICATION_ID;
  if (!applicationId && botToken) {
    try { applicationId = Buffer.from(botToken.split('.')[0], 'base64').toString('utf8'); } catch { applicationId = ''; }
  }

  if (!/^\d{15,25}$/.test(applicationId || '') || !botToken) {
    throw new Error('DISCORD_APPLICATION_ID and DISCORD_BOT_TOKEN must be set');
  }

  await ensureSchema();
  const growthCommand = await buildGrowthCommand();
  const base = `https://discord.com/api/v10/applications/${applicationId}`;
  const headers = { Authorization: `Bot ${botToken}`, 'Content-Type': 'application/json' };

  const res = await fetch(guildId ? `${base}/guilds/${guildId}/commands` : `${base}/commands`, {
    method: 'PUT',
    headers,
    body: JSON.stringify([growthCommand, RENAME_COMMAND]),
  });
  const body = await res.json();
  if (!res.ok) {
    const err = new Error(`Failed to register Discord commands (${res.status}: ${body?.message || 'error'})`);
    err.details = body;
    throw err;
  }
  // Server commands registered: an old copy registered for every server
  // (global) would show next to them in the / list with the old options --
  // remove it.
  if (guildId) {
    const globalRes = await fetch(`${base}/commands`, { headers });
    const globals = globalRes.ok ? await globalRes.json() : [];
    for (const c of globals) {
      if (['growth', 'rename'].includes(c.name)) await fetch(`${base}/commands/${c.id}`, { method: 'DELETE', headers });
    }
  }
  return body;
}

module.exports = { verifyDiscordRequest, handleInteraction, registerCommands };
