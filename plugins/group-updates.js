
// Copyright (C) 2021-2026 Sourav K (souravkl11)
//
// Part of Raganork-MD, free software under the GNU General Public
// License with additional terms. See the LICENSE and NOTICE files.

const {
  isAdmin,
  isFake,
  antifake,
  pdm,
  antipromote,
  antidemote,
  welcome,
  goodbye,
  groupAdminGuard,
  kickMember,
} = require("./utils");

const { automute, autounmute, stickcmd } = require("./utils/db/schedulers");

const {
  parseWelcomeMessage,
  sendWelcomeMessage,
} = require("./utils/welcome-parser");

const { Module } = require("../main");
const config = require("../config");
const { helpPrefix } = require("../core/plugins/registry");
const { getGroupName } = require("../core/store");
const { adminAccessFor } = require("../core/identity");
const { getString } = require("./utils/lang");

const Lang = getString("group_updates");

// --------------------------------------------------
// TIME HELPERS
// --------------------------------------------------

function parseTime(input) {
  const m = String(input)
    .trim()
    .match(/^([01]?\d|2[0-3])[\s:]([0-5]\d)$/);

  return m ? `${m[1].padStart(2, "0")} ${m[2]}` : null;
}

function tConvert(time) {
  time =
    time.toString().match(/^([01]\d|2[0-3])( )([0-5]\d)(:[0-5]\d)?$/) ||
    [time];

  if (time.length > 1) {
    time = time.slice(1);
    time[5] = +time[0] < 12 ? " AM" : " PM";
    time[0] = +time[0] % 12 || 12;
  }

  return time.join("").replace(" ", ":");
}

// --------------------------------------------------
// STICKER DATA
// --------------------------------------------------

async function extractData(message) {
  return message.quoted.message.stickerMessage.fileSha256.toString();
}

// --------------------------------------------------
// WHATSAPP JID / IDENTITY HELPERS
// --------------------------------------------------

function cleanJid(value) {
  if (typeof value !== "string" || !value.includes("@")) return null;

  const [user, server] = value.split("@");

  if (!user || !server) return null;

  return `${user.split(":")[0]}@${server}`;
}

async function expandJids(client, values) {
  const found = new Set();

  const mapping = client.signalRepository?.lidMapping;

  const queue = (Array.isArray(values) ? values : [values]).filter(Boolean);

  for (const value of queue) {
    const jid = cleanJid(value);

    if (!jid || found.has(jid)) continue;

    found.add(jid);

    try {
      if (jid.endsWith("@lid")) {
        const pn = await mapping?.getPNForLID?.(jid);
        const cleanPn = cleanJid(pn);

        if (cleanPn) found.add(cleanPn);
      } else if (jid.endsWith("@s.whatsapp.net")) {
        const lid = await mapping?.getLIDForPN?.(jid);
        const cleanLid = cleanJid(lid);

        if (cleanLid) found.add(cleanLid);
      }
    } catch (_) {
      // Exact JID matching remains available if mapping is unavailable.
    }
  }

  return found;
}

async function sameWhatsAppAccount(client, left, right) {
  const [a, b] = await Promise.all([
    expandJids(client, left),
    expandJids(client, right),
  ]);

  for (const jid of a) {
    if (b.has(jid)) return true;
  }

  return false;
}

async function isConnectedOwner(client, actorJids) {
  // Only the connected WhatsApp account is exempt.
  // Sudo users are intentionally not exempt.

  return sameWhatsAppAccount(client, actorJids, [
    client.user?.id,
    client.user?.lid,
  ]);
}

function participantIds(participant) {
  if (!participant) return [];

  if (typeof participant === "string") {
    return [participant];
  }

  return [
    participant.id,
    participant.lid,
    participant.phoneNumber,
  ].filter(Boolean);
}

// --------------------------------------------------
// PARTICIPANT NAME HELPERS
// --------------------------------------------------

function contactFromSocket(client, aliases) {
  const stores = [
    client.contacts,
    client.store?.contacts,
    client.contactStore?.contacts,
    client.contactCache,
  ];

  for (const store of stores) {
    if (!store) continue;

    for (const jid of aliases) {
      let contact = null;

      try {
        contact =
          typeof store.get === "function"
            ? store.get(jid)
            : store[jid];
      } catch (_) {}

      if (contact) return contact;
    }
  }

  return null;
}

