import { api, fetch, InputFile } from 'sdk';
import { db } from 'sdk';
import { eq, desc } from 'sdk/db';
import { downloads, errorLogs } from '../schema.js';
import { ADMIN_TG_ID } from './config.js';

export { ADMIN_TG_ID };
const MAX_MEDIA_BYTES = 48 * 1024 * 1024; // 48 MB safety margin (limit 50 MB)

// ─── YouTube Innertube API ───

const INNERTUBE_URL = 'https://www.youtube.com/youtubei/v1/player?prettyPrint=false';

// Konfigurasi client modern yang kompatibel dengan protokol Innertube
export const CLIENT_CONFIGS = [
  {
    name: 'ANDROID',
    userAgent: 'com.google.android.youtube/21.26.364 (Linux; U; Android 11) gzip',
    buildPayload: (videoId) => ({
      videoId,
      context: {
        client: {
          clientName: 'ANDROID',
          clientVersion: '21.26.364',
          androidSdkVersion: 30,
          osName: 'Android',
          osVersion: '11',
          hl: 'en',
          gl: 'US',
        },
      },
    }),
  },
  {
    name: 'IOS',
    userAgent: 'com.google.ios.youtube/21.26.4 (iPhone16,2; U; CPU iOS 18_3_2 like Mac OS X;)',
    buildPayload: (videoId) => ({
      videoId,
      context: {
        client: {
          clientName: 'IOS',
          clientVersion: '21.26.4',
          deviceMake: 'Apple',
          deviceModel: 'iPhone16,2',
          osName: 'iPhone',
          osVersion: '18.3.2.22D82',
          hl: 'en',
          gl: 'US',
        },
      },
    }),
  },
  {
    name: 'WEB_EMBEDDED',
    userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
    buildPayload: (videoId) => ({
      videoId,
      context: {
        client: {
          clientName: 'WEB_EMBEDDED_PLAYER',
          clientVersion: '2.20260708.00.00',
          hl: 'en',
          gl: 'US',
        },
        thirdParty: {
          embedUrl: 'https://www.google.com/',
        },
      },
    }),
  },
];

/**
 * Ekstrak videoId dari berbagai format URL YouTube.
 * Return null jika bukan URL YouTube valid.
 */
export function extractVideoId(text) {
  if (typeof text !== 'string') return null;
  const patterns = [
    /(?:youtube\.com\/watch\?.*v=|youtu\.be\/|youtube\.com\/embed\/|youtube\.com\/shorts\/)([a-zA-Z0-9_-]{11})/,
    /^([a-zA-Z0-9_-]{11})$/,
  ];
  for (const p of patterns) {
    const m = text.trim().match(p);
    if (m) return m[1];
  }
  return null;
}

const SLEEP_MS = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const MAX_PLAYER_ATTEMPTS = 2;

/**
 * Panggil YouTube Innertube Player API.
 * Coba beberapa client config dan lakukan 1x retry ringan jika gagal sementara.
 */
async function fetchPlayerData(videoId) {
  let lastReason = 'Tidak diketahui';

  for (let attempt = 0; attempt < MAX_PLAYER_ATTEMPTS; attempt++) {
    if (attempt > 0) {
      await SLEEP_MS(600);
    }

    let shouldStopRetrying = false;

    for (const client of CLIENT_CONFIGS) {
      const payload = client.buildPayload(videoId);

      let res;
      try {
        res = await fetch(INNERTUBE_URL, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'User-Agent': client.userAgent,
          },
          body: JSON.stringify(payload),
        });
      } catch (err) {
        lastReason = `Koneksi gagal: ${err.message}`;
        continue;
      }

      if (!res.ok) {
        lastReason = `HTTP ${res.status} ${res.statusText}`;
        continue;
      }

      const data = await res.json();
      const status = data.playabilityStatus?.status;

      if (status === 'OK' && data.streamingData) {
        return { ok: true, data, clientUsed: client.name };
      }

      // Catat alasan kegagalan
      lastReason = data.playabilityStatus?.reason || `Status: ${status}`;

      // Coba client berikutnya jika status mengindikasikan pembatasan/error sementara
      if (status === 'LOGIN_REQUIRED' || status === 'UNPLAYABLE' || status === 'ERROR' || status === 'OK') {
        continue;
      }

      shouldStopRetrying = true;
      break;
    }

    if (shouldStopRetrying) {
      return { ok: false, reason: lastReason };
    }
  }

  return {
    ok: false,
    reason: `Semua client config gagal. Terakhir: ${lastReason}`,
  };
}

