import { useEffect, useState } from 'react';
import { blank, type LibraryResult, type Lookup, type Rules, type Labels } from '@shared/library';
import type { Clip } from '@shared/types';
import { api } from '../api';
import { ImageTools } from './ImageTools';
import './library.css';
type Notify = (msg: string) => void;
function dateString() {
  const now = new Date();
  return new Date(now.getTime() - now.getTimezoneOffset() * 60000).toISOString().slice(0, 10);
}
const initial: Lookup = {
  query: '',
  mode: 'search',
  target: 0,
  workspace: '',
  day: 0,
  end: 0,
  offset: 0,
};
function Preferences({ result, refresh }: { result: LibraryResult; refresh: () => void }) {
  const [usage, setUsage] = useState({ bytes: 0, until: result.rules.until });
  useEffect(() => {
    let live = true;
    const read = () =>
      void api.library['library:usage']().then((value) => {
        if (live) setUsage(value);
      });
    read();
    const off = api.settings.onChanged(read);
    return () => {
      live = false;
      off();
    };
  }, []);
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 10000);
    return () => clearInterval(timer);
  }, []);
  const [rules, setRules] = useState<Rules>(result.rules);
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  async function save(next: Rules) {
    try {
      const removed = await api.library['library:rules'](next);
      if (removed < 0) {
        setMessage('Cancelled');
        return;
      }
      setRules(next);
      setUsage(await api.library['library:usage']());
      refresh();
      setMessage('Saved. Removed ' + String(removed) + ' clips.');
    } catch {
      setMessage('Check the values and try again.');
    }
  }
  async function files(action: 'backup' | 'restore' | 'import') {
    setBusy(true);
    setMessage('Working…');
    try {
      setMessage(await api.library['library:files'](action));
      setUsage(await api.library['library:usage']());
      refresh();
    } catch {
      setMessage('Transfer failed.');
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="libsettings">
      <h3>Privacy rules</h3>
      <label>
        <input
          type="checkbox"
          checked={rules.secrets}
          onChange={(e) => setRules({ ...rules, secrets: e.target.checked })}
        />{' '}
        Skip new text clips flagged as secrets
      </label>
      <label>
        Excluded source domains, including subdomains
        <input
          placeholder="example.com, internal.test"
          value={rules.domains}
          onChange={(e) => setRules({ ...rules, domains: e.target.value })}
        />
      </label>
      <small>
        Requires a source URL. Secret detection applies to clipboard text, not image pixels or OCR.
      </small>
      <div className="libbar">
        {[15, 60, 0].map((min) => (
          <button
            key={min}
            onClick={() =>
              void api.library['library:pause'](min).then(
                (until) => setUsage((old) => ({ ...old, until })),
                () => setMessage('Pause change failed.'),
              )
            }
          >
            {min ? 'Pause ' + String(min) + ' min' : 'End timed pause'}
          </button>
        ))}
        {usage.until > now && (
          <strong>Paused until {new Date(usage.until).toLocaleTimeString()}</strong>
        )}
      </div>
      <h3>Archive · {(usage.bytes / 1048576).toFixed(1)} MiB of clip data</h3>
      <small>
        Oldest unpinned clips are removed first. Zero disables a limit. OCR, embeddings, database
        indexes, free pages and thumbnails are excluded.
      </small>
      <div className="libbar">
        {(['days', 'mb'] as const).map((key) => (
          <label key={key}>
            {key === 'days' ? 'Keep days' : 'Maximum MiB'}{' '}
            <input
              type="number"
              min={0}
              value={rules[key]}
              onChange={(e) => setRules({ ...rules, [key]: Number(e.target.value) })}
            />
          </label>
        ))}
        <button onClick={() => void save(rules)}>Save rules and limits</button>
      </div>
      <h3>Files</h3>
      <p>
        Backups contain unencrypted text, image files, sources, labels, copy events and collections.
        Restore adds missing clips and skips existing ones. OCR is rebuilt when enabled.
      </p>
      <div className="libbar">
        <button disabled={busy} onClick={() => void files('backup')}>
          Export backup
        </button>
        <button disabled={busy} onClick={() => void files('restore')}>
          Restore backup
        </button>
        <button disabled={busy} onClick={() => void files('import')}>
          Import screenshot folder
        </button>
      </div>
      <p role="status">{message}</p>
    </div>
  );
}
function Detail({
  id,
  other,
  setOther,
  notify,
  search,
  refresh,
  select,
}: {
  id: number;
  other: number;
  setOther: (id: number) => void;
  notify: Notify;
  search: (q: Lookup) => void;
  refresh: () => void;
  select: (id: number) => void;
}) {
  const [clip, setClip] = useState<Clip | null>(null);
  const [labels, setLabels] = useState<Labels>(blank);
  useEffect(() => {
    let live = true;
    void Promise.all([api.history.get(id), api.library['library:labels'](id)]).then(
      ([item, data]) => {
        if (live) {
          setClip(item);
          setLabels(data);
        }
      },
      () => notify('Clip unavailable'),
    );
    return () => {
      live = false;
    };
  }, [id, notify]);
  if (!clip) return <p>Select a clip to inspect it.</p>;
  const image = clip.kind === 'image';
  return (
    <>
      <div className="libbar">
        <strong>#{id}</strong>
        <button onClick={() => void api.history.restore(id).then(() => notify('Copied'))}>
          Copy
        </button>
        <button onClick={() => search({ ...initial, mode: 'related', target: id })}>
          Related clips
        </button>
        {image && (
          <>
            <button
              onClick={() => {
                setOther(id);
                search({ ...initial, mode: 'similar', target: id });
              }}
            >
              Similar images
            </button>
            <button
              onClick={() => {
                setOther(id);
                notify('Select another screenshot to compare');
              }}
            >
              Set reference
            </button>
          </>
        )}
      </div>
      {image ? (
        <ImageTools
          id={id}
          other={other}
          notify={notify}
          onSaved={(next) => {
            select(next);
            refresh();
            notify('Saved copy');
          }}
        />
      ) : (
        <pre>{clip.content}</pre>
      )}
      <div className="libbar">
        <input
          aria-label="Title"
          maxLength={120}
          placeholder="Title"
          value={labels.title}
          onChange={(e) => setLabels({ ...labels, title: e.target.value })}
        />
        <input
          aria-label="Workspace"
          list="projects"
          placeholder="Workspace"
          maxLength={120}
          value={labels.workspace}
          onChange={(e) => setLabels({ ...labels, workspace: e.target.value })}
        />
      </div>
      <input
        aria-label="Tags"
        placeholder="Tags, comma separated"
        maxLength={500}
        value={labels.tags}
        onChange={(e) => setLabels({ ...labels, tags: e.target.value })}
      />
      <textarea
        aria-label="Notes"
        placeholder="Notes"
        rows={3}
        maxLength={10000}
        value={labels.note}
        onChange={(e) => setLabels({ ...labels, note: e.target.value })}
      />
      <button
        onClick={() =>
          void api.library['library:label'](id, clip.firstCopiedAt, labels).then(
            (ok) => {
              notify(ok ? 'Saved' : 'Clip unavailable');
              refresh();
            },
            () => notify('Save failed'),
          )
        }
      >
        Save details
      </button>
      <p>{clip.source.url}</p>
    </>
  );
}
export function Library({ notify }: { notify: Notify }) {
  const [result, setResult] = useState<LibraryResult>();
  const [request, setRequest] = useState(initial);
  const [query, setQuery] = useState('');
  const [workspace, setWorkspace] = useState('');
  const [date, setDate] = useState(dateString);
  const [name, setName] = useState('');
  const [settings, setSettings] = useState(false);
  const [id, select] = useState(0);
  const [other, setOther] = useState(0);
  const [status, setStatus] = useState('Loading…');

  useEffect(
    () => () => {
      void api.library['library:cancel']();
    },
    [],
  );
  useEffect(() => {
    if (!id) return;
    let live = true;
    const off = api.history.onChanged(() => {
      void api.history.get(id).then((item) => {
        if (live && !item) select(0);
      });
    });
    return () => {
      live = false;
      off();
    };
  }, [id]);
  function search(input: Lookup) {
    setRequest(input);
    setWorkspace(input.workspace);
    setQuery(input.query);
  }
  const refresh = () => setRequest((old) => ({ ...old }));
  useEffect(
    () =>
      api.history.onChanged(() => {
        setRequest((old) => (old.mode === 'search' || old.mode === 'timeline' ? { ...old } : old));
      }),
    [],
  );
  useEffect(() => {
    let stale = false;
    void api.library['library:list'](request).then(
      (data) => {
        if (stale) return;
        setResult(data);
        setStatus('');
      },
      () => {
        if (!stale)
          setStatus(
            request.mode === 'semantic'
              ? 'Start local Ollama and install embeddinggemma:300m.'
              : 'Cannot load library.',
          );
      },
    );
    return () => {
      stale = true;
    };
  }, [request]);
  function run(mode: Lookup['mode']) {
    const start = new Date(date + 'T00:00:00'),
      end = new Date(start);
    end.setDate(end.getDate() + 1);
    setStatus(mode === 'semantic' ? 'Indexing locally with Ollama…' : 'Loading…');
    search({
      ...initial,
      mode,
      query,
      workspace,
      day: start.getTime() || 0,
      end: end.getTime() || 0,
    });
  }
  function collection(remove: string | null) {
    if (!result) return;
    const next = result.collections.filter((c) => c.name !== (remove ?? name.trim()));
    if (remove === null) next.push({ name: name.trim(), query, workspace });
    void api.library['library:collections'](next).then(
      () => {
        setName('');
        refresh();
      },
      () => notify('Cannot save collection'),
    );
  }
  return (
    <section className="library">
      <form
        className="libbar"
        onSubmit={(e) => {
          e.preventDefault();
          run('search');
        }}
      >
        <input
          className="libquery"
          aria-label="Library query"
          maxLength={500}
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="Search text, notes, #sql"
        />
        <datalist id="projects">
          {result?.workspaces.map((w) => (
            <option key={w} value={w} />
          ))}
        </datalist>
        <select
          aria-label="Filter workspace"
          value={workspace}
          onChange={(e) => {
            search({ ...initial, workspace: e.target.value, query });
          }}
        >
          <option value="">All workspaces</option>
          {result?.workspaces.map((w) => (
            <option key={w}>{w}</option>
          ))}
        </select>
        <button aria-pressed={request.mode === 'search'}>Search</button>
        <button
          type="button"
          disabled={!query.trim()}
          title="Index clips with local Ollama. Detected secret clips are skipped."
          aria-pressed={request.mode === 'semantic'}
          onClick={() => run('semantic')}
        >
          Semantic
        </button>
        <input
          aria-label="Day"
          type="date"
          value={date}
          onChange={(e) => setDate(e.target.value)}
        />
        <button
          type="button"
          disabled={!date}
          aria-pressed={request.mode === 'timeline'}
          onClick={() => run('timeline')}
        >
          Timeline
        </button>
        <button type="button" aria-pressed={settings} onClick={() => setSettings(!settings)}>
          {settings ? 'Back to clips' : 'Privacy & archive'}
        </button>
      </form>
      {settings && result ? (
        <Preferences result={result} refresh={refresh} />
      ) : (
        <>
          <div className="libbar">
            <input
              maxLength={120}
              aria-label="Collection name"
              placeholder="Collection name"
              value={name}
              onChange={(e) => setName(e.target.value)}
            />
            <button disabled={!name.trim()} onClick={() => collection(null)}>
              Save search
            </button>
            {result?.collections.map((c) => (
              <span key={c.name}>
                <button
                  onClick={() => search({ ...initial, workspace: c.workspace, query: c.query })}
                >
                  {c.name}
                </button>
                <button aria-label={'Remove ' + c.name} onClick={() => collection(c.name)}>
                  ×
                </button>
              </span>
            ))}
          </div>
          <div className="libgrid">
            <div className="liblist">
              <div role="status">
                {status || String(result?.total ?? 0) + ' results · ' + request.mode}
              </div>
              {!status &&
                result?.rows.map((row, i) => {
                  const previous = result.rows[i - 1];
                  return (
                    <div key={String(row.id) + '-' + String(i)}>
                      {request.mode === 'timeline' &&
                        (previous?.app !== row.app || previous.at - row.at > 600000) && (
                          <h4>
                            {row.app ?? 'Unknown app'} · {new Date(row.at).toLocaleTimeString()}
                          </h4>
                        )}
                      <button aria-pressed={id === row.id} onClick={() => select(row.id)}>
                        <strong>
                          {row.title || row.preview || 'Screenshot #' + String(row.id)}
                        </strong>
                        <small>
                          {row.reason ?? row.app ?? row.kind} · {new Date(row.at).toLocaleString()}
                        </small>
                      </button>
                    </div>
                  );
                })}
              <div className="libbar">
                {[-100, 100].map((step) => (
                  <button
                    key={step}
                    disabled={
                      request.offset + step < 0 || request.offset + step >= (result?.total ?? 0)
                    }
                    onClick={() => search({ ...request, offset: request.offset + step })}
                  >
                    {step < 0 ? 'Previous' : 'Next'}
                  </button>
                ))}
              </div>
            </div>
            <div className="libdetail">
              {id ? (
                <Detail
                  key={id}
                  id={id}
                  other={other}
                  setOther={setOther}
                  notify={notify}
                  select={select}
                  refresh={refresh}
                  search={search}
                />
              ) : (
                <p>Select a clip to edit its details or compare screenshots.</p>
              )}
            </div>
          </div>
        </>
      )}
    </section>
  );
}
