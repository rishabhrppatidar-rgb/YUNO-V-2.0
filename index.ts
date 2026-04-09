import {
  Client,
  GatewayIntentBits,
  Events,
  REST,
  Routes,
  SlashCommandBuilder,
  type ChatInputCommandInteraction,
  type Interaction,
  ActivityType,
  EmbedBuilder,
  Colors,
  type TextBasedChannel,
  AttachmentBuilder,
} from "discord.js";
import fs from "node:fs";
import path from "node:path";

const DISCORD_TOKEN = process.env.DISCORD_TOKEN;

if (!DISCORD_TOKEN) {
  console.error("DISCORD_TOKEN environment variable is not set.");
  process.exit(1);
}

// ── Giveaway persistence ─────────────────────────────────────────────────────
interface GiveawayData {
  messageId: string;
  channelId: string;
  guildId: string;
  prize: string;
  hostId: string;
  endsAt: string; // ISO string for JSON serialisation
  previousWinners: string[];
  ended: boolean;
}

const GIVEAWAYS_FILE = path.join(process.cwd(), "giveaways.json");
const activeGiveaways = new Map<string, GiveawayData>();
const channelLastGiveaway = new Map<string, string>();

// ── Vouch persistence ─────────────────────────────────────────────────────────
interface VouchStore {
  vouches: Record<string, number>;       // userId -> total vouch count
  cooldowns: Record<string, number>;     // `${voucherId}:${voucheeId}` -> timestamp ms
}

const VOUCHES_FILE = path.join(process.cwd(), "vouches.json");
let vouchStore: VouchStore = { vouches: {}, cooldowns: {} };

function saveVouches() {
  fs.writeFileSync(VOUCHES_FILE, JSON.stringify(vouchStore, null, 2), "utf-8");
}

function loadVouches() {
  if (!fs.existsSync(VOUCHES_FILE)) return;
  try {
    vouchStore = JSON.parse(fs.readFileSync(VOUCHES_FILE, "utf-8")) as VouchStore;
    console.log("Vouch data loaded from disk.");
  } catch (err) {
    console.error("Failed to load vouch data:", err);
  }
}

const VOUCH_COOLDOWN_MS = 5 * 60 * 60 * 1000; // 5 hours

function saveGiveaways() {
  const obj: Record<string, GiveawayData> = {};
  for (const [id, g] of activeGiveaways) obj[id] = g;
  fs.writeFileSync(GIVEAWAYS_FILE, JSON.stringify(obj, null, 2), "utf-8");
}

function loadGiveaways() {
  if (!fs.existsSync(GIVEAWAYS_FILE)) return;
  try {
    const raw = fs.readFileSync(GIVEAWAYS_FILE, "utf-8");
    const obj: Record<string, GiveawayData> = JSON.parse(raw);
    for (const [id, g] of Object.entries(obj)) {
      activeGiveaways.set(id, g);
      channelLastGiveaway.set(g.channelId, id);
    }
    console.log(`Loaded ${Object.keys(obj).length} giveaway(s) from disk.`);
  } catch (err) {
    console.error("Failed to load giveaways:", err);
  }
}

