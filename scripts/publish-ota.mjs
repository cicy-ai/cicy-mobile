#!/usr/bin/env node
// Copyright 2026 CiCy AI
// SPDX-License-Identifier: Apache-2.0

// Publish an expo-updates OTA update to Cloudflare R2 (self-hosted; no Expo
// servers). It lived on Alibaba OSS for a while (todo46) until OSS started
// answering 403 to uploads AND public reads (2026-09); R2's public domain is
// reachable from mainland desktops at ~2 MB/s, so it is the store again. Run
// AFTER `npx expo export -p android -p ios`:
//
//   node scripts/publish-ota.mjs <version-label>
//
// Layout on R2 (all under cicy-mobile/updates/):
//   <runtime>/<uuid>/<bundle path>      the launch bundle — unique per publish
//   assets/<sha256>.<ext>               images / fonts — CONTENT-ADDRESSED and
//                                       shared by every publish and platform,
//                                       so an unchanged asset is uploaded once,
//                                       ever (it used to be ~100 re-uploads,
//                                       ~20 MB, on every publish)
//   <runtime>/manifest-<platform>.json  the expo-updates protocol-1 manifest
//
// Order matters: every file of EVERY platform goes up first, the launch
// bundles are then read back through the public CDN, and only then are the
// manifests switched (the worker serves them verbatim). So a check can never
// see a half-published update, and a failure on one platform can no longer
// leave android and ios on different code.
//
// Code signing: app.json names a certificate (updates.codeSigningCertificate)
// that release builds embed; those builds REJECT a manifest without a valid
// signature, so nobody who merely gets write access to the bucket, the worker
// or the domain can push code to phones. The manifest bytes are signed with
// the matching private key and stored together with the signature in ONE
// object (manifest-<platform>.signed.json = {sig, body}) so the pair can
// never be seen half-switched; the worker replays `body` verbatim with the
// `expo-signature` header. The plain manifest is still written for builds
// from before code signing (they ignore the header).
//
// Env: R2_ACCOUNT_ID, R2_API_TOKEN (Cloudflare API token with R2 write).
//      OTA_SIGNING_KEY — PEM private key matching the certificate. Required
//                        whenever app.json configures one (dry runs included
//                        only if set).
//      OTA_DRY_RUN=1  — upload nothing; write the manifests to
//                       <dist>/ota-manifest-<platform>.json (no creds needed).
//      OTA_DIST       — export directory (default: dist).
// Runtime version read from app.json.
import { createHash, createPublicKey, createSign, createVerify, randomUUID, X509Certificate } from 'node:crypto';
import { execSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const R2_BUCKET = 'cicy-assets-poc';
// Public read URL prefix — the bundle `url`s baked into the manifest, and where
// the worker's dualRead() finds the manifests.
const CDN = 'https://r2.deepfetch.de5.net';

const MIME = {
  hbc: 'application/javascript', js: 'application/javascript', bundle: 'application/javascript',
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', svg: 'image/svg+xml',
  ttf: 'font/ttf', otf: 'font/otf', woff: 'font/woff', woff2: 'font/woff2',
  json: 'application/json', mp3: 'audio/mpeg', wav: 'audio/wav',
};

const { R2_ACCOUNT_ID, R2_API_TOKEN } = process.env;
const DRY = process.env.OTA_DRY_RUN === '1';
const DIST = process.env.OTA_DIST || 'dist';
if (!DRY && (!R2_ACCOUNT_ID || !R2_API_TOKEN)) { console.error('missing R2 creds (R2_ACCOUNT_ID / R2_API_TOKEN)'); process.exit(1); }
const R2_API = `https://api.cloudflare.com/client/v4/accounts/${R2_ACCOUNT_ID}/r2/buckets/${R2_BUCKET}/objects`;
const label = process.argv[2] || 'dev';
const UPLOAD_CONCURRENCY = 6;

const appJson = JSON.parse(readFileSync('app.json', 'utf8'));
const runtime = String(appJson.expo.runtimeVersion || '1');
const meta = JSON.parse(readFileSync(path.join(DIST, 'metadata.json'), 'utf8'));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ── code signing ────────────────────────────────────────────────────────────
const certPath = appJson.expo.updates?.codeSigningCertificate;
const signMeta = appJson.expo.updates?.codeSigningMetadata || {};
const signingKey = process.env.OTA_SIGNING_KEY || '';
if (certPath && !signingKey && !DRY) {
  // Publishing unsigned would look fine and silently starve every signed build.
  console.error('app.json configures OTA code signing but OTA_SIGNING_KEY is not set — refusing to publish');
  process.exit(1);
}
let signManifest = null;
if (certPath && signingKey) {
  const cert = new X509Certificate(readFileSync(certPath));
  const samePublicKey = createPublicKey(signingKey).export({ type: 'spki', format: 'der' })
    .equals(cert.publicKey.export({ type: 'spki', format: 'der' }));
  if (!samePublicKey) {
    console.error(`OTA_SIGNING_KEY does not match ${certPath} — phones would reject every update`);
    process.exit(1);
  }
  const keyid = signMeta.keyid || 'main';
  const alg = signMeta.alg || 'rsa-v1_5-sha256';
  // expo-signature is an RFC 8941 dictionary; the client verifies
  // SHA256withRSA over the exact response body bytes.
  signManifest = (body) => {
    const sig = createSign('RSA-SHA256').update(body).sign(signingKey, 'base64');
    if (!createVerify('RSA-SHA256').update(body).verify(cert.publicKey, sig, 'base64')) throw new Error('self-check of the manifest signature failed');
    return `sig="${sig}", keyid="${keyid}", alg="${alg}"`;
  };
}

// PUT a single object into R2 through the Cloudflare API (same call the
// release workflow uses for version.json / the APK). key is the full object
// key (e.g. "cicy-mobile/updates/2/<uuid>/bundle.hbc").
async function put(key, buf, contentType) {
  if (DRY) return;
  for (let attempt = 1; ; attempt += 1) {
    const url = `${R2_API}/${key.split('/').map(encodeURIComponent).join('/')}`;
    const res = await fetch(url, {
      method: 'PUT',
      headers: {
        'Content-Type': contentType,
        Authorization: `Bearer ${R2_API_TOKEN}`,
      },
      body: buf,
    }).catch((e) => ({ ok: false, status: 0, text: async () => String(e) }));
    if (res.ok) return;
    const retriable = res.status === 0 || res.status >= 500 || res.status === 429;
    if (!retriable || attempt >= 5) throw new Error(`PUT ${key} → ${res.status} ${(await res.text()).slice(0, 200)}`);
    const delay = attempt * 2000;
    console.warn(`PUT ${key} → ${res.status}, retry ${attempt}/4 in ${delay}ms`);
    await sleep(delay);
  }
}

// HEAD an object on the public CDN. R2 answers with the object's MD5 as its
// ETag, so "same size + same md5" proves the bytes are already there. The
// query string keeps any intermediate cache from answering for R2. Any
// failure → null (callers treat that as "not there").
async function cdnHead(key) {
  try {
    const res = await fetch(`${CDN}/${key}?t=${Date.now()}`, {
      method: 'HEAD',
      // identity: otherwise Cloudflare compresses fonts / bundles on the fly
      // and drops Content-Length (the ETag turns weak but stays the MD5).
      headers: { 'Accept-Encoding': 'identity' },
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) return null;
    const len = res.headers.get('content-length');
    return {
      size: len == null ? null : Number(len),
      md5: String(res.headers.get('etag') ?? '').replace(/^W\//, '').replace(/"/g, ''),
    };
  } catch {
    return null;
  }
}
const sameOnCdn = (head, f) => !!head && head.md5 === f.md5 && (head.size == null || head.size === f.buf.length);

// Run fn over items, at most `limit` at a time; the first failure rejects.
async function pool(items, limit, fn) {
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next;
      next += 1;
      await fn(items[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
}

// Embed the public expo config like EAS does (extra.expoClient) so
// Constants.expoConfig keeps working inside OTA bundles — without it,
// expoConfig is null when running an update (version footer vanished).
let expoClient = null;
try {
  expoClient = JSON.parse(execSync('npx expo config --json --type public', { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }));
} catch {
  console.warn('warn: could not resolve public expo config; extra.expoClient omitted');
}

// One manifest PER PLATFORM: bundles are platform-specific (.ios/.android file
// resolution, different asset sets). Serving the android bundle to iOS —
// the original single-manifest setup — makes iOS updates fail on apply. The
// worker routes by the client's `expo-platform` request header.
const platforms = ['android', 'ios'].filter((p) => meta.fileMetadata?.[p]?.bundle);
if (platforms.length === 0) {
  console.error(`${DIST}/metadata.json has no platform bundles — run \`npx expo export -p android -p ios\` first`);
  process.exit(1);
}

// ── 1. plan: hash every file, build the manifests ───────────────────────────
const uploads = new Map(); // object key → file (dedupes assets shared by both platforms)
const plans = [];
for (const platform of platforms) {
  const fm = meta.fileMetadata[platform];
  const updateId = randomUUID();

  const file = (relPath, ext, shared) => {
    const buf = readFileSync(path.join(DIST, relPath));
    const sha = createHash('sha256').update(buf);
    const md5 = createHash('md5').update(buf).digest('hex'); // key matches the client's embedded-asset keys → no re-download
    const contentType = MIME[ext] || 'application/octet-stream';
    const key = shared
      ? `cicy-mobile/updates/assets/${sha.copy().digest('hex')}.${ext}`
      : `cicy-mobile/updates/${runtime}/${updateId}/${relPath}`;
    const f = { key, buf, md5, contentType, shared, relPath };
    if (!uploads.has(key)) uploads.set(key, f);
    return { f, entry: { hash: sha.digest('base64url'), key: md5, contentType, fileExtension: `.${ext}`, url: `${CDN}/${key}` } };
  };

  const launch = file(fm.bundle, 'hbc', false);
  const assets = (fm.assets || []).map((a) => file(a.path, a.ext, true));

  plans.push({
    platform,
    launch: launch.f,
    files: 1 + assets.length,
    manifest: {
      id: updateId,
      createdAt: new Date().toISOString(),
      runtimeVersion: runtime,
      launchAsset: launch.entry,
      assets: assets.map((a) => a.entry),
      metadata: {},
      extra: { label, ...(expoClient ? { expoClient } : {}) },
    },
  });
}

// ── 2. upload what the CDN does not already hold ────────────────────────────
let sent = 0;
let sentBytes = 0;
let reused = 0;
await pool([...uploads.values()], UPLOAD_CONCURRENCY, async (f) => {
  if (f.shared && sameOnCdn(await cdnHead(f.key), f)) {
    reused += 1;
    return;
  }
  await put(f.key, f.buf, f.contentType);
  sent += 1;
  sentBytes += f.buf.length;
  console.log(DRY ? 'would upload' : 'uploaded', f.relPath, `(${f.buf.length} B)`);
});
console.log(`${DRY ? 'would upload' : 'uploaded'} ${sent} file(s), ${(sentBytes / 1048576).toFixed(1)} MB; ${reused} asset(s) already on the CDN`);

// ── 3. the bundles must be readable where the phones will fetch them ────────
// A manifest pointing at a bundle the CDN cannot serve would fail the update
// on every device, so prove it before the switch (a fresh object can take a
// moment to show up on the public domain — hence the retries).
if (!DRY) {
  for (const { platform, launch } of plans) {
    let ok = false;
    for (let attempt = 1; attempt <= 6 && !ok; attempt += 1) {
      ok = sameOnCdn(await cdnHead(launch.key), launch);
      if (!ok) await sleep(attempt * 2000);
    }
    if (!ok) throw new Error(`[${platform}] bundle not readable on the CDN: ${CDN}/${launch.key} — manifests left untouched`);
  }
}

// ── 4. switch the manifests — LAST, all platforms together ──────────────────
for (const { platform, manifest, files } of plans) {
  const body = Buffer.from(JSON.stringify(manifest));
  const signed = signManifest
    ? Buffer.from(JSON.stringify({ sig: signManifest(body), body: body.toString('utf8') }))
    : null;
  if (DRY) {
    const out = path.join(DIST, `ota-manifest-${platform}.json`);
    writeFileSync(out, body);
    if (signed) writeFileSync(path.join(DIST, `ota-manifest-${platform}.signed.json`), signed);
    console.log(`dry run: manifest → ${out}${signed ? ' (+ .signed.json)' : ''}`);
    continue;
  }
  // Signed pair first: builds that verify signatures read only this object.
  if (signed) await put(`cicy-mobile/updates/${runtime}/manifest-${platform}.signed.json`, signed, 'application/json');
  await put(`cicy-mobile/updates/${runtime}/manifest-${platform}.json`, body, 'application/json');
  if (platform === 'android') {
    // legacy path: pre-platform-routing clients/worker fall back to this
    await put(`cicy-mobile/updates/${runtime}/manifest.json`, body, 'application/json');
  }
  console.log(`OTA published: platform=${platform} runtime=${runtime} id=${manifest.id} label=${label} files=${files} signed=${!!signed}`);
}
