'use strict';

const {
  createCipheriv,
  createDecipheriv,
  hkdfSync,
  randomBytes,
  randomUUID,
} = require('node:crypto');
const { customDB } = require('../../main');
const lifecycle = require('../../core/lifecycle');
const menuConfig = require('./menu-config');

const DEVICE_CODE_URL = 'https://github.com/login/device/code';
const TOKEN_URL = 'https://github.com/login/oauth/access_token';
const API_ROOT = 'https://api.github.com';
const RECORD_COMMAND = 'menu-github-auth';
const RECORD_KEY = 'credentials';
const ENVELOPE_VERSION = 1;
const ACCESS_REFRESH_SKEW_MS = 10 * 60 * 1000;
const FETCH_TIMEOUT_MS = 15000;

let pendingFlow = null;
let cachedCredentials = null;
let credentialsLoaded = false;
let credentialsPersisted = false;
let pendingEncryptedEnvelope = null;
let persistencePromise = null;
let persistenceRetryTimer = null;
let loggingOut = false;
let refreshPromise = null;
let refreshTimer = null;
let shutdownRegistered = false;

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function customDbReady() {
  if (!customDB || !customDB.isReady) {
    throw new Error('Neon custom storage is unavailable. Check the existing CUSTOM_DATABASE_URL connection.');
  }
}

function deriveEncryptionKey() {
  const connectionString = process.env.CUSTOM_DATABASE_URL;
  if (!connectionString) {
    throw new Error('CUSTOM_DATABASE_URL is unavailable; GitHub credentials cannot be encrypted or stored.');
  }

  const key = hkdfSync(
    'sha256',
    Buffer.from(connectionString, 'utf8'),
    Buffer.from('raganork-menu-github-auth-v1', 'utf8'),
    Buffer.from(`repository:${menuConfig.repositoryId}:aes-256-gcm`, 'utf8'),
    32
  );
  return Buffer.from(key);
}

function encryptCredentials(credentials) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', deriveEncryptionKey(), iv);
  const ciphertext = Buffer.concat([
    cipher.update(JSON.stringify(credentials), 'utf8'),
    cipher.final(),
  ]);

  return {
    version: ENVELOPE_VERSION,
    algorithm: 'aes-256-gcm',
    iv: iv.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'),
    ciphertext: ciphertext.toString('base64'),
  };
}

function decryptCredentials(envelope) {
  if (
    !envelope ||
    envelope.version !== ENVELOPE_VERSION ||
    envelope.algorithm !== 'aes-256-gcm' ||
    typeof envelope.iv !== 'string' ||
    typeof envelope.tag !== 'string' ||
    typeof envelope.ciphertext !== 'string'
  ) {
    throw new Error('The saved GitHub credential record has an unsupported format. Re-authorise GitHub.');
  }

  try {
    const decipher = createDecipheriv(
      'aes-256-gcm',
      deriveEncryptionKey(),
      Buffer.from(envelope.iv, 'base64')
    );
    decipher.setAuthTag(Buffer.from(envelope.tag, 'base64'));
    const plaintext = Buffer.concat([
      decipher.update(Buffer.from(envelope.ciphertext, 'base64')),
      decipher.final(),
    ]).toString('utf8');
    const value = JSON.parse(plaintext);

    if (!value || typeof value.accessToken !== 'string' || typeof value.refreshToken !== 'string') {
      throw new Error('Credential payload is incomplete.');
    }
    return value;
  } catch (_) {
    throw new Error('Saved GitHub credentials could not be decrypted. This can happen if CUSTOM_DATABASE_URL changed. Run .menugithub auth again.');
  }
}

async function readCredentialRecord() {
  customDbReady();
  const row = await customDB.records.get(RECORD_COMMAND, RECORD_KEY);
  return row?.data || null;
}

async function loadCredentials({ force = false } = {}) {
  if (credentialsLoaded && !force) return cachedCredentials;

  const envelope = await readCredentialRecord();
  cachedCredentials = envelope ? decryptCredentials(envelope) : null;
  credentialsLoaded = true;
  credentialsPersisted = Boolean(envelope);
  pendingEncryptedEnvelope = null;
  return cachedCredentials;
}

