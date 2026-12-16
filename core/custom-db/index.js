
const { Pool } = require("pg");

let pool = null;
let initialized = false;
let initializationError = null;

function getPool() {
  if (!pool || !initialized) {
    throw new Error(
      initializationError ||
        "Custom Neon storage is unavailable. Check CUSTOM_DATABASE_URL and the Neon connection."
    );
  }
  return pool;
}

function validateKey(value, label) {
  if (typeof value !== "string" || !value.trim()) {
    throw new TypeError(`${label} must be a non-empty string.`);
  }
  return value.trim();
}

function validateObject(value, label) {
  if (
    value === null ||
    typeof value !== "object" ||
    Array.isArray(value)
  ) {
    throw new TypeError(`${label} must be a JSON object.`);
  }
  return value;
}

function serializeJson(value) {
  const json = JSON.stringify(value);
  if (json === undefined) {
    throw new TypeError("Value must be valid JSON data.");
  }
  return json;
}

function normalizeScope(scope = {}) {
  if (scope == null) scope = {};

  if (typeof scope !== "object" || Array.isArray(scope)) {
    throw new TypeError("Storage scope must be an object.");
  }

  const type = scope.type || "global";
  const id = scope.id == null ? "" : String(scope.id).trim();

  if (!["global", "user", "group", "group_user", "custom"].includes(type)) {
    throw new TypeError(`Invalid storage scope: ${type}`);
  }

  if (type === "global" && id !== "") {
    throw new TypeError("Global scope must have an empty ID.");
  }

  if (type !== "global" && !id) {
    throw new TypeError(`${type} scope requires a non-empty ID.`);
  }

  return { type, id };
}

function validateOptions(options, label = "Options") {
  if (options == null) return {};
  if (typeof options !== "object" || Array.isArray(options)) {
    throw new TypeError(`${label} must be an object.`);
  }
  return options;
}

async function initialize() {
  if (initialized) return true;

  const connectionString = process.env.CUSTOM_DATABASE_URL;

  if (!connectionString) {
    initializationError =
      "CUSTOM_DATABASE_URL is not set. Neon custom storage is disabled.";
    console.warn(`[Custom DB] ${initializationError}`);
    return false;
  }

  const candidate = new Pool({
    connectionString,
    max: 10,
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 10000,
    ssl:
      process.env.CUSTOM_DATABASE_SSL === "false"
        ? false
        : { rejectUnauthorized: false },
    application_name: "raganork-custom-storage",
  });

  candidate.on("error", (error) => {
    console.error(
      "[Custom DB] Unexpected PostgreSQL pool error:",
      error.message
    );
  });

  try {
    const check = await candidate.query(`
      SELECT
        to_regclass('raganork_custom.users') IS NOT NULL AS users,
        to_regclass('raganork_custom.groups') IS NOT NULL AS groups,
        to_regclass('raganork_custom.group_members') IS NOT NULL AS group_members,
        to_regclass('raganork_custom.command_records') IS NOT NULL AS records,
        to_regclass('raganork_custom.command_settings') IS NOT NULL AS settings
    `);

    if (Object.values(check.rows[0]).some((value) => !value)) {
      throw new Error(
        "Required raganork_custom tables are missing. Check the Neon SQL setup."
      );
    }

    pool = candidate;
    initialized = true;
    initializationError = null;

    console.log("[Custom DB] Neon storage connected successfully.");
    return true;
  } catch (error) {
    await candidate.end().catch(() => {});
    initializationError = error.message;

    console.error(
      "[Custom DB] Neon storage could not initialize:",
      error.message
    );

    return false;
  }
}

async function close() {
  if (!pool) return;

  const activePool = pool;
  pool = null;
  initialized = false;

  await activePool.end();
  console.log("[Custom DB] Connection pool closed.");
}

async function query(sql, values = []) {
  return getPool().query(sql, values);
}

