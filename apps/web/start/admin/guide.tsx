/**
 * A connector's setup guide in the app (D40): once for the whole server, the
 * admin follows each step in the provider's own console, pastes what the
 * guide's fields ask for (Google's client; D109), then checks it with their
 * own account. The steps are rows that open with the exact page, values to copy and a
 * screenshot. The project and the ticked steps stay in the admin's browser.
 */
import type { GuideData, GuideStep } from '@embassys/contracts';
import { useQuery } from '@tanstack/react-query';
import { useEffect, useState, type FormEvent } from 'react';
import { APIError } from '../../app/api';
import { useAction } from '../../app/data';
import { Link } from '../../app/router';
import { FormError, Loading, Notice } from '../../app/ui/bits';
import { Icon } from '../../app/ui/icons';
import type { Load } from '../context';
import { read, send } from '../signin';
import { Copyable, useAdminAction } from './shared';

export const guideQuery = (connector: string): Load<GuideData> => ({
  queryKey: ['admin', 'guide', connector],
  queryFn: () => read<GuideData>(`/v1/admin/connectors/${encodeURIComponent(connector)}`),
});

/** What a connect or a check said, from the address it came back to. */
export interface GuideSearch {
  /** Not `notice`, which the app reads as a failed sign-in's code. */
  connected?: string;
  error?: string;
  redo?: string;
}

interface Progress {
  project?: string;
  done?: Record<string, boolean>;
}

/** The admin's progress in this browser; nothing when the browser keeps nothing. */
function useProgress(connector: string) {
  const key = `embassy-setup-${connector.replace(/[^a-z0-9-]/g, '')}`;
  const [progress, setProgress] = useState<Progress>({});
  useEffect(() => {
    try {
      setProgress(JSON.parse(localStorage.getItem(key) || '{}') as Progress);
    } catch {
      // Private windows and blocked storage start empty.
    }
  }, [key]);
  const update = (change: Progress) =>
    setProgress((current) => {
      const next = { ...current, ...change };
      try {
        localStorage.setItem(key, JSON.stringify(next));
      } catch {
        // Kept for this visit only.
      }
      return next;
    });
  return [progress, update] as const;
}

/** `Client`, `API key`: the form's name. */
const capital = (noun: string) => noun.charAt(0).toUpperCase() + noun.slice(1);

const letters = 'abcdefghijklmnopqrstuvwxyz0123456789';
const randomId = () =>
  Array.from(crypto.getRandomValues(new Uint8Array(6)), (n) => letters[n % letters.length]).join(
    '',
  );

export function GuidePage({ connector, search }: { connector: string; search: GuideSearch }) {
  const { data, error } = useQuery(guideQuery(connector));
  if (error) return <Notice tone="error">{error.message}</Notice>;
  if (!data) return <Loading />;
  return <Guide data={data} search={search} />;
}

