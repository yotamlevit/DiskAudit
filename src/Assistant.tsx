import { useEffect, useMemo, useState } from "react";
import {
  Advice,
  AiSettings,
  Analysis,
  clearAiSettings,
  hostOf,
  isLocalUrl,
  PROVIDERS,
  providerById,
  ProviderId,
  saveAiSettings,
  toConfig,
  Verdict,
} from "./ai";
import type { MenuTarget } from "./ContextMenu";
import { formatBytes, formatNumber } from "./format";
import { copyText, invoke } from "./ipc";
import { agentSetups } from "./shell";
import type { OsId } from "./types";

export type AnalysisState =
  | { status: "idle" }
  | { status: "running"; folder: string; folderName: string }
  | { status: "done"; analysis: Analysis }
  | { status: "error"; folder: string; folderName: string; message: string };

interface AssistantProps {
  settings: AiSettings | null;
  onSettings: (s: AiSettings | null) => void;
  /** The folder open in the map: what "Analyze" looks at. */
  folder: { path: string; name: string } | null;
  scanning: boolean;
  state: AnalysisState;
  os: OsId;
  onAnalyze: (folderPath: string) => void;
  /** The exact text an analysis of this folder would send. */
  onPreview: (folderPath: string) => Promise<string>;
  onOpen: (item: Advice) => void;
  onContext: (target: MenuTarget, x: number, y: number) => void;
  onToast: (msg: string, danger?: boolean) => void;
}

const VERDICTS: { id: Verdict; badge: string; title: string; blurb: string }[] = [
  {
    id: "remove",
    badge: "badge-safe",
    title: "Safe to remove",
    blurb: "Comes back by itself, or was only ever temporary.",
  },
  {
    id: "review",
    badge: "badge-careful",
    title: "Check first",
    blurb: "Might be worth removing. Only you know whether you still need it.",
  },
  {
    id: "keep",
    badge: "badge-keep",
    title: "Leave alone",
    blurb: "Deleting these would break something or lose data.",
  },
];

