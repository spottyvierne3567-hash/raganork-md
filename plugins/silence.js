'use strict';

/**
 * Raganork-MD / Baileys — Silence (auto-delete) plugin
 *
 * Commands:
 *   .silence                         Show help
 *   .silence                         Reply to a user's message to silence them
 *   .silence on @user                Silence a user
 *   .silence off @user               Unsilence a user
 *   .silence list                    List silenced users in this group
 *   .silence status @user            Check a user's silence status
 *   .silence ban @admin              Owner-only: block an admin from using this plugin
 *   .silence unban @admin            Owner-only: restore that admin's access
 *
 * The owner and connected bot are always protected; only the owner can silence sudo users.
 * Silence lists are persisted per group and per connected bot account.
 */

const { Module } = require('../main');
const { DataTypes } = require('sequelize');
const config = require('../config');
const { isAdmin, mentionjid } = require('./utils');

// These are optional in older Raganork-MD versions. When available, they add
// account-aware database scoping and the bot's current account context.
let scoping = null;
let context = null;

try {
  scoping = require('../core/db/scoped');
} catch (_) {}

try {
  context = require('../core/context');
} catch (_) {}

// The exact owner LID supplied for this bot. Do not strip digits from a LID:
// a LID is an opaque WhatsApp identity, not a phone number.
const OWNER_LIDS = ['43877822148860@lid'];

// Retained from the original plugin as a secondary owner identity.
const OWNER_NUMBERS = ['2349138627173'];

const HELP = [
  '*SILENCE — GROUP MODERATION*',
  '',
  '*SILENCING MEMBERS*',
  '`.silence` — show this help, or reply to a member’s message with `.silence` to silence them.',
  '`.silence on @user` — silence a tagged member. You can also reply to their message with `.silence on`.',
  '`.silence off @user` — remove a member’s silence. You can also reply to their message with `.silence off`.',
  '`.silence list` — list all currently silenced members in this group.',
  '`.silence status @user` — check a member’s silence status; replying to their message also works.',
  '',
  '*RESTRICTING ACCESS TO SILENCE*',
  '`.silence ban @admin` — owner/sudo only: prevent that account from using Silence commands in this group. Reply to their message with `.silence ban` to target them instead.',
  '`.silence unban @admin` — owner/sudo only: restore that account’s access. Reply to their message with `.silence unban` to target them instead.',
  '`.silence ban list` — owner/sudo only: list accounts currently restricted from using Silence in this group.',
  '',
  '*PERMISSIONS & LIMITATIONS*',
  '_Group admins can manage silencing and view the silenced-member list. Only the bot owner and configured sudo accounts can ban, unban, or view the ban list._',
  '_A Silence ban blocks use of this plugin’s commands; it does not stop the person from chatting normally in the group._',
  '_Silence and ban records are kept separately for each group and connected bot account. The silenced-member list and the ban list show different things._',
  '_New messages from a silenced member are automatically deleted. Older messages are not removed retroactively._',
  '_The bot must be a group admin for automatic message deletion to work. If it is not an admin, it cannot delete members’ messages._',
  '_The owner and bot account cannot be silenced. Configured sudo accounts are protected from everyone except the owner; only the owner can silence a sudo account. The owner, sudo accounts, and bot account cannot be banned from Silence._',
].join('\n');

const SilencedUser = config.sequelize.define('silence_plugin_users', {
  accountId: { type: DataTypes.STRING, allowNull: true },
  chatJid: { type: DataTypes.STRING, allowNull: false },
  userJid: { type: DataTypes.STRING, allowNull: false },
});

const BannedAdmin = config.sequelize.define('silence_banned_admins', {
  accountId: { type: DataTypes.STRING, allowNull: true },
  chatJid: { type: DataTypes.STRING, allowNull: false },
  userJid: { type: DataTypes.STRING, allowNull: false },
});

if (scoping && typeof scoping.scoped === 'function') {
  scoping.scoped(SilencedUser);
  scoping.scoped(BannedAdmin);
}

