import { ChevronDown, Star, TriangleAlert } from "lucide-react";
import type { ApiSpot, CoastWindow } from "@surf/contracts";
import { cardinalDirection, surfHeightRange } from "../forecast-view";
import { noticeLabel, surfaceOf, tentative, windArrow, zone, type Notice } from "./model";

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
export function BreakPicker({ spot, open }: { spot: ApiSpot; open: () => void }) {
  return (
    <button
      className="selectspot"
      aria-label={"Select break, " + spot.name}
      aria-haspopup="dialog"
      onClick={open}
    >
      <span>{spot.name}</span>
      <ChevronDown size={22} />
    </button>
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
      {dates.map((d, i) => (
        <button
          key={d}
          data-tentative={tentative(i) || undefined}
          title={tentative(i) ? "Tentative forecast" : undefined}
          className={date === d ? "active" : ""}
          aria-pressed={date === d}
          aria-description={i === 0 && date === d ? "Follow the current hour" : undefined}
          onClick={() => choose(d)}
        >
          {i === 0 ? "Today" : (
            <>{weekday.format(new Date(d + "T12:00Z"))} <strong>{Number(d.slice(-2))}</strong></>
          )}
        </button>
      ))}
    </div>
  );
}
export function NoticeButton({
  items,
  delayed,
  open,
  scope,
  timing,
}: {
  scope?: string;
  timing?: string;
  items: Notice[];
  delayed: boolean;
  open: () => void;
}) {
  if (!items.length && !delayed) return null;
  const label = noticeLabel(items);
  const headline = [scope ?? timing, label || "Alert check delayed"].filter(Boolean).join(" · ");
  const delay = label && delayed ? " · delayed" : "";
  return (
    <button className="weather" aria-haspopup="dialog" title={headline + delay} onClick={open}>
      <span aria-hidden="true" className="notice-badge">
        {scope && <span>{scope}{!items.length && " ·"}</span>}
        {items.length > 0 && <TriangleAlert size={14} />}
        {items.length ? items.length + (delayed ? " · late" : "") : "NWS late"}
      </span>
      <span className="sr">
        {headline}
        {label && !label.includes("NWS") &&
          " · " + items.length + (items.length === 1 ? " NWS alert" : " NWS alerts")}
        {delay}
      </span>
    </button>
  );
}
export function Condition({ row }: { row?: CoastWindow }) {
  const condition = surfaceOf(row);
  return <span className={"condition " + condition}>{condition}</span>;
}
