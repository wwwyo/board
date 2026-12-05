import '@ui-sdk/core/web.css';
import './style.css';

import { Button } from '@ui-sdk/react/button';
import { Field, FieldDescription, FieldError, FieldLabel } from '@ui-sdk/react/field';
import { PasswordInput, PasswordInputControl, PasswordInputToggle } from '@ui-sdk/react/password-input';
import { type FormEvent, useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';

import { Board } from './app.tsx';
import { type Connection, connectToBoard, connectToHost, inHost, TokenRefused } from './connection.ts';
import { browserStores, forgetToken, rememberedToken, rememberToken, tokenForgotten } from './token.ts';

const stores = browserStores();

/** How long the page waits before trying a remembered token again while the board does not answer. */
const RETRY_MS = 3_000;

function Page() {
  const hosted = inHost();
  const [connection, setConnection] = useState<Connection | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [waiting, setWaiting] = useState(false);
  // Which attempt to open the board is current. Signing out or dropping a token moves it on, so an attempt or a
  // connection from before can no longer remember a token, install itself or sign the page out.
  const attempt = useRef(0);

  /** Forgets the token and anything still opening with it; the page goes back to the token field. */
  const signOut = () => {
    attempt.current += 1;
    forgetToken(stores);
    setConnection(null);
    setWaiting(false);
    setBusy(false);
  };

  /** Back to the token field, with the remembered token gone, once the board stops taking it. */
  const refused = () => {
    signOut();
    setProblem('The board no longer takes that token. Paste a current one.');
  };

  /** The connection, watched: a refused token anywhere on the page signs it out. */
  const watched = (inner: Connection, mine: number): Connection => {
    const guard = async <T,>(work: () => Promise<T>): Promise<T> => {
      try {
        return await work();
      } catch (error) {
        if (error instanceof TokenRefused && mine === attempt.current) refused();
        throw error;
      }
    };
    return {
      call: (name, args) => guard(() => inner.call(name, args)),
      read: (uri) => guard(() => inner.read(uri)),
      pollMs: inner.pollMs,
    };
  };

  const open = async (token: string, remembered: boolean) => {
    const mine = ++attempt.current;
    setBusy(true);
    try {
      const next = await connectToBoard(token);
      await next.call('whoami');
      if (mine !== attempt.current) return;
      rememberToken(stores, token);
      setProblem(null);
      setWaiting(false);
      setConnection(watched(next, mine));
    } catch (error) {
      if (mine !== attempt.current) return;
      if (error instanceof TokenRefused) {
        forgetToken(stores);
        setWaiting(false);
        setProblem(
          remembered
            ? 'The board no longer takes the token this page kept. Paste a current one.'
            : 'The board did not take that token.',
        );
      } else if (remembered) {
        // The board is not answering yet; the token is still good as far as anyone knows, so keep it and try again.
        setWaiting(true);
      } else {
        setProblem('The board did not answer. Is it running?');
      }
    } finally {
      if (mine === attempt.current) setBusy(false);
    }
  };

  useEffect(() => {
    if (hosted) {
      connectToHost()
        .then(setConnection)
        .catch((error: Error) => setProblem(error.message));
      return;
    }
    const saved = rememberedToken(stores);
    if (saved) {
      setWaiting(true);
      void open(saved, true);
    }
    // Signing out in one tab signs out the others.
    const onStorage = (event: StorageEvent) => {
      if (tokenForgotten(event)) signOut();
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, []);

  useEffect(() => {
    if (!waiting || busy || connection) return;
    const timer = setTimeout(() => {
      const saved = rememberedToken(stores);
      if (saved) void open(saved, true);
      else setWaiting(false);
    }, RETRY_MS);
    return () => clearTimeout(timer);
  }, [waiting, busy, connection]);

  if (connection) return <Board connection={connection} onSignOut={hosted ? undefined : signOut} />;

  if (hosted) return <p className="empty">{problem ?? 'Connecting…'}</p>;

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const token = String(new FormData(event.currentTarget).get('token') ?? '').trim();
    if (token) void open(token, false);
  };

  if (waiting) {
    return (
      <main className="sign-in">
        <p className="empty">Waiting for the board to answer…</p>
        <Button className="quiet" onClick={signOut}>
          Use another token
        </Button>
      </main>
    );
  }

  return (
    <main className="sign-in">
      <h1>board</h1>
      <form onSubmit={submit}>
        <Field name="token" invalid={problem !== null}>
          <FieldLabel>Writer token</FieldLabel>
          <PasswordInput required>
            <PasswordInputControl />
            <PasswordInputToggle aria-label="Show token" />
          </PasswordInput>
          <FieldDescription>
            The token <code>board writer add</code> printed. The board shows what this writer may see.
          </FieldDescription>
          <FieldError>{problem}</FieldError>
        </Field>
        <Button type="submit" disabled={busy}>
          Open the board
        </Button>
      </form>
    </main>
  );
}

const root = document.getElementById('root');
if (root) createRoot(root).render(<Page />);