/**
 * Pilih stream terbaik dari streamingData sesuai mode ('audio' | 'video').
 * - Mode 'video': ambil dari formats progresif (video+audio MP4) agar siap putar tanpa ffmpeg.
 * - Mode 'audio': prioritaskan adaptiveFormats audio murni, fallback ke formats progresif.
 */
function pickBestStream(streamingData, mode = 'audio') {
  const adaptive = streamingData?.adaptiveFormats || [];
  const formats = streamingData?.formats || [];

  if (mode === 'video') {
    const directProg = formats.filter((f) => f.url && !f.signatureCipher && !f.cipher);
    if (directProg.length > 0) {
      const mp4Prog = directProg.filter((f) => !f.mimeType || f.mimeType.includes('mp4'));
      const pool = mp4Prog.length > 0 ? mp4Prog : directProg;

      // Utamakan kualitas tertinggi yang muat batas Telegram; jika ukuran tidak diketahui/melebihi, fallback ke terkecil
      const withinLimit = pool.filter(
        (f) => f.contentLength && Number(f.contentLength) <= MAX_MEDIA_BYTES
      );
      const picked = withinLimit.length > 0
        ? withinLimit.sort((a, b) => (b.bitrate || 0) - (a.bitrate || 0))[0]
        : [...pool].sort((a, b) => (a.bitrate || 0) - (b.bitrate || 0))[0];

      return {
        url: picked.url,
        cipher: null,
        itag: picked.itag,
        mimeType: picked.mimeType || 'video/mp4',
        bitrate: picked.bitrate,
        contentLength: picked.contentLength ? Number(picked.contentLength) : null,
        isProgressive: true,
      };
    }

    const cipherProg = formats.find((f) => f.signatureCipher || f.cipher);
    if (cipherProg) {
      return {
        url: null,
        cipher: cipherProg.signatureCipher || cipherProg.cipher,
        itag: cipherProg.itag,
        mimeType: cipherProg.mimeType || 'video/mp4',
        bitrate: cipherProg.bitrate,
        contentLength: cipherProg.contentLength ? Number(cipherProg.contentLength) : null,
        isProgressive: true,
      };
    }

    return null;
  }

  // 1. Cek audio murni di adaptiveFormats
  const audioStreams = adaptive.filter((f) => f.mimeType?.startsWith('audio/'));
  const directAudio = audioStreams.filter((f) => f.url && !f.signatureCipher && !f.cipher);
  if (directAudio.length > 0) {
    directAudio.sort((a, b) => (b.bitrate || 0) - (a.bitrate || 0));
    const picked = directAudio[0];
    return {
      url: picked.url,
      cipher: null,
      itag: picked.itag,
      mimeType: picked.mimeType,
      bitrate: picked.bitrate,
      contentLength: picked.contentLength ? Number(picked.contentLength) : null,
      isProgressive: false,
    };
  }

  // 2. Cek format progresif (itag 18 dll) yang punya AAC audio + direct URL
  const directProg = formats.filter((f) => f.url && !f.signatureCipher && !f.cipher);
  if (directProg.length > 0) {
    // Ambil yang paling ringkas (itag 18) agar hemat kuota dan memori Telegram
    directProg.sort((a, b) => (a.bitrate || 0) - (b.bitrate || 0));
    const picked = directProg[0];
    return {
      url: picked.url,
      cipher: null,
      itag: picked.itag,
      mimeType: picked.mimeType || 'video/mp4',
      bitrate: picked.audioBitrate || 128000,
      contentLength: picked.contentLength ? Number(picked.contentLength) : null,
      isProgressive: true,
    };
  }

  // 3. Jika ada audio tapi terkunci cipher
  const cipherAudio = audioStreams.find((f) => f.signatureCipher || f.cipher);
  if (cipherAudio) {
    return {
      url: null,
      cipher: cipherAudio.signatureCipher || cipherAudio.cipher,
      itag: cipherAudio.itag,
      mimeType: cipherAudio.mimeType,
      bitrate: cipherAudio.bitrate,
      contentLength: cipherAudio.contentLength ? Number(cipherAudio.contentLength) : null,
      isProgressive: false,
    };
  }

  return null;
}

