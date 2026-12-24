import type { AuthSession } from '../../worker/src/protocol';

// A server stamps a login's expiry with its own clock, and this computer's clock
// can be hours off. What is kept is the expiry by this computer's clock, worked
// out from the seconds the server says are left, so later checks compare like
// with like. Older servers send no remaining seconds and are taken as before.
const CLOCK_SLACK_S = 60;

/** A session as the server just sent it, with its expiry by this clock. */
export function receivedSession(session: AuthSession): AuthSession {
  const left = session.expires_in;
  return typeof left === 'number' && Number.isFinite(left)
    ? { ...session, expires_at: Math.floor(Date.now() / 1000) + left }
    : session;
}

/** Milliseconds a kept session is still good for. */
export function sessionTimeLeft(session: AuthSession): number {
  const left = session.expires_at * 1000 - Date.now();
  // More than it was issued for: the clock was set back since. Treat it as used up.
  return typeof session.expires_in === 'number' && left > (session.expires_in + CLOCK_SLACK_S) * 1000 ? 0 : left;
}
