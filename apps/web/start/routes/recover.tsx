import { createFileRoute } from '@tanstack/react-router';
import { EmailField, Form, PasswordField, send, SignInPage, value } from '../signin';

/** An admin who forgot their password proves they run the server with its deploy secret. */
export const Route = createFileRoute('/recover')({
  component: Recover,
});

function Recover() {
  return (
    <SignInPage
      title="Recover an admin account"
      note="For the person who runs this server: the deploy secret proves it, and you choose a new password next."
      below={
        <p className="gate-below">
          <a className="lnk" href="/app/login">
            Back to sign in
          </a>
        </p>
      }
    >
      <Form
        label="Recover"
        submit="Continue"
        onSubmit={async (form) => {
          const done = await send<{ url: string }>(
            '/recover',
            { secret: value(form, 'secret'), email: value(form, 'email') },
            { quiet: true },
          );
          location.assign(done.url);
        }}
      >
        <PasswordField label="Deploy secret" name="secret" autoComplete="off" />
        <EmailField label="Admin’s email" />
      </Form>
    </SignInPage>
  );
}