/**
 * Unduh bytes audio dari URL googlevideo.com.
 */
async function downloadAudioBytes(audioUrl) {
  const res = await fetch(audioUrl, {
    headers: {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko)',
    },
  });

  if (!res.ok) {
    throw new Error(`Download gagal: HTTP ${res.status} ${res.statusText}`);
  }

  // Jika runtime TGCloud menyediakan helper bytes()
  if (typeof res.bytes === 'function') {
    return await res.bytes();
  }

  // Kumpulkan chunk dari async iterator res.body
  const chunks = [];
  let totalLength = 0;
  for await (const chunk of res.body) {
    chunks.push(chunk);
    totalLength += chunk.length;
  }

  const combined = new Uint8Array(totalLength);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.length;
  }
  return combined;
}

/**
 * Ekstrak stream audio AAC dari kontainer MP4 progresif ke format ADTS (.aac) murni
 * tanpa re-encoding (lossless).
 */
function extractAacFromMp4(buf) {
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);

  function parseBoxes(start, end) {
    const boxes = [];
    let o = start;
    while (o + 8 <= end) {
      let size = view.getUint32(o);
      const type = String.fromCharCode(buf[o + 4], buf[o + 5], buf[o + 6], buf[o + 7]);
      if (size === 1) {
        if (o + 16 > end) break;
        size = Number(view.getBigUint64(o + 8));
      } else if (size === 0) {
        size = end - o;
      }
      if (size < 8 || o + size > end) break;
      boxes.push({ type, size, start: o, end: o + size });
      o += size;
    }
    return boxes;
  }

  const top = parseBoxes(0, buf.length);
  const moov = top.find((b) => b.type === 'moov');
  if (!moov) throw new Error('Format MP4 tidak memiliki moov header.');

  const moovBoxes = parseBoxes(moov.start + 8, moov.end);
  const traks = moovBoxes.filter((b) => b.type === 'trak');

  let sounTrak = null;
  for (const trak of traks) {
    const mdia = parseBoxes(trak.start + 8, trak.end).find((b) => b.type === 'mdia');
    if (!mdia) continue;
    const hdlr = parseBoxes(mdia.start + 8, mdia.end).find((b) => b.type === 'hdlr');
    if (!hdlr || hdlr.start + 20 > hdlr.end) continue;
    const handler = String.fromCharCode(
      buf[hdlr.start + 16],
      buf[hdlr.start + 17],
      buf[hdlr.start + 18],
      buf[hdlr.start + 19]
    );
    if (handler === 'soun') {
      sounTrak = trak;
      break;
    }
  }

  if (!sounTrak) throw new Error('Tidak ditemukan track audio di dalam file.');

  const mdia = parseBoxes(sounTrak.start + 8, sounTrak.end).find((b) => b.type === 'mdia');
  const minf = mdia && parseBoxes(mdia.start + 8, mdia.end).find((b) => b.type === 'minf');
  const stbl = minf && parseBoxes(minf.start + 8, minf.end).find((b) => b.type === 'stbl');
  if (!stbl) throw new Error('Struktur stbl audio tidak lengkap.');
  const stblBoxes = parseBoxes(stbl.start + 8, stbl.end);

  let profile = 1;
  let sampleRateIdx = 4;
  let channelConfig = 2;

  let esdsPos = -1;
  for (let i = sounTrak.start; i < sounTrak.end - 4; i++) {
    if (buf[i] === 0x65 && buf[i + 1] === 0x73 && buf[i + 2] === 0x64 && buf[i + 3] === 0x73) {
      esdsPos = i;
      break;
    }
  }

  if (esdsPos > 0) {
    let ascOffset = esdsPos;
    const searchLimit = Math.min(esdsPos + 60, sounTrak.end - 3);
    while (ascOffset < searchLimit) {
      if (buf[ascOffset] === 0x05) {
        ascOffset += 2;
        break;
      }
      ascOffset++;
    }
    if (ascOffset + 1 < sounTrak.end) {
      const asc0 = buf[ascOffset];
      const asc1 = buf[ascOffset + 1];
      profile = (asc0 >> 3) - 1;
      sampleRateIdx = ((asc0 & 0x07) << 1) | (asc1 >> 7);
      channelConfig = (asc1 >> 3) & 0x0f;
    }
  }

  const stsz = stblBoxes.find((b) => b.type === 'stsz');
  const stco = stblBoxes.find((b) => b.type === 'stco') || stblBoxes.find((b) => b.type === 'co64');
  const stsc = stblBoxes.find((b) => b.type === 'stsc');
  if (!stsz || !stco || !stsc) throw new Error('Tabel sample MP4 tidak lengkap.');

  const sampleSize = view.getUint32(stsz.start + 12);
  const sampleCount = view.getUint32(stsz.start + 16);
  const sampleSizes = [];
  for (let i = 0; i < sampleCount; i++) {
    sampleSizes.push(sampleSize > 0 ? sampleSize : view.getUint32(stsz.start + 20 + i * 4));
  }

  const is64 = stco.type === 'co64';
  const chunkCount = view.getUint32(stco.start + 12);
  const chunkOffsets = [];
  for (let i = 0; i < chunkCount; i++) {
    chunkOffsets.push(
      is64
        ? Number(view.getBigUint64(stco.start + 16 + i * 8))
        : view.getUint32(stco.start + 16 + i * 4)
    );
  }

  const stscCount = view.getUint32(stsc.start + 12);
  const stscEntries = [];
  for (let i = 0; i < stscCount; i++) {
    stscEntries.push({
      firstChunk: view.getUint32(stsc.start + 16 + i * 12),
      samplesPerChunk: view.getUint32(stsc.start + 20 + i * 12),
    });
  }

  const sampleOffsets = [];
  let currentSampleIdx = 0;
  for (let c = 1; c <= chunkCount; c++) {
    let spc = 0;
    for (let e = stscEntries.length - 1; e >= 0; e--) {
      if (c >= stscEntries[e].firstChunk) {
        spc = stscEntries[e].samplesPerChunk;
        break;
      }
    }
    let offsetInChunk = chunkOffsets[c - 1];
    for (let s = 0; s < spc && currentSampleIdx < sampleCount; s++) {
      sampleOffsets.push(offsetInChunk);
      offsetInChunk += sampleSizes[currentSampleIdx];
      currentSampleIdx++;
    }
  }

  if (sampleOffsets.length !== sampleCount) {
    throw new Error('Jumlah offset sample tidak cocok.');
  }

  let totalAacSize = 0;
  for (const s of sampleSizes) totalAacSize += s + 7;
  const aacBuf = new Uint8Array(totalAacSize);
  let aacOffset = 0;

  for (let i = 0; i < sampleCount; i++) {
    const rawLen = sampleSizes[i];
    const srcOffset = sampleOffsets[i];
    if (srcOffset + rawLen > buf.length) {
      throw new Error('Offset sample MP4 melewati batas buffer.');
    }

    const frameLen = rawLen + 7;
    aacBuf[aacOffset] = 0xff;
    aacBuf[aacOffset + 1] = 0xf1;
    aacBuf[aacOffset + 2] =
      ((profile & 0x03) << 6) | ((sampleRateIdx & 0x0f) << 2) | ((channelConfig >> 2) & 0x01);
    aacBuf[aacOffset + 3] = ((channelConfig & 0x03) << 6) | ((frameLen >> 11) & 0x03);
    aacBuf[aacOffset + 4] = (frameLen >> 3) & 0xff;
    aacBuf[aacOffset + 5] = ((frameLen & 0x07) << 5) | 0x1f;
    aacBuf[aacOffset + 6] = 0xfc;

    aacBuf.set(buf.subarray(srcOffset, srcOffset + rawLen), aacOffset + 7);
    aacOffset += frameLen;
  }

  return aacBuf;
}

