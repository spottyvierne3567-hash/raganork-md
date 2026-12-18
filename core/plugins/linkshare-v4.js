'use strict';

/**
 * Raganork-MD / Baileys — Link Share
 *
 * .linkshare <URL> [| <caption>] [| <minutes>]
 *
 * Owner/sudo-only group command. Sends a clean, clickable link (with an
 * optional custom caption and auto-delete timer in minutes) and notifies
 * all non-admin members using hidden mentions (hidetag).
 */

const { Module } = require('../main');
const { helpPrefix } = require('../core/plugins/registry');
const net = require('node:net');

const COMMAND_TAG = '[linkshare]';
const MAX_URL_LENGTH = 2048;

const HELP = [
  '*LINK SHARE*',
  '',
  `\`${helpPrefix()}linkshare <URL>\` — Share a link in the group and notify all non-admin members.`,
  `\`${helpPrefix()}linkshare <URL> | <caption>\` — Share a link with a custom message above it.`,
  `\`${helpPrefix()}linkshare <URL> | <minutes>\` — Share a link and auto-delete it after the given minutes (e.g. 120).`,
  `\`${helpPrefix()}linkshare <URL> | <caption> | <minutes>\` — Combine a custom caption and auto-delete timer.`,
  '',
  'Group admins and the bot account are excluded from the hidden notification.',
].join('\n');

/** Convert WhatsApp PN/LID identifiers to a stable comparison form. */
function normalizeJid(value) {
  if (value === undefined || value === null) return '';

  let raw = String(value).trim().toLowerCase();
  if (!raw) return '';

  // Participant phoneNumber fields can be plain numeric strings.
  if (!raw.includes('@')) {
    const digits = raw.replace(/\D/g, '');
    return digits ? `${digits}@s.whatsapp.net` : '';
  }

  const at = raw.lastIndexOf('@');
  const local = raw.slice(0, at).split(':')[0];
  let server = raw.slice(at + 1);
  if (server === 'c.us') server = 's.whatsapp.net';

  return local && server ? `${local}@${server}` : '';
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
    const jid = normalizeJid(value);
    if (jid) aliases.add(jid);
  }

  return aliases;
}

function connectedBotAliases(client) {
  const aliases = new Set();
  const user = client?.user || {};

  for (const value of [user.id, user.lid, user.jid]) {
    const jid = normalizeJid(value);
    if (jid) aliases.add(jid);
  }

  return aliases;
}

function participantJid(participant) {
  // Baileys v7 exposes the participant's active identifier as `id`.
  // Fall back through alternate fields for fork/version compatibility.
  for (const value of [
    participant?.id,
    participant?.jid,
    participant?.lid,
    participant?.phoneNumber,
    participant?.phone_number,
  ]) {
    const jid = normalizeJid(value);
    if (jid) return jid;
  }
  return '';
}

function isGroupAdmin(participant) {
  return Boolean(
    participant?.admin ||
    participant?.isAdmin ||
    participant?.isSuperAdmin ||
    participant?.is_super_admin
  );
}

/**
 * Normalize and validate a URL without fetching it. A bare domain is treated
 * as HTTPS. Local/private-style hosts and IP literals are rejected.
 */
function normalizeShareUrl(input) {
  let value = String(input || '').trim();

  // Support a common pasted form: <https://example.com/path>
  if (value.startsWith('<') && value.endsWith('>')) {
    value = value.slice(1, -1).trim();
  }

  if (!value) {
    return { error: 'Please provide a URL. Example: `.linkshare https://example.com`' };
  }

  if (value.length > MAX_URL_LENGTH) {
    return { error: `The URL is too long. Please keep it under ${MAX_URL_LENGTH} characters.` };
  }

  if (/\s|[\u0000-\u001f\u007f]/u.test(value)) {
    return { error: 'The URL contains spaces or control characters. Send one URL only.' };
  }

  if (!/^https?:\/\//i.test(value)) {
    value = `https://${value}`;
  }

  let parsed;
  try {
    parsed = new URL(value);
  } catch (_) {
    return { error: 'That does not look like a valid URL. Please check it and try again.' };
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { error: 'Only HTTP and HTTPS links are supported.' };
  }

  if (!parsed.hostname || parsed.username || parsed.password) {
    return { error: 'The URL must have a valid public host and must not contain embedded login credentials.' };
  }

  const hostname = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  const ipVersion = net.isIP(hostname);
  const localHost =
    hostname === 'localhost' ||
    hostname.endsWith('.localhost') ||
    hostname.endsWith('.local') ||
    hostname.endsWith('.internal') ||
    !hostname.includes('.');

  if (ipVersion || localHost) {
    return { error: 'Please use a normal public website domain rather than a local or raw IP address.' };
  }

  return { url: parsed.href };
}

