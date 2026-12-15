// ALNIVA social bot — publishes due, approved items from queue.json to Instagram (Graph API).
// Runs in GitHub Actions on a schedule; secrets come from env: IG_ACCESS_TOKEN, IG_USER_ID.
// Local dry run:  DRY_RUN=1 node publish.mjs      Force one item:  ONLY=<item id> node publish.mjs
import fs from 'node:fs';

const G = 'https://graph.facebook.com/v21.0';
const { IG_ACCESS_TOKEN: TOKEN, IG_USER_ID: IG, DRY_RUN, ONLY } = process.env;
const QUEUE = new URL('./queue.json', import.meta.url);
const missing = [['IG_ACCESS_TOKEN', TOKEN], ['IG_USER_ID', IG]].filter(([, v]) => !v || !v.trim()).map(([k]) => k);
if (missing.length) {
  console.error(`Missing GitHub secret(s): ${missing.join(', ')} → repo Settings → Secrets and variables → Actions → New repository secret (exact name, no spaces).`);
  process.exit(1);
}
const MAX_LATE_H = 14; // never post more than 14 h after its slot (GitHub cron can lag hours; avoids surprise posts days later)

const queue = JSON.parse(fs.readFileSync(QUEUE, 'utf8'));
const save = () => fs.writeFileSync(QUEUE, JSON.stringify(queue, null, 2) + '\n');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function api(method, path, params = {}) {
  const body = new URLSearchParams({ ...params, access_token: TOKEN });
  const url = method === 'GET' ? `${G}/${path}?${body}` : `${G}/${path}`;
  const res = await fetch(url, method === 'GET' ? {} : { method, body });
  const j = await res.json();
  if (j.error) throw new Error(`${path}: ${j.error.code} ${j.error.message}`);
  return j;
}

async function waitReady(id, label) {
  for (let i = 0; i < 60; i++) { // up to ~10 min for video processing
    const { status_code: s, status } = await api('GET', id, { fields: 'status_code,status' });
    if (s === 'FINISHED') return;
    if (s === 'ERROR' || s === 'EXPIRED') throw new Error(`${label} container ${s}: ${status}`);
    await sleep(10000);
  }
  throw new Error(`${label} container not ready after 10 min`);
}

// Safety net against double posting if a previous run published but could not commit queue.json.
async function alreadyPosted(caption) {
  const { data } = await api('GET', `${IG}/media`, { fields: 'caption,permalink', limit: '8' });
  const head = caption.slice(0, 80);
  return data.find((m) => (m.caption || '').startsWith(head));
}

// Stories have no caption → duplicate check = a story posted since this item's slot that no other queue item
// already accounts for (published items carry their Instagram media id), so two stories in one run don't collide.
async function storyAlreadyPosted(item) {
  const { data } = await api('GET', `${IG}/stories`, { fields: 'id,timestamp,permalink' });
  const known = new Set(queue.items.filter((i) => i !== item && i.status === 'published').map((i) => i.ig_id || i.id));
  return (data || []).find((s) => Date.parse(s.timestamp) >= Date.parse(item.at) - 5 * 60e3 && !known.has(s.id));
}

async function publish(item) {
  const dup = item.type === 'STORIES' ? await storyAlreadyPosted(item) : await alreadyPosted(item.caption);
  if (dup) return { permalink: dup.permalink, note: 'found existing post already published for this slot' };
  let creation;
  if (item.type === 'STORIES') { // video or image story (API cannot add stickers/links)
    const isImage = /\.(jpe?g|png)$/i.test(item.media[0]);
    ({ id: creation } = await api('POST', `${IG}/media`, { media_type: 'STORIES', [isImage ? 'image_url' : 'video_url']: item.media[0] }));
    await waitReady(creation, 'story');
  } else if (item.type === 'REELS') {
    ({ id: creation } = await api('POST', `${IG}/media`, { media_type: 'REELS', video_url: item.media[0], caption: item.caption, share_to_feed: 'true' }));
    await waitReady(creation, 'reel');
  } else if (item.type === 'CAROUSEL') {
    const children = [];
    for (const url of item.media) {
      const { id } = await api('POST', `${IG}/media`, { image_url: url, is_carousel_item: 'true' });
      await waitReady(id, 'slide');
      children.push(id);
    }
    ({ id: creation } = await api('POST', `${IG}/media`, { media_type: 'CAROUSEL', children: children.join(','), caption: item.caption }));
    await waitReady(creation, 'carousel');
  } else throw new Error(`unknown type ${item.type}`);
  const { id } = await api('POST', `${IG}/media_publish`, { creation_id: creation });
  const { permalink } = await api('GET', id, { fields: 'permalink' });
  return { id, permalink };
}

if (process.env.CHECK) { // read-only health check: token + account + pending items, posts nothing
  const me = await api('GET', IG, { fields: 'username,followers_count,media_count' });
  const lim = await api('GET', `${IG}/content_publishing_limit`, { fields: 'quota_usage' });
  const pending = queue.items.filter((i) => i.approved && i.status === 'pending');
  console.log(`OK @${me.username} · ${me.followers_count} followers · ${me.media_count} posts · quota used ${lim.data[0].quota_usage}`);
  console.log(`pending items: ${pending.length}, next: ${pending.map((i) => i.at).sort()[0] || '-'}`);
  process.exit(0);
}

const now = Date.now();
let failed = 0;
for (const item of queue.items) {
  if (ONLY ? item.id !== ONLY : (!item.approved || item.status !== 'pending')) continue;
  const due = Date.parse(item.at);
  if (!ONLY && (due > now || now - due > MAX_LATE_H * 3600e3)) {
    if (now - due > MAX_LATE_H * 3600e3 && item.status === 'pending') { item.status = 'missed'; save(); console.log('MISSED', item.id); }
    continue;
  }
  console.log('PUBLISH', item.id, item.type, item.at);
  if (DRY_RUN) continue;
  try {
    const r = await publish(item);
    const { id: ig_id, ...rest } = r; // keep the queue id; the Instagram media id goes to ig_id
    Object.assign(item, { status: 'published', published_at: new Date().toISOString(), ...(ig_id && { ig_id }), ...rest });
    console.log('  ok', r.permalink);
  } catch (e) {
    failed++;
    item.last_error = String(e.message).slice(0, 300);
    console.error('  FAIL', item.last_error);
  }
  save();
}
if (failed) process.exit(1); // marks the Actions run red → GitHub e-mails the repo owner
