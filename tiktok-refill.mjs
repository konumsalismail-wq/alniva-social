// Adds pending TikTok videos from tiktok-queue.json to Buffer (GraphQL API) whenever a slot is free.
// Buffer's free plan holds max 10 scheduled posts per channel, so this runs daily after the 20:00 TR post
// and creates as many as Buffer accepts; when Buffer refuses (queue full) it stops and retries next run.
// Env: BUFFER_API_KEY, BUFFER_TIKTOK_CHANNEL_ID.
import fs from 'node:fs';

const KEY = process.env.BUFFER_API_KEY, CHANNEL = process.env.BUFFER_TIKTOK_CHANNEL_ID;
if (!KEY || !CHANNEL) { console.error('Missing GitHub secret BUFFER_API_KEY or BUFFER_TIKTOK_CHANNEL_ID'); process.exit(1); }

const FILE = new URL('./tiktok-queue.json', import.meta.url);
const queue = JSON.parse(fs.readFileSync(FILE, 'utf8'));
const save = () => fs.writeFileSync(FILE, JSON.stringify(queue, null, 1) + '\n');

async function gql(query, variables) {
  const res = await fetch('https://api.buffer.com', {
    method: 'POST', headers: { Authorization: `Bearer ${KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ query, variables }), signal: AbortSignal.timeout(60_000),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok || json.errors) throw new Error(`HTTP ${res.status} ${JSON.stringify(json.errors ?? json)}`);
  return json.data;
}

const MUT = `mutation($input: CreatePostInput!) { createPost(input: $input) {
  ... on PostActionSuccess { post { id dueAt } }
  ... on MutationError { message } } }`;

const now = Date.now();
const pending = queue.items.filter((i) => i.status === 'pending').sort((a, b) => a.at.localeCompare(b.at));
console.log(`${pending.length} pending TikTok item(s)`);
for (const item of pending) {
  if (new Date(item.at).getTime() < now + 30 * 60e3) {
    item.status = 'missed'; item.error = 'due time passed before a Buffer slot opened'; save();
    console.log(`${item.id}: MISSED (${item.at})`); continue;
  }
  const input = { channelId: CHANNEL, text: item.text, schedulingType: 'automatic', mode: 'customScheduled', dueAt: item.at,
    assets: [{ video: { url: item.video, metadata: { thumbnailOffset: 1000 } } }], metadata: { tiktok: { isAiGenerated: false } } };
  let r;
  try { r = (await gql(MUT, { input })).createPost; } catch (e) {
    console.log(`${item.id}: Buffer error — ${e.message}. Stopping; will retry next run.`);
    if (/HTTP 401|HTTP 403/.test(e.message)) process.exitCode = 1; // bad key → red run
    break;
  }
  if (!r?.post) { console.log(`${item.id}: Buffer refused — "${r?.message}". Stopping; will retry next run.`); break; }
  Object.assign(item, { status: 'scheduled', bufferId: r.post.id, scheduledAt: new Date().toISOString() }); save();
  console.log(`${item.id}: scheduled in Buffer (${r.post.id}) for ${r.post.dueAt}`);
}
if (queue.items.some((i) => i.status === 'missed')) process.exitCode = 1; // make a missed post visible as a red run
