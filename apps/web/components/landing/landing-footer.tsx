import Link from "next/link";
import { HUB_HOME_URL, HUB_URL } from "@/lib/nav";
import { BrandLogo } from "@/components/app-shell/brand-logo";
import { EmberField } from "./ember-field";

const COLUMNS = [
  {
    heading: "Product",
    links: [
      { label: "The Gate", href: "#beats" },
      { label: "The Ledger", href: "#beats" },
      { label: "The Stores", href: "#beats" },
      { label: "The Hub", href: HUB_HOME_URL }
    ]
  },
  {
    heading: "Hub",
    links: [
      { label: "Agents", href: `${HUB_URL}/agents` },
      { label: "Approvals", href: `${HUB_URL}/approvals` },
      { label: "Receipts", href: `${HUB_URL}/receipts` },
      { label: "Memory", href: `${HUB_URL}/memory` }
    ]
  },
  {
    heading: "Company",
    links: [
      { label: "Why Serai", href: "#substrate" },
      { label: "Mission", href: "#mission" },
      { label: "Agents", href: "#agents" },
      { label: "Architecture", href: "/architecture" }
    ]
  }
];

export function LandingFooter() {
  return (
    <footer className="relative isolate overflow-hidden border-t border-parchment/10 bg-night">
      <EmberField className="absolute inset-x-0 bottom-0 -z-10 h-72 opacity-60" />
      <div className="relative mx-auto max-w-7xl px-6 py-16 lg:px-10">
        <div className="grid gap-12 lg:grid-cols-[1.4fr_1fr_1fr_1fr]">
          <div>
            <Link href="/" className="flex items-center" aria-label="Serai home">
              <BrandLogo variant="lockup" className="h-7 w-auto text-parchment" />
            </Link>
            <p className="mt-5 max-w-xs text-sm leading-relaxed text-sand">
              The neutral hub your AI agents pass through. Shared memory, receipts, and approvals —
              with you at the gate.
            </p>
          </div>
          {COLUMNS.map((col) => (
            <div key={col.heading}>
              <p className="font-mono text-[11px] uppercase tracking-[0.25em] text-ash">
                {col.heading}
              </p>
              <ul className="mt-5 space-y-3">
                {col.links.map((link) => (
                  <li key={link.label}>
                    <a
                      href={link.href}
                      className="text-sm text-sand transition-colors hover:text-parchment"
                    >
                      {link.label}
                    </a>
                  </li>
                ))}
              </ul>
            </div>
          ))}
        </div>
        <div className="mt-16 flex flex-col items-center justify-between gap-4 border-t border-parchment/10 pt-8 sm:flex-row">
          <p className="font-mono text-xs tracking-wider text-ash">
            © {new Date().getFullYear()} Serai — the agent hub.
          </p>
          <p className="font-mono text-xs tracking-wider text-ash">Built on neutral ground.</p>
        </div>
      </div>
    </footer>
  );
}
