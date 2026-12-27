'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const menuConfig = require('../plugins/utils/menu-config');

test('menu storage points to the intended repository and data branch', () => {
  assert.equal(menuConfig.repository, 'spottyvierne3567-hash/raganork-md');
  assert.equal(menuConfig.repositoryId, '1467249840');
  assert.equal(menuConfig.branch, 'menu-data');
});

test('GitHub App Client ID is configured without embedding a secret', () => {
  assert.equal(menuConfig.clientId, 'Iv23lilr0mV6AODxWQu9');
  assert.equal(Object.hasOwn(menuConfig, 'githubTokenEnvironmentVariable'), false);
});

test('media paths and existing 20 MiB limit are preserved', () => {
  assert.equal(menuConfig.mediaDirectory, 'plugins/utils/menu-media');
  assert.equal(menuConfig.settingsPath, 'plugins/utils/menu-settings.json');
  assert.equal(menuConfig.maxMediaBytes, 20 * 1024 * 1024);
});
