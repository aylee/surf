import { useEffect, useState } from "react";
import { ChartSpline, Columns3, Map, RefreshCw, Table2, Info } from "lucide-react";
import {
  CoastResponseSchema,
  SpotsResponseSchema,
  type CoastResponse,
  type ApiSpot,
} from "@surf/contracts";
import { Atlas } from "./Atlas";
import { Table } from "./Table";
import { Charts } from "./Charts";
import { Alerts, Evidence, Sheet } from "./Evidence";
import { BreakPicker, Dates, Favorite, HourPicker, NoticeButton } from "./Controls";
import {
  area,
  resolveBreak,
  forecastDates,
  moveDay,
  readSelection,
  selectionUrl,
  checkDelayed,
  coastAt,
  hoursOf,
  notices,
  stamp,
  type Selection,
  type Break,
} from "./model";

const tabs = [
  ["Atlas", "atlas", Map],
  ["Table", "table", Table2],
  ["Compare", "compare", Columns3],
  ["Charts", "graph", ChartSpline],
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
type Panel = "evidence" | "alerts" | { id: string; t: number };
const initial = () => readSelection(window.location.search);
export function SurfApp() {
  const [choice, choose] = useState(initial);
  const [favorites, setFavorites] = useState<string[]>(saved);
  const [catalog, setCatalog] = useState<ApiSpot[]>([]);
  const [data, setData] = useState<CoastResponse>();
  const [now, setNow] = useState(() => new Date());
  const [loaded, setLoaded] = useState<Date>();
  const [error, setError] = useState(false);
  const [refresh, request] = useState(0);
  const [pending, setPending] = useState(true);
  const [modal, show] = useState<Panel | null>(null);
  const [invalid, setInvalid] = useState(false);
  const [reset, recenter] = useState(0);
  const { view, date, at, compare, stride } = choice;
  const days = forecastDates(now);
  const slots = hoursOf(date);
  const go = (change: Partial<Selection>, push = false) => {
    const s = { ...choice, ...change };
    if (s.spot !== choice.spot || s.date !== choice.date) delete s.issue;
    setInvalid(false);
    if (push && location.search !== selectionUrl(s)) history.pushState(null, "", selectionUrl(s));
    choose(s);
  };
  const reload = () => {
    setNow(new Date());
    request((n) => n + 1);
  };
  useEffect(() => {
    const pop = () => {
      setInvalid(false);
      choose(initial());
      show(null);
      recenter((n) => n + 1);
    };
    const awake = () => {
      if (!document.hidden) reload();
    };
    const countdown = setInterval(() => setNow(new Date()), 60000);
    const fetchTimer = setInterval(awake, 300000);
    document.addEventListener("visibilitychange", awake);
    window.addEventListener("popstate", pop);
    window.addEventListener("online", awake);
    return () => {
      clearInterval(countdown);
      clearInterval(fetchTimer);
      window.removeEventListener("popstate", pop);
      window.removeEventListener("online", awake);
      document.removeEventListener("visibilitychange", awake);
    };
  }, []);
  useEffect(() => {
    if (!days.includes(date)) {
      choose((c) => ({ ...c, date: days[0]!, at: moveDay(now.getTime(), days[0]!) }));
      show(null);
    }
  }, [days[0], date]);
  useEffect(() => {
    const signal = new AbortController();
    const timeout = setTimeout(() => signal.abort("timeout"), 25000);
    async function load() {
      setPending(true);
      const get = async (path: string) => {
        const response = await fetch(path, { signal: signal.signal, cache: "no-store" });
        if (!response.ok) throw new Error("Forecast unavailable");
        return response.json();
      };
      const [spots, forecast] = await Promise.all([get("/api/spots"), get("/api/coast?date=" + date)]);
      const catalog = SpotsResponseSchema.parse(spots).spots;
      const coast = CoastResponseSchema.parse(forecast);
      if (coast.date !== date || !catalog.length) throw new Error("Unexpected forecast");
      if (signal.signal.aborted) return;
      setCatalog(catalog);
      setData(coast);
      setLoaded(new Date());
      setError(false);
    }
    const active = () => !signal.signal.aborted || signal.signal.reason === "timeout";
    void load()
      .catch(() => {
        if (active()) setError(true);
      })
      .finally(() => {
        clearTimeout(timeout);
        if (active()) setPending(false);
      });
    return () => {
      clearTimeout(timeout);
      signal.abort();
    };
  }, [date, refresh]);
  useEffect(() => {
    const match = resolveBreak(catalog, choice.spot);
    if (catalog.length && match?.id !== choice.spot) {
      if (!match) setInvalid(true);
      choose((c) => ({
        ...c,
        issue: match ? c.issue : undefined,
        spot: match?.id ?? catalog.find((s) => s.id === "obsf-north")?.id ?? catalog[0]!.id,
      }));
    } else if (catalog.length && location.search !== selectionUrl(choice))
      history.replaceState(null, "", selectionUrl(choice));
    document.body.dataset.page = view === "graph" ? "charts" : view;
  }, [choice, catalog, view]);
  function toggle(id: string) {
    const updated = favorites.includes(id) ? favorites.filter((s) => s !== id) : [...favorites, id];
    setFavorites(updated);
    try {
      localStorage.setItem(savedKey, JSON.stringify(updated));
    } catch {
      /* Keep this session usable. */
    }
  }
  const list = coastAt(catalog, data?.date === date ? data : undefined, at, now);
  const current = list.find((b) => b.spot.id === choice.spot) ?? list[0];
  const tab = view === "table" && compare ? "compare" : view;
  const changeTab = (name: (typeof tabs)[number][1]) => {
    go({ view: name === "compare" ? "table" : name, compare: name === "compare" }, true);
    window.scrollTo(0, 0);
  };
  const nav = (
    <header id="nav">
      <a href="#main" className="skip">
        Skip to forecast
      </a>
      <button className="brand" onClick={() => changeTab("atlas")} aria-label="Surf home">
        <svg aria-hidden="true" viewBox="0 0 46 32" width="43" height="31" fill="currentColor">
          <path d="M1 24C8 22 9 7 22 4q11-3 20 8c-10-5-17-2-17 5 0 6 9 6 18 2-2 5-6 8-13 8-10 0-14-5-13-12C12 22 7 25 1 24Z" />
          <path d="M2 28c10 0 11-4 13-6 2 5 6 7 15 8H2Z" />
        </svg>
        <b>Surf</b>
      </button>
      <nav aria-label="Forecast views">
        {tabs.map(([label, name, Icon]) => (
          <button
            key={name}
            aria-current={tab === name ? "page" : undefined}
            className={tab === name ? "active" : ""}
            onClick={() => changeTab(name)}
          >
            <Icon size={17} />
            {label}
          </button>
        ))}
      </nav>
      <div className="navend">
        <button className="replay" aria-label="Refresh forecasts" disabled={pending} onClick={reload}>
          <RefreshCw size={15} />
          {pending ? "Updating…" : loaded ? "Checked " + checkedAt.format(loaded) : "Retry"}
        </button>
        <button className="review" onClick={() => show("evidence")} disabled={!current}>
          <Info size={16} />
          Sources
        </button>
      </div>
    </header>
  );
  const retry = (
    <div className="retry" role="alert">
      Refresh failed.{" "}
      {current && data?.date === date
        ? "Showing the last available forecast."
        : "Forecast unavailable."}{" "}
      <button onClick={reload}>Retry</button>
    </div>
  );
  if (!current)
    return (
      <>
        {nav}
        <main id="main" className="empty">
          {error ? retry : <p role="status">Loading coastal forecasts…</p>}
        </main>
      </>
    );
  const { spot, day } = current;

  const setAt = (at: number) => go({ at });
  const pick = (spot: string) => go({ spot });
  const picker = (
    <div className="spotname">
      <BreakPicker
        spot={spot}
        spots={list.map((b) => b.spot)}
        select={(id) => {
          pick(id);
          recenter((n) => n + 1);
        }}
      />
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
  const scope = tab === "compare" ? list : [current];
  const single = view === "atlas" || tab === "compare";
  const interval = [single ? at : slots[0]!, single ? at + 3600000 : slots.at(-1)! + 3600000] as const;
  const count = notices(scope, ...interval);
  const delayed = scope.some(checkDelayed);
  const row = typeof modal === "object" && modal ? modal : null;
  const subject = row ? list.filter((s) => s.spot.id === row.id) : scope;
  const items = row ? notices(subject, row.t, row.t + 3600000) : count;
  const flags = <NoticeButton items={count} delayed={delayed} open={() => show("alerts")} />;
  const issues = Object.entries(current.window?.sourceStatus ?? {})
    .filter(([, s]) => s === "stale")
    .map(([name]) => name);
  if (current.window?.regionalSwell?.freshness === "late") issues.push("swell");
  const changedIssue =
    choice.issue && day?.generatedAt && Date.parse(choice.issue) !== Date.parse(day.generatedAt);
  const status = error ? (
    retry
  ) : invalid ? (
    <button className="retry" onClick={() => setInvalid(false)}>
      Unknown break. Showing {spot.name}. Dismiss
    </button>
  ) : changedIssue ? (
    <button className="retry" onClick={() => go({ issue: undefined })}>
      Forecast changed since this link was created. Showing {stamp(day.generatedAt)}. Dismiss
    </button>
  ) : data?.date !== date ? (
    <div role="status" className="retry">
      Loading forecast…
    </div>
  ) : day?.status !== "available" ? (
    <div role="status" className="retry">
      Forecast unavailable at {spot.name}.
    </div>
  ) : issues.length ? (
    <button className="retry" onClick={() => show("evidence")}>
      Late updates · {issues.join(", ")}
    </button>
  ) : null;
  return (
    <>
      {nav}
      <main id="main" aria-busy={pending}>
        <h1 className="sr">{spot.name} surf forecast</h1>
        {status}
        {view === "atlas" ? (
          <Atlas
            key={reset}
            {...{ list, current, slots, at, setAt, pick, favorites, toggle, dates, picker, flags }}
            switchView={changeTab}
            evidence={() => show("evidence")}
          />
        ) : (
          <div className={view === "graph" ? "nightmode shell" : "matrix shell"}>
            <div className="topline">
              <div>
                <div className="eyebrow">
                  {area(spot)} &nbsp; / &nbsp; {tab === "compare" ? "Compare breaks" : "California"}
                </div>
                {picker}
              </div>
              {dates}
            </div>
            <div className="toolrow">
              <HourPicker slots={slots} at={at} setAt={setAt} />
              {view === "table" && (
                <div className="seg">
                  {([false, true] as const).map((b) => (
                    <button
                      key={+b}
                      className={compare === b ? "active" : ""}
                      aria-pressed={compare === b}
                      onClick={() => changeTab(b ? "compare" : "table")}
                    >
                      {b ? "Compare breaks" : "One break"}
                    </button>
                  ))}
                </div>
              )}
              <div className="right">
                {flags}
                {tab === "table" && (
                  <div className="seg steps">
                    {([1, 3] as const).map((s) => (
                      <button
                        key={s}
                        className={stride === s ? "active" : ""}
                        aria-pressed={stride === s}
                        onClick={() => go({ stride: s })}
                      >
                        {s}h
                      </button>
                    ))}
                  </div>
                )}
              </div>
            </div>
            {view === "graph" ? (
              <Charts current={current} slots={slots} at={at} onSelect={setAt} />
            ) : (
              <Table
                {...{ list, current, slots, choice }}
                select={go}
                alerts={(b: Break, t) => show({ id: b.spot.id, t })}
              />
            )}
          </div>
        )}
      </main>
      {modal && (
        <Sheet title={modal === "evidence" ? "Sources" : "NWS alerts"} close={() => show(null)}>
          {modal === "evidence" ? (
            <Evidence
              current={current}
              at={at}
              now={now}
              reload={() => {
                show(null);
                reload();
              }}
            />
          ) : (
            <Alerts items={items} list={subject} />
          )}
        </Sheet>
      )}
    </>
  );
}
