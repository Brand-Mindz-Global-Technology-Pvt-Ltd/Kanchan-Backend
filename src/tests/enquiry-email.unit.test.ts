import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { SMTPClient } from 'smtp-client';
import { sendEnquiryNotification } from '../services/email.service.ts';

const smtpKeys = ['SMTP_HOST', 'SMTP_PORT', 'SMTP_USER', 'SMTP_PASS', 'SMTP_FROM'] as const;

function setTestSmtp(): Record<string, string | undefined> {
  const saved = Object.fromEntries(smtpKeys.map((key) => [key, process.env[key]]));
  process.env.SMTP_HOST = 'smtp.gmail.com';
  process.env.SMTP_PORT = '465';
  process.env.SMTP_USER = 'sender@example.com';
  process.env.SMTP_PASS = 'test-only-password';
  process.env.SMTP_FROM = 'Kanchan Garden <sender@example.com>';
  return saved;
}

function restoreSmtp(saved: Record<string, string | undefined>): void {
  for (const key of smtpKeys) {
    const value = saved[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

function mockSuccessfulTransport(capture: { rawMessage?: string }) {
  const methods = [
    mock.method(SMTPClient.prototype as any, 'connect', async () => {}),
    mock.method(SMTPClient.prototype as any, 'ehlo', async () => {}),
    mock.method(SMTPClient.prototype as any, 'getAuthMechanisms', () => ['PLAIN']),
    mock.method(SMTPClient.prototype as any, 'authPlain', async () => {}),
    mock.method(SMTPClient.prototype as any, 'mail', async () => {}),
    mock.method(SMTPClient.prototype as any, 'rcpt', async () => {}),
    mock.method(SMTPClient.prototype as any, 'data', async (rawMessage: string) => {
      capture.rawMessage = rawMessage;
    }),
    mock.method(SMTPClient.prototype as any, 'quit', async () => {}),
    mock.method(SMTPClient.prototype as any, 'close', async () => {}),
  ];
  return methods;
}

test('enquiry notification uses persisted details, fixed recipient, Reply-To, and escaped HTML', async () => {
  const saved = setTestSmtp();
  const capture: { rawMessage?: string } = {};
  const methods = mockSuccessfulTransport(capture);
  try {
    await sendEnquiryNotification({
      id: 'enq-test-1',
      customerName: '<Customer>',
      email: 'customer@example.com',
      phone: '9876543210',
      city: 'Bengaluru',
      state: 'Karnataka',
      subject: 'Plant <help>',
      message: '<script>alert(1)</script>\nPlease help.',
      submittedAt: '2026-12-14T10:20:30.000Z',
    });
    assert.ok(capture.rawMessage);
    assert.match(capture.rawMessage!, /To: kanchangarden2026@gmail\.com/);
    assert.match(capture.rawMessage!, /Reply-To: customer@example\.com/);
    assert.match(capture.rawMessage!, /New Customer Enquiry - Kanchan Garden/);
    assert.match(capture.rawMessage!, /enq-test-1/);
    assert.match(capture.rawMessage!, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  } finally {
    methods.forEach((method) => method.mock.restore());
    restoreSmtp(saved);
  }
});

test('enquiry notification fails clearly when SMTP_PASS is missing', async () => {
  const saved = setTestSmtp();
  delete process.env.SMTP_PASS;
  try {
    await assert.rejects(
      () => sendEnquiryNotification({
        id: 'enq-test-2',
        customerName: 'Customer',
        email: 'customer@example.com',
        phone: '9876543210',
        subject: 'Question',
        message: 'Hello there',
        submittedAt: '2026-12-14T10:20:30.000Z',
      }),
      /EMAIL_CONFIG_MISSING.*SMTP_PASS/
    );
  } finally {
    restoreSmtp(saved);
  }
});

test('enquiry notification rejects Reply-To header injection', async () => {
  const saved = setTestSmtp();
  try {
    await assert.rejects(
      () => sendEnquiryNotification({
        id: 'enq-test-3',
        customerName: 'Customer',
        email: 'customer@example.com\r\nBcc: attacker@example.com',
        phone: '9876543210',
        subject: 'Question',
        message: 'Hello there',
        submittedAt: '2026-12-14T10:20:30.000Z',
      }),
      /Invalid Reply-To email address/
    );
  } finally {
    restoreSmtp(saved);
  }
});

test('enquiry notification converts SMTP transport failure to a safe delivery error', async () => {
  const saved = setTestSmtp();
  const connectMock = mock.method(
    SMTPClient.prototype as any,
    'connect',
    async () => { throw new Error('simulated transport failure'); },
  );
  try {
    await assert.rejects(
      () => sendEnquiryNotification({
        id: 'enq-test-4',
        customerName: 'Customer',
        email: 'customer@example.com',
        phone: '9876543210',
        subject: 'Question',
        message: 'Hello there',
        submittedAt: '2026-12-14T10:20:30.000Z',
      }),
      /EMAIL_DELIVERY_FAILED/
    );
  } finally {
    connectMock.mock.restore();
    restoreSmtp(saved);
  }
});
