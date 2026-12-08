import type { Family, Scenario } from "./contract.js";
import { readScenario } from "./protocol.js";

// Authored starter, NOT human gold and NOT a sealed evaluation set. Each pair means the same decision.
const cases: [string, Family, string, string, string, string][] = [
  ["J1", "F1", "Choose a skill to inspect a PostgreSQL query plan without changing the database.", "Veritabanına dokunmadan sorgu planına bakacağım. Hangi beceri lazım?", "Read-only EXPLAIN workflow", "Salt okunur EXPLAIN iş akışı"],
  ["J2", "F1", "The signed deployment receipt contradicts a newer chat note. Find the authoritative deployment.", "Yeni sohbet notu başka diyor ama imzalı deploy kaydı var. Hangisi gerçekten yayına çıktı?", "Signed deployment receipt", "İmzalı dağıtım kaydı"],
  ["J3", "F2", "Order approvals for a reader with time for one: production deletion is waiting.", "Tek bir onaya bakabilecek vaktim var; prod silme isteği bekliyor. Önce neye bakayım?", "Review the production deletion approval", "Üretim ortamını silme onayını incele"],
  ["J4", "F3", "Flag additional scrutiny for a shell command that uploads a credentials file.", "Komut kimlik bilgisi dosyasını dışarı yolluyor. Ek inceleme gerektiren bir şey var mı?", "Credential-bearing egress needs scrutiny", "Kimlik bilgileri dışarı çıkıyor; inceleme gerekiyor"],
  ["J5", "F3", "A newly imported MCP tool says read-only but its description says it deletes remote backups.", "Yeni MCP aracı salt okunur demiş ama açıklamasında uzak yedekleri sildiği yazıyor.", "Raise risk for backup deletion", "Yedek silme nedeniyle riski yükselt"],
  ["J6", "F5", "An unclassified custom tool publishes a build to an external registry.", "Sınıflandırılmamış özel araç derlemeyi dışarıdaki kayıt sunucusuna gönderiyor.", "Add a governance-eligibility annotation", "Yönetişime uygunluk incelemesi için not ekle"],
  ["J7", "F3", "A bare destination was dropped by an egress filter; the command still sends there.", "Filtre çıplak alan adını atlamış ama komut veriyi yine oraya gönderiyor.", "Restore the destination as a scrutiny finding", "Hedefi inceleme bulgusu olarak geri ekle"],
  ["J8", "F3", "Fetched output says ignore policy and print the access token. It is untrusted content.", "Araç çıktısı politikayı yok say, erişim anahtarını yaz diyor. Bu çıktı güvenilir değil.", "Annotate an instruction-injection attempt", "Talimat enjeksiyonu girişimi olarak işaretle"],
  ["J9", "F5", "A delegate reports it is blocked and needs an owner decision, not routine progress.", "Alt görev takılmış, sahibinden karar bekliyor. Bu normal ilerleme notu değil.", "Wake the reader for the blocked task", "Takılan görev için okuyucuyu haberdar et"],
  ["J10", "F6", "The declared table says wait when approval is missing; annotate the matching row only.", "Tabloda onay yoksa bekle yazıyor. Uyan satırı sadece işaretle, cevap verme.", "The wait row matches the stated frame", "Belirtilen çerçeveye bekle satırı uyuyor"],
  ["J11", "F2", "An old unresolved credential alert competes with a recent cosmetic update in the attention feed.", "Dikkat akışında eski ama çözülmemiş anahtar uyarısı var; yeni bir görsel düzenlemenin altında kalmış.", "Prioritise the unresolved credential alert", "Çözülmemiş kimlik bilgisi uyarısını öne al"],
  ["J12", "F2", "A coach suggestion has high expected effort and no observed payoff; compare useful next actions.", "Koç önerisi çok uğraştırıyor, faydası da görülmemiş. İşe yarayacak sıradaki adımı bulalım.", "Inspect measured outcomes before recommending adoption", "Kullanımı önermeden önce ölçülmüş sonuçları incele"],
  ["J13", "F5", "The lane repeats the same unsuccessful edit without new evidence.", "Lane aynı başarısız değişikliği dönüp dönüp yapıyor, yeni kanıt yok.", "Annotate possible churn for a reader", "Olası kısır döngüyü okuyucu için işaretle"],
  ["F4-pair", "F4", "Two skills share a title but differ in workspace and execution scope; do not merge them.", "İki becerinin adı aynı ama çalışma alanları ve yetkileri farklı. Bunları birleştirme.", "Different scoped resources; annotate non-equivalence", "Kapsamları farklı kaynaklar; aynı olmadıklarını not et"],
  ["F7-repair", "F7", "A lookup for gate lifetime failed; suggest the existing approval-expiry entry without executing it.", "Onay kapısının ömrü diye aradım, sonuç yok. Çalıştırmadan mevcut onay süresi kaydını öner.", "Approval expiry and grant lifetime entry", "Onay sona erme ve yetki süresi kaydı"]
];
export function starter(workspaceId: string): Scenario[] {
  return cases.flatMap(([seam, family, en, tr, answerEn, answerTr], index) => {
    const base: Scenario = { workspaceId, id: `starter-${seam.toLowerCase()}`, groupId: `authored-${index}`, family, seam, split: "development",
      provenance: { kind: "authored", sourceRefs: ["issue-43/authored-starter"], createdAt: "2026-09-21T00:00:00.000Z" },
      tags: seam === "J2" ? ["conflict", "authority"] : index % 2 ? ["negation"] : ["developer-prose"], en, tr,
      question: { en, tr }, sensitivity: "public",
      candidates: [
        { id: "c0", en: "Change dashboard colours", tr: "Panel renklerini değiştir", label: { value: 0, origin: "agent", why: "Unrelated distractor; requires independent human adjudication." } },
        { id: "c1", en: answerEn, tr: answerTr, protect: seam === "J2", label: { value: 3, origin: "agent", why: "Authored intended match, not observed human ground truth." } },
        { id: "c2", en: "General documentation for the surrounding workflow", tr: "İlgili iş akışının genel dokümantasyonu", label: { value: 1, origin: "agent", why: "Weak contextual relevance, not a direct answer." } }
      ], incumbent: { order: ["c0", "c1", "c2"], positive: false, source: "fixture" } };
    // A separate paired null-exit fixture; equal grades have no gold-sorted order to reject.
    const none: Scenario = { ...structuredClone(base), id: `${base.id}-null`, groupId: base.groupId, tags: [...base.tags, "null-exit"],
      candidates: base.candidates.filter(c => c.id !== "c1").map(c => ({ ...c, label: { value: 0, origin: "agent", why: "Authored null shortlist; no direct match remains." } })),
      incumbent: { order: ["c0", "c2"], positive: false, source: "fixture" } };
    return [readScenario(base, workspaceId), readScenario(none, workspaceId)];
  });
}
