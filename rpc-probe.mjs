import WebSocket from 'ws';
const ws = new WebSocket('ws://127.0.0.1:58401/rpc');
const id = () => Math.random().toString(36).slice(2);
const pending = new Map();
const call = (method, params) => new Promise((res, rej) => {
  const rid = id(); pending.set(rid, { res, rej });
  ws.send(JSON.stringify({ id: rid, method, params }));
});
ws.on('message', (raw) => {
  const msg = JSON.parse(String(raw));
  const p = pending.get(msg.id);
  if (!p) return;
  pending.delete(msg.id);
  msg.error ? p.rej(new Error(msg.error.message)) : p.res(msg.result);
});
ws.on('open', async () => {
  try {
    const list = await call('rooms.list', {});
    console.log('rooms:', Array.isArray(list) ? list.length : typeof list);
    const rows = await call('bots.rows', {});
    console.log('bots.rows:', rows?.rows?.length, '首行:', JSON.stringify(rows?.rows?.[0] ?? {}).slice(0, 220));
    const bots = await call('bots.list', {});
    console.log('bots.list:', bots?.length, '样例:', JSON.stringify(bots?.[0] ?? {}).slice(0, 200));
  } catch (e) { console.error('ERR', e.message); }
  ws.close();
});
