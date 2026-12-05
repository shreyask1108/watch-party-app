import { useState, type FormEvent } from 'react';
import { useNavigate, useSearchParams } from 'react-router';
import { ApiError } from '../api/http';
import type { Session } from '../api/party';
import { useApi } from '../app/api';
import { PrimaryButton } from '../components/Buttons';
import { useAuth } from '../store/auth';

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
export const MAX_NAME = 40;

/**
 * Email login; a new account is asked for a name (005 §4, 003 §1). No
 * password: the identity service is mocked.
 */
export function LoginScreen() {
  const api = useApi();
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const { signIn, setMe } = useAuth();
  const [email, setEmail] = useState('');
  const [name, setName] = useState('');
  const [isNew, setIsNew] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const finish = async (session: Session) => {
    signIn(session);
    const me = await api.me();
    setMe(me);
    const next = params.get('next');
    navigate(me.role === 'ADMIN' ? '/admin' : next && next.startsWith('/') ? next : '/', { replace: true });
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    if (!EMAIL.test(email.trim())) {
      setError('Enter a valid email address.');
      return;
    }
    if (isNew && (name.trim().length === 0 || [...name.trim()].length > MAX_NAME)) {
      setError(`Enter a name of up to ${MAX_NAME} characters.`);
      return;
    }
    setBusy(true);
    try {
      if (isNew) {
        await finish(await api.register(email.trim(), name.trim()));
      } else {
        await finish(await api.login(email.trim()));
      }
    } catch (err) {
      if (!isNew && err instanceof ApiError && err.code === 'ACCOUNT_NOT_FOUND') {
        setIsNew(true);
      } else {
        setError('Something went wrong, try again.');
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <main className="center-page">
      <form className="card login-card" onSubmit={submit} noValidate>
        <h1>Watch Party</h1>
        <p className="lede">Watch together, in sync. No subscription needed to join a party.</p>
        <label className="field">
          <span>Email</span>
          <input
            type="email"
            autoComplete="email"
            value={email}
            onChange={(e) => {
              setEmail(e.target.value);
              setIsNew(false);
            }}
            required
          />
        </label>
        {isNew && (
          <div className="field">
            <label htmlFor="display-name">Your name</label>
            <input
              id="display-name"
              autoFocus
              autoComplete="name"
              maxLength={MAX_NAME * 2}
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="What friends will see"
              aria-describedby="display-name-hint"
            />
            <span id="display-name-hint" className="hint">New here? Pick the name others in the party will see.</span>
          </div>
        )}
        {error && <p className="field-error" role="alert">{error}</p>}
        <PrimaryButton type="submit" disabled={busy}>
          {isNew ? 'Create account and continue' : 'Continue'}
        </PrimaryButton>
        <p className="quiet">
          Hosting a party?{' '}
          <a href="#email" onClick={(e) => { e.preventDefault(); document.querySelector<HTMLInputElement>('input[type=email]')?.focus(); }}>
            Sign in as a subscriber
          </a>{' '}
          with the same form.
        </p>
      </form>
    </main>
  );
}
