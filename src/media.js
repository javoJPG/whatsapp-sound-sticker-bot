import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import webp from 'node-webpmux';

const execFileAsync = promisify(execFile);

const MAX_STICKER_BYTES = 500 * 1024;
const STICKER_SIZE = 512;
const MAX_VIDEO_STICKER_SECONDS = 6;
const MAX_AUDIO_SECONDS = 30;

/**
 * Construye el bloque EXIF que WhatsApp espera en archivos WebP para mostrarlos como sticker.
 */
function buildStickerExif({ packName = 'SoundStickers', author = 'StickerBot', emojis = ['🔊'] } = {}) {
  const payload = {
    'sticker-pack-id': randomUUID(),
    'sticker-pack-name': packName,
    'sticker-pack-publisher': author,
    emojis
  };
  const jsonBuf = Buffer.from(JSON.stringify(payload), 'utf8');
  const exifHeader = Buffer.from([
    0x49, 0x49, 0x2a, 0x00, 0x08, 0x00, 0x00, 0x00,
    0x01, 0x00, 0x41, 0x57, 0x07, 0x00, 0x00, 0x00,
    0x00, 0x00, 0x16, 0x00, 0x00, 0x00
  ]);
  exifHeader.writeUInt32LE(jsonBuf.length, 14);
  return Buffer.concat([exifHeader, jsonBuf]);
}

async function addStickerMetadata(webpBuffer, metadata) {
  const img = new webp.Image();
  await img.load(webpBuffer);
  img.exif = buildStickerExif(metadata);
  return Buffer.from(await img.save(null));
}

async function probeMedia(filePath) {
  const { stdout } = await execFileAsync('ffprobe', [
    '-v', 'error',
    '-show_entries', 'stream=codec_type',
    '-show_entries', 'format=duration',
    '-of', 'json',
    filePath
  ]);
  const info = JSON.parse(stdout || '{}');
  const streams = Array.isArray(info.streams) ? info.streams : [];
  const hasAudio = streams.some((s) => s.codec_type === 'audio');
  const hasVideo = streams.some((s) => s.codec_type === 'video');
  const duration = Number(info.format?.duration || 0);
  return { hasAudio, hasVideo, duration };
}

async function renderAnimatedWebp(inputPath, outputPath, { maxSeconds, fps, quality }) {
  const vf = [
    `fps=${fps}`,
    `scale=${STICKER_SIZE}:${STICKER_SIZE}:force_original_aspect_ratio=decrease`,
    `pad=${STICKER_SIZE}:${STICKER_SIZE}:(ow-iw)/2:(oh-ih)/2:color=0x00000000`,
    'format=rgba'
  ].join(',');

  await execFileAsync('ffmpeg', [
    '-y',
    '-i', inputPath,
    '-t', String(maxSeconds),
    '-an',
    '-vf', vf,
    '-vcodec', 'libwebp',
    '-lossless', '0',
    '-compression_level', '6',
    '-q:v', String(quality),
    '-loop', '0',
    '-preset', 'default',
    outputPath
  ]);
  return fs.readFile(outputPath);
}

async function encodeOggOpus(inputPath, outputPath, maxSeconds) {
  await execFileAsync('ffmpeg', [
    '-y',
    '-i', inputPath,
    '-t', String(maxSeconds),
    '-vn',
    '-ac', '1',
    '-ar', '48000',
    '-c:a', 'libopus',
    '-b:a', '64k',
    outputPath
  ]);
  return fs.readFile(outputPath);
}

/**
 * Convierte un video a sticker WebP animado (< 500 KB, máx. 6s en bucle) y extrae su pista de audio en OGG Opus (hasta 30s).
 */
