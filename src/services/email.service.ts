import crypto from 'node:crypto';
import os from 'node:os';
import { SMTPClient, type SMTPClientOptions } from 'smtp-client';

export type OtpEmailPurpose = 'register' | 'forgot_password';

export interface SmtpConfig {
  host: string;
  port: number;
  secure: boolean;
  user: string;
  pass: string;
  fromHeader: string;
  envelopeFrom: string;
}

export interface SendEmailInput {
  to: string;
  replyTo?: string;
  subject: string;
  text: string;
  html: string;
}

export interface EnquiryNotificationInput {
  id: string;
  customerName: string;
  email: string;
  phone: string;
  city?: string | undefined;
  state?: string | undefined;
  subject: string;
  message: string;
  submittedAt: string;
}

interface InternalSMTPClientOptions extends SMTPClientOptions {
  secure?: boolean;
  timeout?: number;
  servername?: string;
}

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const SMTP_TIMEOUT_MS = 15000;
const SMTP_CLEANUP_TIMEOUT_MS = 5000;

function stripCrlfAndControl(value: string): string {
  return value.replace(/[\r\n\0]+/g, ' ').trim();
}

function encodeSubjectHeader(subject: string): string {
  const clean = stripCrlfAndControl(subject);
  if (/^[\x20-\x7E]*$/.test(clean)) {
    return clean;
  }
  return `=?UTF-8?B?${Buffer.from(clean, 'utf8').toString('base64')}?=`;
}

function extractBareEmail(fromValue: string): string | null {
  const cleaned = stripCrlfAndControl(fromValue);
  const angleMatch = cleaned.match(/<([^<>]+)>/);
  const candidate = (angleMatch ? angleMatch[1] : cleaned)?.trim() || '';
  if (!EMAIL_REGEX.test(candidate)) {
    return null;
  }
  return candidate;
}

function escapeHtml(input: string): string {
  return input
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function dotStuffAndNormalizeCrlf(source: string): string {
  const normalized = source.replace(/\r?\n/g, '\r\n');
  return normalized.replace(/^\./gm, '..');
}

export function getSmtpConfig(): SmtpConfig {
  const missing: string[] = [];

  const host = stripCrlfAndControl(process.env.SMTP_HOST || '');
  const rawPort = (process.env.SMTP_PORT || '').trim();
  const user = stripCrlfAndControl(process.env.SMTP_USER || '');
  const pass = (process.env.SMTP_PASS || '').trim();
  const rawFrom = stripCrlfAndControl(process.env.SMTP_FROM || '');

  if (!host) missing.push('SMTP_HOST');
  if (!rawPort) missing.push('SMTP_PORT');
  if (!user) missing.push('SMTP_USER');
  if (!pass) missing.push('SMTP_PASS');

  if (missing.length > 0) {
    throw new Error(
      `EMAIL_CONFIG_MISSING: Email service is not configured. Missing environment variable(s): ${missing.join(', ')}.`
    );
  }

  const port = Number(rawPort);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('EMAIL_CONFIG_INVALID: SMTP_PORT must be a valid TCP port number.');
  }

  if (!EMAIL_REGEX.test(user)) {
    throw new Error('EMAIL_CONFIG_INVALID: SMTP_USER must be a valid email address.');
  }

  const fromHeader = rawFrom || `Kanchan Garden <${user}>`;
  const envelopeFrom = extractBareEmail(fromHeader);
  if (!envelopeFrom) {
    throw new Error('EMAIL_CONFIG_INVALID: SMTP_FROM must contain a valid email address.');
  }

  return {
    host,
    port,
    secure: port === 465,
    user,
    pass,
    fromHeader,
    envelopeFrom,
  };
}

