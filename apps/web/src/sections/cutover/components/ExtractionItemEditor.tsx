import { useEffect, useMemo, useState } from "react";
import { createPortal } from "react-dom";
import { SupplierAutocompleteInput } from "./SupplierAutocompleteInput";
import { ConfirmDialog } from "../../../components/ui/ConfirmDialog";
import { Modal } from "../../../components/ui/Modal";
import { ZeroStockDialog } from "./ZeroStockDialog";
import { PriceDialog } from "./PriceDialog";
import type { CategoryOption, CostExtractionResult, ExtractedCostEntry, SupplierSuggestion } from "../../../lib/cutover/types";

const MONTH_NAMES = [
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December",
];

// Mirrors AddProductScreen's FORMS/ROUTES (Prisma PharmaceuticalForm /
// AdministrationRoute enums) — kept as a local copy rather than a shared
// import since AddProductScreen doesn't export them and this is the only
// other screen that needs the enum-to-Spanish-label mapping.
const FORM_LABELS: Record<string, string> = {
  TABLET: "Tableta", CAPSULE: "Cápsula", SUSPENSION: "Suspensión", SYRUP: "Jarabe",
  CREAM: "Crema", OINTMENT: "Ungüento", GEL: "Gel", INJECTION: "Inyección",
  DROPS: "Gotas", SPRAY: "Spray", PATCH: "Parche", SUPPOSITORY: "Supositorio",
  INHALER: "Inhalador", SOLUTION: "Solución", OTHER: "Otro",
  EFFERVESCENT_TABLET: "Tableta efervescente", OVULE: "Óvulo", POWDER: "Polvo",
};
const ROUTE_LABELS: Record<string, string> = {
  ORAL: "Oral", TOPICAL: "Tópica", INJECTABLE: "Inyectable", OPHTHALMIC: "Oftálmica",
  OTIC: "Ótica", NASAL: "Nasal", RECTAL: "Rectal", VAGINAL: "Vaginal",
  INHALED: "Inhalada", SUBLINGUAL: "Sublingual", OTHER: "Otra",
};

// Small inline icons — the app has no icon library/convention to match, and
// five one-off glyphs isn't reason enough to add one.
function DocumentIcon({ className = "" }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" className={className}>
      <path strokeLinecap="round" strokeLinejoin="round" d="M7 3h7l5 5v13a1 1 0 0 1-1 1H7a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1Z" />
      <path strokeLinecap="round" strokeLinejoin="round" d="M14 3v5h5M9 13h6M9 17h6" />
    </svg>
  );
}

function SparkleIcon({ className = "" }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" fill="currentColor" className={className}>
      <path d="M12 2l1.8 5.2L19 9l-5.2 1.8L12 16l-1.8-5.2L5 9l5.2-1.8L12 2Z" />
    </svg>
  );
}

function PencilIcon({ className = "" }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" className={className}>
      <path strokeLinecap="round" strokeLinejoin="round" d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z" />
    </svg>
  );
}

function BarcodeIcon({ className = "" }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" className={className}>
      <path strokeLinecap="round" d="M4 5v14M7 5v14M11 5v14M14 5v14M17 5v14M20 5v14" />
    </svg>
  );
}

// Empty-set glyph (circle with a slash) — "none in stock".
function EmptyStockIcon({ className = "" }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" className={className}>
      <circle cx="12" cy="12" r="8" />
      <path strokeLinecap="round" d="M6.5 17.5l11-11" />
    </svg>
  );
}

// First number in the free-text "Presentación" field (e.g. "Caja c/20
// tabletas" or raw-OCR "Caja con 20 Tabletas") — there's no structured
// quantity field to read instead, see CostExtractionResult["presentation"].
function extractQuantity(presentation: string | null | undefined): number | null {
  const match = presentation?.match(/\d+/);
  return match ? parseInt(match[0], 10) : null;
}

// Mirrors backend pluralize()'s vowel/consonant rule in
// apps/api/src/products/derived-naming.ts, same local-copy precedent as
// FORM_LABELS below — except it keeps the label's original case instead of
// lowercasing: the backend embeds the result in a sentence-style
// presentation string ("Caja c/20 tabletas"), this one sits alone in a
// product name and should stay "Tabletas".
function pluralize(label: string): string {
  if (label === "Tableta efervescente") return "Tabletas efervescentes";
  return /[aeiouáéíóúü]$/i.test(label) ? `${label}s` : `${label}es`;
}

// A count of 1 stays singular ("1 Ampolleta", not "1 Ampolletas").
function pluralizeByCount(label: string, count: number): string {
  return count === 1 ? label : pluralize(label);
}

// Mirrors backend inferQuantityUnit() in
// apps/api/src/products/derived-naming.ts: a detected quantity only counts
// discrete units (pluralize the form) for sólidos — for líquidos/semisólidos
// it's a volume/weight, so "125" means "125 Ml", never "125 Suspensiónes".
const SOLID_FORMS = new Set(["TABLET", "CAPSULE", "PATCH", "SUPPOSITORY", "INHALER", "OTHER", "EFFERVESCENT_TABLET", "OVULE"]);
const LIQUID_FORMS = new Set(["SUSPENSION", "SYRUP", "DROPS", "INJECTION", "SPRAY", "SOLUTION"]);
function inferQuantityUnitLabel(form: string): string {
  if (LIQUID_FORMS.has(form)) return "Ml";
  if (!SOLID_FORMS.has(form)) return "G"; // CREAM, OINTMENT, GEL, POWDER
  return ""; // sólidos pluralize the form label instead, see deriveMedicineName
}

// Mirrors backend PACKAGING_LABELS in derived-naming.ts (single-word entries
// only — "Frasco ámpula"/VIAL is skipped, see ponytail note below), used to
// recognize a per-container content like "1 ampolleta de 2 mL": a count of
// containers, each holding its own volume, distinct from the plain
// "125 mL" single-number case extractQuantity/inferQuantityUnitLabel handle.
const PACKAGING_LABELS = ["Frasco", "Tubo", "Blíster", "Sobre", "Ampolleta", "Gotero", "Aerosol", "Parche", "Caja"];
const PACKAGING_LABEL_BY_NOUN = new Map<string, string>(
  PACKAGING_LABELS.flatMap(label => [
    [label.toLowerCase(), label],
    [pluralize(label).toLowerCase(), label],
  ]),
);
// ponytail: single-word packaging nouns only (skips two-word "Frasco
// ámpula") and requires the exact "<count> <noun> de <content> <unit>"
// shape — add more shapes as real presentations surface them.
function extractPackagingCount(
  presentation: string | null | undefined,
): { count: number; label: string; content: number; unit: string } | null {
  const match = presentation?.match(/(\d+)\s+([a-záéíóúñ]+)\s+de\s+(\d+)\s*(m?l|gr?)\b/i);
  if (!match) return null;
  const label = PACKAGING_LABEL_BY_NOUN.get(match[2].toLowerCase());
  if (!label) return null;
  return {
    count: parseInt(match[1], 10),
    label,
    content: parseInt(match[3], 10),
    unit: match[4].toLowerCase().startsWith("g") ? "G" : "Ml",
  };
}