// ── Slash command definitions ────────────────────────────────────────────────
const commands = [
  new SlashCommandBuilder()
    .setName("giveaway")
    .setDescription("Start a giveaway.")
    .addStringOption((o) =>
      o.setName("prize")
        .setDescription("What are you giving away?")
        .setRequired(true)
    )
    .addStringOption((o) =>
      o.setName("duration")
        .setDescription("How long should the giveaway last?")
        .setRequired(true)
        .addChoices(
          { name: "1 minute", value: "1" },
          { name: "5 minutes", value: "5" },
          { name: "20 minutes", value: "20" },
          { name: "1 hour", value: "60" }
        )
    ),

  new SlashCommandBuilder()
    .setName("reroll")
    .setDescription("Reroll the last giveaway in this channel (host only)."),

  new SlashCommandBuilder()
    .setName("message")
    .setDescription("Send an anonymous message to a user via the bot.")
    .addUserOption((o) =>
      o.setName("user").setDescription("The user to message.").setRequired(true)
    )
    .addStringOption((o) =>
      o.setName("text").setDescription("The message to send.").setRequired(true)
    ),

  new SlashCommandBuilder()
    .setName("slap")
    .setDescription("Slap a user.")
    .addUserOption((o) =>
      o.setName("user").setDescription("The user to slap.").setRequired(true)
    ),

  new SlashCommandBuilder()
    .setName("vouch")
    .setDescription("Vouch for a user (+1 vouch).")
    .addUserOption((o) =>
      o.setName("user").setDescription("The user to vouch for.").setRequired(true)
    ),

  new SlashCommandBuilder()
    .setName("vouchinfo")
    .setDescription("Check how many vouches a user has.")
    .addUserOption((o) =>
      o.setName("user").setDescription("The user to check.").setRequired(true)
    ),

  new SlashCommandBuilder()
    .setName("resetvouch")
    .setDescription("Reset a user's vouches. (Admins only)")
    .addUserOption((o) =>
      o.setName("user").setDescription("The user whose vouches to reset.").setRequired(true)
    ),

  new SlashCommandBuilder()
    .setName("exportdata")
    .setDescription("Export all bot data (vouches + giveaways) as a JSON file. (Admins only)"),
];

// ── Client ───────────────────────────────────────────────────────────────────
const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.GuildMessageReactions,
  ],
});

async function registerCommands(clientId: string) {
  const rest = new REST({ version: "10" }).setToken(DISCORD_TOKEN!);
  try {
    console.log("Registering slash commands...");
    await rest.put(Routes.applicationCommands(clientId), {
      body: commands.map((cmd) => cmd.toJSON()),
    });
    console.log("Slash commands registered globally.");
  } catch (error) {
    console.error("Failed to register commands:", error);
  }
}

// ── /giveaway handler ────────────────────────────────────────────────────────
async function handleGiveaway(interaction: ChatInputCommandInteraction) {
  const guild = interaction.guild;
  if (!guild) {
    await interaction.reply({ content: "Giveaways can only be started in a server.", ephemeral: true });
    return;
  }

  const prize = interaction.options.getString("prize", true);
  const durationMinutes = parseInt(interaction.options.getString("duration", true), 10);
  const durationMs = durationMinutes * 60 * 1000;
  const endsAt = new Date(Date.now() + durationMs);

  await interaction.deferReply({ ephemeral: true });

  const channel = interaction.channel as TextBasedChannel | null;
  if (!channel || !("send" in channel)) {
    await interaction.editReply("Cannot send a giveaway in this channel.");
    return;
  }

  const giveawayRole = guild.roles.cache.find(
    (r) => r.name.toLowerCase() === "giveaway"
  );
  const ping = giveawayRole ? `<@&${giveawayRole.id}>` : "@here";
  const durationLabel =
    durationMinutes < 60
      ? `${durationMinutes} minute${durationMinutes > 1 ? "s" : ""}`
      : "1 hour";

  const embed = new EmbedBuilder()
    .setTitle("🎉  G I V E A W A Y  🎉")
    .setDescription(
      `**Prize:** ${prize}\n` +
      `**Duration:** ${durationLabel}\n` +
      `**Hosted by:** <@${interaction.user.id}>\n\n` +
      `React with 🎉 to enter!`
    )
    .setColor(Colors.Gold)
    .setFooter({ text: "Ends at" })
    .setTimestamp(endsAt);

  const giveawayMsg = await channel.send({ content: ping, embeds: [embed] });
  await giveawayMsg.react("🎉");

  const data: GiveawayData = {
    messageId: giveawayMsg.id,
    channelId: interaction.channelId,
    guildId: guild.id,
    prize,
    hostId: interaction.user.id,
    endsAt: endsAt.toISOString(),
    previousWinners: [],
    ended: false,
  };

  activeGiveaways.set(giveawayMsg.id, data);
  channelLastGiveaway.set(interaction.channelId, giveawayMsg.id);
  saveGiveaways();

  await interaction.editReply(`Giveaway started! [Jump to giveaway](${giveawayMsg.url})`);

  setTimeout(() => endGiveaway(giveawayMsg.id), durationMs);
}

