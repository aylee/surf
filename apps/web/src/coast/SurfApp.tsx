import { lazy, Suspense, useEffect, useMemo, useRef, useState } from "react";
import {
  ChartSpline,
  Columns3,
  Map,
  RefreshCw,
  Table2,
  Info,
  Share,
  ChevronDown,
  Undo2,
  BookOpen,
  Camera,
  ChevronRight,
} from "lucide-react";
import { SWELL_OUTLOOK_DAYS } from "@surf/contracts";
import { trackView } from "../telemetry";
import { useCoast } from "./useCoast";
import { Table } from "./Table";
import { Compare } from "./Compare";
import { defaultFilters, recheckAt } from "./windows";
import { PowerPreview } from "./Power";
import { WindowSummary } from "./WindowSummary";
import { Forecast } from "./Forecast";
import { Outlook } from "./Outlook";
import { SwellOutlook } from "./SwellOutlook";
import { artFor } from "./field";
import { clock } from "./model";
import { dayLabel, floored } from "./timetable";
import { SharePanel } from "./SharePanel";
import { BreakList } from "./BreakList";
import { Guide } from "./Guide";
import { Alerts, Evidence, Sheet, useDetail } from "./Evidence";
import { BreakPicker, Dates, Favorite, NoticeButton } from "./Controls";
import {
  area,
  resolveBreak,
  forecastDates,
  tentative,
  moveDay,
  readSelection,
  selectionUrl,
  checkDelayed,
  prepareCoast,
  hoursOf,
  notices,
  stamp,
  type Selection,
  type Break,
} from "./model";

const Atlas = lazy(() => import("./Atlas").then(({ Atlas }) => ({ default: Atlas })).catch(() => ({
  default: () => (
    <div role="alert" className="shell">
      <p>Map couldn’t load. Check your connection and reload to try again.</p>
      <button onClick={() => window.location.reload()}>Reload Surf</button>
    </div>
  ),
})));
const Cam = lazy(() => import("./Cam"));

const tabs = [
  ["Forecast", "graph", ChartSpline],
  ["Compare", "compare", Columns3],
  ["Map", "atlas", Map],
] as const;
const checkedAt = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/Los_Angeles",
  hour: "numeric",
  minute: "2-digit",
  timeZoneName: "short",
});
const savedKey = "surf.favorites.v1";
function saved() {
  try {
    const data: unknown = JSON.parse(localStorage.getItem(savedKey) ?? "[]");
    if (Array.isArray(data)) return data.filter((id): id is string => typeof id === "string");
  } catch {
    /* Private browsing may block persistence. */
  }
  return [];
}
type Panel =
  | "breaks"
  | "history"
  | "share"
  | "camera"
  | "guide"
  | "evidence"
  | "alerts"
  | { id: string; t: number };
