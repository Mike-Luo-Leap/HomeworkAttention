import type { HomeworkTag, Settings, Subject, ThemePalette } from "./types";

export const DEFAULT_TAG_COLOR = "#2196F3";
export const DEFAULT_TAGS: HomeworkTag[] = [
  { Id: "built-in-not-submit", Name: "不交", Color: DEFAULT_TAG_COLOR },
  { Id: "built-in-noon-homework", Name: "中午作业", Color: DEFAULT_TAG_COLOR },
];
export const DEFAULT_QUICK_PHRASES = ["课", "T", "P", "D"];
export const THEME_PALETTES: ThemePalette[] = [
  { top: "#0878d1", bottom: "#dde8f9" },
  { top: "#516164", bottom: "#d4e6e9" },
  { top: "#006a62", bottom: "#91f4e7" },
  { top: "#566253", bottom: "#dae6d3" },
  { top: "#8e4e1c", bottom: "#ffdcc7" },
  { top: "#6a5294", bottom: "#ebdcff" },
];
export const DEFAULT_THEME_PALETTE = THEME_PALETTES[0];
const DEFAULT_SUBJECT_NAMES = [
  "语文",
  "数学",
  "英语",
  "物理",
  "化学",
  "政治",
  "历史",
  "地理",
  "生物",
  "其他",
];

export const defaultSettings: Settings = {
  Pages: {
    Basic: {
      alwaysOnBottom: true,
      windowTitle: "作业",
      zoom: 100,
      contentScale: 110,
      boardOpacity: 100,
      hideDueDate: false,
      hideHomeworkCount: false,
      compactMode: true,
      autoFontSize: false,
      disableWindowCorners: false,
      quickExportPath: "",
      footerScale: 100,
      footerShowText: false,
      experimentalFeatures: false,
      cloudShare: false,
      autoCheckUpdates: true,
      includePrerelease: false,
      onboardingCompleted: true,
      themeTop: DEFAULT_THEME_PALETTE.top,
      themeBottom: DEFAULT_THEME_PALETTE.bottom,
    },
    Subjects: {
      items: DEFAULT_SUBJECT_NAMES.map((Name) => ({
        Id: crypto.randomUUID(),
        Name,
      })),
    },
    Templates: { Common: [], BySubject: {} },
    QuickPhrases: { items: [...DEFAULT_QUICK_PHRASES], initialized: true },
    Tags: { items: structuredClone(DEFAULT_TAGS) },
  },
};

export function normalizeTemplateFields(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return [...new Set(value
    .filter((field): field is string => typeof field === "string")
    .map((field) => field.trim())
    .filter(Boolean))];
}

export function normalizeQuickPhrases(value: unknown): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const phrase of normalizeTemplateFields(value)) {
    const key = phrase.toLocaleLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(phrase);
  }
  return result;
}