function nameFromContact(contact) {
  if (!contact || typeof contact !== "object") return null;

  for (const value of [
    contact.name,
    contact.notify,
    contact.pushName,
    contact.verifiedName,
    contact.displayName,
  ]) {
    if (typeof value === "string" && value.trim()) {
      return value.trim();
    }
  }

  return null;
}

async function participantName(client, participant, metadata) {
  const aliases = await expandJids(
    client,
    participantIds(participant)
  );

  let metadataParticipant = null;

  for (const candidate of metadata?.participants || []) {
    if (
      await sameWhatsAppAccount(
        client,
        [...aliases],
        participantIds(candidate)
      )
    ) {
      metadataParticipant = candidate;
      break;
    }
  }

  const contact = contactFromSocket(client, [...aliases]);

  const name =
    nameFromContact(participant) ||
    nameFromContact(metadataParticipant) ||
    nameFromContact(contact);

  if (name) return name;

  const fallbackJid =
    participant?.phoneNumber ||
    participant?.id ||
    participant?.lid ||
    metadataParticipant?.phoneNumber ||
    metadataParticipant?.id ||
    metadataParticipant?.lid;

  const number = cleanJid(fallbackJid)?.split("@")[0];

  return number ? `@${number}` : "Unknown member";
}

async function actorMentionJid(message) {
  const aliases = await expandJids(message.client, [
    message.authorPn,
    message.from,
  ]);

  return (
    [...aliases].find((jid) =>
      jid.endsWith("@s.whatsapp.net")
    ) ||
    cleanJid(message.authorPn) ||
    cleanJid(message.from)
  );
}

// --------------------------------------------------
// PDM DATE FORMAT
// --------------------------------------------------

function formatLagosDate(message) {
  let date = null;

  const raw = message.eventTimestamp;

  if (raw !== null && raw !== undefined && raw !== "") {
    const numeric = Number(raw);

    if (Number.isFinite(numeric) && numeric > 0) {
      date = new Date(
        numeric < 1e12 ? numeric * 1000 : numeric
      );
    } else {
      const parsed = new Date(raw);

      if (!Number.isNaN(parsed.getTime())) {
        date = parsed;
      }
    }
  }

  if (!date || Number.isNaN(date.getTime())) {
    date = new Date();
  }

  return new Intl.DateTimeFormat("en-GB", {
    timeZone: "Africa/Lagos",
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
    second: "2-digit",
    hour12: true,
  })
    .format(date)
    .replace(/\b(AM|PM)\b/g, (value) => value.toLowerCase());
}

// --------------------------------------------------
// PDM NOTIFICATION
// --------------------------------------------------

async function sendPdmNotification(message, targets) {
  const { client, jid, action } = message;

  try {
    const metadata = await client
      .groupMetadata(jid)
      .catch(() => null);

    const names = [];

    for (const target of targets) {
      names.push(
        await participantName(client, target, metadata)
      );
    }

    const actorJid = await actorMentionJid(message);

    const actorLabel = message.authorUsername
      ? `@${String(message.authorUsername).replace(/^@/, "")}`
      : actorJid
        ? `@${actorJid.split("@")[0]}`
        : "Unknown admin";

    const promoted = action === "promote";

    const heading = promoted
      ? "GROUP PROMOTION"
      : "GROUP DEMOTION";

    const affectedLabel = promoted
      ? "👥 *Promoted User:*"
      : "👤 *Demoted User:*";

    const actorField = promoted
      ? "Promoted By"
      : "Demoted By";

    const text =
      `*『 ${heading} 』*\n\n` +
      `${affectedLabel}\n` +
      `${names.map((name) => `• ${name}`).join("\n")}\n\n` +
      `👑 *${actorField}:* ${actorLabel}\n\n` +
      `📅 *Date:* ${formatLagosDate(message)}`;

    await client.sendMessage(jid, {
      text,
      mentions: actorJid ? [actorJid] : [],
    });
  } catch (error) {
    console.error("PDM notification error:", error);
  }
}

// --------------------------------------------------
// OWNER FAILURE NOTIFICATION
// --------------------------------------------------

