/**
 * A notice shown above the next page, such as "Account connected", and the
 * message the sign-in screen shows after a failed sign-in. They outlive the
 * route that set them.
 */
import { createContext, useContext, useEffect, useState, type ReactNode } from 'react';
import { noticeText } from '../app/api';
import { recordError, requestDetails } from '../app/diagnostics';

interface Notices {
  notice: ReactNode;
  signInMessage: string;
  setNotice: (notice: ReactNode) => void;
}

const NoticeContext = createContext<Notices>({
  notice: null,
  signInMessage: '',
  setNotice: () => {},
});

export const useNotice = () => useContext(NoticeContext);

const CODE = /^[a-zA-Z0-9_.-]{1,80}$/;

export function NoticeProvider({ children }: { children: ReactNode }) {
  const [notice, setNotice] = useState<ReactNode>(null);
  const [signInMessage, setSignInMessage] = useState('');
  // A sign-in that came back with `?notice=`: recorded, shown, and removed from the address.
  useEffect(() => {
    const query = new URLSearchParams(location.search);
    const code = query.get('notice');
    if (!code) return;
    const reason = query.get('notice_reason') || code;
    const message = noticeText(code);
    const trace = query.get('notice_trace_id') || '';
    const status = Number(query.get('notice_status'));
    recordError({
      ...requestDetails('/auth/callback', 'CALLBACK', performance.now()),
      phase: 'Login callback',
      error: 'AuthError',
      message,
      reported_status:
        Number.isInteger(status) && status >= 400 && status <= 599 ? status : undefined,
      server_reason: CODE.test(reason) ? reason : 'login_failed',
      trace_id: /^[a-zA-Z0-9_.-]{1,256}$/.test(trace) ? trace : undefined,
    });
    history.replaceState({}, '', location.pathname);
    setSignInMessage(message);
  }, []);
  return (
    <NoticeContext.Provider value={{ notice, signInMessage, setNotice }}>
      {children}
    </NoticeContext.Provider>
  );
}
