require('dotenv').config();
const express = require('express');
const cors = require('cors');
const multer = require('multer');
const sharp = require('sharp');
const crypto = require('crypto');
const path = require('path');
const { nanoid } = require('nanoid');
const rateLimit = require('express-rate-limit');
const { put, del } = require('@vercel/blob');

const db = require('./db');
const { checkText, checkImage } = require('./moderation');

const app = express();
const PORT = process.env.PORT || 3001;
const ADMIN_KEY = process.env.ADMIN_KEY || 'change-me-please';
const REPORT_HIDE_THRESHOLD = parseInt(process.env.REPORT_HIDE_THRESHOLD || '3', 10);

// Vercel sits in front of this app as a single reverse proxy hop, so
// Express needs to be told to trust one hop of X-Forwarded-For.
// Without this, express-rate-limit falls back to treating every visitor as
// the same client -- one person posting 5 times locks out everyone else.
// If you ever add another proxy/CDN in front of this, bump the number; you
// can sanity-check it's right by temporarily logging req.ip and comparing
// against your own real IP (see https://express-rate-limit.mintlify.app/guides/troubleshooting-proxy-issues).
app.set('trust proxy', 1);

app.use(cors());
app.use(express.json());
// Vercel's CDN serves public/** directly in production (express.static()
// is documented to be a no-op there either way), so this line only matters
// for local dev when running plain `node server.js` instead of `vercel dev`.
app.use(express.static(path.join(__dirname, 'public')));
// No local /uploads static route -- images live in Vercel Blob now and are
// served directly from their own public URL (see processAndStoreImage()).

// --- helpers -----------------------------------------------------------

function hashIp(req) {
  const ip = req.headers['x-forwarded-for']?.split(',')[0]?.trim() || req.socket.remoteAddress || 'unknown';
  return crypto.createHash('sha256').update(ip + (process.env.IP_SALT || 'salt')).digest('hex').slice(0, 24);
}

function requireAdmin(req, res, next) {
  const key = req.headers['x-admin-key'];
  if (key !== ADMIN_KEY) return res.status(401).json({ error: 'Unauthorized' });
  next();
}

// --- rate limiting -------------------------------------------------------
// NOTE: express-rate-limit's default store is in-memory. On Vercel, Fluid
// compute keeps one warm instance handling most traffic, so this holds up
// fine for a small board -- but it isn't shared across a cold-started
// second instance or a redeploy. If abuse becomes a real problem, swap in
// a Redis-backed store (Vercel's Upstash integration + `rate-limit-redis`)
// so counts are shared across every instance.

const postLimiter = rateLimit({
  windowMs: 10 * 60 * 1000, // 10 minutes
  max: 5, // 5 posts per IP per 10 min
  message: { error: 'Slow down — you\'re posting too fast. Try again later.' },
  standardHeaders: true,
  legacyHeaders: false,
});

const reportLimiter = rateLimit({
  windowMs: 10 * 60 * 1000,
  max: 20,
  message: { error: 'Too many reports from this IP, try again later.' },
});

// --- image upload / processing -----------------------------------------

const upload = multer({
  storage: multer.memoryStorage(),
  // Vercel Functions cap request bodies at 4.5MB total (form fields +
  // file), so this stays under that with headroom. See README "Deploy to
  // Vercel" -- this is a deliberate ceiling, not an arbitrary one.
  limits: { fileSize: 4 * 1024 * 1024 }, // 4MB
  fileFilter: (req, file, cb) => {
    const allowed = ['image/jpeg', 'image/png', 'image/webp', 'image/gif'];
    if (!allowed.includes(file.mimetype)) {
      return cb(new Error('Only jpg, png, webp, or gif images are allowed.'));
    }
    cb(null, true);
  },
});

/**
 * Re-encodes the image (strips EXIF/GPS metadata for poster privacy),
 * caps dimensions, and uploads it to Vercel Blob. Returns the blob's
 * public URL, which is what gets stored in the DB and sent to the frontend.
 *
 * By the time this runs, checkImage() in moderation.js has already
 * approved the image via Sightengine. This function does not moderate
 * anything itself -- it's purely storage/processing. Images are uploaded
 * from the server (not directly from the browser) specifically so the
 * moderation check always happens before anything is publicly reachable.
 */
async function processAndStoreImage(buffer) {
  const optimized = await sharp(buffer)
    .rotate() // respect orientation before stripping metadata
    .resize({ width: 1600, height: 1600, fit: 'inside', withoutEnlargement: true })
    .webp({ quality: 82 })
    .toBuffer(); // sharp strips EXIF/metadata by default on re-encode

  const blob = await put(`uploads/${nanoid()}.webp`, optimized, {
    access: 'public',
    contentType: 'image/webp',
  });

  return blob.url;
}