async function notifyConnectedOwner(client, groupJid, reason) {
  const aliases = await expandJids(client, [
    client.user?.id,
    client.user?.lid,
  ]);

  const destination =
    [...aliases].find((jid) =>
      jid.endsWith("@s.whatsapp.net")
    ) ||
    [...aliases][0];

  const text =
    `⚠️ *GROUP PROTECTION COULD NOT COMPLETE*\n\n` +
    `Group: ${groupJid}\n` +
    `${reason}\n\n` +
    `Please check the bot's administrator permissions and the affected members' roles.`;

  if (!destination) {
    console.error(
      "Could not notify the connected owner:",
      reason
    );
    return;
  }

  try {
    await client.sendMessage(destination, { text });
  } catch (error) {
    console.error(
      "Failed to notify the connected owner:",
      error
    );
  }
}

// --------------------------------------------------
// PARTICIPANT LOOKUP
// --------------------------------------------------

async function findParticipantJid(
  client,
  metadata,
  identities,
  fallback
) {
  for (const candidate of metadata?.participants || []) {
    if (
      await sameWhatsAppAccount(
        client,
        identities,
        participantIds(candidate)
      )
    ) {
      return cleanJid(
        candidate.id ||
        candidate.lid ||
        candidate.phoneNumber
      );
    }
  }

  return cleanJid(fallback);
}

// --------------------------------------------------
// GROUP ROLE UPDATE
// --------------------------------------------------

async function updateParticipantsAndCheck(
  client,
  groupJid,
  ids,
  action
) {
  const uniqueIds = [
    ...new Set(ids.map(cleanJid).filter(Boolean)),
  ];

  if (!uniqueIds.length) return [];

  const response = await client.groupParticipantsUpdate(
    groupJid,
    uniqueIds,
    action
  );

  return uniqueIds.map((jid, index) => {
    const item = Array.isArray(response)
      ? response.find(
          (entry) => cleanJid(entry?.jid) === jid
        ) || response[index]
      : response;

    return {
      jid,
      success: String(item?.status) === "200",
      status: item?.status ?? "no status returned",
    };
  });
}

// --------------------------------------------------
// ANTI-PROMOTION / ANTI-DEMOTION ENFORCEMENT
// --------------------------------------------------

async function enforceAntiPromotionRule(
  message,
  targets,
  rule
) {
  const { client, jid } = message;

  const metadata = await client
    .groupMetadata(jid)
    .catch(() => null);

  let botIsAdmin = false;

  try {
    botIsAdmin = await isAdmin(message);
  } catch (_) {}

  if (!botIsAdmin) {
    await notifyConnectedOwner(
      client,
      jid,
      "The bot is not an administrator, so it cannot reverse the role change or demote the responsible admin."
    );

    return;
  }

  const failures = [];

  const actorIdentity = [
    message.from,
    message.authorPn,
  ].filter(Boolean);

  const actorJid = await findParticipantJid(
    client,
    metadata,
    actorIdentity,
    message.authorPn || message.from
  );

  // ANTI-PROMOTION:
  // Reverse the promotion by demoting the promoted member.
  if (rule === "antipromote") {
    const targetsToDemote = [];

    for (const target of targets) {
      // Never demote the connected owner's account.
      if (
        await isConnectedOwner(
          client,
          participantIds(target)
        )
      ) {
        continue;
      }

      const targetJid = await findParticipantJid(
        client,
        metadata,
        participantIds(target),
        target?.id ||
          target?.lid ||
          target?.phoneNumber
      );

      if (targetJid) {
        targetsToDemote.push(targetJid);
      }
    }

    if (targetsToDemote.length) {
      try {
        const results = await updateParticipantsAndCheck(
          client,
          jid,
          targetsToDemote,
          "demote"
        );

        for (const result of results) {
          if (!result.success) {
            failures.push(
              `Could not demote promoted member ${result.jid} (status: ${result.status}).`
            );
          }
        }
      } catch (error) {
        failures.push(
          `Could not reverse the promotion(s): ${error.message}`
        );
      }
    }
  }

  // ANTI-DEMOTION:
  // Restore the demoted administrator.
  else if (rule === "antidemote") {
    const targetsToPromote = [];

    for (const target of targets) {
      const targetJid = await findParticipantJid(
        client,
        metadata,
        participantIds(target),
        target?.id ||
          target?.lid ||
          target?.phoneNumber
      );

      if (targetJid) {
        targetsToPromote.push(targetJid);
      }
    }

    if (targetsToPromote.length) {
      try {
        const results = await updateParticipantsAndCheck(
          client,
          jid,
          targetsToPromote,
          "promote"
        );

        for (const result of results) {
          if (!result.success) {
            failures.push(
              `Could not restore administrator ${result.jid} (status: ${result.status}).`
            );
          }
        }
      } catch (error) {
        failures.push(
          `Could not restore the demoted administrator(s): ${error.message}`
        );
      }
    }
  }

  // Demote the administrator responsible for the prohibited action.
  if (!actorJid) {
    failures.push(
      "Could not identify the person who initiated the role change, so that admin could not be demoted."
    );
  } else if (
    !(await isConnectedOwner(client, actorIdentity))
  ) {
    try {
      const results = await updateParticipantsAndCheck(
        client,
        jid,
        [actorJid],
        "demote"
      );

      for (const result of results) {
        if (!result.success) {
          failures.push(
            `Could not demote the responsible admin ${result.jid} (status: ${result.status}).`
          );
        }
      }
    } catch (error) {
      failures.push(
        `Could not demote the responsible admin: ${error.message}`
      );
    }
  }

  if (failures.length) {
    await notifyConnectedOwner(
      client,
      jid,
      failures.join("\n")
    );
  }
}

