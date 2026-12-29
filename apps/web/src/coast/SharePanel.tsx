import { useEffect, useMemo, useState } from "react";
import { Copy, Check, Download, Share } from "lucide-react";
import { dayLabel } from "./timetable";
import { clock, searchDate, selectionUrl, stamp, type Break, type Selection } from "./model";
import { imageDataUrl } from "./image";
import { catalogPoint } from "./point";
import { postcard, printPostcard, type Postcard } from "./postcard";

function CopyValue({
  label,
  value,
  show = false,
}: {
  label: string;
  value: string;
  show?: boolean;
}) {
  const [message, set] = useState("");
  const copied = message === "Copied";
  return (
    <div className="copy">
      <button
        onClick={async () => {
          try {
            await navigator.clipboard.writeText(value);
            set("Copied");
          } catch {
            set("Select the text below to copy.");
          }
        }}
      >
        {copied ? <Check size={18} /> : <Copy size={18} />}
        {label}
      </button>
      <span role="status">{message}</span>
      {(show || (message && !copied)) && <code>{value}</code>}
    </div>
  );
}

function Export({ card, filename, host }: { card: Postcard; filename: string; host: string }) {
  const [png, set] = useState<{ url: string; file: File } | null>();
  const [failed, fail] = useState(false);
  useEffect(() => {
    let active = true;
    void printPostcard(card, host)
      .then(async (blob) => {
        if (!active) return;
        const url = await imageDataUrl(blob);
        if (active) set({ url, file: new File([blob], filename, { type: "image/png" }) });
      })
      .catch(() => {
        if (active) set(null);
      });
    return () => {
      active = false;
    };
  }, [card, host, filename]);
  return (
    <>
      {png ? (
        <>
          <img
            alt={[
              card.name,
              card.at,
              card.label,
              card.height,
              card.condition,
              card.confidence,
              ...card.metrics.flat(),
              ...card.advisories,
              card.caveat,
              card.issue,
              card.attribution,
            ].join(". ")}
            src={png.url}
          />
          <div className="exports">
            {navigator.canShare?.({ files: [png.file] }) && (
              <button
                onClick={async () => {
                  try {
                    await navigator.share({ files: [png.file] });
                  } catch (e) {
                    if (!(e instanceof Error && e.name === "AbortError")) fail(true);
                  }
                }}
              >
                <Share size={18} />
                Share card
              </button>
            )}
            <a href={png.url} download={filename}>
              <Download size={18} />
              Save image
            </a>
          </div>
          {failed && <p role="alert">Sharing failed. Save the image to share it manually.</p>}
        </>
      ) : (
        <p role="status">
          {png === null
            ? "Couldn’t create the image. You can still copy the link."
            : "Drawing forecast…"}
        </p>
      )}
    </>
  );
}

export function SharePanel({
  current,
  now,
  choice,
  offline,
}: {
  current: Break;
  now: Date;
  choice: Selection;
  offline: boolean;
}) {
  const { spot, day } = current;
  const { session } = choice;
  const date = searchDate(choice.date, day?.sunPhases?.lastLight, now);
  const local = location.hostname === "localhost" || location.hostname === "127.0.0.1";
  const origin = local ? "https://surf.alexlee.ai" : location.origin;
  const link =
    origin +
    "/" +
    selectionUrl({
      ...choice,
      spot: spot.id,
      // A shared window should open where its hours and filters are visible.
      view: session && (choice.view === "atlas" || choice.compare) ? "graph" : choice.view,
      compare: session ? false : choice.compare,
      issue: session ? choice.issue : local ? undefined : (day?.generatedAt ?? undefined),
    });
  const card = useMemo(() => postcard(current, choice.at, offline), [current, choice.at, offline]);
  const at = new Date(choice.at).toISOString();
  return (
    <div className="sharepanel">
      {session && (
        <p>
          Shared window ·{" "}
          <strong>
            {dayLabel(session.start)} · {clock(session.start)}–{clock(session.end)} PT
          </strong>
        </p>
      )}
      {card ? (
        <Export
          key={JSON.stringify(card)}
          card={card}
          host={new URL(origin).host}
          filename={"surf-" + spot.id + "-" + at.slice(0, 13) + "Z.png"}
        />
      ) : (
        <>
          <h2>{spot.name}</h2>
          <p>{stamp(at)} · There’s no surf estimate to draw for this hour.</p>
        </>
      )}
      <CopyValue key={link} label="Copy forecast link" value={link} />
      <p>
        {session
          ? "The link rechecks this window and its filters against the latest forecast."
          : "The link opens the latest " + (local ? "public " : "") + "forecast for this hour."}
        {choice.outlook && " It also opens the offshore swell outlook for " + dayLabel(Date.parse(choice.outlook + "T12:00Z")) + "."}
        {card && " The illustrated card captures " + clock(choice.at, true) + " only."}
      </p>
      <details>
        <summary>Connect an agent</summary>
        <p>Forecast tools are read-only. Use Streamable HTTP without a key.</p>
        <p>
          Agents can use <code>send_feedback</code> to report missing or misleading results to Surf.
        </p>
        <CopyValue label="Copy MCP address" value={origin + "/api/mcp"} show />
        <CopyValue
          label="Copy question"
          value={
            "Use Surf to compare " +
            spot.name +
            " (" +
            spot.id +
            ") with two nearby breaks for up to six hours starting " +
            at +
            ". Split calls at Pacific midnight. Give the daylight hours if any, wind, surf estimates, swell, tide, alerts and uncertainty. Flag missing data and link the hours in Pacific time."
          }
        />
        <CopyValue
          label="Copy outlook question"
          value={
            "Use Surf get_swell_outlook for " + spot.id +
            ". Compare the next two weekends by offshore swell height, period and direction. Flag missing hours and forecast uncertainty. Link each day and keep offshore swell separate from surf at the break."
          }
        />
        {catalogPoint(spot) && (
          <CopyValue
            label="Copy swell question"
            value={
              "Use Surf similar_mornings with spotId " +
              spot.id +
              " at " +
              at +
              ". Compare " +
              spot.name +
              " with nearby breaks on those same dates. Where were modeled waves smaller and how often? Give the sample counts, depths and proxy limits. Use compare_spots separately for the current forecast. Keep breaking wave faces distinct from model heights."
            }
          />
        )}
        {date !== choice.date && (
          <p>
            Searching tomorrow. There’s less than a full two-hour window of daylight left today.
          </p>
        )}
        <CopyValue
          label="Copy session search"
          value={
            "Use Surf find_windows for " +
            date +
            " in Pacific time. Search the whole coast by omitting spotIds. Start your summary with " +
            spot.name +
            " (" +
            spot.id +
            "). Find two full daylight hours with offshore wind below 10 kt, fair or clean surface and a modeled estimate from 2 ft to strictly below 5 ft. Report gaps, proxies, alert checks and all overlapping notices with the forecast links. Never loosen the filters silently."
          }
        />
      </details>
    </div>
  );
}
