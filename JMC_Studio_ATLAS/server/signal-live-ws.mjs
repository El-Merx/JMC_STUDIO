/**
 * JMC SIGNAL LIVE — Local-only RFC 6455 Binary WebSocket Audio + MIDI + Vocal Monitor Bridge (Zero external deps).
 * Streams framed Float32 stereo PCM (`JMCP` 24-byte header + interleaved Float32) from `signal-live-engine.mjs`
 * to the renderer AudioWorklet (`live-vst-output-worklet.js`), receives low-latency MIDI events,
 * receives Worklet `consumer_stats` demand/watermark telemetry (S01/S03),
 * and receives live vocal/audio input frames (`JMCI` 12-byte header + interleaved Float32) for real VST3 vocal monitoring (S10).
 *
 * Security (RT-12): Strictly validates local Host AND local Origin (localhost / 127.0.0.1 / [::1]) on upgrade.
 */
import crypto from 'node:crypto';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
export const JMCP_MAGIC = 0x50434d4a; // "JMCP" LE
export const JMCI_MAGIC = 0x49434d4a; // "JMCI" LE

function encodeWsFrame(opcode, payloadBuf) {
  const len = payloadBuf.length;
  let header;
  if (len < 126) {
    header = Buffer.allocUnsafe(2);
    header[0] = 0x80 | opcode;
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.allocUnsafe(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.allocUnsafe(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payloadBuf]);
}

function packFramedPcm(pcmBuf, meta = {}) {
  const header = Buffer.allocUnsafe(24);
  header.writeUInt32LE(JMCP_MAGIC, 0);
  header.writeUInt32LE((meta.sequence ?? 0) >>> 0, 4);
  header.writeUInt32LE((meta.frames ?? (pcmBuf.length >> 3)) >>> 0, 8);
  header.writeUInt32LE((meta.sampleRate ?? 48000) >>> 0, 12);
  header.writeUInt32LE((meta.framePos ?? 0) >>> 0, 16);
  header.writeUInt32LE(meta.clippedSamples > 0 ? 1 : 0, 20);
  return Buffer.concat([header, pcmBuf]);
}

function isAllowedLocalHost(hostHeader, port) {
  if (!hostHeader) return false;
  const h = String(hostHeader).toLowerCase();
  const allowed = new Set([
    `localhost:${port}`,
    `127.0.0.1:${port}`,
    `[::1]:${port}`,
    'localhost',
    '127.0.0.1',
    '[::1]',
  ]);
  return allowed.has(h) || /^(localhost|127\.0\.0\.1|\[::1\]):\d+$/.test(h);
}

function isAllowedLocalOrigin(originHeader, port) {
  if (!originHeader) return true; // Electron/Node local client without Origin header
  try {
    const u = new URL(originHeader);
    const isLocal = u.hostname === 'localhost' || u.hostname === '127.0.0.1' || u.hostname === '::1';
    if (!isLocal) return false;
    if (port && u.port && Number(u.port) !== Number(port)) return false;
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch {
    return false;
  }
}

export function attachSignalLiveWebSocket(server, { signalLive, port } = {}) {
  const liveEngine = signalLive?.engine ?? signalLive;
  const clients = new Set();

  server.on('upgrade', (req, socket) => {
    try {
      const host = String(req.headers.host || '');
      const origin = req.headers.origin ? String(req.headers.origin) : '';
      if (!isAllowedLocalHost(host, port) || !isAllowedLocalOrigin(origin, port)) {
        socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
        return;
      }
      const url = new URL(req.url || '/', `http://${host}`);
      if (url.pathname !== '/ws/signal-live-audio') {
        socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
        return;
      }
      const key = req.headers['sec-websocket-key'];
      if (!key || typeof key !== 'string') {
        socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
        return;
      }

      const accept = crypto.createHash('sha1').update(key + WS_GUID).digest('base64');
      socket.write(
        'HTTP/1.1 101 Switching Protocols\r\n' +
          'Upgrade: websocket\r\n' +
          'Connection: Upgrade\r\n' +
          `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
      );
      socket.setNoDelay?.(true);

      const client = { socket, closed: false, inFlightTracks: new Set() };
      clients.add(client);

      // Register as realtime PCM output sink (starts monotonic hrtime engine automatically when WebAudio active)
      const unsubscribe = liveEngine.addOutputSink((pcmBuf, meta) => {
        if (client.closed || socket.destroyed) return;
        // BUG-015: When native ASIO/WASAPI duplex owns physical output, do not push duplicate PCM to WebAudio Worklet
        if (liveEngine.isNativeOutputActive?.()) return;
        // S03: Explicit backpressure drop accounting (never silently drop PCM frames!)
        if (socket.writableLength > 65536) {
          liveEngine.recordWsDrop?.(1);
          return;
        }
        try {
          const framed = packFramedPcm(pcmBuf, meta);
          socket.write(encodeWsFrame(0x02, framed));
        } catch {
          cleanup();
        }
      });

      // Send initial hello text frame with current engine sampleRate/blockSize
      const trace = liveEngine.getSignalTrace();
      try {
        socket.write(
          encodeWsFrame(
            0x01,
            Buffer.from(
              JSON.stringify({
                type: 'ready',
                protocol: 'jmcp-v1',
                sampleRate: trace.sampleRate,
                blockSize: trace.blockSize,
              })
            )
          )
        );
      } catch {
        /* ignore */
      }

      let rxBuf = Buffer.alloc(0);

      function cleanup() {
        if (client.closed) return;
        client.closed = true;
        client.inFlightTracks.clear();
        clients.delete(client);
        unsubscribe();
        try {
          socket.destroy();
        } catch {
          /* ignore */
        }
      }

      function handleBinaryPayload(payload) {
        if (payload.length < 12) return;
        const magic = payload.readUInt32LE(0);
        if (magic !== JMCI_MAGIC) return;
        const trackId = payload.readUInt32LE(4);
        const frames = payload.readUInt32LE(8);
        if (frames === 0 || frames > 8192 || payload.length !== 12 + frames * 8) return;
        const trackKey = String(trackId);
        if (client.inFlightTracks.has(trackKey)) {
          liveEngine.recordWsDrop?.(1);
          return;
        }
        const inL = new Float32Array(frames);
        const inR = new Float32Array(frames);
        for (let i = 0; i < frames; i++) {
          inL[i] = payload.readFloatLE(12 + i * 8);
          inR[i] = payload.readFloatLE(12 + i * 8 + 4);
        }
        client.inFlightTracks.add(trackKey);
        void liveEngine
          .processMonitorBlock(trackId, inL, inR, { enqueueToMaster: true })
          .catch(() => { /* session may not be active for this track */ })
          .finally(() => {
            client.inFlightTracks.delete(trackKey);
          });
      }

      socket.on('data', (chunk) => {
        rxBuf = Buffer.concat([rxBuf, chunk]);
        while (rxBuf.length >= 2) {
          const b0 = rxBuf[0];
          const b1 = rxBuf[1];
          const opcode = b0 & 0x0f;
          const masked = (b1 & 0x80) !== 0;
          let len = b1 & 0x7f;
          let off = 2;
          if (len === 126) {
            if (rxBuf.length < 4) return;
            len = rxBuf.readUInt16BE(2);
            off = 4;
          } else if (len === 127) {
            if (rxBuf.length < 10) return;
            len = Number(rxBuf.readBigUInt64BE(2));
            off = 10;
          }
          // Protect server memory against malformed huge frames
          if (len > 262144) {
            cleanup();
            return;
          }
          const maskLen = masked ? 4 : 0;
          if (rxBuf.length < off + maskLen + len) return;
          const maskKey = masked ? rxBuf.subarray(off, off + 4) : null;
          const payload = Buffer.from(rxBuf.subarray(off + maskLen, off + maskLen + len));
          rxBuf = rxBuf.subarray(off + maskLen + len);
          if (maskKey) {
            for (let i = 0; i < payload.length; i++) payload[i] ^= maskKey[i & 3];
          }

          if (opcode === 0x08) {
            try {
              socket.write(encodeWsFrame(0x08, Buffer.alloc(0)));
            } catch {
              /* ignore */
            }
            cleanup();
            return;
          }
          if (opcode === 0x09) {
            try {
              socket.write(encodeWsFrame(0x0a, payload));
            } catch {
              /* ignore */
            }
            continue;
          }
          if (opcode === 0x02) {
            handleBinaryPayload(payload);
            continue;
          }
          if (opcode === 0x01 && payload.length > 0 && payload.length <= 32768) {
            try {
              const msg = JSON.parse(payload.toString('utf8'));
              if (msg?.type === 'consumer_stats' || msg?.type === 'demand') {
                liveEngine.updateConsumerStats?.(msg);
              } else if (msg?.type === 'ping') {
                socket.write(encodeWsFrame(0x01, Buffer.from('{"type":"pong"}')));
              } else if (Array.isArray(msg?.events)) {
                for (const ev of msg.events) liveEngine.ingestMidiEvent(ev);
              } else if (msg && typeof msg.type === 'string') {
                liveEngine.ingestMidiEvent(msg);
              }
            } catch {
              /* ignore malformed client JSON */
            }
          }
        }
      });

      socket.on('error', cleanup);
      socket.on('close', cleanup);
    } catch {
      try {
        socket.destroy();
      } catch {
        /* ignore */
      }
    }
  });

  return {
    clientCount: () => clients.size,
    closeAll: () => {
      for (const c of [...clients]) {
        try {
          c.socket.destroy();
        } catch {
          /* ignore */
        }
      }
      clients.clear();
    },
  };
}