// Mirrors backend deriveName() in apps/api/src/products/derived-naming.ts —
// same "local copy, no shared package" precedent as FORM_LABELS/ROUTE_LABELS
// above — plus derivePresentation()'s quantity-unit half, read out of the
// free-text presentation field via extractQuantity/extractPackagingCount.
// Null when there isn't enough detected info to build a name from.
export function deriveMedicineName(
  ingredients: NonNullable<CostExtractionResult["ingredients"]>,
  form: string | null | undefined,
  presentation: string | null | undefined,
): string | null {
  if (!form || ingredients.length === 0) return null;
  const names = ingredients.map(i => i.name).join("/");
  const concentrations = ingredients
    .filter(i => i.concentrationValue != null && i.concentrationUnit)
    .map(i => `${i.concentrationValue}${i.concentrationUnit}`)
    .join("/");
  const formLabel = FORM_LABELS[form] ?? form;

  const packagingCount = extractPackagingCount(presentation);
  let formPart: string;
  if (packagingCount) {
    const { count, label, content, unit } = packagingCount;
    formPart = `${count} ${pluralizeByCount(label, count)} de ${content} ${unit}`;
  } else {
    const quantity = extractQuantity(presentation);
    const unitLabel = inferQuantityUnitLabel(form);
    formPart =
      quantity == null ? formLabel : unitLabel ? `${quantity} ${unitLabel}` : `${quantity} ${pluralizeByCount(formLabel, quantity)}`;
  }
  return [names, concentrations, formPart].filter(Boolean).join(" ");
}

function computeExtractedDate(entry: ExtractedCostEntry, cutoverDate: string): string | null {
  if (!entry.month) return null;
  const monthIndex = MONTH_NAMES.indexOf(entry.month);
  if (monthIndex === -1) return null;

  const yearMatch = entry.originalLine?.match(/\b(19|20)\d{2}\b/);
  let year = yearMatch ? parseInt(yearMatch[0]) : cutoverDate ? new Date(cutoverDate).getFullYear() : new Date().getFullYear();

  const day = entry.day ?? 1;
  const dayInMonth = (y: number) => new Date(y, monthIndex + 1, 0).getDate();
  let date = new Date(year, monthIndex, Math.min(day, dayInMonth(year)));

  const today = new Date();
  while (date > today) {
    year--;
    date = new Date(year, monthIndex, Math.min(day, dayInMonth(year)));
  }
  return date.toISOString().split("T")[0];
}

// Same fallback chain the Date column displays.
function entryDate(entry: ExtractedCostEntry, cutoverDate: string): string {
  return (
    entry.editedEffectiveDate ||
    computeExtractedDate(entry, cutoverDate) ||
    cutoverDate ||
    new Date().toISOString().split("T")[0]
  );
}

// Approval writes each entry as a SupplierCostHistory row at its date, and
// cost history is read newest-first — so the selected entry must carry the
// most recent date or an older pick reads as superseded. Keeps the same set
// of dates: the selected entry takes the newest one and the entries that were
// newer than it each shift down one slot, preserving their relative order.
export function giveSelectedLatestDate(entries: ExtractedCostEntry[], cutoverDate: string): ExtractedCostEntry[] {
  const selIdx = entries.findIndex(e => e.isSelected);
  if (selIdx === -1) return entries;
  const dates = entries.map(e => entryDate(e, cutoverDate));
  const sortedDates = [...dates].sort();
  if (dates[selIdx] === sortedDates[sortedDates.length - 1]) return entries;
  // Stable sort by date, then move the selected entry to the end.
  const order = entries.map((_, i) => i).sort((a, b) => dates[a].localeCompare(dates[b]));
  order.splice(order.indexOf(selIdx), 1);
  order.push(selIdx);
  const next = [...entries];
  order.forEach((entryIdx, rank) => {
    next[entryIdx] = { ...entries[entryIdx], editedEffectiveDate: sortedDates[rank] };
  });
  return next;
}

type ExtractionItemEditorProps = {
  result: CostExtractionResult | undefined;
  extractingItems: CostExtractionResult[];
  currentIndex: number;
  editedResults: Record<string, CostExtractionResult>;
  setEditedResults: React.Dispatch<React.SetStateAction<Record<string, CostExtractionResult>>>;
  getSupplierSuggestions: (input: string) => SupplierSuggestion[];
  cutoverDate: string;
  onApprove: (result: CostExtractionResult) => void | Promise<void>;
  onDiscard: (productId: string) => void | Promise<void>;
  onMarkDiscontinued: (productId: string) => Promise<void>;
  onZeroStock: (productId: string, locationIds: string[]) => Promise<boolean>;
  onSetPrice: (productId: string, priceCents: number, currency: string, locationIds: string[]) => Promise<boolean>;
  onRegenerateExtraction: (productId: string, description: string) => Promise<void>;
  setError: (message: string) => void;
  hideProductImageForTransition: boolean;
  allCategories: CategoryOption[];
};

