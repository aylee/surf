import { windBearing } from "./point";
import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type RefObject,
} from "react";
import { ChevronLeft, ChevronRight, Flag, Moon, SlidersHorizontal, Star } from "lucide-react";
import type { CoastResponse, CoastWindow } from "@surf/contracts";
import { cardinalDirection, confidenceLabel, surfHeightRange } from "../forecast-view";
import { Arrow, Favorite, Size } from "./Controls";
import { Sheet } from "./Evidence";
import {
  area,
  checkDelayed,
  clock,
  coastAt,
  notices,
  number,
  short,
  source,
  zone,
  tideReference,
  tentative,
  type Break,
  type Selection,
} from "./model";
import {
  defaultFilters,
  findWindows,
  recheckAt,
  type Filters,
  type Miss,
  type Run,
} from "./windows";
import { floored, hourMs as hour } from "./timetable";
import "./compare.css";

type Props = {
  readDay: (date: string, signal: AbortSignal, force?: boolean) => Promise<CoastResponse>;
  memory: RefObject<{ entry: string; anchor?: number } | null>;
  only: boolean;
  setOnly: (on: boolean) => void;
  filters: Filters;
  setFilters: (value: Filters) => void;
  list: Break[];
  current: Break;
  choice: Selection;
  slots: number[];
  favorites: string[];
  toggle: (id: string) => void;
  select: (change: Partial<Selection>, push?: boolean) => void;
  alerts: (b: Break, t: number) => void;
  days: string[];
  now: Date;
};
const dayLabel = new Intl.DateTimeFormat("en-US", {
  month: "short",
  day: "numeric",
  timeZone: zone,
});
const longDay = new Intl.DateTimeFormat("en-US", {
  weekday: "long",
  month: "short",
  day: "numeric",
  timeZone: zone,
});
const nameOf = (b: Break) => short(b.spot.name).replace(" State Beach", "");
const sizeOf = (w?: CoastWindow) =>
  w?.waveHeightFt == null ? "—" : surfHeightRange(w.waveHeightFt).replace(" ft", "");