/**
 * Tentukan ekstensi file berdasarkan mimeType dan mode.
 */
function mediaExtension(mimeType, mode = 'audio') {
  if (mode === 'video') {
    if (mimeType?.includes('webm')) return 'webm';
    return 'mp4';
  }
  if (!mimeType) return 'mp4';
  if (mimeType.includes('mp4') || mimeType.includes('m4a')) return 'm4a';
  if (mimeType.includes('webm')) return 'webm';
  if (mimeType.includes('ogg')) return 'ogg';
  return 'mp4';
}

// ─── Helper functions ───

async function editStatus(chatId, messageId, text, replyMarkup) {
  try {
    const params = { chat_id: chatId, message_id: messageId, text };
    if (replyMarkup) params.reply_markup = replyMarkup;
    await api.editMessageText(params);
  } catch {
    // Ignore edit failures
  }
}

function buildRetryMarkup(videoId, mode) {
  return {
    inline_keyboard: [
      [{ text: '🔄 Coba Lagi', callback_data: `dl:${mode}:${videoId}` }],
    ],
  };
}

async function deleteMessageSafe(chatId, messageId) {
  try {
    await api.deleteMessage({ chat_id: chatId, message_id: messageId });
  } catch {
    // Ignore delete failures
  }
}

async function logDownload(tgId, videoId, title, itag, size, status, errorMsg) {
  try {
    await db.insert(downloads).values({
      tgId,
      videoId,
      title: title || null,
      audioItag: itag || null,
      audioSize: size || null,
      status,
      errorMsg: errorMsg || null,
    });
  } catch {
    // Ignore logging failures
  }
}

