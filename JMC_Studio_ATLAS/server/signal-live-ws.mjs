/**
 * JMC SIGNAL LIVE — Zero-Dependency Local Binary WebSocket PCM & Low-Latency MIDI Bridge (RFC 6455).
 * Streams interleaved Float32 stereo PCM frames from signal-live-engine to Electron AudioWorklet
 * and receives low-latency MIDI events over the same persistent loopback socket.
 */
import crypto from 'node:crypto';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

function buildWsFrame(opcode, payloadBuf) {
  const len = payloadBuf.length;
  let header;
  if (len < 126) {
    header = Buffer.allocUnsafe(2);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.allocUnsafe(4);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.allocUnsafe(10);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payloadBuf]);
}

export function attachSignalLiveWebSocket(server, { signalLive, port }) {
  const allowedHosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`]);
  const allowedOrigins = new Set([`http://127.0.0.1:${port}`, `http://localhost:${port}`]);

  server.on('upgrade', (req, socket) => {
    try {
      const host = String(req.headers.host || '');
      const origin = String(req.headers.origin || '');
      const url = new URL(req.url || '/', `http://127.0.0.1:${port}`);

      if (url.pathname !== '/ws/signal-live-audio') {
        socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
        socket.destroy();
        return;
      }
      if (!allowedHosts.has(host) || (origin && !allowedOrigins.has(origin))) {
        socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
        socket.destroy();
        return;
      }
      const key = req.headers['sec-websocket-key'];
      if (!key || typeof key !== 'string') {
        socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
        socket.destroy();
        return;
      }

      const accept = crypto.createHash('sha1').update(key + WS_GUID).digest('base64');
      socket.write(
        'HTTP/1.1 101 Switching Protocols\r\n' +
          'Upgrade: websocket\r\n' +
          'Connection: Upgrade\r\n' +
          `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
      );
      if (socket.setNoDelay) socket.setNoDelay(true);

      let closed = false;
      const removeSink = signalLive.engine.addOutputSink((pcmBuf) => {
        if (closed || socket.destroyed || !socket.writable) return;
        // Drop frame if TCP backpressure builds up (>64 KB queued) to protect realtime latency
        if (socket.writableLength > 65536) return;
        socket.write(buildWsFrame(0x02, pcmBuf));
      });

      let rxBuf = Buffer.alloc(0);
      socket.on('data', (chunk) => {
        rxBuf = Buffer.concat([rxBuf, chunk]);
        if (rxBuf.length > 65536) {
          socket.destroy();
          return;
        }
        while (rxBuf.length >= 2) {
          const b0 = rxBuf[0];
          const b1 = rxBuf[1];
          const opcode = b0 & 0x0f;
          const masked = (b1 & 0x80) !== 0;
          let payloadLen = b1 & 0x7f;
          let pos = 2;
          if (payloadLen === 126) {
            if (rxBuf.length < 4) return;
            payloadLen = rxBuf.readUInt16BE(2);
            pos = 4;
          } else if (payloadLen === 127) {
            socket.destroy();
            return;
          }
          const need = pos + (masked ? 4 : 0) + payloadLen;
          if (rxBuf.length < need) return;

          let payload = rxBuf.subarray(pos + (masked ? 4 : 0), need);
          if (masked) {
            const mask = rxBuf.subarray(pos, pos + 4);
            const unmasked = Buffer.allocUnsafe(payloadLen);
            for (let i = 0; i < payloadLen; i++) unmasked[i] = payload[i] ^ mask[i & 3];
            payload = unmasked;
          }
          rxBuf = rxBuf.subarray(need);

          if (opcode === 0x08) {
            socket.end(buildWsFrame(0x08, Buffer.alloc(0)));
            return;
          }
          if (opcode === 0x09) {
            socket.write(buildWsFrame(0x0a, payload));
            continue;
          }
          if (opcode === 0x01 && payload.length > 0 && payload.length <= 32768) {
            try {
              const msg = JSON.parse(payload.toString('utf8'));
              if (Array.isArray(msg.events)) {
                for (const ev of msg.events) signalLive.engine.ingestMidiEvent(ev);
              } else if (msg && typeof msg.type === 'string') {
                signalLive.engine.ingestMidiEvent(msg);
              }
            } catch { /* ignore malformed JSON frame */ }
          }
        }
      });

      const cleanup = () => {
        if (closed) return;
        closed = true;
        removeSink();
      };
      socket.on('close', cleanup);
      socket.on('error', cleanup);
      socket.on('end', cleanup);
    } catch {
      try { socket.destroy(); } catch { /* ignore */ }
    }
  });
}
