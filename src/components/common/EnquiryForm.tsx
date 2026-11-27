import { useState, type FormEvent } from 'react';
import { AlertCircle, CheckCircle2, Loader2, Send } from 'lucide-react';
import { services } from '../../data/content';
import { getApiUrl } from '../../lib/api';

type Mode = 'service' | 'contact';

export function EnquiryForm({ mode }: { mode: Mode }) {
  const [statusMessage, setStatusMessage] = useState<{ type: 'success' | 'error'; text: string } | null>(null);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [submitting, setSubmitting] = useState(false);
  const service = mode === 'service';

  async function handleSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const data = new FormData(e.currentTarget);
    const formElement = e.currentTarget;

    const name = String(data.get('name') || '').trim();
    const email = String(data.get('email') || '').trim();
    const subject = String(data.get('subject') || '').trim();
    const description = String(data.get('description') || '').trim();
    const budget = String(data.get('budget') || '').trim();
    const honeypot = String(data.get('_hp') || '').trim();

    if (honeypot) {
      // Bot detected, silently drop and pretend completed
      formElement.reset();
      return;
    }

    const next: Record<string, string> = {};
    if (!name) next.name = 'Please enter your name.';
    if (!/^[^\s@\r\n]+@[^\s@\r\n]+\.[^\s@\r\n]+$/.test(email)) next.email = 'Enter a valid email address.';
    if (!subject) next.subject = service ? 'Please select a service category.' : 'Please enter a subject.';
    if (!description) next.description = 'Please tell us a little about your enquiry.';

    setErrors(next);
    if (Object.keys(next).length > 0) return;

    setSubmitting(true);
    setStatusMessage(null);

    try {
      const res = await fetch(getApiUrl('/api/email/send'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name,
          email,
          subject: service ? `Service Request: ${subject}` : subject,
          serviceNeeded: subject,
          budgetRange: budget || undefined,
          message: description,
        }),
      });

      const contentType = res.headers.get('content-type') || '';
      if (contentType.includes('application/json')) {
        const result = await res.json();
        if (res.ok && result.success && result.emailSent) {
          setStatusMessage({
            type: 'success',
            text: result.message || "Your message has been sent successfully. We'll get back to you soon.",
          });
          formElement.reset();
          setErrors({});
        } else {
          setStatusMessage({
            type: 'error',
            text:
              result.error ||
              'Unable to complete email transmission. Please try again or reach our team directly at hello@crezonices.in.',
          });
        }
      } else {
        const errorText = await res.text().catch(() => '');
        setStatusMessage({
          type: 'error',
          text:
            errorText ||
            'The mail gateway returned an invalid response. Please try again or contact hello@crezonices.in.',
        });
      }
    } catch {
      setStatusMessage({
        type: 'error',
        text:
          'Unable to reach the electronic transmission service. Please check your network connection or contact us directly at hello@crezonices.in.',
      });
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <form className="enquiry-form" onSubmit={handleSubmit} noValidate>
      {/* Bot honeypot field */}
      <input type="text" name="_hp" style={{ display: 'none' }} tabIndex={-1} autoComplete="off" />

      <div className="form-grid">
        <Field label="Full name *" name="name" error={errors.name} placeholder="Your name" disabled={submitting} />
        <Field
          label="Email address *"
          name="email"
          type="email"
          error={errors.email}
          placeholder="you@company.com"
          disabled={submitting}
        />

        {service ? (
          <label>
            Selected Service Category *
            <select name="subject" defaultValue="" disabled={submitting}>
              <option value="" disabled>
                Select a service
              </option>
              {services.map((s) => (
                <option key={s.id} value={s.title}>
                  {s.title}
                </option>
              ))}
            </select>
            {errors.subject && <small className="error-hint">{errors.subject}</small>}
          </label>
        ) : (
          <Field
            label="Subject *"
            name="subject"
            error={errors.subject}
            placeholder="e.g. Partnership Opportunity"
            disabled={submitting}
          />
        )}

        {service && (
          <Field
            label="Project Budget (Optional)"
            name="budget"
            placeholder="e.g. $5,000 – $15,000"
            disabled={submitting}
          />
        )}
      </div>

      <label>
        {service ? 'Project Requirements & Objectives *' : 'Message Payload *'}
        <textarea
          name="description"
          rows={5}
          placeholder="Please describe your architecture, timeline, and technical objectives..."
          disabled={submitting}
        />
        {errors.description && <small className="error-hint">{errors.description}</small>}
      </label>

      <button
        className="button"
        type="submit"
        disabled={submitting}
        aria-label="Submit Electronic Inquiry / Prepare email draft"
      >
        {submitting ? (
          <>
            <Loader2 size={15} className="animate-spin" /> Transmitting Message…
          </>
        ) : (
          <>
            <Send size={15} /> {service ? 'Submit Service Request' : 'Send Message'}
          </>
        )}
      </button>

      {statusMessage && (
        <div className={`form-feedback-pill ${statusMessage.type}`} role="alert">
          {statusMessage.type === 'success' ? <CheckCircle2 size={16} /> : <AlertCircle size={16} />}
          <span>{statusMessage.text}</span>
        </div>
      )}
    </form>
  );
}

function Field({
  label,
  name,
  type = 'text',
  error,
  placeholder,
  disabled = false,
}: {
  label: string;
  name: string;
  type?: string;
  error?: string;
  placeholder?: string;
  disabled?: boolean;
}) {
  return (
    <label>
      {label}
      <input name={name} type={type} placeholder={placeholder} disabled={disabled} />
      {error && <small className="error-hint">{error}</small>}
    </label>
  );
}