export async function reportError({ handler = 'message', tgId, context, err }) {
  const errMessage = String(err?.message ?? err ?? 'Unknown').slice(0, 500);
  const stack = typeof err?.stack === 'string'
    ? err.stack.split('\n').slice(0, 6).join('\n').slice(0, 1500)
    : null;

  console.error(`[${handler}] Error user=${tgId} ctx=${context}`, err);

  try {
    await db.insert(errorLogs).values({
      handler,
      tgId,
      context,
      message: errMessage,
      stack,
    });
  } catch {
    // Ignore logging failures
  }

  try {
    await api.sendMessage({
      chat_id: ADMIN_TG_ID,
      text: `🚨 Error\nHandler: ${handler}\nUser: ${tgId}\nCtx: ${context}\n${errMessage}`,
    });
  } catch {
    // Ignore alert delivery failures
  }
}

/**
 * Fungsi utama: proses permintaan download audio atau video.
 */
export async function handleDownload(tgId, videoId, options = {}) {
  const mode = options.mode === 'video' ? 'video' : 'audio';
  const label = mode === 'video' ? 'video' : 'audio';

  // 1. Kirim atau pakai ulang pesan status
  let statusMsgId = options.statusMsgId;
  if (statusMsgId) {
    await editStatus(tgId, statusMsgId, `⏳ Mengambil informasi ${label}...`);
  } else {
    const statusMsg = await api.sendMessage({
      chat_id: tgId,
      text: `⏳ Mengambil informasi ${label}...`,
    });
    statusMsgId = statusMsg.message_id;
  }

  try {
    // 2. Ambil data player dari YouTube
    const player = await fetchPlayerData(videoId);

    if (!player.ok) {
      await logDownload(tgId, videoId, null, null, null, 'ip_blocked', player.reason);
      await editStatus(
        tgId,
        statusMsgId,
        `❌ Gagal mengambil data video.\n${player.reason}\n\n` +
        '💡 YouTube terkadang menolak permintaan sesaat — ketuk Coba Lagi di bawah.',
        buildRetryMarkup(videoId, mode)
      );
      return;
    }

    const { data, clientUsed } = player;
    const title = data.videoDetails?.title || 'Unknown';
    const author = data.videoDetails?.author || '';
    const durationSec = Number(data.videoDetails?.lengthSeconds || 0);

    // 3. Pilih stream sesuai mode
    const stream = pickBestStream(data.streamingData, mode);

    if (!stream) {
      await logDownload(tgId, videoId, title, null, null, 'error', `Tidak ada stream ${label} ditemukan`);
      await editStatus(
        tgId,
        statusMsgId,
        mode === 'video'
          ? '❌ Tidak ada stream video progresif (MP4) yang tersedia untuk video ini.'
          : '❌ Tidak ada stream audio yang tersedia untuk video ini.'
      );
      return;
    }

    if (!stream.url) {
      await logDownload(tgId, videoId, title, stream.itag, null, 'cipher', 'URL terkunci signatureCipher');
      await editStatus(tgId, statusMsgId,
        `⚠️ URL ${label} video ini terkunci di balik Signature Cipher.\n` +
        'Fitur dekripsi cipher belum tersedia. Coba video lain yang bukan musik resmi/VEVO.'
      );
      return;
    }

    // 4. Cek estimasi ukuran
    if (stream.contentLength && stream.contentLength > MAX_MEDIA_BYTES) {
      const sizeMB = (stream.contentLength / (1024 * 1024)).toFixed(1);
      await logDownload(tgId, videoId, title, stream.itag, stream.contentLength, 'too_large', `${sizeMB} MB`);
      await editStatus(tgId, statusMsgId,
        `❌ Ukuran ${label} terlalu besar (${sizeMB} MB). Batas Telegram: 50 MB.`
      );
      return;
    }

    // 5. Download media bytes
    await editStatus(tgId, statusMsgId,
      `⬇️ Mengunduh ${label} via [${clientUsed}]...\n📺 ${title}\n🎞️ ${stream.mimeType}`
    );

    const mediaBytes = await downloadAudioBytes(stream.url);

    if (mediaBytes.byteLength > MAX_MEDIA_BYTES) {
      const sizeMB = (mediaBytes.byteLength / (1024 * 1024)).toFixed(1);
      await logDownload(tgId, videoId, title, stream.itag, mediaBytes.byteLength, 'too_large', `${sizeMB} MB actual`);
      await editStatus(tgId, statusMsgId,
        `❌ ${mode === 'video' ? 'Video' : 'Audio'} terunduh tapi terlalu besar (${sizeMB} MB). Batas Telegram: 50 MB.`
      );
      return;
    }

    // 6. Kirim ke Telegram sesuai mode
    const safeTitle = title.replace(/[<>:"/\\|?*]/g, '_').slice(0, 60);

    if (mode === 'video') {
      await editStatus(tgId, statusMsgId, '📤 Mengirim video ke chat...');
      const ext = mediaExtension(stream.mimeType, 'video');
      const mime = stream.mimeType?.split(';')[0] || 'video/mp4';

      await api.sendVideo({
        chat_id: tgId,
        video: new InputFile(mediaBytes, `${safeTitle}.${ext}`, { type: mime }),
        caption: author ? `${title}\n👤 ${author}` : title,
        duration: durationSec > 0 ? durationSec : undefined,
        supports_streaming: true,
      });
    } else {
      let uploadBytes = mediaBytes;
      let ext = mediaExtension(stream.mimeType, 'audio');
      let uploadMime = stream.mimeType?.split(';')[0] || 'audio/mp4';

      if (stream.isProgressive) {
        await editStatus(tgId, statusMsgId, '🎵 Mengekstrak audio murni (AAC)...');
        try {
          uploadBytes = extractAacFromMp4(mediaBytes);
          ext = 'aac';
          uploadMime = 'audio/aac';
        } catch (demuxErr) {
          console.warn('[ytaudio] AAC demux fallback:', demuxErr?.message || demuxErr);
          ext = 'm4a';
          uploadMime = 'audio/mp4';
        }
      }

      await editStatus(tgId, statusMsgId, '📤 Mengirim audio ke chat...');
      await api.sendAudio({
        chat_id: tgId,
        audio: new InputFile(uploadBytes, `${safeTitle}.${ext}`, { type: uploadMime }),
        title: title,
        performer: author || undefined,
        duration: durationSec > 0 ? durationSec : undefined,
      });
    }

    // 7. Hapus status message, log sukses
    await deleteMessageSafe(tgId, statusMsgId);
    await logDownload(tgId, videoId, title, stream.itag, mediaBytes.byteLength, 'ok', null);

  } catch (err) {
    await logDownload(tgId, videoId, null, null, null, 'error', String(err?.message || err).slice(0, 500));
    await editStatus(
      tgId,
      statusMsgId,
      `❌ Terjadi error saat memproses.\n${String(err?.message || 'Unknown error').slice(0, 200)}\n\n` +
      '💡 Ketuk Coba Lagi jika gangguan bersifat sementara.',
      buildRetryMarkup(videoId, mode)
    );
    throw err;
  }
}

// ─── Tes IP (command /testip) ───

export async function handleTestIP(tgId) {
  const testVideoId = 'jNQXAC9IVRw'; // "Me at the zoo"

  await api.sendMessage({ chat_id: tgId, text: '🔍 Menguji koneksi YouTube dari IP server...' });

  for (const client of CLIENT_CONFIGS) {
    const payload = client.buildPayload(testVideoId);

    try {
      const res = await fetch(INNERTUBE_URL, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'User-Agent': client.userAgent,
        },
        body: JSON.stringify(payload),
      });

      const data = await res.json();
      const status = data.playabilityStatus?.status;
      const reason = data.playabilityStatus?.reason || '-';
      const hasStreaming = Boolean(data.streamingData);

      const adaptive = data.streamingData?.adaptiveFormats || [];
      const formats = data.streamingData?.formats || [];

      const audioStreams = adaptive.filter((f) => f.mimeType?.startsWith('audio/'));
      const directAudio = audioStreams.filter((f) => f.url).length;
      const directProg = formats.filter((f) => f.url).length;

      const lines = [
        `📡 Client: ${client.name}`,
        `• HTTP: ${res.status}`,
        `• Status: ${status}`,
        `• Reason: ${reason}`,
        `• streamingData: ${hasStreaming ? '✅ Ada' : '❌ Tidak ada'}`,
        `• Audio Murni (URL langsung): ${directAudio}/${audioStreams.length}`,
        `• Format Progresif (URL langsung): ${directProg}/${formats.length}`,
      ];

      if (status === 'OK' && (directAudio > 0 || directProg > 0)) {
        lines.push('', '✅ Client ini SIAP DIGUNAKAN!');
      } else if (status === 'OK') {
        lines.push('', '⚠️ Status OK, format URL ditahan/cipher');
      } else {
        lines.push('', '🚫 Client ini dibatasi YouTube');
      }

      await api.sendMessage({ chat_id: tgId, text: lines.join('\n') });
    } catch (err) {
      await api.sendMessage({
        chat_id: tgId,
        text: `📡 Client: ${client.name}\n❌ Error: ${err.message}`,
      });
    }
  }
}