function Guide({ data, search }: { data: GuideData; search: GuideSearch }) {
  const [progress, remember] = useProgress(data.connector.id);
  const [typed, setTyped] = useState<string>();
  const [open, setOpen] = useState<string | undefined>(search.redo);
  const [redo, setRedo] = useState<string | undefined>(search.redo);
  const name = data.connector.displayName;
  const id = encodeURIComponent(data.connector.id);
  // The saved project wins; otherwise the one typed here earlier, then the suggestion.
  const remembered = data.project && !data.project.saved ? progress.project : undefined;
  const project = typed ?? remembered ?? data.project?.value ?? '';
  const valid = !data.project || new RegExp(`^(?:${data.project.pattern})$`).test(project);
  const fill = (text: string) => (valid ? text.split('{project}').join(project) : text);
  const setProject = (value: string) => {
    setTyped(value);
    remember({ project: value });
  };
  // A refusal can name the step to redo, which opens.
  const failed = (failure: unknown) => {
    if (failure instanceof APIError && typeof failure.server.redo === 'string') {
      setRedo(failure.server.redo);
      setOpen(failure.server.redo);
    }
  };
  const save = useAdminAction({ then: () => setRedo(undefined), onError: failed });
  const check = useAdminAction({ onError: failed });
  // The provider's sign-in opens in this tab and comes back here.
  const connect = useAction(async () => {
    const { authorization_url: url } = await send<{ authorization_url?: string }>(
      `/v1/connections/${id}/start`,
      { return: 'setup' },
    );
    if (!url?.startsWith('https://'))
      throw new Error(`${name} did not answer with a sign-in page. Reload and try again.`);
    location.assign(url);
  });
  const saved = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = event.currentTarget;
    const value = (key: string) => {
      const input = form.elements.namedItem(key);
      return input instanceof HTMLInputElement ? input : null;
    };
    void save.run(`/v1/admin/connectors/${id}`, {
      ...Object.fromEntries(
        data.fields.map((field) => [field.name, value(field.name)?.value ?? '']),
      ),
      project: valid ? project : '',
    });
  };
  return (
    <div className="narrow wide accounts">
      <Link className="back-lnk" to="/app/admin/services">
        <Icon name="back" />
        Services
      </Link>
      <header className="vh vh-plain">
        <div>
          <h1>
            <span className="tt">Set up {name}</span>
          </h1>
          {data.intro.map((line) => (
            <p className="lede-line" key={line}>
              {line}
            </p>
          ))}
        </div>
      </header>
      {search.connected && <Notice tone="info">{search.connected}</Notice>}
      {search.error && <Notice tone="error">{search.error}</Notice>}
      {data.project && (
        <form
          className="pane form account"
          aria-label="Project"
          onSubmit={(event) => event.preventDefault()}
        >
          <label className="fld">
            <span>{data.project.label}</span>
            <input
              name="project"
              value={project}
              pattern={data.project.pattern}
              autoComplete="off"
              spellCheck={false}
              onChange={(event) => setProject(event.target.value.trim())}
            />
          </label>
          <p className="note">
            A new ID is suggested for a new project. Every link below opens in this project.
          </p>
          <div className="acts-row">
            <button
              type="button"
              className="b sm"
              onClick={() => setProject(data.project!.suggestion.replace('{random}', randomId()))}
            >
              New ID
            </button>
          </div>
        </form>
      )}
      <section className="ygroup" aria-labelledby="g-steps">
        <div className="gh">
          <h2 id="g-steps">Steps in {name}’s console</h2>
        </div>
        <p className="gnote">
          Each step opens the exact page, with values to copy and a screenshot.
        </p>
        <div className="slist">
          {data.steps.map((step, index) => (
            <Step
              key={step.id}
              step={step}
              number={index + 1}
              name={name}
              open={open === step.id}
              redo={redo === step.id}
              done={Boolean(progress.done?.[step.id])}
              fill={fill}
              onOpen={() => setOpen(open === step.id ? undefined : step.id)}
              onDone={(done) => remember({ done: { ...progress.done, [step.id]: done } })}
            />
          ))}
        </div>
      </section>
      <section className="ygroup" id="client" aria-labelledby="g-client">
        <div className="gh">
          <h2 id="g-client">Paste the {data.noun} here</h2>
        </div>
        <form className="pane form account" aria-label={capital(data.noun)} onSubmit={saved}>
          {data.fields.map((field) =>
            field.secret ? (
              <label className="fld" key={field.name}>
                <span>{field.label}</span>
                <input
                  name={field.name}
                  type="password"
                  autoComplete="off"
                  required={!data.saved}
                  placeholder={data.saved ? 'Leave empty to keep the saved one' : ''}
                />
              </label>
            ) : (
              <label className="fld" key={field.name}>
                <span>{field.label}</span>
                <input
                  name={field.name}
                  required
                  autoComplete="off"
                  spellCheck={false}
                  defaultValue={field.value ?? ''}
                />
              </label>
            ),
          )}
          <FormError error={save.error} />
          <div className="acts-row">
            <button type="submit" className="b primary" disabled={save.busy}>
              Save
            </button>
          </div>
        </form>
      </section>
      {data.saved && (
        <section className="ygroup" id="check" aria-labelledby="g-check">
          <div className="gh">
            <h2 id="g-check">Check it with your own account</h2>
          </div>
          <Notice tone="info">
            {data.connected
              ? `Your ${name} account is connected. Check that it answers; the check reads your data once and shows in your activity.`
              : `Connect your own ${name} account. ${name} shows the screens people will see, then sends you back here.`}
          </Notice>
          <FormError error={connect.error || check.error} />
          <div className="acts-row">
            {/* The provider's sign-in opens in this tab and comes back here. A form
                can't go there: the app's CSP allows forms only to this server. */}
            <button
              type="button"
              className={data.connected ? 'b' : 'b primary'}
              disabled={connect.busy}
              onClick={() => void connect.run()}
            >
              {data.connected ? 'Connect another account' : `Connect ${name}`}
            </button>
            {data.check && data.connected > 0 && (
              <button
                type="button"
                className="b primary"
                disabled={check.busy}
                onClick={() => void check.run(`/v1/admin/connectors/${id}/check`)}
              >
                Check the connection
              </button>
            )}
          </div>
        </section>
      )}
      <section className="ygroup" aria-labelledby="g-after">
        <div className="gh">
          <h2 id="g-after">What people will see</h2>
        </div>
        {data.afterwards.map((line) => (
          <p className="note" key={line}>
            {line}
          </p>
        ))}
      </section>
    </div>
  );
}