function getNonAdminRecipients(participants, client) {
  const botAliases = connectedBotAliases(client);
  const recipients = [];
  const seenAliases = new Set();

  for (const participant of participants) {
    if (!participant || typeof participant !== 'object') continue;
    if (isGroupAdmin(participant)) continue;

    const aliases = participantAliases(participant);
    if (!aliases.size) continue;

    // Never mention the connected bot
    if ([...aliases].some((jid) => botAliases.has(jid))) continue;

    // Avoid duplicate notifications for overlapping PN/LID metadata
    if ([...aliases].some((jid) => seenAliases.has(jid))) continue;

    const jid = participantJid(participant);
    if (!jid) continue;

    recipients.push(jid);
    for (const alias of aliases) seenAliases.add(alias);
    seenAliases.add(jid);
  }

  return recipients;
}

Module(
  {
    pattern: 'linkshare ?([\s\S]*)',
    fromMe: true,
    use: 'owner',
    desc: 'Share a link in a group with an optional caption, auto-delete timer, and hidden tag for all non-admin members.',
    usage: '.linkshare <URL> | [optional caption] | [optional minutes]',
  },
  async (message, match) => {
    try {
      if (!message?.isGroup || !String(message?.jid || '').endsWith('@g.us')) {
        return await message.sendReply('_This command can only be used in groups._');
      }

      const rawInput = String(match?.[1] || '').trim();
      if (!rawInput) {
        return await message.sendReply(HELP);
      }

      const parts = rawInput.split('|').map((part) => part.trim());
      const urlInput = parts[0] || '';
      let customCaption = '';
      let deleteMinutes = 0;

      if (parts.length === 2) {
        if (/^\d+$/.test(parts[1])) {
          deleteMinutes = parseInt(parts[1], 10);
        } else {
          customCaption = parts[1];
        }
      } else if (parts.length >= 3) {
        const lastPart = parts[parts.length - 1];
        if (/^\d+$/.test(lastPart)) {
          deleteMinutes = parseInt(lastPart, 10);
          customCaption = parts.slice(1, -1).join(' | ').trim();
        } else {
          customCaption = parts.slice(1).join(' | ').trim();
        }
      }

      const parsed = normalizeShareUrl(urlInput);
      if (!parsed.url) {
        return await message.sendReply(`_${parsed.error}_`);
      }

      if (!message.client || typeof message.client.groupMetadata !== 'function') {
        return await message.sendReply('_Could not fetch group participants. Please try again._');
      }

      const metadata = await message.client.groupMetadata(message.jid);
      const participants = Array.isArray(metadata?.participants) ? metadata.participants : [];
      if (!participants.length) {
        return await message.sendReply('_Group participant list is empty. Nothing was sent._');
      }

      const recipients = getNonAdminRecipients(participants, message.client);

      const header = customCaption || '🔗 *Check out this link:*';
      const body = [
        header,
        parsed.url,
      ].join('\n');

      const sentMsg = await message.client.sendMessage(message.jid, {
        text: body,
        mentions: recipients,
      });

      if (deleteMinutes > 0 && sentMsg?.key) {
        const delayMs = deleteMinutes * 60 * 1000;
        const timer = setTimeout(async () => {
          try {
            await message.client.sendMessage(message.jid, { delete: sentMsg.key });
            console.log(`${COMMAND_TAG} auto-deleted link share in ${message.jid} after ${deleteMinutes} minute(s).`);
          } catch (delError) {
            console.error(`${COMMAND_TAG} failed to auto-delete message:`, delError?.stack || delError);
          }
        }, delayMs);
        if (typeof timer.unref === 'function') timer.unref();
      }

      console.log(
        `${COMMAND_TAG} sent a link share to ${message.jid}; hidetagged ${recipients.length} non-admin participant(s)` +
        (deleteMinutes > 0 ? `; auto-delete in ${deleteMinutes} minute(s).` : '.')
      );
    } catch (error) {
      console.error(`${COMMAND_TAG} failed:`, error?.stack || error);
      return await message.sendReply('_Failed to send the link. Check group permissions and try again._');
    }
  }
);