// ─── Admin commands ───

export async function handleStats(tgId) {
  if (tgId !== ADMIN_TG_ID) {
    await api.sendMessage({ chat_id: tgId, text: '⛔ Perintah ini khusus admin.' });
    return;
  }

  const [total, ok, blocked, cipher, errors] = await Promise.all([
    db.$count(downloads),
    db.$count(downloads, eq(downloads.status, 'ok')),
    db.$count(downloads, eq(downloads.status, 'ip_blocked')),
    db.$count(downloads, eq(downloads.status, 'cipher')),
    db.$count(downloads, eq(downloads.status, 'error')),
  ]);

  const lines = [
    '📊 Statistik YT Audio Bot',
    '',
    `• Total request: ${total}`,
    `• Berhasil: ${ok}`,
    `• IP Blocked: ${blocked}`,
    `• Cipher Locked: ${cipher}`,
    `• Error: ${errors}`,
  ];

  await api.sendMessage({ chat_id: tgId, text: lines.join('\n') });
}

// ─── Formatting & Chunked Messaging Helpers ───

function formatWibDate(date) {
  const d = date instanceof Date ? date : new Date();
  return `${new Date(d.getTime() + 7 * 3600 * 1000).toISOString().slice(0, 19).replace('T', ' ')} WIB`;
}

