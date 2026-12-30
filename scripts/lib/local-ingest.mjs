export function validateLocalIngestSummary(summary) {
  const counts = summary?.counts ?? {};
  const hasCoreForecastInputs =
    (Number(counts.nwsWaveForecastRows) > 0 ||
      Number(counts.cdipMopWaveForecastRows) > 0) &&
    Number(counts.nwsWindForecastRows) > 0 &&
    Number(counts.tidePredictionRows) > 0;
  const hasPublishedReadModels = Number(counts.forecastReadModelRows) > 0;
  const persistenceFailed =
    (summary?.errors?.length ?? 0) > 0 ||
    (summary?.sourceRuns ?? []).some(
      (run) => run?.recorded !== true || Number(run?.errorCount) > 0
    );
  if (
    summary?.status === "failure" ||
    persistenceFailed ||
    !hasCoreForecastInputs ||
    !hasPublishedReadModels
  ) {
    const validationFailures = [
      ...(!hasCoreForecastInputs ? ["core forecast inputs were empty"] : []),
      ...(!hasPublishedReadModels ? ["forecast read models were not published"] : [])
    ];
    throw new Error(
      `ingest completed with ${summary?.status ?? "an unknown status"}: ${JSON.stringify([
        ...(summary?.errors ?? []),
        ...validationFailures
      ])}`
    );
  }
  return summary;
}
