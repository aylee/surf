import { tracing } from "cloudflare:workers";
import { z } from "zod";
import { minuteBudget } from "./request-limit";
import { surfaceFields } from "./telemetry";

export const forecastTools = [
  "list_spots", "get_spot_forecast", "compare_spots", "find_windows", "similar_mornings", "get_swell_outlook",
] as const;
export const feedbackLimit = minuteBudget(2, 12);
export const feedbackHint = "Use send_feedback once at task end for a missing tool, misleading result or workaround. Skip routine retries and valid empty searches.";

export const feedbackInput = z.strictObject({
  what_happened: z.string().max(1000).trim().min(1)
    .describe("What did you try, expect and get? Include useful break IDs, dates, filters or a short repro. Leave out credentials and unrelated conversation."),
  tool_name: z.enum([...forecastTools, "other"]).default("other"),
  blocked: z.boolean().describe("True if the problem prevented finishing the task."),
});

export type Feedback = z.infer<typeof feedbackInput>;
export type FeedbackSink = (report: Feedback) => boolean;

// The one intentionally free-text field is isolated from the standard MCP
// observation. No raw request, response, identity, tool arguments or URL.
export const recordFeedback: FeedbackSink = (report) =>
  tracing.enterSpan("mcp.send_feedback", (span) => {
    if (!span.isTraced) return false;
    span.setAttributes({
      ...surfaceFields("feedback"),
      "surf.feedback.untrusted": true,
      // Preserve reproduction links, filters and descriptions. Mask only
      // obvious inline credentials a caller might paste with a failed request.
      "surf.feedback.what_happened": report.what_happened
        .replace(/\b(Bearer|Authorization:\s*Basic)\s+[A-Za-z0-9._~+/=-]+/gi, "$1 [redacted]")
        .replace(/([?&](?:access_token|api_key|token|key|password)=)[^&#\s]+/gi, "$1[redacted]"),
      "surf.feedback.tool_name": report.tool_name,
      "surf.feedback.blocked": report.blocked,
    });
    return true;
  });
