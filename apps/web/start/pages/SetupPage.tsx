import { useQuery } from '@tanstack/react-query';
import { useEffect } from 'react';
import { Loading } from '../../app/ui/bits';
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
function hostOf(url: string | null | undefined): string {
  try {
    return url ? new URL(url).host : '';
  } catch {
    return '';
  }
}

export function SetupPage() {
  const { data: info } = useQuery(signInQuery);
  useEffect(() => {
    if (info && !info.setup) location.replace('/app/login');
  }, [info]);
  if (!info || !info.setup) return <Loading label="Loading…" />;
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
