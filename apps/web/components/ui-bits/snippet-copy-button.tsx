"use client";

import { useState } from "react";
import { Check, Copy } from "lucide-react";

// The one interactive control inside NumberedSteps' code blocks. It lives in its own
// client module on purpose: keeping it here lets the surrounding SurfaceHero / NumberedSteps
// presentation stay Server Components. If those were client components, pages passing lucide
// icon components into SurfaceHero `tiles` would crash the server→client boundary with
// "Functions cannot be passed directly to Client Components" (a lucide icon is a forwardRef
// object carrying a non-serializable `render` fn). See test/surface-onboarding-rsc.test.ts.
export function SnippetCopyButton({ code }: { code: string }) {
  const [copied, setCopied] = useState(false);

  const onCopy = async () => {
    if (!code) return;
    try {
      await navigator.clipboard.writeText(code);
      setCopied(true);
      setTimeout(() => setCopied(false), 1400);
    } catch {
      // ignore
    }
  };

  return (
    <button
      type="button"
      onClick={onCopy}
      className="flex items-center gap-1 text-[10px] text-muted-foreground transition-colors hover:text-foreground"
      aria-label="Copy snippet"
    >
      {copied ? <Check className="h-3 w-3" /> : <Copy className="h-3 w-3" />}
      {copied ? "Copied" : "Copy"}
    </button>
  );
}