// Views opened on the same fallback share its dismissal. Another broken
// link to the same hour is independent, including after a reload and Back.
const dismissed = new Set<string>();
function isDismissed(key: string) {
  try {
    return dismissed.has(key) || sessionStorage.getItem(key) === "1";
  } catch {
    return dismissed.has(key);
  }
}
// A copied URL always describes one hour. Only this browser history entry
// knows whether it came from Now, including after a phone discards the tab.
function followsClock(s: Selection) {
  return (
    (history.state?.surfLive === location.search ||
      !new URLSearchParams(location.search).has("at")) &&
    !s.unavailable &&
    !s.issue &&
    s.at === floored(new Date())
  );
}
function initial() {
  const query = new URLSearchParams(location.search);
  if (history.state?.surfLive === location.search) {
    query.delete("at");
    query.delete("date");
  }
  const s = readSelection(query.toString());
  const marker = history.state?.surfNotice;
  if (marker && !isDismissed(marker)) s.unavailable = true;
  return s;
}
export function SurfApp() {
  const [choice, choose] = useState(initial);
  const [live, followClock] = useState(() => followsClock(choice));
  const [only, setOnly] = useState(false);
  const [filters, setFilters] = useState(choice.session?.filters ?? defaultFilters);
  const [favorites, setFavorites] = useState<string[]>(saved);
  const [now, setNow] = useState(() => new Date());
  const [refresh, request] = useState(0);
  const [modal, show] = useState<Panel | null>(null);
  const [invalid, setInvalid] = useState(false);
  const [reset, recenter] = useState(0);
  const { view, date, at, compare, stride } = choice;
  const days = useMemo(() => forecastDates(now), [now]);
  const { catalog, data, loaded, error, pending, replacing, readDay } = useCoast(date, refresh);
  const slots = hoursOf(date);
  const comparison = useRef<{ entry: string; anchor?: number } | null>(null);
  const queued = useRef<(() => void) | null>(null);
  const lastWrite = useRef(-Infinity);
  const go = (change: Partial<Selection>, push = false) => {
    const s = { ...choice, ...change };
    if (s.compare || s.view === "atlas") delete s.outlook;
    if (change.at != null) followClock(false);
    if (s.at !== choice.at) s.unavailable = false;
    if ((s.spot !== choice.spot || s.date !== choice.date) && !change.session) {
      delete s.issue;
      delete s.session;
    }
    setInvalid(false);
    if (push) queued.current?.();
    if (push && location.search !== selectionUrl(s)) {
      if (view === "table" && compare)
        history.replaceState({ ...history.state, comparison: comparison.current }, "");
      history.pushState(
        {
          surfNotice: s.unavailable ? history.state?.surfNotice : undefined,
          surfLive: change.at == null && live ? selectionUrl(s) : undefined,
        },
        "",
        selectionUrl(s),
      );
    }
    choose(s);
  };
  const reload = () => {
    setNow(new Date());
    request((n) => n + 1);
  };
  useEffect(() => {
    const pop = () => {
      queued.current = null;
      const entry = initial();
      followClock(followsClock(entry));
      setInvalid(false);
      setNow(new Date());
      if (entry.session) setFilters(entry.session.filters);
      choose(entry);
      show(null);
      recenter((n) => n + 1);
    };
    let lastWake = Date.now();
    let pendingReconnect = false;
    const awake = () => {
      const nowMs = Date.now();
      if (document.hidden) return;
      if (!pendingReconnect && nowMs - lastWake < 60_000) return;
      pendingReconnect = false;
      lastWake = nowMs;
      reload();
    };
    const reconnect = () => {
      if (document.hidden) {
        pendingReconnect = true;
        return;
      }
      pendingReconnect = false;
      lastWake = Date.now();
      reload();
    };
    const countdown = setInterval(() => setNow(new Date()), 60000);
    const fetchTimer = setInterval(awake, 600000);
    document.addEventListener("visibilitychange", awake);
    window.addEventListener("popstate", pop);
    window.addEventListener("online", reconnect);
    return () => {
      clearInterval(countdown);
      clearInterval(fetchTimer);
      window.removeEventListener("popstate", pop);
      window.removeEventListener("online", reconnect);
      document.removeEventListener("visibilitychange", awake);
    };
  }, []);
  useEffect(() => {
    if (live && at !== floored(now)) {
      choose((c) => ({
        ...c,
        date: days[0]!,
        at: floored(now),
        issue: undefined,
        session: undefined,
      }));
    } else if (!days.includes(date)) {
      const { at, date: today } = readSelection("", now);
      choose((c) => ({
        ...c,
        date: today,
        at,
        unavailable: true,
        issue: undefined,
        session: undefined,
      }));
      show(null);
    }
  }, [days[0], date, now, at, live]);
  useEffect(() => {
    document.body.dataset.page = view === "graph" ? "charts" : view;
    const match = resolveBreak(catalog, choice.spot);
    if (catalog.length && match?.id !== choice.spot) {
      if (!match) setInvalid(true);
      choose((c) => ({
        ...c,
        issue: match ? c.issue : undefined,
        outlook: match ? c.outlook : undefined,
        session: match ? c.session : undefined,
        spot: match?.id ?? catalog.find((s) => s.id === "obsf-north")?.id ?? catalog[0]!.id,
      }));
    } else if (catalog.length || choice.unavailable) {
      const url = selectionUrl(choice);
      const marker = history.state?.surfNotice;
      const surfNotice = choice.unavailable
        ? (marker ?? "surf.notice." + crypto.randomUUID())
        : undefined;
      const surfLive = live ? url : undefined;
      if (location.search === url && marker === surfNotice && history.state?.surfLive === surfLive)
        return;
      const replace = () => {
        history.replaceState({ ...history.state, surfNotice, surfLive }, "", url);
        lastWrite.current = performance.now();
        queued.current = null;
      };
      // Continuous scrubs and keyboard repeats can exceed WebKit's History
      // limit. Coalesce hour changes, but flush before leaving an entry.
      const delay = 360 - (performance.now() - lastWrite.current);
      const prior = new URLSearchParams(location.search);
      prior.set("at", new Date(choice.at).toISOString());
      if (choice.outlook && prior.has("outlook")) prior.set("outlook", choice.outlook);
      if (delay > 0 && "?" + prior === url && marker === surfNotice) {
        queued.current = replace;
        const flush = () => {
          if (queued.current === replace) replace();
        };
        const timer = setTimeout(flush, delay);
        window.addEventListener("pagehide", flush);
        return () => {
          window.removeEventListener("pagehide", flush);
          clearTimeout(timer);
          if (queued.current === replace) queued.current = null;
        };
      }
      replace();
    }
  }, [choice, catalog, view, live]);
  function toggle(id: string) {
    const updated = favorites.includes(id) ? favorites.filter((s) => s !== id) : [...favorites, id];
    setFavorites(updated);
    try {
      localStorage.setItem(savedKey, JSON.stringify(updated));
    } catch {
      /* Keep this session usable. */
    }
  }
  const dayAt = useMemo(() => prepareCoast(catalog, data, now), [catalog, data, now]);
  const list = useMemo(() => dayAt(at), [dayAt, at]);
  const current = list.find((b) => b.spot.id === choice.spot) ?? list[0];
  const tab = view === "table" && compare ? "compare" : view;
  const forecast = tab === "graph" || tab === "table";
  const activeTab = forecast ? "graph" : tab;
  // Once mounted, Atlas reports its own mode (breaks, buoys or ocean).
  const surface = tab !== "atlas" ? tab : current ? undefined : "map";
  useEffect(() => {
    if (surface) trackView(surface);
  }, [surface]);
  const { detail, previous, lastOutlook } = useDetail(
    current,
    forecast || modal === "evidence" || modal === "guide",
    refresh,
  );
  const changeTab = (name: (typeof tabs)[number][1]) => {
    go({ view: name === "compare" ? "table" : name, compare: name === "compare" }, true);
    window.scrollTo(0, 0);
  };
  const nav = (
    <header id="nav">
      <a href="#main" className="skip">
        Skip to forecast
      </a>
      <button className="brand" onClick={() => changeTab("graph")} aria-label="Surf home">
        <svg
          aria-hidden="true"
          viewBox="0 0 42 36"
          width="42"
          height="36"
          fill="none"
          stroke="currentColor"
          strokeWidth="2.6"
          strokeLinecap="round"
        >
          <circle className="sun" cx="12" cy="9" r="5.1" fill="#e47745" stroke="none" />
          <path d="M2 20c12 1 14-12 25-12 6 0 8 3 13 3" />
          <path d="M2 26c13 1 16-12 26-12 5 0 7 3 12 3" />
          <path d="M2 32c14 1 18-12 27-12 4.5 0 7 3 11 3" />
        </svg>
        <b>Surf</b>
      </button>
      <nav aria-label="Forecast views">
        {tabs.map(([label, name, Icon]) => (
          <button
            key={name}
            aria-current={activeTab === name ? "page" : undefined}
            className={activeTab === name ? "active" : ""}
            onClick={() => changeTab(name)}
          >
            <Icon size={20} aria-hidden="true" />
            {label}
          </button>
        ))}
      </nav>
      <div className="navend">
        <button
          className="replay"
          aria-label="Refresh forecasts"
          disabled={pending}
          onClick={reload}
        >
          <RefreshCw size={18} />
          <span>
            {pending
              ? "Updating…"
              : error
                ? "Retry"
                : loaded
                  ? "Checked " + checkedAt.format(loaded)
                  : "Retry"}
          </span>
        </button>
        <button
          className="review"
          aria-label="Sources"
          onClick={() => show("evidence")}
          disabled={!current}
        >
          <Info size={20} />
          <span>Sources</span>
        </button>
        {!forecast && (
          <button aria-label="Share forecast" onClick={() => show("share")} disabled={!current}>
            <Share size={20} />
            <span>Share</span>
          </button>
        )}
      </div>
    </header>
  );
  const retry = (
    <div className="retry" role="alert">
      Refresh failed.{" "}
      {current?.day?.status === "available" && current.day.windows.length > 0 && data?.date === date
        ? "Showing the last available forecast."
        : "Forecast unavailable. Alerts unknown."}{" "}
      <button onClick={reload}>Retry</button>
    </div>
  );
  function dismissNotice() {
    const key = history.state?.surfNotice;
    if (key) {
      dismissed.add(key);
      try {
        sessionStorage.setItem(key, "1");
      } catch {
        /* Tab memory still works. */
      }
    }
    go({ unavailable: false });
  }
  const fallback = choice.unavailable && (
    <div className="retry" role="status">
      Requested time unavailable. Showing {stamp(new Date(at).toISOString())} instead.{" "}
      <button onClick={dismissNotice}>Dismiss</button>
    </div>
  );
  if (!current)
    return (
      <>
        {nav}
        <main id="main" className="empty">
          {fallback}
          {error ? retry : <p role="status">Loading coastal forecasts…</p>}
        </main>
      </>
    );
  const { spot, day } = current;

  const setAt = (at: number) => go({ at });
  const pick = (spot: string) => go({ spot }, true);
  const picker = (
    <div className="spotname">
      <BreakPicker spot={spot} open={() => show("breaks")} />
      <Favorite spot={spot} saved={favorites.includes(spot.id)} toggle={toggle} />
    </div>
  );
  const dates = (
    <Dates
      dates={days}
      date={date}
      choose={(d) => go({ date: d, at: d === date ? at : moveDay(at, d) })}
    />
  );
  const favoritesScope = only && favorites.includes(spot.id);
  const scope =
    tab === "compare"
      ? favoritesScope
        ? list.filter((b) => favorites.includes(b.spot.id))
        : list
      : [current];
  const fullDay = tab === "table" || (tab === "graph" && !!choice.session);
  const start = fullDay ? slots[0]! : at;
  const end = tab === "table" || tab === "graph" ? slots.at(-1)! + 3600000 : at + 3600000;
  const count = notices(scope, start, end);
  const delayed = !!data && scope.some(checkDelayed);
  const row = typeof modal === "object" && modal ? modal : null;
  const subject = row ? list.filter((s) => s.spot.id === row.id) : scope;
  const items = row ? notices(subject, row.t, row.t + 3600000) : count;
  const hourNotices = notices([current], at, at + 3600000);
  const coverage =
    tab === "compare"
      ? favoritesScope
        ? "Favorites"
        : "Coast"
      : (tab !== "table" && tab !== "graph") || !count.length || count.length === hourNotices.length
        ? ""
        : !hourNotices.length &&
            count.every((n) => n.notice.endsAt && Date.parse(n.notice.endsAt) <= at)
          ? "Earlier"
          : !hourNotices.length &&
              count.every((n) => n.notice.startsAt && Date.parse(n.notice.startsAt) >= at + 3600000)
            ? "Later"
            : dayLabel(at);
  const flags = (
    <NoticeButton items={count} delayed={delayed} scope={coverage} open={() => show("alerts")} />
  );
  const issues = Object.entries(current.window?.sourceStatus ?? {})
    .filter(([, s]) => s === "stale")
    .map(([name]) => name);
  if (current.window?.regionalSwell?.freshness === "late") issues.push("swell");
  const changedIssue =
    choice.issue && day?.generatedAt && Date.parse(choice.issue) !== Date.parse(day.generatedAt);
  const loadingDay = !data && pending;
  const outlookRetry = day?.status === "available" && (detail === null || (previous && !error));
  const status = (
    <>
      {error && retry}
      {replacing && (
        <p role="status" className="day-load">
          Updating forecast and alerts… Previous forecast shown.
        </p>
      )}
      {loadingDay && !forecast && (
        <p role="status" className="day-load">
          Loading forecast…
        </p>
      )}
      {invalid && (
        <button className="retry" onClick={() => setInvalid(false)}>
          Unknown break. Showing {spot.name}. Dismiss
        </button>
      )}
      {changedIssue && !choice.session && (
        <button className="retry" onClick={() => go({ issue: undefined })}>
          Forecast changed since this link was created. Showing {stamp(day.generatedAt)}. Dismiss
        </button>
      )}
      {!error && data?.date === date && day?.status !== "available" && (
        <div role="status" className="retry">
          Forecast unavailable at {spot.name}.
        </div>
      )}
      {issues.length > 0 && (
        <button className="retry" onClick={() => show("evidence")}>
          Late updates · {issues.join(", ")}
        </button>
      )}
    </>
  );
  const today = days[0]!;
  const guide = () => show("guide");
  const evidence = () => show("evidence");
  const returnNow = !live && (
    <button
      className="return-now"
      title="Follow the current hour"
      onClick={(e) => {
        if (e.detail === 0) {
          const control =
            tab === "atlas"
              ? ".dock input"
              : tab === "graph" && data && date === today
                ? ".scrubber"
                : ".display-modes [aria-pressed=true], .compare .scope button";
          document.querySelector<HTMLElement>(control)?.focus({ preventScroll: true });
        }
        go({
          date: today,
          at: floored(now),
          unavailable: false,
          issue: undefined,
          session: undefined,
        });
        followClock(true);
      }}
    >
      <Undo2 size={15} /> Now
    </button>
  );
  const time = (
    <div className="when">
      {forecast && <span className="outlook-label">Surf at</span>}
      <time dateTime={new Date(at).toISOString()}>{clock(at, slots.length > 24)}</time>
      <span className="whenDate">
        {at < floored(now) ? "Replay" : date === today ? "Today" : dayLabel(at)}
        {slots.length <= 24 && <span> · PT</span>}
      </span>
      {returnNow}
      {forecast && (
        <button
          className="outlook-toggle"
          aria-expanded={!!choice.outlook}
          title="Daily swell at the offshore model point"
          onClick={() => go({ outlook: choice.outlook ? undefined : date })}
        >
          {SWELL_OUTLOOK_DAYS}-day swell <ChevronDown size={16} aria-hidden />
        </button>
      )}
    </div>
  );
  const alerts = (b: Break, t: number) => show({ id: b.spot.id, t });
  return (
    <>
      {nav}
      <main id="main" aria-busy={pending}>
        <h1 className="sr">{spot.name} surf forecast</h1>
        {fallback}
        {status}
        {view === "atlas" ? (
          <Suspense fallback={<p role="status" className="shell">Opening map…</p>}>
            <Atlas
              key={reset}
              {...{
                list,
                current,
                slots,
                at,
                setAt,
                pick,
                favorites,
                toggle,
                dates,
                picker,
                flags,
                tentative: tentative(days.indexOf(date)),
                refresh,
                now,
                returnNow,
              }}
            />
          </Suspense>
        ) : (
          <div className={"shell page-" + tab}>
            {forecast ? (
              <>
                <div className="mast">
                  <button
                    type="button"
                    className="print"
                    aria-label={`Share an illustrated forecast for ${spot.name}`}
                    title="Share the illustrated forecast"
                    onClick={() => show("share")}
                  >
                    <span>
                      <img key={spot.id} src={artFor(spot)} alt="" fetchPriority="high" />
                    </span>
                    <Share size={16} className="print-share" aria-hidden="true" />
                    <svg viewBox="0 0 150 96" className="postmark" aria-hidden="true">
                      <defs>
                        <path id="stamp-place" d="M13 48a35 35 0 0 1 70 0" />
                        <path id="stamp-position" d="M6 48a42 42 0 0 0 84 0" />
                      </defs>
                      <g fill="none" stroke="currentColor" strokeWidth="1.6">
                        <circle cx="48" cy="48" r="46" />
                        <circle cx="48" cy="48" r="30" />
                        {[31, 42, 53, 64].map((y) => (
                          <path key={y} d={`M97 ${y}c19 5 31-7 50 -1`} />
                        ))}
                        <path d="M30 49q12 4 19-3t18-3M30 56q12 4 19-3t18-3M30 63q12 4 19-3t18-3" />
                        <circle cx="39" cy="36" r="5" fill="currentColor" />
                      </g>
                      <text>
                        <textPath href="#stamp-place" startOffset="50%">
                          CALIFORNIA
                        </textPath>
                      </text>
                      <text>
                        <textPath href="#stamp-position" startOffset="50%">
                          {Math.abs(spot.lat).toFixed(2)}° N · {Math.abs(spot.lon).toFixed(2)}° W
                        </textPath>
                      </text>
                    </svg>
                  </button>
                  <div className="mastactions">
                    <span className="eyebrow">{area(spot)}</span>
                    <button className="openGuide" onClick={guide}>
                      <BookOpen size={16} /> Field guide
                    </button>
                    {spot.id === "cowells" && (
                      <button className="beachcam" onClick={() => show("camera")}>
                        <Camera size={16} /> Beach cam
                      </button>
                    )}
                  </div>
                  {picker}
                </div>
                <div className="forecastlayout">
                  <div className="overview">
                    {time}
                    <Outlook
                      {...{ days, date, at, current }}
                      detail={detail ?? lastOutlook}
                      select={(date, at) => go({ date, at })}
                    />
                    {outlookRetry && (
                      <button className="outlookRetry" onClick={reload}>
                        {previous ? "Couldn’t recheck outlook" : "Other days unavailable"} · Retry
                      </button>
                    )}
                    <div className="advisory">
                      {!data ? (
                        <span role="status" className="day-load">
                          {loadingDay ? "Loading forecast…" : ""}
                          {lastOutlook && " Previous outlook shown."}
                        </span>
                      ) : count.length || delayed ? (
                        flags
                      ) : (
                        <button onClick={evidence}>
                          {day?.generatedAt
                            ? "Issued " + stamp(day.generatedAt)
                            : "Checking forecast…"}{" "}
                          <ChevronRight size={14} />
                        </button>
                      )}
                    </div>
                    {choice.outlook && choice.spot === spot.id && (
                      <SwellOutlook
                        key={today}
                        spotId={spot.id}
                        date={choice.outlook}
                        {...{ now, today, refresh }}
                        select={(outlook) => go({ outlook })}
                      />
                    )}
                    <div className="forecast-tools">
                      <div className="display-modes" role="group" aria-label="Forecast display">
                        <button
                          aria-pressed={tab === "graph"}
                          onClick={() => go({ view: "graph", compare: false }, true)}
                        >
                          <ChartSpline size={17} /> Graph
                        </button>
                        <button
                          aria-pressed={tab === "table"}
                          onClick={() => go({ view: "table", compare: false }, true)}
                        >
                          <Table2 size={16} /> Table
                        </button>
                      </div>
                      {tab === "graph" ? (
                        <button
                          className="swell-toggle"
                          onClick={() => go({ swell: !choice.swell })}
                          aria-expanded={!!choice.swell}
                          disabled={!data}
                          title="Regional swell, wave power, seasonal rank and long-period share"
                        >
                          <span>Swell &amp; energy</span>
                          {!choice.swell && <PowerPreview current={current} at={at} />}
                          <ChevronDown size={16} />
                        </button>
                      ) : (
                        <div className="table-interval" role="group" aria-label="Table interval">
                          {([1, 3] as const).map((s) => (
                            <button
                              key={s}
                              aria-pressed={stride === s}
                              onClick={() => go({ stride: s })}
                            >
                              <span>{s}h</span>
                            </button>
                          ))}
                        </div>
                      )}
                    </div>
                    {choice.session && (
                      <WindowSummary
                        {...{ current, choice, now }}
                        pending={pending || replacing}
                        offline={error || +now >= recheckAt(data)}
                        clear={() => go({ session: undefined, issue: undefined })}
                      />
                    )}
                  </div>
                  {data && tab === "graph" && (
                    <Forecast
                      expanded={!!choice.swell}
                      session={choice.session}
                      history={() => show("history")}
                      {...{ current, detail, now, slots, at, setAt, evidence }}
                    />
                  )}
                </div>
                {data && tab === "table" && (
                  <Table
                    {...{ current, slots, choice, now, outlookRetry }}
                    select={go}
                    alerts={alerts}
                    hourNoticeCount={
                      hourNotices.length !== count.length ? hourNotices.length : undefined
                    }
                  />
                )}
              </>
            ) : (
              <>
                <div className="topline">
                  <h2>Compare breaks</h2>
                  {dates}
                </div>
                {tentative(days.indexOf(date)) && <p className="outlook-coverage">Tentative forecast</p>}
                <div className="timecontrols">
                  {time}
                  <div className="tableflags">{flags}</div>
                </div>
                <Compare
                  memory={comparison}
                  readDay={readDay}
                  {...{
                    list,
                    current,
                    choice,
                    slots,
                    favorites,
                    toggle,
                    alerts,
                    days,
                    now,
                    only,
                    setOnly,
                    filters,
                    setFilters,
                  }}
                  select={go}
                />
              </>
            )}
          </div>
        )}
      </main>
      {modal && (
        <Sheet
          title={
            modal === "camera"
              ? "Beach cam"
              : modal === "breaks"
                ? "Choose a break"
                : modal === "evidence"
                  ? "Sources"
                  : modal === "guide" || modal === "history"
                    ? "Field guide"
                    : modal === "share"
                      ? "Share forecast"
                      : "NWS alerts"
          }
          close={() => show(null)}
        >
          {modal === "camera" ? (
            <Suspense fallback={<p role="status">Opening beach camera…</p>}>
              <Cam />
            </Suspense>
          ) : modal === "breaks" ? (
            <BreakList
              active={spot.id}
              {...{ list, at, favorites, toggle }}
              select={(id) => {
                show(null);
                pick(id);
                recenter((n) => n + 1);
              }}
            />
          ) : modal === "evidence" ? (
            <Evidence
              {...{ current, at, now, detail }}
              reload={() => {
                show(null);
                reload();
              }}
            />
          ) : modal === "share" ? (
            <SharePanel {...{ current, choice, now }} offline={error || pending} />
          ) : modal === "guide" || modal === "history" ? (
            <Guide
              select={(spot) => go({ spot })}
              history={modal === "history"}
              {...{ current, detail, at, setAt, catalog }}
              atlas={() => {
                show(null);
                changeTab("atlas");
              }}
            />
          ) : (
            <>
              <div className="eyebrow">
                {!row && fullDay
                  ? dayLabel(at) + " · Full day"
                  : stamp(new Date(row?.t ?? at).toISOString())}
                {!row && tab === "graph" && !fullDay && " · Rest of day"}
                {!row && tab === "compare" && (favoritesScope ? " · Favorites" : " · Coast")}
              </div>
              <Alerts items={items} list={subject} />
            </>
          )}
        </Sheet>
      )}
    </>
  );
}