// --- routes --------------------------------------------------------------

app.get('/api/health', (req, res) => res.json({ ok: true }));

// List visible posts, newest first
app.get('/api/posts', async (req, res) => {
  try {
    const limit = Math.min(parseInt(req.query.limit || '30', 10), 100);
    const before = req.query.before ? parseInt(req.query.before, 10) : Date.now();

    const rows = await db.listVisiblePosts(before, limit);

    res.json(rows.map((r) => ({
      id: r.id,
      text: r.text,
      imageUrl: r.image_path || null,
      createdAt: Number(r.created_at), // pg returns BIGINT as a string
    })));
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Could not load posts.' });
  }
});

// Create a post (text and/or image)
app.post('/api/posts', postLimiter, upload.single('image'), async (req, res) => {
  try {
    const rawText = req.body.text || '';
    const hasImage = !!req.file;

    if (!rawText.trim() && !hasImage) {
      return res.status(400).json({ error: 'Post needs text or an image.' });
    }

    let cleanedText = '';
    if (rawText.trim()) {
      const check = checkText(rawText);
      if (!check.ok) return res.status(400).json({ error: check.reason });
      cleanedText = check.cleaned;
    }

    let imageUrl = null;
    if (hasImage) {
      const imgCheck = await checkImage(req.file.buffer);
      if (!imgCheck.ok) return res.status(400).json({ error: imgCheck.reason });
      imageUrl = await processAndStoreImage(req.file.buffer);
    }

    const id = nanoid(10);
    const now = Date.now();
    const ipHash = hashIp(req);

    await db.insertPost({ id, text: cleanedText, imagePath: imageUrl, createdAt: now, ipHash });

    res.status(201).json({
      id,
      text: cleanedText,
      imageUrl,
      createdAt: now,
    });
  } catch (err) {
    console.error(err);
    res.status(400).json({ error: err.message || 'Upload failed.' });
  }
});

// Report a post -- one report per IP per post, auto-hides at threshold
app.post('/api/posts/:id/report', reportLimiter, async (req, res) => {
  try {
    const { id } = req.params;
    const ipHash = hashIp(req);

    const post = await db.getPostById(id);
    if (!post) return res.status(404).json({ error: 'Post not found.' });

    const isNewReport = await db.insertReport(id, ipHash, Date.now());
    if (!isNewReport) {
      return res.status(200).json({ ok: true, alreadyReported: true });
    }

    const newCount = post.reports + 1;
    const shouldHide = newCount >= REPORT_HIDE_THRESHOLD ? 1 : post.hidden;

    await db.updatePostReports(id, newCount, shouldHide);

    res.json({ ok: true, reports: newCount, hidden: !!shouldHide });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Could not submit report.' });
  }
});

// --- admin routes (protected by x-admin-key header) ----------------------

app.get('/api/admin/posts', requireAdmin, async (req, res) => {
  try {
    const rows = await db.listAllPostsForAdmin();
    res.json(rows.map((r) => ({
      id: r.id,
      text: r.text,
      imageUrl: r.image_path || null,
      createdAt: Number(r.created_at),
      reports: r.reports,
      hidden: !!r.hidden,
    })));
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Could not load posts.' });
  }
});

app.post('/api/admin/posts/:id/hide', requireAdmin, async (req, res) => {
  try {
    await db.setHidden(req.params.id, true);
    res.json({ ok: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Could not hide post.' });
  }
});

app.post('/api/admin/posts/:id/unhide', requireAdmin, async (req, res) => {
  try {
    await db.setHidden(req.params.id, false);
    res.json({ ok: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Could not unhide post.' });
  }
});

app.delete('/api/admin/posts/:id', requireAdmin, async (req, res) => {
  try {
    const post = await db.getPostById(req.params.id);
    if (post?.image_path) {
      // Best-effort cleanup -- an orphaned blob costs a little storage,
      // but shouldn't block the post from actually being deleted.
      await del(post.image_path).catch((err) => console.error('Blob delete failed:', err));
    }
    await db.deletePost(req.params.id);
    res.json({ ok: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Could not delete post.' });
  }
});

app.listen(PORT, () => {
  console.log(`TMA Leaks backend running on port ${PORT}`);
  if (ADMIN_KEY === 'change-me-please') {
    console.warn('⚠️  Set a real ADMIN_KEY in your environment before deploying!');
  }
});

// Vercel deploys Express apps as a single Function and supports either a
// default export or a port listener (above) -- having both means this
// still runs locally with `npm start` too.
module.exports = app;
