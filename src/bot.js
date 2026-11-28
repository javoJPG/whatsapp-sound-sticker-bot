import fs from 'node:fs/promises';
import path from 'node:path';
import makeWASocket, {
  Browsers,
  DisconnectReason,
  downloadMediaMessage,
  extractMessageContent,
  fetchLatestBaileysVersion,
  getContentType,
  normalizeMessageContent,
  useMultiFileAuthState
} from '@whiskeysockets/baileys';
import pino from 'pino';
import qrcode from 'qrcode-terminal';
import {
  audioToOggOpus,
  imageToWebpSticker,
  videoToAnimatedSticker,
  videoToSoundStickerAssets
} from './media.js';
import { inspectMessageStructure, sendSoundSticker } from './sound-sticker.js';

const AUTH_DIR = path.resolve('auth_info');
const CONFIG_PATH = path.resolve('bot-config.json');

const DEFAULT_CONFIG = {
  mode: 'sticker', // 'sticker' (StickerMessage.audioMessage) | 'future' (audioStickerMessage campo 134)
  packName: 'SoundStickers',
  author: 'StickerBot'
};

const sentMessageIds = new Set();
const processedMessageIds = new Set();

function trackId(set, id) {
  if (!id) return;
  set.add(id);
  if (set.size > 1000) {
    const first = set.values().next().value;
    set.delete(first);
  }
}

function trackSentId(id) {
  trackId(sentMessageIds, id);
}

function unwrapMessage(rawMessage) {
  if (!rawMessage) return null;
  let current = rawMessage;
  for (let i = 0; i < 6; i++) {
    if (current.deviceSentMessage?.message) {
      current = current.deviceSentMessage.message;
      continue;
    }
    const next = normalizeMessageContent(current);
    if (!next || next === current) break;
    current = next;
  }
  return extractMessageContent(current) || current;
}

async function loadConfig() {
  try {
    const raw = await fs.readFile(CONFIG_PATH, 'utf8');
    return { ...DEFAULT_CONFIG, ...JSON.parse(raw) };
  } catch {
    return { ...DEFAULT_CONFIG };
  }
}

async function saveConfig(cfg) {
  await fs.writeFile(CONFIG_PATH, JSON.stringify(cfg, null, 2), 'utf8');
}

function getMessageText(rawMessage) {
  const content = unwrapMessage(rawMessage);
  if (!content) return '';
  return (
    content.conversation ||
    content.extendedTextMessage?.text ||
    content.imageMessage?.caption ||
    content.videoMessage?.caption ||
    content.ptvMessage?.caption ||
    content.documentMessage?.caption ||
    ''
  ).trim();
}

function getQuotedContext(rawMessage) {
  const content = unwrapMessage(rawMessage);
  if (!content) return null;
  const type = getContentType(content);
  const inner = type ? content[type] : null;
  const ctx = inner?.contextInfo;
  if (!ctx?.quotedMessage) return null;
  return {
    key: {
      id: ctx.stanzaId,
      remoteJid: ctx.remoteJid,
      participant: ctx.participant,
      fromMe: false
    },
    participant: ctx.participant,
    message: ctx.quotedMessage
  };
}

function getMediaKind(rawMessage) {
  const content = unwrapMessage(rawMessage);
  if (!content) return null;
  if (content.videoMessage || content.ptvMessage) return 'video';
  if (content.imageMessage) return 'image';
  if (content.audioMessage) return 'audio';
  if (content.stickerMessage) return 'sticker';
  return null;
}

function parseCommand(text) {
  if (!text) return null;
  const trimmed = text.trim();
  if (!trimmed.startsWith('/') && !trimmed.startsWith('!')) return null;

  const withoutPrefix = trimmed.slice(1).trim();
  if (!withoutPrefix) return null;

  // Soportar alias con espacio como "/sound sticker" o "/sound stiker"
  const lower = withoutPrefix.toLowerCase();
  if (/^sound[\s_-]+stic?ker\b/i.test(lower)) {
    const rest = withoutPrefix.replace(/^sound[\s_-]+stic?ker/i, '').trim();
    return { cmd: 'soundsticker', args: rest ? rest.split(/\s+/) : [] };
  }

  const parts = withoutPrefix.split(/\s+/);
  const cmd = parts[0].toLowerCase().replace(/[-_]/g, '');
  return { cmd, args: parts.slice(1) };
}

async function replyText(sock, jid, text, quoted) {
  const res = await sock.sendMessage(jid, { text }, { quoted });
  trackSentId(res?.key?.id);
  return res;
}

async function downloadBuffer(sock, msgObj, logger) {
  const unwrapped = unwrapMessage(msgObj.message);
  const normalizedMsg = unwrapped?.ptvMessage
    ? { ...msgObj, message: { videoMessage: unwrapped.ptvMessage } }
    : { ...msgObj, message: unwrapped || msgObj.message };
  return downloadMediaMessage(normalizedMsg, 'buffer', {}, {
    logger,
    reuploadRequest: sock.updateMediaMessage
  });
}