async function persistPendingCredentials() {
  if (!pendingEncryptedEnvelope || loggingOut) return credentialsPersisted;
  if (persistencePromise) return persistencePromise;

  const envelope = pendingEncryptedEnvelope;
  persistencePromise = (async () => {
    customDbReady();
    await customDB.records.set(RECORD_COMMAND, RECORD_KEY, envelope, {
      scope: { type: 'global' },
    });
    if (pendingEncryptedEnvelope === envelope && !loggingOut) {
      credentialsPersisted = true;
      pendingEncryptedEnvelope = null;
      if (persistenceRetryTimer) clearTimeout(persistenceRetryTimer);
      persistenceRetryTimer = null;
    }
    return credentialsPersisted;
  })();

  try {
    return await persistencePromise;
  } finally {
    persistencePromise = null;
  }
}

function scheduleCredentialPersistenceRetry() {
  if (persistenceRetryTimer || !pendingEncryptedEnvelope || loggingOut) return;
  persistenceRetryTimer = setTimeout(async () => {
    persistenceRetryTimer = null;
    try {
      await persistPendingCredentials();
    } catch (error) {
      console.warn('[menu-github-auth] Could not persist rotated GitHub credentials yet:', error.message);
      scheduleCredentialPersistenceRetry();
    }
  }, 30000);
  persistenceRetryTimer.unref?.();
}

async function saveCredentials(credentials) {
  if (loggingOut) throw new Error('GitHub credential logout is in progress.');
  const envelope = encryptCredentials(credentials);
  // Keep newly issued/rotated credentials in memory before writing to Neon. A failed
  // Neon write must not discard the new refresh token after GitHub invalidates the old one.
  cachedCredentials = credentials;
  credentialsLoaded = true;
  credentialsPersisted = false;
  pendingEncryptedEnvelope = envelope;

  let saved = false;
  try {
    saved = await persistPendingCredentials();
  } catch (error) {
    console.warn('[menu-github-auth] GitHub credentials are active in memory but Neon persistence is pending:', error.message);
    scheduleCredentialPersistenceRetry();
  }
  scheduleAutomaticRefresh();
  return saved;
}

async function parseResponse(response) {
  const raw = await response.text();
  if (!raw) return {};

  try {
    return JSON.parse(raw);
  } catch (_) {
    const values = new URLSearchParams(raw);
    return Object.fromEntries(values.entries());
  }
}

async function postOAuth(url, parameters) {
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      Accept: 'application/json',
      'Content-Type': 'application/x-www-form-urlencoded',
      'User-Agent': 'Raganork-MD-Menu-System',
    },
    body: new URLSearchParams(parameters),
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  const payload = await parseResponse(response);
  if (!response.ok && !payload.error) {
    throw new Error(`GitHub OAuth request failed with HTTP ${response.status}.`);
  }
  return payload;
}

function oauthErrorMessage(code) {
  const messages = {
    authorization_pending: 'GitHub is waiting for you to enter the verification code.',
    slow_down: 'GitHub asked the bot to poll more slowly.',
    access_denied: 'GitHub authorisation was denied.',
    expired_token: 'The GitHub verification code expired. Run .menugithub auth again.',
    unsupported_grant_type: 'GitHub rejected the Device Flow grant type. Check the app configuration.',
    incorrect_client_credentials: 'GitHub rejected the configured Client ID. Check the GitHub App Client ID.',
    incorrect_device_code: 'GitHub rejected the device code. Start authorisation again.',
    device_flow_disabled: 'Device Flow is disabled in the GitHub App settings. Enable it and retry.',
    bad_refresh_token: 'The GitHub refresh token expired or was revoked. Run .menugithub auth again.',
  };
  return messages[code] || `GitHub returned an OAuth error (${String(code || 'unknown')}).`;
}

async function beginAuthorization() {
  // Check the existing storage and encryption key before asking the owner to approve GitHub.
  customDbReady();
  deriveEncryptionKey();

  if (pendingFlow && pendingFlow.expiresAt > Date.now() && !pendingFlow.cancelled) {
    throw new Error('A GitHub authorisation flow is already pending. Complete it or wait for it to expire.');
  }

  const payload = await postOAuth(DEVICE_CODE_URL, {
    client_id: menuConfig.clientId,
    scope: 'offline_access',
  });

  if (payload.error) throw new Error(oauthErrorMessage(payload.error));
  if (!payload.device_code || !payload.user_code || !payload.verification_uri) {
    throw new Error('GitHub returned an incomplete Device Flow response. Check that Device Flow is enabled.');
  }

  const flow = {
    handle: randomUUID(),
    deviceCode: payload.device_code,
    userCode: payload.user_code,
    verificationUri: payload.verification_uri,
    expiresAt: Date.now() + Math.max(1, Number(payload.expires_in) || 900) * 1000,
    intervalSeconds: Math.max(5, Number(payload.interval) || 5),
    cancelled: false,
  };
  pendingFlow = flow;

  return {
    handle: flow.handle,
    userCode: flow.userCode,
    verificationUri: flow.verificationUri,
    expiresAt: flow.expiresAt,
    intervalSeconds: flow.intervalSeconds,
  };
}