let databaseReady = null;
const legacyChatsClaimed = new Set();
const deleteErrorLogTimes = new Map();

function normalizeJid(value) {
  if (typeof value !== 'string') return '';

  const jid = value.trim().toLowerCase();
  if (!jid) return '';

  const at = jid.lastIndexOf('@');
  if (at === -1) return jid.replace(/:\d+$/, '');

  const local = jid.slice(0, at).split(':')[0];
  let server = jid.slice(at + 1);

  // WhatsApp may expose the same phone account using either domain.
  if (server === 'c.us') server = 's.whatsapp.net';

  return `${local}@${server}`;
}

function asJid(value) {
  if (typeof value !== 'string' && typeof value !== 'number') return '';

  const raw = String(value).trim();
  if (!raw) return '';
  if (raw.includes('@')) return normalizeJid(raw);

  // Convert plain numeric phone identifiers only. Never reinterpret an @lid.
  const digits = raw.replace(/[^0-9]/g, '');
  return digits ? `${digits}@s.whatsapp.net` : '';
}

function participantAliases(participant) {
  const aliases = new Set();
  if (!participant || typeof participant !== 'object') return aliases;

  for (const value of [
    participant.id,
    participant.jid,
    participant.lid,
    participant.phoneNumber,
    participant.phone_number,
  ]) {
    const jid = asJid(value);
    if (jid) aliases.add(jid);
  }

  return aliases;
}

function getAccountId(message) {
  try {
    if (context && typeof context.accountId === 'function') {
      const current = context.accountId();
      if (current !== undefined && current !== null && String(current)) {
        return String(current);
      }
    }
  } catch (_) {}

  const accountJid = normalizeJid(
    message?.client?.user?.id || message?.client?.user?.lid || ''
  );

  return accountJid || 'default';
}

function chatWhere(message) {
  return {
    accountId: getAccountId(message),
    chatJid: message.jid,
  };
}

async function ensureTables(message) {
  if (!databaseReady) {
    databaseReady = Promise.all([
      SilencedUser.sync(),
      BannedAdmin.sync(),
    ]).catch((error) => {
      databaseReady = null;
      throw error;
    });
  }

  await databaseReady;

  // Older copies of this plugin may have saved rows with accountId = null.
  // Claim those legacy rows for this account once when account scoping is not
  // available; new rows are always written with an explicit accountId.
  if (!scoping || typeof scoping.scoped !== 'function') {
    const accountId = getAccountId(message);
    const claimKey = `${accountId}:${message.jid}`;

    if (!legacyChatsClaimed.has(claimKey)) {
      await Promise.all([
        SilencedUser.update(
          { accountId },
          { where: { accountId: null, chatJid: message.jid } }
        ),
        BannedAdmin.update(
          { accountId },
          { where: { accountId: null, chatJid: message.jid } }
        ),
      ]);
      legacyChatsClaimed.add(claimKey);
    }
  }
}

function configuredOwnerJids() {
  const ownerJids = new Set();

  for (const jid of OWNER_LIDS) {
    const normalized = normalizeJid(jid);
    if (normalized) ownerJids.add(normalized);
  }

  for (const number of OWNER_NUMBERS) {
    const normalized = asJid(number);
    if (normalized) ownerJids.add(normalized);
  }

  return ownerJids;
}

function configuredProtectedJids(message) {
  // The owner and connected bot are always immune to being silenced.
  // Sudo users are protected from other admins, but the owner may silence them.
  const protectedJids = configuredOwnerJids();

  const botUser = message?.client?.user || {};
  for (const value of [botUser.id, botUser.lid, botUser.jid]) {
    const normalized = asJid(value);
    if (normalized) protectedJids.add(normalized);
  }

  return protectedJids;
}

