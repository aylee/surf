import { ChevronDown, Clock3, Flag, Star } from "lucide-react";
import type { ApiSpot, CoastWindow } from "@surf/contracts";
import { cardinalDirection, surfHeightRange } from "../forecast-view";
import { clock, windArrow, zone, type Notice } from "./model";

export function Arrow({ from }: { from?: number | null }) {
  if (from == null) return null;
  return (
    <svg
      className="dir"
      role="img"
      aria-label={`From ${from} degrees (${cardinalDirection(from)})`}
      width="19"
      height="19"
      viewBox="0 0 24 24"
      style={{ transform: `rotate(${windArrow(from)}deg)` }}
    >
      <path fill="currentColor" d="M12 1 20 21 12 17 4 21Z" />
    </svg>
  );
}
export function Size({ row }: { row?: CoastWindow }) {
  const h = row?.waveHeightFt;
  if (h == null) return <>—</>;
  const [band, unit] = surfHeightRange(h).split(" ");
  return (
    <>
      {band}
      <small> {unit}</small>
    </>
  );
}
export function Favorite({
  spot,
  saved,
  toggle,
}: {
  spot: ApiSpot;
  saved: boolean;
  toggle: (s: string) => void;
}) {
  return (
    <button
      className={saved ? "star saved" : "star"}
      aria-label={`Favorite ${spot.name}`}
      aria-pressed={saved}
      onClick={() => toggle(spot.id)}
    >
      <Star size={20} fill={saved ? "currentColor" : "none"} />
    </button>
  );
}
export function BreakPicker({
  spots,
  spot,
  select,
}: {
  spots: ApiSpot[];
  spot: ApiSpot;
  select: (id: string) => void;
}) {
  return (
    <label className="selectspot">
      <span>{spot.name}</span>
      <ChevronDown size={22} />
      <select aria-label="Select break" value={spot.id} onChange={(e) => select(e.target.value)}>
        {spots.map((s) => (
          <option key={s.id} value={s.id}>
            {s.name}
          </option>
        ))}
      </select>
    </label>
  );
}
const weekday = new Intl.DateTimeFormat("en-US", { weekday: "short", timeZone: zone });
export function Dates({
  dates,
  date,
  choose,
}: {
  dates: string[];
  date: string;
  choose: (date: string) => void;
}) {
  return (
    <div className="dates">
      {dates.map((d) => (
        <button
          key={d}
          className={date === d ? "active" : ""}
          aria-pressed={date === d}
          onClick={() => choose(d)}
        >
          {weekday.format(new Date(d + "T12:00Z"))} <strong>{Number(d.slice(-2))}</strong>
        </button>
      ))}
    </div>
  );
}
export function HourPicker({
  slots,
  at,
  setAt,
}: {
  slots: number[];
  at: number;
  setAt: (n: number) => void;
}) {
  return (
    <label className="timeselect">
      <Clock3 size={16} />
      {clock(at, slots.length > 24)}
      <ChevronDown size={16} />
      <select aria-label="Forecast hour" value={at} onChange={(e) => setAt(Number(e.target.value))}>
        {slots.map((t) => (
          <option key={t} value={t}>
            {clock(t, slots.length > 24)} {slots.length === 24 ? "PT" : ""}
          </option>
        ))}
      </select>
    </label>
  );
}
export function NoticeButton({
  items,
  delayed,
  open,
}: {
  items: Notice[];
  delayed: boolean;
  open: () => void;
}) {
  if (!items.length && !delayed) return null;
  const warning = items[0]?.notice.headline.match(/^(.*?Warning)\b/i)?.[1];
  return (
    <button className="warn" onClick={open}>
      <Flag size={15} />
      {items.length ? (
        <span>
          {warning && <>{warning.length < 24 ? warning : "Warning"} · </>}
          {items.length} NWS {items.length === 1 ? "alert" : "alerts"}
          {delayed ? " · delayed" : ""}
        </span>
      ) : (
        "Alert check delayed"
      )}
    </button>
  );
}
export function Condition({ row }: { row?: CoastWindow }) {
  const condition = row?.surfaceCondition ?? "unknown";
  return <span className={"condition " + condition}>{condition}</span>;
}
