// Page chrome for serai.run/architecture in both supported locales: buttons, headings, legend,
// hints, empty states. The map CONTENT (node labels, purposes, flows) lives in `map-data.ts`;
// this module only owns the words the interface itself speaks.
//
// Placeholders use `{name}` and are filled by `formatUi`. Both locales must carry the same keys
// and the same placeholders (`architecture-ui-strings.test.ts` enforces it).

import type { ArchEdgeKind, Locale } from "./types";

export interface ArchitectureUiStrings {
  skipToContent: string;
  navLabel: string;
  navHomeAria: string;
  navMap: string;
  navFlows: string;
  navBack: string;
  languageLabel: string;
  languageEnglish: string;
  languageTurkish: string;

  heroKicker: string;
  heroTitle: string;
  heroIntro: string;
  heroHint: string;
  heroExplore: string;
  heroPlay: string;
  statsLabel: string;
  statLayers: string;
  statCore: string;
  statConnections: string;
  statFlows: string;

  mapKicker: string;
  mapTitle: string;
  mapIntro: string;
  mapRegionLabel: string;
  layerPiecesOne: string;
  layerPiecesMany: string;
  clusterOther: string;
  nodeLinksOne: string;
  nodeLinksMany: string;
  mobileJump: string;

  searchLabel: string;
  searchPlaceholder: string;
  searchClear: string;
  searchMatchesOne: string;
  searchMatchesMany: string;
  searchNone: string;

  legendLabel: string;
  legendHint: string;
  kindGovernedWrite: string;
  kindGovernedWriteHint: string;
  kindRead: string;
  kindReadHint: string;
  kindEvent: string;
  kindEventHint: string;
  kindExternal: string;
  kindExternalHint: string;
  allKindsHidden: string;

  dockLabel: string;
  dockHint: string;
  dockCountOne: string;
  dockCountMany: string;
  dockScrollPrev: string;
  dockScrollNext: string;
  flowChipAria: string;
  flowLabel: string;
  flowStep: string;
  flowPrev: string;
  flowNext: string;
  flowPlay: string;
  flowPause: string;
  flowReplay: string;
  flowClose: string;
  flowHopStart: string;
  flowHopDirect: string;
  flowHopIndirect: string;
  flowHopSame: string;
  flowOpenNode: string;
  flowProgress: string;

  flowsKicker: string;
  flowsTitle: string;
  flowsIntro: string;
  flowStepsOne: string;
  flowStepsMany: string;
  flowPlayOnMap: string;
  flowShowSteps: string;

  drawerClose: string;
  drawerWhatItDoes: string;
  drawerOutgoing: string;
  drawerIncoming: string;
  drawerNoOutgoing: string;
  drawerNoIncoming: string;
  drawerFlows: string;
  drawerJump: string;

  footerTagline: string;
  footerCopyright: string;
  footerNeutral: string;
}