const paths = { clean: "M1 5H15", fair: "M1 5Q4 0 8 5T15 5", choppy: "M1 7L4 2L8 7L12 2L15 7" };
function Surface({ value }: { value?: CoastWindow["surfaceCondition"] }) {
  return !value || value === "unknown" ? (
    <span>?</span>
  ) : (
    <svg viewBox="0 0 16 10" width="14" height="10" fill="none" aria-hidden="true">
      <path
        d={paths[value]}
        stroke="currentColor"
        strokeWidth="1.9"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function Reading({
  current,
  choice,
  toggle,
  favorites,
  alerts,
  open,
}: Props & { open: () => void }) {
  const { window: w, spot } = current;
  const wind = windBearing(current);
  const { at } = choice;
  const warnings = notices([current], at, at + hour);
  const late = checkDelayed(current);
  const inputs = Object.entries(w?.sourceStatus ?? {})
    .filter(([, s]) => s !== "fresh")
    .map(([k, status]) => k + " " + status);
  return (
    <div className="reading">
      <div className="identity">
        <Favorite spot={spot} saved={favorites.includes(spot.id)} toggle={toggle} />
        <div aria-live="polite">
          <strong>{nameOf(current)}</strong>
          <small>
            {dayLabel.format(at)} · {clock(at, true)}
          </small>
        </div>
        <button onClick={open}>
          Forecast <ChevronRight size={16} />
        </button>
      </div>
      <div className="measures">
        <span>
          Surf est.
          <b>
            <Size row={w} />
          </b>
          <span>
            <Surface value={w?.surfaceCondition} /> {w?.surfaceCondition ?? "Unknown"}
          </span>
        </span>
        <span>
          {w?.windGustKt != null ? "Wind / gust" : "Wind"}
          <b className="comparewind">
            {number(w?.windSpeedKt)}
            {w?.windGustKt != null && <span>/{number(w.windGustKt)}</span>} <small>kt</small>
          </b>
          <span>
            <Arrow from={wind.from} /> {wind.label}
          </span>
        </span>
        <span title={spot.sourceMap.coopsTide.name + " · " + (w?.tideTrend ?? "No trend")}>
          Tide
          <b>
            {number(w?.tideFt, 1)}{" "}
            <small>
              ft{" "}
              <span aria-label={w?.tideTrend ?? undefined} role="img">
                {w?.tideTrend === "rising"
                  ? "↗"
                  : w?.tideTrend === "falling"
                    ? "↘"
                    : w?.tideTrend === "steady"
                      ? "→"
                      : ""}
              </span>
            </small>
          </b>
          {tideReference(spot)}
        </span>
        <span>
          Peak
          <b>
            {number(w?.peakPeriodSec)} <small>s</small>
          </b>
          <span>
            <Arrow from={w?.primaryDirectionDeg} />{" "}
            {cardinalDirection(w?.primaryDirectionDeg ?? null)}
          </span>
        </span>
      </div>
      <div className="checks">
        <span>
          {w ? source(w) + " · " + confidenceLabel(w.confidence) + " confidence" : "No reading"}
          {!!inputs.length && <strong> · {inputs.join(", ")}</strong>}
        </span>
        <button
          className={warnings.length || late ? "caution" : ""}
          onClick={() => alerts(current, at)}
        >
          <Flag size={13} />
          {late && !warnings.length
            ? "NWS delayed"
            : warnings.length +
              (warnings.length === 1 ? " NWS alert" : " NWS alerts") +
              (late ? " · delayed" : "")}
        </button>
      </div>
    </div>
  );
}

export function Compare(props: Props) {
  const {
    list,
    current,
    choice: { at, date },
    slots,
    favorites,
    select,
    toggle,
    days,
    now,
  } = props;
  const { only, setOnly, filters, setFilters, readDay } = props;
  const [finder, show] = useState(false);
  const saved = list.filter((b) => favorites.includes(b.spot.id));
  const id = current.spot.id;
  // Keep the starting break and its neighbors in sight on a phone. Reordering
  // while tapping cells would move the next target under the user's finger.
  const [entry] = useState(() => {
    const initial =
      list.find((b) => b.spot.id === history.state?.comparison?.entry)?.spot ?? current.spot;
    return { id: initial.id, area: area(initial) };
  });
  const rank = (b: Break) => (b.spot.id === entry.id ? 0 : area(b.spot) === entry.area ? 1 : 2);
  const rows = [...(only ? saved : list)].sort((a, b) => rank(a) - rank(b));
  const star = (spot: string) => {
    toggle(spot);
    const next = saved.find((b) => b.spot.id !== spot);
    if (only && next) select({ spot: next.spot.id });
  };
  useEffect(() => {
    if (saved.length && !favorites.includes(id)) setOnly(false);
  }, [id, favorites]);
  const frame = useRef<HTMLDivElement>(null);
  const [measured, resize] = useState(0);
  const width = measured || 300;
  useLayoutEffect(() => {
    if (!window.ResizeObserver) {
      resize(frame.current?.clientWidth || 300);
      return;
    }
    const observer = new ResizeObserver(([entry]) => resize(entry!.contentRect.width));
    observer.observe(frame.current!);
    return () => observer.disconnect();
  }, []);
  const count = Math.min(
    slots.length,
    Math.max(3, Math.floor((width - (width < 620 ? 108 : 148)) / 54)),
  );
  const [anchor, setAnchor] = useState<number | undefined>(() => history.state?.comparison?.anchor);
  const clamp = (i: number) => Math.max(0, Math.min(slots.length - count, i));
  const index = slots.indexOf(at),
    start = anchor == null ? -1 : slots.indexOf(anchor);
  const left =
    start >= 0 && index >= start && index < start + count ? clamp(start) : clamp(index - 1);
  const times = slots.slice(left, left + count);
  useLayoutEffect(() => {
    // The first ResizeObserver report establishes how many hours fit.
    if (!measured) return;
    props.memory.current = { entry: entry.id, anchor: times[0] };
    setAnchor(times[0]);
  }, [times[0], measured, entry, props.memory]);
  const page = (delta: number) => {
    const next = clamp(left + delta * count);
    setAnchor(slots[next]);
    select({ at: slots[next + index - left] });
  };
  const reveal = (run?: Run, day = date) => {
    show(false);
    select(
      {
        view: "graph",
        compare: false,
        spot: run?.id ?? id,
        ...(run && {
          at: run.start,
          issue: run.issue,
          stride: 1,
          session: { start: run.start, end: run.end, filters },
        }),
        date: day,
      },
      true,
    );
    window.scrollTo(0, 0);
  };
  const navigate = (e: KeyboardEvent, row: number, time: number) => {
    const col = slots.indexOf(time);
    if (!["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(e.key)) return;
    e.preventDefault();
    const dy = e.key === "ArrowDown" ? 1 : e.key === "ArrowUp" ? -1 : 0;
    const dx = e.key === "ArrowRight" ? 1 : e.key === "ArrowLeft" ? -1 : 0;
    const spot = rows[row + dy]?.spot.id;
    const to = slots[col + dx];
    if (!spot || to == null) return;
    select({ spot, at: to });
    requestAnimationFrame(() =>
      frame.current?.querySelector<HTMLButtonElement>('.cell[aria-pressed="true"]')?.focus(),
    );
  };
  const sun = current.day?.sunPhases;
  const repeated = (t: number) => slots.length > 24 && clock(t) === "1am";
  const template = { gridTemplateColumns: "var(--label) repeat(" + count + ",minmax(0,1fr))" };
  return (
    <div className="compare" ref={frame}>
      <div className="scope">
        <button aria-pressed={!only} onClick={() => setOnly(false)}>
          All {list.length}
        </button>
        <button
          aria-pressed={only}
          onClick={() => {
            setOnly(true);
            if (saved.length && !favorites.includes(id)) select({ spot: saved[0]!.spot.id });
          }}
        >
          <Star size={15} />
          Favorites {saved.length}
        </button>
        <button disabled={!rows.length} onClick={() => show(true)}>
          <SlidersHorizontal size={16} />
          Find windows
        </button>
      </div>
      <div className="station">
        <Reading {...props} toggle={star} open={() => reveal()} />
        <div className="keyline">
          <b>
            <span>Surf </span>ft · <span>Wind </span>kt
          </b>
          {rows.some((b) =>
            b.day?.windows.some(
              (w) => w.sourceStatus.wave !== "fresh" || w.sourceStatus.wind !== "fresh",
            ),
          ) && <span className="key-stale">* Late / missing</span>}
        </div>
        <div className="times" style={template}>
          <div>
            <button aria-label="Earlier hours" disabled={!left} onClick={() => page(-1)}>
              <ChevronLeft size={19} />
            </button>
            PT
            <button
              aria-label="Later hours"
              disabled={left + count >= slots.length}
              onClick={() => page(1)}
            >
              <ChevronRight size={19} />
            </button>
          </div>
          {times.map((t) => {
            const night = sun && (t < Date.parse(sun.firstLight) || t > Date.parse(sun.lastLight));
            const isNow = t === floored(now);
            return (
              <button
                key={t}
                onClick={() => select({ at: t })}
                aria-pressed={t === at}
                aria-current={isNow ? "time" : undefined}
                aria-label={clock(t, true) + (isNow ? ", now" : "")}
              >
                {clock(t)}
                <small>
                  {repeated(t)
                    ? clock(t, true).slice(-3)
                    : isNow
                      ? "Now"
                      : night && <Moon size={12} />}
                </small>
              </button>
            );
          })}
        </div>
      </div>
      {!rows.length && <p>Star a break above to compare favorites.</p>}
      {rows.map((b, i) => {
        const spot = b.spot.id;
        const samples = new Map(b.day?.windows.map((w) => [Date.parse(w.forecastAt), w]));
        return (
          <div key={spot}>
            {(!i || area(rows[i - 1]!.spot) !== area(b.spot)) && <h3>{area(b.spot)}</h3>}
            <div className="line" style={template}>
              <button
                className="breakname"
                aria-pressed={spot === id}
                onClick={() => select({ spot })}
              >
                {nameOf(b)}
                <small>
                  {source(b.window)}{" "}
                  {favorites.includes(spot) && <Star size={11} fill="currentColor" />}
                </small>
              </button>
              {times.map((t) => {
                const w = samples.get(t);
                const chosen = spot === id && t === at;
                const status = w?.surfaceCondition ?? "unknown";
                const stale =
                  w && [w.sourceStatus.wind, w.sourceStatus.wave].some((s) => s !== "fresh");
                const wind = windBearing({ spot: b.spot, window: w });
                const summary = w
                  ? [
                      sizeOf(w) + " ft",
                      number(w.windSpeedKt) + " kt " + wind.label,
                      status,
                      stale && "check sources",
                    ]
                      .filter(Boolean)
                      .join(", ")
                  : "Missing";
                return (
                  <button
                    key={t}
                    className="cell"
                    data-surface={status}
                    data-hour={t === at}
                    aria-pressed={chosen}
                    tabIndex={t === at ? 0 : -1}
                    aria-label={[b.spot.name, clock(t, true), summary, chosen && "Open forecast"]
                      .filter(Boolean)
                      .join(", ")}
                    onClick={() => (chosen ? reveal() : select({ spot, at: t }))}
                    onKeyDown={(e) => navigate(e, i, t)}
                  >
                    {w ? (
                      <>
                        <b>
                          {sizeOf(w)}
                          {stale && <sup>*</sup>}
                        </b>
                        <span>
                          <Arrow from={wind.from} />
                          {number(w.windSpeedKt)}{" "}
                          {status !== "unknown" && <Surface value={status} />}
                        </span>
                      </>
                    ) : (
                      "—"
                    )}
                  </button>
                );
              })}
            </div>
          </div>
        );
      })}
      <p>
        Surf estimates in feet. Arrows show wind travel. * Delayed or missing inputs. Tap the
        selected hour again to open its forecast.
      </p>
      {finder && (
        <Sheet title="Find windows" close={() => show(false)}>
          <Finder {...{ rows, days, only, now, filters, setFilters, reveal, readDay }} />
        </Sheet>
      )}
    </div>
  );
}

function range(values: number[]) {
  const low = number(Math.min(...values), 1),
    high = number(Math.max(...values), 1);
  return low === high ? low : low + "–" + high;
}
function Result({ item, open, disabled }: { item: Run; open: () => void; disabled: boolean }) {
  const { samples, start, end, name, alerts, gust } = item;
  const confidence = confidenceLabel(Math.min(...samples.map((w) => w.confidence)));
  const surfaces = Array.from(new Set(samples.map((w) => w.surfaceCondition)));
  const sources = Array.from(new Set(samples.map(source)));
  return (
    <button className="run" onClick={open} disabled={disabled}>
      <span>
        <b>{short(name)}</b>
        <b>
          {clock(start)}–{clock(end)}
        </b>
      </span>
      <span>
        {surfaces.join(" / ")}
        <strong>
          {range(samples.map((w) => w.waveHeightFt))} ft ·{" "}
          {range(samples.map((w) => w.windSpeedKt))} kt
        </strong>
      </span>
      <span>
        {gust.maxKt === null ? "Gusts unreported" : "Gusts to " + number(gust.maxKt, 1) + " kt"}
        {gust.reportedHours > 0 && gust.reportedHours !== samples.length && (
          <span>
            {gust.reportedHours} of {samples.length}h reported
          </span>
        )}
      </span>
      <span>
        {sources.join(" / ")} · {confidence.toLowerCase()} confidence
      </span>
      {alerts.length > 0 && (
        <span className="caution">
          <Flag size={13} /> {alerts.join(" · ")}
        </span>
      )}
      {!disabled && <ChevronRight size={16} />}
    </button>
  );
}

function Misses({ misses, filters }: { misses: Miss[]; filters: Filters }) {
  if (!misses.length) return null;
  return (
    <details className="misses">
      <summary>
        Why {misses.length === 1 ? "one break" : misses.length + " breaks"} didn’t match
      </summary>
      <p>Each hour can fail more than one filter. Missing or stale hours interrupt a window.</p>
      {misses.map(({ name, checked, gaps, longest, excluded: f }) => {
        const reasons = [
          f.belowMinimum && "Below " + filters.minimum + " ft · " + f.belowMinimum + "h",
          f.atOrAboveLimit && "At least " + filters.size + " ft · " + f.atOrAboveLimit + "h",
          f.windSpeed && "Wind ≥ " + filters.wind + " kt · " + f.windSpeed + "h",
          f.gust && "Gust ≥ " + filters.gust + " kt · " + f.gust + "h",
          f.gustUnavailable && "Gusts unreported · " + f.gustUnavailable + "h",
          f.windDirection && "Wind wasn’t offshore · " + f.windDirection + "h",
          f.surface &&
            (filters.surface === "fair" ? "Choppy" : "Fair or choppy") + " · " + f.surface + "h",
        ].filter(Boolean);
        return (
          <div key={name}>
            <b>{name}</b>
            <p>
              {checked}h checked{gaps > 0 && " · " + gaps + "h unavailable"} ·{" "}
              {longest ? "Longest match " + longest + "h" : "No qualifying hours"}
            </p>
            {!!reasons.length && (
              <ul>
                {reasons.map((reason) => (
                  <li key={String(reason)}>{reason}</li>
                ))}
              </ul>
            )}
          </div>
        );
      })}
    </details>
  );
}

function Finder({
  rows,
  days,
  now,
  only,
  filters,
  setFilters,
  reveal,
  readDay,
}: {
  readDay: Props["readDay"];
  rows: Break[];
  days: string[];
  only: boolean;
  now: Date;
  filters: Filters;
  setFilters: (f: Filters) => void;
  reveal: (run: Run, date: string) => void;
}) {
  type Read = { data?: CoastResponse; status: "checking" | "failed" | "ok" };
  const [results, setResults] = useState<Record<string, Read>>({});
  const [retryDates, retry] = useState<string[]>([]);
  const period = days.join(",");
  useEffect(() => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort("timeout"), 25000);
    let live = true;
    const datesToRead = period.split(",");
    setResults((r) =>
      Object.fromEntries(
        datesToRead.map((date) => [date, { data: r[date]?.data, status: "checking" as const }]),
      ),
    );
    queueMicrotask(() => {
      if (!live) return;
      // A date reads the entire coast. Bound simultaneous queries and fill
      // the earliest days first, leaving individual failures retryable.
      const queue = datesToRead.slice();
      async function nextDay() {
        while (live && queue.length) {
          const d = queue.shift()!;
          const response = await readDay(d, controller.signal, retryDates.includes(d)).catch(
            () => null,
          );
          if (live)
            setResults((r) => ({
              ...r,
              [d]: response
                ? { status: "ok", data: response }
                : { status: "failed", data: r[d]?.data },
            }));
        }
      }
      void Promise.all([nextDay(), nextDay()]).finally(() => clearTimeout(timer));
    });
    return () => {
      live = false;
      clearTimeout(timer);
      controller.abort();
    };
  }, [period, retryDates, readDay]);
  const [elapsed, advance] = useState(0);
  const clockNow = elapsed > +now ? new Date(elapsed) : now;
  const spots = rows.map((b) => b.spot);
  const dates = days.map((d) => {
    const response = results[d]?.data;
    return (
      response && findWindows(d, coastAt(spots, response, +clockNow, clockNow), clockNow, filters)
    );
  });
  const incomplete = days.filter((date, i) => {
    const day = dates[i];
    const status = results[date]?.status;
    // A provider may only cover part of a tentative date. Keep its gap
    // counts below, and offer retries for failed requests on any date.
    const data = results[date]?.data;
    const unpublished = data && spots.some((spot) => {
      const row = data.spots.find((s) => s.spotId === spot.id);
      return !row || row.status === "invalid" || (row.status === "missing" && !row.generationId);
    });
    return status === "failed" || unpublished || (!tentative(i) && (day?.gaps || day?.unavailable));
  });
  const partial = incomplete.length > 0;
  const limited = dates.some((day, i) => tentative(i) && (day?.gaps || day?.unavailable));
  const loading = days.some((date) => !results[date] || results[date]?.status === "checking");
  useEffect(() => {
    if (loading) return;
    const legacy = Object.keys(results).filter(
      (d) => results[d]?.status === "ok" && Number.isFinite(recheckAt(results[d]?.data)),
    );
    if (!legacy.length) return;
    const expiry = Math.min(...legacy.map((d) => recheckAt(results[d]?.data)));
    const timer = setTimeout(
      () => {
        // Returning to a hidden page triggers a global refresh.
        if (!document.hidden) retry(legacy);
      },
      Math.max(0, expiry - Date.now()),
    );
    return () => clearTimeout(timer);
  }, [results, loading]);
  const count = dates.reduce(
    (total, d, i) => total + (results[days[i]!]?.status === "ok" ? (d?.runs.length ?? 0) : 0),
    0,
  );
  const control = (
    key: keyof Filters,
    label: string,
    choices: (string | number)[],
    unit: string,
  ) => (
    <label>
      {label}
      <select
        value={filters[key]}
        onChange={(e) => {
          const value = e.target.value;
          setFilters(
            key === "surface"
              ? { ...filters, surface: value === "clean" ? "clean" : "fair" }
              : key === "direction"
                ? { ...filters, direction: value === "offshore" ? "offshore" : "any" }
                : { ...filters, [key]: Number(value) },
          );
        }}
      >
        {[...new Set([...choices, filters[key]])].map((v) => (
          <option
            key={v}
            value={v}
            disabled={
              (key === "size" && +v <= filters.minimum) || (key === "minimum" && +v >= filters.size)
            }
          >
            {v === "any"
              ? "Any"
              : v === "offshore"
                ? "Offshore"
                : key === "minimum"
                  ? v + " ft+"
                  : v === Infinity
                    ? "No limit"
                    : v === "fair"
                      ? "Fair or clean"
                      : v === "clean"
                        ? "Clean"
                        : key === "duration"
                          ? v + "h+"
                          : "< " + v + unit}
          </option>
        ))}
      </select>
    </label>
  );
  return (
    <div className="finder">
      {elapsed > +now && <p role="status">That window has started. Showing later hours.</p>}
      <p>
        {only ? "Favorites" : "All coast"} · {spots.length}{" "}
        {spots.length === 1 ? "break" : "breaks"} · Daylight · Pacific time
      </p>
      <div className="limits">
        {control("duration", "Duration", [1, 2, 3, 4, 5, 6], "")}
        {control("surface", "Surface", ["fair", "clean"], "")}
        {control("wind", "Wind", [6, 8, 10, 12, 15, 20], " kt")}
        {control("gust", "Gusts", [Infinity, 10, 15, 20, 25, 30], " kt")}
        {control("direction", "Wind direction", ["any", "offshore"], "")}
        <button className="resetlimits" onClick={() => setFilters(defaultFilters)}>
          Reset filters
        </button>
        {control("minimum", "Minimum surf", [0, 1, 2, 3, 4, 5, 6, 8], " ft")}
        {control("size", "Upper limit", [Infinity, 3, 4, 5, 6, 7, 8, 10], " ft")}
      </div>
      {Number.isFinite(filters.gust) && <p>Hours without a gust forecast are excluded.</p>}
      <div className="total" role="status">
        {count} {count === 1 ? "window" : "windows"}
        {loading && " · Checking…"}
        {partial ? " · Incomplete data" : limited && " · Limited coverage on tentative days"}
        {partial && !loading && <button onClick={() => retry(incomplete)}>Retry</button>}
      </div>
      {dates.map((result, i) => {
        const date = days[i]!;
        const status = results[date]?.status;
        return (
          <section key={date}>
            <h3>
              {longDay.format(Date.parse(date + "T12:00Z"))}
              {tentative(i) && <small> · Tentative</small>}
            </h3>
            {!result ? (
              <p>{status === "failed" ? "Couldn’t verify this forecast." : "Checking…"}</p>
            ) : (
              <>
                {status !== "ok" && (
                  <p className="previous">
                    {status === "failed" ? "Refresh failed" : "Refreshing…"} · Previous forecast
                  </p>
                )}
                {!result.runs.length && (
                  <p>
                    {result.checked
                      ? "No full window met your filters."
                      : result.gaps || result.unavailable
                        ? "No usable daylight hours."
                        : "No full daylight hours left."}
                  </p>
                )}
                {!!result.unavailable && (
                  <p>
                    {result.unavailable} of {spots.length} breaks unavailable.
                  </p>
                )}
                {!!result.gaps && (
                  <p>
                    {result.gaps} hourly {result.gaps === 1 ? "reading" : "readings"} missing or
                    stale.
                  </p>
                )}
                {result.runs.map((item) => (
                  <Result
                    key={item.id + item.start}
                    item={item}
                    disabled={status !== "ok"}
                    open={() => {
                      const click = Date.now();
                      if (click > item.start) advance(click);
                      if (click >= recheckAt(results[date]?.data)) retry([date]);
                      else if (click <= item.start) reveal(item, date);
                    }}
                  />
                ))}
                <Misses misses={result.misses} filters={filters} />
              </>
            )}
          </section>
        );
      })}
      <p>
        Each full hour must be ahead of you, fall between first and last light and have fresh wind
        and wave data. Filters use unrounded estimates. The ranges shown are rounded to tenths.
        Alerts cover the full window. Tap to highlight those hours up to, but excluding, the end time.
      </p>
    </div>
  );
}
