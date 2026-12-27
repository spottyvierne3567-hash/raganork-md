'use strict';

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const config = require('../../config');
const { commands, Module } = require('../../main');
const { onRegister, commandName, helpPrefix } = require('../../core/plugins/registry');
const menuConfig = require('./menu-config');
const { bytesToSize } = require('./misc');
const { getTotalUserCount } = require('../../core/store');
const ui = require('../../core/ui');

const ROOT = path.resolve(process.cwd());
const SETTINGS_FILE = path.resolve(ROOT, menuConfig.settingsPath);
const DEFAULT_SETTINGS = Object.freeze({
  version: 1,
  assets: {
    main: {
      path: menuConfig.defaultMainMedia,
      kind: null,
      mimetype: null,
      ptv: false,
    },
  },
  presentation: 'caption',
  videoStyle: 'source',
  numbered: true,
  navigation: true,
  descriptions: false,
  order: 'registry',
});

let settings = loadSettings();
let attached = false;
let writeQueue = Promise.resolve();
let repositoryReady = Promise.resolve();
const launcherByCategory = new Map();

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function loadSettings() {
  try {
    const parsed = JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || parsed.version !== 1) return clone(DEFAULT_SETTINGS);
    return {
      ...clone(DEFAULT_SETTINGS),
      ...parsed,
      assets: { ...clone(DEFAULT_SETTINGS.assets), ...(parsed.assets || {}) },
    };
  } catch (error) {
    if (error.code !== 'ENOENT') console.error('[menu] Could not read menu-settings.json:', error.message);
    return clone(DEFAULT_SETTINGS);
  }
}

function queueWrite(task) {
  const next = writeQueue.then(task);
  writeQueue = next.catch(() => {});
  return next;
}

function encodeRepoPath(repoPath) {
  return repoPath.split('/').map(encodeURIComponent).join('/');
}

function githubHeaders(token) {
  return {
    Accept: 'application/vnd.github+json',
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
    'X-GitHub-Api-Version': '2022-11-28',
    'Content-Type': 'application/json',
    'User-Agent': 'Raganork-MD-Menu-System',
  };
}

async function readGitHubFile(repoPath, token) {
  const url = `https://api.github.com/repos/${menuConfig.repository}/contents/${encodeRepoPath(repoPath)}?ref=${encodeURIComponent(menuConfig.branch)}`;
  const response = await fetch(url, {
    headers: githubHeaders(token),
    signal: AbortSignal.timeout(25000),
  });
  if (response.status === 404) return null;
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(`GitHub read failed (${response.status}): ${payload.message || response.statusText}`);
  return payload;
}

