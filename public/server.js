// KALPDEVRE — Sıfır bağımlılıklı Node.js Çevrim İçi 2P Sunucusu (HTTP + WebSocket)
// Çalıştırmak için: node server.js
// Ortam değişkeni PORT ile port değiştirilebilir (örn. Render / Railway / Fly.io için).

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = Number(process.env.PORT) || 8080;
const CANDIDATES = [
  path.join(__dirname, 'kalpdevre.html'),
  path.join(__dirname, 'index.html'),
  path.join(__dirname, 'public', 'kalpdevre.html'),
  path.join(__dirname, 'public', 'index.html'),
  path.join(process.cwd(), 'kalpdevre.html'),
  path.join(process.cwd(), 'index.html'),
];
function findHtml() {
  return CANDIDATES.find(p => fs.existsSync(p)) || null;
}
const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

const rooms = new Map(); // code -> { host: client, guest: client | null }
const CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

function makeCode() {
  let code = '';
  do {
    code = '';
    for (let i = 0; i < 5; i++) code += CHARS[Math.floor(Math.random() * CHARS.length)];
  } while (rooms.has(code));
  return code;
}

function encodeFrame(text) {
  const payload = Buffer.from(text, 'utf8');
  const len = payload.length;
  let header;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[0] = 0x81; // FIN + text frame
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x81;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x81;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payload]);
}

function sendJSON(client, obj) {
  if (!client || client.closed || !client.socket.writable) return;
  try {
    client.socket.write(encodeFrame(JSON.stringify(obj)));
  } catch (e) {}
}

function leaveRoom(client) {
  const code = client.room;
  if (!code) return;
  const room = rooms.get(code);
  client.room = null;
  if (!room) return;
  if (room.host === client) {
    if (room.guest) {
      room.guest.room = null;
      sendJSON(room.guest, { t: 'peer_left' });
    }
    rooms.delete(code);
    console.log(`[ODA KAPANDI] ${code}`);
  } else if (room.guest === client) {
    room.guest = null;
    sendJSON(room.host, { t: 'peer_left' });
    console.log(`[P2 AYRILDI] ${code}`);
  }
}

function handleMessage(client, raw) {
  let msg;
  try { msg = JSON.parse(raw); } catch (e) { return; }
  if (!msg || !msg.t) return;

  if (msg.t === 'create') {
    leaveRoom(client);
    const code = makeCode();
    rooms.set(code, { host: client, guest: null });
    client.room = code;
    client.role = 0;
    sendJSON(client, { t: 'created', room: code });
    console.log(`[ODA OLUŞTURULDU] ${code}`);
    return;
  }

  if (msg.t === 'join') {
    const code = String(msg.room || '').trim().toUpperCase();
    const room = rooms.get(code);
    if (!room) return sendJSON(client, { t: 'err', msg: 'Oda bulunamadı!' });
    if (room.guest) return sendJSON(client, { t: 'err', msg: 'Bu oda dolu!' });
    leaveRoom(client);
    room.guest = client;
    client.room = code;
    client.role = 1;
    sendJSON(client, { t: 'joined', room: code });
    sendJSON(room.host, { t: 'peer_joined' });
    console.log(`[P2 KATILDI] ${code}`);
    return;
  }

  const room = client.room ? rooms.get(client.room) : null;
  if (!room) return;

  // Relay game messages between host and guest
  if (client === room.host && room.guest) {
    if (msg.t === 'start' || msg.t === 'state') {
      sendJSON(room.guest, msg);
    }
  } else if (client === room.guest && room.host) {
    if (msg.t === 'input' || msg.t === 'cmd' || msg.t === 'strike') {
      sendJSON(room.host, msg);
    }
  }
}

const server = http.createServer((req, res) => {
  if (req.url === '/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, rooms: rooms.size }));
    return;
  }
  if (req.url === '/' || req.url === '/index.html' || req.url === '/kalpdevre.html') {
    const htmlPath = findHtml();
    if (!htmlPath) {
      let files = [];
      try { files = fs.readdirSync(__dirname); } catch (e) {}
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('kalpdevre.html veya index.html bulunamadı!\nSunucu klasörü: ' + __dirname + '\nMevcut dosyalar: ' + files.join(', '));
      return;
    }
    fs.readFile(htmlPath, (err, data) => {
      if (err) {
        res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('HTML dosyası okunamadı: ' + err.message);
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(data);
    });
    return;
  }
  res.writeHead(404);
  res.end('Not found');
});

server.on('upgrade', (req, socket) => {
  const key = req.headers['sec-websocket-key'];
  if (!key) { socket.destroy(); return; }
  const accept = crypto.createHash('sha1').update(key + WS_GUID).digest('base64');
  socket.write(
    'HTTP/1.1 101 Switching Protocols\r\n' +
    'Upgrade: websocket\r\n' +
    'Connection: Upgrade\r\n' +
    `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
  );

  const client = { socket, room: null, role: 0, closed: false };
  let buf = Buffer.alloc(0);

  socket.on('data', chunk => {
    buf = Buffer.concat([buf, chunk]);
    while (buf.length >= 2) {
      const b0 = buf[0];
      const b1 = buf[1];
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let len = b1 & 0x7f;
      let offset = 2;

      if (len === 126) {
        if (buf.length < 4) return;
        len = buf.readUInt16BE(2);
        offset = 4;
      } else if (len === 127) {
        if (buf.length < 10) return;
        len = Number(buf.readBigUInt64BE(2));
        offset = 10;
      }

      const maskLen = masked ? 4 : 0;
      if (buf.length < offset + maskLen + len) return;

      let maskKey = null;
      if (masked) {
        maskKey = buf.subarray(offset, offset + 4);
        offset += 4;
      }

      const payload = Buffer.from(buf.subarray(offset, offset + len));
      buf = buf.subarray(offset + len);

      if (masked && maskKey) {
        for (let i = 0; i < payload.length; i++) payload[i] ^= maskKey[i & 3];
      }

      if (opcode === 0x8) { // close
        client.closed = true;
        leaveRoom(client);
        socket.end();
        return;
      } else if (opcode === 0x9) { // ping -> pong
        if (socket.writable) socket.write(Buffer.concat([Buffer.from([0x8a, payload.length]), payload]));
      } else if (opcode === 0x1) { // text
        handleMessage(client, payload.toString('utf8'));
      }
    }
  });

  const onEnd = () => {
    if (!client.closed) {
      client.closed = true;
      leaveRoom(client);
    }
  };
  socket.on('close', onEnd);
  socket.on('error', onEnd);
  socket.on('end', onEnd);
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`KALPDEVRE sunucusu hazır: http://localhost:${PORT}`);
  console.log(`WebSocket adresi: ws://localhost:${PORT}`);
});