/** "Ask AI" tab: optional, off until the user sets it up. */
export default function Assistant(props: AssistantProps) {
  const { settings, onSettings, folder, scanning, state, os } = props;
  const [editing, setEditing] = useState(false);
  const [preview, setPreview] = useState<string | null>(null);

  // A preview belongs to one folder; drop it when the folder changes.
  useEffect(() => setPreview(null), [folder?.path]);

  const provider = settings ? providerById(settings.provider) : null;
  const local = settings ? isLocalUrl(settings.baseUrl) : false;
  const running = state.status === "running";

  const togglePreview = async () => {
    if (preview !== null) {
      setPreview(null);
      return;
    }
    if (!folder) return;
    try {
      setPreview(await props.onPreview(folder.path));
    } catch (e) {
      props.onToast(String(e), true);
    }
  };

  return (
    <div className="ai-root">
      <div className="ai-intro">
        <h2 className="ai-title">Ask AI what can go</h2>
        <p className="ai-lead">
          An AI model reads a summary of a folder and sorts what is in it into
          safe to remove, check first, and leave alone. It is optional, and
          DiskAudit still never deletes anything: you decide and act.
        </p>
      </div>

      <div className="ai-columns">
      <div className="ai-column">
      <div className="ai-column-head">
        <span className="ai-column-title">Ask a model here</span>
        <span className="ai-column-sub">
          One click, results in this window. Needs an API key or a model on
          this computer.
        </span>
      </div>
      {(!settings || editing) && (
        <ProviderSetup
          initial={settings}
          onCancel={settings ? () => setEditing(false) : undefined}
          onSave={(s) => {
            saveAiSettings(s);
            onSettings(s);
            setEditing(false);
            props.onToast(`Connected to ${providerById(s.provider).name}.`);
          }}
        />
      )}

      {settings && !editing && provider && (
        <section className="ai-card">
          <div className="ai-card-row">
            <div>
              <div className="ai-card-title">
                {provider.name} <span className="ai-model">{settings.model}</span>
              </div>
              <div className="ai-privacy">
                {local
                  ? "This model runs on this computer. Nothing leaves it."
                  : `Sends folder and file names and their sizes to ${hostOf(
                      settings.baseUrl
                    )}. Never file contents. Your provider may charge for each analysis.`}
              </div>
            </div>
            <div className="ai-card-actions">
              <button className="btn btn-ghost" onClick={() => setEditing(true)}>
                Change
              </button>
              <button
                className="btn btn-ghost"
                onClick={() => {
                  clearAiSettings();
                  onSettings(null);
                  props.onToast("AI provider and key removed from this computer.");
                }}
                title="Forget the provider and delete the saved key"
              >
                Disconnect
              </button>
            </div>
          </div>

          <div className="ai-run">
            <button
              className="btn btn-primary"
              disabled={!folder || running}
              onClick={() => folder && props.onAnalyze(folder.path)}
            >
              {running ? "Analyzing…" : folder ? `Analyze “${folder.name}”` : "Analyze"}
            </button>
            <button className="link-btn" disabled={!folder} onClick={togglePreview}>
              {preview !== null ? "Hide what is sent" : "See exactly what is sent"}
            </button>
            <label className="ai-auto">
              <input
                type="checkbox"
                checked={settings.auto}
                onChange={(e) => {
                  const next = { ...settings, auto: e.target.checked };
                  saveAiSettings(next);
                  onSettings(next);
                }}
              />
              Analyze automatically after every scan
            </label>
          </div>
          <div className="ai-hint">
            {folder
              ? "It looks at the folder open in the Map. Open a subfolder there to ask about just that one."
              : "Scan a folder first."}
            {scanning && " The scan is still running, so an analysis now would be based on partial numbers."}
          </div>
          {preview !== null && (
            <pre className="ai-preview" aria-label="Text that will be sent">
              {preview}
            </pre>
          )}
        </section>
      )}

      </div>

      <div className="ai-column">
        <div className="ai-column-head">
          <span className="ai-column-title">Or ask your own AI agent</span>
          <span className="ai-column-sub">
            Chat with Claude Code, Codex, Cursor and others about your disk.
            No API key needed here.
          </span>
        </div>
        <section className="ai-card ai-agents">
          <AgentSetup os={os} onToast={props.onToast} />
        </section>
      </div>
      </div>

      {state.status === "running" && (
        <div className="ai-status" role="status">
          <span className="ai-spinner" aria-hidden="true" />
          Asking {provider?.name ?? "the model"} about “{state.folderName}”. Larger
          models can take a minute or two.
        </div>
      )}
      {state.status === "error" && (
        <div className="ai-status ai-status-error" role="alert">
          Could not analyze “{state.folderName}”. {state.message}
        </div>
      )}
      {state.status === "done" && (
        <Results analysis={state.analysis} onOpen={props.onOpen} onContext={props.onContext} />
      )}

    </div>
  );
}

// ----- Results -------------------------------------------------------------

function Results({
  analysis,
  onOpen,
  onContext,
}: {
  analysis: Analysis;
  onOpen: (item: Advice) => void;
  onContext: (target: MenuTarget, x: number, y: number) => void;
}) {
  const groups = useMemo(
    () =>
      VERDICTS.map((v) => {
        const items = analysis.items.filter((i) => i.verdict === v.id);
        return { ...v, items, total: items.reduce((n, i) => n + i.size, 0) };
      }),
    [analysis]
  );
  const rel = (p: string) =>
    p.length > analysis.folder.length ? p.slice(analysis.folder.length + 1) : p;

  return (
    <section className="ai-results" aria-label="AI analysis">
      <div className="ai-results-head">
        <div className="ai-card-title">“{analysis.folderName}”</div>
        {analysis.summary && <p className="ai-summary">{analysis.summary}</p>}
        <div className="ai-caveat">
          This is a model's opinion from names and sizes alone, and it can be
          wrong. Sizes come from the scan, not from the model. Check an item
          before you delete it.
        </div>
      </div>

      {analysis.items.length === 0 && (
        <div className="reclaim-empty">
          The model did not single out anything in this folder.
        </div>
      )}

      {groups
        .filter((g) => g.items.length > 0)
        .map((g) => (
          <div className="reclaim-group" key={g.id}>
            <div className="reclaim-group-head">
              <span className={`reclaim-badge ${g.badge}`}>{g.title}</span>
              <span className="reclaim-group-total">{formatBytes(g.total)}</span>
            </div>
            <div className="reclaim-group-blurb">{g.blurb}</div>
            <div className="reclaim-rows">
              {g.items.map((it) => (
                <div
                  className="reclaim-row ai-row"
                  key={it.path}
                  role="button"
                  tabIndex={0}
                  title={`${it.path}\nClick to show it in the Map. Right-click for more.`}
                  onClick={() => onOpen(it)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      onOpen(it);
                    }
                  }}
                  onContextMenu={(ev) => {
                    ev.preventDefault();
                    onContext(
                      { path: it.path, name: it.name, isDir: it.isDir },
                      ev.clientX,
                      ev.clientY
                    );
                  }}
                >
                  <div className="reclaim-row-main">
                    <div className="reclaim-row-name">{rel(it.path)}</div>
                    <div className="reclaim-row-reason">{it.reason}</div>
                  </div>
                  <div className="reclaim-row-size">{formatBytes(it.size)}</div>
                </div>
              ))}
            </div>
          </div>
        ))}

      <div className="ai-meta">
        Answered by {analysis.model}
        {analysis.inputTokens > 0 &&
          ` · ${formatNumber(analysis.inputTokens)} tokens sent, ${formatNumber(
            analysis.outputTokens
          )} received`}
        {analysis.dropped > 0 &&
          ` · ${formatNumber(analysis.dropped)} suggestion${
            analysis.dropped === 1 ? "" : "s"
          } left out because they matched nothing in the scan`}
        {analysis.truncated && " · the answer was cut short, so the list may be incomplete"}
      </div>
    </section>
  );
}

