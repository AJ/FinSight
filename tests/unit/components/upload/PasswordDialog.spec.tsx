import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { PasswordDialog } from '@/components/upload/PasswordDialog';
import { PASSWORD_REASON } from '@/lib/parsers/documentExtraction';

const onSubmit = vi.fn();
const onOpenChange = vi.fn();

function renderDialog(overrides: {
  open?: boolean;
  reason?: number;
  error?: string;
} = {}) {
  return render(
    <PasswordDialog
      open={overrides.open ?? true}
      onOpenChange={onOpenChange}
      onSubmit={onSubmit}
      reason={overrides.reason}
      error={overrides.error}
    />,
  );
}

const passwordInput = () => screen.getByLabelText('Password') as HTMLInputElement;

describe('PasswordDialog', () => {
  beforeEach(() => {
    onSubmit.mockReset();
    onOpenChange.mockReset();
  });

  describe('open / closed', () => {
    it('renders nothing when closed', () => {
      renderDialog({ open: false });
      expect(screen.queryByText('Password Required')).toBeNull();
      expect(screen.queryByLabelText('Password')).toBeNull();
    });

    it('shows the first-run copy by default (NEED_PASSWORD)', () => {
      renderDialog({});
      expect(screen.getByText('Password Required')).toBeTruthy();
      expect(screen.getByText(/password protected/i)).toBeTruthy();
    });
  });

  describe('reason-driven copy', () => {
    it('switches to the incorrect-password copy on INCORRECT_PASSWORD', () => {
      renderDialog({ reason: PASSWORD_REASON.INCORRECT_PASSWORD });
      expect(screen.getByText('Incorrect Password')).toBeTruthy();
      expect(screen.getByText(/entered was incorrect/i)).toBeTruthy();
      // Negative: the first-run title must not also be present.
      expect(screen.queryByText('Password Required')).toBeNull();
    });

    it('shows the first-run copy on NEED_PASSWORD', () => {
      renderDialog({ reason: PASSWORD_REASON.NEED_PASSWORD });
      expect(screen.getByText('Password Required')).toBeTruthy();
      expect(screen.queryByText('Incorrect Password')).toBeNull();
    });
  });

  describe('submit', () => {
    it('submits the entered password', () => {
      renderDialog({});
      fireEvent.change(passwordInput(), { target: { value: 'secret123' } });
      fireEvent.click(screen.getByRole('button', { name: 'Unlock & Parse' }));
      expect(onSubmit).toHaveBeenCalledWith('secret123');
    });

    it('blocks submit when the password is only whitespace', () => {
      // The submit button is disabled for empty/whitespace, but a direct form submit
      // (e.g. browser autofill quirks) must still not fire onSubmit: handleSubmit
      // gates on password.trim().
      renderDialog({});
      // The form lives in Radix's portal (document.body), not the render root.
      const form = document.querySelector('form')!;
      fireEvent.change(passwordInput(), { target: { value: '    ' } });
      fireEvent.submit(form);
      expect(onSubmit).not.toHaveBeenCalled();
    });

    it.each(['Cancel', 'Escape', 'Close'])('%s dismisses without submitting a password', action => {
      renderDialog({});
      if (action === 'Escape') fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
      else fireEvent.click(screen.getByRole('button', { name: action }));
      expect(onOpenChange).toHaveBeenCalledExactlyOnceWith(false);
      expect(onSubmit).not.toHaveBeenCalled();
    });
  });

  describe('show / hide password', () => {
    it('toggles the input type and the accessible label', () => {
      renderDialog({});
      const input = passwordInput();
      expect(input.type).toBe('password');

      // Initially "Show password".
      fireEvent.click(screen.getByRole('button', { name: /show password/i }));
      expect(input.type).toBe('text');
      expect(screen.getByRole('button', { name: /hide password/i })).toBeTruthy();

      // Toggle back.
      fireEvent.click(screen.getByRole('button', { name: /hide password/i }));
      expect(input.type).toBe('password');
      expect(screen.getByRole('button', { name: /show password/i })).toBeTruthy();
    });
  });

  describe('error display', () => {
    it('renders the error message', () => {
      renderDialog({ error: 'That password did not work.' });
      expect(screen.getByText('That password did not work.')).toBeTruthy();
    });

    it('renders no error element when none is passed', () => {
      renderDialog({});
      // The error slot is conditional; nothing destructive should render.
      expect(screen.queryByText('That password did not work.')).toBeNull();
    });
  });

  describe('reason change while open resets the typed password', () => {
    it('remounts the form (key change) and clears the field on INCORRECT_PASSWORD', () => {
      // Also reset if a parent changes the reason without closing the dialog.
      const { rerender } = renderDialog({ reason: PASSWORD_REASON.NEED_PASSWORD });
      fireEvent.change(passwordInput(), { target: { value: 'wrong-old-entry' } });
      expect(passwordInput().value).toBe('wrong-old-entry');

      rerender(
        <PasswordDialog
          open
          onOpenChange={() => {}}
          onSubmit={onSubmit}
          reason={PASSWORD_REASON.INCORRECT_PASSWORD}
        />,
      );

      expect(passwordInput().value).toBe('');
    });
  });
});
