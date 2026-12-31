import { windBearing } from "./point";
import { cardinalDirection, surfHeightRange } from "../forecast-view";
import { artFor } from "./field";
import {
  area,
  checkDelayed,
  noticeLabel,
  notices,
  number,
  source,
  stamp,
  surfaceOf,
  zone,
  tideReference,
  type Break,
} from "./model";
import { hourMs } from "./timetable";

const target = new Intl.DateTimeFormat("en-US", {
  weekday: "short",
  month: "short",
  day: "numeric",
  year: "numeric",
  hour: "numeric",
  timeZoneName: "short",
  timeZone: zone,
});
const units = (value: number | null, unit: string, precision = 0) =>
  value == null ? "—" : number(value, precision) + " " + unit;
const titleCase = (s?: string | null) => (s ? s[0]!.toUpperCase() + s.slice(1) : "—");

export function postcard(current: Break, at: number, offline: boolean) {
  const { day, spot, window: w } = current;
  const wind = windBearing(current);
  if (
    !day?.generatedAt ||
    day.status !== "available" ||
    !w ||
    Date.parse(w.forecastAt) !== at ||
    w.waveHeightFt == null ||
    !w.waveState
  )
    return;
  const alerts = notices([current], at, at + hourMs);
  const late = Object.entries(w.sourceStatus)
    .filter(([, v]) => v === "stale")
    .map(([key]) => key);
  const status = [
    checkDelayed(current) ? "Alert check delayed" : "",
    offline ? "Update unconfirmed" : "",
  ]
    .filter(Boolean)
    .join("   /   ");
  const advisories = [alerts.length ? "NWS · " + noticeLabel(alerts) : "", status].filter(Boolean);
  const label = source(w) + " estimate";
  const model = w.waveState.semantics === "nws_fallback" ? "NWS" : "CDIP";
  return {
    illustration: artFor(spot),
    place: area(spot) + "   /   California",
    name: spot.name,
    at: target.format(at),
    label,
    height: surfHeightRange(w.waveHeightFt),
    condition: titleCase(surfaceOf(w)),
    confidence: "Confidence " + number(w.confidence) + "/100",
    metrics: [
      [
        "Wave peak",
        units(w.peakPeriodSec, "s", 1),
        w.primaryDirectionDeg == null
          ? "Bearing unknown"
          : "From " + cardinalDirection(w.primaryDirectionDeg),
      ],
      [
        wind.from == null ? "Wind" : "Wind · " + wind.label,
        units(w.windSpeedKt, "kt"),
        w.windGustKt == null
          ? wind.from == null
            ? wind.label
            : "Gust —"
          : "Gust " + number(w.windGustKt) + " kt",
      ],
      [tideReference(spot) + " tide", units(w.tideFt, "ft", 1), titleCase(w.tideTrend) + " · MLLW"],
    ] as const,
    advisories: advisories.length
      ? advisories
      : ["Check local conditions and NWS alerts before heading out."],
    warning: advisories.length > 0,
    caveat:
      "Breaking faces unmeasured." + (late.length ? "   Late updates · " + late.join(", ") : ""),
    issue: "Issued " + stamp(day.generatedAt),
    attribution: Array.from(new Set([model, "NWS", "NOAA CO-OPS"])).join("   /   "),
  };
}

export type Postcard = NonNullable<ReturnType<typeof postcard>>;

export async function printPostcard(card: Postcard, host: string) {
  const canvas = document.createElement("canvas");
  canvas.width = 1080;
  canvas.height = 1350;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("Canvas unavailable");
  const print = new Image();
  print.src = card.illustration;
  await Promise.all([
    print.decode(),
    document.fonts.load("650 64px Inter"),
    document.fonts.load("550 88px Newsreader"),
  ]);
  const ink = "#112f31",
    cream = "#fbfaf6",
    faded = "#b3d4cf",
    gold = "#ffcc88";
  function text(
    label: string,
    x: number,
    y: number,
    size: number,
    weight = 600,
    color = cream,
    width = 952,
    align: CanvasTextAlign = "left",
    family = "Inter, sans-serif",
  ) {
    ctx!.font = `${weight} ${size}px ${family}`;
    ctx!.fillStyle = color;
    ctx!.textAlign = align;
    ctx!.fillText(label, x, y, width);
  }
  ctx.fillStyle = ink;
  ctx.fillRect(0, 0, 1080, 1350);
  const photoHeight = 465;
  const width = print.naturalWidth * (photoHeight / print.naturalHeight);
  ctx.drawImage(print, (1080 - width) / 2, 0, width, photoHeight);
  const shade = ctx.createLinearGradient(0, 224, 0, 465);
  shade.addColorStop(0, "rgba(17,47,49,0)");
  shade.addColorStop(1, ink);
  ctx.fillStyle = shade;
  ctx.fillRect(0, 224, 1080, 241);
  text(card.place.toUpperCase(), 64, 433, 30, 700, gold, 870);
  text(card.name, 60, 548, 92, 550, cream, 952, "left", "Newsreader, Georgia, serif");
  text(card.at, 64, 602, 43, 600);
  ctx.fillStyle = "#3b5a57";
  for (const y of [649, 893, 1105]) ctx.fillRect(64, y, 952, 2);
  text(card.label, 64, 715, 35, 650, faded, 480);
  text(card.height, 56, 852, 154, 650, cream, 509);
  text(card.condition, 615, 790, 63, 620, cream, 392);
  text(card.confidence, 615, 847, 35, 550, faded);
  card.metrics.forEach(([key, value, hint], i) => {
    const x = 64 + i * 332;
    text(key, x, 961, 33, 600, faded, 286);
    text(value, x, 1029, 58, 740, cream, 284);
    text(hint, x, 1076, 31, 545, cream, 286);
  });
  const twoLines = card.advisories.length > 1;
  card.advisories.forEach((line, i) =>
    text(line, 64, twoLines ? 1147 + i * 39 : 1165, 33, 700, card.warning ? gold : cream),
  );
  text(card.caveat, 64, twoLines ? 1225 : 1213, 31, 550, cream);
  text(card.issue, 64, 1272, 29, 550, faded, 585);
  text(card.attribution, 64, 1310, 26, 550, faded, 585);
  text(host, 1016, 1292, 37, 770, cream, 341, "right");
  return new Promise<Blob>((resolve, reject) =>
    canvas.toBlob(
      (blob) => (blob ? resolve(blob) : reject(new Error("Export failed"))),
      "image/png",
    ),
  );
}