// ----- Provider setup ------------------------------------------------------

function ProviderSetup({
  initial,
  onSave,
  onCancel,
}: {
  initial: AiSettings | null;
  onSave: (s: AiSettings) => void;
  onCancel?: () => void;
}) {
  const [providerId, setProviderId] = useState<ProviderId>(initial?.provider ?? "anthropic");
  const provider = providerById(providerId);
  const [baseUrl, setBaseUrl] = useState(initial?.baseUrl ?? provider.baseUrl);
  const [apiKey, setApiKey] = useState(initial?.apiKey ?? "");
  const [model, setModel] = useState(initial?.model ?? "");
  const [models, setModels] = useState<string[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const choose = (id: ProviderId) => {
    const p = providerById(id);
    setProviderId(id);
    setBaseUrl(p.baseUrl);
    setModel("");
    setModels(null);
    setError("");
  };

  const local = isLocalUrl(baseUrl);
  const keyMissing = provider.needsKey && apiKey.trim() === "";
  const canConnect = baseUrl.trim() !== "" && !keyMissing && !busy;

  const connect = async () => {
    setBusy(true);
    setError("");
    try {
      const list = await invoke<string[]>("ai_models", {
        config: toConfig({ provider: providerId, baseUrl, apiKey, model: "" }),
      });
      setModels(list);
      if (list.length === 0) {
        setError(
          provider.local
            ? "Connected, but no models are installed there yet. Download one first, then press Connect again."
            : "Connected, but the provider listed no models. Type a model name below."
        );
      } else if (!list.includes(model)) {
        setModel(
          provider.defaultModel && list.includes(provider.defaultModel)
            ? provider.defaultModel
            : provider.local
              ? list[0]
              : ""
        );
      }
    } catch (e) {
      setModels(null);
      setError(String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="ai-card" aria-label="Set up an AI provider">
      <div className="ai-step">1. Choose where the model runs</div>
      <div className="ai-providers" role="radiogroup" aria-label="AI provider">
        {PROVIDERS.map((p) => (
          <button
            key={p.id}
            role="radio"
            aria-checked={p.id === providerId}
            className={`ai-provider ${p.id === providerId ? "active" : ""}`}
            onClick={() => choose(p.id)}
          >
            <span className="ai-provider-name">{p.name}</span>
            <span className="ai-provider-blurb">{p.blurb}</span>
          </button>
        ))}
      </div>

      <div className="ai-step">2. Connect</div>
      {(providerId === "custom" || provider.local) && (
        <label className="ai-field">
          <span>Address</span>
          <input
            className="path-input"
            value={baseUrl}
            spellCheck={false}
            placeholder="https://example.com/v1"
            onChange={(e) => {
              setBaseUrl(e.target.value);
              setModels(null);
            }}
          />
        </label>
      )}
      {(provider.needsKey || providerId === "custom") && (
        <label className="ai-field">
          <span>API key{provider.needsKey ? "" : " (if it needs one)"}</span>
          <input
            className="path-input"
            type="password"
            value={apiKey}
            autoComplete="off"
            spellCheck={false}
            placeholder="Paste your key"
            onChange={(e) => {
              setApiKey(e.target.value);
              setModels(null);
            }}
          />
        </label>
      )}
      {provider.keyHint && <div className="ai-hint">{provider.keyHint}</div>}
      <div className="ai-hint">
        {local
          ? "This address is on this computer, so nothing is sent anywhere."
          : "The key is stored on this computer only, in DiskAudit's own settings, and is sent only to this provider."}
      </div>
      <div className="ai-run">
        <button className="btn" disabled={!canConnect} onClick={connect}>
          {busy ? "Connecting…" : models ? "Reconnect" : "Connect"}
        </button>
        {models && models.length > 0 && (
          <span className="ai-ok">Connected. {formatNumber(models.length)} models available.</span>
        )}
      </div>
      {error && (
        <div className="ai-status ai-status-error" role="alert">
          {error}
        </div>
      )}

      {models && (
        <>
          <div className="ai-step">3. Choose a model</div>
          <label className="ai-field">
            <span>Model</span>
            <input
              className="path-input"
              list="ai-model-list"
              value={model}
              spellCheck={false}
              placeholder={models.length ? "Type to search the list" : "Model name"}
              onChange={(e) => setModel(e.target.value)}
            />
            <datalist id="ai-model-list">
              {models.map((m) => (
                <option key={m} value={m} />
              ))}
            </datalist>
          </label>
          <div className="ai-hint">
            Larger, more capable models give better advice. Small local models
            often misjudge what is safe.
          </div>
        </>
      )}

      <div className="ai-run">
        <button
          className="btn btn-primary"
          disabled={!models || model.trim() === ""}
          onClick={() =>
            onSave({
              provider: providerId,
              baseUrl: baseUrl.trim(),
              apiKey: apiKey.trim(),
              model: model.trim(),
              auto: initial?.auto ?? false,
            })
          }
        >
          Save
        </button>
        {onCancel && (
          <button className="btn btn-ghost" onClick={onCancel}>
            Cancel
          </button>
        )}
      </div>
    </section>
  );
}

// ----- Agent (MCP) setup ---------------------------------------------------

function AgentSetup({
  os,
  onToast,
}: {
  os: OsId;
  onToast: (msg: string, danger?: boolean) => void;
}) {
  const [exe, setExe] = useState<string | null>(null);
  const [error, setError] = useState("");

  useEffect(() => {
    let alive = true;
    invoke<string>("app_exe_path")
      .then((p) => alive && setExe(p))
      .catch((e) => alive && setError(String(e)));
    return () => {
      alive = false;
    };
  }, []);

  const [picked, setPicked] = useState("claude-code");
  if (error) return <div className="ai-status ai-status-error">{error}</div>;
  if (!exe) return null;
  const setups = agentSetups(exe, os);
  const shown = setups.find((x) => x.id === picked) ?? setups[0];

  return (
    <div className="ai-agents-body">
      <div className="ai-step">1. Choose your agent</div>
      <div className="ai-seg" role="radiogroup" aria-label="AI agent">
        {setups.map((x) => (
          <button
            key={x.id}
            role="radio"
            aria-checked={x.id === shown.id}
            className={`ai-seg-item ${x.id === shown.id ? "active" : ""}`}
            onClick={() => setPicked(x.id)}
          >
            {x.name}
          </button>
        ))}
      </div>
      <div className="ai-step">2. Connect it</div>
      <div className="ai-hint">{shown.how}</div>
      <pre className="ai-code">{shown.text}</pre>
      <div className="ai-run">
        <button
          className="btn"
          onClick={async () => {
            try {
              await copyText(shown.text);
              onToast(`Setup for ${shown.name} copied.`);
            } catch (e) {
              onToast(String(e), true);
            }
          }}
        >
          Copy
        </button>
      </div>
      <div className="ai-step">3. Ask it</div>
      <p className="ai-hint">
        Restart the agent, then ask something like “use DiskAudit to scan my
        home folder and tell me what I can safely remove”.
      </p>
      <p className="ai-hint">
        The agent starts this same program in the background and gets
        read-only tools only. If it wants to delete something, it uses its
        own tools and asks you first. If it reports folders it could not
        read, it will tell you which app needs Full Disk Access. If you move
        DiskAudit, connect again.
      </p>
    </div>
  );
}
