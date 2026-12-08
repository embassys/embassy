import { useQuery } from '@tanstack/react-query';
import { useSearch } from '../../app/router';
import { Loading } from '../../app/ui/bits';
import { authSend, Form, Message, PasswordField, SignInPage, signInQuery, value } from '../signin';

/** Where a reset link lands, with its token, or with an error once it expired. */

export function ResetPasswordPage() {
  const { data: info } = useQuery(signInQuery);
  const search = useSearch();
  if (!info) return <Loading label="Loading…" />;
  const token = search.error ? '' : (search.token ?? '');
  if (!token)
    return (
      <Message
        title="This link has expired"
        text={
          info.email_codes
            ? 'Password links work once. Reset it with a code by email instead.'
            : 'Password links work once. Ask your admin for a new one.'
        }
      >
        {/* No dead end (D194): with codes by email, the reset is the person's own. */}
        {info.email_codes && (
          <a className="b primary" href="/app/login?step=forgot">
            Reset with an email code
          </a>
        )}
        <a className="b" href="/app/login">
          Back to sign in
        </a>
      </Message>
    );
  return (
    <SignInPage
      title="Choose a new password"
      note="This signs you out everywhere else, your assistants too."
    >
      <Form
        label="New password"
        submit="Save password"
        onSubmit={async (form) => {
          await authSend('/reset-password', { token, newPassword: value(form, 'password') });
          location.assign(
            '/app/login?notice=' + encodeURIComponent('Password saved. Sign in with it.'),
          );
        }}
      >
        <PasswordField label="New password" isNew autoFocus />
      </Form>
    </SignInPage>
  );
}
