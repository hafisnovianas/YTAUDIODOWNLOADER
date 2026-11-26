import { api } from 'sdk';
import {
  extractVideoId,
  handleTestIP,
  handleStats,
  handleErrors,
  handleHistory,
  reportError,
} from '../lib/ytaudio.js';

function parseCommandAndArgs(text) {
  if (typeof text !== 'string') return { cmd: null, arg: '' };
  const trimmed = text.trim();
  if (!trimmed.startsWith('/')) return { cmd: null, arg: '' };
  const parts = trimmed.split(/\s+/);
  const cmd = parts[0].toLowerCase().split('@')[0];
  const arg = parts.slice(1).join(' ').trim();
  return { cmd, arg };
}

async function sendSafe(params) {
  try {
    await api.sendMessage(params);
  } catch {
    // Ignore delivery failures
  }
}

export default async function (message) {
  if (!message || message.chat?.type !== 'private') return;
  if (message.from?.is_bot) return;

  const tgId = message.from?.id ?? message.chat.id;
  const text = message.text;
  const { cmd, arg } = parseCommandAndArgs(text);

  try {
    // ── Commands ──
    if (cmd === '/start') {
      await sendSafe({
        chat_id: tgId,
        text:
          '🎵 YT Downloader\n\n' +
          'Kirimkan link YouTube, lalu pilih ingin mengunduh Audio atau Video (MP4).\n\n' +
          'Perintah:\n' +
          '/help — Bantuan & panduan penggunaan\n' +
          '/testip — Cek koneksi IP server ke YouTube\n\n' +
          'Perintah Khusus Admin:\n' +
          '/stats — Ringkasan jumlah unduhan\n' +
          '/errors [n] — Rincian error runtime terakhir (contoh: /errors 20)\n' +
          '/history [n] — Riwayat unduhan terakhir (contoh: /history 25)',
      });
      return;
    }

    if (cmd === '/help') {
      await sendSafe({
        chat_id: tgId,
        text:
          '📖 Cara Pakai\n\n' +
          '1. Salin link video YouTube\n' +
          '2. Kirim ke chat ini\n' +
          '3. Pilih tombol Audio atau Video (MP4)\n' +
          '4. Tunggu file terkirim\n\n' +
          'Format link yang didukung:\n' +
          '• youtube.com/watch?v=...\n' +
          '• youtu.be/...\n' +
          '• youtube.com/shorts/...\n\n' +
          'Batasan:\n' +
          '• Maks ukuran file: 50 MB\n' +
          '• Video musik resmi (VEVO) didukung via track AAC\n' +
          '• Konten DRM berbayar tidak bisa diunduh\n\n' +
          'Perintah Admin:\n' +
          '• /stats — Statistik agregat\n' +
          '• /errors [n] — Cek rincian error terakhir\n' +
          '• /history [n] — Cek riwayat unduhan terakhir',
      });
      return;
    }

    if (cmd === '/testip') {
      await handleTestIP(tgId);
      return;
    }

    if (cmd === '/stats') {
      await handleStats(tgId);
      return;
    }

    if (cmd === '/errors') {
      await handleErrors(tgId, arg);
      return;
    }

    if (cmd === '/history') {
      await handleHistory(tgId, arg);
      return;
    }

    // ── YouTube Link Detection ──
    if (typeof text === 'string') {
      const videoId = extractVideoId(text);
      if (videoId) {
        await sendSafe({
          chat_id: tgId,
          text: '📥 Link terdeteksi. Pilih format unduhan:',
          reply_markup: {
            inline_keyboard: [
              [
                { text: '🎵 Audio', callback_data: `dl:audio:${videoId}` },
                { text: '🎬 Video (MP4)', callback_data: `dl:video:${videoId}` },
              ],
            ],
          },
        });
        return;
      }
    }

    // ── Pesan lain ──
    await sendSafe({
      chat_id: tgId,
      text: '🔗 Kirimkan link YouTube untuk mengunduh audio atau video.\nContoh: https://youtu.be/jNQXAC9IVRw',
    });

  } catch (err) {
    await reportError({ handler: 'message', tgId, context: cmd || 'link', err });
    await sendSafe({
      chat_id: tgId,
      text: '⚠️ Terjadi gangguan teknis. Silakan coba lagi.',
    });
  }
}
