import '@ui-sdk/core/web.css';
import './style.css';

import { Button } from '@ui-sdk/react/button';
import { Field, FieldDescription, FieldError, FieldLabel } from '@ui-sdk/react/field';
import { PasswordInput, PasswordInputControl, PasswordInputToggle } from '@ui-sdk/react/password-input';
import { type FormEvent, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';

import { Board } from './app.tsx';
import { type Connection, connectToBoard, connectToHost, inHost } from './connection.ts';

// The token stays with this tab only, and is gone when the tab closes.
const TOKEN_KEY = 'board.token';

function Page() {
  const hosted = inHost();
  const [connection, setConnection] = useState<Connection | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const open = async (token: string) => {
    setBusy(true);
    try {
      const next = await connectToBoard(token);
      await next.call('whoami');
      sessionStorage.setItem(TOKEN_KEY, token);
      setProblem(null);
      setConnection(next);
    } catch {
      sessionStorage.removeItem(TOKEN_KEY);
      setProblem('The board did not take that token.');
    } finally {
      setBusy(false);
    }
  };

  useEffect(() => {
    if (hosted) {
      connectToHost()
        .then(setConnection)
        .catch((error: Error) => setProblem(error.message));
      return;
    }
    const saved = sessionStorage.getItem(TOKEN_KEY);
    if (saved) void open(saved);
  }, []);

  if (connection) {
    const signOut = hosted
      ? undefined
      : () => {
          sessionStorage.removeItem(TOKEN_KEY);
          setConnection(null);
        };
    return <Board connection={connection} onSignOut={signOut} />;
  }

  if (hosted) return <p className="empty">{problem ?? 'Connecting…'}</p>;

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const token = String(new FormData(event.currentTarget).get('token') ?? '').trim();
    if (token) void open(token);
  };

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
