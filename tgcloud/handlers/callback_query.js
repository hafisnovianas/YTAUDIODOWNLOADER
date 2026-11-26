import { api } from 'sdk';
import { handleDownload, reportError } from '../lib/ytaudio.js';

const CALLBACK_RE = /^dl:(audio|video):([a-zA-Z0-9_-]{11})$/;

export default async function (callbackQuery) {
  if (!callbackQuery) return;

  try {
    await api.answerCallbackQuery({ callback_query_id: callbackQuery.id });
  } catch {
    // Ignore expired callback query answer errors
  }

  const msg = callbackQuery.message;
  if (!msg || msg.chat?.type !== 'private') return;
  if (callbackQuery.from?.is_bot) return;

  const match = typeof callbackQuery.data === 'string'
    ? callbackQuery.data.match(CALLBACK_RE)
    : null;
  if (!match) return;

  const [, mode, videoId] = match;
  const tgId = callbackQuery.from?.id ?? msg.chat.id;

  try {
    await handleDownload(tgId, videoId, {
      mode,
      statusMsgId: msg.message_id,
    });
  } catch (err) {
    await reportError({
      handler: 'callback_query',
      tgId,
      context: callbackQuery.data,
      err,
    });
  }
}
