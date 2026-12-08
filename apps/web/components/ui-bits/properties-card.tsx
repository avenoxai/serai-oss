"use client";

import { useState } from "react";
import { Check, ExternalLink, FileText, Minus, Plus, X } from "lucide-react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { cn } from "@/lib/utils";
import { isActivationKey } from "@/lib/a11y";

// Coerce a text-input property value into a typed scalar: "true"/"false" -> boolean, a plain integer
// or decimal -> number, everything else stays a string. Pure + total so the editor's type handling
// is unit-testable. Intentionally conservative — only unambiguous boolean/number literals coerce.
export function coercePropertyValue(raw: string): string | number | boolean {
  const trimmed = raw.trim();
  if (trimmed === "true") return true;
  if (trimmed === "false") return false;
  if (/^-?\d+(?:\.\d+)?$/.test(trimmed) && Number.isFinite(Number(trimmed))) return Number(trimmed);
  return raw;
}

// ---------------------------------------------------------------------------
// Pure value classifier
// ---------------------------------------------------------------------------

export type PropertyValueKind =
  | "string"
  | "number"
  | "boolean"
  | "date"
  | "array"
  | "url"
  | "wikilink"
  | "null"
  | "object";

export interface ClassifiedPropertyValue {
  kind: PropertyValueKind;
  display: string;
}

// ISO-8601 date (or date-time). Anchored so a date embedded in prose is NOT a date.
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/;
// http(s) URL.
const HTTP_RE = /^https?:\/\/\S+$/i;
// [[target]] or [[target|label]] — used to detect a whole-value wikilink.
const WIKILINK_VALUE_RE = /^\[\[([^\]]+)\]\]$/;

/**
 * Classify an arbitrary frontmatter value into a renderable kind + a stable display string.
 * Pure and total: never throws, always returns a kind. Order of checks matters — a string is
 * probed for ISO date / URL / wikilink shapes before falling back to plain "string".
 */
export function classifyPropertyValue(value: unknown): ClassifiedPropertyValue {
  if (value === null || value === undefined) {
    return { kind: "null", display: "—" };
  }
  if (typeof value === "boolean") {
    return { kind: "boolean", display: value ? "true" : "false" };
  }
  if (typeof value === "number") {
    // Number.isFinite guards NaN/Infinity from becoming a misleading display.
    return { kind: "number", display: Number.isFinite(value) ? String(value) : "—" };
  }
  if (Array.isArray(value)) {
    return { kind: "array", display: value.map((item) => stringifyScalar(item)).join(", ") };
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (ISO_DATE_RE.test(trimmed)) {
      return { kind: "date", display: formatDate(trimmed) };
    }
    if (HTTP_RE.test(trimmed)) {
      return { kind: "url", display: trimmed };
    }
    if (WIKILINK_VALUE_RE.test(trimmed)) {
      return { kind: "wikilink", display: wikilinkLabel(trimmed) };
    }
    return { kind: "string", display: value };
  }
  // Objects and any other exotic value: deterministic JSON, with a hard fallback.
  return { kind: "object", display: safeJson(value) };
}

function stringifyScalar(value: unknown): string {
  if (value === null || value === undefined) return "—";
  if (typeof value === "string") return value;
  if (typeof value === "number") return Number.isFinite(value) ? String(value) : "—";
  if (typeof value === "boolean") return value ? "true" : "false";
  return safeJson(value);
}

function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

/** Format an ISO date string to YYYY-MM-DD. Falls back to the trimmed input when unparseable. */
function formatDate(iso: string): string {
  // Date normalizes impossible calendar days (e.g. February 31) into another month.
  // Validate the authored day before applying the existing UTC display to valid timestamps.
  const authoredDay = iso.slice(0, 10);
  const midnight = new Date(`${authoredDay}T00:00:00Z`);
  if (Number.isNaN(midnight.getTime()) || midnight.toISOString().slice(0, 10) !== authoredDay) return iso;

  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) return iso;
  const year = parsed.getUTCFullYear().toString().padStart(4, "0");
  const month = (parsed.getUTCMonth() + 1).toString().padStart(2, "0");
  const day = parsed.getUTCDate().toString().padStart(2, "0");
  return `${year}-${month}-${day}`;
}

// ---------------------------------------------------------------------------
// Wikilink helpers (whole-value form, e.g. "[[notes/a|Label]]")
// ---------------------------------------------------------------------------

