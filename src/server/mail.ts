import nodemailer from 'nodemailer';
import { config } from './config.ts';

const s = config.smtp;
export const mailEnabled = Boolean(s.host);
const transport = mailEnabled ? nodemailer.createTransport({
  host: s.host, port: s.port, secure: s.port === 465, requireTLS: s.port === 587,
  auth: s.user ? { user: s.user, pass: s.pass } : undefined,
  name: new URL(config.publicUrl).hostname,
  connectionTimeout: 15_000, greetingTimeout: 10_000, socketTimeout: 30_000,
}) : null;

const esc = (t: string) => t.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
export interface Mail { subject: string; lines: string[]; link?: { label: string; url: string } }

export async function sendMail(to: string, m: Mail) {
  const subject = m.subject.replace(/[\r\n]+/g, ' ');
  if (!transport) { console.log(`Email is not configured; not sent: "${subject}"`); return false; }
  const text = [...m.lines, ...(m.link ? ['', `${m.link.label}: ${m.link.url}`] : []), '', `OCPP Proxy, ${config.publicUrl}`].join('\n');
  const html = `<!doctype html><html lang="en"><body style="margin:0;padding:24px;background:#f3f5f1;color:#0d1f1a;font:16px/1.6 'IBM Plex Sans',Arial,sans-serif"><div style="max-width:520px;margin:auto;background:#fff;border-top:4px solid #03d683;padding:24px"><h1 style="font-size:20px;margin:0 0 16px">${esc(subject)}</h1>${m.lines.map((l) => `<p style="margin:0 0 8px">${esc(l)}</p>`).join('')}${m.link ? `<p style="margin:24px 0 0"><a href="${esc(m.link.url)}" style="background:#0d1f1a;color:#fff;padding:12px 20px;text-decoration:none;font-weight:600">${esc(m.link.label)}</a></p>` : ''}</div></body></html>`;
  try {
    await transport.sendMail({ from: s.from, to, subject, text, html, headers: { 'Auto-Submitted': 'auto-generated' } });
    return true;
  } catch (e) { console.error('Email failed:', (e as Error).message); return false; }
}