export const UI_STRINGS: Record<Locale, ArchitectureUiStrings> = {
  en: {
    skipToContent: "Skip to content",
    navLabel: "Architecture page",
    navHomeAria: "Serai home",
    navMap: "Map",
    navFlows: "Flows",
    navBack: "Back to Serai",
    languageLabel: "Language",
    languageEnglish: "English",
    languageTurkish: "Turkish",

    heroKicker: "Architecture · current map",
    heroTitle: "Every piece of Serai, and every wire between them.",
    heroIntro:
      "Serai is the neutral hub your AI agents pass through. Here is the whole system on one page: what each piece does, how the pieces connect, and the end-to-end paths a request travels from an agent to the ledger.",
    heroHint: "Hover a piece to trace its wires, click it for details, or play a spine flow.",
    heroExplore: "Explore the map",
    heroPlay: "Play a flow",
    statsLabel: "The system at a glance",
    statLayers: "Layers",
    statCore: "Core subsystems",
    statConnections: "Connections",
    statFlows: "Spine flows",

    mapKicker: "The map",
    mapTitle: "From agent to ledger, left to right.",
    mapIntro:
      "Hover or focus a piece to light up its connections. Click it to see what it does and who it talks to.",
    mapRegionLabel: "Architecture map",
    layerPiecesOne: "1 piece",
    layerPiecesMany: "{count} pieces",
    clusterOther: "Other",
    nodeLinksOne: "1 connection",
    nodeLinksMany: "{count} connections",
    mobileJump: "Jump to a layer",

    searchLabel: "Search the map",
    searchPlaceholder: "Search pieces…",
    searchClear: "Clear search",
    searchMatchesOne: "1 match",
    searchMatchesMany: "{count} matches",
    searchNone: "Nothing matches “{query}”.",

    legendLabel: "Connection kinds",
    legendHint: "Click a kind to show or hide its wires.",
    kindGovernedWrite: "Governed write",
    kindGovernedWriteHint: "A durable write on the governed path, usually receipted.",
    kindRead: "Read",
    kindReadHint: "A lookup or a read of stored state.",
    kindEvent: "Event",
    kindEventHint: "A signal fired as work happens.",
    kindExternal: "External",
    kindExternalHint: "A call out to a service beyond Serai.",
    allKindsHidden: "Every connection kind is hidden. Turn one back on to see the wires.",

    dockLabel: "Spine flows",
    dockHint: "Pick a flow to watch a request travel across the map.",
    dockCountOne: "1 flow",
    dockCountMany: "{count} flows",
    dockScrollPrev: "Show earlier flows",
    dockScrollNext: "Show more flows",
    flowChipAria: "Flow {id}: {name}",
    flowLabel: "Flow {id}",
    flowStep: "Step {current} of {total}",
    flowPrev: "Previous step",
    flowNext: "Next step",
    flowPlay: "Play",
    flowPause: "Pause",
    flowReplay: "Replay",
    flowClose: "Close flow",
    flowHopStart: "Where the flow begins.",
    flowHopDirect: "Along the wire: {purpose}",
    flowHopIndirect: "Indirect hop: no single wire joins these two pieces.",
    flowHopSame: "Stays with the same piece.",
    flowOpenNode: "Open details",
    flowProgress: "Flow progress",

    flowsKicker: "Spine flows",
    flowsTitle: "Follow a request end to end.",
    flowsIntro:
      "Each spine flow is one path through Serai. Play it on the map to see every hand-off in order.",
    flowStepsOne: "1 step",
    flowStepsMany: "{count} steps",
    flowPlayOnMap: "Play on the map",
    flowShowSteps: "Show the steps",

    drawerClose: "Close details",
    drawerWhatItDoes: "What it does",
    drawerOutgoing: "Outgoing connections",
    drawerIncoming: "Incoming connections",
    drawerNoOutgoing: "No outgoing connections.",
    drawerNoIncoming: "No incoming connections.",
    drawerFlows: "Appears in these flows",
    drawerJump: "Go to {label}",

    footerTagline:
      "The neutral hub your AI agents pass through. Shared memory, receipts, and approvals, with you at the gate.",
    footerCopyright: "© {year} Serai, the agent hub.",
    footerNeutral: "Built on neutral ground."
  },
  tr: {
    skipToContent: "İçeriğe geç",
    navLabel: "Mimari sayfası",
    navHomeAria: "Serai ana sayfa",
    navMap: "Harita",
    navFlows: "Akışlar",
    navBack: "Serai'ye dön",
    languageLabel: "Dil",
    languageEnglish: "İngilizce",
    languageTurkish: "Türkçe",

    heroKicker: "Mimari · güncel harita",
    heroTitle: "Serai'nin tüm parçaları ve aralarındaki tüm bağlantılar.",
    heroIntro:
      "Serai, yapay zekâ ajanlarınızın içinden geçtiği tarafsız hub. Sistemin tamamı tek sayfada: her parçanın ne yaptığı, parçaların birbirine nasıl bağlandığı ve bir isteğin ajandan kayıt defterine kadar izlediği uçtan uca yollar.",
    heroHint:
      "Bağlantılarını izlemek için bir parçanın üzerine gelin, ayrıntılar için tıklayın ya da bir omurga akışını oynatın.",
    heroExplore: "Haritayı keşfet",
    heroPlay: "Bir akış oynat",
    statsLabel: "Bir bakışta sistem",
    statLayers: "Katman",
    statCore: "Çekirdek alt sistem",
    statConnections: "Bağlantı",
    statFlows: "Omurga akışı",

    mapKicker: "Harita",
    mapTitle: "Ajandan kayıt defterine, soldan sağa.",
    mapIntro:
      "Bağlantılarını vurgulamak için bir parçanın üzerine gelin ya da odaklanın. Ne yaptığını ve kiminle konuştuğunu görmek için tıklayın.",
    mapRegionLabel: "Mimari haritası",
    layerPiecesOne: "1 parça",
    layerPiecesMany: "{count} parça",
    clusterOther: "Diğer",
    nodeLinksOne: "1 bağlantı",
    nodeLinksMany: "{count} bağlantı",
    mobileJump: "Katmana git",

    searchLabel: "Haritada ara",
    searchPlaceholder: "Parça ara…",
    searchClear: "Aramayı temizle",
    searchMatchesOne: "1 sonuç",
    searchMatchesMany: "{count} sonuç",
    searchNone: "“{query}” ile eşleşen bir şey yok.",

    legendLabel: "Bağlantı türleri",
    legendHint: "Bir türün çizgilerini göstermek ya da gizlemek için üzerine tıklayın.",
    kindGovernedWrite: "Denetimli yazma",
    kindGovernedWriteHint: "Denetimli yoldan geçen kalıcı bir yazma; çoğu zaman makbuzla kayda geçer.",
    kindRead: "Okuma",
    kindReadHint: "Kayıtlı durumun sorgulanması ya da okunması.",
    kindEvent: "Olay",
    kindEventHint: "İş ilerlerken tetiklenen bir sinyal.",
    kindExternal: "Harici",
    kindExternalHint: "Serai dışındaki bir servise yapılan çağrı.",
    allKindsHidden: "Tüm bağlantı türleri gizli. Çizgileri görmek için birini yeniden açın.",

    dockLabel: "Omurga akışları",
    dockHint: "Bir isteğin haritada nasıl ilerlediğini izlemek için bir akış seçin.",
    dockCountOne: "1 akış",
    dockCountMany: "{count} akış",
    dockScrollPrev: "Önceki akışları göster",
    dockScrollNext: "Diğer akışları göster",
    flowChipAria: "Akış {id}: {name}",
    flowLabel: "Akış {id}",
    flowStep: "Adım {current} / {total}",
    flowPrev: "Önceki adım",
    flowNext: "Sonraki adım",
    flowPlay: "Oynat",
    flowPause: "Duraklat",
    flowReplay: "Yeniden oynat",
    flowClose: "Akışı kapat",
    flowHopStart: "Akışın başladığı yer.",
    flowHopDirect: "Bağlantı üzerinden: {purpose}",
    flowHopIndirect: "Dolaylı geçiş: bu iki parçayı tek bir bağlantı birleştirmiyor.",
    flowHopSame: "Aynı parçada kalır.",
    flowOpenNode: "Ayrıntıları aç",
    flowProgress: "Akış ilerlemesi",

    flowsKicker: "Omurga akışları",
    flowsTitle: "Bir isteği baştan sona izleyin.",
    flowsIntro:
      "Her omurga akışı, Serai içinden geçen tek bir yoldur. Her aktarımı sırasıyla görmek için haritada oynatın.",
    flowStepsOne: "1 adım",
    flowStepsMany: "{count} adım",
    flowPlayOnMap: "Haritada oynat",
    flowShowSteps: "Adımları göster",

    drawerClose: "Ayrıntıları kapat",
    drawerWhatItDoes: "Ne yapar",
    drawerOutgoing: "Giden bağlantılar",
    drawerIncoming: "Gelen bağlantılar",
    drawerNoOutgoing: "Giden bağlantı yok.",
    drawerNoIncoming: "Gelen bağlantı yok.",
    drawerFlows: "Yer aldığı akışlar",
    drawerJump: "Şuraya git: {label}",

    footerTagline:
      "Yapay zekâ ajanlarınızın içinden geçtiği tarafsız hub. Ortak hafıza, makbuzlar ve onaylar; kapıda siz varsınız.",
    footerCopyright: "© {year} Serai, ajanlar için hub.",
    footerNeutral: "Tarafsız zemin üzerine kuruldu."
  }
};

