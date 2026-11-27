import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { EnquiryForm } from '../components/common/EnquiryForm';

describe('Enquiry & Contact Form Validation', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('renders form fields with accessible labels', () => {
    render(<EnquiryForm mode="contact" />);
    expect(screen.getByLabelText(/Full name/i)).toBeDefined();
    expect(screen.getByLabelText(/Email address/i)).toBeDefined();
    expect(screen.getByLabelText(/Subject/i)).toBeDefined();
    expect(screen.getByLabelText(/Message/i)).toBeDefined();
  });

  it('displays validation errors when submitting empty form', () => {
    render(<EnquiryForm mode="contact" />);
    const submitBtn = screen.getByRole('button', { name: /Prepare email draft/i });

    fireEvent.click(submitBtn);

    expect(screen.getByText(/Please enter your name/i)).toBeDefined();
    expect(screen.getByText(/Enter a valid email address/i)).toBeDefined();
    expect(screen.getByText(/Please enter a subject/i)).toBeDefined();
    expect(screen.getByText(/Please tell us a little about your enquiry/i)).toBeDefined();
  });

  it('validates invalid email syntax', () => {
    render(<EnquiryForm mode="contact" />);

    const nameInput = screen.getByLabelText(/Full name/i);
    const emailInput = screen.getByLabelText(/Email address/i);
    const submitBtn = screen.getByRole('button', { name: /Prepare email draft/i });

    fireEvent.change(nameInput, { target: { value: 'Alex Tech' } });
    fireEvent.change(emailInput, { target: { value: 'invalid-email' } });
    fireEvent.click(submitBtn);

    expect(screen.getByText(/Enter a valid email address/i)).toBeDefined();
  });

  it('displays success confirmation on successful email delivery', async () => {
    global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      headers: { get: () => 'application/json' },
      json: async () => ({
        success: true,
        emailSent: true,
        message: "Your message has been sent successfully. We'll get back to you soon.",
      }),
    } as any);

    render(<EnquiryForm mode="contact" />);

    fireEvent.change(screen.getByLabelText(/Full name/i), { target: { value: 'Jane Doe' } });
    fireEvent.change(screen.getByLabelText(/Email address/i), { target: { value: 'jane@example.com' } });
    fireEvent.change(screen.getByLabelText(/Subject/i), { target: { value: 'Product Consultation' } });
    fireEvent.change(screen.getByLabelText(/Message/i), { target: { value: 'We need enterprise advisory.' } });

    fireEvent.click(screen.getByRole('button', { name: /Prepare email draft/i }));

    await waitFor(() => {
      expect(screen.getByText(/Your message has been sent successfully/i)).toBeDefined();
    });
  });

  it('displays error message when email delivery fails without clearing input', async () => {
    global.fetch = vi.fn().mockResolvedValue({
      ok: false,
      status: 503,
      headers: { get: () => 'application/json' },
      json: async () => ({
        success: false,
        emailSent: false,
        error: 'The message transmission service is pending provider configuration. Please reach our engineering desk directly at hello@crezonices.in.',
      }),
    } as any);

    render(<EnquiryForm mode="contact" />);

    const nameInput = screen.getByLabelText(/Full name/i) as HTMLInputElement;
    const msgInput = screen.getByLabelText(/Message/i) as HTMLTextAreaElement;

    fireEvent.change(nameInput, { target: { value: 'Jane Doe' } });
    fireEvent.change(screen.getByLabelText(/Email address/i), { target: { value: 'jane@example.com' } });
    fireEvent.change(screen.getByLabelText(/Subject/i), { target: { value: 'Partnership Inquiry' } });
    fireEvent.change(msgInput, { target: { value: 'We would like to partner on AI architecture.' } });

    fireEvent.click(screen.getByRole('button', { name: /Prepare email draft/i }));

    await waitFor(() => {
      expect(screen.getByText(/pending provider configuration/i)).toBeDefined();
    });

    // Form inputs must not be wiped out on failure
    expect(nameInput.value).toBe('Jane Doe');
    expect(msgInput.value).toBe('We would like to partner on AI architecture.');
  });
});
