import { describe, it, expect } from 'vitest';
// @ts-ignore
import { sanitizeHeader, escapeHtml, getContactRecipientEmail, sendDispatchEmail } from '../../server/server.mjs';

describe('Server-Side Email Dispatch & Security', () => {
  it('sanitizes headers to prevent email header injection (CRLF)', () => {
    const maliciousSubject = 'Partnership\r\nBcc: victim@spam.com\r\nSubject: Injected';
    const sanitized = sanitizeHeader(maliciousSubject);
    expect(sanitized).not.toContain('\r');
    expect(sanitized).not.toContain('\n');
    expect(sanitized).toBe('Partnership Bcc: victim@spam.com Subject: Injected');
  });

  it('sanitizes sender name and removes newlines', () => {
    const maliciousName = 'John Doe\r\nReply-To: evil@hacker.com';
    const sanitized = sanitizeHeader(maliciousName);
    expect(sanitized).not.toContain('\r');
    expect(sanitized).not.toContain('\n');
    expect(sanitized).toBe('John Doe Reply-To: evil@hacker.com');
  });

  it('escapes HTML to prevent XSS in email bodies', () => {
    const unsafeText = '<script>alert("hack")</script> & "quotes" \'apostrophes\'';
    const escaped = escapeHtml(unsafeText);
    expect(escaped).not.toContain('<script>');
    expect(escaped).toContain('&lt;script&gt;');
    expect(escaped).toContain('&amp;');
    expect(escaped).toContain('&quot;');
    expect(escaped).toContain('&#39;');
  });

  it('defaults official contact recipient to hello@crezonices.in', () => {
    const recipient = getContactRecipientEmail();
    expect(recipient).toBe('hello@crezonices.in');
  });

  it('returns unconfigured status when no email credentials exist in test environment', async () => {
    const result = await sendDispatchEmail({
      name: 'Test Visitor',
      email: 'visitor@example.com',
      subject: 'Test Subject',
      message: 'This is a test message body.',
      recipient: 'hello@crezonices.in',
    });

    expect(result.delivered).toBe(false);
    expect(result.unconfigured).toBe(true);
    expect(result.error).toContain('Email service credentials are not yet configured');
  });
});