function configuredSudoJids() {
  const sudo = config.SUDO;
  const sudoEntries = Array.isArray(sudo)
    ? sudo
    : typeof sudo === 'string'
      ? sudo.split(',')
      : [];

  const sudoJids = new Set();
  for (const entry of sudoEntries) {
    const normalized = asJid(entry);
    if (normalized) sudoJids.add(normalized);
  }

  return sudoJids;
}

async function participantInfo(jid, message) {
  const normalized = normalizeJid(jid);
  const aliases = new Set(normalized ? [normalized] : []);

  if (!message?.isGroup || !message?.client || typeof message.client.groupMetadata !== 'function') {
    return { participant: null, aliases };
  }

  try {
    const metadata = await message.client.groupMetadata(message.jid);
    const participants = Array.isArray(metadata?.participants)
      ? metadata.participants
      : [];

    const participant = participants.find((item) =>
      participantAliases(item).has(normalized)
    );

    if (participant) {
      for (const alias of participantAliases(participant)) aliases.add(alias);
    }

    return { participant: participant || null, aliases };
  } catch (_) {
    // Exact JID checks still work if metadata is temporarily unavailable.
    return { participant: null, aliases };
  }
}

async function matchesConfiguredJids(jid, message, configuredJids) {
  const directJid = normalizeJid(jid);
  if (directJid && configuredJids.has(directJid)) return true;

  // Resolve LID/phone aliases through group participant metadata.
  const info = await participantInfo(jid, message);
  for (const alias of info.aliases) {
    if (configuredJids.has(alias)) return true;
  }

  return false;
}

async function isProtectedJid(jid, message) {
  return matchesConfiguredJids(jid, message, configuredProtectedJids(message));
}

async function isOwnerJid(jid, message) {
  return matchesConfiguredJids(jid, message, configuredOwnerJids());
}

async function isSudoJid(jid, message) {
  return matchesConfiguredJids(jid, message, configuredSudoJids());
}

async function isPrivilegedJid(jid, message) {
  const privilegedJids = configuredProtectedJids(message);
  for (const sudoJid of configuredSudoJids()) privilegedJids.add(sudoJid);
  return matchesConfiguredJids(jid, message, privilegedJids);
}

async function isPrivilegedSender(message) {
  if (message.fromOwner) return true;
  return isPrivilegedJid(message.sender, message);
}

function participantStorageJid(info, fallbackJid) {
  const participant = info?.participant;
  const preferred = participant?.id || participant?.jid || participant?.lid;
  return normalizeJid(preferred || fallbackJid);
}

async function resolveTarget(message) {
  const mentioned = Array.isArray(message.mention)
    ? message.mention.find((jid) => typeof jid === 'string' && jid.trim())
    : null;
  const replied = message.reply_message?.jid;
  const rawJid = mentioned || replied;

  if (!rawJid) return null;

  const info = await participantInfo(rawJid, message);
  return {
    jid: participantStorageJid(info, rawJid),
    aliases: info.aliases,
  };
}

async function findRecordByJid(Model, message, jid) {
  const base = chatWhere(message);
  const normalized = normalizeJid(jid);

  let record = await Model.findOne({
    where: { ...base, userJid: normalized },
  });
  if (record) return record;

  // A user may appear under a LID in one event and a phone JID in another.
  // This fallback is used only for command operations, not for every message.
  const info = await participantInfo(jid, message);
  if (info.aliases.size <= 1) return null;

  const records = await Model.findAll({ where: base });
  record = records.find((item) => info.aliases.has(normalizeJid(item.userJid)));
  return record || null;
}

function targetMention(jid) {
  return mentionjid(jid);
}

function logDeleteFailure(message, error) {
  const key = message.jid;
  const now = Date.now();
  const lastLogged = deleteErrorLogTimes.get(key) || 0;

  // Avoid flooding Railway logs if the bot loses admin permissions.
  if (now - lastLogged >= 60_000) {
    deleteErrorLogTimes.set(key, now);
    console.error(
      '[silence] Could not delete a silenced member message in',
      key,
      error?.message || error
    );
  }
}