function formatBytes(bytes) {
  const b = Number(bytes) || 0;
  if (b === 0) return '0 B';
  if (b < 1024) return `${b} B`;
  if (b < 1024 * 1024) return `${(b / 1024).toFixed(1)} KB`;
  return `${(b / (1024 * 1024)).toFixed(1)} MB`;
}

/**
 * Mengirim pesan dengan pemecahan otomatis (auto-chunking)
 * agar tidak pernah melanggar batas 4.096 karakter Telegram.
 */
async function sendChunked(chatId, text) {
  const MAX_LEN = 3600;
  if (text.length <= MAX_LEN) {
    await api.sendMessage({ chat_id: chatId, text });
    return;
  }

  const lines = text.split('\n');
  let currentChunk = '';

  for (const line of lines) {
    if ((currentChunk + '\n' + line).length > MAX_LEN) {
      if (currentChunk.trim()) {
        await api.sendMessage({ chat_id: chatId, text: currentChunk });
      }
      currentChunk = line;
    } else {
      currentChunk = currentChunk ? currentChunk + '\n' + line : line;
    }
  }

  if (currentChunk.trim()) {
    await api.sendMessage({ chat_id: chatId, text: currentChunk });
  }
}

/**
 * Admin: melihat rincian error runtime terakhir (/errors [jumlah])
 */