function getSafeEhloHostname(envelopeFrom: string): string {
  const domainPart = envelopeFrom.split('@')[1]?.trim();
  if (domainPart && /^[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$/.test(domainPart)) {
    return domainPart;
  }
  const host = os.hostname() || '';
  if (host.includes('.')) {
    return host.replace(/[^a-zA-Z0-9.-]/g, '') || 'localhost.localdomain';
  }
  return 'localhost.localdomain';
}

function buildMimeMessage(params: {
  fromHeader: string;
  to: string;
  replyTo?: string;
  subject: string;
  text: string;
  html: string;
  domain: string;
}): string {
  const boundary = `kcg-${crypto.randomBytes(12).toString('hex')}`;
  const messageId = `<${crypto.randomUUID()}@${params.domain}>`;
  const dateHeader = new Date().toUTCString();

  const headers = [
    `Date: ${dateHeader}`,
    `From: ${stripCrlfAndControl(params.fromHeader)}`,
    `To: ${stripCrlfAndControl(params.to)}`,
    ...(params.replyTo ? [`Reply-To: ${stripCrlfAndControl(params.replyTo)}`] : []),
    `Subject: ${encodeSubjectHeader(params.subject)}`,
    `Message-ID: ${messageId}`,
    'MIME-Version: 1.0',
    `Content-Type: multipart/alternative; boundary="${boundary}"`,
  ].join('\r\n');

  const body = [
    `--${boundary}`,
    'Content-Type: text/plain; charset=utf-8',
    'Content-Transfer-Encoding: 8bit',
    '',
    params.text.replace(/\r?\n/g, '\r\n'),
    '',
    `--${boundary}`,
    'Content-Type: text/html; charset=utf-8',
    'Content-Transfer-Encoding: 8bit',
    '',
    params.html.replace(/\r?\n/g, '\r\n'),
    '',
    `--${boundary}--`,
  ].join('\r\n');

  return dotStuffAndNormalizeCrlf(`${headers}\r\n\r\n${body}`);
}

export async function sendEmail(input: SendEmailInput): Promise<void> {
  const config = getSmtpConfig();

  if (/[\r\n\0]/.test(input.to)) {
    throw new Error('Validation failed: Invalid recipient email address');
  }

  const cleanTo = input.to.trim();
  if (!EMAIL_REGEX.test(cleanTo)) {
    throw new Error('Validation failed: Recipient email address format is invalid');
  }

  let cleanReplyTo: string | undefined;
  if (input.replyTo !== undefined) {
    if (/[\r\n\0]/.test(input.replyTo)) {
      throw new Error('Validation failed: Invalid Reply-To email address');
    }
    cleanReplyTo = input.replyTo.trim();
    if (!EMAIL_REGEX.test(cleanReplyTo)) {
      throw new Error('Validation failed: Reply-To email address format is invalid');
    }
  }

  const cleanSubject = stripCrlfAndControl(input.subject);
  if (!cleanSubject) {
    throw new Error('Validation failed: Email subject is required');
  }

  const ehloHostname = getSafeEhloHostname(config.envelopeFrom);
  const rawMessage = buildMimeMessage({
    fromHeader: config.fromHeader,
    to: cleanTo,
    ...(cleanReplyTo ? { replyTo: cleanReplyTo } : {}),
    subject: cleanSubject,
    text: input.text,
    html: input.html,
    domain: ehloHostname,
  });

  const clientOptions: InternalSMTPClientOptions = {
    host: config.host,
    port: config.port,
    secure: config.secure,
    timeout: SMTP_TIMEOUT_MS,
    servername: config.host,
  };

  const client = new SMTPClient(clientOptions);

  try {
    await client.connect({ timeout: SMTP_TIMEOUT_MS });

    if (!config.secure) {
      await client.ehlo({ hostname: ehloHostname, timeout: SMTP_TIMEOUT_MS });
      if (!client.hasExtension(['STARTTLS'])) {
        throw new Error('EMAIL_TLS_UNSUPPORTED: SMTP server does not support STARTTLS.');
      }
      await client.secure({ timeout: SMTP_TIMEOUT_MS });
    }

    await client.ehlo({ hostname: ehloHostname, timeout: SMTP_TIMEOUT_MS });

    const mechanisms = client.getAuthMechanisms();
    if (mechanisms.includes('PLAIN')) {
      await client.authPlain({
        username: config.user,
        password: config.pass,
        timeout: SMTP_TIMEOUT_MS,
      });
    } else if (mechanisms.includes('LOGIN')) {
      await client.authLogin({
        username: config.user,
        password: config.pass,
        timeout: SMTP_TIMEOUT_MS,
      });
    } else {
      throw new Error('EMAIL_AUTH_UNSUPPORTED: SMTP server does not support PLAIN or LOGIN authentication.');
    }

    await client.mail({
      from: config.envelopeFrom,
      timeout: SMTP_TIMEOUT_MS,
    });
    await client.rcpt({
      to: cleanTo,
      timeout: SMTP_TIMEOUT_MS,
    });
    await client.data(rawMessage, {
      sourceSize: Buffer.byteLength(rawMessage, 'utf8'),
      timeout: SMTP_TIMEOUT_MS,
    });
  } catch (error: unknown) {
    if (
      error instanceof Error &&
      (error.message.startsWith('EMAIL_CONFIG_') ||
        error.message.startsWith('EMAIL_AUTH_UNSUPPORTED') ||
        error.message.startsWith('Validation failed'))
    ) {
      throw error;
    }
    const errSummary = error instanceof Error ? error.message : 'SMTP transport failure';
    console.error('[EmailService] Failed to send email via SMTP:', errSummary);
    throw new Error(
      'EMAIL_DELIVERY_FAILED: Unable to deliver verification email right now. Please try again shortly.'
    );
  } finally {
    await client.quit({ timeout: SMTP_CLEANUP_TIMEOUT_MS }).catch(() => {});
    await client.close({ timeout: SMTP_CLEANUP_TIMEOUT_MS }).catch(() => {});
  }
}

export async function sendOtpEmail(params: {
  to: string;
  otp: string;
  purpose: OtpEmailPurpose;
  fullName?: string | undefined;
  expiryMinutes?: number | undefined;
}): Promise<void> {
  const expiryMinutes = params.expiryMinutes ?? 5;
  const recipientName = stripCrlfAndControl(params.fullName || 'Gardener');
  const safeNameHtml = escapeHtml(recipientName);
  const safeOtpHtml = escapeHtml(params.otp);

  const isRegistration = params.purpose === 'register';
  const subject = isRegistration
    ? 'Verify Your Email – Kanchan Garden'
    : 'Reset Your Password – Kanchan Garden';

  const title = isRegistration
    ? 'Verify Your Kanchan Garden Account'
    : 'Password Reset Verification Code';

  const introText = isRegistration
    ? 'Thank you for creating an account with Kanchan Garden. Use the 6-digit verification code below to confirm your email address and activate your account.'
    : 'We received a request to reset the password for your Kanchan Garden account. Enter the 6-digit verification code below to proceed.';

  const securityNote = isRegistration
    ? 'If you did not try to create a Kanchan Garden account, you can safely ignore this email.'
    : 'If you did not request a password reset, please ignore this email. Your current password remains unchanged.';

  const text = [
    `Hello ${recipientName},`,
    '',
    introText,
    '',
    `Your verification code: ${params.otp}`,
    `This code expires in ${expiryMinutes} minutes.`,
    '',
    'For your security, do not share this code with anyone. Kanchan Garden staff will never ask for your OTP.',
    securityNote,
    '',
    'Warm regards,',
    'Kanchan Garden Team',
    'kanchangarden2026@gmail.com',
  ].join('\n');

  const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${escapeHtml(subject)}</title>
</head>
<body style="margin:0;padding:0;background-color:#F4F7F2;font-family:'Segoe UI',Arial,sans-serif;color:#18382B;">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="padding:28px 16px;">
    <tr>
      <td align="center">
        <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:560px;background-color:#FFFFFF;border:1px solid #DDE7DA;border-radius:18px;overflow:hidden;">
          <tr>
            <td style="background-color:#06452E;padding:22px 28px;color:#FFFFFF;">
              <div style="font-size:12px;letter-spacing:1.4px;text-transform:uppercase;color:#B7DEC3;font-weight:700;">Kanchan Garden</div>
              <h1 style="margin:6px 0 0 0;font-size:21px;line-height:1.3;font-weight:700;color:#FFFFFF;">${escapeHtml(title)}</h1>
            </td>
          </tr>
          <tr>
            <td style="padding:28px;">
              <p style="margin:0 0 14px 0;font-size:15px;line-height:1.6;color:#274437;">Hello ${safeNameHtml},</p>
              <p style="margin:0 0 22px 0;font-size:14px;line-height:1.65;color:#4D6357;">${escapeHtml(introText)}</p>
              <div style="background-color:#F4F8F2;border:1px dashed #82AD8E;border-radius:14px;padding:18px 20px;text-align:center;margin:0 0 22px 0;">
                <div style="font-size:11px;letter-spacing:1.5px;text-transform:uppercase;color:#4E6B59;font-weight:700;margin-bottom:8px;">6-Digit Verification Code</div>
                <div style="font-size:32px;letter-spacing:8px;font-weight:800;color:#06452E;font-family:'Courier New',monospace;">${safeOtpHtml}</div>
                <div style="margin-top:8px;font-size:12px;color:#5E7163;">Valid for ${expiryMinutes} minutes</div>
              </div>
              <p style="margin:0 0 12px 0;font-size:13px;line-height:1.6;color:#5E7163;">
                For your security, never share this verification code with anyone. Kanchan Garden will never ask you for this code over call or chat.
              </p>
              <p style="margin:0;font-size:12.5px;line-height:1.6;color:#738679;">${escapeHtml(securityNote)}</p>
            </td>
          </tr>
          <tr>
            <td style="background-color:#F8FAF7;border-top:1px solid #E6ECE3;padding:16px 28px;font-size:12px;color:#6E8174;">
              <strong style="color:#06452E;">Kanchan Garden</strong> &bull; Natural &bull; Sustainable &bull; Healthier Homes
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;

  await sendEmail({
    to: params.to,
    subject,
    text,
    html,
  });
}

export async function sendEnquiryNotification(
  enquiry: EnquiryNotificationInput
): Promise<void> {
  const safeCity = enquiry.city?.trim() || 'Not provided';
  const safeState = enquiry.state?.trim() || 'Not provided';
  const subject = 'New Customer Enquiry - Kanchan Garden';
  const text = [
    'New customer enquiry received',
    '',
    `Enquiry ID: ${enquiry.id}`,
    `Customer name: ${enquiry.customerName}`,
    `Email address: ${enquiry.email}`,
    `Phone number: ${enquiry.phone}`,
    `City: ${safeCity}`,
    `State: ${safeState}`,
    `Subject: ${enquiry.subject || 'General Enquiry'}`,
    `Submitted: ${enquiry.submittedAt}`,
    '',
    'Message:',
    enquiry.message,
  ].join('\n');

  const htmlField = (label: string, value: string): string =>
    `<tr><td style="padding:8px 12px;font-weight:700;color:#355240;vertical-align:top;white-space:nowrap;">${escapeHtml(label)}</td><td style="padding:8px 12px;color:#18382B;">${escapeHtml(value)}</td></tr>`;

  const html = `<!DOCTYPE html>
<html lang="en">
<head><meta charset="utf-8" /><meta name="viewport" content="width=device-width, initial-scale=1.0" /><title>${escapeHtml(subject)}</title></head>
<body style="margin:0;padding:24px 16px;background:#F4F7F2;font-family:Arial,sans-serif;color:#18382B;">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0"><tr><td align="center">
    <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:620px;background:#fff;border:1px solid #DDE7DA;border-radius:16px;overflow:hidden;">
      <tr><td style="background:#06452E;color:#fff;padding:20px 24px;font-size:20px;font-weight:700;">New Customer Enquiry</td></tr>
      <tr><td style="padding:24px;"><table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="border-collapse:collapse;">
        ${htmlField('Enquiry ID', enquiry.id)}
        ${htmlField('Customer name', enquiry.customerName)}
        ${htmlField('Email address', enquiry.email)}
        ${htmlField('Phone number', enquiry.phone)}
        ${htmlField('City', safeCity)}
        ${htmlField('State', safeState)}
        ${htmlField('Subject', enquiry.subject || 'General Enquiry')}
        ${htmlField('Submitted', enquiry.submittedAt)}
      </table><div style="margin-top:20px;padding:16px;background:#F4F8F2;border-radius:10px;">
        <div style="margin-bottom:8px;font-weight:700;color:#355240;">Customer message</div>
        <div style="white-space:pre-wrap;line-height:1.6;color:#18382B;">${escapeHtml(enquiry.message)}</div>
      </div></td></tr>
    </table>
  </td></tr></table>
</body>
</html>`;

  await sendEmail({
    to: 'kanchangarden2026@gmail.com',
    replyTo: enquiry.email,
    subject,
    text,
    html,
  });
}
