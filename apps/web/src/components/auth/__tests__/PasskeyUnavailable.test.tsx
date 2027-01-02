import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import PasskeyPanel from '../PasskeyPanel';

const mocks = vi.hoisted(() => ({
  challenge: vi.fn(),
  register: vi.fn(),
  authenticate: vi.fn(),
  persist: vi.fn(),
  create: vi.fn(),
  get: vi.fn(),
}));
vi.mock('@tanstack/react-query', () => ({
  useQueryClient: () => ({ setQueryData: vi.fn() }),
}));
vi.mock('@/lib/api', () => ({
  apiClient: {
    passkeyChallenge: mocks.challenge,
    passkeyRegister: mocks.register,
    passkeyAuth: mocks.authenticate,
  },
}));
vi.mock('@/utils/auth-session', () => ({
  persistAuthSession: mocks.persist,
}));

describe('passkey temporarily unavailable', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    Object.defineProperty(window, 'PublicKeyCredential', {
      value: class {},
      writable: true,
      configurable: true,
    });
    Object.defineProperty(navigator, 'credentials', {
      value: { create: mocks.create, get: mocks.get },
      writable: true,
      configurable: true,
    });
  });

  it.each([/register passkey/i, /authenticate/i])(
    'stops %s gracefully on an unavailable challenge without invoking the authenticator',
    async (action) => {
      const onSuccess = vi.fn();
      const onError = vi.fn();
      const detail = 'Passkey authentication is temporarily unavailable. Use another sign-in method.';
      mocks.challenge.mockRejectedValueOnce(Object.assign(new Error('HTTP 503'), {
        status: 503,
        responseData: { detail },
      }));
      render(<PasskeyPanel email="fixture@example.com" onSuccess={onSuccess} onError={onError} />);

      const button = screen.getByRole('button', { name: action });
      fireEvent.click(button);
      await waitFor(() => expect(onError).toHaveBeenCalledWith(detail));
      expect(button).not.toBeDisabled();
      expect(mocks.create).not.toHaveBeenCalled();
      expect(mocks.get).not.toHaveBeenCalled();
      expect(mocks.register).not.toHaveBeenCalled();
      expect(mocks.authenticate).not.toHaveBeenCalled();
      expect(mocks.persist).not.toHaveBeenCalled();
      expect(onSuccess).not.toHaveBeenCalled();
    },
  );
});
