'use strict';

const { Module } = require('../main');
const menu = require('./utils/menu-system');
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