/** Inner target of a "[[target|label]]" value, with the label and brackets stripped. */
function wikilinkTarget(value: string): string {
  const inner = value.trim().replace(/^\[\[/, "").replace(/\]\]$/, "");
  const pipe = inner.indexOf("|");
  return (pipe === -1 ? inner : inner.slice(0, pipe)).trim();
}

/** Display label for a "[[target|label]]" value: the label if present, else the target. */
function wikilinkLabel(value: string): string {
  const inner = value.trim().replace(/^\[\[/, "").replace(/\]\]$/, "");
  const pipe = inner.indexOf("|");
  return (pipe === -1 ? inner : inner.slice(pipe + 1)).trim();
}

/** Internal href for a wikilink target. Encoded so paths with spaces/slashes are safe. */
export function wikilinkHref(value: string): string {
  return `/documents?path=${encodeURIComponent(wikilinkTarget(value))}`;
}

// ---------------------------------------------------------------------------
// PropertiesCard — pure, hookless presentational island
// ---------------------------------------------------------------------------

export interface PropertiesCardProps {
  /** Remaining frontmatter (tags/aliases/cssclasses are handled separately and skipped here). */
  properties: Record<string, unknown>;
  tags: string[];
  aliases: string[];
  cssclasses: string[];
  parseError?: string;
  onOpenTag?: (tag: string) => void;
  // When true, the card renders structured edit affordances (add/remove tag & alias chips, edit/
  // remove/add scalar properties) and emits the edits below. The parent rebuilds the document's
  // frontmatter (updateObsidianFrontmatter) and saves. Editing is disabled when frontmatter is
  // malformed (parseError) so a structural round-trip can't discard unparseable metadata.
  editable?: boolean;
  onChangeTags?: (tags: string[]) => void;
  onChangeAliases?: (aliases: string[]) => void;
  onSetProperty?: (key: string, value: string | number | boolean) => void;
  onRemoveProperty?: (key: string) => void;
}

// A small controlled "add chip" input: Enter (or the + button) emits a trimmed value, then clears.
function AddChipInput({ placeholder, onAdd }: { placeholder: string; onAdd: (value: string) => void }) {
  const [value, setValue] = useState("");
  const commit = () => {
    const trimmed = value.trim();
    if (!trimmed) return;
    onAdd(trimmed);
    setValue("");
  };
  return (
    <span className="inline-flex items-center gap-1">
      <input
        value={value}
        onChange={(event) => setValue(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Enter") {
            event.preventDefault();
            commit();
          }
        }}
        placeholder={placeholder}
        className="w-24 rounded-md border border-border bg-background px-1.5 py-0.5 text-[11px] outline-none focus:ring-1 focus:ring-ring"
      />
      <button type="button" onClick={commit} aria-label={placeholder} className="rounded border border-border p-0.5 hover:bg-muted">
        <Plus className="h-3 w-3" />
      </button>
    </span>
  );
}

// A value the inline editor can safely round-trip through a text input. Objects / arrays stay
// read-only (editing them as text would risk corrupting structure).
function isScalar(value: unknown): boolean {
  return value === null || ["string", "number", "boolean"].includes(typeof value);
}

function scalarToInput(value: unknown): string {
  if (value === null || value === undefined) return "";
  return String(value);
}

// A controlled "add property" row: a key + value pair committed via Enter or the + button.
function AddPropertyRow({ onAdd }: { onAdd: (key: string, value: string) => void }) {
  const [key, setKey] = useState("");
  const [value, setValue] = useState("");
  const commit = () => {
    const trimmedKey = key.trim();
    if (!trimmedKey) return;
    onAdd(trimmedKey, value);
    setKey("");
    setValue("");
  };
  return (
    <div className="flex items-center gap-1 pt-1">
      <input
        value={key}
        onChange={(event) => setKey(event.target.value)}
        placeholder="key"
        aria-label="New property key"
        className="w-20 rounded-md border border-border bg-background px-1.5 py-0.5 text-[12px] outline-none focus:ring-1 focus:ring-ring"
      />
      <input
        value={value}
        onChange={(event) => setValue(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Enter") {
            event.preventDefault();
            commit();
          }
        }}
        placeholder="value"
        aria-label="New property value"
        className="min-w-0 flex-1 rounded-md border border-border bg-background px-1.5 py-0.5 text-[12px] outline-none focus:ring-1 focus:ring-ring"
      />
      <button type="button" onClick={commit} aria-label="Add property" className="shrink-0 rounded border border-border p-0.5 hover:bg-muted">
        <Plus className="h-3 w-3" />
      </button>
    </div>
  );
}

