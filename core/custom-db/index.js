
const { Pool } = require("pg");

let pool = null;
let initialized = false;

function getPool() {
  if (!pool) {
    throw new Error(
      "Custom Neon storage is not initialized. Set CUSTOM_DATABASE_URL and restart the bot."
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

function normalizeScope(scope = {}) {
  const type = scope.type || "global";
  const id = scope.id == null ? "" : String(scope.id);

  if (!["global", "user", "group", "group_user", "custom"].includes(type)) {
    throw new TypeError(`Invalid storage scope: ${type}`);
  }
  if (type === "global" && id !== "") {
    throw new TypeError("Global scope must have an empty ID.");
  }

  return { type, id };
}

async function initialize() {
  if (initialized) return;

  const connectionString = process.env.CUSTOM_DATABASE_URL;
  if (!connectionString) {
    console.warn(
      "[Custom DB] CUSTOM_DATABASE_URL is not set. Neon storage is disabled."
    );
    return;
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
    console.error("[Custom DB] Unexpected PostgreSQL pool error:", error.message);
  });

  try {
    await candidate.query("SELECT 1");
    await candidate.query(`
      SELECT
        to_regclass('raganork_custom.users') AS users_table,
        to_regclass('raganork_custom.groups') AS groups_table,
        to_regclass('raganork_custom.command_records') AS records_table,
        to_regclass('raganork_custom.command_settings') AS settings_table
    `);

    const check = await candidate.query(`
      SELECT
        to_regclass('raganork_custom.users') IS NOT NULL AS users,
        to_regclass('raganork_custom.groups') IS NOT NULL AS groups,
        to_regclass('raganork_custom.command_records') IS NOT NULL AS records,
        to_regclass('raganork_custom.command_settings') IS NOT NULL AS settings
    `);

    if (Object.values(check.rows[0]).some((value) => !value)) {
      throw new Error(
        "Required raganork_custom tables are missing. Complete the Neon SQL setup first."
      );
    }

    pool = candidate;
    initialized = true;
    console.log("[Custom DB] Neon storage connected successfully.");
  } catch (error) {
    await candidate.end().catch(() => {});
    throw error;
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

async function query(text, values = []) {
  return getPool().query(text, values);
}

const users = {
  async get(jid) {
    const result = await query(
      "SELECT * FROM raganork_custom.users WHERE jid = $1",
      [validateKey(jid, "jid")]
    );
    return result.rows[0] || null;
  },

  async set(jid, data = {}) {
    const result = await query(
      `INSERT INTO raganork_custom.users (jid, display_name, metadata, last_seen_at)
       VALUES ($1, $2, $3::jsonb, NOW())
       ON CONFLICT (jid) DO UPDATE SET
         display_name = COALESCE(EXCLUDED.display_name, raganork_custom.users.display_name),
         metadata = raganork_custom.users.metadata || EXCLUDED.metadata,
         last_seen_at = NOW(),
         updated_at = NOW()
       RETURNING *`,
      [
        validateKey(jid, "jid"),
        data.displayName ?? null,
        JSON.stringify(data.metadata || {}),
      ]
    );
    return result.rows[0];
  },

  async touch(jid) {
    return this.set(jid, {});
  },
};

const groups = {
  async get(jid) {
    const result = await query(
      "SELECT * FROM raganork_custom.groups WHERE jid = $1",
      [validateKey(jid, "jid")]
    );
    return result.rows[0] || null;
  },

  async set(jid, data = {}) {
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
        JSON.stringify(data.metadata || {}),
      ]
    );
    return result.rows[0];
  },
};

const records = {
  async get(command, key, scope = {}) {
    const { type, id } = normalizeScope(scope);
    const result = await query(
      `SELECT * FROM raganork_custom.command_records
       WHERE command_key = $1 AND record_key = $2
         AND scope_type = $3 AND scope_id = $4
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
    const { type, id } = normalizeScope(options.scope);
    const result = await query(
      `INSERT INTO raganork_custom.command_records
       (command_key, record_key, scope_type, scope_id, data, expires_at)
       VALUES ($1, $2, $3, $4, $5::jsonb, $6)
       ON CONFLICT (command_key, scope_type, scope_id, record_key)
       DO UPDATE SET data = EXCLUDED.data,
                     expires_at = EXCLUDED.expires_at,
                     updated_at = NOW()
       RETURNING *`,
      [
        validateKey(command, "command"),
        validateKey(key, "record key"),
        type,
        id,
        JSON.stringify(data ?? {}),
        options.expiresAt ?? null,
      ]
    );
    return result.rows[0];
  },

  async delete(command, key, scope = {}) {
    const { type, id } = normalizeScope(scope);
    const result = await query(
      `DELETE FROM raganork_custom.command_records
       WHERE command_key = $1 AND record_key = $2
         AND scope_type = $3 AND scope_id = $4`,
      [validateKey(command, "command"), validateKey(key, "record key"), type, id]
    );
    return result.rowCount > 0;
  },

  async list(command, scope = {}, options = {}) {
    const { type, id } = normalizeScope(scope);
    const limit = Math.min(Math.max(Number(options.limit) || 100, 1), 500);
    const result = await query(
      `SELECT * FROM raganork_custom.command_records
       WHERE command_key = $1 AND scope_type = $2 AND scope_id = $3
         AND (expires_at IS NULL OR expires_at > NOW())
       ORDER BY updated_at DESC
       LIMIT $4`,
      [validateKey(command, "command"), type, id, limit]
    );
    return result.rows;
  },
};

const settings = {
  async get(command, scope = {}) {
    const { type, id } = normalizeScope(scope);
    const result = await query(
      `SELECT settings FROM raganork_custom.command_settings
       WHERE command_key = $1 AND scope_type = $2 AND scope_id = $3`,
      [validateKey(command, "command"), type, id]
    );
    return result.rows[0]?.settings ?? null;
  },

  async set(command, value, scope = {}) {
    const { type, id } = normalizeScope(scope);
    const result = await query(
      `INSERT INTO raganork_custom.command_settings
       (command_key, scope_type, scope_id, settings)
       VALUES ($1, $2, $3, $4::jsonb)
       ON CONFLICT (command_key, scope_type, scope_id)
       DO UPDATE SET settings = EXCLUDED.settings, updated_at = NOW()
       RETURNING settings`,
      [
        validateKey(command, "command"),
        type,
        id,
        JSON.stringify(value ?? {}),
      ]
    );
    return result.rows[0].settings;
  },
};

function collection(command) {
  const key = validateKey(command, "command");
  return {
    get: (recordKey, scope) => records.get(key, recordKey, scope),
    set: (recordKey, data, options) => records.set(key, recordKey, data, options),
    delete: (recordKey, scope) => records.delete(key, recordKey, scope),
    list: (scope, options) => records.list(key, scope, options),
  };
}

async function transaction(callback) {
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

module.exports = {
  initialize,
  close,
  query,
  transaction,
  users,
  groups,
  records,
  settings,
  collection,
  get isReady() {
    return initialized;
  },
};