// ── Giveaway ending logic ────────────────────────────────────────────────────
async function endGiveaway(messageId: string) {
  const data = activeGiveaways.get(messageId);
  if (!data || data.ended) return;
  data.ended = true;
  saveGiveaways();

  try {
    const guild = await client.guilds.fetch(data.guildId);
    const channel = await guild.channels.fetch(data.channelId);
    if (!channel || !("messages" in channel)) {
      console.error(`Cannot find channel ${data.channelId} for giveaway ${messageId}`);
      return;
    }

    const message = await channel.messages.fetch(messageId);
    const reaction = message.reactions.resolve("🎉");

    if (!reaction) {
      await channel.send("The giveaway ended but no one reacted. Nobody wins.");
      return;
    }

    const users = await reaction.users.fetch();
    const eligible = users.filter((u) => !u.bot);

    if (eligible.size === 0) {
      await channel.send(
        `The giveaway for **${data.prize}** has ended, but there were no eligible participants.`
      );
      return;
    }

    const winner = eligible.random();
    if (!winner) return;
    data.previousWinners.push(winner.id);
    saveGiveaways();

    await channel.send(
      `🎉 **CONGRATULATIONS** <@${winner.id}>! You have won the giveaway of **${data.prize}**!\n` +
      `DM <@${data.hostId}> to claim your prize.`
    );

    const endedEmbed = new EmbedBuilder()
      .setTitle("🎉  G I V E A W A Y  E N D E D  🎉")
      .setDescription(
        `**Prize:** ${data.prize}\n` +
        `**Winner:** <@${winner.id}>\n` +
        `**Hosted by:** <@${data.hostId}>`
      )
      .setColor(Colors.DarkGrey)
      .setFooter({ text: "Giveaway ended" })
      .setTimestamp();

    await message.edit({ embeds: [endedEmbed] });
    console.log(`Giveaway ${messageId} ended. Winner: ${winner.tag}`);
  } catch (error) {
    console.error("Error ending giveaway:", error);
  }
}

// ── /reroll handler ──────────────────────────────────────────────────────────
async function handleReroll(interaction: ChatInputCommandInteraction) {
  const messageId = channelLastGiveaway.get(interaction.channelId);
  if (!messageId) {
    await interaction.reply({ content: "No giveaway found in this channel.", ephemeral: true });
    return;
  }

  const data = activeGiveaways.get(messageId);
  if (!data) {
    await interaction.reply({ content: "No giveaway data found.", ephemeral: true });
    return;
  }

  if (data.hostId !== interaction.user.id) {
    await interaction.reply({ content: "Only the giveaway host can reroll.", ephemeral: true });
    return;
  }

  await interaction.deferReply();

  try {
    const channel = interaction.channel as TextBasedChannel | null;
    if (!channel || !("messages" in channel)) {
      await interaction.editReply("Cannot access the channel.");
      return;
    }

    const message = await channel.messages.fetch(messageId);
    const reaction = message.reactions.resolve("🎉");

    if (!reaction) {
      await interaction.editReply("No reactions found on the giveaway message.");
      return;
    }

    const users = await reaction.users.fetch();
    const eligible = users.filter(
      (u) => !u.bot && !data.previousWinners.includes(u.id)
    );

    if (eligible.size === 0) {
      await interaction.editReply("No eligible participants remaining for a reroll.");
      return;
    }

    const winner = eligible.random();
    if (!winner) return;
    data.previousWinners.push(winner.id);
    saveGiveaways();

    await interaction.editReply(
      `🎉 **REROLL!** Congratulations <@${winner.id}>! You have won the giveaway of **${data.prize}**!\n` +
      `DM <@${data.hostId}> to claim your prize.`
    );
  } catch (error) {
    console.error("Error rerolling giveaway:", error);
    await interaction.editReply("An error occurred while rerolling.");
  }
}