// --------------------------------------------------
// STICKER COMMANDS
// --------------------------------------------------

Module(
  {
    pattern: "stickcmd ?(.*)",
    fromMe: true,
    desc: Lang.STICKCMD_DESC,
    usage: ".stickcmd .kick",
    warn: Lang.STICKCMD_WARN,
    use: "utility",
  },
  async (message, match) => {
    if (
      !match[1] ||
      !message.reply_message ||
      !message.reply_message.sticker
    ) {
      return await message.sendReply(
        Lang.STICKCMD_NEED.format(helpPrefix())
      );
    }

    try {
      await stickcmd.set(
        match[1],
        await extractData(message)
      );
    } catch {
      return await message.sendReply(Lang.FAILED);
    }

    await message.client.sendMessage(
      message.jid,
      {
        text: Lang.STICKED.format(match[1]),
      },
      {
        quoted: message.quoted,
      }
    );
  }
);

Module(
  {
    pattern: "unstick ?(.*)",
    fromMe: true,
    desc: Lang.UNSTICK_DESC,
    usage: ".unstick kick",
    use: "utility",
  },
  async (message, match) => {
    if (
      message.reply_message &&
      message.reply_message.sticker
    ) {
      let deleted = await stickcmd.delete(
        await extractData(message),
        "file"
      );

      if (deleted) {
        return await message.client.sendMessage(
          message.jid,
          {
            text: Lang.UNSTICKED,
          },
          {
            quoted: message.quoted,
          }
        );
      }

      if (!deleted && match[1]) {
        var delete_again = await stickcmd.delete(
          match[1],
          "command"
        );

        if (delete_again) {
          return await message.sendReply(
            Lang.UNSTICKED_CMD.format(match[1])
          );
        }

        if (!delete_again) {
          return await message.sendReply(
            Lang.NO_STICKER_CMD
          );
        }
      }

      if (!deleted && !match[1]) {
        return await message.send(Lang.NO_STICKER);
      }
    } else if (match[1] && !message.reply_message) {
      let deleted = await stickcmd.delete(
        match[1],
        "command"
      );

      if (deleted) {
        return await message.sendReply(
          Lang.UNSTICKED_CMD_OK.format(match[1])
        );
      }

      if (!deleted) {
        return await message.sendReply(Lang.NO_CMD);
      }
    } else {
      return await message.sendReply(
        Lang.UNSTICK_NEED.format(helpPrefix())
      );
    }
  }
);

Module(
  {
    pattern: "getstick ?(.*)",
    fromMe: true,
    desc: Lang.GETSTICK_DESC,
    use: "utility",
  },
  async (message, match) => {
    const all = await stickcmd.get();

    const commands = all.map(
      (element) => element.dataValues.command
    );

    const msg = commands.join("_\n_");

    await message.sendReply(
      Lang.STICKIFIED.format(msg)
    );
  }
);

