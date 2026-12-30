import { surfSizeRange } from "@surf/forecast-core";

export type LocalDateParts = {
  key: string;
  year: number;
  month: number;
  day: number;
  hour: number;
};

export function localDateParts(value: string | Date, timeZone: string): LocalDateParts {
  const date = value instanceof Date ? value : new Date(value);
  const parts = new Intl.DateTimeFormat("en-US", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    hourCycle: "h23",
    timeZone
  }).formatToParts(date);
  const part = (type: Intl.DateTimeFormatPartTypes) =>
    Number(parts.find((candidate) => candidate.type === type)?.value ?? Number.NaN);
  const year = part("year");
  const month = part("month");
  const day = part("day");
  const hour = part("hour");
  return {
    key: `${year.toString().padStart(4, "0")}-${month.toString().padStart(2, "0")}-${day
      .toString()
      .padStart(2, "0")}`,
    year,
    month,
    day,
    hour
  };
}

export function cardinalDirection(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return "—";
  const labels = [
    "N",
    "NNE",
    "NE",
    "ENE",
    "E",
    "ESE",
    "SE",
    "SSE",
    "S",
    "SSW",
    "SW",
    "WSW",
    "W",
    "WNW",
    "NW",
    "NNW"
  ];
  return labels[Math.round((((value % 360) + 360) % 360) / 22.5) % 16] ?? "—";
}

export function surfHeightRange(value: number | null): string {
  return surfSizeRange(value);
}

export function confidenceLabel(value: number): "High" | "Medium" | "Low" {
  if (value >= 75) return "High";
  if (value >= 50) return "Medium";
  return "Low";
}