Module(
  {
    pattern: 'silence ?(.*)',
    fromMe: false,
    desc: 'Automatically delete messages from selected group members',
    usage: '.silence | .silence on/off @user | .silence list | .silence status @user',
    use: 'group',
  },
  async (message, match) => {
    if (!message.isGroup) {
      return await message.sendReply('_Silence is available in groups only._');
    }

    await ensureTables(message);

    const senderIsPrivileged = await isPrivilegedSender(message);
    const senderIsAdmin = senderIsPrivileged || await isAdmin(message, message.sender);

    if (!senderIsAdmin) {
      return await message.sendReply(
        '_Only group admins can manage Silence. Regular members cannot silence anyone._'
      );
    }

    const input = String(match?.[1] || '').trim();
    const parts = input ? input.split(/\s+/) : [];
    const first = (parts[0] || '').toLowerCase();
    const knownActions = new Set(['on', 'off', 'list', 'status', 'ban', 'unban', 'help']);
    const target = await resolveTarget(message);

    let action;
    if (knownActions.has(first)) {
      action = first;
    } else if (input || target) {
      // Allows both .silence @user and .silence as a reply to a user's message.
      action = 'on';
    } else {
      action = 'help';
    }

    // An admin previously blocked by the owner cannot use this plugin.
    if (!senderIsPrivileged) {
      const senderBan = await findRecordByJid(BannedAdmin, message, message.sender);
      if (senderBan) {
        return await message.sendReply(
          '_Your access to the Silence command has been disabled by the bot owner._'
        );
      }
    }

    if (action === 'help') {
      return await message.sendReply(HELP);
    }

    if (action === 'list') {
      const records = await SilencedUser.findAll({ where: chatWhere(message) });

      if (!records.length) {
        return await message.sendReply('_No members are currently silenced in this group._');
      }

      const mentions = records.map((record) => record.userJid);
      const lines = records.map(
        (record, index) => `${index + 1}. ${targetMention(record.userJid)}`
      );

      return await message.send(
        `*SILENCED MEMBERS — ${records.length}*\n\n${lines.join('\n')}`,
        'text',
        { mentions }
      );
    }

    if (action === 'status') {
      if (!target) {
        return await message.sendReply(
          '_Tag a member or reply to their message: `.silence status @user`._'
        );
      }

      const record = await findRecordByJid(SilencedUser, message, target.jid);
      return await message.sendReply(
        record
          ? `_${targetMention(target.jid)} is currently silenced in this group._`
          : `_${targetMention(target.jid)} is not silenced in this group._`
      );
    }

    if (action === 'ban' || action === 'unban') {
      if (!senderIsPrivileged) {
        return await message.sendReply(
          '_Only the bot owner or sudo users can restrict an admin’s access to Silence._'
        );
      }

      if (action === 'ban' && (parts[1] || '').toLowerCase() === 'list') {
        const records = await BannedAdmin.findAll({ where: chatWhere(message) });

        if (!records.length) {
          return await message.sendReply('_No accounts are currently restricted from using Silence in this group._');
        }

        const mentions = records.map((record) => record.userJid);
        const lines = records.map(
          (record, index) => `${index + 1}. ${targetMention(record.userJid)}`
        );

        return await message.send(
          `*SILENCE-RESTRICTED ACCOUNTS — ${records.length}*\n\n${lines.join('\n')}`,
          'text',
          { mentions }
        );
      }

      if (!target) {
        return await message.sendReply(
          `_Tag an admin or reply to their message: \`.silence ${action} @admin\`._`
        );
      }

      if (action === 'ban' && await isPrivilegedJid(target.jid, message)) {
        return await message.sendReply(
          '_Nice try. The owner, sudo accounts and the bot account are protected._'
        );
      }

      const existing = await findRecordByJid(BannedAdmin, message, target.jid);

      if (action === 'ban') {
        if (existing) {
          return await message.sendReply(
            `_${targetMention(target.jid)} is already restricted from using Silence._`
          );
        }

        await BannedAdmin.create({
          ...chatWhere(message),
          userJid: target.jid,
        });

        return await message.send(
          `_${targetMention(target.jid)} can no longer use the Silence command._`,
          'text',
          { mentions: [target.jid] }
        );
      }

      if (!existing) {
        return await message.sendReply(
          `_${targetMention(target.jid)} does not have a Silence restriction._`
        );
      }

      await existing.destroy();
      return await message.send(
        `_${targetMention(target.jid)} can use the Silence command again._`,
        'text',
        { mentions: [target.jid] }
      );
    }

    if (action !== 'on' && action !== 'off') {
      return await message.sendReply(HELP);
    }

    if (!target) {
      return await message.sendReply(
        `_Tag a member or reply to their message. Use \`.silence\` for help._`
      );
    }

    if (action === 'on') {
      // The owner and bot can never be silenced. Sudo users are protected from
      // other admins, but the actual owner can silence them when necessary.
      if (
        await isProtectedJid(target.jid, message) ||
        (await isSudoJid(target.jid, message) && !(await isOwnerJid(message.sender, message)))
      ) {
        return await message.sendReply(
          '_Nice try. The owner, sudo accounts and the bot account are protected and cannot be silenced._'
        );
      }

      if (!await isAdmin(message)) {
        return await message.sendReply(
          '_I need to be a group admin before I can delete members’ messages. Promote me, then try again._'
        );
      }

      const existing = await findRecordByJid(SilencedUser, message, target.jid);
      if (existing) {
        return await message.sendReply(
          `_${targetMention(target.jid)} is already silenced in this group._`
        );
      }

      await SilencedUser.create({
        ...chatWhere(message),
        userJid: target.jid,
      });

      return await message.send(
        `_Silence enabled for ${targetMention(target.jid)}. Their messages in this group will be deleted automatically._`,
        'text',
        { mentions: [target.jid] }
      );
    }

    const existing = await findRecordByJid(SilencedUser, message, target.jid);
    if (!existing) {
      return await message.sendReply(
        `_${targetMention(target.jid)} is not currently silenced in this group._`
      );
    }

    await existing.destroy();
    return await message.send(
      `_Silence disabled for ${targetMention(target.jid)}. They can send messages in this group again._`,
      'text',
      { mentions: [target.jid] }
    );
  }
);

