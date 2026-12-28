'use strict';

const { Module } = require('../main');
const menu = require('./utils/menu-system');
const githubAuth = require('./utils/menu-github-auth');
const { helpPrefix } = require('../core/plugins/registry');

menu.attach();

Module({
  pattern: 'setmenuimage(?:\\s+(.*))?$',
  fromMe: true,
  use: 'settings',
  desc: 'Save a photo, video, or video note as the main menu or a category submenu media asset in GitHub.',
  usage: '.setmenuimage [main|category] (reply to media)',
}, async (message, match) => {
  const target = (match?.[1] || 'main').trim().toLowerCase();
  try {
    const result = await menu.setMediaFromReply(message, target);
    return message.sendReply(`✅ ${result.category === 'main' ? 'Main menu' : `${result.category} menu`} media committed to GitHub.\nType ${helpPrefix()}menupreview ${result.category === 'main' ? '' : result.category} to preview it.\nMedia type: ${result.kind}${result.ptv ? ' (video note)' : ''}.`);
  } catch (error) {
    return message.sendReply(`⛔ Could not save menu media: ${error.message}`);
  }
});

Module({
  pattern: 'resetmenuimage(?:\\s+(.*))?$',
  fromMe: true,
  use: 'settings',
  desc: 'Reset a menu media slot to the repository default or main-menu fallback.',
  usage: '.resetmenuimage [main|category]',
}, async (message, match) => {
  const target = (match?.[1] || 'main').trim().toLowerCase();
  try {
    const category = await menu.resetMedia(target);
    return message.sendReply(`✅ ${category} menu media setting reset and committed to GitHub.`);
  } catch (error) {
    return message.sendReply(`⛔ Could not reset menu media: ${error.message}`);
  }
});

Module({
  pattern: 'menulist$',
  fromMe: true,
  use: 'settings',
  desc: 'List all live menu categories and their effective media configuration.',
  usage: '.menulist',
}, async (message) => {
  await menu.ready();
  return message.sendReply(menu.mediaListText());
});

Module({
  pattern: 'menuset\\s+(.*)$',
  fromMe: true,
  use: 'settings',
  desc: 'Change menu presentation, video style, numbering, navigation, descriptions, or category ordering.',
  usage: '.menuset presentation caption|separate; videostyle source|normal|ptv|gif; numbering on|off; navigation on|off; descriptions on|off; order registry|alphabetical',
}, async (message, match) => {
  const parts = String(match?.[1] || '').trim().split(/\s+/);
  if (parts.length !== 2) {
    return message.sendReply([
      '*MENU SETTINGS*',
      '.menuset presentation caption|separate',
      '.menuset videostyle source|normal|ptv|gif',
      '.menuset numbering on|off',
      '.menuset navigation on|off',
      '.menuset descriptions on|off',
      '.menuset order registry|alphabetical',
    ].join('\n'));
  }
  const keyMap = { videostyle: 'videoStyle', numbering: 'numbered', navigation: 'navigation', descriptions: 'descriptions' };
  const key = keyMap[parts[0].toLowerCase()] || parts[0].toLowerCase();
  try {
    const value = await menu.updateOption(key, parts[1]);
    return message.sendReply(`✅ Menu setting updated: ${parts[0]} = ${value}.\nThe change is committed to GitHub and active immediately.`);
  } catch (error) {
    return message.sendReply(`⛔ Could not update menu setting: ${error.message}`);
  }
});

Module({
  pattern: 'menupreview(?:\\s+(.*))?$',
  fromMe: true,
  use: 'settings',
  desc: 'Preview the main menu or a specific category submenu.',
  usage: '.menupreview [category]',
}, async (message, match) => {
  const raw = (match?.[1] || '').trim();
  const category = raw ? menu.resolveCategory(raw) : null;
  if (raw && !category) return message.sendReply(`Unknown category. Available: ${menu.getCategories().join(', ')}`);
  const Lang = require('./utils/lang').getString('commands');
  return menu.sendMenu(message, category, Lang);
});

