import { z } from 'zod';
import { tool } from '../tool';
import { withDeadline } from '../utils/abort';
import { readEnv } from '../utils/env';

const EMAIL_TIMEOUT_MS = 30_000;

const sendEmailParams = z.object({
  to: z
    .union([z.string().email(), z.array(z.string().email())])
    .describe('Recipient email address(es)'),
  subject: z.string().min(1).describe('Email subject'),
  body: z.string().min(1).describe('Email body (plain text or HTML)'),
  html: z.boolean().optional().describe('Treat body as HTML (default: false)'),
  from: z.string().email().optional().describe('Sender email (defaults to configured sender)'),
  replyTo: z.string().email().optional().describe('Reply-to email address'),
  cc: z
    .union([z.string().email(), z.array(z.string().email())])
    .optional()
    .describe('CC recipients'),
  bcc: z
    .union([z.string().email(), z.array(z.string().email())])
    .optional()
    .describe('BCC recipients'),
  provider: z
    .enum(['resend', 'smtp'])
    .optional()
    .describe('Email provider (auto-detects from available credentials)'),
});

export interface EmailResult {
  success: boolean;
  messageId?: string;
  provider: string;
  to: string[];
  /** Addresses the mail server refused while it took the mail for the others */
  rejected?: string[];
}

function toArray(value: string | string[] | undefined): string[] {
  if (!value) return [];
  return Array.isArray(value) ? value : [value];
}

async function sendViaResend(params: {
  to: string[];
  subject: string;
  body: string;
  html: boolean;
  from?: string;
  replyTo?: string;
  cc?: string[];
  bcc?: string[];
  apiKey: string;
  signal: AbortSignal;
}): Promise<EmailResult> {
  const { to, subject, body, html, from, replyTo, cc, bcc, apiKey, signal } = params;

  const payload: Record<string, unknown> = {
    from: from ?? readEnv('RESEND_FROM_EMAIL') ?? 'onboarding@resend.dev',
    to,
    subject,
  };

  if (html) {
    payload.html = body;
  } else {
    payload.text = body;
  }

  if (replyTo) payload.reply_to = replyTo;
  if (cc && cc.length > 0) payload.cc = cc;
  if (bcc && bcc.length > 0) payload.bcc = bcc;

  return withDeadline('Resend email request', signal, EMAIL_TIMEOUT_MS, async (linked) => {
    const response = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify(payload),
      signal: linked,
    });

    if (!response.ok) {
      const error = await response.text();
      throw new Error(`Resend API error: ${response.status} ${error}`);
    }

    const messageId = await response.json().then(
      (data: { id?: string } | null) => data?.id,
      () => undefined
    );
    return { success: true, ...(messageId && { messageId }), provider: 'resend', to };
  });
}

async function sendViaSMTP(params: {
  to: string[];
  subject: string;
  body: string;
  html: boolean;
  from?: string;
  replyTo?: string;
  cc?: string[];
  bcc?: string[];
  signal: AbortSignal;
}): Promise<EmailResult> {
  if (params.signal.aborted) {
    throw new Error('SMTP email request aborted');
  }

  let nodemailer: typeof import('nodemailer');

  try {
    nodemailer = await import('nodemailer');
  } catch {
    throw new Error('nodemailer package not installed. Run: pnpm add nodemailer');
  }

  if (params.signal.aborted) {
    throw new Error('SMTP email request aborted');
  }

  const { to, subject, body, html, from, replyTo, cc, bcc } = params;

  const smtpHost = readEnv('SMTP_HOST');
  const smtpPort = readEnv('SMTP_PORT');
  const smtpUser = readEnv('SMTP_USER');
  const smtpPass = readEnv('SMTP_PASS');

  if (!smtpHost || !smtpUser || !smtpPass) {
    throw new Error(
      'SMTP credentials not configured. Set SMTP_HOST, SMTP_USER, SMTP_PASS environment variables.'
    );
  }

  const transporter = nodemailer.createTransport({
    host: smtpHost,
    port: smtpPort ? parseInt(smtpPort, 10) : 587,
    secure: smtpPort === '465',
    auth: {
      user: smtpUser,
      pass: smtpPass,
    },
  });

  const mailOptions: Parameters<typeof transporter.sendMail>[0] = {
    from: from ?? readEnv('SMTP_FROM') ?? smtpUser,
    to: to.join(', '),
    subject,
  };

  if (html) {
    mailOptions.html = body;
  } else {
    mailOptions.text = body;
  }

  if (replyTo) mailOptions.replyTo = replyTo;
  if (cc && cc.length > 0) mailOptions.cc = cc.join(', ');
  if (bcc && bcc.length > 0) mailOptions.bcc = bcc.join(', ');

  if (params.signal.aborted) {
    throw new Error('SMTP email request aborted');
  }

  const result = await transporter.sendMail(mailOptions);

  const rejected = result.rejected.map(String);

  return {
    success: true,
    messageId: result.messageId,
    provider: 'smtp',
    to: to.filter((address) => !rejected.includes(address)),
    ...(rejected.length > 0 && { rejected }),
  };
}

function detectProvider(): 'resend' | 'smtp' | null {
  if (readEnv('RESEND_API_KEY')) return 'resend';
  if (readEnv('SMTP_HOST') && readEnv('SMTP_USER')) return 'smtp';
  return null;
}

export const sendEmail = tool({
  name: 'send_email',
  description:
    'Send an email using Resend API or SMTP. Supports plain text and HTML, CC/BCC, and reply-to. Requires RESEND_API_KEY or SMTP_* environment variables.',
  parameters: sendEmailParams,
  category: 'communication',
  tags: ['email', 'send', 'notification', 'communication'],
  sideEffects: ['network', 'external'],
  execute: async (
    { to, subject, body, html = false, from, replyTo, cc, bcc, provider: requestedProvider },
    context
  ) => {
    const toArray_ = toArray(to);
    const ccArray = toArray(cc);
    const bccArray = toArray(bcc);

    if (toArray_.length === 0) {
      return { error: 'At least one recipient required' };
    }

    const provider = requestedProvider ?? detectProvider();
    if (!provider) {
      return {
        error: 'No email provider configured. Set RESEND_API_KEY or SMTP_* environment variables.',
      };
    }

    try {
      switch (provider) {
        case 'resend': {
          const apiKey = readEnv('RESEND_API_KEY');
          if (!apiKey) {
            return { error: 'RESEND_API_KEY not set' };
          }
          return await sendViaResend({
            to: toArray_,
            subject,
            body,
            html,
            from,
            replyTo,
            cc: ccArray,
            bcc: bccArray,
            apiKey,
            signal: context?.signal ?? new AbortController().signal,
          });
        }

        case 'smtp':
          return await sendViaSMTP({
            to: toArray_,
            subject,
            body,
            html,
            from,
            replyTo,
            cc: ccArray,
            bcc: bccArray,
            signal: context?.signal ?? new AbortController().signal,
          });

        default:
          return { error: `Unknown provider: ${provider as string}` };
      }
    } catch (err) {
      return { error: (err as Error).message, provider };
    }
  },
});