// Intercept every incoming message type (text, media, stickers, etc.) and
// revoke it when its sender is on this group's silence list.
Module(
  {
    on: 'message',
    fromMe: false,
  },
  async (message) => {
    try {
      if (!message?.isGroup || message.fromBot || message.fromMe || !message.sender) return;

      // Protect only the owner and connected bot. Do not skip message.fromOwner
      // here because Raganork may also mark sudo users that way; sudo users are
      // intentionally valid silence targets.
      const senderJid = normalizeJid(message.sender);
      if (await isProtectedJid(message.sender, message)) return;

      await ensureTables(message);

      let record = await SilencedUser.findOne({
        where: {
          ...chatWhere(message),
          userJid: senderJid,
        },
      });

      // If WhatsApp presents this sender using the alternate LID/phone JID,
      // compare the participant aliases against the group's existing records.
      // This fallback runs only when the exact lookup did not match.
      if (!record) {
        const records = await SilencedUser.findAll({ where: chatWhere(message) });
        if (!records.length) return;

        const senderInfo = await participantInfo(message.sender, message);
        record = records.find((item) =>
          senderInfo.aliases.has(normalizeJid(item.userJid))
        ) || null;
      }

      if (!record) return;

      const messageKey = message.data?.key;
      if (!messageKey || !message.client || typeof message.client.sendMessage !== 'function') {
        return;
      }

      // Baileys deletes for everyone when the original message key is supplied.
      await message.client.sendMessage(message.jid, { delete: messageKey });
    } catch (error) {
      logDeleteFailure(message, error);
    }
  }
);
