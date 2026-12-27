'use strict';

// Menu assets are version-controlled with the bot. Keep secrets out of this file.
module.exports = Object.freeze({
  repository: 'spottyvierne3567-hash/raganork-md',
  branch: process.env.MENU_GITHUB_BRANCH?.trim() || 'menu-system-v1',
  mediaDirectory: 'plugins/utils/menu-media',
  settingsPath: 'plugins/utils/menu-settings.json',
  defaultMainMedia: null,
  maxMediaBytes: 20 * 1024 * 1024,
  githubTokenEnvironmentVariable: 'MENU_GITHUB_TOKEN',
});