async function transaction(callback) {
  if (typeof callback !== "function") {
    throw new TypeError("Transaction requires a callback function.");
  }

  const client = await getPool().connect();

  try {
    await client.query("BEGIN");
    const result = await callback(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

// USER STORAGE

const users = {
  async get(jid) {
    const result = await query(
      "SELECT * FROM raganork_custom.users WHERE jid = $1",
      [validateKey(jid, "jid")]
    );

    return result.rows[0] || null;
  },

  async set(jid, data = {}) {
    validateObject(data, "User data");

    const metadata = validateObject(
      data.metadata ?? {},
      "User metadata"
    );

    const result = await query(
      `INSERT INTO raganork_custom.users
       (jid, display_name, metadata, last_seen_at)
       VALUES ($1, $2, $3::jsonb, NOW())
       ON CONFLICT (jid) DO UPDATE SET
         display_name = COALESCE(
           EXCLUDED.display_name,
           raganork_custom.users.display_name
         ),
         metadata = raganork_custom.users.metadata || EXCLUDED.metadata,
         last_seen_at = NOW(),
         updated_at = NOW()
       RETURNING *`,
      [
        validateKey(jid, "jid"),
        data.displayName ?? null,
        serializeJson(metadata),
      ]
    );

    return result.rows[0];
  },

  async touch(jid) {
    const result = await query(
      `INSERT INTO raganork_custom.users (jid, last_seen_at)
       VALUES ($1, NOW())
       ON CONFLICT (jid) DO UPDATE SET
         last_seen_at = NOW(),
         updated_at = NOW()
       RETURNING *`,
      [validateKey(jid, "jid")]
    );

    return result.rows[0];
  },
};

// GROUP STORAGE

const groups = {
  async get(jid) {
    const result = await query(
      "SELECT * FROM raganork_custom.groups WHERE jid = $1",
      [validateKey(jid, "jid")]
    );

    return result.rows[0] || null;
  },

  async set(jid, data = {}) {
    validateObject(data, "Group data");

    const metadata = validateObject(
      data.metadata ?? {},
      "Group metadata"
    );

    const result = await query(
      `INSERT INTO raganork_custom.groups (jid, name, metadata)
       VALUES ($1, $2, $3::jsonb)
       ON CONFLICT (jid) DO UPDATE SET
         name = COALESCE(EXCLUDED.name, raganork_custom.groups.name),
         metadata = raganork_custom.groups.metadata || EXCLUDED.metadata,
         updated_at = NOW()
       RETURNING *`,
      [
        validateKey(jid, "jid"),
        data.name ?? null,
        serializeJson(metadata),
      ]
    );

    return result.rows[0];
  },
};

// GROUP MEMBER STORAGE

const members = {
  async add(groupJid, userJid, metadata = {}) {
    validateObject(metadata, "Member metadata");

    const group = validateKey(groupJid, "group jid");
    const user = validateKey(userJid, "user jid");

    return transaction(async (client) => {
      const groupResult = await client.query(
        `INSERT INTO raganork_custom.groups (jid)
         VALUES ($1)
         ON CONFLICT (jid) DO UPDATE SET jid = EXCLUDED.jid
         RETURNING id`,
        [group]
      );

      const userResult = await client.query(
        `INSERT INTO raganork_custom.users (jid)
         VALUES ($1)
         ON CONFLICT (jid) DO UPDATE SET jid = EXCLUDED.jid
         RETURNING id`,
        [user]
      );

      const result = await client.query(
        `INSERT INTO raganork_custom.group_members
         (group_id, user_id, metadata)
         VALUES ($1, $2, $3::jsonb)
         ON CONFLICT (group_id, user_id) DO UPDATE SET
           metadata = raganork_custom.group_members.metadata || EXCLUDED.metadata,
           updated_at = NOW()
         RETURNING *`,
        [
          groupResult.rows[0].id,
          userResult.rows[0].id,
          serializeJson(metadata),
        ]
      );

      return result.rows[0];
    });
  },

  async get(groupJid, userJid) {
    const result = await query(
      `SELECT gm.*, u.jid AS user_jid, g.jid AS group_jid
       FROM raganork_custom.group_members gm
       JOIN raganork_custom.users u ON u.id = gm.user_id
       JOIN raganork_custom.groups g ON g.id = gm.group_id
       WHERE g.jid = $1 AND u.jid = $2`,
      [
        validateKey(groupJid, "group jid"),
        validateKey(userJid, "user jid"),
      ]
    );

    return result.rows[0] || null;
  },

  async list(groupJid) {
    const result = await query(
      `SELECT gm.*, u.jid AS user_jid, u.display_name
       FROM raganork_custom.group_members gm
       JOIN raganork_custom.users u ON u.id = gm.user_id
       JOIN raganork_custom.groups g ON g.id = gm.group_id
       WHERE g.jid = $1
       ORDER BY gm.joined_at ASC`,
      [validateKey(groupJid, "group jid")]
    );

    return result.rows;
  },

  async remove(groupJid, userJid) {
    const result = await query(
      `DELETE FROM raganork_custom.group_members gm
       USING raganork_custom.groups g, raganork_custom.users u
       WHERE gm.group_id = g.id
         AND gm.user_id = u.id
         AND g.jid = $1
         AND u.jid = $2`,
      [
        validateKey(groupJid, "group jid"),
        validateKey(userJid, "user jid"),
      ]
    );

    return result.rowCount > 0;
  },
};

// COMMAND RECORD STORAGE

const records = {
  async get(command, key, scope = {}) {
    const { type, id } = normalizeScope(scope);

    const result = await query(
      `SELECT * FROM raganork_custom.command_records
       WHERE command_key = $1
         AND record_key = $2
         AND scope_type = $3
         AND scope_id = $4
         AND (expires_at IS NULL OR expires_at > NOW())`,
      [
        validateKey(command, "command"),
        validateKey(key, "record key"),
        type,
        id,
      ]
    );

    return result.rows[0] || null;
  },

  async set(command, key, data, options = {}) {
    options = validateOptions(options);

    const { type, id } = normalizeScope(options.scope);

    const result = await query(
      `INSERT INTO raganork_custom.command_records
       (command_key, record_key, scope_type, scope_id, data, expires_at)
       VALUES ($1, $2, $3, $4, $5::jsonb, $6)
       ON CONFLICT (command_key, scope_type, scope_id, record_key)
       DO UPDATE SET
         data = EXCLUDED.data,
         expires_at = EXCLUDED.expires_at,
         updated_at = NOW()
       RETURNING *`,
      [
        validateKey(command, "command"),
        validateKey(key, "record key"),
        type,
        id,
        serializeJson(data ?? {}),
        options.expiresAt ?? null,
      ]
    );

    return result.rows[0];
  },

  async delete(command, key, scope = {}) {
    const { type, id } = normalizeScope(scope);

    const result = await query(
      `DELETE FROM raganork_custom.command_records
       WHERE command_key = $1
         AND record_key = $2
         AND scope_type = $3
         AND scope_id = $4`,
      [
        validateKey(command, "command"),
        validateKey(key, "record key"),
        type,
        id,
      ]
    );

    return result.rowCount > 0;
  },

  async list(command, scope = {}, options = {}) {
    options = validateOptions(options);

    const { type, id } = normalizeScope(scope);
    const limit = Math.min(
      Math.max(Number(options.limit) || 100, 1),
      500
    );

    const result = await query(
      `SELECT * FROM raganork_custom.command_records
       WHERE command_key = $1
         AND scope_type = $2
         AND scope_id = $3
         AND (expires_at IS NULL OR expires_at > NOW())
       ORDER BY updated_at DESC
       LIMIT $4`,
      [validateKey(command, "command"), type, id, limit]
    );

    return result.rows;
  },
};

// COMMAND SETTINGS STORAGE

const settings = {
  async get(command, scope = {}) {
    const { type, id } = normalizeScope(scope);

    const result = await query(
      `SELECT settings
       FROM raganork_custom.command_settings
       WHERE command_key = $1
         AND scope_type = $2
         AND scope_id = $3`,
      [validateKey(command, "command"), type, id]
    );

    return result.rows[0]?.settings ?? null;
  },

  async set(command, value, scope = {}) {
    const { type, id } = normalizeScope(scope);
    const safeValue = validateObject(value, "Settings");

    const result = await query(
      `INSERT INTO raganork_custom.command_settings
       (command_key, scope_type, scope_id, settings)
       VALUES ($1, $2, $3, $4::jsonb)
       ON CONFLICT (command_key, scope_type, scope_id)
       DO UPDATE SET
         settings = EXCLUDED.settings,
         updated_at = NOW()
       RETURNING settings`,
      [
        validateKey(command, "command"),
        type,
        id,
        serializeJson(safeValue),
      ]
    );

    return result.rows[0].settings;
  },
};

// COMMAND-SPECIFIC COLLECTION SHORTCUT

function collection(command) {
  const key = validateKey(command, "command");

  return {
    get: (recordKey, scope) => records.get(key, recordKey, scope),
    set: (recordKey, data, options) =>
      records.set(key, recordKey, data, options),
    delete: (recordKey, scope) =>
      records.delete(key, recordKey, scope),
    list: (scope, options) =>
      records.list(key, scope, options),
  };
}

module.exports = {
  initialize,
  close,
  transaction,
  users,
  groups,
  members,
  records,
  settings,
  collection,

  get isReady() {
    return initialized;
  },
};