export function normalizeSettings(input: Partial<Settings> | null): Settings {
  const basic = input?.Pages?.Basic;
  const subjectInputs = input?.Pages?.Subjects?.items;
  const tags = input?.Pages?.Tags?.items;
  const templates = input?.Pages?.Templates;
  const quickPhrases = input?.Pages?.QuickPhrases;
  const storedQuickPhrases = normalizeQuickPhrases(quickPhrases?.items);
  const legacyKeypadValue = (templates as unknown as { Keypad?: unknown } | undefined)?.Keypad;
  const legacyKeypad = normalizeQuickPhrases(legacyKeypadValue)
    .filter((field) => Array.from(field).length === 1).slice(0, 5);
  const quickPhraseItems = quickPhrases?.initialized === true
    ? storedQuickPhrases
    : normalizeQuickPhrases([...legacyKeypad, ...DEFAULT_QUICK_PHRASES, ...storedQuickPhrases]);
  const zoom = Number(basic?.zoom ?? 100);
  const contentScale = Number(basic?.contentScale ?? 110);
  const footerScale = Number(basic?.footerScale ?? 100);
  const experimentalFeatures = basic?.experimentalFeatures === true;
  const boardOpacity = Number(basic?.boardOpacity ?? 100);
  const legacyPalette = typeof basic?.themeColor === "string"
    ? THEME_PALETTES.find((palette) => palette.top.toLowerCase() === basic.themeColor?.toLowerCase())
    : undefined;
  const themeTop = basic?.themeTop ?? legacyPalette?.top;
  const themeBottom = basic?.themeBottom ?? legacyPalette?.bottom;
  const themePalette = THEME_PALETTES.find((palette) => (
    palette.top.toLowerCase() === themeTop?.toLowerCase()
    && palette.bottom.toLowerCase() === themeBottom?.toLowerCase()
  )) ?? DEFAULT_THEME_PALETTE;
  const subjects: Subject[] = Array.isArray(subjectInputs)
    ? subjectInputs
      .filter((item) => item?.Id && item?.Name)
      .map((item) => ({ Id: item.Id, Name: item.Name }))
    : defaultSettings.Pages.Subjects.items.map((item) => ({ ...item }));
  const legacyTemplates = new Map<string, string[]>();
  if (Array.isArray(subjectInputs)) {
    for (const item of subjectInputs) {
      if (!item?.Id) continue;
      const fields = normalizeTemplateFields((item as Subject & { QuickFields?: unknown }).QuickFields);
      if (fields.length) legacyTemplates.set(item.Id, fields);
    }
  }
  const configuredBySubject = templates?.BySubject && typeof templates.BySubject === "object"
    ? templates.BySubject as Record<string, unknown>
    : {};
  const bySubject: Record<string, string[]> = {};
  for (const subject of subjects) {
    bySubject[subject.Id] = configuredBySubject[subject.Id] !== undefined
      ? normalizeTemplateFields(configuredBySubject[subject.Id])
      : legacyTemplates.get(subject.Id) ?? [];
  }
  return {
    Pages: {
      Basic: {
        alwaysOnBottom: true,
        windowTitle: basic?.windowTitle || "作业",
        zoom: Number.isFinite(zoom) ? Math.min(150, Math.max(70, zoom)) : 100,
        contentScale: Number.isFinite(contentScale) ? Math.min(150, Math.max(80, contentScale)) : 110,
        boardOpacity: Number.isFinite(boardOpacity) ? Math.min(100, Math.max(0, boardOpacity)) : 100,
        hideDueDate: basic?.hideDueDate === true,
        hideHomeworkCount: basic?.hideHomeworkCount === true,
        compactMode: basic?.compactMode !== false,
        autoFontSize: basic?.autoFontSize === true,
        disableWindowCorners: basic?.disableWindowCorners === true,
        quickExportPath: basic?.quickExportPath ?? "",
        footerScale: Number.isFinite(footerScale) ? Math.min(140, Math.max(80, Math.round(footerScale / 5) * 5)) : 100,
        footerShowText: basic?.footerShowText === true,
        experimentalFeatures,
        cloudShare: experimentalFeatures && basic?.cloudShare === true,
        autoCheckUpdates: basic?.autoCheckUpdates !== false,
        includePrerelease: basic?.includePrerelease === true,
        onboardingCompleted: basic?.onboardingCompleted !== false,
        themeTop: themePalette.top,
        themeBottom: themePalette.bottom,
      },
      Subjects: { items: subjects },
      Templates: {
        Common: normalizeTemplateFields(templates?.Common),
        BySubject: bySubject,
      },
      QuickPhrases: {
        items: quickPhraseItems,
        initialized: true,
      },
      Tags: {
        items: Array.isArray(tags)
          ? tags
            .filter((tag) => tag.Id && tag.Name)
            .map((tag) => ({
              Id: tag.Id,
              Name: tag.Name.trim(),
              Color: /^#[0-9a-f]{6}$/i.test(tag.Color) ? tag.Color : DEFAULT_TAG_COLOR,
            }))
          : structuredClone(DEFAULT_TAGS),
      },
    },
  };
}

export function getTagTextColor(hex: string): string {
  const red = Number.parseInt(hex.slice(1, 3), 16);
  const green = Number.parseInt(hex.slice(3, 5), 16);
  const blue = Number.parseInt(hex.slice(5, 7), 16);
  const luminance = (0.299 * red + 0.587 * green + 0.114 * blue) / 255;
  return luminance > 0.68 ? "#1f2d3d" : "#ffffff";
}
