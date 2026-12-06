// Runs the orders in <dir>/pedidos.json that have no result yet. Each order is
//   { id, tipo: 'cuenta'|'voz'|'musica'|'sonido'|'imagen'|'video', cuerpo: {…request body} }
// and its result is written to <dir>/salida/<id>.<ext> (or <id>.error.txt).
// A video already started is kept in <id>.gen.json: a later run asks for that one again
// instead of paying for another.
import fs from 'node:fs';
import path from 'node:path';

const dir = process.argv[2];
const out = path.join(dir, 'salida');
fs.mkdirSync(out, { recursive: true });
const KEY = process.env.ELEVENLABS_API_KEY, VOICE = process.env.ELEVENLABS_VOICE_ID;
const API = 'https://api.elevenlabs.io';
const H = { 'xi-api-key': KEY, 'Content-Type': 'application/json' };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const save = (n, d) => fs.writeFileSync(path.join(out, n), d);

async function post(url, body) {
  const r = await fetch(API + url, { method: 'POST', headers: H, body: JSON.stringify(body) });
  const cost = [...r.headers].filter(([k]) => /cost|credit|character-c/i.test(k));
  if (cost.length) fs.appendFileSync(path.join(out, 'costos.txt'), `${url.split('?')[0].replace(VOICE, 'voz')} ${JSON.stringify(cost)}\n`);
  if (!r.ok) throw new Error(`${r.status} ${(await r.text()).slice(0, 1500)}`);
  return r;
}
const get = async (url) => {
  const r = await fetch(API + url, { headers: H });
  if (!r.ok) throw new Error(`${r.status} ${(await r.text()).slice(0, 1500)}`);
  return r.json();
};

/** "@file.png" anywhere in an order becomes that file, inline. */
function inline(v) {
  if (typeof v === 'string' && v.startsWith('@')) {
    const ext = path.extname(v).slice(1).replace('jpg', 'jpeg');
    return { type: 'inline_base64', mime_type: `image/${ext}`, content_base64: fs.readFileSync(path.join(dir, v.slice(1))).toString('base64') };
  }
  if (Array.isArray(v)) return v.map(inline);
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, inline(x)]));
  return v;
}

async function flow(kind, p) {
  const f = path.join(out, `${p.id}.gen.json`);
  let id = fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf8')).id : null;
  if (!id) {
    const d = await (await post(`/v1/flows/${kind}`, inline(p.cuerpo))).json();
    id = d.id ?? d.generation_id;
    save(`${p.id}.gen.json`, JSON.stringify(d));
  }
  for (let i = 0; i < 180; i++) {
    const g = await get(`/v1/flows/${kind}/${id}`);
    if (g.status === 'completed') {
      const b = Buffer.from(await (await fetch(g.content_url)).arrayBuffer());
      save(`${p.id}.${g.content_mime_type.split('/')[1].replace('jpeg', 'jpg')}`, b);
      return;
    }
    if (g.status === 'failed') { fs.rmSync(f); throw new Error(`${g.failure_reason}: ${g.error_message}`); }
    await sleep(8000);
  }
  throw new Error('sin respuesta a tiempo');
}

const RUN = {
  async cuenta(p) {
    const s = await get('/v1/user/subscription');
    const pick = ['tier', 'status', 'character_count', 'character_limit', 'next_character_count_reset_unix', 'can_extend_character_limit', 'allowed_to_extend_character_limit', 'max_credit_limit_extension'];
    save(`${p.id}.json`, JSON.stringify(Object.fromEntries(pick.map((k) => [k, s[k]])), null, 1));
  },
  async modelos(p) {
    const r = await fetch('https://api.openai.com/v1/models', { headers: { Authorization: `Bearer ${process.env.OPENAI_API_KEY}` } });
    const d = await r.json();
    if (!r.ok) throw new Error(`${r.status} ${d.error?.message}`);
    save(`${p.id}.json`, JSON.stringify(d.data.map((m) => m.id).sort()));
  },
  async voz(p) {
    const d = await (await post(`/v1/text-to-speech/${VOICE}/with-timestamps?output_format=mp3_44100_128`, p.cuerpo)).json();
    save(`${p.id}.mp3`, Buffer.from(d.audio_base64, 'base64'));
    save(`${p.id}.json`, JSON.stringify(d.alignment ?? d.normalized_alignment ?? null));
  },
  async musica(p) { save(`${p.id}.mp3`, Buffer.from(await (await post('/v1/music?output_format=mp3_48000_192', p.cuerpo)).arrayBuffer())); },
  async sonido(p) { save(`${p.id}.mp3`, Buffer.from(await (await post('/v1/sound-generation?output_format=mp3_44100_192', p.cuerpo)).arrayBuffer())); },
  // pictures of the video with the factory's OpenAI key (the ElevenLabs key has no permission for them)
  async dibujo(p) {
    const form = new FormData();
    for (const [k, v] of Object.entries(p.cuerpo)) if (k !== 'referencias') form.set(k, v);
    for (const r of p.cuerpo.referencias) form.append('image[]', new Blob([fs.readFileSync(path.join(dir, r))], { type: 'image/png' }), r);
    const r = await fetch('https://api.openai.com/v1/images/edits', { method: 'POST', headers: { Authorization: `Bearer ${process.env.OPENAI_API_KEY}` }, body: form, signal: AbortSignal.timeout(400_000) });
    const d = await r.json();
    if (!r.ok) throw new Error(`${r.status} ${d.error?.message}`);
    save(`${p.id}.png`, Buffer.from(d.data[0].b64_json, 'base64'));
  },
  imagen: (p) => flow('image', p),
  video: (p) => flow('video', p),
};

const done = (id) => fs.readdirSync(out).some((f) => f.startsWith(`${id}.`) && !/\.(error\.txt|gen\.json)$/.test(f));
const todo = JSON.parse(fs.readFileSync(path.join(dir, 'pedidos.json'), 'utf8')).filter((p) => !done(p.id));
let ok = 0;
await Promise.all(todo.map(async (p) => {
  const err = path.join(out, `${p.id}.error.txt`);
  try { await RUN[p.tipo](p); ok++; fs.rmSync(err, { force: true }); }
  catch (e) { fs.writeFileSync(err, String(e.message ?? e)); }
}));
console.log(`${ok} de ${todo.length} listos`);
