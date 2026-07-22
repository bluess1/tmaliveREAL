// Lightweight, dependency-free content filtering.
// This is a FIRST LINE OF DEFENSE only. It will not catch everything.
// The report system + admin panel are your real safety net -- check the
// admin panel regularly, especially in the first few weeks.

const PHONE_REGEX = /(\+?\d[\s.-]?){9,}/g;
const EMAIL_REGEX = /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g;
// Common social handle patterns people use to dox / harass ("@someone on insta")
const HANDLE_LEAK_REGEX = /\b(ig|insta|instagram|snap(chat)?|tiktok)\s*[:@]\s*\S+/gi;

// Minimal slur/profanity starter list. Extend this yourself -- keep it in
// its own file so it's easy to update without touching server logic.
const BLOCKED_TERMS = [
  // Intentionally left mostly empty in this starter kit.
  // Add slurs, harassment terms, etc. here as lowercase strings.
];

function containsBlockedTerm(text) {
  const lower = text.toLowerCase();
  return BLOCKED_TERMS.some((term) => lower.includes(term));
}

/**
 * Checks text content for things we never want auto-approved:
 * phone numbers, emails, social handles paired with "leak" intent, and
 * blocked terms. Returns { ok: boolean, reason?: string, cleaned: string }
 */
function checkText(rawText) {
  const text = (rawText || '').trim();

  if (text.length > 2000) {
    return { ok: false, reason: 'Post too long (max 2000 characters).' };
  }

  if (PHONE_REGEX.test(text)) {
    return { ok: false, reason: 'Posts can\'t contain phone numbers.' };
  }

  if (EMAIL_REGEX.test(text)) {
    return { ok: false, reason: 'Posts can\'t contain email addresses.' };
  }

  if (HANDLE_LEAK_REGEX.test(text)) {
    return { ok: false, reason: 'Posts can\'t contain personal social media handles.' };
  }

  if (containsBlockedTerm(text)) {
    return { ok: false, reason: 'Post contains blocked language.' };
  }

  return { ok: true, cleaned: text };
}

// --- image moderation ----------------------------------------------------
// Calls Sightengine's nudity-2.1 model on every uploaded image before it's
// saved anywhere. Free tier: 2,000 checks/month. Sign up at
// https://sightengine.com, then set SIGHTENGINE_API_USER and
// SIGHTENGINE_API_SECRET in .env. Docs: https://sightengine.com/docs/
//
// This is general adult-content detection, NOT a CSAM-specific tool -- for
// an anonymous "leaks"-style image board, it's worth also layering in
// Thorn's Safer (https://safer.io), which is purpose-built CSAM
// hash-matching designed for exactly this "small platform with an upload
// button" situation. Safer complements this check, it doesn't replace it.
const SIGHTENGINE_USER = process.env.SIGHTENGINE_API_USER;
const SIGHTENGINE_SECRET = process.env.SIGHTENGINE_API_SECRET;

// 0 = block anything even slightly suggestive, 1 = never block. 0.5 is a
// reasonable starting point for blocking clearly explicit content; lower it
// in .env (NUDITY_THRESHOLD) if you also want to catch "suggestive" images.
const NUDITY_THRESHOLD = parseFloat(process.env.NUDITY_THRESHOLD || '0.5');

/**
 * Sends an image buffer to Sightengine. Returns { ok: boolean, reason?: string }.
 *
 * Fails CLOSED: if the API keys aren't set, or the request errors, the
 * image is rejected rather than silently let through. A missing or
 * misconfigured key should mean "uploads don't work yet," never
 * "moderation is quietly skipped."
 */
async function checkImage(buffer) {
  if (!SIGHTENGINE_USER || !SIGHTENGINE_SECRET) {
    return {
      ok: false,
      reason: 'Image uploads are turned off until image moderation is configured (see README).',
    };
  }

  try {
    const form = new FormData();
    form.append('media', new Blob([buffer]), 'upload.jpg');
    form.append('models', 'nudity-2.1');
    form.append('api_user', SIGHTENGINE_USER);
    form.append('api_secret', SIGHTENGINE_SECRET);

    const resp = await fetch('https://api.sightengine.com/1.0/check.json', {
      method: 'POST',
      body: form,
    });

    if (!resp.ok) {
      return { ok: false, reason: 'Could not verify this image right now -- try again shortly.' };
    }

    const result = await resp.json();
    if (result.status !== 'success') {
      return { ok: false, reason: 'Could not verify this image right now -- try again shortly.' };
    }

    const n = result.nudity || {};
    const explicitScore = Math.max(
      n.sexual_activity || 0,
      n.sexual_display || 0,
      n.erotica || 0,
      n.sextoy || 0
    );

    if (explicitScore >= NUDITY_THRESHOLD) {
      return { ok: false, reason: 'This image was flagged by automated moderation and can\'t be posted.' };
    }

    return { ok: true };
  } catch (err) {
    console.error('Image moderation check failed:', err);
    return { ok: false, reason: 'Could not verify this image right now -- try again shortly.' };
  }
}

module.exports = { checkText, checkImage };