// --------------------------------------------------
// AUTOMUTE
// --------------------------------------------------

Module(
  {
    pattern: "automute ?(.*)",
    adminOnly: true,
    fromMe: false,
    warn: Lang.IST_WARN,
    use: "group",
  },
  async (message, match) => {
    if (!(await groupAdminGuard(message))) return;

    const input = match[1]?.trim().toLowerCase();

    if (!input) {
      return await message.sendReply(
        Lang.AUTOMUTE_FORMAT.replaceAll(
          "{p}",
          helpPrefix()
        )
      );
    }

    if (input === "off") {
      await automute.delete(message.jid);

      return await message.sendReply(
        Lang.AUTOMUTE_OFF
      );
    }

    const time = parseTime(input);

    if (!time) {
      return await message.sendReply(
        Lang.AUTOMUTE_BAD_TIME.replaceAll(
          "{p}",
          helpPrefix()
        )
      );
    }

    const admin = await isAdmin(message);

    if (!admin) {
      return await message.sendReply(Lang.NOT_ADMIN);
    }

    await automute.set(message.jid, time);

    await message.sendReply(
      Lang.AUTOMUTE_SET.format(tConvert(time))
    );
  }
);

// --------------------------------------------------
// AUTOUNMUTE
// --------------------------------------------------

Module(
  {
    pattern: "autounmute ?(.*)",
    adminOnly: true,
    fromMe: false,
    warn: Lang.IST_WARN,
    use: "group",
  },
  async (message, match) => {
    if (!(await groupAdminGuard(message))) return;

    const input = match[1]?.trim().toLowerCase();

    if (!input) {
      return await message.sendReply(
        Lang.AUTOUNMUTE_FORMAT.replaceAll(
          "{p}",
          helpPrefix()
        )
      );
    }

    if (input === "off") {
      await autounmute.delete(message.jid);

      return await message.sendReply(
        Lang.AUTOUNMUTE_OFF
      );
    }

    const time = parseTime(input);

    if (!time) {
      return await message.sendReply(
        Lang.AUTOUNMUTE_BAD_TIME.replaceAll(
          "{p}",
          helpPrefix()
        )
      );
    }

    const admin = await isAdmin(message);

    if (!admin) {
      return await message.sendReply(
        Lang.NOT_ADMIN_BOLD
      );
    }

    await autounmute.set(message.jid, time);

    await message.sendReply(
      Lang.AUTOUNMUTE_SET.format(tConvert(time))
    );
  }
);

// --------------------------------------------------
// GET MUTE
// --------------------------------------------------

Module(
  {
    pattern: "getmute ?(.*)",
    adminOnly: true,
    fromMe: false,
    use: "group",
  },
  async (message, match) => {
    const adminAccess =
      message.isGroup &&
      adminAccessFor(message.jid) &&
      (await isAdmin(message, message.sender));

    if (!message.fromOwner && !adminAccess) return;

    let mute = await automute.get();

    const unmute = await autounmute.get();

    if (!message.fromOwner) {
      mute = mute.filter(
        (m) => m.chat === message.jid
      );
    }

    let msg = "";

    for (const [index, row] of mute.entries()) {
      const temp = unmute.find(
        (element) => element.chat === row.chat
      );

      const subject =
        (await getGroupName(message.client, row.chat)) ||
        Lang.UNKNOWN_GROUP;

      msg += Lang.MUTE_ITEM.format(
        index + 1,
        subject,
        tConvert(row.time),
        tConvert(temp?.time || Lang.NOT_SET)
      );
    }

    if (!msg) {
      return await message.sendReply(Lang.NO_MUTES);
    }

    await message.sendReply(
      Lang.MUTES_HEADER + msg
    );
  }
);

// --------------------------------------------------
// ANTIFAKE
// --------------------------------------------------