// ── Resume timers after restart ──────────────────────────────────────────────
function resumePendingGiveaways() {
  let resumed = 0;
  for (const [messageId, data] of activeGiveaways) {
    if (data.ended) continue;
    const remainingMs = new Date(data.endsAt).getTime() - Date.now();
    if (remainingMs <= 0) {
      console.log(`Giveaway ${messageId} is overdue — ending now.`);
      setTimeout(() => endGiveaway(messageId), 2000);
    } else {
      console.log(`Resumed giveaway ${messageId}, ends in ${Math.round(remainingMs / 1000)}s.`);
      setTimeout(() => endGiveaway(messageId), remainingMs);
    }
    resumed++;
  }
  if (resumed > 0) console.log(`Resumed ${resumed} active giveaway(s).`);
}

// ── Events ───────────────────────────────────────────────────────────────────
client.once(Events.ClientReady, async (readyClient) => {
  console.log(`Operational. Logged in as ${readyClient.user.tag}`);
  console.log(`Serving ${readyClient.guilds.cache.size} guild(s).`);
  readyClient.user.setActivity("your queries", { type: ActivityType.Listening });
  loadGiveaways();
  resumePendingGiveaways();
  loadVouches();
  await registerCommands(readyClient.user.id);
});

// ── /exportdata handler ───────────────────────────────────────────────────────
async function handleExportData(interaction: ChatInputCommandInteraction) {
  const member = interaction.member;
  const isAdmin =
    member &&
    "permissions" in member &&
    typeof member.permissions !== "string" &&
    member.permissions.has("Administrator");

  if (!isAdmin) {
    await interaction.reply({ content: "Admins only.", ephemeral: true });
    return;
  }

  const snapshot = {
    exportedAt: new Date().toISOString(),
    vouches: vouchStore,
    giveaways: Object.fromEntries(activeGiveaways),
  };

  const json = JSON.stringify(snapshot, null, 2);
  const buffer = Buffer.from(json, "utf-8");
  const attachment = new AttachmentBuilder(buffer, { name: "bot-data-export.json" });

  await interaction.reply({
    content: "Here's a full export of all bot data:",
    files: [attachment],
    ephemeral: true,
  });
}

// ── /vouch handler ────────────────────────────────────────────────────────────
async function handleVouch(interaction: ChatInputCommandInteraction) {
  const target = interaction.options.getUser("user", true);
  const voucher = interaction.user;

  if (target.id === voucher.id) {
    await interaction.reply({ content: "You can't vouch for yourself. Nice try.", ephemeral: true });
    return;
  }

  if (target.bot) {
    await interaction.reply({ content: "Bots don't need vouches.", ephemeral: true });
    return;
  }

  const cooldownKey = `${voucher.id}:${target.id}`;
  const lastVouch = vouchStore.cooldowns[cooldownKey];
  const now = Date.now();

  if (lastVouch && now - lastVouch < VOUCH_COOLDOWN_MS) {
    const remaining = VOUCH_COOLDOWN_MS - (now - lastVouch);
    const hours = Math.floor(remaining / 3600000);
    const minutes = Math.floor((remaining % 3600000) / 60000);
    await interaction.reply({
      content: `You already vouched for <@${target.id}> recently. Try again in **${hours}h ${minutes}m**.`,
      ephemeral: true,
    });
    return;
  }

  vouchStore.vouches[target.id] = (vouchStore.vouches[target.id] ?? 0) + 1;
  vouchStore.cooldowns[cooldownKey] = now;
  saveVouches();

  const total = vouchStore.vouches[target.id];

  const embed = new EmbedBuilder()
    .setTitle("✅  V O U C H E D")
    .setDescription(
      `<@${voucher.id}> vouched for <@${target.id}>\n\n` +
      `**<@${target.id}> now has ${total} vouch${total === 1 ? "" : "es"}**`
    )
    .setColor(Colors.Green)
    .setFooter({ text: `Same person can vouch again in 5 hours` });

  await interaction.reply({ embeds: [embed] });
}