/**
 * Fill `{name}` placeholders. Unknown placeholders are left verbatim so a missing value is
 * visible in review instead of silently rendering as an empty string.
 */
export function formatUi(template: string, values: Record<string, string | number> = {}): string {
  return template.replace(/\{(\w+)\}/g, (whole, key: string) =>
    Object.prototype.hasOwnProperty.call(values, key) ? String(values[key]) : whole
  );
}

/** Pick the singular or plural template for a count and fill `{count}`. */
export function formatCount(count: number, one: string, many: string): string {
  return formatUi(count === 1 ? one : many, { count });
}

/** Legend label for an edge kind in the given strings. */
export function edgeKindLabel(strings: ArchitectureUiStrings, kind: ArchEdgeKind): string {
  switch (kind) {
    case "governed-write":
      return strings.kindGovernedWrite;
    case "read":
      return strings.kindRead;
    case "event":
      return strings.kindEvent;
    case "external":
      return strings.kindExternal;
  }
}

/** One-line explanation of an edge kind in the given strings. */
export function edgeKindHint(strings: ArchitectureUiStrings, kind: ArchEdgeKind): string {
  switch (kind) {
    case "governed-write":
      return strings.kindGovernedWriteHint;
    case "read":
      return strings.kindReadHint;
    case "event":
      return strings.kindEventHint;
    case "external":
      return strings.kindExternalHint;
  }
}