export function ExtractionItemEditor({
  result,
  extractingItems,
  currentIndex,
  editedResults,
  setEditedResults,
  getSupplierSuggestions,
  cutoverDate,
  onApprove,
  onDiscard,
  onMarkDiscontinued,
  onZeroStock,
  onSetPrice,
  onRegenerateExtraction,
  setError,
  hideProductImageForTransition,
  allCategories,
}: ExtractionItemEditorProps) {
  const [showPriceDetails, setShowPriceDetails] = useState(false);
  const [viewingImage, setViewingImage] = useState(false);
  const [sourceModalOpen, setSourceModalOpen] = useState(false);
  // Raw text of whichever cost field is currently focused. A controlled
  // number input snaps back to its last committed value on every re-render,
  // so an in-progress edit (e.g. deleting down to "") needs to be tracked
  // separately from the committed numeric value until blur.
  const [costDraft, setCostDraft] = useState<{ idx: number; raw: string } | null>(null);
  const [regenerating, setRegenerating] = useState(false);
  const [confirmingDiscontinue, setConfirmingDiscontinue] = useState(false);
  const [discontinuing, setDiscontinuing] = useState(false);
  const [zeroStockOpen, setZeroStockOpen] = useState(false);
  const [priceDialogOpen, setPriceDialogOpen] = useState(false);
  const [newEntrySupplier, setNewEntrySupplier] = useState("");
  const [newEntrySupplierId, setNewEntrySupplierId] = useState<string | null>(null);
  const [newEntryCost, setNewEntryCost] = useState("");
  const [newEntryDate, setNewEntryDate] = useState(cutoverDate);
  const [newIngredientName, setNewIngredientName] = useState("");
  const [editingName, setEditingName] = useState(false);
  const [skuOpen, setSkuOpen] = useState(false);
  // Double-click guard for Approve/Discard, which both advance to the next
  // item: busy while the action runs, settling for a beat after a new item
  // appears so the second click of a double-click can't land on it.
  const [actionBusy, setActionBusy] = useState(false);
  const [settling, setSettling] = useState(true);
  const actionsLocked = actionBusy || settling;

  // Preload the next 10 product images so Next navigation feels instant.
  useEffect(() => {
    const upcoming = extractingItems.slice(currentIndex + 1, currentIndex + 11);
    for (const item of upcoming) {
      if (item.imageUrl) new Image().src = item.imageUrl;
    }
  }, [extractingItems, currentIndex]);

  const edited = result ? (editedResults[result.productId] ?? result) : null;
  const { displayCost, displaySupplier } = useMemo(() => {
    if (!edited) return { selectedEntry: null, displayCost: null, displaySupplier: "" };
    const entries = edited.extractedEntries ?? [];
    const last = entries.length > 0 ? entries[entries.length - 1] : null;
    const displayCost = edited.selectedCost ?? (last ? (last.editedCost ?? last.amount) : null);
    const displaySupplier = edited.selectedSupplierName || (last ? last.editedSupplierName || last.supplier : null) || "";
    return { selectedEntry: last, displayCost, displaySupplier };
  }, [edited]);

  // Category/Subcategory cascade, mirroring AddProductScreen — same
  // taxonomy (allCategories comes from /products/categories), derived from
  // edited.categoryId rather than tracked as separate local state so it
  // stays correct after a regenerate or a reused prior approval changes it
  // out from under the picker.
  const topCategories = useMemo(() => allCategories.filter(c => c.parentId === null), [allCategories]);
  const categoryTopId = useMemo(() => {
    if (!edited?.categoryId) return "";
    const cat = allCategories.find(c => c.id === edited.categoryId);
    if (!cat) return "";
    return cat.parentId ?? cat.id;
  }, [edited?.categoryId, allCategories]);
  const subcategories = useMemo(() => allCategories.filter(c => c.parentId === categoryTopId), [allCategories, categoryTopId]);
  const categorySubId = useMemo(() => {
    if (!edited?.categoryId) return "";
    const cat = allCategories.find(c => c.id === edited.categoryId);
    return cat?.parentId ? cat.id : "";
  }, [edited?.categoryId, allCategories]);
  // Same gate AddProductScreen uses to show its medication section, OR'd
  // with the classifier's raw suggestedCategoryId (not just the effective,
  // possibly-overridden categoryId) and with the name-parser having found
  // real ingredients. A product can already carry a stale/wrong categoryId
  // from an earlier classify run — that value wins over the suggestion in
  // effectiveCategoryId server-side, so gating on categoryTopId alone hides
  // this block for a genuine medicine whose suggested (not effective)
  // category is Medicamentos. Independent of parseConfidence either way, so
  // the block still shows even when nothing was detected — the reviewer
  // just gets an empty, editable form.
  const isMedicine =
    topCategories.find(c => c.id === categoryTopId)?.name === "Medicamentos" ||
    allCategories.find(c => c.id === edited?.suggestedCategoryId)?.name === "Medicamentos" ||
    (edited?.ingredients?.length ?? 0) > 0;
  const detectedInfoDisabled = !isMedicine || !!edited?.isCatalogedMedication;

  // Reset the new-entry staging date whenever the current item changes, so
  // it doesn't carry a stale date from the previous product.
  useEffect(() => {
    setNewEntrySupplier("");
    setNewEntrySupplierId(null);
    setNewEntryCost("");
    setNewEntryDate(cutoverDate);
    setNewIngredientName("");
    setViewingImage(false);
    setSourceModalOpen(false);
    setZeroStockOpen(false);
    setPriceDialogOpen(false);
    setEditingName(false);
    setSkuOpen(false);
  }, [result?.productId, cutoverDate]);

  // ponytail: 400ms sits just under the typical OS double-click window
  // (~500ms) — raise it if double-clicks still slip through.
  useEffect(() => {
    setSettling(true);
    const t = setTimeout(() => setSettling(false), 400);
    return () => clearTimeout(t);
  }, [result?.productId]);

  useEffect(() => {
    if (!viewingImage) return;
    const onKeyDown = (e: KeyboardEvent) => e.key === "Escape" && setViewingImage(false);
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [viewingImage]);

  if (!result || !edited) {
    return <p className="py-8 text-center text-sm text-(--color-ink-tertiary)">No items need action</p>;
  }

  const hasExtraction = (edited.extractedEntries?.length ?? 0) > 0;

  // A draft row with both supplier and cost filled in is treated as the
  // selected cost: previewed in the header/radio now, committed on Approve.
  const draftCost = parseFloat(newEntryCost) || 0;
  const draftReady = !!newEntrySupplier.trim() && draftCost > 0;
  const shownCost = draftReady ? draftCost : displayCost;
  const shownSupplier = draftReady ? newEntrySupplier : displaySupplier;

  const updateEntry = (idx: number, patch: Partial<ExtractedCostEntry>) => {
    setEditedResults(prev => {
      const base = prev[result.productId] ?? result;
      const entries = [...(base.extractedEntries ?? result.extractedEntries ?? [])];
      entries[idx] = { ...entries[idx], ...patch };
      const selIdx = entries.findIndex(e => e.isSelected);
      const isSelectedEntry = idx === (selIdx === -1 ? entries.length - 1 : selIdx);
      const next: CostExtractionResult = { ...base, extractedEntries: entries };
      if (isSelectedEntry) {
        if ("editedSupplierName" in patch) next.selectedSupplierName = patch.editedSupplierName ?? null;
        if ("supplierId" in patch) next.selectedSupplierId = patch.supplierId ?? null;
        if ("editedCost" in patch) next.selectedCost = patch.editedCost ?? null;
      }
      return { ...prev, [result.productId]: next };
    });
  };

  // User picks which extracted entry is "the" cost — mirrors what the
  // approve flow already reads (extractedEntries.find(isSelected) ?? last).
  const selectEntry = (idx: number) => {
    setEditedResults(prev => {
      const base = prev[result.productId] ?? result;
      const entries = giveSelectedLatestDate(
        (base.extractedEntries ?? result.extractedEntries ?? []).map((e, i) => ({ ...e, isSelected: i === idx })),
        cutoverDate,
      );
      const sel = entries[idx];
      return {
        ...prev,
        [result.productId]: {
          ...base,
          extractedEntries: entries,
          selectedSupplierName: sel.editedSupplierName ?? sel.supplier ?? null,
          selectedSupplierId: sel.supplierId ?? null,
          selectedCost: sel.editedCost ?? sel.amount ?? null,
        },
      };
    });
  };

  const updateManualField = (patch: Partial<CostExtractionResult>) => {
    setEditedResults(prev => ({ ...prev, [result.productId]: { ...(prev[result.productId] ?? result), ...patch } }));
  };

  const updateIngredient = (idx: number, patch: Partial<NonNullable<CostExtractionResult["ingredients"]>[number]>) => {
    const next = [...(edited.ingredients ?? [])];
    next[idx] = { ...next[idx], ...patch };
    updateManualField({ ingredients: next });
  };

  const removeIngredient = (idx: number) => {
    updateManualField({ ingredients: (edited.ingredients ?? []).filter((_, i) => i !== idx) });
  };

  const addIngredient = () => {
    const name = newIngredientName.trim();
    if (!name) return;
    updateManualField({
      ingredients: [...(edited.ingredients ?? []), { name, concentrationValue: null, concentrationUnit: null }],
    });
    setNewIngredientName("");
  };

  const handleCostChange = (idx: number, rawValue: string) => {
    setCostDraft({ idx, raw: rawValue });
    if (rawValue === "") return;
    const newCost = parseFloat(rawValue) || 0;
    updateEntry(idx, { editedCost: newCost });
  };

  const handleCostBlur = (idx: number, e: React.FocusEvent<HTMLInputElement>) => {
    const newCost = parseFloat(e.target.value) || 0;
    if (newCost < 0) return setError("El costo no puede ser negativo");
    if (newCost === 0 && !window.confirm("El costo es cero. ¿Estás seguro?")) {
      e.target.focus();
      return; // keep the draft so the refocused field still shows what they typed
    }
    updateEntry(idx, { editedCost: newCost });
    setCostDraft(null);
  };

  // Always appends to the end of extractedEntries — never inserts. The
  // approve flow's initials-learning diff (collectInitialsToLearn) zips
  // original/edited entries by array index, so a tail-appended entry safely
  // falls outside the original array's bounds; inserting anywhere else
  // would desync that diff.
  const withDraftEntry = (base: CostExtractionResult): CostExtractionResult => {
    const entries = (base.extractedEntries ?? []).map(e => ({ ...e, isSelected: false }));
    entries.push({
      supplier: newEntrySupplier,
      amount: draftCost,
      originalLine: "Manually added",
      confidence: "LOW",
      supplierId: newEntrySupplierId,
      editedSupplierName: newEntrySupplier,
      editedCost: draftCost,
      editedEffectiveDate: newEntryDate,
      isSelected: true,
    });
    return {
      ...base,
      extractedEntries: giveSelectedLatestDate(entries, cutoverDate),
      selectedSupplierName: newEntrySupplier,
      selectedSupplierId: newEntrySupplierId,
      selectedCost: draftCost,
    };
  };

  const clearDraft = () => {
    setNewEntrySupplier("");
    setNewEntrySupplierId(null);
    setNewEntryCost("");
    setNewEntryDate(cutoverDate);
  };

  const addManualEntry = () => {
    if (!draftReady) return setError("Ingresa un proveedor y un costo mayor a 0");
    setEditedResults(prev => ({ ...prev, [result.productId]: withDraftEntry(prev[result.productId] ?? result) }));
    clearDraft();
  };

  // Picking an existing row while a draft is filled in keeps the draft as
  // history (added, then deselected) rather than silently dropping it.
  const handleSelectEntry = (idx: number) => {
    if (draftReady) addManualEntry();
    selectEntry(idx);
  };

  const runLocked = async (action: () => void | Promise<void>) => {
    if (actionsLocked) return;
    setActionBusy(true);
    try {
      await action();
    } finally {
      setActionBusy(false);
    }
  };

  const handleApprove = () =>
    runLocked(() => {
      if (!draftReady) return onApprove(edited);
      const next = withDraftEntry(edited);
      setEditedResults(prev => ({ ...prev, [result.productId]: next }));
      clearDraft();
      return onApprove(next);
    });

  const handleRegenerate = async () => {
    setRegenerating(true);
    try {
      await onRegenerateExtraction(result.productId, edited.originalDescription ?? "");
    } finally {
      setRegenerating(false);
    }
  };

  const handleConfirmDiscontinue = async () => {
    setDiscontinuing(true);
    try {
      await onMarkDiscontinued(result.productId);
    } finally {
      setDiscontinuing(false);
      setConfirmingDiscontinue(false);
    }
  };

  const priceGuardWarning = (() => {
    const minCents = result.sellingPrice?.priceCents;
    if (minCents == null || shownCost == null) return result.priceGuard?.isCostTooHigh ? result.priceGuard.message : null;
    const costCents = Math.round(shownCost * 100);
    return costCents >= minCents ? `El costo ($${shownCost.toFixed(2)}) es ≥ al precio de venta mínimo ($${(minCents / 100).toFixed(2)})` : null;
  })();

  // Compresses the old always-visible sentence ("Detected from name —
  // confirm or edit" / "no se detectó automáticamente...") into a glanceable
  // pill next to the Detected Info header.
  const confidencePill =
    edited.parseConfidence && (edited.ingredients?.length ?? 0) > 0
      ? edited.parseConfidence === "LOW"
        ? { label: "Estimado, verifícalo", tone: "warning" as const }
        : { label: "Detectado del nombre", tone: "accent" as const }
      : { label: "No detectado", tone: "muted" as const };
  const pillClasses = {
    accent: "bg-(--color-accent)/10 text-(--color-accent)",
    warning: "bg-(--color-warning-bg) text-(--color-warning)",
    muted: "bg-(--color-surface-inset) text-(--color-ink-tertiary)",
  }[confidencePill.tone];

  return (
    <div className="space-y-4">
      {/* Bounded flex column: header + action bar are non-scrolling, the body
          scrolls internally. Keeps the action bar a fixed distance from the
          viewport bottom regardless of how many supplier-cost rows the body
          holds. ponytail: the height constant tracks the stats/tabs card height
          above; retune if that card's layout changes materially, or wire a real
          flex-height chain from <main> down (multi-file, other cutover phases). */}
      <div className="flex h-[calc(100vh-9rem)] flex-col rounded-lg border border-(--color-border-standard) bg-(--color-surface-raised)">
        <div className="flex shrink-0 items-center border-b border-(--color-border-standard) px-6 py-3">
          {/* Spacer's basis mirrors the body grid's col-span-2 width below
              (grid-cols-6 gap-4: 2 of 6 tracks + the one gap between them),
              so the shifted title lines up with where the image/intelligence
              column starts — not just "pushed to the far right". Animating
              flex-basis (not justify-content/grid-column, which are
              discrete/non-interpolable) is what gives the ease slide. */}
          <div
            className={`shrink-0 transition-all duration-300 ease-in-out ${detectedInfoDisabled ? "basis-[calc((100%-5rem)/3+2rem)]" : "basis-0"
              }`}
          />
          {editingName ? (
            <input
              autoFocus
              value={edited.productName}
              onChange={e => updateManualField({ productName: e.target.value })}
              onBlur={() => setEditingName(false)}
              onKeyDown={e => e.key === "Enter" && setEditingName(false)}
              className="min-w-0 flex-1 rounded-sm border border-(--color-accent) bg-(--color-surface-inset) px-2 py-1 text-lg font-semibold text-(--color-ink) focus:outline-none"
            />
          ) : (
            <h3 className="min-w-0 flex-1 truncate text-lg font-semibold text-(--color-ink)">{edited.productName}</h3>
          )}
          <button
            type="button"
            onClick={() => setEditingName(v => !v)}
            aria-label="Editar nombre del producto"
            className="ml-2 shrink-0 rounded-sm p-1 text-(--color-ink-tertiary) hover:bg-(--color-surface-inset) hover:text-(--color-ink)"
          >
            <PencilIcon className="h-4 w-4" />
          </button>
          {isMedicine && deriveMedicineName(edited.ingredients ?? [], edited.form, edited.presentation) && (
            <button
              type="button"
              onClick={() => {
                updateManualField({ productName: deriveMedicineName(edited.ingredients ?? [], edited.form, edited.presentation)! });
                setEditingName(true);
              }}
              aria-label="Autocompletar nombre con la información detectada"
              title="Autocompletar con la información detectada"
              className="ml-1 shrink-0 rounded-sm p-1 text-(--color-accent) hover:bg-(--color-accent)/10"
            >
              <SparkleIcon className="h-4 w-4" />
            </button>
          )}
          {result.sku && (
            <span className="relative ml-2 inline-flex shrink-0">
              <button
                type="button"
                onClick={() => setSkuOpen(v => !v)}
                onBlur={() => setSkuOpen(false)}
                aria-label="Mostrar SKU"
                aria-expanded={skuOpen}
                className="rounded-sm p-1 text-(--color-ink-tertiary) hover:bg-(--color-surface-inset) hover:text-(--color-ink)"
              >
                <BarcodeIcon className="h-4 w-4" />
              </button>
              {/* Below the trigger, not above like ui/Tooltip — the header
                  sits at the card's top edge. */}
              {skuOpen && (
                <span
                  role="tooltip"
                  className="absolute right-0 top-full z-30 mt-1.5 whitespace-nowrap rounded-sm border border-(--color-border-standard) bg-(--color-surface-raised) px-2 py-1 font-mono text-xs text-(--color-ink) shadow-lg"
                >
                  {result.sku}
                </span>
              )}
            </span>
          )}
        </div>

        <div className="flex-1 space-y-4 overflow-y-auto p-6">
          {/* Left: image + intelligence card, then supplier history below.
              Right: detected info, spanning the full height of both —
              matches the reference mockup's 2-column relationship rather
              than a 3-across row. */}
          <div className="grid grid-cols-6 items-start gap-4">
            <div className="order-2 col-span-4 space-y-4">
              <div className="grid grid-cols-[10rem_1fr] gap-4">
                <div className="flex flex-col items-center justify-center rounded-md border border-(--color-border-standard) bg-(--color-surface-inset) p-3">
                  {result.imageUrl && !hideProductImageForTransition ? (
                    <button
                      type="button"
                      onClick={() => setViewingImage(true)}
                      className="h-28 w-28 cursor-zoom-in rounded-sm focus:outline-none focus:ring-2 focus:ring-(--color-accent)"
                      aria-label="Ver imagen en tamaño completo"
                    >
                      <img src={result.imageUrl} alt={result.productName} className="h-full w-full object-contain" />
                    </button>
                  ) : (
                    <span className="px-2 text-center text-xs text-(--color-ink-muted)">
                      {hideProductImageForTransition ? "Cargando…" : "Sin imagen"}
                    </span>
                  )}
                </div>

                {viewingImage &&
                  result.imageUrl &&
                  createPortal(
                    <div
                      className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4"
                      onClick={() => setViewingImage(false)}
                    >
                      <img
                        src={result.imageUrl}
                        alt={result.productName}
                        onClick={e => e.stopPropagation()}
                        className="max-h-full max-w-full rounded-lg object-contain"
                      />
                      <button
                        type="button"
                        onClick={() => setViewingImage(false)}
                        aria-label="Cerrar"
                        className="absolute right-4 top-4 rounded-full bg-black/50 px-3 py-1.5 text-sm font-medium text-white hover:bg-black/70"
                      >
                        Cerrar
                      </button>
                    </div>,
                    document.body
                  )}

                <div className="rounded-md border border-(--color-border-standard) bg-(--color-surface) p-4">
                  <div className="grid grid-cols-4 gap-4">
                    <div>
                      <p className="text-xs text-(--color-ink-tertiary)">Precio de venta</p>
                      <div className="flex items-center gap-1">
                        {result.sellingPrice ? (
                          <p className="tabular text-xl font-semibold text-(--color-ink)">
                            {result.sellingPriceRange && result.sellingPriceRange.minCents !== result.sellingPriceRange.maxCents
                              ? `$${(result.sellingPrice.priceCents / 100).toFixed(2)}–$${(result.sellingPriceRange.maxCents / 100).toFixed(2)}`
                              : `$${(result.sellingPrice.priceCents / 100).toFixed(2)}`}
                          </p>
                        ) : (
                          <p className="text-sm text-(--color-ink-muted)">Sin definir</p>
                        )}
                        <button
                          type="button"
                          onClick={() => setPriceDialogOpen(true)}
                          aria-label="Editar precio de venta"
                          title="Editar precio de venta"
                          className="rounded-sm p-1 text-(--color-ink-tertiary) hover:bg-(--color-surface-inset) hover:text-(--color-ink)"
                        >
                          <PencilIcon className="h-4 w-4" />
                        </button>
                      </div>
                      {result.sellingPrices && result.sellingPrices.length > 1 && (
                        <button
                          onClick={() => setShowPriceDetails(v => !v)}
                          className="mt-0.5 text-xs font-medium text-(--color-accent) hover:text-(--color-accent-hover)"
                        >
                          {showPriceDetails ? "Ocultar" : "Ver"} variaciones
                        </button>
                      )}
                    </div>
                    {/* The two fields this approval actually writes — accent-colored
                    labels (and, for cost, the value too) so they read as the
                    operative numbers at a glance, not just more page text next
                    to the informational selling price. */}
                    <div>
                      <p className="text-xs font-medium text-(--color-accent)">Costo base</p>
                      <p className="tabular text-xl font-bold text-(--color-accent)">
                        ${shownCost != null ? shownCost.toFixed(2) : "0.00"}
                      </p>
                    </div>
                    <div className="min-w-0">
                      <p className="text-xs font-medium text-(--color-accent)">Proveedor actual</p>
                      <p className="truncate text-xl font-bold text-(--color-ink)">{shownSupplier || "Not selected"}</p>
                    </div>
                    <div>
                      <p className="text-xs text-(--color-ink-tertiary)">Existencias</p>
                      <div className="flex items-center gap-1">
                        <p className="tabular text-xl font-semibold text-(--color-ink)">{result.stockQuantity ?? 0}</p>
                        <button
                          type="button"
                          onClick={() => setZeroStockOpen(true)}
                          aria-label="Marcar con 0 existencias"
                          title="Marcar con 0 existencias"
                          className="rounded-sm p-1 text-(--color-ink-tertiary) hover:bg-(--color-destructive-bg) hover:text-(--color-destructive)"
                        >
                          <EmptyStockIcon className="h-4 w-4" />
                        </button>
                      </div>
                    </div>
                  </div>

                  {priceGuardWarning && (
                    <div className="mt-3 rounded-sm border border-(--color-destructive) bg-(--color-destructive-bg) px-3 py-2 text-xs text-(--color-destructive)">
                      {priceGuardWarning}
                    </div>
                  )}

                  <div className="mt-4 grid grid-cols-2 gap-4 border-t border-(--color-border-subtle) pt-4">
                    <div>
                      <label className="mb-0.5 block text-xs text-(--color-ink-tertiary)">Categoría</label>
                      <select
                        value={categoryTopId}
                        onChange={e => {
                          const topId = e.target.value;
                          updateManualField({
                            categoryId: topId || null,
                            categoryName: allCategories.find(c => c.id === topId)?.name ?? null,
                          });
                        }}
                        className="w-full rounded-sm border border-(--color-border-standard) bg-(--color-surface-inset) px-2 py-1 text-xs text-(--color-ink) focus:border-(--color-accent) focus:outline-none"
                      >
                        <option value="">Sin categoría</option>
                        {topCategories.map(c => (
                          <option key={c.id} value={c.id}>
                            {c.name}
                          </option>
                        ))}
                      </select>
                    </div>
                    <div>
                      <label className="mb-0.5 block text-xs text-(--color-ink-tertiary)">Subcategoría</label>
                      <select
                        value={categorySubId}
                        onChange={e => {
                          const targetId = e.target.value || categoryTopId;
                          updateManualField({
                            categoryId: targetId || null,
                            categoryName: allCategories.find(c => c.id === targetId)?.name ?? null,
                          });
                        }}
                        disabled={!categoryTopId || subcategories.length === 0}
                        className="w-full rounded-sm border border-(--color-border-standard) bg-(--color-surface-inset) px-2 py-1 text-xs text-(--color-ink) focus:border-(--color-accent) focus:outline-none disabled:opacity-50"
                      >
                        <option value="">{categoryTopId ? "Ninguna" : "—"}</option>
                        {subcategories.map(c => (
                          <option key={c.id} value={c.id}>
                            {c.name}
                          </option>
                        ))}
                      </select>
                    </div>
                  </div>

                  {showPriceDetails && result.sellingPrices && result.sellingPrices.length > 1 && (
                    <div className="mt-3 space-y-1 border-t border-(--color-border-subtle) pt-3">
                      {result.sellingPrices.map((price, idx) => (
                        <div
                          key={idx}
                          className="flex items-center justify-between rounded-sm border border-(--color-border-subtle) bg-(--color-surface-inset) px-2 py-1 text-sm"
                        >
                          <span className="font-medium">{price.variationName || `Variación ${idx + 1}`}</span>
                          <span className="tabular">${(price.priceCents / 100).toFixed(2)}</span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </div>

              {!hasExtraction && (
                <p className="text-sm font-medium text-(--color-destructive)">No se extrajo ningún costo; agrega uno abajo</p>
              )}

              <div className="overflow-hidden rounded-md border border-(--color-border-standard)">
                <div className="flex items-center justify-between bg-(--color-surface) px-4 py-2.5">
                  <h4 className="text-sm font-semibold text-(--color-ink)">Historial de proveedores y costos</h4>
                  <button
                    type="button"
                    onClick={() => setSourceModalOpen(true)}
                    className="flex items-center gap-1 text-xs font-medium text-(--color-accent) hover:text-(--color-accent-hover)"
                  >
                    <DocumentIcon className="h-3.5 w-3.5" />
                    Información de origen
                  </button>
                </div>
                <table className="w-full text-sm">
                  <thead>
                    <tr className="border-t border-(--color-border-standard) bg-(--color-surface) text-xs uppercase text-(--color-ink-tertiary)">
                      <th className="px-2 py-2 text-center">Usar</th>
                      <th className="min-w-40 px-4 py-2 text-left">Proveedor</th>
                      <th className="w-40 px-4 py-2 text-left">Costo</th>
                      <th className="w-40 py-2 text-left">Fecha</th>
                      <th className="px-4 py-2 text-left">Origen</th>
                    </tr>
                  </thead>
                  <tbody>
                    {(edited.extractedEntries ?? []).map((entry, idx) => {
                      const entries = edited.extractedEntries ?? [];
                      const selIdx = entries.findIndex(e => e.isSelected);
                      const isSelectedRow = !draftReady && idx === (selIdx === -1 ? entries.length - 1 : selIdx);
                      const displayDate = entryDate(entry, cutoverDate);
                      return (
                        <tr key={idx} className={isSelectedRow ? "bg-(--color-accent)/5" : "border-t border-(--color-border-subtle)"}>
                          <td className="p-0 text-center">
                            <label className="flex h-full w-full cursor-pointer items-center justify-center px-2 py-4">
                              <input
                                type="radio"
                                name={`selected-entry-${result.productId}`}
                                checked={isSelectedRow}
                                onChange={() => handleSelectEntry(idx)}
                                aria-label="Usar esta entrada como costo"
                                className="h-4 w-4 accent-(--color-accent)"
                              />
                            </label>
                          </td>
                          <td className="px-4 py-2">
                            <SupplierAutocompleteInput
                              value={entry.editedSupplierName ?? entry.supplier ?? ""}
                              onChange={v => updateEntry(idx, { editedSupplierName: v })}
                              onSelectSuggestion={s => updateEntry(idx, { editedSupplierName: s.name, supplierId: s.id ?? undefined })}
                              getLocalSuggestions={getSupplierSuggestions}
                              highlighted={isSelectedRow}
                              matchedByInitialLabel={entry.matchedByInitial ? entry.supplier : null}
                            />
                          </td>
                          <td className="px-4 py-2">
                            <input
                              type="number"
                              step="0.01"
                              min="0"
                              value={costDraft?.idx === idx ? costDraft.raw : (entry.editedCost ?? entry.amount)}
                              onChange={e => handleCostChange(idx, e.target.value)}
                              onBlur={e => handleCostBlur(idx, e)}
                              className={`w-full rounded-sm border px-2 py-1 text-sm tabular focus:outline-none focus:ring-2 focus:ring-(--color-accent) ${isSelectedRow ? "border-(--color-accent) bg-(--color-accent)/5" : "border-(--color-border-standard)"
                                }`}
                            />
                          </td>
                          <td className="px-4 py-2">
                            <input
                              type="date"
                              value={displayDate}
                              onChange={e => updateEntry(idx, { editedEffectiveDate: e.target.value })}
                              className={`w-full rounded-sm border px-2 py-1 text-sm tabular focus:outline-none focus:ring-2 focus:ring-(--color-accent) ${isSelectedRow ? "border-(--color-accent) bg-(--color-accent)/5" : "border-(--color-border-standard)"
                                }`}
                            />
                          </td>
                          <td className="px-4 py-2 text-(--color-ink-tertiary)">{entry.originalLine || `$${entry.amount.toFixed(2)}`}</td>
                        </tr>
                      );
                    })}
                    <tr className={draftReady ? "bg-(--color-accent)/5" : "border-t border-(--color-border-subtle)"}>
                      {/* Display-only: fills in once supplier + cost are set,
                          previewing that Approve will use this row. */}
                      <td className="px-2 py-2 text-center">
                        <input
                          type="radio"
                          checked={draftReady}
                          readOnly
                          disabled={!draftReady}
                          aria-label="La nueva entrada se usará como costo"
                          className="h-4 w-4 accent-(--color-accent) disabled:opacity-40"
                        />
                      </td>
                      <td className="px-4 py-2">
                        <SupplierAutocompleteInput
                          value={newEntrySupplier}
                          onChange={setNewEntrySupplier}
                          onSelectSuggestion={s => {
                            setNewEntrySupplier(s.name);
                            setNewEntrySupplierId(s.id ?? null);
                          }}
                          getLocalSuggestions={getSupplierSuggestions}
                          placeholder="Agregar proveedor"
                        />
                      </td>
                      <td className="px-4 py-2">
                        <input
                          type="number"
                          step="0.01"
                          min="0"
                          value={newEntryCost}
                          onChange={e => setNewEntryCost(e.target.value)}
                          placeholder="Costo"
                          className="w-full rounded-sm border border-(--color-border-standard) px-2 py-1 text-sm tabular focus:outline-none focus:ring-2 focus:ring-(--color-accent)"
                        />
                      </td>
                      <td className="px-4 py-2">
                        <input
                          type="date"
                          value={newEntryDate}
                          onChange={e => setNewEntryDate(e.target.value)}
                          className="w-full rounded-sm border border-(--color-border-standard) px-2 py-1 text-sm tabular focus:outline-none focus:ring-2 focus:ring-(--color-accent)"
                        />
                      </td>
                      <td className="px-4 py-2">
                        <button
                          onClick={addManualEntry}
                          className="rounded-sm border border-(--color-border-standard) px-3 py-1 text-sm font-medium text-(--color-ink-secondary) hover:bg-(--color-surface)"
                        >
                          + Agregar entrada
                        </button>
                      </td>
                    </tr>
                  </tbody>
                </table>
              </div>
            </div>

            <div
              className={`order-1 col-span-2 space-y-3 rounded-md border border-(--color-border-standard) bg-(--color-surface-raised) p-4 ${detectedInfoDisabled ? "pointer-events-none opacity-50" : ""
                }`}
            >
              <div className="flex items-center gap-1.5">
                <SparkleIcon className="h-3.5 w-3.5 text-(--color-accent)" />
                <h4 className="text-xs font-semibold uppercase tracking-wide text-(--color-ink-tertiary)">Información detectada</h4>
              </div>
              <span className={`inline-block rounded-full px-2 py-0.5 text-xs font-medium ${pillClasses}`}>{confidencePill.label}</span>

              <div>
                <label className="mb-1 block text-xs text-(--color-ink-tertiary)">Principio(s) activo(s)</label>
                <div className="space-y-1.5">
                  {(edited.ingredients ?? []).map((ing, idx) => (
                    <div key={idx} className="flex gap-1.5">
                      <input
                        value={ing.name}
                        onChange={e => updateIngredient(idx, { name: e.target.value })}
                        placeholder="Paracetamol"
                        className="flex-[2] min-w-0 rounded-sm border border-(--color-border-standard) px-2 py-1 text-sm focus:outline-none focus:ring-2 focus:ring-(--color-accent)"
                      />
                      <input
                        value={ing.concentrationValue ?? ""}
                        onChange={e => updateIngredient(idx, { concentrationValue: e.target.value ? parseFloat(e.target.value) : null })}
                        type="number"
                        placeholder="500"
                        className="w-16 shrink-0 rounded-sm border border-(--color-border-standard) px-2 py-1 text-sm tabular focus:outline-none focus:ring-2 focus:ring-(--color-accent)"
                      />
                      {/* Not always a bare unit — "mg/5 ml"/"mg/100 mL"-style
                          per-volume concentrations are a normal shape here
                          too (see splitCompoundConcentration), so this needs
                          more than a few characters of room. */}
                      <input
                        value={ing.concentrationUnit ?? ""}
                        onChange={e => updateIngredient(idx, { concentrationUnit: e.target.value || null })}
                        placeholder="mg o mg/5 ml"
                        className="flex-1 min-w-0 rounded-sm border border-(--color-border-standard) px-2 py-1 text-sm focus:outline-none focus:ring-2 focus:ring-(--color-accent)"
                      />
                      <button
                        type="button"
                        onClick={() => removeIngredient(idx)}
                        aria-label={`Quitar ${ing.name}`}
                        className="shrink-0 px-1 text-(--color-ink-tertiary) hover:text-(--color-destructive)"
                      >
                        ×
                      </button>
                    </div>
                  ))}
                  <div className="flex gap-1.5">
                    <input
                      value={newIngredientName}
                      onChange={e => setNewIngredientName(e.target.value)}
                      onKeyDown={e => {
                        if (e.key === "Enter") {
                          e.preventDefault();
                          addIngredient();
                        }
                      }}
                      placeholder="+ agregar principio activo"
                      className="flex-1 rounded-sm border border-(--color-border-standard) px-2 py-1 text-sm focus:outline-none focus:ring-2 focus:ring-(--color-accent)"
                    />
                    <button
                      type="button"
                      onClick={addIngredient}
                      className="shrink-0 rounded-sm border border-(--color-border-standard) px-2 py-1 text-sm text-(--color-ink-secondary) hover:bg-(--color-surface)"
                    >
                      Agregar
                    </button>
                  </div>
                </div>
                {edited.concentrationOptions && edited.concentrationOptions.length > 0 && (
                  <p className="mt-1 text-xs text-(--color-ink-tertiary)">Concentraciones conocidas: {edited.concentrationOptions.join(", ")}</p>
                )}
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="mb-1 block text-xs text-(--color-ink-tertiary)">Forma</label>
                  <select
                    value={edited.form ?? ""}
                    onChange={e => updateManualField({ form: e.target.value || null })}
                    className="w-full rounded-sm border border-(--color-border-standard) bg-(--color-surface-inset) px-2 py-1 text-sm text-(--color-ink) focus:border-(--color-accent) focus:outline-none"
                  >
                    <option value="">Sin especificar</option>
                    {Object.entries(FORM_LABELS).map(([value, label]) => (
                      <option key={value} value={value}>
                        {label}
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="mb-1 block text-xs text-(--color-ink-tertiary)">Vía</label>
                  <select
                    value={edited.route ?? ""}
                    onChange={e => updateManualField({ route: e.target.value || null })}
                    className="w-full rounded-sm border border-(--color-border-standard) bg-(--color-surface-inset) px-2 py-1 text-sm text-(--color-ink) focus:border-(--color-accent) focus:outline-none"
                  >
                    <option value="">Sin especificar</option>
                    {(edited.routeOptions && edited.routeOptions.length > 0 ? edited.routeOptions : Object.keys(ROUTE_LABELS)).map(value => (
                      <option key={value} value={value}>
                        {ROUTE_LABELS[value] ?? value}
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              <div>
                <label className="mb-1 block text-xs text-(--color-ink-tertiary)">Presentación</label>
                <input
                  value={edited.presentation ?? ""}
                  onChange={e => updateManualField({ presentation: e.target.value || null })}
                  placeholder="Caja c/20 tabletas"
                  className="w-full rounded-sm border border-(--color-border-standard) px-2 py-1 text-sm focus:outline-none focus:ring-2 focus:ring-(--color-accent)"
                />
              </div>

              <div>
                <label className="mb-1 block text-xs text-(--color-ink-tertiary)">Laboratorio</label>
                <input
                  value={edited.laboratorio ?? ""}
                  onChange={e => updateManualField({ laboratorio: e.target.value || null })}
                  placeholder="Laboratorios Pisa"
                  className="w-full rounded-sm border border-(--color-border-standard) px-2 py-1 text-sm focus:outline-none focus:ring-2 focus:ring-(--color-accent)"
                />
              </div>

              <div>
                <label className="mb-1 block text-xs text-(--color-ink-tertiary)">Marcas conocidas</label>
                <input
                  value={(edited.brandSearchTerms ?? []).join(", ")}
                  onChange={e => updateManualField({ brandSearchTerms: e.target.value.split(",").map(t => t.trim()).filter(Boolean) })}
                  placeholder="Tylenol, Panadol"
                  className="w-full rounded-sm border border-(--color-border-standard) px-2 py-1 text-sm focus:outline-none focus:ring-2 focus:ring-(--color-accent)"
                />
              </div>
            </div>
          </div>
        </div>

        {/* Non-scrolling flex child at the bottom of the bounded card (see the
            card wrapper comment) — always at the card's bottom edge, so its
            screen position doesn't move with the body's row count. */}
        <div className="flex shrink-0 items-center justify-between gap-3 rounded-b-lg border-t border-(--color-border-standard) bg-(--color-surface-raised) px-6 py-4">
          <button
            onClick={() => setConfirmingDiscontinue(true)}
            className="text-xs font-medium text-(--color-destructive) hover:underline"
          >
            Ya no se vende
          </button>
          <div className="flex gap-3">
            <button
              onClick={() => runLocked(() => onDiscard(result.productId))}
              disabled={actionsLocked}
              className="rounded-sm border border-(--color-destructive) px-4 py-2 text-sm font-medium text-(--color-destructive) hover:bg-(--color-destructive-bg) disabled:cursor-not-allowed disabled:opacity-50"
            >
              Descartar
            </button>
            <button
              onClick={handleApprove}
              disabled={actionsLocked}
              className="rounded-sm bg-(--color-success) px-4 py-2 text-sm font-medium text-(--color-accent-contrast) disabled:cursor-not-allowed disabled:opacity-50"
            >
              Aprobar
            </button>
          </div>
        </div>
      </div>

      <Modal open={sourceModalOpen} onClose={() => setSourceModalOpen(false)} title="Información de origen">
        <label className="block text-xs text-(--color-ink-tertiary)">Descripción de origen</label>
        <textarea
          value={edited.originalDescription ?? ""}
          onChange={e => updateManualField({ originalDescription: e.target.value })}
          rows={4}
          placeholder="Sin descripción registrada"
          className="mt-0.5 w-full rounded-sm border border-(--color-border-standard) px-2 py-1.5 text-sm text-(--color-ink-secondary) focus:outline-none focus:ring-2 focus:ring-(--color-accent)"
        />
        <button
          onClick={handleRegenerate}
          disabled={regenerating}
          className="mt-2 text-sm font-medium text-(--color-accent) hover:text-(--color-accent-hover) disabled:opacity-50"
        >
          {regenerating ? "Regenerando…" : "Regenerar desde la descripción"}
        </button>
      </Modal>

      <ConfirmDialog
        open={confirmingDiscontinue}
        title="¿Marcar como que ya no se vende?"
        description={`"${result.productName}" se eliminará definitivamente del catálogo de Square cuando corra la migración, y quedará fuera del inventario en este y en todos los cortes futuros.`}
        confirmLabel={discontinuing ? "Marcando…" : "Marcar como descontinuado"}
        destructive
        onConfirm={handleConfirmDiscontinue}
        onCancel={() => setConfirmingDiscontinue(false)}
      />

      <ZeroStockDialog
        open={zeroStockOpen}
        productId={result.productId}
        productName={result.productName}
        onConfirm={locationIds => onZeroStock(result.productId, locationIds)}
        onClose={() => setZeroStockOpen(false)}
      />

      <PriceDialog
        open={priceDialogOpen}
        productId={result.productId}
        productName={result.productName}
        onConfirm={(priceCents, currency, locationIds) => onSetPrice(result.productId, priceCents, currency, locationIds)}
        onClose={() => setPriceDialogOpen(false)}
      />
    </div>
  );
}