// ── /vouchinfo handler ────────────────────────────────────────────────────────
async function handleVouchInfo(interaction: ChatInputCommandInteraction) {
  const target = interaction.options.getUser("user", true);
  const total = vouchStore.vouches[target.id] ?? 0;

  const embed = new EmbedBuilder()
    .setTitle("📋  V O U C H  I N F O")
    .setDescription(`<@${target.id}> has **${total} vouch${total === 1 ? "" : "es"}**`)
    .setColor(Colors.Blurple);

  await interaction.reply({ embeds: [embed] });
}

// ── /resetvouch handler ───────────────────────────────────────────────────────
async function handleResetVouch(interaction: ChatInputCommandInteraction) {
  const member = interaction.member;
  const isAdmin =
    member &&
    "permissions" in member &&
    typeof member.permissions !== "string" &&
    member.permissions.has("Administrator");

  if (!isAdmin) {
    await interaction.reply({ content: "Admins only.", ephemeral: true });
    return;
  }

  const target = interaction.options.getUser("user", true);
  const previous = vouchStore.vouches[target.id] ?? 0;

  vouchStore.vouches[target.id] = 0;
  // Clear all cooldowns involving this user
  for (const key of Object.keys(vouchStore.cooldowns)) {
    if (key.includes(target.id)) delete vouchStore.cooldowns[key];
  }
  saveVouches();

  const embed = new EmbedBuilder()
    .setTitle("🔄  V O U C H  R E S E T")
    .setDescription(`<@${target.id}>'s vouches have been reset.\n**${previous} → 0**`)
    .setColor(Colors.Orange);

  await interaction.reply({ embeds: [embed] });
}

// ── /slap handler ────────────────────────────────────────────────────────────
async function handleSlap(interaction: ChatInputCommandInteraction) {
  const target = interaction.options.getUser("user", true);

  const embed = new EmbedBuilder()
    .setTitle("👋  S L A P P E D")
    .setDescription(`**${interaction.user.displayName}** slapped **<@${target.id}>** into next week.`)
    .setColor(Colors.Red)
    .setFooter({ text: "That had to hurt." });

  await interaction.reply({ embeds: [embed] });
}

// ── /message handler ─────────────────────────────────────────────────────────
async function handleMessage(interaction: ChatInputCommandInteraction) {
  const targetUser = interaction.options.getUser("user", true);
  const text = interaction.options.getString("text", true);
  const channel = interaction.channel as TextBasedChannel | null;

  if (!channel || !("send" in channel)) {
    await interaction.reply({ content: "Cannot send in this channel.", ephemeral: true });
    return;
  }

  const embed = new EmbedBuilder()
    .setTitle(`📩  ${text}`)
    .setDescription(`<@${targetUser.id}>`)
    .setColor(Colors.Blurple);

  await channel.send({ embeds: [embed] });

  await interaction.reply({ content: "Sent.", ephemeral: true });
}

client.on(Events.InteractionCreate, async (interaction: Interaction) => {
  if (!interaction.isChatInputCommand()) return;

  switch (interaction.commandName) {
    case "giveaway":
      await handleGiveaway(interaction);
      break;
    case "reroll":
      await handleReroll(interaction);
      break;
    case "message":
      await handleMessage(interaction);
      break;
    case "slap":
      await handleSlap(interaction);
      break;
    case "vouch":
      await handleVouch(interaction);
      break;
    case "vouchinfo":
      await handleVouchInfo(interaction);
      break;
    case "resetvouch":
      await handleResetVouch(interaction);
      break;
    case "exportdata":
      await handleExportData(interaction);
      break;
  }
});

// Prevent unhandled rejections from crashing the process
process.on("unhandledRejection", (error) => {
  console.error("Unhandled rejection (non-fatal):", error);
});
client.login(process.env.DISCORD_TOKEN);
