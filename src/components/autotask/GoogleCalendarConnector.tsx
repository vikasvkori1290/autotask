import { useEffect, useState } from "react";
import { autotaskFetch } from "../../lib/autotask/api";
import { getSessionToken } from "../../lib/autotask/auth";
import { syncTasksWithServer } from "../../lib/autotask/scheduler";

type CalendarEvent = { id: string; title: string; start?: string; end?: string };
type CalendarResponse = {
  ok: boolean;
  error?: string;
  configured?: boolean;
  connected?: boolean;
  url?: string;
  published?: number;
  briefingsScheduled?: number;
  briefingsRemoved?: number;
  events?: CalendarEvent[];
};

class SessionRejected extends Error {}

async function calendarRequest(action: string, body?: object): Promise<CalendarResponse> {
  const response = await autotaskFetch("/api/autotask/google-calendar/" + action, {
    method: action === "status" ? "GET" : "POST",
    headers: { Authorization: "Bearer " + getSessionToken(), "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (response.status === 401) {
    throw new SessionRejected("The AutoTask server could not verify this session. Sign in again to connect Google Calendar.");
  }
  const data = await response.json() as CalendarResponse;
  if (!response.ok || !data.ok) throw new Error(data.error || "Google Calendar is unavailable.");
  return data;
}

export function readGoogleCalendarCallback() {
  const url = new URL(window.location.href);
  if (!url.searchParams.get("state")?.startsWith("gc-")) return;
  const result = {
    code: url.searchParams.get("code") || "",
    state: url.searchParams.get("state") || "",
    denied: url.searchParams.has("error"),
  };
  for (const key of ["code", "state", "error", "scope", "authuser", "prompt"]) url.searchParams.delete(key);
  return { ...result, cleanUrl: url.pathname + url.search + url.hash };
}

// React can remount the panel while the one-time authorization code is being exchanged.
let pendingCallback: Promise<CalendarResponse> | undefined;

function finishGoogleCalendarCallback(): Promise<CalendarResponse> | undefined {
  if (pendingCallback) return pendingCallback;
  const callback = readGoogleCalendarCallback();
  if (!callback) return;
  window.history.replaceState(null, "", callback.cleanUrl);
  pendingCallback = (async () => {
    if (callback.denied) throw new Error("Google Calendar access was declined.");
    return calendarRequest("complete", { code: callback.code, state: callback.state });
  })().finally(() => { pendingCallback = undefined; });
  return pendingCallback;
}

function importMessage(data: CalendarResponse) {
  const events = data.events?.length ?? 0;
  const scheduled = data.briefingsScheduled ?? 0;
  const removed = data.briefingsRemoved ?? 0;
  return [`Synced ${events} upcoming ${events === 1 ? "event" : "events"}.`,
    scheduled ? briefingCount(scheduled) : "", removed ? `Removed ${removed} ${removed === 1 ? "briefing" : "briefings"} for deleted events.` : ""
  ].filter(Boolean).join(" ");
}

function briefingCount(count: number) {
  return count === 1 ? "Scheduled 1 event briefing." : `Scheduled ${count} event briefings.`;
}

export function GoogleCalendarConnector({ onSignInAgain }: { onSignInAgain: () => void }) {
  const [status, setStatus] = useState<CalendarResponse>();
  const [events, setEvents] = useState<CalendarEvent[]>();
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(true);
  const [showSetup, setShowSetup] = useState(false);
  const [sessionRejected, setSessionRejected] = useState(false);

  useEffect(() => {
    let active = true;
    async function load() {
      let imported: CalendarResponse | undefined;
      try {
        imported = await finishGoogleCalendarCallback();
      } catch (error) {
        if (active) setMessage(error instanceof Error ? error.message : "Google Calendar authorization failed.");
      }
      try {
        const next = await calendarRequest("status");
        if (active) setStatus(next);
        if (next.connected) {
          const data = imported ?? await calendarRequest("events");
          if (active) {
            setEvents(data.events ?? []);
            setMessage(importMessage(data));
          }
          if (data.briefingsScheduled || data.briefingsRemoved) void syncTasksWithServer();
        }
      } catch (error) {
        if (active) {
          setSessionRejected(error instanceof SessionRejected);
          setMessage(error instanceof Error ? error.message : "Google Calendar is unavailable.");
        }
      } finally {
        if (active) setLoading(false);
      }
    }
    void load();
    return () => { active = false; };
  }, []);

  async function act(action: "connect" | "events" | "sync" | "disconnect") {
    setBusy(true);
    setMessage("");
    try {
      if (action === "sync") await syncTasksWithServer();
      const data = await calendarRequest(action);
      if (action === "connect" && data.url) {
        const authorizeUrl = new URL(data.url);
        const redirect = authorizeUrl.searchParams.get("redirect_uri");
        if (redirect && new URL(redirect).origin !== window.location.origin) {
          throw new Error(`Open AutoTask at ${new URL(redirect).origin} and try again so Google can return to your signed-in session.`);
        }
        window.location.assign(authorizeUrl);
        return;
      }
      if (action === "disconnect") {
        setStatus({ ok: true, configured: true, connected: false });
        setEvents(undefined);
      }
      if (data.events) setEvents(data.events);
      if (action === "sync") setMessage(`Published ${data.published ?? 0} AutoTask events.` + (data.briefingsScheduled ? " " + briefingCount(data.briefingsScheduled) : ""));
      if (action === "events") setMessage(importMessage(data));
      if (data.briefingsScheduled || data.briefingsRemoved) void syncTasksWithServer();
    } catch (error) {
      setSessionRejected(error instanceof SessionRejected);
      setMessage(error instanceof Error ? error.message : "Google Calendar is unavailable.");
    } finally {
      setBusy(false);
    }
  }

  const buttonClass = "px-3 py-1.5 rounded-lg border border-slate-200 font-semibold disabled:opacity-50";
  return (
    <section className="space-y-3 rounded-2xl border border-slate-200 p-4 text-sm">
      <h4 className="font-bold">Google Calendar</h4>
      <p>Connect your primary calendar to schedule one-time briefings 30 minutes before upcoming timed events. AutoTask uses event titles to research the topic.</p>
      {loading && <p role="status">{status?.connected ? "Fetching upcoming events…" : "Checking Google Calendar connection…"}</p>}
      {!loading && status && !status.connected && !sessionRejected && (
        <>
          <button
            type="button"
            className={`${buttonClass} border-indigo-600 bg-indigo-600 text-white hover:bg-indigo-700`}
            disabled={busy}
            onClick={() => status.configured ? void act("connect") : setShowSetup(true)}
          >
            {busy ? "Opening Google…" : "Connect Google Calendar"}
          </button>
          {showSetup && !status.configured && (
            <div role="status" className="space-y-2 rounded-xl border border-amber-200 bg-amber-50 p-3 text-amber-950">
              <p>Google authorization needs an OAuth web client. Add its client ID and secret to the AutoTask backend, then restart it.</p>
              <a href="https://console.cloud.google.com/auth/clients" target="_blank" rel="noreferrer" className="font-semibold underline">Open Google Cloud OAuth clients</a>
            </div>
          )}
        </>
      )}
      {status?.connected && !sessionRejected && (
        <>
          <p className="font-semibold text-emerald-700">Connected to Google Calendar</p>
          <div className="flex flex-wrap gap-2">
            <button type="button" className={buttonClass} disabled={busy} onClick={() => void act("events")}>Refresh events</button>
            <button type="button" className={buttonClass} disabled={busy} onClick={() => void act("sync")}>Publish upcoming tasks</button>
            <button type="button" className={buttonClass} disabled={busy} onClick={() => void act("connect")}>Reconnect</button>
            <button type="button" className={buttonClass} disabled={busy} onClick={() => void act("disconnect")}>Disconnect</button>
          </div>
          {events && (events.length ? (
            <ul className="max-h-48 space-y-1 overflow-auto">
              {events.map((event) => (
                <li key={event.id}>
                  {event.title}{event.start && (
                    <span className="ml-2 text-slate-600">{event.start.length === 10 ? event.start : new Date(event.start).toLocaleString()}</span>
                  )}
                </li>
              ))}
            </ul>
          ) : <p>No events in the next 30 days.</p>)}
        </>
      )}
      {message && <p role="status">{message}</p>}
      {sessionRejected && <button type="button" className={buttonClass} onClick={onSignInAgain}>Sign in again</button>}
    </section>
  );
}
