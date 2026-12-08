import type { Invite } from '@embassys/contracts';
import { useQuery } from '@tanstack/react-query';
import { Loading } from '../../app/ui/bits';
import { useState } from 'react';
import { APIError } from '../../app/api';
import {
  Field,
  follow,
  Form,
  Message,
  Or,
  PasswordField,
  ProviderButton,
  SocialButtons,
  read,
  send,
  SignInPage,
  value,
  WaitingToJoin,
} from '../signin';

/** An invitation's link: create the account it names, then sign in. */
export function InvitePage({ token }: { token: string }) {
  const { data, isLoading } = useQuery<{ invite?: Invite; notFound?: boolean }>({
    queryKey: ['invite', token],
    queryFn: async () => {
      try {
        const invite = await read<Invite>(`/app/api/invites/${encodeURIComponent(token)}`, {
          quiet: true,
          expected: [404],
        });
        return { invite };
      } catch (failure) {
        if (failure instanceof APIError && failure.status === 404) return { notFound: true };
        throw failure;
      }
    },
  });
  if (isLoading || !data) return <Loading label="Loading…" />;
  if (data.notFound || !data.invite)
    return (
      <Message
        title="Invitation not valid"
        text="This invitation has expired or was used already. Ask for a new one."
      />
    );
  return <AcceptInner invite={data.invite} token={token} />;
}

function AcceptInner({ invite, token }: { invite: Invite; token: string }) {
  const from = invite.invited_by ? `${invite.invited_by} invited you` : 'You are invited';
  const password = invite.password !== false;
  // The owner approves each new person on central's portal (D146): the account is made, and waits.
  const [waiting, setWaiting] = useState(false);
  if (waiting) return <WaitingToJoin server={invite.server_name} back="/app/login" />;
  return (
    <SignInPage
      title={`Join ${invite.server_name}`}
      note={`${from} to create an account as ${invite.email}.`}
    >
      {(invite.oidc || invite.providers?.length) && (
        <>
          <div className="gate-stack">
            {invite.oidc && (
              <ProviderButton
                label={invite.oidc.label}
                next="/app/home"
                errorPage="/app/login"
                hints={{ screen_hint: 'sign-up' }}
                loginHint={invite.email}
                primary={!password}
              />
            )}
            {invite.providers?.length ? (
              <SocialButtons
                providers={invite.providers}
                next="/app/home"
                errorPage="/app/login"
                loginHint={invite.email}
              />
            ) : null}
          </div>
          <p className="gate-note gate-use">{`Use ${invite.email} there.`}</p>
          {password && <Or />}
        </>
      )}
      {password && (
        <Form
          label="Create account"
          submit="Create account"
          onSubmit={async (form) => {
            const password = value(form, 'password');
            const done = await send<{ email: string; approval?: 'pending' }>(
              '/v1/invites/accept',
              { token, name: value(form, 'name'), password },
              { quiet: true },
            );
            if (done.approval === 'pending') {
              setWaiting(true);
              return;
            }
            await follow(
              '/sign-in/email',
              { email: done.email, password, callbackURL: '/app/home' },
              '/app/home',
            );
          }}
        >
          <Field label="Your name" name="name" autoComplete="name" required />
          <PasswordField label="Choose a password" isNew />
        </Form>
      )}
    </SignInPage>
  );
}
