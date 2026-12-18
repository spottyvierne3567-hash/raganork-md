'use strict';

/**
 * Raganork-MD / Baileys — Link Share
 *
 * .linkshare <URL> [| <caption>] [| <minutes>]
 *
 * Owner/sudo-only group command. Sends a visible clickable URL, optionally
 * with a caption and auto-delete timer, and mentions non-admin members.
 */

const { Module } = require('../main');
const { helpPrefix } = require('../core/plugins/registry');
const net = require('node:net');

const COMMAND_TAG = '[linkshare]';
const MAX_URL_LENGTH = 2048;
const MAX_DELETE_MINUTES = 7 * 24 * 60;

const HELP = [
  '*LINK SHARE*',
  '',
  `\`${helpPrefix()}linkshare <URL>\` — Share a link and notify non-admin members.`,
  `\`${helpPrefix()}linkshare <URL> | <caption>\` — Add a custom message above the link.`,
  `\`${helpPrefix()}linkshare <URL> | <minutes>\` — Auto-delete after the given minutes.`,
  `\`${helpPrefix()}linkshare <URL> | <caption> | <minutes>\` — Combine both options.`,
  '',
  'Admins and the bot account are excluded from the mentions.',
].join('\n');

function normalizeJid(value) {
  if (value === undefined || value === null) return '';
  const raw = String(value).trim().toLowerCase();
  if (!raw) return '';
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
  for (const value of [participant?.id, participant?.jid, participant?.lid,
    participant?.phoneNumber, participant?.phone_number]) {
    const jid = normalizeJid(value);
    if (jid) aliases.add(jid);
  }
  return aliases;
}

function connectedBotAliases(client) {
  const aliases = new Set();
  for (const value of [client?.user?.id, client?.user?.lid, client?.user?.jid]) {
    const jid = normalizeJid(value);
    if (jid) aliases.add(jid);
  }
  return aliases;
}

function getNonAdminRecipients(participants, client) {
  const botAliases = connectedBotAliases(client);
  const recipients = [];
  const seenAliases = new Set();

  for (const participant of participants) {
    if (!participant || typeof participant !== 'object') continue;
    if (participant.admin || participant.isAdmin || participant.isSuperAdmin || participant.is_super_admin) continue;
    const aliases = participantAliases(participant);
    if (!aliases.size || [...aliases].some((jid) => botAliases.has(jid))) continue;
    if ([...aliases].some((jid) => seenAliases.has(jid))) continue;
    const jid = normalizeJid(participant.id || participant.jid || participant.lid || participant.phoneNumber || participant.phone_number);
    if (!jid) continue;
    recipients.push(jid);
    for (const alias of aliases) seenAliases.add(alias);
    seenAliases.add(jid);
  }
  return recipients;
}

function normalizeShareUrl(input) {
  let value = String(input || '').trim();
  if (value.startsWith('<') && value.endsWith('>')) value = value.slice(1, -1).trim();
  if (!value) return { error: 'Please provide a URL, e.g. `.linkshare https://example.com`.' };
  if (value.length > MAX_URL_LENGTH) return { error: `The URL must be ${MAX_URL_LENGTH} characters or fewer.` };
  if (/\s|[\u0000-\u001f\u007f]/u.test(value)) return { error: 'Send one URL only; the URL cannot contain spaces.' };
  if (!/^https?:\/\//i.test(value)) value = `https://${value}`;

  let parsed;
  try { parsed = new URL(value); }
  catch (_) { return { error: 'That is not a valid URL. Please check it and try again.' }; }

  if (!['http:', 'https:'].includes(parsed.protocol) || !parsed.hostname || parsed.username || parsed.password) {
    return { error: 'Only valid public HTTP/HTTPS URLs are supported.' };
  }
  const hostname = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (net.isIP(hostname) || hostname === 'localhost' || hostname.endsWith('.localhost') ||
      hostname.endsWith('.local') || hostname.endsWith('.internal') || !hostname.includes('.')) {
    return { error: 'Please use a public website domain.' };
  }
  return { url: parsed.href };
}

function parseArguments(rawInput) {
  const parts = String(rawInput || '').split('|').map((part) => part.trim());
  const urlInput = parts.shift() || '';
  let deleteMinutes = 0;
  if (parts.length && /^\d+$/.test(parts[parts.length - 1])) {
    deleteMinutes = Number(parts.pop());
  }
  const customCaption = parts.join(' | ').trim();
  if (!Number.isSafeInteger(deleteMinutes) || deleteMinutes > MAX_DELETE_MINUTES) {
    return { error: `Auto-delete must be between 1 and ${MAX_DELETE_MINUTES} minutes.` };
  }
  return { urlInput, customCaption, deleteMinutes };
}

Module(
  {
    // IMPORTANT: use (.*) here. A JS string containing [\s\S] must double-escape
    // both backslashes; the old single-escaped form became [sS] and ate URLs.
    pattern: 'linkshare ?(.*)',
    fromMe: true,
    use: 'owner',
    desc: 'Share a clickable link with optional caption, auto-delete timer, and mentions for non-admin members.',
    usage: '.linkshare <URL> | [caption] | [minutes]',
  },
  async (message, match) => {
    try {
      if (!message?.isGroup || !String(message?.jid || '').endsWith('@g.us')) {
        return await message.sendReply('_This command can only be used in groups._');
      }

      const rawInput = String(match?.[1] || '').trim();
      if (!rawInput) return await message.sendReply(HELP);

      const args = parseArguments(rawInput);
      if (args.error) return await message.sendReply(`_${args.error}_`);
      const parsed = normalizeShareUrl(args.urlInput);
      if (!parsed.url) return await message.sendReply(`_${parsed.error}_`);

      if (!message.client || typeof message.client.groupMetadata !== 'function') {
        return await message.sendReply('_Could not access group participants. Please try again._');
      }
      const metadata = await message.client.groupMetadata(message.jid);
      const participants = Array.isArray(metadata?.participants) ? metadata.participants : [];
      if (!participants.length) return await message.sendReply('_The group participant list is unavailable. Nothing was sent._');

      const recipients = getNonAdminRecipients(participants, message.client);
      const body = `${args.customCaption || '🔗 *Check out this link:*'}\n${parsed.url}`;
      const sentMsg = await message.client.sendMessage(message.jid, {
        text: body,
        mentions: recipients,
      });

      if (args.deleteMinutes > 0) {
        if (!sentMsg?.key) {
          console.warn(`${COMMAND_TAG} message sent but no message key was returned; auto-delete was not scheduled.`);
        } else {
          const timer = setTimeout(async () => {
            try {
              await message.client.sendMessage(message.jid, { delete: sentMsg.key });
              console.log(`${COMMAND_TAG} auto-deleted link share in ${message.jid}.`);
            } catch (error) {
              console.error(`${COMMAND_TAG} auto-delete failed:`, error?.stack || error);
            }
          }, args.deleteMinutes * 60 * 1000);
          if (typeof timer.unref === 'function') timer.unref();
        }
      }

      console.log(`${COMMAND_TAG} sent to ${message.jid}; mentioned ${recipients.length} non-admin member(s).`);
    } catch (error) {
      console.error(`${COMMAND_TAG} failed:`, error?.stack || error);
      return await message.sendReply('_Failed to send the link. Check the bot’s group permissions and try again._');
    }
  }
);
