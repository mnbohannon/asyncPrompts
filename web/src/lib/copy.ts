/**
 * What the copy buttons put on the clipboard: one message, or a whole card's
 * conversation, as Markdown you can paste into a prompt or a doc.
 */
import { agentName, type ItemView, type Message } from '../api/types';
import { plain } from './format';

export const VERDICT_LABEL = {
  approve: 'Approved',
  reject: 'Rejected',
  acknowledge: 'Acknowledged',
} as const;

export const HUMAN_ACTION: Partial<Record<Message['event'], string>> = {
  resolve_propose: 'Marked as resolved',
  resolve_decline: 'Not resolved yet',
  reopen: 'Reopened',
  summarize_request: 'Asked Claude to summarize this card',
};

export const AGENT_EVENT: Partial<Record<Message['event'], string>> = {
  resolve_propose: 'Claude proposed resolving this',
  resolve_accept: 'Claude agreed this is resolved',
  resolve_decline: 'Claude does not consider this resolved yet',
  reopen: 'Claude reopened this',
};

/** One message's own words: Claude's Markdown as written; your picks, then your text. */
export function messageText(m: Message): string {
  if (m.author === 'agent') return m.text ?? '';
  const lines = [
    ...(m.choices ?? []).map((c) => c.label),
    ...(m.other ? [m.other] : []),
    ...(m.text ? [m.text] : []),
  ];
  if (lines.length === 0 && m.verdict) lines.push(VERDICT_LABEL[m.verdict]);
  return lines.join('\n');
}

/** An event line (resolving, reopening…), with its note. */
function eventLine(m: Message): string | undefined {
  const label =
    m.author === 'agent'
      ? AGENT_EVENT[m.event]
      : m.event === 'resolve_accept'
        ? 'You agreed this is resolved'
        : undefined;
  if (!label) return undefined;
  return m.text ? `_${label}_: ${m.text}` : `_${label}_`;
}

/** The card's question, its options, then each message with who said it. */
export function conversationText(item: ItemView): string {
  const out: string[] = [`# ${item.humanTitle ?? plain(item.title)}`, ''];
  if (item.background) out.push(item.background, '');
  if (item.recommendation) out.push(`${agentName(item)} suggests: ${item.recommendation}`);
  if (item.impact) out.push(`After you answer: ${item.impact}`);
  if (item.recommendation || item.impact) out.push('');
  if (item.options?.length) {
    out.push('Options:');
    for (const o of item.options)
      out.push(o.description ? `- ${o.label}: ${o.description}` : `- ${o.label}`);
    out.push('');
  }
  out.push('---', '');
  for (const m of item.thread) {
    const event = eventLine(m);
    if (event) {
      out.push(event, '');
      continue;
    }
    const action = m.author === 'human' ? HUMAN_ACTION[m.event] : undefined;
    const text = [action && `_${action}_`, messageText(m)].filter(Boolean).join('\n');
    if (!text) continue;
    const who =
      m.author === 'human'
        ? 'You'
        : m.event === 'summary'
          ? 'Summary (by Claude)'
          : agentName(item);
    out.push(`**${who}:**`, text, '');
  }
  return out.join('\n');
}

/** Put text on the clipboard; false when the browser refused. */
export async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    // Not a secure context, or no permission: the old way.
    const area = document.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', '');
    area.style.position = 'fixed';
    area.style.opacity = '0';
    document.body.append(area);
    area.select();
    const ok = document.execCommand('copy');
    area.remove();
    return ok;
  }
}
