# WhatsApp Sound Sticker Bot

Bot de WhatsApp en Node.js (`@whiskeysockets/baileys` + `@wppconnect/wa-proto` + `ffmpeg`) para convertir videos en **Stickers con Sonido (Sound Stickers)** o combinar una imagen/sticker con un audio.

## Requisitos

- Node.js >= 20
- `ffmpeg` y `ffprobe` instalados en el sistema

## Inicio rápido

```bash
npm install
npm start
```

Al iniciar por primera vez aparecerá un código QR en la terminal:

1. Abre **WhatsApp** en tu teléfono.
2. Ve a **Dispositivos vinculados** -> **Vincular un dispositivo**.
3. Escanea el código QR.

## Comandos

- `/soundsticker` (o `/ss`, `/sound`, `/sound sticker`):
  - Envía un **video con sonido** con ese texto, o **responde a un video** con `/soundsticker` (audio hasta 30 segundos, sticker animado en bucle hasta 6 segundos).
  - Opcionalmente pasa la duración máxima en segundos: `/soundsticker 15`.
  - También puedes responder a un **audio/nota de voz** enviando una **imagen o sticker** con `/soundsticker` (o viceversa).
- `/sticker` (o `/s`): Crea un sticker normal (estático o animado sin sonido).
- `/inspect`: Responde a un *sound sticker* que ya hayas recibido para detectar qué formato de protocolo (`sticker` vs `future`) usa tu versión de WhatsApp y ajustarlo automáticamente.
- `/modo <sticker|future>`: Cambia manualmente el formato de envío:
  - `sticker`: `StickerMessage` con `audioMessage` anidado.
  - `future`: `audioStickerMessage` (campo 134 `FutureProofMessage`).
- `/ayuda`: Lista los comandos disponibles.
