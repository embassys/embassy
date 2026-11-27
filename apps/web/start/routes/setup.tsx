import { createFileRoute, redirect } from '@tanstack/react-router';
import {
  Field,
  follow,
  Form,
  PasswordField,
  send,
  SignInPage,
  signInQuery,
  value,
} from '../signin';

/** Open only while the server has no admin; the deploy secret proves who sets it up. */
export const Route = createFileRoute('/setup')({
  loader: async ({ context }) => {
    const info = await context.queryClient.fetchQuery(signInQuery);
    if (!info.setup) throw redirect({ href: '/app/login' });
    return info;
  },
  component: Setup,
});

function hostOf(url: string | null | undefined): string {
  try {
    return url ? new URL(url).host : '';
  } catch {
    return '';
  }
}

function Setup() {
  const info = Route.useLoaderData();
  return (
    <SignInPage
      card
      title="Set up your embassy"
      note="Shown only until the first admin exists. The deploy secret proves you run this server."
    >
      <Form
        label="Set up"
        submit="Create the admin account"
        onSubmit={async (form) => {
          const email = value(form, 'email');
          const password = value(form, 'password');
          await send(
            '/setup',
            {
              secret: value(form, 'secret'),
              publicUrl: value(form, 'publicUrl'),
              serverName: value(form, 'serverName'),
              name: value(form, 'name'),
              username: value(form, 'username'),
              email,
              password,
            },
            { quiet: true },
          );
          await follow(
            '/sign-in/email',
            { email, password, callbackURL: '/app/admin' },
            '/app/admin',
          );
        }}
      >
        <Field
          label="Deploy secret"
          name="secret"
          type="password"
          autoComplete="off"
          placeholder="The EMBASSY_SECRET you set"
          required
        />
        <Field
          label="This server’s address"
          name="publicUrl"
          type="url"
          defaultValue={info.public_url}
          required
        />
        <p className="note">Agents and Google use this address.</p>
        <Field
          label="Server name"
          name="serverName"
          defaultValue={hostOf(info.public_url)}
          maxLength={80}
          required
        />
        <p className="note">Shown in the header and on sign-in. Admins can change it later.</p>
        <Field label="Your name" name="name" autoComplete="name" required />
        <Field
          label="Username"
          name="username"
          autoComplete="off"
          autoCapitalize="none"
          pattern="[a-z0-9_]{3,30}"
          placeholder="ada"
          required
        />
        <p className="note">How people find you. It can’t be changed later.</p>
        <Field label="Email" name="email" type="email" autoComplete="username" required />
        <PasswordField isNew />
      </Form>
    </SignInPage>
  );
}
