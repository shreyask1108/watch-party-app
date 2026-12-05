import { Link, useNavigate } from 'react-router';
import { StatusPill } from '../components/StatusPill';
import { useAuth } from '../store/auth';

export function AppHeader() {
  const { me, signOut } = useAuth();
  const navigate = useNavigate();
  return (
    <header className="app-header">
      <Link to="/" className="logo">Watch Party</Link>
      {me && (
        <div className="header-me">
          <span>{me.displayName}</span>
          {me.isSubscriber && <StatusPill tone="good">Subscriber</StatusPill>}
          <button
            type="button"
            className="link"
            onClick={() => {
              signOut();
              navigate('/login');
            }}
          >
            Log out
          </button>
        </div>
      )}
    </header>
  );
}