function githubHeaders(token) {
  return {
    Accept: 'application/vnd.github+json',
    Authorization: `Bearer ${token}`,
    'X-GitHub-Api-Version': menuConfig.apiVersion,
    'User-Agent': 'Raganork-MD-Menu-System',
  };
}

async function githubJson(url, token) {
  const response = await fetch(url, {
    headers: githubHeaders(token),
    signal: AbortSignal.timeout(20000),
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(`GitHub repository verification failed with HTTP ${response.status}.`);
    error.status = response.status;
    throw error;
  }
  return { response, payload };
}

function nextPage(linkHeader) {
  if (!linkHeader) return null;
  const match = linkHeader.match(/<([^>]+)>;\s*rel="next"/);
  return match?.[1] || null;
}

async function verifyRepositoryAccess(accessToken) {
  const { payload: user } = await githubJson(`${API_ROOT}/user`, accessToken);
  if (!user.login) throw new Error('GitHub authenticated the token but did not return an account name.');

  const { payload: installationData } = await githubJson(
    `${API_ROOT}/user/installations?per_page=100`,
    accessToken
  );
  const installations = Array.isArray(installationData.installations)
    ? installationData.installations
    : [];

  let verifiedInstallation = null;
  let targetRepository = null;

  for (const installation of installations) {
    if (installation.permissions?.contents !== 'write') continue;

    let url = `${API_ROOT}/user/installations/${installation.id}/repositories?per_page=100`;
    while (url) {
      const { response, payload } = await githubJson(url, accessToken);
      const repositories = Array.isArray(payload.repositories) ? payload.repositories : [];
      const found = repositories.find((repo) =>
        String(repo.id) === String(menuConfig.repositoryId) &&
        String(repo.full_name).toLowerCase() === menuConfig.repository.toLowerCase()
      );
      if (found) {
        verifiedInstallation = installation;
        targetRepository = found;
        break;
      }
      url = nextPage(response.headers.get('link'));
    }
    if (targetRepository) break;
  }

  if (!verifiedInstallation || !targetRepository) {
    throw new Error('The GitHub App installation does not expose this repository with Contents: Read and write. Check the app installation and repository permissions.');
  }

  const userCanPush = targetRepository.permissions?.push === true ||
    targetRepository.permissions?.maintain === true ||
    targetRepository.permissions?.admin === true;
  if (!userCanPush) {
    throw new Error('The authorised GitHub account does not have push access to the target repository.');
  }

  await githubJson(
    `${API_ROOT}/repos/${menuConfig.repository}/branches/${encodeURIComponent(menuConfig.branch)}`,
    accessToken
  );
  await githubJson(
    `${API_ROOT}/repos/${menuConfig.repository}/contents/${menuConfig.settingsPath}?ref=${encodeURIComponent(menuConfig.branch)}`,
    accessToken
  );

  return {
    login: user.login,
    installationId: verifiedInstallation.id,
    contentsPermission: verifiedInstallation.permissions.contents,
    repositoryPush: userCanPush,
    repositoryId: String(targetRepository.id),
    verifiedAt: Date.now(),
  };
}

async function completeAuthorization(handle) {
  const flow = pendingFlow;
  if (!flow || flow.handle !== handle || flow.cancelled) {
    throw new Error('This GitHub authorisation session is no longer active. Run .menugithub auth again.');
  }

  try {
    while (Date.now() < flow.expiresAt) {
      if (flow.cancelled || pendingFlow !== flow) {
        throw new Error('GitHub authorisation was cancelled.');
      }
      await delay(flow.intervalSeconds * 1000);
      if (Date.now() >= flow.expiresAt) break;

      const payload = await postOAuth(TOKEN_URL, {
        client_id: menuConfig.clientId,
        device_code: flow.deviceCode,
        grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
        repository_id: menuConfig.repositoryId,
      });

      if (payload.error === 'authorization_pending') continue;
      if (payload.error === 'slow_down') {
        flow.intervalSeconds = Math.max(
          flow.intervalSeconds + 5,
          Number(payload.interval) || 0
        );
        continue;
      }
      if (payload.error) throw new Error(oauthErrorMessage(payload.error));

      if (!payload.access_token || !payload.refresh_token) {
        throw new Error('GitHub did not issue both an access token and refresh token. Confirm offline_access is enabled for this Device Flow.');
      }

      const verification = await verifyRepositoryAccess(payload.access_token);
      if (flow.cancelled || pendingFlow !== flow || loggingOut) {
        throw new Error('GitHub authorisation was cancelled before credentials could be saved.');
      }
      const now = Date.now();
      const credentials = {
        accessToken: payload.access_token,
        refreshToken: payload.refresh_token,
        accessTokenExpiresAt: now + (Number(payload.expires_in) || 28800) * 1000,
        refreshTokenExpiresAt: now + (Number(payload.refresh_token_expires_in) || 15897600) * 1000,
        accountLogin: verification.login,
        installationId: verification.installationId,
        contentsPermission: verification.contentsPermission,
        repositoryPush: verification.repositoryPush,
        repositoryId: verification.repositoryId,
        connectedAt: now,
        verifiedAt: verification.verifiedAt,
      };

      const credentialsSaved = await saveCredentials(credentials);
      return {
        connected: credentialsSaved,
        credentialsSaved,
        persistencePending: !credentialsSaved,
        account: credentials.accountLogin,
        repository: menuConfig.repository,
        branch: menuConfig.branch,
        contentsPermission: credentials.contentsPermission,
      };
    }

    throw new Error('The GitHub device code expired. Run .menugithub auth again.');
  } finally {
    if (pendingFlow === flow) pendingFlow = null;
  }
}

async function refreshCredentials({ force = false, observedAccessToken = null } = {}) {
  if (refreshPromise) return refreshPromise;

  refreshPromise = (async () => {
    if (loggingOut) throw new Error('GitHub credential logout is in progress.');
    const current = await loadCredentials();
    if (!current) throw new Error('GitHub is not authorised. Run .menugithub auth first.');

    if (
      observedAccessToken &&
      current.accessToken !== observedAccessToken &&
      current.accessTokenExpiresAt > Date.now() + 60000
    ) return current;

    if (!force && current.accessTokenExpiresAt > Date.now() + 60000) return current;
    if (current.refreshTokenExpiresAt <= Date.now()) {
      throw new Error('The GitHub refresh token has expired. Run .menugithub auth again.');
    }

    const payload = await postOAuth(TOKEN_URL, {
      client_id: menuConfig.clientId,
      grant_type: 'refresh_token',
      refresh_token: current.refreshToken,
    });
    if (payload.error) throw new Error(oauthErrorMessage(payload.error));
    if (!payload.access_token || !payload.refresh_token) {
      throw new Error('GitHub refresh did not return replacement access and refresh tokens. Existing credentials were preserved.');
    }

    const now = Date.now();
    const next = {
      ...current,
      accessToken: payload.access_token,
      refreshToken: payload.refresh_token,
      accessTokenExpiresAt: now + (Number(payload.expires_in) || 28800) * 1000,
      refreshTokenExpiresAt: now + (Number(payload.refresh_token_expires_in) || 15897600) * 1000,
      refreshedAt: now,
    };
    await saveCredentials(next);
    return next;
  })();

  try {
    return await refreshPromise;
  } finally {
    refreshPromise = null;
  }
}

async function getUsableCredentials() {
  const current = await loadCredentials();
  if (!current) throw new Error('GitHub is not authorised. Send .menugithub auth to connect it.');
  if (current.accessTokenExpiresAt <= Date.now() + 60000) {
    return refreshCredentials({ force: true, observedAccessToken: current.accessToken });
  }
  return current;
}

async function fetchWithToken(url, options = {}) {
  const current = await getUsableCredentials();
  const makeRequest = (token) => fetch(url, {
    ...options,
    headers: {
      ...(options.headers || {}),
      Authorization: `Bearer ${token}`,
      Accept: options.headers?.Accept || 'application/vnd.github+json',
      'X-GitHub-Api-Version': menuConfig.apiVersion,
      'User-Agent': 'Raganork-MD-Menu-System',
    },
  });

  let response = await makeRequest(current.accessToken);
  if (response.status !== 401) return response;

  await response.arrayBuffer().catch(() => {});
  const refreshed = await refreshCredentials({
    force: true,
    observedAccessToken: current.accessToken,
  });
  return makeRequest(refreshed.accessToken);
}

function clearRefreshTimer() {
  if (refreshTimer) clearTimeout(refreshTimer);
  refreshTimer = null;
}

function scheduleAutomaticRefresh(delayOverride = null) {
  clearRefreshTimer();
  if (!cachedCredentials?.refreshToken) return;
  if (cachedCredentials.refreshTokenExpiresAt <= Date.now()) return;

  const now = Date.now();
  const untilAccessRefresh = Math.max(60000, cachedCredentials.accessTokenExpiresAt - now - ACCESS_REFRESH_SKEW_MS);
  const untilRefreshExpiry = Math.max(60000, cachedCredentials.refreshTokenExpiresAt - now - 24 * 60 * 60 * 1000);
  const wait = delayOverride == null
    ? Math.max(60000, Math.min(untilAccessRefresh, untilRefreshExpiry))
    : Math.max(60000, delayOverride);

  refreshTimer = setTimeout(async () => {
    try {
      await refreshCredentials({ force: true });
      scheduleAutomaticRefresh();
    } catch (error) {
      console.warn('[menu-github-auth] Automatic token renewal failed:', error.message);
      scheduleAutomaticRefresh(30 * 60 * 1000);
    }
  }, wait);
  refreshTimer.unref?.();
}

async function initialize() {
  if (!shutdownRegistered) {
    lifecycle.onShutdown(() => {
      clearRefreshTimer();
      if (persistenceRetryTimer) clearTimeout(persistenceRetryTimer);
      persistenceRetryTimer = null;
    });
    shutdownRegistered = true;
  }

  const credentials = await loadCredentials();
  if (!credentials) return { connected: false };

  if (!credentialsPersisted) scheduleCredentialPersistenceRetry();
  if (credentials.refreshTokenExpiresAt <= Date.now()) {
    return { connected: false, needsAuthorization: true };
  }

  try {
    if (credentials.accessTokenExpiresAt <= Date.now() + 60000) {
      await refreshCredentials({ force: true, observedAccessToken: credentials.accessToken });
    }
  } catch (error) {
    console.warn('[menu-github-auth] Could not refresh saved credentials during startup:', error.message);
  }

  scheduleAutomaticRefresh();
  return { connected: true };
}

async function getStatus() {
  const credentials = await loadCredentials();
  if (!credentials) {
    return {
      connected: false,
      repository: menuConfig.repository,
      branch: menuConfig.branch,
    };
  }

  if (!credentialsPersisted) {
    return {
      connected: false,
      persistencePending: true,
      account: credentials.accountLogin,
      repository: menuConfig.repository,
      branch: menuConfig.branch,
    };
  }

  if (credentials.refreshTokenExpiresAt <= Date.now()) {
    return {
      connected: false,
      needsAuthorization: true,
      account: credentials.accountLogin,
      repository: menuConfig.repository,
      branch: menuConfig.branch,
      refreshTokenExpired: true,
    };
  }

  const usable = await getUsableCredentials();
  const verification = await verifyRepositoryAccess(usable.accessToken);
  return {
    connected: true,
    account: verification.login,
    repository: menuConfig.repository,
    branch: menuConfig.branch,
    contentsPermission: verification.contentsPermission,
    repositoryPush: verification.repositoryPush,
    accessTokenExpiresAt: new Date(usable.accessTokenExpiresAt).toISOString(),
    refreshTokenExpiresAt: new Date(usable.refreshTokenExpiresAt).toISOString(),
    automaticRefresh: Boolean(refreshTimer),
  };
}

async function logout() {
  loggingOut = true;
  if (pendingFlow) pendingFlow.cancelled = true;
  pendingFlow = null;
  clearRefreshTimer();
  if (persistenceRetryTimer) clearTimeout(persistenceRetryTimer);
  persistenceRetryTimer = null;

  try {
    if (persistencePromise) await persistencePromise.catch(() => {});
    if (refreshPromise) await refreshPromise.catch(() => {});
    customDbReady();
    await customDB.records.delete(RECORD_COMMAND, RECORD_KEY);
    cachedCredentials = null;
    credentialsLoaded = true;
    credentialsPersisted = false;
    pendingEncryptedEnvelope = null;
    return true;
  } finally {
    loggingOut = false;
  }
}

module.exports = {
  beginAuthorization,
  completeAuthorization,
  initialize,
  getStatus,
  logout,
  fetchWithToken,
};
