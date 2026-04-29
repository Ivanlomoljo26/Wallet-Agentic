// ============================================================
// Wallet Agentic - Slack Incoming Webhook Sender
// Posts messages to a Slack channel via an incoming webhook URL.
// Webhooks return no message timestamp, so threading is not
// supported — callers should treat thread replies as standalone
// messages instead.
// ============================================================

/**
 * Build a SlackSendFn-compatible function backed by a Slack
 * incoming webhook. The returned function POSTs each message as
 * a top-level Slack message to the channel the webhook is bound to.
 *
 * The `channel` argument is required by the SlackSendFn signature
 * but is ignored — each incoming webhook is bound to a specific
 * channel at creation time in Slack.
 *
 * Always resolves to undefined: webhooks do not return a message
 * timestamp, so thread replies cannot be linked to a parent message.
 * Callers (e.g. QAScheduler) already fall back to standalone messages
 * when no thread timestamp is available.
 */
export function createWebhookSender(webhookUrl: string) {
  return async function sendToSlackWebhook(
    _channel: string,
    message: string,
  ): Promise<string | undefined> {
    try {
      const res = await fetch(webhookUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: message }),
      });

      if (!res.ok) {
        const body = await res.text();
        console.error(`Slack webhook returned ${res.status}: ${body}`);
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`Slack webhook POST failed: ${msg}`);
    }

    return undefined;
  };
}
