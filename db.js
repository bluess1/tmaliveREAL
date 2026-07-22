// Postgres (Neon, via the Vercel Marketplace integration) replaces the old
// SQLite file. Vercel Functions have a read-only filesystem, so a local
// .db file can't be used -- see README "Deploy to Vercel" for setup.
const { Pool } = require('pg');

if (!process.env.DATABASE_URL) {
  throw new Error(
    'DATABASE_URL is not set. Add a Postgres database (Vercel dashboard -> ' +
    'Storage -> Marketplace -> Neon) and pull its env vars, or set ' +
    'DATABASE_URL in your local .env. See README "Deploy to Vercel".'
  );
}

const pool = new Pool({ connectionString: process.env.DATABASE_URL });

// Runs once per cold start. Every exported function awaits this first, so
// a request that arrives before the tables exist yet still waits for them
// instead of failing.
const schemaReady = (async () => {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS posts (
      id TEXT PRIMARY KEY,
      text TEXT,
      image_path TEXT,
      created_at BIGINT NOT NULL,
      reports INTEGER NOT NULL DEFAULT 0,
      hidden INTEGER NOT NULL DEFAULT 0,
      ip_hash TEXT
    );
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS report_log (
      id SERIAL PRIMARY KEY,
      post_id TEXT NOT NULL,
      ip_hash TEXT NOT NULL,
      created_at BIGINT NOT NULL,
      UNIQUE(post_id, ip_hash)
    );
  `);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_posts_created ON posts(created_at DESC);`);
})();

// Every exported function awaits schemaReady, so its rejection still
// propagates to whichever route handler triggered it -- their own
// try/catch turns that into a clean 500. This extra .catch() only exists
// to stop Node from treating a cold-start DB hiccup as an unhandled
// rejection and crashing the whole process before any request even runs.
schemaReady.catch((err) => console.error('Failed to initialize database schema:', err));

// List visible (not hidden) posts, newest first, keyset-paginated on created_at.
async function listVisiblePosts(before, limit) {
  await schemaReady;
  const { rows } = await pool.query(
    `SELECT id, text, image_path, created_at FROM posts
     WHERE hidden = 0 AND created_at < $1
     ORDER BY created_at DESC LIMIT $2`,
    [before, limit]
  );
  return rows;
}

async function insertPost({ id, text, imagePath, createdAt, ipHash }) {
  await schemaReady;
  await pool.query(
    `INSERT INTO posts (id, text, image_path, created_at, reports, hidden, ip_hash)
     VALUES ($1, $2, $3, $4, 0, 0, $5)`,
    [id, text, imagePath, createdAt, ipHash]
  );
}

async function getPostById(id) {
  await schemaReady;
  const { rows } = await pool.query('SELECT * FROM posts WHERE id = $1', [id]);
  return rows[0] || null;
}

// Returns true if this is a newly-recorded report, false if this IP already
// reported this post (unique_violation on post_id+ip_hash).
async function insertReport(postId, ipHash, createdAt) {
  await schemaReady;
  try {
    await pool.query(
      'INSERT INTO report_log (post_id, ip_hash, created_at) VALUES ($1, $2, $3)',
      [postId, ipHash, createdAt]
    );
    return true;
  } catch (err) {
    if (err.code === '23505') return false; // unique_violation
    throw err;
  }
}

async function updatePostReports(id, newCount, hidden) {
  await schemaReady;
  await pool.query('UPDATE posts SET reports = $1, hidden = $2 WHERE id = $3', [newCount, hidden, id]);
}

async function listAllPostsForAdmin(limit = 200) {
  await schemaReady;
  const { rows } = await pool.query('SELECT * FROM posts ORDER BY created_at DESC LIMIT $1', [limit]);
  return rows;
}

async function setHidden(id, hidden) {
  await schemaReady;
  if (hidden) {
    await pool.query('UPDATE posts SET hidden = 1 WHERE id = $1', [id]);
  } else {
    await pool.query('UPDATE posts SET hidden = 0, reports = 0 WHERE id = $1', [id]);
  }
}

async function deletePost(id) {
  await schemaReady;
  await pool.query('DELETE FROM posts WHERE id = $1', [id]);
  await pool.query('DELETE FROM report_log WHERE post_id = $1', [id]);
}

module.exports = {
  listVisiblePosts,
  insertPost,
  getPostById,
  insertReport,
  updatePostReports,
  listAllPostsForAdmin,
  setHidden,
  deletePost,
};
