import 'dotenv/config';
import WebSocket from 'ws';

const TOKEN = process.env.FLUXER_USER_TOKEN;
const GATEWAY_URL = process.env.FLUXER_GATEWAY_URL;

if (!TOKEN || !GATEWAY_URL) {
  console.error('Missing FLUXER_USER_TOKEN or FLUXER_GATEWAY_URL');
  process.exit(1);
}

let socket;
let heartbeat;
let reconnectTimer;
let sequence = null;
let sessionId = null;
let reconnectDelay = 5000;
let intentionalClose = false;
let awaitingAck = false;

function log(message) {
  console.log(`[KeepAlive] ${new Date().toISOString()} ${message}`);
}

function stopHeartbeat() {
  if (heartbeat) {
    clearInterval(heartbeat);
    heartbeat = null;
  }

  awaitingAck = false;
}

function send(op, data) {
  if (socket?.readyState === WebSocket.OPEN) {
    socket.send(JSON.stringify({ op, d: data }));
  }
}

function startHeartbeat(interval) {
  stopHeartbeat();

  const beat = () => {
    if (awaitingAck) {
      log('No heartbeat acknowledgement. Closing the connection to force a reconnect.');

      socket?.terminate();
      return;
    }

    awaitingAck = true;
    send(1, sequence);
  };

  heartbeat = setInterval(beat, interval);
  beat();
}

function connect() {
  if (socket && (socket.readyState === WebSocket.CONNECTING || socket.readyState === WebSocket.OPEN)) {
    return;
  }

  stopHeartbeat();

  log('Connecting to Fluxer Gateway...');

  socket = new WebSocket(GATEWAY_URL, { handshakeTimeout: 15000 });

  socket.on('open', () => {
    log('Gateway connection established.');
  });

  socket.on('message', (raw) => {
    let packet;

    try {
      packet = JSON.parse(raw.toString());
    } catch {
      return;
    }

    if (packet.s !== undefined && packet.s !== null) {
      sequence = packet.s;
    }

    switch (packet.op) {
      case 10: {
        const interval = Number(packet.d?.heartbeat_interval);

        if (!Number.isFinite(interval) || interval < 1000) {
          log(`Invalid heartbeat interval (${packet.d?.heartbeat_interval}). Reconnecting.`);

          socket.close();
          return;
        }

        startHeartbeat(interval);

        if (sessionId) {
          send(6, {
            token: TOKEN,
            session_id: sessionId,
            seq: sequence ?? 0
          });
        } else {
          send(2, {
            token: TOKEN,
            properties: {
              os: 'Linux',
              browser: 'Fluxer KeepAlive',
              device: 'desktop'
            },
            presence: {
              status: 'online',
              afk: false,
              mobile: false
            }
          });
        }

        break;
      }

      case 11:
        awaitingAck = false;
        break;

      case 0:
        if (packet.t === 'READY') {
          sessionId = packet.d.session_id;
          reconnectDelay = 5000;
          log('Account authenticated and online.');
        }

        if (packet.t === 'RESUMED') {
          reconnectDelay = 5000;
          log('Session resumed successfully.');
        }

        break;

      case 7:
        log('Gateway requested reconnection.');
        socket.close();
        break;

      case 9:
        log('Session cannot be resumed. Starting a new session.');
        sessionId = null;
        sequence = null;

        send(2, {
          token: TOKEN,
          properties: {
            os: 'Linux',
            browser: 'Fluxer KeepAlive',
            device: 'desktop'
          },
          presence: {
            status: 'online',
            afk: false,
            mobile: false
          }
        });
        break;
    }
  });

  socket.on('error', (error) => {
    log(`WebSocket error: ${error.message}`);

    if (!intentionalClose && socket.readyState === WebSocket.CLOSED) {
      scheduleReconnect();
    }
  });

  socket.on('close', (code) => {
    stopHeartbeat();

    log(`Connection closed (${code}).`);

    if (intentionalClose) return;

    if ([4004, 4012].includes(code)) {
      log('Authentication or protocol error. Check configuration. Exiting so pm2 reports the failure.');

      setTimeout(() => process.exit(1), 5000);
      return;
    }

    scheduleReconnect();
  });
}

function scheduleReconnect() {
  if (reconnectTimer || intentionalClose) return;

  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connect();
  }, reconnectDelay);

  reconnectDelay = Math.min(reconnectDelay * 2, 60000);

  log(`Reconnecting in ${reconnectDelay / 2} seconds.`);
}

function shutdown() {
  intentionalClose = true;
  stopHeartbeat();

  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }

  socket?.close();

  log('KeepAlive stopped.');
  process.exit(0);
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

connect();