Module(
  {
    pattern: "antifake ?(.*)",
    adminOnly: true,
    fromMe: false,
    use: "group",
  },
  async (message, match) => {
    if (!(await groupAdminGuard(message))) return;

    const input = match[1]?.trim().toLowerCase();

    if (input === "on") {
      if (!(await isAdmin(message))) {
        return await message.sendReply(
          Lang.NOT_ADMIN_EXCL
        );
      }

      await antifake.set(message.jid);

      return await message.sendReply(
        Lang.ANTIFAKE_ON
      );
    }

    if (input === "allow") {
      return await message.sendReply(
        Lang.ANTIFAKE_ALLOWED.format(config.ALLOWED)
      );
    }

    if (input === "off") {
      await antifake.delete(message.jid);

      return await message.sendReply(
        Lang.ANTIFAKE_OFF
      );
    }

    const prefix = helpPrefix();

    await message.sendReply(
      Lang.ANTIFAKE_HELP.replaceAll("{p}", prefix)
    );
  }
);

// --------------------------------------------------
// GROUP UPDATE EVENT HANDLER
// --------------------------------------------------

Module(
  {
    on: "group-update",
    fromMe: false,
  },
  async (message, match) => {
    const { action, jid, client } = message;

    const targets = message.participant || [];

    const listed = async (store) =>
      (await store.get()).some(
        (data) => data.jid === jid
      );

    // ----------------------------------------------
    // PROMOTION / DEMOTION
    // ----------------------------------------------

    if (
      (action === "promote" || action === "demote") &&
      (message.from || message.authorPn) &&
      targets.length
    ) {
      const actorIsOwner = await isConnectedOwner(
        client,
        [
          message.from,
          message.authorPn,
        ]
      );

      // The connected owner is exempt.
      // Sudo users are intentionally not exempt.

      if (
        !actorIsOwner &&
        (await listed(pdm))
      ) {
        await sendPdmNotification(
          message,
          targets
        );
      }

      if (
        !actorIsOwner &&
        action === "promote" &&
        (await listed(antipromote))
      ) {
        await enforceAntiPromotionRule(
          message,
          targets,
          "antipromote"
        );

        return;
      }

      if (
        !actorIsOwner &&
        action === "demote" &&
        (await listed(antidemote))
      ) {
        await enforceAntiPromotionRule(
          message,
          targets,
          "antidemote"
        );

        return;
      }
    }

    // ----------------------------------------------
    // ANTIFAKE AND MEMBER JOINING
    // ----------------------------------------------

    let greeted = targets;

    if (
      action === "add" &&
      targets.length &&
      (await listed(antifake))
    ) {
      const allowed = (config.ALLOWED || "").split(",");

      const fakes = targets.filter((target) => {
        const phone =
          target.phoneNumber ||
          (
            target.id?.endsWith("@s.whatsapp.net")
              ? target.id
              : ""
          );

        const number = phone
          .split("@")[0]
          .split(":")[0];

        return number && isFake(number, allowed);
      });

      if (fakes.length) {
        if (!(await isAdmin(message))) return;

        for (const fake of fakes) {
          await kickMember(
            client,
            jid,
            fake.id
          );
        }

        greeted = targets.filter(
          (target) => !fakes.includes(target)
        );

        if (!greeted.length) return;
      }
    }

    // ----------------------------------------------
    // WELCOME MESSAGE
    // ----------------------------------------------

    if (action === "add") {
      const welcomeData = await welcome.get(jid);

      if (welcomeData && welcomeData.enabled) {
        try {
          const parsedMessage =
            await parseWelcomeMessage(
              welcomeData.message,
              message,
              greeted
            );

          if (parsedMessage) {
            await sendWelcomeMessage(
              message,
              parsedMessage
            );
          }
        } catch (error) {
          console.error(
            "Error sending welcome message:",
            error
          );
        }
      }
    }

    // ----------------------------------------------
    // GOODBYE MESSAGE
    // ----------------------------------------------

    if (action === "remove") {
      const goodbyeData = await goodbye.get(jid);

      if (goodbyeData && goodbyeData.enabled) {
        try {
          const parsedMessage =
            await parseWelcomeMessage(
              goodbyeData.message,
              message,
              message.participant
            );

          if (parsedMessage) {
            await sendWelcomeMessage(
              message,
              parsedMessage
            );
          }
        } catch (error) {
          console.error(
            "Error sending goodbye message:",
            error
          );
        }
      }
    }
  }
);