export async function handleErrors(tgId, paramStr) {
  if (tgId !== ADMIN_TG_ID) {
    await api.sendMessage({ chat_id: tgId, text: '⛔ Perintah ini khusus admin.' });
    return;
  }

  const parsed = parseInt(paramStr, 10);
  const limit = Number.isInteger(parsed) && parsed > 0 ? Math.min(parsed, 100) : 10;

  const rows = await db
    .select()
    .from(errorLogs)
    .orderBy(desc(errorLogs.createdAt), desc(errorLogs.id))
    .limit(limit)
    .all();

  if (rows.length === 0) {
    await api.sendMessage({ chat_id: tgId, text: '✅ Belum ada error runtime yang tercatat.' });
    return;
  }

  const lines = [`🚨 Menampilkan ${rows.length} Error Runtime Terakhir:`, ''];
  for (const row of rows) {
    lines.push(
      `#${row.id} [${row.handler}] user:${row.tgId ?? '-'} ctx:${row.context ?? '-'} (${formatWibDate(row.createdAt)})`
    );
    lines.push(`↳ ${row.message}`);
    if (row.stack) {
      const topStack = row.stack.split('\n').slice(0, 2).join(' ').trim();
      if (topStack) lines.push(`  stack: ${topStack}`);
    }
    lines.push('');
  }

  lines.push('💡 Tip: Gunakan /errors <jumlah> untuk melihat lebih banyak (contoh: /errors 20)');

  await sendChunked(tgId, lines.join('\n'));
}

/**
 * Admin: melihat rincian riwayat unduhan terakhir (/history [jumlah])
 */
export async function handleHistory(tgId, paramStr) {
  if (tgId !== ADMIN_TG_ID) {
    await api.sendMessage({ chat_id: tgId, text: '⛔ Perintah ini khusus admin.' });
    return;
  }

  const parsed = parseInt(paramStr, 10);
  const limit = Number.isInteger(parsed) && parsed > 0 ? Math.min(parsed, 100) : 10;

  const rows = await db
    .select()
    .from(downloads)
    .orderBy(desc(downloads.createdAt), desc(downloads.id))
    .limit(limit)
    .all();

  if (rows.length === 0) {
    await api.sendMessage({ chat_id: tgId, text: 'Belum ada riwayat unduhan yang tercatat.' });
    return;
  }

  const lines = [`📜 Menampilkan ${rows.length} Riwayat Download Terakhir:`, ''];
  rows.forEach((row, idx) => {
    const icon = row.status === 'ok' ? '✅' : '❌';
    const sizeStr = row.audioSize ? ` • ${formatBytes(row.audioSize)}` : '';
    const titleStr = row.title ? `"${row.title}"` : `ID: ${row.videoId}`;
    lines.push(`${idx + 1}. ${icon} ${titleStr}${sizeStr}`);
    lines.push(
      `   Status: ${row.status} | User: ${row.tgId} | ${formatWibDate(row.createdAt)}`
    );
    if (row.errorMsg) {
      lines.push(`   Alasan: ${row.errorMsg}`);
    }
    lines.push('');
  });

  lines.push('💡 Tip: Gunakan /history <jumlah> untuk melihat lebih banyak (contoh: /history 25)');

  await sendChunked(tgId, lines.join('\n'));
}
