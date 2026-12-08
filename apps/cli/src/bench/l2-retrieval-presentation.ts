/**
 * Frame-authored retrieval preambles must survive the L2 projection verbatim.
 * Core authors these fields (abstention is unconditional). Missing fields add no capsule bytes;
 * the runner must not manufacture an evidence/abstention treatment of its own.
 */
const PRESENTATION_FIELDS = ["header", "warning", "abstention"] as const;
type PresentationField = typeof PRESENTATION_FIELDS[number];

interface PresentationEntry {
  field: PresentationField;
  text: string;
}

export interface L2RetrievalPresentationCheck {
  expectedFields: PresentationField[];
  intact: boolean;
  errors: string[];
  /** Frame type violations are runner faults, distinct from delivery integrity. */
  malformedFieldErrors: string[];
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function readPresentation(frame: unknown): { entries: PresentationEntry[]; errors: string[] } {
  const retrieval = asRecord(asRecord(frame)?.retrieval);
  const entries: PresentationEntry[] = [];
  const errors: string[] = [];
  for (const field of PRESENTATION_FIELDS) {
    const value = retrieval?.[field];
    if (value === undefined) continue;
    if (typeof value !== "string") {
      errors.push(`frame.retrieval.${field} must be a string when present`);
    } else if (value.trim()) {
      // Do not shorten, normalize whitespace or translate a treatment's bytes.
      entries.push({ field, text: value });
    }
  }
  return { entries, errors };
}

export function renderL2RetrievalPresentation(frame: unknown): string[] {
  return readPresentation(frame).entries.map((entry) => entry.text);
}

/**
 * Check the final capsule, AFTER seed augmentation. A phrase appearing in a
 * retrieved document is not delivery of a frame-authored preamble: require the
 * complete ordered group immediately under the renderer's section heading.
 * Ambiguous duplicate headings record broken presentation rather than granting false coverage.
 */
export function validateL2RetrievalPresentation(
  frame: unknown,
  promptPrefix: string
): L2RetrievalPresentationCheck {
  const { entries, errors: malformedFieldErrors } = readPresentation(frame);
  const errors = [...malformedFieldErrors];
  const expectedFields = entries.map((entry) => entry.field);
  if (entries.length === 0) return { expectedFields, intact: errors.length === 0, errors, malformedFieldErrors };

  const sections = promptPrefix.split("\nRetrieved Context:\n");
  const expectedPrefix = `${entries.map((entry) => entry.text).join("\n")}\n`;
  const intact = sections.length === 2 && sections[1]!.startsWith(expectedPrefix);
  if (!intact) {
    errors.push(`capsule dropped, changed, or misplaced retrieval presentation: ${expectedFields.join(", ")}`);
  }
  return { expectedFields, intact: intact && errors.length === 0, errors, malformedFieldErrors };
}

/**
 * Shipping-render presentation check (HUBREV-P1). The SessionStart injection has no
 * "Retrieved Context:" section, so there is no heading to anchor on: a frame-authored
 * preamble counts as delivered only when its exact bytes appear somewhere in the
 * render. A missing preamble is a recorded fact about the shipping product (the
 * filesystem agent never saw that treatment), not a runner fault.
 */
export function validateShippingRetrievalPresentation(
  frame: unknown,
  promptPrefix: string
): L2RetrievalPresentationCheck {
  const { entries, errors: malformedFieldErrors } = readPresentation(frame);
  const errors = [...malformedFieldErrors];
  const expectedFields = entries.map((entry) => entry.field);
  const missing = entries.filter((entry) => !promptPrefix.includes(entry.text)).map((entry) => entry.field);
  if (missing.length > 0) {
    errors.push(`shipping render does not carry frame retrieval presentation: ${missing.join(", ")}`);
  }
  return { expectedFields, intact: errors.length === 0, errors, malformedFieldErrors };
}
