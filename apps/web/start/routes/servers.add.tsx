import { createFileRoute } from '@tanstack/react-router';
import { addServer, signInPath } from '../../app/servers';
import { Field, Form, SignInPage, value } from '../signin';

/**
 * Add a server (D152): another Embassy server's address. This server only
 * notes it, so the next page may call it; signing in happens on that
 * server's own pages.
 */
export const Route = createFileRoute('/servers/add')({ component: AddServer });

function AddServer() {
  return (
    <SignInPage
      title="Use another server"
      note="Your organisation’s Embassy server: its address. You sign in on its own page, and only your browser keeps that sign-in."
    >
      <Form
        label="Use another server"
        submit="Continue"
        onSubmit={async (form) => {
          const { servers } = await addServer(value(form, 'address'));
          // A new page, so its Content Security Policy lets it call that server.
          location.assign(signInPath(servers[0]!));
        }}
      >
        <Field
          label="Server address"
          name="address"
          type="text"
          inputMode="url"
          spellCheck={false}
          autoCapitalize="none"
          autoComplete="url"
          placeholder="embassy.example.com"
          required
        />
      </Form>
      <a className="b" href="/app/home">
        Back
      </a>
    </SignInPage>
  );
}
