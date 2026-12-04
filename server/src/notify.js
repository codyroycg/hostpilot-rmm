import { getSettings } from './db.js';

/** Post to a webhook URL (Slack, Teams, Discord, ntfy…). Never throws. */
export async function notifyUrl(url, text, extra = {}) {
  if (!/^https?:\/\//i.test(String(url || ''))) return;
  try {
    // "text" works for Slack/Mattermost/Teams-style hooks, "content" for Discord.
    await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text, content: text, ...extra }),
      signal: AbortSignal.timeout(10000),
    });
  } catch (e) {
    console.warn('[webhook] delivery failed:', e.message);
  }
}

/** Post to the configured default webhook. Never throws. */
export async function notify(text, extra = {}) {
  const { webhook_url } = getSettings();
  if (webhook_url) await notifyUrl(webhook_url, text, extra);
}