function Step({
  step,
  number,
  name,
  open,
  redo,
  done,
  fill,
  onOpen,
  onDone,
}: {
  step: GuideStep;
  number: number;
  name: string;
  open: boolean;
  redo: boolean;
  done: boolean;
  fill: (text: string) => string;
  onOpen: () => void;
  onDone: (done: boolean) => void;
}) {
  const body = `step-${step.id}-body`;
  return (
    <>
      <article className="srow xrow acrow guide-row" id={`step-${step.id}`}>
        <span className="guide-num" aria-hidden="true">
          {number}
        </span>
        <div className="t">
          <div className="nm ac-name">
            <h3 className="ct">{step.title}</h3>
          </div>
          {(redo || done) && <span className="ac-line">{redo ? 'Redo this step' : 'Done'}</span>}
        </div>
        <span className="xf">
          <span className="ac-acts">
            <button
              type="button"
              className="lnk"
              aria-expanded={open}
              aria-controls={body}
              onClick={onOpen}
            >
              {open ? 'Close' : done ? 'Open again' : 'Open'}
            </button>
          </span>
        </span>
      </article>
      {open && (
        <div className="guide-step" id={body}>
          {redo && <Notice tone="error">Redo this step.</Notice>}
          {step.text.map((line) => (
            <p key={line}>{fill(line)}</p>
          ))}
          {step.command && (
            <div className="fld">
              <span>Command</span>
              <Copyable value={fill(step.command)} />
            </div>
          )}
          {step.copy.map((item) => (
            <div className="fld" key={item.label}>
              <span>{item.label}</span>
              <Copyable value={fill(item.value)} />
            </div>
          ))}
          {step.link && (
            <div className="acts-row">
              <a className="b primary" href={fill(step.link.url)} target="_blank" rel="noopener">
                {step.link.label}
              </a>
            </div>
          )}
          {step.picture && (
            <figure className="guide-shot">
              <img
                src={step.picture.url}
                width={step.picture.width}
                height={step.picture.height}
                alt={step.picture.alt}
                loading="lazy"
              />
            </figure>
          )}
          {step.problems.length > 0 && (
            <details>
              <summary>If {name} shows an error</summary>
              <dl className="guide-problems">
                {step.problems.map((problem) => (
                  <div key={problem.message}>
                    <dt>{problem.message}</dt>
                    <dd>{fill(problem.fix)}</dd>
                  </div>
                ))}
              </dl>
            </details>
          )}
          <label className="check-row">
            <input
              type="checkbox"
              checked={done}
              onChange={(event) => onDone(event.target.checked)}
            />
            Done
          </label>
        </div>
      )}
    </>
  );
}