async function commitGitHubFile(repoPath, content, message, token) {
  const current = await readGitHubFile(repoPath, token);
  const body = {
    message,
    content: Buffer.isBuffer(content) ? content.toString('base64') : Buffer.from(String(content), 'utf8').toString('base64'),
    branch: menuConfig.branch,
  };
  if (current?.sha) body.sha = current.sha;

  const url = `https://api.github.com/repos/${menuConfig.repository}/contents/${encodeRepoPath(repoPath)}`;
  const response = await fetch(url, {
    method: 'PUT',
    headers: githubHeaders(token),
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(45000),
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    const hint = response.status === 401 || response.status === 403
      ? ' Check that MENU_GITHUB_TOKEN is a fine-grained token with Contents: Read and write access to this repository.'
      : '';
    throw new Error(`GitHub commit failed (${response.status}): ${payload.message || response.statusText}.${hint}`);
  }
  return payload;
}

function requireGitHubToken() {
  const token = process.env[menuConfig.githubTokenEnvironmentVariable]?.trim();
  if (!token) {
    throw new Error(`Set ${menuConfig.githubTokenEnvironmentVariable} in Railway Variables before using this command. The token is never stored in the repository.`);
  }
  return token;
}

function categorySlug(value) {
  const slug = String(value || '').trim().toLowerCase();
  return /^[a-z0-9][a-z0-9_-]{0,39}$/.test(slug) ? slug : null;
}

function visibleCommands(category) {
  return commands
    .filter((cmd) => {
      if (!cmd.pattern || cmd.on || cmd.excludeFromCommands || cmd.menuLauncher) return false;
      const use = String(cmd.use || 'general').trim().toLowerCase();
      return use === category;
    })
    .map((cmd) => ({ name: commandName(cmd), desc: cmd.desc || '' }))
    .filter((cmd) => cmd.name);
}

function getCategories() {
  const found = new Set();
  for (const cmd of commands) {
    if (!cmd.pattern || cmd.on || cmd.excludeFromCommands || cmd.menuLauncher) continue;
    const use = categorySlug(cmd.use || 'general');
    if (use) found.add(use);
  }
  const categories = [...found];
  if (settings.order === 'alphabetical') {
    categories.sort((a, b) => displayTitle(a).localeCompare(displayTitle(b)));
  }
  return categories;
}

function resolveCategory(input, { allowMain = false } = {}) {
  const raw = String(input || '').trim().toLowerCase().replace(/^\.+/, '');
  if (allowMain && (!raw || ['main', 'master', 'menu', 'mastermenu'].includes(raw))) return 'main';
  const candidate = raw.replace(/menu$/i, '');
  const category = getCategories().find((item) => item === candidate);
  return category || null;
}

function resolveRestrictionTarget(input) {
  const raw = String(input || '').trim().toLowerCase().replace(/^\.+/, '');
  if (!raw) return null;

  // Prefer a real registered launcher, but do not mistake an existing command
  // that happens to end in "menu" for a generated submenu.
  const launcher = commands.find((cmd) =>
    cmd.pattern && cmd.menuLauncher && commandName(cmd) === raw
  );
  if (launcher) {
    return { type: 'category', category: String(launcher.use || 'general').trim().toLowerCase() };
  }

  const directCommand = commands.find((cmd) =>
    cmd.pattern && !cmd.menuLauncher && commandName(cmd) === raw
  );
  if (directCommand) {
    return {
      type: 'command',
      command: commandName(directCommand),
      category: String(directCommand.use || 'general').trim().toLowerCase(),
    };
  }

  const category = resolveCategory(raw);
  return category ? { type: 'category', category } : null;
}

function displayTitle(category, Lang, submenu = true) {
  Lang ||= require('./lang').getString('commands');
  const translated = Lang?.[`CAT_${String(category).toUpperCase()}`];
  const special = { ai: 'AI', whatsapp: 'WhatsApp', youtube: 'YouTube', api: 'API' };
  const fallback = String(category).split(/[-_]/)
    .map((part) => special[part] || (part.charAt(0).toUpperCase() + part.slice(1)))
    .join(' ');
  const rawLabel = typeof translated === 'string' && translated.trim() ? translated.trim() : fallback;
  const label = rawLabel.charAt(0).toUpperCase() + rawLabel.slice(1);
  if (!submenu || ['general', 'owner', 'settings'].includes(String(category).toLowerCase())) return label;
  return `${label} Menu`;
}

function sortCommands(list) {
  const copied = [...list];
  if (settings.order === 'alphabetical') copied.sort((a, b) => a.name.localeCompare(b.name));
  return copied;
}

function categoryBlock(category, prefix, {
  title = displayTitle(category),
  numbered = settings.numbered,
  descriptions = settings.descriptions,
  startNumber = 1,
} = {}) {
  const list = sortCommands(visibleCommands(category));
  const lines = [`╭════〘 *_${title}_* 〙════⊷❍`];
  if (!list.length) lines.push('┃✯│ _No visible commands in this category._');
  list.forEach((cmd, index) => {
    const number = numbered ? `\`${startNumber + index}.\` ` : '';
    const detail = descriptions && cmd.desc ? ` — _${String(cmd.desc).replace(/[\r\n]+/g, ' ').trim()}_` : '';
    lines.push(`┃✯│ ${number}${prefix}${cmd.name}${detail}`);
  });
  lines.push('┃✯╰─────────────────❍', '╰══════════════════⊷❍');
  return lines.join('\n');
}

function navigationNotice(prefix, categories) {
  const examples = categories.slice(0, 3).map((category) => `${prefix}${category}menu`);
  const exampleLine = examples.length ? `Examples: ${examples.join(', ')}.` : 'No command categories are registered yet.';
  return [
    '📖 *MENU NAVIGATION*',
    'Every command category has its own submenu.',
    `Type ${prefix}<category>menu to open a category submenu. ${exampleLine}`,
    `Use ${prefix}info <command> for command details.`,
  ].join('\n');
}

async function identityFill(message, Lang, star) {
  const infoParts = String(config.BOT_INFO || '').split(';');
  return {
    name: infoParts[0] || Lang.MY_BOT || config.BOT_NAME || 'Bot',
    owner: infoParts[1] || Lang.NA || 'N/A',
    user: String(message.senderName || '').replace(/[\r\n]+/g, ''),
    mode: config.MODE,
    server: os.platform() === 'linux' ? 'Linux' : (Lang.UNKNOWN_OS || 'Unknown'),
    used: bytesToSize(os.freemem()),
    total: bytesToSize(os.totalmem()),
    users: await getTotalUserCount().catch(() => 0),
    version: config.VERSION,
    star,
  };
}

function fillTemplate(template, fill) {
  return String(template || '').replace(/\{(\w+)\}/g, (all, key) => key in fill ? fill[key] : all);
}

async function buildMenuText(message, category, Lang) {
  const prefix = helpPrefix();
  if (category) {
    const fill = await identityFill(message, Lang, '✯');
    const title = displayTitle(category, Lang, true);
    const heading = fillTemplate(Lang.MENU_CARD || '# {name}\n_v{version} · {mode} mode_', fill);
    const footer = String(Lang.MENU_FOOTER || `Use ${prefix}info <command> for command details.`).replaceAll('{p}', prefix);
    return `${heading}\n\n${categoryBlock(category, prefix, { title, startNumber: 1 })}\n\n${footer}`;
  }

  const categories = getCategories();
  let nextNumber = 1;
  const groups = categories.map((item) => {
    const block = categoryBlock(item, prefix, {
      title: displayTitle(item, Lang, false),
      startNumber: nextNumber,
    });
    nextNumber += sortCommands(visibleCommands(item)).length;
    return block;
  }).join('\n\n');
  const notice = settings.navigation ? `${navigationNotice(prefix, categories)}\n\n` : '';
  const fill = await identityFill(message, Lang, '✯');
  fill.commands = `${notice}${groups}`;
  return fillTemplate(Lang.MENU, fill);
}

function safeAssetPath(repoPath) {
  if (typeof repoPath !== 'string' || !repoPath.startsWith('plugins/utils/')) return null;
  const full = path.resolve(ROOT, repoPath);
  return full.startsWith(`${ROOT}${path.sep}`) ? full : null;
}

function assetFor(category) {
  const selected = category ? settings.assets?.[category] : settings.assets?.main;
  return selected || settings.assets?.main || DEFAULT_SETTINGS.assets.main;
}

async function fetchRemoteAsset(repoPath) {
  const token = process.env[menuConfig.githubTokenEnvironmentVariable]?.trim();
  const url = `https://raw.githubusercontent.com/${menuConfig.repository}/${menuConfig.branch}/${repoPath.split('/').map(encodeURIComponent).join('/')}`;
  const response = await fetch(url, {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
    signal: AbortSignal.timeout(30000),
  });
  if (!response.ok) {
    if (response.status === 404) return null;
    throw new Error(`GitHub asset fetch failed (${response.status})`);
  }
  return Buffer.from(await response.arrayBuffer());
}

async function readAsset(asset) {
  if (!asset?.path) return null;
  const fullPath = safeAssetPath(asset.path);
  if (fullPath) {
    try { return await fs.promises.readFile(fullPath); }
    catch (error) { if (error.code !== 'ENOENT') console.error('[menu] Could not read local menu asset:', error.message); }
  }
  try {
    const buffer = await fetchRemoteAsset(asset.path);
    if (!buffer?.length) return null;
    if (fullPath) await fs.promises.mkdir(path.dirname(fullPath), { recursive: true }).then(() => fs.promises.writeFile(fullPath, buffer)).catch(() => {});
    return buffer;
  } catch (error) {
    console.error('[menu] Could not fetch menu asset from GitHub:', error.message);
    return null;
  }
}

async function syncFromRepository() {
  const token = process.env[menuConfig.githubTokenEnvironmentVariable]?.trim();
  try {
    const remote = await readGitHubFile(menuConfig.settingsPath, token);
    if (!remote) return settings;
    const raw = remote.encoding === 'base64' ? Buffer.from(remote.content || '', 'base64').toString('utf8') : '';
    if (!raw) throw new Error('GitHub menu settings file is empty or not base64 encoded.');
    const parsed = JSON.parse(raw);
    if (!parsed || parsed.version !== 1 || typeof parsed.assets !== 'object') throw new Error('Unsupported menu settings manifest.');
    settings = { ...clone(DEFAULT_SETTINGS), ...parsed, assets: { ...clone(DEFAULT_SETTINGS.assets), ...parsed.assets } };
    await fs.promises.mkdir(path.dirname(SETTINGS_FILE), { recursive: true });
    await fs.promises.writeFile(SETTINGS_FILE, `${JSON.stringify(settings, null, 2)}\n`);
    for (const asset of Object.values(settings.assets)) {
      if (!asset?.path) continue;
      const buffer = await fetchRemoteAsset(asset.path);
      if (!buffer?.length) {
        console.warn(`[menu] Repository media asset is missing: ${asset.path}`);
        const missingPath = safeAssetPath(asset.path);
        if (missingPath) await fs.promises.unlink(missingPath).catch(() => {});
        continue;
      }
      const fullPath = safeAssetPath(asset.path);
      if (fullPath) {
        await fs.promises.mkdir(path.dirname(fullPath), { recursive: true });
        await fs.promises.writeFile(fullPath, buffer);
      }
    }
    console.log('[menu] Repository menu settings and media synchronized.');
  } catch (error) {
    console.error('[menu] GitHub sync failed; using repository checkout/local settings:', error.message);
  }
  return settings;
}

async function sendMedia(client, jid, asset, text, quoted) {
  const buffer = await readAsset(asset);
  if (!buffer) return false;
  const includeCaption = settings.presentation === 'caption' && !asset.ptv;
  const caption = includeCaption && text.length <= 950 ? text : undefined;
  const options = quoted ? { quoted } : {};
  if (asset.kind === 'image') {
    await client.sendMessage(jid, { image: buffer, mimetype: asset.mimetype || 'image/jpeg', ...(caption ? { caption } : {}) }, options);
    return Boolean(caption) && caption === text;
  }
  if (asset.kind === 'video') {
    const style = settings.videoStyle || 'source';
    const ptv = style === 'ptv' || (style === 'source' && Boolean(asset.ptv));
    const gifPlayback = style === 'gif' || (style === 'source' && Boolean(asset.gifPlayback));
    await client.sendMessage(jid, {
      video: buffer,
      mimetype: asset.mimetype || 'video/mp4',
      ...(ptv ? { ptv: true } : {}),
      ...(gifPlayback ? { gifPlayback: true } : {}),
      ...(!ptv && caption ? { caption } : {}),
    }, options);
    return !ptv && Boolean(caption) && caption === text;
  }
  return false;
}

async function sendMenu(message, category, Lang) {
  await repositoryReady;
  const text = await buildMenuText(message, category, Lang);
  const asset = assetFor(category);
  const captionIncluded = await sendMedia(message.client, message.jid, asset, text, message.quoted || undefined).catch((error) => {
    console.error('[menu] Media send failed; sending text fallback:', error.message);
    return false;
  });
  if (!captionIncluded) {
    await message.client.sendMessage(message.jid, { text }, message.quoted ? { quoted: message.quoted } : {});
  }

  if (!category && settings.navigation && ui.enabled()) {
    const prefix = helpPrefix();
    const sections = getCategories().map((item) => ({
      title: displayTitle(item),
      rows: [{
        title: displayTitle(item),
        description: `${visibleCommands(item).length} command(s)`,
        id: ui.cmd(`${item}menu`),
      }],
    }));
    if (sections.length) {
      await ui.sendList(message.client, message.jid, {
        text: `Choose a submenu. You can also type ${prefix}<category>menu.`,
        header: 'Menu Navigation',
        body: 'Open a category-specific command menu.',
        footer: 'Raganork-MD Menu',
        button: 'Open submenu',
        sections,
      }, { quoted: message.quoted || null });
    }
  }
  return true;
}

function registerSubmenu(command) {
  if (!command?.pattern || command.on || command.menuLauncher || command.excludeFromCommands) return;
  const category = categorySlug(command.use || 'general');
  if (!category || launcherByCategory.has(category)) return;

  const wantedName = `${category}menu`;
  const collision = commands.find((existing) => existing.pattern && !existing.menuLauncher && commandName(existing) === wantedName);
  if (collision) {
    console.warn(`[menu] Not registering .${wantedName}: an existing command already uses that name.`);
    launcherByCategory.set(category, null);
    return;
  }

  const launcher = Module({
    pattern: `${category.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}menu(?:\\s+(.*))?$`,
    name: wantedName,
    menuName: wantedName,
    menuLauncher: true,
    fromMe: false,
    use: category,
    excludeFromCommands: true,
    desc: `Displays only the ${displayTitle(category)} commands.`,
    usage: `.${wantedName}`,
  }, async (message) => sendMenu(message, category, require('./lang').getString('commands')));
  // Keep the generated launcher owned by this stable system file, not by the
  // first plugin that happened to introduce the category.
  launcher.source = __filename;
  launcherByCategory.set(category, launcher);
}

function attach() {
  if (attached) return;
  attached = true;
  onRegister(registerSubmenu);
  for (const command of [...commands]) registerSubmenu(command);
  repositoryReady = syncFromRepository();
}

function getCurrentSettings() {
  return clone(settings);
}

async function ready() {
  await repositoryReady;
  return getCurrentSettings();
}

async function persistSettings(nextSettings, commitMessage) {
  const token = requireGitHubToken();
  const content = `${JSON.stringify(nextSettings, null, 2)}\n`;
  await commitGitHubFile(menuConfig.settingsPath, content, commitMessage, token);
  settings = nextSettings;
  await fs.promises.mkdir(path.dirname(SETTINGS_FILE), { recursive: true });
  await fs.promises.writeFile(SETTINGS_FILE, content);
}

async function setMediaFromReply(message, target) {
  await repositoryReady;
  const category = resolveCategory(target, { allowMain: true });
  if (!category) throw new Error(`Unknown menu category "${target}". Use .menulist to see valid categories.`);

  const reply = message.reply_message;
  if (!reply || (!reply.image && !reply.video)) {
    throw new Error(`Reply to a WhatsApp photo, video, or video note with .setmenuimage ${category === 'main' ? 'main' : category}.`);
  }
  const isPtv = Boolean(reply.data?.message?.ptvMessage);
  const isGifPlayback = Boolean(reply.data?.message?.videoMessage?.gifPlayback);
  const buffer = await reply.download('buffer');
  if (!Buffer.isBuffer(buffer) || !buffer.length) throw new Error('WhatsApp media could not be downloaded.');
  if (buffer.length > menuConfig.maxMediaBytes) {
    throw new Error(`Menu media exceeds ${bytesToSize(menuConfig.maxMediaBytes)}. Choose a smaller file.`);
  }

  let detected = null;
  try {
    const { fileTypeFromBuffer } = await import('file-type');
    detected = await fileTypeFromBuffer(buffer);
  } catch (error) {
    console.warn('[menu] Media type detection could not load:', error.message);
  }

  const mimetype = detected?.mime || reply.mimetype || '';
  const kind = mimetype.startsWith('image/') ? 'image' : mimetype.startsWith('video/') || isPtv ? 'video' : null;
  if (!kind) throw new Error('Only WhatsApp pictures, videos, and circular video notes are supported.');

  const ext = detected?.ext || ({
    'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif',
    'video/mp4': 'mp4', 'video/quicktime': 'mov', 'video/3gpp': '3gp', 'video/webm': 'webm',
  }[mimetype]);
  if (!ext || !/^[a-z0-9]{2,5}$/i.test(ext)) throw new Error(`Unsupported media encoding (${mimetype || 'unknown'}).`);

  const assetName = category === 'main' ? `main.${ext}` : `${category}.${ext}`;
  const repoPath = `${menuConfig.mediaDirectory}/${assetName}`;
  return queueWrite(async () => {
    const token = requireGitHubToken();
    await commitGitHubFile(repoPath, buffer, `Add ${category} menu ${kind}`, token);
    const next = clone(settings);
    next.assets[category] = { path: repoPath, kind, mimetype, ptv: kind === 'video' && isPtv, gifPlayback: kind === 'video' && isGifPlayback };
    try {
      await persistSettings(next, `Set ${category} menu media`);
    } catch (error) {
      throw new Error(`The media file was committed to GitHub, but its menu assignment was not saved: ${error.message}`);
    }
    const fullPath = safeAssetPath(repoPath);
    if (fullPath) {
      await fs.promises.mkdir(path.dirname(fullPath), { recursive: true }).then(() => fs.promises.writeFile(fullPath, buffer)).catch((error) => console.warn('[menu] Local media cache write failed; GitHub remains the source of truth:', error.message));
    }
    return { category, kind, repoPath, ptv: isPtv };
  });
}

async function resetMedia(target) {
  await repositoryReady;
  const category = resolveCategory(target, { allowMain: true });
  if (!category) throw new Error(`Unknown menu category "${target}". Use .menulist to see valid categories.`);
  return queueWrite(async () => {
    const next = clone(settings);
    if (category === 'main') {
      next.assets.main = clone(DEFAULT_SETTINGS.assets.main);
    } else {
      delete next.assets[category];
    }
    await persistSettings(next, `Reset ${category} menu media`);
    return category;
  });
}

async function updateOption(key, value) {
  await repositoryReady;
  const allowed = {
    presentation: ['caption', 'separate'],
    videoStyle: ['source', 'normal', 'ptv', 'gif'],
    numbered: ['on', 'off'],
    navigation: ['on', 'off'],
    descriptions: ['on', 'off'],
    order: ['registry', 'alphabetical'],
  };
  const normalized = String(value || '').trim().toLowerCase();
  if (!allowed[key] || !allowed[key].includes(normalized)) {
    throw new Error(`Invalid setting. Valid values: ${Object.entries(allowed).map(([name, values]) => `${name}=${values.join('|')}`).join('; ')}.`);
  }
  return queueWrite(async () => {
    const next = clone(settings);
    if (['numbered', 'navigation', 'descriptions'].includes(key)) next[key] = normalized === 'on';
    else next[key] = normalized;
    await persistSettings(next, `Update menu setting ${key}`);
    return next[key];
  });
}

function describeMedia(asset) {
  if (!asset) return 'Main menu fallback';
  if (asset.kind === 'image') return `Picture (${asset.path})`;
  if (asset.kind === 'video') return `${asset.ptv ? 'Video note' : 'Video'} (${asset.path})`;
  return asset.path || 'Not configured';
}

function settingsText() {
  return [
    '*MENU SETTINGS*',
    `Presentation: ${settings.presentation}`,
    `Video style: ${settings.videoStyle}`,
    `Numbering: ${settings.numbered ? 'on' : 'off'}`,
    `Submenu navigation: ${settings.navigation ? 'on' : 'off'}`,
    `Descriptions: ${settings.descriptions ? 'on' : 'off'}`,
    `Category order: ${settings.order}`,
    '',
    'Change settings with .menuset <key> <value>.',
  ].join('\n');
}

function mediaListText() {
  const lines = ['*MENU MEDIA LIBRARY*', `Main: ${describeMedia(assetFor(null))}`];
  for (const category of getCategories()) {
    lines.push(`${displayTitle(category)}: ${describeMedia(settings.assets?.[category] || settings.assets?.main)}`);
  }
  lines.push('', 'Reply to a picture, video, or video note with .setmenuimage main|<category>.', 'Use .resetmenuimage <category> to restore the fallback.');
  return lines.join('\n');
}

module.exports = {
  attach,
  sendMenu,
  getCategories,
  resolveCategory,
  resolveRestrictionTarget,
  setMediaFromReply,
  resetMedia,
  updateOption,
  settingsText,
  mediaListText,
  getCurrentSettings,
  ready,
};