Module({
  pattern: 'menu\\s+github\\s+(auth|status|logout)$',
  fromMe: true,
  use: 'settings',
  desc: 'Connect, inspect, or disconnect the menu system GitHub storage authorisation.',
  usage: '.menu github auth|status|logout',
}, async (message, match) => {
  const action = String(match?.[1] || '').trim().toLowerCase();
  const jid = String(message.jid || '');

  if (action === 'auth') {
    if (jid.endsWith('@g.us')) {
      return message.sendReply('For security, run .menugithub auth in a private chat with the bot.');
    }

    try {
      const flow = await githubAuth.beginAuthorization();
      await message.sendReply([
        '*GITHUB AUTHORISATION*',
        '',
        `1. Open: ${flow.verificationUri}`,
        `2. Enter this one-time code: *${flow.userCode}*`,
        '',
        'Approve the Raganork Menu Storage app on GitHub. Keep this code private.',
        `The code expires at ${new Date(flow.expiresAt).toLocaleTimeString()}.`,
        'I will check the approval automatically and message you again when setup finishes.',
      ].join('\n'));

      githubAuth.completeAuthorization(flow.handle).then(async (status) => {
        const text = status.persistencePending
          ? [
              '⚠️ *GITHUB AUTHORISED — STORAGE SAVE PENDING*',
              `Account: ${status.account}`,
              `Repository: ${status.repository}`,
              'GitHub issued the credentials, but Neon did not confirm the encrypted save yet.',
              'The bot is retrying the save automatically. Do not restart the bot until .menugithub status confirms the connection.',
            ].join('\n')
          : [
              '✅ *GITHUB CONNECTED*',
              `Account: ${status.account}`,
              `Repository: ${status.repository}`,
              `Storage branch: ${status.branch}`,
              `Contents permission: ${status.contentsPermission}`,
              'Encrypted credentials were saved to the existing Neon custom storage.',
              'No new Railway environment variables are required.',
            ].join('\n');
        await message.client.sendMessage(jid, { text });
      }).catch(async (error) => {
        await message.client.sendMessage(jid, {
          text: `⛔ GitHub authorisation failed: ${error.message}`,
        }).catch(() => {});
      });
      return;
    } catch (error) {
      return message.sendReply(`⛔ Could not start GitHub authorisation: ${error.message}`);
    }
  }

  if (action === 'status') {
    try {
      const status = await githubAuth.getStatus();
      if (!status.connected) {
        const reason = status.persistencePending
          ? 'GitHub approved the credentials, but Neon has not confirmed the encrypted save. The bot is retrying. Do not restart yet.'
          : status.needsAuthorization
            ? 'The saved refresh token has expired. Run .menugithub auth again.'
            : 'Run .menugithub auth to connect the bot.';
        return message.sendReply([
          '*GITHUB STORAGE STATUS*',
          'Connection: Not yet confirmed',
          `Repository: ${status.repository}`,
          `Storage branch: ${status.branch}`,
          reason,
        ].join('\n'));
      }
      return message.sendReply([
        '*GITHUB STORAGE STATUS*',
        'Connection: ✅ Connected',
        `Account: ${status.account}`,
        `Repository: ${status.repository}`,
        `Storage branch: ${status.branch}`,
        `Contents permission: ${status.contentsPermission}`,
        `Account can push: ${status.repositoryPush ? 'Yes' : 'No'}`,
        `Access token expires: ${status.accessTokenExpiresAt}`,
        `Refresh token expires: ${status.refreshTokenExpiresAt}`,
        `Automatic refresh: ${status.automaticRefresh ? 'Active' : 'Inactive'}`,
      ].join('\n'));
    } catch (error) {
      return message.sendReply(`⛔ Could not verify GitHub storage: ${error.message}`);
    }
  }

  if (action === 'logout') {
    try {
      await githubAuth.logout();
      return message.sendReply('✅ The encrypted GitHub credentials have been removed from Neon custom storage. This does not remove menu media/settings from GitHub or revoke the app from your GitHub account.');
    } catch (error) {
      return message.sendReply(`⛔ Could not remove GitHub credentials: ${error.message}`);
    }
  }
});
