import {
  generateMessageIDV2,
  getContentType,
  jidNormalizedUser,
  normalizeMessageContent,
  prepareWAMessageMedia,
  proto
} from '@whiskeysockets/baileys';

/**
 * Sube por separado el sticker (.webp) y el audio (.ogg opus) a los servidores de WhatsApp
 * usando el flujo cifrado estándar de Baileys.
 */
export async function uploadSoundStickerAssets(sock, { webpBuffer, audioBuffer, seconds, isAnimated = true }) {
  const [stickerPrep, audioPrep] = await Promise.all([
    prepareWAMessageMedia(
      { sticker: webpBuffer },
      { upload: sock.waUploadToServer }
    ),
    prepareWAMessageMedia(
      {
        audio: audioBuffer,
        mimetype: 'audio/ogg; codecs=opus',
        ptt: false,
        seconds
      },
      { upload: sock.waUploadToServer }
    )
  ]);

  const stickerObj = proto.Message.StickerMessage.toObject(stickerPrep.stickerMessage, {
    defaults: false
  });
  const audioObj = proto.Message.AudioMessage.toObject(audioPrep.audioMessage, {
    defaults: false
  });

  stickerObj.width = stickerObj.width || 512;
  stickerObj.height = stickerObj.height || 512;
  stickerObj.isAnimated = Boolean(isAnimated);
  stickerObj.stickerSentTs = Date.now();

  return { stickerObj, audioObj };
}

function buildContextInfo(quoted, meId, targetJid) {
  if (!quoted?.key || !quoted?.message) return undefined;
  const innerQuoted = normalizeMessageContent(quoted.message);
  const msgType = getContentType(innerQuoted);
  if (!msgType) return undefined;

  const cleanQuoted = proto.Message.create({ [msgType]: innerQuoted[msgType] });
  if (cleanQuoted[msgType] && typeof cleanQuoted[msgType] === 'object' && 'contextInfo' in cleanQuoted[msgType]) {
    delete cleanQuoted[msgType].contextInfo;
  }

  const participant = quoted.key.fromMe
    ? meId
    : quoted.participant || quoted.key.participant || quoted.key.remoteJid;

  const contextInfo = {
    stanzaId: quoted.key.id,
    participant: jidNormalizedUser(participant),
    quotedMessage: cleanQuoted
  };

  if (targetJid && quoted.key.remoteJid && targetJid !== quoted.key.remoteJid) {
    contextInfo.remoteJid = quoted.key.remoteJid;
  }

  return contextInfo;
}

/**
 * Envía el Sound Sticker usando el modo indicado:
 * - 'sticker': `stickerMessage` con `audioMessage` anidado.
 * - 'future': `audioStickerMessage` (campo 134 FutureProofMessage) envolviendo `stickerMessage` + `audioMessage`.
 */
export async function sendSoundSticker(sock, jid, assets, { mode = 'sticker', quoted } = {}) {
  const { stickerObj, audioObj } = await uploadSoundStickerAssets(sock, assets);
  const meId = sock.authState?.creds?.me?.id;
  const contextInfo = buildContextInfo(quoted, meId, jid);

  const combinedSticker = {
    ...stickerObj,
    audioMessage: audioObj,
    ...(contextInfo ? { contextInfo } : {})
  };

  const payload = mode === 'future'
    ? proto.Message.fromObject({
        audioStickerMessage: {
          message: {
            stickerMessage: combinedSticker
          }
        }
      })
    : proto.Message.fromObject({
        stickerMessage: combinedSticker
      });

  const messageId = generateMessageIDV2(meId);
  await sock.relayMessage(jid, payload, {
    messageId
  });

  return messageId;
}

function sanitizeForLog(value) {
  if (value === null || value === undefined) return value;
  if (value instanceof Uint8Array || Buffer.isBuffer(value)) {
    return `<bytes:${value.length}>`;
  }
  if (Array.isArray(value)) {
    return value.map(sanitizeForLog);
  }
  if (typeof value === 'object') {
    if (typeof value.low === 'number' && typeof value.high === 'number') {
      return `<Long:${value.low},${value.high}>`;
    }
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (v !== undefined && v !== null) {
        out[k] = sanitizeForLog(v);
      }
    }
    return out;
  }
  return value;
}

/**
 * Inspecciona un mensaje entrante para detectar si es un Sound Sticker y qué esquema usa.
 */
export function inspectMessageStructure(rawMessage) {
  if (!rawMessage) return { detectedMode: null, json: null };

  const normalized = normalizeMessageContent(rawMessage) || rawMessage;
  if (normalized.audioStickerMessage) {
    return {
      detectedMode: 'future',
      json: sanitizeForLog(normalized)
    };
  }
  if (normalized.stickerMessage?.audioMessage) {
    return {
      detectedMode: 'sticker',
      json: sanitizeForLog(normalized)
    };
  }
  return {
    detectedMode: null,
    json: sanitizeForLog(normalized)
  };
}
