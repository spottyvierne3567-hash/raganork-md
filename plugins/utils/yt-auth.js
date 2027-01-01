// Copyright (C) 2021-2026 Sourav K (souravkl11)
//
// Part of Raganork-MD, free software under version 3 of the GNU General Public
// License with additional terms. See the LICENSE and NOTICE files.

const customDB = require("../../core/custom-db");

// Keep YouTube OAuth credentials in the existing Neon command-record store.
// This is deliberately separate from the main Raganork database and WhatsApp
// session storage.
const STORAGE_COMMAND = "youtube-auth";
const STORAGE_KEY = "tv_oauth";

function storageError(action, cause) {
  if (cause?.code === "YT_AUTH_STORAGE_UNAVAILABLE") return cause;

  const detail = cause?.message ? ` ${cause.message}` : "";
  const error = new Error(
    `Unable to ${action} YouTube authentication credentials in Neon custom storage.${detail}`,
  );
  error.code = "YT_AUTH_STORAGE_UNAVAILABLE";
  if (cause) error.cause = cause;
  return error;
}

function cloneCredentials(credentials) {
  if (!credentials || typeof credentials !== "object" || Array.isArray(credentials)) {
    throw new TypeError("YouTube returned invalid authentication credentials.");
  }

  let serialized;
  try {
    serialized = JSON.stringify(credentials);
  } catch (error) {
    throw new TypeError(`YouTube authentication credentials are not JSON-serializable: ${error.message}`);
  }

  if (typeof serialized !== "string") {
    throw new TypeError("YouTube authentication credentials are not JSON-serializable.");
  }

  const copy = JSON.parse(serialized);
  if (!copy || typeof copy !== "object" || Array.isArray(copy)) {
    throw new TypeError("YouTube returned invalid authentication credentials.");
  }
  return copy;
}

function createAuthStore(storage) {
  const listeners = new Set();
  let cached;
  let operationQueue = Promise.resolve();

  // Reads, writes and deletes share one queue. This prevents an initial read
  // from finishing after a newer save and accidentally replacing the cache.
  function serializeOperation(operation) {
    const result = operationQueue.then(operation, operation);
    operationQueue = result.catch(() => {});
    return result;
  }

  function ensureStorage() {
    if (
      !storage?.isReady ||
      typeof storage.records?.get !== "function" ||
      typeof storage.records?.set !== "function" ||
      typeof storage.records?.delete !== "function"
    ) {
      throw storageError(
        "access",
        new Error(
          "The existing CUSTOM_DATABASE_URL Neon connection is not ready. Check the Railway variable and Neon connection.",
        ),
      );
    }
  }

  function notify(credentials) {
    for (const listener of listeners) {
      try {
        listener(credentials);
      } catch (error) {
        console.error("[youtube] credential-change listener failed:", error.message);
      }
    }
  }

  async function readStoredCredentials() {
    ensureStorage();
    try {
      const record = await storage.records.get(STORAGE_COMMAND, STORAGE_KEY);
      const stored = record?.data ?? null;
      if (stored === null) return null;

      let value = stored;
      if (typeof value === "string") value = JSON.parse(value);
      return cloneCredentials(value);
    } catch (error) {
      throw storageError("read", error);
    }
  }

  async function getCredentials() {
    if (cached !== undefined) return cached;

    return serializeOperation(async () => {
      if (cached !== undefined) return cached;
      // Do not cache a failed read as "not signed in". A later call must be
      // allowed to retry when Neon becomes available again.
      cached = await readStoredCredentials();
      return cached;
    });
  }

  async function saveCredentials(credentials) {
    return serializeOperation(async () => {
      const snapshot = cloneCredentials(credentials);
      ensureStorage();
      try {
        // Commit to Neon first. Only update the in-memory cache after the
        // persistent write succeeds, so a failed write cannot look successful.
        await storage.records.set(STORAGE_COMMAND, STORAGE_KEY, snapshot);
      } catch (error) {
        throw storageError("save", error);
      }

      cached = snapshot;
      notify(snapshot);
      return snapshot;
    });
  }

  async function logout() {
    return serializeOperation(async () => {
      ensureStorage();
      try {
        // Keep the current cache intact if Neon cannot confirm the delete.
        await storage.records.delete(STORAGE_COMMAND, STORAGE_KEY);
      } catch (error) {
        throw storageError("delete", error);
      }

      cached = null;
      notify(null);
    });
  }

  function onCredentialsChange(listener) {
    if (typeof listener !== "function") {
      throw new TypeError("Credential-change listener must be a function.");
    }
    listeners.add(listener);
    return () => listeners.delete(listener);
  }

  return { getCredentials, saveCredentials, logout, onCredentialsChange };
}

const authStore = createAuthStore(customDB);
let running = null;

function login(onCode) {
  if (running) {
    running.code.then(onCode, () => {});
    return running.done;
  }

  let gotCode;
  const code = new Promise((resolve) => (gotCode = resolve));
  code.then(onCode, () => {});

  const done = (async () => {
    const { Innertube, UniversalCache } = await import("youtubei.js");
    const innertube = await Innertube.create({
      cache: new UniversalCache(false),
      generate_session_locally: true,
    });
    const session = innertube.session;

    return new Promise((resolve, reject) => {
      let timer;
      const fail = (error) => {
        clearTimeout(timer);
        reject(error);
      };

      session.once("auth-pending", (data) => {
        gotCode(data);
        timer = setTimeout(
          () => fail(new Error("Login code expired. Run the login command again.")),
          ((data.expires_in || 1800) + 15) * 1000,
        );
      });

      session.once("auth", ({ credentials }) => {
        clearTimeout(timer);
        // A successful YouTube approval is not reported as a successful bot
        // login until the credentials have actually been persisted in Neon.
        authStore
          .saveCredentials(credentials)
          .then(() => resolve(credentials), reject);
      });

      session.once("auth-error", fail);
      session.signIn().catch(fail);
    });
  })().finally(() => {
    running = null;
  });

  running = { code, done };
  return done;
}

module.exports = {
  ...authStore,
  login,
  _createAuthStore: createAuthStore,
};