function helpMessage(config) {
  return [
    '*Bot de Sound Stickers (WhatsApp)*',
    '',
    '*Comandos:*',
    '- `/soundsticker` (o `/ss`, `/sound`): Envia un video con sonido (o responde a uno) para convertirlo en sticker con audio (hasta 30s de audio).',
    '  Tambien puedes limitar la duracion en segundos, ej: `/soundsticker 15`.',
    '  Tambien funciona respondiendo a un audio/nota de voz con una imagen (o a una imagen con un audio).',
    '- `/sticker` (o `/s`): Crea un sticker normal (sin sonido) desde imagen o video.',
    '- `/inspect`: Responde a un sound sticker recibido para detectar el formato que usa tu WhatsApp.',
    `- \`/modo <sticker|future>\`: Cambia el protocolo de envio (actual: *${config.mode}*).`,
    '- `/ayuda`: Muestra esta ayuda.'
  ].join('\n');
}

export async function startBot() {
  const logger = pino({ level: process.env.LOG_LEVEL || 'warn' });
  const config = await loadConfig();
  const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);

  let version;
  try {
    const latest = await fetchLatestBaileysVersion();
    version = latest.version;
  } catch {
    version = undefined;
  }

  const sock = makeWASocket({
    ...(version ? { version } : {}),
    auth: state,
    logger,
    browser: Browsers.ubuntu('Chrome'),
    syncFullHistory: false
  });

  sock.ev.on('creds.update', saveCreds);

  sock.ev.on('connection.update', (update) => {
    const { connection, lastDisconnect, qr } = update;
    if (qr) {
      console.log('\nEscanea este codigo QR en WhatsApp (Dispositivos vinculados):\n');
      qrcode.generate(qr, { small: true });
    }
    if (connection === 'open') {
      console.log(`Bot conectado como ${sock.user?.id || 'WhatsApp'}. Modo actual: ${config.mode}`);
    }
    if (connection === 'close') {
      const statusCode = lastDisconnect?.error?.output?.statusCode;
      const shouldReconnect = statusCode !== DisconnectReason.loggedOut;
      console.log(`Conexion cerrada (codigo ${statusCode ?? 'desconocido'}). ${shouldReconnect ? 'Reconectando...' : 'Sesion cerrada.'}`);
      if (shouldReconnect) {
        setTimeout(() => startBot().catch(console.error), 3000);
      }
    }
  });

  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (type !== 'notify' && type !== 'append') return;

    const nowSec = Math.floor(Date.now() / 1000);

    for (const msg of messages) {
      try {
        if (!msg.message || !msg.key?.remoteJid) continue;
        if (sentMessageIds.has(msg.key.id)) continue;
        if (processedMessageIds.has(msg.key.id)) continue;

        // En 'append' solo procesar mensajes recientes (p. ej. chat propio o sync en vivo)
        const msgTs = Number(msg.messageTimestamp || 0);
        if (type === 'append' && msgTs > 0 && nowSec - msgTs > 120) continue;

        trackId(processedMessageIds, msg.key.id);

        // Auto-detectar sound stickers entrantes para registrar qué esquema usa WhatsApp
        const incomingInspect = inspectMessageStructure(msg.message);
        if (incomingInspect.detectedMode && !msg.key.fromMe) {
          console.log(`[SoundSticker detectado] modo=${incomingInspect.detectedMode} de=${msg.key.remoteJid}`);
        }

        const text = getMessageText(msg.message);
        const parsed = parseCommand(text);
        if (!parsed) continue;

        const jid = msg.key.remoteJid;
        const { cmd, args } = parsed;
        console.log(`[CMD] type=${type} fromMe=${Boolean(msg.key.fromMe)} jid=${jid} cmd=/${cmd} args=${JSON.stringify(args)}`);

        if (cmd === 'ayuda' || cmd === 'help' || cmd === 'menu') {
          await replyText(sock, jid, helpMessage(config), msg);
          continue;
        }

        if (cmd === 'modo' || cmd === 'mode') {
          const nextMode = (args[0] || '').toLowerCase();
          if (nextMode !== 'sticker' && nextMode !== 'future') {
            await replyText(
              sock,
              jid,
              `Modo actual: *${config.mode}*\nUsa \`/modo sticker\` o \`/modo future\`.\n- \`sticker\`: StickerMessage con audioMessage adentro\n- \`future\`: audioStickerMessage (campo 134)`,
              msg
            );
            continue;
          }
          config.mode = nextMode;
          await saveConfig(config);
          await replyText(sock, jid, `Modo actualizado a *${config.mode}*.`, msg);
          continue;
        }

        if (cmd === 'inspect') {
          const quoted = getQuotedContext(msg.message);
          const target = quoted?.message || msg.message;
          const result = inspectMessageStructure(target);
          if (result.detectedMode && result.detectedMode !== config.mode) {
            config.mode = result.detectedMode;
            await saveConfig(config);
          }
          const preview = JSON.stringify(result.json, null, 2).slice(0, 1800);
          await replyText(
            sock,
            jid,
            `*Modo detectado:* ${result.detectedMode || 'ninguno (no es sound sticker)'}\n*Modo activo del bot:* ${config.mode}\n\`\`\`\n${preview}\n\`\`\``,
            msg
          );
          continue;
        }

        if (cmd === 'sticker' || cmd === 's') {
          const quoted = getQuotedContext(msg.message);
          const directKind = getMediaKind(msg.message);
          const quotedKind = quoted ? getMediaKind(quoted.message) : null;

          const targetMsg = directKind === 'video' || directKind === 'image'
            ? msg
            : quotedKind === 'video' || quotedKind === 'image'
              ? quoted
              : null;
          const targetKind = targetMsg === msg ? directKind : quotedKind;

          if (!targetMsg) {
            await replyText(sock, jid, 'Envia o responde a una imagen o video con `/sticker`.', msg);
            continue;
          }

          const mediaBuf = await downloadBuffer(sock, targetMsg, logger);
          const webpBuffer = targetKind === 'video'
            ? await videoToAnimatedSticker(mediaBuf, { packName: config.packName, author: config.author })
            : await imageToWebpSticker(mediaBuf, { packName: config.packName, author: config.author });

          const sent = await sock.sendMessage(jid, { sticker: webpBuffer }, { quoted: msg });
          trackSentId(sent?.key?.id);
          continue;
        }

        if (['soundsticker', 'ss', 'sound', 'stiker', 'stickeraudio', 'soundstiker'].includes(cmd)) {
          const requestedSeconds = Number(args[0]);
          const maxSeconds = Number.isFinite(requestedSeconds) && requestedSeconds > 0
            ? Math.min(requestedSeconds, 30)
            : 30;

          const quoted = getQuotedContext(msg.message);
          const directKind = getMediaKind(msg.message);
          const quotedKind = quoted ? getMediaKind(quoted.message) : null;

          // Caso 1: Video directo o video citado
          if (directKind === 'video' || quotedKind === 'video') {
            const videoMsg = directKind === 'video' ? msg : quoted;
            const videoBuf = await downloadBuffer(sock, videoMsg, logger);
            const assets = await videoToSoundStickerAssets(videoBuf, {
              maxSeconds,
              packName: config.packName,
              author: config.author
            });
            const sentId = await sendSoundSticker(sock, jid, assets, {
              mode: config.mode,
              quoted: msg
            });
            trackSentId(sentId);
            console.log(`[OK] SoundSticker enviado (${config.mode}) id=${sentId}`);
            continue;
          }

          // Caso 2: Combinar imagen/sticker + audio (uno directo y el otro citado)
          const hasImageAndAudio =
            ((directKind === 'image' || directKind === 'sticker') && quotedKind === 'audio') ||
            (directKind === 'audio' && (quotedKind === 'image' || quotedKind === 'sticker'));

          if (hasImageAndAudio) {
            const imgMsg = directKind === 'image' || directKind === 'sticker' ? msg : quoted;
            const audMsg = directKind === 'audio' ? msg : quoted;
            const imgKind = imgMsg === msg ? directKind : quotedKind;

            const [imgBuf, audBuf] = await Promise.all([
              downloadBuffer(sock, imgMsg, logger),
              downloadBuffer(sock, audMsg, logger)
            ]);

            const [webpBuffer, audioData] = await Promise.all([
              imgKind === 'sticker'
                ? Promise.resolve(imgBuf)
                : imageToWebpSticker(imgBuf, { packName: config.packName, author: config.author }),
              audioToOggOpus(audBuf, maxSeconds)
            ]);

            const sentId = await sendSoundSticker(
              sock,
              jid,
              {
                webpBuffer,
                audioBuffer: audioData.audioBuffer,
                seconds: audioData.seconds,
                isAnimated: webpBuffer.includes(Buffer.from('ANIM'))
              },
              { mode: config.mode, quoted: msg }
            );
            trackSentId(sentId);
            continue;
          }

          await replyText(
            sock,
            jid,
            'Envia un *video con audio* junto con `/soundsticker` o responde a un video con `/soundsticker`.\nTambien puedes responder a un audio con una imagen + `/soundsticker`.',
            msg
          );
        }
      } catch (err) {
        console.error('Error procesando mensaje:', err);
        const jid = msg?.key?.remoteJid;
        if (jid) {
          await replyText(sock, jid, `Error: ${err?.message || 'No se pudo crear el sticker.'}`, msg).catch(() => {});
        }
      }
    }
  });
}
