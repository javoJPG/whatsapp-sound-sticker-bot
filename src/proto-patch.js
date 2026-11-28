import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

/**
 * Parchea `proto.Message` de Baileys con el esquema actualizado de `@wppconnect/wa-proto`
 * para soportar `audioStickerMessage` (campo 134) y `StickerMessage.audioMessage`.
 *
 * Debe ejecutarse antes de importar `@whiskeysockets/baileys` para que los módulos
 * internos de Baileys (como `MessageTypeProto` en `Utils/messages.js`) capturen
 * las clases actualizadas.
 */
export async function applyWaProtoPatch() {
  const baileysProtoMod = await import('@whiskeysockets/baileys/WAProto/index.js');
  const wpPkg = require('@wppconnect/wa-proto');
  const wp = wpPkg?.waproto || wpPkg?.default?.waproto;

  if (!wp?.Message) {
    throw new Error('No se pudo cargar waproto.Message desde @wppconnect/wa-proto');
  }

  const baileysProto = baileysProtoMod.proto;
  if (baileysProto?.Message?.MediaKeyDomain && !wp.Message.MediaKeyDomain) {
    wp.Message.MediaKeyDomain = baileysProto.Message.MediaKeyDomain;
  }

  baileysProto.Message = wp.Message;
  return wp;
}