export async function videoToSoundStickerAssets(videoBuffer, options = {}) {
  const audioMaxSeconds = Math.min(Math.max(Number(options.maxSeconds) || MAX_AUDIO_SECONDS, 1), MAX_AUDIO_SECONDS);
  const webpMaxSeconds = Math.min(audioMaxSeconds, MAX_VIDEO_STICKER_SECONDS);
  const workDir = await fs.mkdtemp(path.join(os.tmpdir(), 'wa-ss-'));

  try {
    const inputPath = path.join(workDir, 'input.mp4');
    const webpPath = path.join(workDir, 'sticker.webp');
    const audioPath = path.join(workDir, 'audio.ogg');

    await fs.writeFile(inputPath, videoBuffer);
    const info = await probeMedia(inputPath);

    if (!info.hasVideo) {
      throw new Error('El archivo no contiene video.');
    }
    if (!info.hasAudio) {
      throw new Error('El video no tiene pista de audio. Envía un video con sonido.');
    }

    // Intentar mantener buena fluidez y calidad sin pasar el límite de 500 KB de WhatsApp.
    const presets = [
      { fps: 15, quality: 75, seconds: webpMaxSeconds },
      { fps: 12, quality: 55, seconds: webpMaxSeconds },
      { fps: 10, quality: 40, seconds: Math.min(webpMaxSeconds, 4) },
      { fps: 8, quality: 30, seconds: Math.min(webpMaxSeconds, 3) }
    ];

    let webpRaw = null;
    for (const preset of presets) {
      webpRaw = await renderAnimatedWebp(inputPath, webpPath, {
        maxSeconds: preset.seconds,
        fps: preset.fps,
        quality: preset.quality
      });
      if (webpRaw.length <= MAX_STICKER_BYTES) {
        break;
      }
    }

    const webpBuffer = await addStickerMetadata(webpRaw, {
      packName: options.packName || 'SoundStickers',
      author: options.author || 'StickerBot',
      emojis: ['🔊']
    });

    const audioBuffer = await encodeOggOpus(inputPath, audioPath, audioMaxSeconds);
    const clipDuration = Math.max(1, Math.round(Math.min(info.duration || audioMaxSeconds, audioMaxSeconds)));

    return {
      webpBuffer,
      audioBuffer,
      seconds: clipDuration,
      isAnimated: true
    };
  } finally {
    await fs.rm(workDir, { recursive: true, force: true });
  }
}

/**
 * Convierte una imagen (o sticker) + un buffer de audio opcional en activos para sticker.
 */
export async function imageToWebpSticker(imageBuffer, options = {}) {
  const workDir = await fs.mkdtemp(path.join(os.tmpdir(), 'wa-img-'));
  try {
    const inputPath = path.join(workDir, 'input');
    const webpPath = path.join(workDir, 'sticker.webp');
    await fs.writeFile(inputPath, imageBuffer);

    const vf = [
      `scale=${STICKER_SIZE}:${STICKER_SIZE}:force_original_aspect_ratio=decrease`,
      `pad=${STICKER_SIZE}:${STICKER_SIZE}:(ow-iw)/2:(oh-ih)/2:color=0x00000000`,
      'format=rgba'
    ].join(',');

    await execFileAsync('ffmpeg', [
      '-y',
      '-i', inputPath,
      '-vf', vf,
      '-vcodec', 'libwebp',
      '-lossless', '0',
      '-q:v', '80',
      webpPath
    ]);

    const webpRaw = await fs.readFile(webpPath);
    return await addStickerMetadata(webpRaw, {
      packName: options.packName || 'SoundStickers',
      author: options.author || 'StickerBot',
      emojis: options.emojis || ['✨']
    });
  } finally {
    await fs.rm(workDir, { recursive: true, force: true });
  }
}

/**
 * Convierte un audio/video cualquiera a OGG Opus listo para WhatsApp (hasta 30s).
 */
export async function audioToOggOpus(audioBuffer, maxSeconds = MAX_AUDIO_SECONDS) {
  const workDir = await fs.mkdtemp(path.join(os.tmpdir(), 'wa-aud-'));
  try {
    const inputPath = path.join(workDir, 'input');
    const audioPath = path.join(workDir, 'audio.ogg');
    await fs.writeFile(inputPath, audioBuffer);

    const info = await probeMedia(inputPath);
    if (!info.hasAudio) {
      throw new Error('El archivo no contiene pista de audio.');
    }

    const clamped = Math.min(Math.max(Number(maxSeconds) || MAX_AUDIO_SECONDS, 1), MAX_AUDIO_SECONDS);
    const out = await encodeOggOpus(inputPath, audioPath, clamped);
    return {
      audioBuffer: out,
      seconds: Math.max(1, Math.round(Math.min(info.duration || clamped, clamped)))
    };
  } finally {
    await fs.rm(workDir, { recursive: true, force: true });
  }
}

/**
 * Convierte un video en sticker animado normal (sin sonido).
 */
export async function videoToAnimatedSticker(videoBuffer, options = {}) {
  const maxSeconds = Math.min(Math.max(Number(options.maxSeconds) || 6, 1), 8);
  const workDir = await fs.mkdtemp(path.join(os.tmpdir(), 'wa-vid-'));
  try {
    const inputPath = path.join(workDir, 'input.mp4');
    const webpPath = path.join(workDir, 'sticker.webp');
    await fs.writeFile(inputPath, videoBuffer);

    const webpRaw = await renderAnimatedWebp(inputPath, webpPath, {
      maxSeconds,
      fps: 15,
      quality: 75
    });

    return await addStickerMetadata(webpRaw, {
      packName: options.packName || 'Stickers',
      author: options.author || 'StickerBot',
      emojis: ['🎬']
    });
  } finally {
    await fs.rm(workDir, { recursive: true, force: true });
  }
}