// Frontmatter keys we render through dedicated UI, never as a generic key/value row.
const RESERVED_KEYS = new Set(["tags", "aliases", "cssclasses", "cssclass", "alias"]);

export function PropertiesCard({
  properties,
  tags,
  aliases,
  cssclasses,
  parseError,
  onOpenTag,
  editable,
  onChangeTags,
  onChangeAliases,
  onSetProperty,
  onRemoveProperty
}: PropertiesCardProps) {
  const entries = Object.entries(properties ?? {}).filter(([key]) => !RESERVED_KEYS.has(key));
  const safeTags = tags ?? [];
  const safeAliases = aliases ?? [];
  const safeCssclasses = cssclasses ?? [];
  // Structural editing is offered only when the parent passes editable AND the frontmatter parsed
  // cleanly — a malformed block can't be safely round-tripped, so it stays read-only (raw edit only).
  const canEdit = Boolean(editable) && !parseError;

  const isEmpty =
    entries.length === 0 &&
    safeTags.length === 0 &&
    safeAliases.length === 0 &&
    !parseError;

  // An empty card is visual noise in read mode — render nothing. In edit mode keep it so the viewer
  // can ADD the first tag/alias/property.
  if (isEmpty && !canEdit) return null;

  return (
    <Card>
      <CardHeader className="py-3">
        <CardTitle className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
          Properties
        </CardTitle>
      </CardHeader>
      <CardContent className="space-y-3">
        {parseError && (
          <p className="text-[12px] text-muted-foreground">
            Frontmatter could not be parsed: {parseError}
          </p>
        )}

        {(safeTags.length > 0 || canEdit) && (
          <div className="space-y-1">
            <p className="text-[10px] font-medium uppercase tracking-wide text-muted-foreground">Tags</p>
            <div className="flex flex-wrap items-center gap-1.5">
              {safeTags.map((tag) => (
                <Badge
                  key={tag}
                  variant="secondary"
                  role={onOpenTag ? "button" : undefined}
                  tabIndex={onOpenTag ? 0 : undefined}
                  onClick={onOpenTag ? () => onOpenTag(tag) : undefined}
                  onKeyDown={
                    onOpenTag
                      ? (event) => {
                          if (isActivationKey(event.key)) {
                            event.preventDefault();
                            onOpenTag(tag);
                          }
                        }
                      : undefined
                  }
                  className={cn("gap-1 text-[11px] font-normal", onOpenTag && "cursor-pointer hover:bg-secondary/80")}
                >
                  #{tag}
                  {canEdit && (
                    <button
                      type="button"
                      aria-label={`Remove tag ${tag}`}
                      onClick={(event) => {
                        event.stopPropagation();
                        onChangeTags?.(safeTags.filter((value) => value !== tag));
                      }}
                      className="rounded hover:text-foreground"
                    >
                      <X className="h-3 w-3" />
                    </button>
                  )}
                </Badge>
              ))}
              {canEdit && (
                <AddChipInput
                  placeholder="add tag"
                  onAdd={(value) => {
                    const tag = value.replace(/^#+/, "").trim();
                    if (tag && !safeTags.includes(tag)) onChangeTags?.([...safeTags, tag]);
                  }}
                />
              )}
            </div>
          </div>
        )}

        {(safeAliases.length > 0 || canEdit) && (
          <div className="space-y-1">
            <p className="text-[10px] font-medium uppercase tracking-wide text-muted-foreground">Aliases</p>
            <div className="flex flex-wrap items-center gap-1.5">
              {safeAliases.map((alias) => (
                <span
                  key={alias}
                  className="inline-flex items-center gap-1 rounded-md border border-border bg-muted px-2 py-0.5 text-[11px] text-muted-foreground"
                >
                  {alias}
                  {canEdit && (
                    <button
                      type="button"
                      aria-label={`Remove alias ${alias}`}
                      onClick={() => onChangeAliases?.(safeAliases.filter((value) => value !== alias))}
                      className="rounded hover:text-foreground"
                    >
                      <X className="h-3 w-3" />
                    </button>
                  )}
                </span>
              ))}
              {canEdit && (
                <AddChipInput
                  placeholder="add alias"
                  onAdd={(value) => {
                    if (!safeAliases.includes(value)) onChangeAliases?.([...safeAliases, value]);
                  }}
                />
              )}
            </div>
          </div>
        )}

        {(entries.length > 0 || canEdit) && (
          <dl className="space-y-1 text-[12px]">
            {entries.map(([key, value]) => (
              <div key={key} className="flex items-center justify-between gap-3">
                <dt className="shrink-0 text-muted-foreground">{key}</dt>
                <dd className="flex min-w-0 flex-1 items-center justify-end gap-1 text-right text-foreground">
                  {canEdit && isScalar(value) ? (
                    <input
                      defaultValue={scalarToInput(value)}
                      aria-label={`Edit property ${key}`}
                      onBlur={(event) => onSetProperty?.(key, coercePropertyValue(event.target.value))}
                      className="w-full rounded-md border border-border bg-background px-1.5 py-0.5 text-right text-[12px] outline-none focus:ring-1 focus:ring-ring"
                    />
                  ) : (
                    <PropertyValue value={value} />
                  )}
                  {canEdit && (
                    <button
                      type="button"
                      aria-label={`Remove property ${key}`}
                      onClick={() => onRemoveProperty?.(key)}
                      className="shrink-0 rounded text-muted-foreground hover:text-foreground"
                    >
                      <X className="h-3 w-3" />
                    </button>
                  )}
                </dd>
              </div>
            ))}
            {canEdit && <AddPropertyRow onAdd={(key, value) => onSetProperty?.(key, coercePropertyValue(value))} />}
          </dl>
        )}

        {safeCssclasses.length > 0 && (
          <div className="space-y-1">
            <p className="text-[10px] font-medium uppercase tracking-wide text-muted-foreground">CSS classes</p>
            <div className="flex flex-wrap gap-1.5">
              {/* INERT: cssclasses are rendered as plain text chips. They are NEVER applied as a
                  className — doing so would be a style-injection vector from untrusted frontmatter. */}
              {safeCssclasses.map((value) => (
                <span
                  key={value}
                  className="inline-flex items-center rounded-md border border-border bg-muted px-2 py-0.5 font-mono text-[11px] text-muted-foreground"
                >
                  {value}
                </span>
              ))}
            </div>
          </div>
        )}
      </CardContent>
    </Card>
  );
}

/** Render a single typed frontmatter value. Pure: switches on classifyPropertyValue's kind. */
export function PropertyValue({ value }: { value: unknown }) {
  const classified = classifyPropertyValue(value);

  switch (classified.kind) {
    case "boolean":
      return value ? (
        <Check className="ml-auto h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400" aria-label="true" />
      ) : (
        <X className="ml-auto h-3.5 w-3.5 text-muted-foreground" aria-label="false" />
      );

    case "null":
      return <Minus className="ml-auto h-3.5 w-3.5 text-muted-foreground" aria-label="empty" />;

    case "url":
      return (
        <a
          href={classified.display}
          target="_blank"
          rel="noopener noreferrer"
          className="inline-flex items-center gap-1 truncate text-primary hover:underline"
        >
          <span className="truncate">{classified.display}</span>
          <ExternalLink className="h-3 w-3 shrink-0" />
        </a>
      );

    case "wikilink":
      return (
        <a
          href={wikilinkHref(typeof value === "string" ? value : classified.display)}
          className="inline-flex items-center gap-1 truncate text-primary hover:underline"
        >
          <FileText className="h-3 w-3 shrink-0" />
          <span className="truncate">{classified.display}</span>
        </a>
      );

    case "array": {
      const items = Array.isArray(value) ? value : [];
      if (items.length === 0) {
        return <Minus className="ml-auto h-3.5 w-3.5 text-muted-foreground" aria-label="empty" />;
      }
      return (
        <span className="inline-flex flex-wrap justify-end gap-1">
          {items.map((item, index) => (
            <span
              key={index}
              className="inline-flex items-center rounded-md border border-border bg-muted px-1.5 py-0.5 text-[11px] text-muted-foreground"
            >
              {classifyPropertyValue(item).display}
            </span>
          ))}
        </span>
      );
    }

    case "date":
    case "number":
    case "object":
    case "string":
    default:
      return <span className="truncate">{classified.display}</span>;
  }
}
