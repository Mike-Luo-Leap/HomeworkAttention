import { invoke, isTauri } from "@tauri-apps/api/core";
import { emit, listen } from "@tauri-apps/api/event";
import { getCurrentWindow, PhysicalPosition, PhysicalSize } from "@tauri-apps/api/window";
import { disable as disableAutostart, enable as enableAutostart, isEnabled as isAutostartEnabled } from "@tauri-apps/plugin-autostart";
import { save } from "@tauri-apps/plugin-dialog";
import { openUrl } from "@tauri-apps/plugin-opener";

type Subject = { Id: string; Name: string };
type Templates = { Common: string[]; BySubject: Record<string, string[]>; Keypad: string[] };
type HomeworkTag = { Id: string; Name: string; Color: string };
type HomeworkItem = {
  Id: string;
  SubjectId: string;
  ContentHtml: string;
  DueAt: string;
  CreatedAt: string;
  UpdatedAt: string;
  Tags?: string[];
};
type Settings = {
  Pages: {
    Basic: {
      alwaysOnBottom: boolean;
      windowTitle: string;
      zoom: number;
      contentScale: number;
      boardOpacity: number;
      hideDueDate: boolean;
      quickExportPath: string;
    };
    Subjects: { items: Subject[] };
    Templates: Templates;
    Tags: { items: HomeworkTag[] };
  };
};
type DataFile = "Settings.json" | "Homework.json";

const SETTINGS_KEY = "homework-attention-settings";
const HOMEWORK_KEY = "homework-attention-homework";
const WECHAT_FILE_TRANSFER_URL = "https://filehelper.weixin.qq.com/";
const DEFAULT_TAG_COLOR = "#2196F3";
const DEFAULT_TAGS: HomeworkTag[] = [
  { Id: "built-in-not-submit", Name: "不交", Color: DEFAULT_TAG_COLOR },
  { Id: "built-in-noon-homework", Name: "中午作业", Color: DEFAULT_TAG_COLOR },
];
const DEFAULT_KEYPAD_FIELDS = ["课", "例", "变", "T", "P"];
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
const defaultSettings: Settings = {
  Pages: {
    Basic: {
      alwaysOnBottom: true,
      windowTitle: "作业",
      zoom: 100,
      contentScale: 110,
      boardOpacity: 100,
      hideDueDate: false,
      quickExportPath: "",
    },
    Subjects: {
      items: DEFAULT_SUBJECT_NAMES.map((Name) => ({
        Id: crypto.randomUUID(),
        Name,
      })),
    },
    Templates: { Common: [], BySubject: {}, Keypad: [...DEFAULT_KEYPAD_FIELDS] },
    Tags: { items: structuredClone(DEFAULT_TAGS) },
  },
};

let settings = defaultSettings;
let homework: Record<string, HomeworkItem> = {};
let locked = true;
let menuOpen = false;
let settingsPage: "Basic" | "Subjects" | "Templates" | "Tags" = "Basic";
let autostartEnabled = false;
let editingSubjectId: string | null = null;
let editingRecords: HomeworkItem[] = [];
let editingExpiredOnly = false;
let editorInitialState = "";
let viewingExpired = false;
let subjectPickerOpen = false;
let windowMaximized = false;
let switchingMaximize = false;
let restoreGeometry: { x: number; y: number; width: number; height: number } | null = null;
let lastNormalGeometry: { x: number; y: number; width: number; height: number } | null = null;
let sharingImage = false;
let shareStatusMessage = "";
let shareStatusIsError = false;
let exportingImage = false;
let exportStatusMessage = "";
let exportStatusIsError = false;
let resolvedQuickExportPath = "";
let undoSnapshot: Record<string, HomeworkItem> | null = null;
let toastTimeout = 0;
const root = document.querySelector<HTMLElement>("#app");
const search = new URLSearchParams(window.location.search);
const viewMode = search.get("view");

function htmlEscape(value: string): string {
  return value.replace(/[&<>"']/g, (character) => {
    const entities: Record<string, string> = {
      "&": "&amp;",
      "<": "&lt;",
      ">": "&gt;",
      '"': "&quot;",
      "'": "&#39;",
    };
    return entities[character] ?? character;
  });
}

function todayPlusOne(): string {
  const date = new Date();
  date.setDate(date.getDate() + 1);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

function localDateKey(date = new Date()): string {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

function isHomeworkExpired(item: HomeworkItem): boolean {
  return /^\d{4}-\d{2}-\d{2}$/.test(item.DueAt) && item.DueAt <= localDateKey();
}

function removeExpiredHomeworkPastRetention(): boolean {
  const retentionLimit = new Date();
  retentionLimit.setDate(retentionLimit.getDate() - 1);
  const oldestRetainedDate = localDateKey(retentionLimit);
  const retainedEntries = Object.entries(homework).filter(([, item]) => (
    !/^\d{4}-\d{2}-\d{2}$/.test(item.DueAt) || item.DueAt >= oldestRetainedDate
  ));
  if (retainedEntries.length === Object.keys(homework).length) return false;
  homework = Object.fromEntries(retainedEntries);
  return true;
}

function hasActiveHomework(subjectId: string): boolean {
  return Object.values(homework).some((item) => item.SubjectId === subjectId && !isHomeworkExpired(item));
}

function normalizeTemplateFields(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return [...new Set(value
    .filter((field): field is string => typeof field === "string")
    .map((field) => field.trim())
    .filter(Boolean))];
}

function normalizeKeypadFields(value: unknown): string[] {
  if (!Array.isArray(value)) return [...DEFAULT_KEYPAD_FIELDS];
  return [...new Set(value
    .filter((field): field is string => typeof field === "string")
    .map((field) => field.trim())
    .filter((field) => Array.from(field).length === 1))]
    .slice(0, 5);
}

function normalizeSettings(input: Partial<Settings> | null): Settings {
  const basic = input?.Pages?.Basic;
  const subjectInputs = input?.Pages?.Subjects?.items;
  const tags = input?.Pages?.Tags?.items;
  const templates = input?.Pages?.Templates;
  const zoom = Number(basic?.zoom ?? 100);
  const contentScale = Number(basic?.contentScale ?? 110);
  const boardOpacity = Number(basic?.boardOpacity ?? 100);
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
        quickExportPath: basic?.quickExportPath ?? "",
      },
      Subjects: { items: subjects },
      Templates: {
        Common: normalizeTemplateFields(templates?.Common),
        BySubject: bySubject,
        Keypad: normalizeKeypadFields(templates?.Keypad),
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

async function readFile<T>(name: DataFile, browserKey: string): Promise<T | null> {
  if (isTauri()) {
    const content = await invoke<string | null>("read_data_file", { name });
    return content ? (JSON.parse(content) as T) : null;
  }
  const content = localStorage.getItem(browserKey);
  return content ? (JSON.parse(content) as T) : null;
}

async function writeFile(name: DataFile, browserKey: string, data: unknown): Promise<void> {
  const content = JSON.stringify(data, null, 2);
  if (isTauri()) {
    await invoke("write_data_file", { name, content });
  } else {
    localStorage.setItem(browserKey, content);
  }
}

async function saveSettings(): Promise<void> {
  await writeFile("Settings.json", SETTINGS_KEY, settings);
  await notifyDataChanged("settings-changed");
}

async function saveHomework(): Promise<void> {
  await writeFile("Homework.json", HOMEWORK_KEY, homework);
  await notifyDataChanged("homework-changed");
}

async function notifyDataChanged(event: "settings-changed" | "homework-changed"): Promise<void> {
  if (isTauri()) await emit(event);
}

async function openPopup(view: "editor" | "settings" | "export", subjectId?: string, expiredOnly = false): Promise<void> {
  if (isTauri()) {
    await invoke("open_popup_window", {
      view,
      subjectId: subjectId ?? null,
      expiredOnly,
    });
  }
}

async function closeCurrentWindow(): Promise<void> {
  if (isTauri()) await getCurrentWindow().close();
}

function showToast(message: string): void {
  const toast = document.querySelector<HTMLElement>("#toast");
  if (!toast) return;
  toast.textContent = message;
  toast.classList.add("visible");
  window.clearTimeout(toastTimeout);
  toastTimeout = window.setTimeout(() => toast.classList.remove("visible"), 2600);
}

function confirmAction(
  message: string,
  options: { title?: string; confirmText?: string; danger?: boolean } = {},
): Promise<boolean> {
  return new Promise((resolve) => {
    document.querySelector(".confirm-backdrop")?.remove();
    const backdrop = document.createElement("div");
    backdrop.className = "confirm-backdrop";
    backdrop.innerHTML = `
      <section class="confirm-dialog" role="alertdialog" aria-modal="true" aria-labelledby="confirm-dialog-title">
        <h2 id="confirm-dialog-title">${htmlEscape(options.title ?? "请确认")}</h2>
        <p class="confirm-message">${htmlEscape(message)}</p>
        <footer class="dialog-footer">
          <button class="text-button" type="button" data-confirm="cancel">取消</button>
          <button class="primary-button${options.danger ? " confirm-danger-button" : ""}" type="button" data-confirm="ok">${htmlEscape(options.confirmText ?? "确定")}</button>
        </footer>
      </section>`;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === "Escape") {
        event.preventDefault();
        close(false);
      }
    };
    function close(result: boolean): void {
      document.removeEventListener("keydown", onKeyDown, true);
      backdrop.remove();
      resolve(result);
    }
    backdrop.addEventListener("click", (event) => {
      if (event.target === backdrop) close(false);
    });
    backdrop.querySelector("[data-confirm='cancel']")?.addEventListener("click", () => close(false));
    backdrop.querySelector("[data-confirm='ok']")?.addEventListener("click", () => close(true));
    document.addEventListener("keydown", onKeyDown, true);
    document.body.append(backdrop);
    backdrop.querySelector<HTMLButtonElement>("[data-confirm='cancel']")?.focus();
  });
}

function icon(name: string): string {
  const paths: Record<string, string> = {
    menu: '<path d="M4 6h16M4 12h16M4 18h16"/>',
    add: '<path d="M12 5v14M5 12h14"/>',
    lock: '<rect x="5" y="10" width="14" height="11" rx="2"/><path d="M8 10V7a4 4 0 0 1 8 0v3"/>',
    unlock: '<rect x="5" y="10" width="14" height="11" rx="2"/><path d="M8 10V7a4 4 0 0 1 7-2"/>',
    image: '<rect x="3" y="4" width="18" height="16" rx="2"/><circle cx="8.5" cy="9" r="1.5"/><path d="m21 15-5-5L5 20"/>',
    quick: '<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6M8 13h8M8 17h5"/>',
    folder: '<path d="M3 7a2 2 0 0 1 2-2h5l2 2h7a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/><path d="M3 10h18"/>',
    undo: '<path d="M9 14 4 9l5-5"/><path d="M4 9h10a6 6 0 0 1 0 12h-2"/>',
    settings: '<circle cx="12" cy="12" r="3"/><path d="m19.4 15 1.1 1.9-2 2-1.9-1.1a7 7 0 0 1-2 .8L14 21h-4l-.6-2.4a7 7 0 0 1-2-.8L5.5 19l-2-2L4.6 15a7 7 0 0 1-.8-2L1.5 12v-1l2.3-.6a7 7 0 0 1 .8-2L3.5 6.5l2-2L7.4 5.6a7 7 0 0 1 2-.8L10 2.5h4l.6 2.3a7 7 0 0 1 2 .8l1.9-1.1 2 2L19.4 8.4a7 7 0 0 1 .8 2l2.3.6v1l-2.3.6a7 7 0 0 1-.8 2Z"/>',
    trash: '<path d="M3 6h18M8 6V4h8v2m3 0-1 14H6L5 6m4 4v6m6-6v6"/>',
    edit: '<path d="m15 5 4 4M4 20l4-.8L19 8a2.8 2.8 0 0 0-4-4L4 15z"/>',
    close: '<path d="m18 6-12 12M6 6l12 12"/>',
    maximize: '<rect x="5" y="5" width="14" height="14" rx="1.5"/>',
    restore: '<rect x="8" y="3" width="13" height="13" rx="1.5"/><path d="M8 8H4.5A1.5 1.5 0 0 0 3 9.5v10A1.5 1.5 0 0 0 4.5 21h10a1.5 1.5 0 0 0 1.5-1.5V16"/>',
    bold: '<path d="M7 5h6a4 4 0 0 1 0 8H7zm0 8h7a4 4 0 0 1 0 8H7z"/>',
    italic: '<path d="M14 4h6M4 20h6M15 4 9 20"/>',
    underline: '<path d="M6 4v7a6 6 0 0 0 12 0V4M4 21h16"/>',
    palette: '<circle cx="12" cy="12" r="10"/><path d="M8 14a2 2 0 1 0 0 4h1v-4zm8-7h.01M7 9h.01M11 5h.01"/>',
    chevron: '<path d="m9 18 6-6-6-6"/>',
    clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
    keyboard: '<rect x="2" y="6" width="20" height="12" rx="2"/><path d="M6 10h.01M10 10h.01M14 10h.01M18 10h.01M6 14h.01M18 14h.01M9 14h6"/>',
    pin: '<path d="m16 3 5 5-4 1-4 4 1 5-2 2-4-6-5-1 2-2 5 1 4-4z"/>',
  };
  return `<svg viewBox="0 0 24 24" aria-hidden="true">${paths[name] ?? ""}</svg>`;
}

function renderBoard(): void {
  if (!root) return;
  const basic = settings.Pages.Basic;
  const subjects = settings.Pages.Subjects.items;
  const subjectsWithHomework = subjects
    .map((subject) => ({
      subject,
      items: Object.values(homework).filter((item) => (
        item.SubjectId === subject.Id && isHomeworkExpired(item) === viewingExpired
      )),
    }))
    .filter(({ items }) => items.length > 0);
  const groupsMarkup = subjectsWithHomework.length
    ? `<div class="subject-card-grid">${subjectsWithHomework.map(({ subject, items }) => {
        return `
          <button class="subject-card" data-subject-card="${subject.Id}" ${locked ? "" : "tabindex=-1"}>
            <span class="subject-card-heading"><strong>${htmlEscape(subject.Name)}</strong><span class="subject-card-count">${items.length} 条作业</span></span>
            <span class="subject-card-preview">${items.map((item) => `<span class="subject-preview-line"><span class="subject-preview-body"><span class="subject-preview-content">${sanitizeRichHtml(item.ContentHtml)}</span>${renderSelectedTagBadges(item.Tags ?? [])}</span></span>`).join("")}</span>
            ${basic.hideDueDate ? "" : `<span class="subject-card-due">过期时间 · ${htmlEscape(items[0].DueAt)}</span>`}
            <span class="subject-card-open">${icon("chevron")}</span>
          </button>`;
      }).join("")}</div>`
    : `<div class="empty-board"><span class="empty-icon">${icon("pin")}</span><strong>${viewingExpired ? "没有过期作业" : "还没有作业"}</strong><span>${viewingExpired ? "过期作业会在这里保留一天。" : "点击底部“布置”给科目添加作业。"}</span></div>`;

  const zoom = basic.zoom / 100;
  const contentScale = basic.contentScale / 100;
  const cardScale = Number((basic.contentScale / 110).toFixed(4));
  const boardOpacity = Number((basic.boardOpacity / 100).toFixed(2));
  root.innerHTML = `
    <main class="app-shell ${locked ? "is-locked" : "is-unlocked"} ${basic.hideDueDate ? "hide-due" : ""}" style="zoom:${zoom};--content-scale:${contentScale};--card-scale:${cardScale};--board-opacity:${boardOpacity}">
      <header class="titlebar">
        <div class="app-title" data-drag-handle>${htmlEscape(basic.windowTitle)}</div>
        <div class="titlebar-actions">
          <button class="icon-button ${menuOpen ? "active" : ""}" data-action="menu" aria-label="更多选项" title="更多选项">${icon("menu")}</button>
          <button class="icon-button" data-action="undo" aria-label="撤销" title="撤销" ${undoSnapshot && locked ? "" : "disabled"}>${icon("undo")}</button>
          <button class="icon-button ${!locked ? "active" : ""}" data-action="lock" aria-label="${locked ? "解锁窗口" : "锁定窗口"}" title="${locked ? "点击解锁并移动窗口" : "点击锁定窗口"}">
            <span class="lock-track"><span class="lock-thumb">${icon(locked ? "lock" : "unlock")}</span></span>
          </button>
          <span class="toolbar-divider"></span>
          <button class="icon-button" data-action="export" aria-label="发送作业图片" title="发送作业图片">${icon("image")}</button>
          <button class="icon-button" data-action="maximize" aria-label="${windowMaximized ? "还原窗口大小" : "最大化窗口"}" title="${windowMaximized ? "还原窗口大小" : "最大化窗口"}">${icon(windowMaximized ? "restore" : "maximize")}</button>
          <button class="icon-button minimize-button" data-action="minimize" aria-label="隐藏到系统托盘" title="隐藏到系统托盘"><span></span></button>
        </div>
        ${menuOpen ? renderMenu() : ""}
      </header>
      <div class="board-area">
        <div class="board">
          ${viewingExpired ? `<h2 class="board-view-heading">过期作业</h2>` : ""}
          ${groupsMarkup}
        </div>
        ${!locked ? `<div class="unlock-guide">
          <div class="unlock-guide-card">
            <div class="guide-window-illustration"><div class="guide-window-frame"><span></span></div><i></i><b></b></div>
            <p>窗口已解锁</p>
            <span>拖动标题栏移动窗口，拖动边缘调整大小。</span>
            <small>作业内容编辑已暂停，点击右上角锁定按钮继续编辑。</small>
          </div>
        </div>` : ""}
        <footer class="board-footer">
          ${locked ? `<div class="board-footer-actions"><div class="content-size-controls" aria-label="作业文字大小"><button data-action="content-smaller" aria-label="缩小作业文字" title="缩小作业文字">A−</button><button data-action="content-larger" aria-label="放大作业文字" title="放大作业文字">A+</button></div>${viewingExpired
            ? `<button class="add-homework expired-homework-toggle" data-action="toggle-expired">${icon("chevron")}<span>返回作业</span></button>`
            : `<button class="expired-homework-toggle" data-action="toggle-expired"><span>查看过期的作业</span></button><button class="add-homework" data-action="add">${icon("add")}<span>布置</span></button>`}</div>` : `<span class="move-hint">${icon("unlock")}窗口已解锁，拖动标题栏移动 · 内容编辑已暂停</span>`}
        </footer>
      </div>
      <div id="toast" class="toast" role="status" aria-live="polite"></div>
      ${renderEditor()}
      ${renderSubjectPicker()}
      ${renderSubjectDialog()}
    </main>`;
  attachBoardEvents();
  applyWindowSettings().catch((error: unknown) => showToast(`窗口设置失败：${String(error)}`));
}

function renderMenu(): string {
  return `
    <div class="menu-panel" role="menu">
      <div class="menu-heading">${icon("settings")}<span>更多选项</span></div>
      <div class="menu-setting-row"><span>界面缩放</span><span class="menu-stepper"><button data-action="zoom-out" aria-label="缩小">−</button><span>${settings.Pages.Basic.zoom}%</span><button data-action="zoom-in" aria-label="放大">＋</button></span></div>
      <div class="menu-setting-row"><span>主界面透明度</span><span class="menu-stepper"><button data-action="opacity-down" aria-label="降低透明度">−</button><span>${settings.Pages.Basic.boardOpacity}%</span><button data-action="opacity-up" aria-label="提高透明度">＋</button></span></div>
      <div class="menu-separator"></div>
      <button class="menu-item" data-action="clear" ${Object.keys(homework).length === 0 || !locked ? "disabled" : ""}>${icon("trash")}<span>一键清除作业</span></button>
      <button class="menu-item" data-action="settings" ${!locked ? "disabled" : ""}>${icon("settings")}<span>设置</span></button>
      <button class="menu-item" data-action="close">${icon("close")}<span>关闭并保存应用</span></button>
    </div>`;
}

function renderExportWindow(): void {
  if (!root) return;
  const nativePopup = isTauri() && viewMode === "export";
  const quickPath = resolvedQuickExportPath
    || settings.Pages.Basic.quickExportPath
    || (isTauri() ? "正在读取系统图片目录…" : "浏览器默认下载目录");
  root.innerHTML = `
    <main class="settings-shell export-shell">
      ${nativePopup ? "" : `<header class="settings-titlebar"><span class="settings-app-icon">${icon("image")}</span><span>导出作业图片</span><span class="settings-window-caption">作业板</span><button class="icon-button settings-close" data-action="close-export" aria-label="关闭导出窗口">${icon("close")}</button></header>`}
      <header class="settings-banner export-banner"><h1>导出作业图片</h1><span>保存到本机，或发送到微信</span></header>
      <div class="export-columns">
        <section class="export-column export-local-panel" aria-labelledby="local-export-title">
          <div class="export-column-heading"><span class="export-column-icon">${icon("image")}</span><h2 id="local-export-title">保存到本机</h2></div>
          <button class="export-action-button" data-action="quick-export" ${exportingImage ? "disabled" : ""}>
            <span class="export-action-icon">${icon("quick")}</span>
            <span class="export-action-copy"><strong>${exportingImage ? "正在导出…" : "快捷导出"}</strong><small>直接保存到下方显示的文件夹</small></span>
          </button>
          <p class="export-path-info">当前快捷导出路径：<strong>${htmlEscape(quickPath)}</strong></p>
          <div class="export-column-spacer"></div>
          <button class="export-action-button secondary-export-button" data-action="custom-export" ${exportingImage ? "disabled" : ""}>
            <span class="export-action-icon">${icon("folder")}</span>
            <span class="export-action-copy"><strong>手动选择保存位置</strong><small>打开系统保存窗口，选择文件名和位置</small></span>
          </button>
          <p class="export-status ${exportStatusIsError ? "is-error" : ""}" role="status" aria-live="polite">${htmlEscape(exportStatusMessage)}</p>
        </section>
        <section class="export-column export-share-panel" aria-labelledby="share-export-title">
          <div class="export-column-heading"><span class="export-column-icon">${icon("quick")}</span><h2 id="share-export-title">发送到微信</h2></div>
          <button class="export-action-button share-action-button" data-action="share-image" ${sharingImage ? "disabled" : ""}>
            <span class="export-action-icon">${icon("image")}</span>
            <span class="export-action-copy"><strong>${sharingImage ? "正在准备图片…" : "复制并打开微信文件传输助手"}</strong><small>图片会复制到剪贴板，并打开微信网页</small></span>
          </button>
          <p class="share-intro">打开微信文件传输助手后，用手机微信扫码登录，再把图片粘贴发送给自己。</p>
          <ol class="share-steps">
            <li><div class="share-step-copy"><strong>扫码登录</strong><span>使用手机微信扫描电脑屏幕上的二维码，并在手机上确认登录。</span></div></li>
            <li><div class="share-step-copy"><strong>打开文件传输助手</strong><span>在网页会话列表中点按“文件传输助手”。</span></div></li>
            <li><div class="share-step-copy"><strong>粘贴并发送</strong><span>点按消息输入区并选择“粘贴”，然后点发送。触摸屏可长按输入区调出粘贴菜单。</span></div></li>
          </ol>
          <p class="share-status ${shareStatusIsError ? "is-error" : ""}" role="status" aria-live="polite">${htmlEscape(shareStatusMessage)}</p>
        </section>
      </div>
      <div id="toast" class="toast settings-toast" role="status" aria-live="polite"></div>
    </main>`;
  attachBoardEvents();
}

function renderSubjectPicker(): string {
  if (!subjectPickerOpen) return "";
  const availableSubjects = settings.Pages.Subjects.items.filter(
    (subject) => !hasActiveHomework(subject.Id),
  );
  return `
    <div class="modal-backdrop subject-picker-backdrop" data-modal-backdrop="subject-picker">
      <section class="subject-picker-dialog" role="dialog" aria-modal="true" aria-labelledby="subject-picker-title">
        <header class="dialog-header"><div><span class="dialog-kicker">NEW HOMEWORK</span><h2 id="subject-picker-title">选择要布置作业的科目</h2></div><button class="icon-button dialog-close" data-action="cancel-subject-picker" aria-label="关闭">${icon("close")}</button></header>
        ${availableSubjects.length
          ? `<div class="subject-picker-list">${availableSubjects.map((subject) => `<button class="subject-picker-option" data-action="pick-subject" data-id="${subject.Id}"><span class="subject-color-dot"></span><span>${htmlEscape(subject.Name)}</span>${icon("chevron")}</button>`).join("")}</div>`
          : `<div class="subject-picker-empty">${settings.Pages.Subjects.items.length ? "所有科目都已有作业，点击科目卡片即可编辑。" : "还没有科目，请先在设置中添加科目。"}</div>`}
        <footer class="dialog-footer"><button class="text-button" data-action="cancel-subject-picker">取消</button></footer>
      </section>
    </div>`;
}

function getEditorTemplates(subjectId: string | null | undefined): string[] {
  const templates = settings.Pages.Templates;
  const dedicated = subjectId ? templates.BySubject[subjectId] ?? [] : [];
  const seen = new Set<string>();
  const result: string[] = [];
  for (const field of [...dedicated, ...templates.Common]) {
    const key = field.toLocaleLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(field);
  }
  return result;
}

function renderEditorTemplateButtons(subjectId: string | null | undefined): string {
  return getEditorTemplates(subjectId)
    .map((field) => `<button class="subject-quick-field" data-quick-field="${htmlEscape(field)}">${htmlEscape(field)}</button>`)
    .join("");
}

function renderEditor(standalone = false): string {
  if (!editingSubjectId) return "";
  const earliestDueDate = todayPlusOne();
  const recordDueDate = editingRecords[0]?.DueAt;
  const selectedDate = recordDueDate && recordDueDate >= earliestDueDate
    ? recordDueDate
    : earliestDueDate;
  const templateFields = getEditorTemplates(editingSubjectId);
  const rows = editingRecords.length
    ? editingRecords.map((record) => renderHomeworkLine(record.ContentHtml, record.Tags ?? [])).join("")
    : renderHomeworkLine("", []);
  return `
    ${standalone ? `<main class="popup-editor-shell">` : `<div class="modal-backdrop" data-modal-backdrop="editor">`}
      <section class="editor-dialog" role="dialog" aria-modal="true" aria-labelledby="editor-title">
        <header class="dialog-header"><div><span class="dialog-kicker">HOMEWORK</span><h2 id="editor-title">${editingRecords.length ? "编辑作业" : "布置作业"}</h2></div>${standalone ? "" : `<button class="icon-button dialog-close" data-action="cancel-editor" aria-label="关闭">${icon("close")}</button>`}</header>
        <div class="editor-fields">
          <label class="editor-field"><span class="field-label">科目</span><select class="select-field" id="homework-subject" ${editingRecords.length ? "disabled" : ""}>${settings.Pages.Subjects.items
            .filter((item) => editingRecords.length > 0
              || item.Id === editingSubjectId
              || !hasActiveHomework(item.Id))
            .map((item) => `<option value="${item.Id}" ${item.Id === editingSubjectId ? "selected" : ""}>${htmlEscape(item.Name)}</option>`)
            .join("")}</select></label>
          <label class="editor-field due-editor-field"><span class="field-label">过期时间</span><input class="date-field" id="homework-due" type="date" min="${earliestDueDate}" value="${selectedDate}"></label>
          <p class="field-caption">默认第二天；本学科作业共用一个过期时间。过期时间为交作业的时间。</p>
        </div>
        <div class="editor-layout">
          <div class="editor-main">
            <div class="format-toolbar" role="toolbar" aria-label="文本格式">
              <button class="format-button" data-format="bold" aria-label="加粗" title="加粗">${icon("bold")}</button>
              <button class="format-button" data-format="italic" aria-label="斜体" title="斜体">${icon("italic")}</button>
              <button class="format-button" data-format="underline" aria-label="下划线" title="下划线">${icon("underline")}</button>
              <div class="format-color-group">
                <label class="format-color" title="字体颜色">${icon("palette")}<input type="color" data-color-picker value="#000000" aria-label="自定义字体颜色"></label>
                <div class="quick-colors" aria-label="快捷字体颜色">
                  <button class="quick-color" data-color="#000000" aria-label="黑色" title="黑色" style="--swatch-color:#000000"></button>
                  <button class="quick-color" data-color="#FFFFFF" aria-label="白色" title="白色" style="--swatch-color:#FFFFFF"></button>
                  <button class="quick-color" data-color="#EB3324" aria-label="红色" title="红色" style="--swatch-color:#EB3324"></button>
                  <button class="quick-color" data-color="#0000FF" aria-label="蓝色" title="蓝色" style="--swatch-color:#0000FF"></button>
                  <button class="quick-color" data-color="#75F94D" aria-label="绿色" title="绿色" style="--swatch-color:#75F94D"></button>
                </div>
              </div>
              <span class="toolbar-spacer"></span><span class="format-hint">每行一条作业</span>
            </div>
            <ul class="rich-editor" id="rich-editor" role="list" aria-label="作业内容">${rows}</ul>
            <div class="editor-quick-fields" id="editor-quick-fields" ${(templateFields.length || settings.Pages.Tags.items.length) ? "" : "hidden"}>
              <div class="editor-shortcut-group" id="editor-template-buttons" aria-label="作业模板" ${templateFields.length ? "" : "hidden"}>${renderEditorTemplateButtons(editingSubjectId)}</div>
              ${settings.Pages.Tags.items.length ? `<div class="editor-shortcut-group editor-tag-controls" aria-label="作业标签">${settings.Pages.Tags.items.map((tag) => {
                const color = /^#[0-9a-f]{6}$/i.test(tag.Color) ? tag.Color : DEFAULT_TAG_COLOR;
                return `<button class="homework-tag" data-homework-tag="${tag.Id}" aria-pressed="false" style="--tag-color:${color};--tag-text-color:${getTagTextColor(color)}">${htmlEscape(tag.Name)}</button>`;
              }).join("")}</div>` : ""}
            </div>
          </div>
          <aside class="editor-keypad" aria-label="输入键盘">
            ${["1", "2", "3", "4", "5", "6", "7", "8", "9", "-", "0"].map((key) => `<button class="keypad-key" data-keypad="${key}">${key}</button>`).join("")}
            <button class="keypad-key keypad-backspace" data-keypad="backspace" aria-label="退格">←</button>
            <button class="keypad-key keypad-wide" data-keypad="，" aria-label="逗号">，</button>
            <button class="keypad-key keypad-wide" data-keypad="space">空格</button>
            <button class="keypad-key keypad-wide" data-keypad="enter">换行</button>
            <div class="keypad-quick-fields" aria-label="常用快捷文本">
              ${settings.Pages.Templates.Keypad.map((field) => `<button class="subject-quick-field" data-quick-field="${htmlEscape(field)}">${htmlEscape(field)}</button>`).join("")}
            </div>
          </aside>
        </div>
        <footer class="dialog-footer">
          <button class="text-button" data-action="cancel-editor">取消</button>
          <span class="dialog-footer-spacer"></span>
          ${editingRecords.length ? `<button class="text-button delete-homework-button" data-action="delete-editor">${icon("trash")}<span>删除</span></button>` : ""}
          <button class="primary-button" data-action="save-editor">保存作业</button>
        </footer>
      </section>
      ${standalone ? `<div id="toast" class="toast" role="status" aria-live="polite"></div>` : ""}
    ${standalone ? "</main>" : "</div>"}`;
}

function renderHomeworkLine(contentHtml: string, selectedTagIds: string[]): string {
  const content = sanitizeRichHtml(contentHtml) || "<br>";
  return `<li class="homework-entry" data-tags="${htmlEscape(selectedTagIds.join(","))}"><div class="homework-entry-content" contenteditable="true" role="textbox" aria-label="作业内容">${content}</div><div class="homework-entry-tags">${renderInlineTagBadges(selectedTagIds)}</div></li>`;
}

function renderInlineTagBadges(selectedTagIds: string[]): string {
  return selectedTagIds.map((id) => {
    const tag = settings.Pages.Tags.items.find((item) => item.Id === id);
    if (!tag) return "";
    const color = /^#[0-9a-f]{6}$/i.test(tag.Color) ? tag.Color : DEFAULT_TAG_COLOR;
    return `<span class="homework-tag-badge" style="--tag-color:${color};--tag-text-color:${getTagTextColor(color)}">${htmlEscape(tag.Name)}</span>`;
  }).join("");
}

function renderSelectedTagBadges(selectedTagIds: string[]): string {
  const badges = selectedTagIds.map((id) => {
    const tag = settings.Pages.Tags.items.find((item) => item.Id === id);
    if (!tag) return "";
    const color = /^#[0-9a-f]{6}$/i.test(tag.Color) ? tag.Color : DEFAULT_TAG_COLOR;
    return `<span class="homework-tag-badge" style="--tag-color:${color};--tag-text-color:${getTagTextColor(color)}">${htmlEscape(tag.Name)}</span>`;
  }).join("");
  return badges ? `<span class="subject-preview-tags">${badges}</span>` : "";
}

function getTagTextColor(hex: string): string {
  const red = Number.parseInt(hex.slice(1, 3), 16);
  const green = Number.parseInt(hex.slice(3, 5), 16);
  const blue = Number.parseInt(hex.slice(5, 7), 16);
  const luminance = (0.299 * red + 0.587 * green + 0.114 * blue) / 255;
  return luminance > 0.68 ? "#1f2d3d" : "#ffffff";
}

function renderSubjectDialog(): string {
  if (subjectDialogOpen === undefined) return "";
  const subject = settings.Pages.Subjects.items.find((item) => item.Id === subjectDialogOpen);
  return `
    <div class="modal-backdrop subject-modal-backdrop">
      <section class="subject-dialog" role="dialog" aria-modal="true" aria-labelledby="subject-dialog-title">
        <h2 id="subject-dialog-title">${subject ? "编辑科目" : "添加科目"}</h2>
        <label class="field-label" for="subject-name">科目名称</label>
        <input id="subject-name" class="text-field" maxlength="32" value="${htmlEscape(subject?.Name ?? "")}" placeholder="例如：数学">
        <footer class="dialog-footer"><button class="text-button" data-action="cancel-subject">取消</button><button class="primary-button" data-action="save-subject">保存</button></footer>
      </section>
    </div>`;
}

let subjectDialogOpen: string | null | undefined;

function renderSettings(): void {
  if (!root) return;
  const subjectPage = settingsPage === "Subjects";
  const templatePage = settingsPage === "Templates";
  const tagPage = settingsPage === "Tags";
  const nativePopup = isTauri() && viewMode === "settings";
  const content = subjectPage
    ? renderSubjectsPage()
    : templatePage
      ? renderTemplatesPage()
      : tagPage
        ? renderTagsPage()
        : renderBasicPage();
  root.innerHTML = `
    <main class="settings-shell">
      ${nativePopup ? "" : `<header class="settings-titlebar"><span class="settings-app-icon">${icon("settings")}</span><span>应用设置</span><span class="settings-window-caption">作业板设置</span><button class="icon-button settings-close" data-action="settings-close" aria-label="关闭设置">${icon("close")}</button></header>`}
      <header class="settings-banner"><h1>应用设置</h1><span>作业板</span></header>
      <div class="settings-layout">
        <nav class="settings-nav" aria-label="设置页面">
          <button class="settings-nav-item ${settingsPage === "Basic" ? "selected" : ""}" data-page="Basic">基本</button>
          <button class="settings-nav-item ${subjectPage ? "selected" : ""}" data-page="Subjects">科目</button>
          <button class="settings-nav-item ${templatePage ? "selected" : ""}" data-page="Templates">模板</button>
          <button class="settings-nav-item ${tagPage ? "selected" : ""}" data-page="Tags">标签</button>
        </nav>
        <section class="settings-content">${content}</section>
      </div>
      ${renderSubjectDialog()}
      <div id="toast" class="toast settings-toast" role="status" aria-live="polite"></div>
    </main>`;
  attachSettingsEvents();
}

function renderBasicPage(): string {
  const basic = settings.Pages.Basic;
  return `
    <div class="settings-section-heading">${icon("settings")}<h2>基本</h2></div>
    <div class="settings-card toggle-card"><span class="setting-icon">${icon("pin")}</span><div class="setting-copy"><strong>窗口置底</strong><span>作业板固定在桌面底层，不会遮挡其他窗口。</span></div><span class="setting-fixed-value">始终开启</span></div>
    <div class="settings-card toggle-card"><span class="setting-icon">${icon("quick")}</span><div class="setting-copy"><strong>开机自启</strong><span>登录系统后自动启动作业板。</span></div><button class="toggle-switch ${autostartEnabled ? "on" : ""}" type="button" role="switch" aria-checked="${autostartEnabled}" aria-label="开机自启" data-action="toggle-autostart" ${isTauri() ? "" : "disabled"}><span></span></button></div>
    <div class="settings-card toggle-card"><span class="setting-icon">${icon("clock")}</span><div class="setting-copy"><strong>隐藏过期时间</strong><span>开启后，作业板主界面的科目卡片不再显示过期时间。</span></div><button class="toggle-switch ${basic.hideDueDate ? "on" : ""}" type="button" role="switch" aria-checked="${basic.hideDueDate}" aria-label="隐藏过期时间" data-action="toggle-hide-due"><span></span></button></div>
    <label class="settings-card input-card"><span class="setting-icon">${icon("image")}</span><span class="setting-copy"><strong>窗口标题</strong><span>在作业板窗口上显示的标题。</span></span><input class="settings-inline-input" data-setting="windowTitle" maxlength="24" value="${htmlEscape(basic.windowTitle)}" aria-label="窗口标题"></label>
    <label class="settings-card input-card export-path-card"><span class="setting-icon">${icon("quick")}</span><span class="setting-copy"><strong>快捷导出图片路径</strong><span>选择图片保存目录；留空时使用系统图片目录。</span></span><input class="settings-inline-input path-input" data-setting="quickExportPath" value="${htmlEscape(basic.quickExportPath)}" placeholder="留空则保存到图片文件夹" aria-label="快捷导出图片路径"></label>
    <div class="settings-section-heading secondary-heading">${icon("pin")}<h2>窗口行为</h2></div>
    <div class="settings-note-card">窗口锁定时可以编辑作业；解锁后可拖动窗口，编辑功能会暂时停用。</div>`;
}

function renderSubjectsPage(): string {
  const items = settings.Pages.Subjects.items;
  return `
    <div class="subjects-heading"><div><span class="page-eyebrow">HOMEWORK ORGANIZATION</span><h2>科目</h2><p>管理作业板中显示的科目。</p></div><button class="add-subject-button" data-action="add-subject">${icon("add")}<span>添加科目</span></button></div>
    <div class="subject-settings-list">
      ${items.length ? items.map((item) => `<section class="subject-setting-card">
        <header class="subject-setting-row"><span class="subject-color-dot"></span><span class="subject-setting-name">${htmlEscape(item.Name)}</span><button class="row-icon-button" data-action="edit-subject" data-id="${item.Id}" aria-label="编辑${htmlEscape(item.Name)}">${icon("edit")}</button><button class="row-icon-button delete-button" data-action="delete-subject" data-id="${item.Id}" aria-label="删除${htmlEscape(item.Name)}">${icon("trash")}</button></header>
      </section>`).join("") : `<div class="subjects-empty"><strong>还没有添加科目</strong><span>添加科目后即可开始布置作业。</span></div>`}
    </div>`;
}

function renderTemplateFields(list: string[], scope: "common" | "subject", subjectId = ""): string {
  const emptyText = scope === "common" ? "还没有通用作业模板" : "还没有专用作业模板";
  return `
    <div class="subject-quick-field-list">${list.length
      ? list.map((field, index) => `<div class="subject-quick-field-item"><span>${htmlEscape(field)}</span><button class="row-icon-button delete-button" data-action="delete-template" data-scope="${scope}"${subjectId ? ` data-id="${subjectId}"` : ""} data-index="${index}" aria-label="删除模板${htmlEscape(field)}">${icon("trash")}</button></div>`).join("")
      : `<span class="quick-field-empty">${emptyText}</span>`}</div>`;
}

function renderTemplatesPage(): string {
  const subjects = settings.Pages.Subjects.items;
  const templates = settings.Pages.Templates;
  return `
    <div class="subjects-heading"><div><span class="page-eyebrow">HOMEWORK TEMPLATES</span><h2>模板</h2><p>布置作业时点按模板即可填入内容。专用模板会显示在通用模板前面。</p></div></div>
    <section class="template-section">
      <div class="template-section-heading"><h3>通用作业模板</h3><p>无论选择哪个科目，都会显示这些模板。</p></div>
      <div class="subject-setting-card template-card">
        <div class="subject-quick-field-editor">
          <form class="quick-field-add" data-template-form="common"><input class="quick-field-input" maxlength="32" placeholder="添加通用作业模板" aria-label="添加通用作业模板"><button class="quick-field-add-button" type="submit" aria-label="添加通用作业模板">${icon("add")}</button></form>
          ${renderTemplateFields(templates.Common, "common")}
        </div>
      </div>
    </section>
    <section class="template-section">
      <label class="settings-card input-card keypad-fields-setting">
        <span class="setting-icon">${icon("quick")}</span>
        <span class="setting-copy"><strong>数字小键盘快捷文本</strong><span>依次输入最多 5 个单字，例如：课例变TP。</span></span>
        <input class="settings-inline-input" data-setting="keypadFields" maxlength="10" value="${htmlEscape(templates.Keypad.join(""))}" aria-label="数字小键盘快捷文本">
      </label>
    </section>
    <section class="template-section">
      <div class="template-section-heading"><h3>专用作业模板</h3><p>为每一科单独设置，只会在布置对应科目的作业时显示。</p></div>
      ${subjects.length ? `<div class="subject-settings-list">
        ${subjects.map((subject) => `<section class="subject-setting-card">
          <header class="subject-setting-row"><span class="subject-color-dot"></span><span class="subject-setting-name">${htmlEscape(subject.Name)}</span></header>
          <div class="subject-quick-field-editor">
            <form class="quick-field-add" data-template-form="subject" data-subject-id="${subject.Id}"><input class="quick-field-input" maxlength="32" placeholder="为${htmlEscape(subject.Name)}添加专用模板" aria-label="为${htmlEscape(subject.Name)}添加专用作业模板"><button class="quick-field-add-button" type="submit" aria-label="为${htmlEscape(subject.Name)}添加专用作业模板">${icon("add")}</button></form>
            ${renderTemplateFields(templates.BySubject[subject.Id] ?? [], "subject", subject.Id)}
          </div>
        </section>`).join("")}
      </div>` : `<div class="subjects-empty"><strong>还没有添加科目</strong><span>请先在“科目”页面添加科目，再为它们设置专用模板。</span></div>`}
    </section>`;
}

function renderTagsPage(): string {
  return `
    <div class="subjects-heading"><div><span class="page-eyebrow">HOMEWORK LABELS</span><h2>标签</h2><p>自定义作业标签的名称和颜色，标签会显示在每条作业下方。</p></div></div>
    <form class="tag-add-form" id="tag-add-form">
      <input class="tag-name-input" name="name" maxlength="24" placeholder="添加标签名称" aria-label="标签名称">
      <label class="tag-color-picker" title="选择标签颜色"><span>颜色</span><input type="color" name="color" value="${DEFAULT_TAG_COLOR}" aria-label="新标签颜色"></label>
      <button class="primary-button" type="submit">${icon("add")}<span>添加标签</span></button>
    </form>
    <div class="tag-settings-list">
      ${settings.Pages.Tags.items.length
        ? settings.Pages.Tags.items.map((tag) => `<div class="tag-setting-row" data-tag-row="${tag.Id}">
          <span class="tag-preview" style="--tag-color:${tag.Color};--tag-text-color:${getTagTextColor(tag.Color)}">${htmlEscape(tag.Name)}</span>
            <input class="tag-setting-name" data-tag-name="${tag.Id}" maxlength="24" value="${htmlEscape(tag.Name)}" aria-label="标签名称">
            <label class="tag-color-picker" title="修改${htmlEscape(tag.Name)}颜色"><span>颜色</span><input type="color" data-tag-color="${tag.Id}" value="${tag.Color}" aria-label="${htmlEscape(tag.Name)}颜色"></label>
            <button class="row-icon-button delete-button" data-action="delete-tag" data-id="${tag.Id}" aria-label="删除标签${htmlEscape(tag.Name)}">${icon("trash")}</button>
          </div>`).join("")
        : `<div class="subjects-empty"><strong>还没有标签</strong><span>添加标签后，可在编辑作业时为每条作业单独标记。</span></div>`}
    </div>`;
}

async function handleBoardAction(action: string, subjectId?: string): Promise<void> {
  switch (action) {
    case "menu":
      menuOpen = !menuOpen;
      renderBoard();
      break;
    case "lock":
      locked = !locked;
      renderBoard();
      break;
    case "toggle-expired":
      if (locked) {
        viewingExpired = !viewingExpired;
        menuOpen = false;
        renderBoard();
      }
      break;
    case "undo":
      if (undoSnapshot && locked) {
        homework = undoSnapshot;
        undoSnapshot = null;
        await saveHomework();
        renderBoard();
        showToast("已撤销上一步操作");
      }
      break;
    case "add":
      if (locked) {
        const availableSubjects = settings.Pages.Subjects.items.filter(
          (subject) => !hasActiveHomework(subject.Id),
        );
        if (availableSubjects.length === 1) {
          await openPopup("editor", availableSubjects[0].Id);
          if (!isTauri()) await openEditor(availableSubjects[0].Id);
        } else {
          subjectPickerOpen = true;
          renderBoard();
        }
      }
      break;
    case "cancel-subject-picker":
      subjectPickerOpen = false;
      renderBoard();
      break;
    case "pick-subject": {
      if (subjectId) {
        subjectPickerOpen = false;
        if (isTauri()) {
          renderBoard();
          await openPopup("editor", subjectId);
        } else {
          await openEditor(subjectId);
        }
      }
      break;
    }
    case "settings":
      if (locked) {
        menuOpen = false;
        if (isTauri()) {
          renderBoard();
          await openPopup("settings");
        }
        else renderSettings();
      }
      break;
    case "cancel-editor":
      await cancelEditor();
      break;
    case "save-editor":
      await saveEditor();
      break;
    case "delete-editor":
      await deleteEditor();
      break;
    case "clear":
      if (
        locked
        && Object.keys(homework).length
        && await confirmAction("确定要清除所有作业吗？清除后可以点击撤销恢复。", {
          title: "清除作业",
          danger: true,
        })
      ) {
        undoSnapshot = structuredClone(homework);
        homework = {};
        await saveHomework();
        renderBoard();
        showToast("作业已清除，可以点击撤销恢复");
      }
      break;
    case "zoom-in":
    case "zoom-out":
      settings.Pages.Basic.zoom = Math.max(
        70,
        Math.min(150, settings.Pages.Basic.zoom + (action === "zoom-in" ? 10 : -10)),
      );
      await saveSettings();
      renderBoard();
      break;
    case "opacity-up":
    case "opacity-down":
      settings.Pages.Basic.boardOpacity = Math.max(
        0,
        Math.min(100, settings.Pages.Basic.boardOpacity + (action === "opacity-up" ? 10 : -10)),
      );
      await saveSettings();
      renderBoard();
      break;
    case "content-larger":
    case "content-smaller":
      settings.Pages.Basic.contentScale = Math.max(
        80,
        Math.min(150, settings.Pages.Basic.contentScale + (action === "content-larger" ? 10 : -10)),
      );
      await saveSettings();
      renderBoard();
      break;
    case "export":
      menuOpen = false;
      exportStatusMessage = "";
      exportStatusIsError = false;
      shareStatusMessage = "";
      shareStatusIsError = false;
      if (isTauri()) await openPopup("export");
      else {
        resolvedQuickExportPath = settings.Pages.Basic.quickExportPath || "浏览器默认下载目录";
        renderExportWindow();
      }
      break;
    case "quick-export":
      await exportBoardToQuickPath();
      break;
    case "custom-export":
      await exportBoardToCustomPath();
      break;
    case "share-image":
      await shareBoardWithWeChat();
      break;
    case "close-export":
      if (viewMode === "export") await closeCurrentWindow();
      else renderBoard();
      break;
    case "minimize":
      if (isTauri()) await getCurrentWindow().hide();
      break;
    case "maximize":
      await toggleMaximizeWindow();
      break;
    case "open-osk":
      if (!isTauri()) {
        showToast("系统虚拟键盘只能在桌面应用中使用");
        break;
      }
      try {
        await invoke("open_onscreen_keyboard");
      } catch (error) {
        showToast(`无法打开系统虚拟键盘：${String(error)}`);
      }
      break;
    case "close":
      menuOpen = false;
      if (isTauri()) {
        if (await confirmAction("确定关闭并保存应用吗？关闭后作业板将退出。", { title: "关闭应用" })) {
          await Promise.all([saveSettings(), saveHomework()]);
          await invoke("exit_application");
        } else {
          renderBoard();
        }
      } else {
        renderBoard();
        showToast("作业已自动保存；关闭应用请关闭浏览器标签页");
      }
      break;
  }
}

async function openEditor(subjectId?: string): Promise<void> {
  return openSubjectEditor(subjectId, false);
}

async function openSubjectEditor(subjectId: string | undefined, expiredOnly: boolean): Promise<void> {
  const subject = settings.Pages.Subjects.items.find((item) => item.Id === subjectId);
  if (!subject) {
    showToast("请先在设置中添加一个科目");
    return;
  }
  if (isTauri()) {
    await openPopup("editor", subject.Id, expiredOnly);
    return;
  }
  subjectPickerOpen = false;
  editingSubjectId = subject.Id;
  editingExpiredOnly = expiredOnly;
  editingRecords = Object.values(homework).filter((item) => (
    item.SubjectId === subject.Id && isHomeworkExpired(item) === expiredOnly
  ));
  renderBoard();
  editorInitialState = readEditorState();
  document.querySelector<HTMLElement>(".homework-entry-content")?.focus();
}

function readEditorState(): string {
  const subjectId = document.querySelector<HTMLSelectElement>("#homework-subject")?.value ?? "";
  const dueAt = document.querySelector<HTMLInputElement>("#homework-due")?.value ?? "";
  return JSON.stringify({ subjectId, dueAt, lines: getEditorLines() });
}

async function cancelEditor(): Promise<void> {
  if (document.querySelector("#rich-editor") && readEditorState() !== editorInitialState) {
    const confirmed = await confirmAction("当前有未保存的修改，确定放弃并关闭吗？", {
      title: "放弃修改",
      danger: true,
    });
    if (!confirmed) return;
  }
  if (viewMode === "editor") {
    await closeCurrentWindow();
    return;
  }
  editingSubjectId = null;
  editingRecords = [];
  editingExpiredOnly = false;
  editorInitialState = "";
  renderBoard();
}

function getEditorLines(): Array<{ ContentHtml: string; Tags: string[] }> {
  const editor = document.querySelector<HTMLElement>("#rich-editor");
  if (!editor) return [];
  return Array.from(editor.querySelectorAll<HTMLLIElement>(".homework-entry")).map((line) => {
    const content = line.querySelector<HTMLElement>(".homework-entry-content");
    return {
      ContentHtml: sanitizeRichHtml(content?.innerHTML ?? ""),
      Tags: (line.dataset.tags ?? "").split(",").filter((tagId) => (
        tagId && settings.Pages.Tags.items.some((tag) => tag.Id === tagId)
      )),
    };
  }).filter(({ ContentHtml, Tags }) => (
    ContentHtml.replace(/<br\s*\/?>/gi, "").trim() !== "" || Tags.length > 0
  ));
}

function sanitizeRichHtml(html: string): string {
  const parsed = new DOMParser().parseFromString(html, "text/html");
  const allowed = new Set(["B", "STRONG", "I", "EM", "U", "SPAN", "FONT", "BR"]);
  const clean = (node: Node): string => {
    if (node.nodeType === Node.TEXT_NODE) return htmlEscape(node.textContent ?? "");
    if (!(node instanceof HTMLElement)) return "";
    const children = Array.from(node.childNodes).map(clean).join("");
    if (!allowed.has(node.tagName)) return children;
    if (node.tagName === "SPAN" || node.tagName === "FONT") {
      const color = node.tagName === "FONT" ? node.getAttribute("color") ?? "" : node.style.color;
      return /^#[0-9a-f]{3,8}$/i.test(color) || /^rgb\(\s*\d+\s*,\s*\d+\s*,\s*\d+\s*\)$/.test(color)
        ? `<span style="color:${color}">${children}</span>`
        : children;
    }
    return node.tagName === "BR" ? "<br>" : `<${node.tagName.toLowerCase()}>${children}</${node.tagName.toLowerCase()}>`;
  };
  return Array.from(parsed.body.childNodes).map(clean).join("").trim();
}

async function saveEditor(): Promise<void> {
  const subjectSelect = document.querySelector<HTMLSelectElement>("#homework-subject");
  const dueInput = document.querySelector<HTMLInputElement>("#homework-due");
  const subjectId = subjectSelect?.value;
  if (!subjectId || !dueInput?.value) {
    showToast("请选择科目和过期时间");
    return;
  }
  const earliestDueDate = todayPlusOne();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dueInput.value) || dueInput.value < earliestDueDate) {
    showToast("过期时间最早只能设置为明天");
    dueInput.min = earliestDueDate;
    return;
  }
  const lines = getEditorLines();
  if (!lines.length && !editingRecords.length) {
    showToast("请至少填写一条作业内容");
    return;
  }
  const nextRecords: HomeworkItem[] = lines.map(({ ContentHtml, Tags }, index) => {
    const old = editingRecords[index];
    const timestamp = new Date().toISOString();
    return {
      Id: old?.Id ?? crypto.randomUUID(),
      SubjectId: subjectId,
      ContentHtml,
      DueAt: dueInput.value,
      CreatedAt: old?.CreatedAt ?? timestamp,
      UpdatedAt: timestamp,
      Tags,
    };
  });
  const latestHomework = (await readFile<Record<string, HomeworkItem>>("Homework.json", HOMEWORK_KEY)) ?? {};
  const updated = { ...latestHomework };
  editingRecords.forEach((item) => delete updated[item.Id]);
  nextRecords.forEach((item) => (updated[item.Id] = item));
  const previousHomework = homework;
  const previousUndoSnapshot = undoSnapshot;
  undoSnapshot = structuredClone(latestHomework);
  homework = updated;
  try {
    await saveHomework();
  } catch (error) {
    homework = previousHomework;
    undoSnapshot = previousUndoSnapshot;
    throw error;
  }
  if (viewMode === "editor") {
    await closeCurrentWindow();
    return;
  }
  editingSubjectId = null;
  editingRecords = [];
  editingExpiredOnly = false;
  renderBoard();
  showToast(lines.length ? "作业已保存" : "该科目的作业已清空");
}

async function deleteEditor(): Promise<void> {
  if (!editingSubjectId || !editingRecords.length) return;
  const subject = settings.Pages.Subjects.items.find((item) => item.Id === editingSubjectId);
  if (!await confirmAction(`确定删除${subject ? `“${subject.Name}”` : "该科目"}当前${editingExpiredOnly ? "过期" : ""}作业吗？`, {
    title: "删除作业",
    danger: true,
  })) return;

  const latestHomework = (await readFile<Record<string, HomeworkItem>>("Homework.json", HOMEWORK_KEY)) ?? {};
  const previousHomework = homework;
  undoSnapshot = structuredClone(latestHomework);
  const removedIds = new Set(editingRecords.map((item) => item.Id));
  homework = Object.fromEntries(Object.entries(latestHomework).filter(([id]) => !removedIds.has(id)));
  try {
    await saveHomework();
    if (viewMode === "editor") {
      await closeCurrentWindow();
      return;
    }
    editingSubjectId = null;
    editingRecords = [];
    editingExpiredOnly = false;
    renderBoard();
    showToast("作业已删除，可以点击撤销恢复");
  } catch (error) {
    homework = previousHomework;
    undoSnapshot = null;
    throw error;
  }
}

function bindQuickFieldButton(button: HTMLButtonElement): void {
  button.addEventListener("mousedown", (event) => event.preventDefault());
  button.addEventListener("click", () => {
    const field = button.dataset.quickField;
    if (field !== undefined) insertEditorText(field);
  });
}

function updateEditorTemplates(subjectId: string): void {
  const templateHost = document.querySelector<HTMLElement>("#editor-template-buttons");
  if (!templateHost) return;
  const fields = getEditorTemplates(subjectId);
  templateHost.innerHTML = renderEditorTemplateButtons(subjectId);
  templateHost.hidden = fields.length === 0;
  templateHost.querySelectorAll<HTMLButtonElement>("[data-quick-field]").forEach(bindQuickFieldButton);
  const container = document.querySelector<HTMLElement>("#editor-quick-fields");
  if (container) container.hidden = fields.length === 0 && settings.Pages.Tags.items.length === 0;
}

function attachEditorEvents(): void {
  const editor = document.querySelector<HTMLElement>("#rich-editor");
  root?.querySelectorAll<HTMLButtonElement>("[data-format]").forEach((button) => {
    button.addEventListener("mousedown", (event) => event.preventDefault());
    button.addEventListener("click", () => {
      const line = getActiveEditorLine(editor);
      if (!line) return;
      getHomeworkContent(line).focus();
      document.execCommand(button.dataset.format ?? "", false);
      getHomeworkContent(line).focus();
    });
  });
  document.querySelector<HTMLInputElement>("[data-color-picker]")?.addEventListener("input", (event) => {
    const line = getActiveEditorLine(editor);
    if (!line) return;
    getHomeworkContent(line).focus();
    document.execCommand("foreColor", false, (event.currentTarget as HTMLInputElement).value);
  });
  root?.querySelectorAll<HTMLButtonElement>("[data-color]").forEach((button) => {
    button.addEventListener("mousedown", (event) => event.preventDefault());
    button.addEventListener("click", () => {
      const line = getActiveEditorLine(editor);
      if (!line) return;
      getHomeworkContent(line).focus();
      document.execCommand("foreColor", false, button.dataset.color ?? "#000000");
    });
  });
  root?.querySelectorAll<HTMLButtonElement>("[data-homework-tag]").forEach((button) => {
    button.addEventListener("mousedown", (event) => event.preventDefault());
    button.addEventListener("click", () => {
      const entry = getActiveEditorLine(editor);
      if (!editor || !entry) return;
      const tagId = button.dataset.homeworkTag;
      if (!tagId) return;
      const selectedTags = new Set((entry.dataset.tags ?? "").split(",").filter(Boolean));
      if (selectedTags.has(tagId)) selectedTags.delete(tagId);
      else selectedTags.add(tagId);
      entry.dataset.tags = [...selectedTags].join(",");
      renderLineTagBadges(entry, [...selectedTags]);
      updateTagControlState(editor, entry);
      getHomeworkContent(entry).focus();
      placeCaretBeforeTags(entry);
    });
  });
  editor?.addEventListener("focusin", (event) => {
    const entry = (event.target as HTMLElement).closest<HTMLElement>(".homework-entry");
    if (entry) updateTagControlState(editor, entry);
  });
  root?.querySelectorAll<HTMLButtonElement>("[data-quick-field]").forEach(bindQuickFieldButton);
  root?.querySelectorAll<HTMLButtonElement>("[data-keypad]").forEach((button) => {
    button.addEventListener("mousedown", (event) => event.preventDefault());
    button.addEventListener("click", () => {
      const key = button.dataset.keypad;
      if (key === "backspace") {
        backspaceEditorLine(editor);
      } else if (key === "space") {
        insertEditorText(" ");
      } else if (key === "enter") {
        insertEditorNewLine(editor);
      } else if (key !== undefined) {
        insertEditorText(key);
      }
    });
  });
  const subjectSelect = document.querySelector<HTMLSelectElement>("#homework-subject");
  subjectSelect?.addEventListener("change", () => updateEditorTemplates(subjectSelect.value));
  editor?.addEventListener("keydown", (event) => {
    const line = (event.target as HTMLElement).closest<HTMLElement>(".homework-entry");
    if (!line) return;
    if (event.key === "Enter") {
      event.preventDefault();
      splitEditorLine(line);
    } else if (event.key === "Backspace" && mergeEditorLineBackward(line)) {
      event.preventDefault();
    }
  });
  root?.querySelector("[data-modal-backdrop='editor']")?.addEventListener("click", (event) => {
    if (event.target === event.currentTarget) {
      void cancelEditor().catch((error: unknown) => showToast(`关闭编辑失败：${String(error)}`));
    }
  });
  root?.querySelector("[data-modal-backdrop='subject-picker']")?.addEventListener("click", (event) => {
    if (event.target === event.currentTarget) {
      subjectPickerOpen = false;
      renderBoard();
    }
  });
}

function updateTagControlState(editor: HTMLElement, entry: HTMLElement): void {
  const selectedTags = new Set((entry.dataset.tags ?? "").split(",").filter(Boolean));
  editor.parentElement?.querySelectorAll<HTMLButtonElement>("[data-homework-tag]").forEach((button) => {
    const selected = Boolean(button.dataset.homeworkTag && selectedTags.has(button.dataset.homeworkTag));
    button.setAttribute("aria-pressed", String(selected));
    button.classList.toggle("selected", selected);
  });
}

function getActiveEditorLine(editor: HTMLElement | null): HTMLElement | null {
  if (!editor) return null;
  const selection = window.getSelection();
  if (selection?.rangeCount && editor.contains(selection.anchorNode)) {
    const active = selection.anchorNode instanceof HTMLElement
      ? selection.anchorNode.closest<HTMLElement>(".homework-entry")
      : selection.anchorNode?.parentElement?.closest<HTMLElement>(".homework-entry");
    if (active) return active;
  }
  return editor.querySelector<HTMLElement>(".homework-entry");
}

function getHomeworkContent(line: HTMLElement): HTMLElement {
  const content = line.querySelector<HTMLElement>(".homework-entry-content");
  if (!content) throw new Error("作业内容编辑区域不存在");
  return content;
}

function focusEditorAtSelection(editor: HTMLElement | null): HTMLElement | null {
  const line = getActiveEditorLine(editor);
  if (!line) return null;
  const content = getHomeworkContent(line);
  const selection = window.getSelection();
  if (selection?.rangeCount && content.contains(selection.anchorNode)) {
    content.focus();
    return line;
  }
  content.focus();
  const range = document.createRange();
  range.selectNodeContents(content);
  range.collapse(false);
  selection?.removeAllRanges();
  selection?.addRange(range);
  return line;
}

function insertEditorText(text: string): void {
  const editor = document.querySelector<HTMLElement>("#rich-editor");
  if (!focusEditorAtSelection(editor)) return;
  document.execCommand("insertText", false, text);
}

function insertEditorNewLine(editor: HTMLElement | null): void {
  const lineEditor = focusEditorAtSelection(editor);
  if (lineEditor) splitEditorLine(lineEditor);
}

function splitEditorLine(lineEditor: HTMLElement): void {
  const content = getHomeworkContent(lineEditor);
  const selection = window.getSelection();
  const range = selection?.rangeCount ? selection.getRangeAt(0) : null;
  if (!range || !content.contains(range.startContainer)) return;
  range.deleteContents();
  const remainderRange = range.cloneRange();
  remainderRange.setEnd(content, content.childNodes.length);
  const remainder = remainderRange.extractContents();
  const template = document.createElement("ul");
  template.innerHTML = renderHomeworkLine("", []);
  const nextEntry = template.firstElementChild;
  if (!(nextEntry instanceof HTMLLIElement)) return;
  const nextContent = getHomeworkContent(nextEntry);
  nextContent.replaceChildren(remainder);
  if (!nextContent.hasChildNodes()) nextContent.innerHTML = "<br>";
  lineEditor.after(nextEntry);
  const nextRange = document.createRange();
  nextRange.selectNodeContents(nextContent);
  nextRange.collapse(true);
  nextContent.focus();
  selection?.removeAllRanges();
  selection?.addRange(nextRange);
}

function renderLineTagBadges(line: HTMLElement, tagIds: string[]): void {
  const tagContainer = line.querySelector<HTMLElement>(".homework-entry-tags");
  if (tagContainer) tagContainer.innerHTML = renderInlineTagBadges(tagIds);
}

function placeCaretBeforeTags(line: HTMLElement): void {
  const selection = window.getSelection();
  const range = document.createRange();
  const content = getHomeworkContent(line);
  range.selectNodeContents(content);
  range.collapse(false);
  selection?.removeAllRanges();
  selection?.addRange(range);
}

function mergeEditorLineBackward(line: HTMLElement): boolean {
  const content = getHomeworkContent(line);
  const selection = window.getSelection();
  if (!selection?.rangeCount) return false;
  const range = selection.getRangeAt(0);
  if (!range.collapsed || !content.contains(range.startContainer)) return false;
  const start = document.createRange();
  start.selectNodeContents(content);
  start.collapse(true);
  if (range.compareBoundaryPoints(Range.START_TO_START, start) !== 0) return false;
  const previous = line.previousElementSibling as HTMLElement | null;
  if (!previous?.classList.contains("homework-entry")) return false;
  const previousContent = getHomeworkContent(previous);
  const mergedTags = new Set([
    ...(previous.dataset.tags ?? "").split(",").filter(Boolean),
    ...(line.dataset.tags ?? "").split(",").filter(Boolean),
  ]);
  const currentIsEmpty = !content.textContent?.trim();
  const previousIsEmpty = !previousContent.textContent?.trim();
  const fragment = document.createDocumentFragment();
  const contentNodes = Array.from(content.childNodes).filter((node) => (
    !(currentIsEmpty && node instanceof HTMLBRElement)
  ));
  contentNodes.forEach((node) => fragment.append(node));
  if (previousIsEmpty) previousContent.replaceChildren();
  const lastMovedNode = fragment.lastChild;
  previousContent.append(fragment);
  previous.dataset.tags = [...mergedTags].join(",");
  renderLineTagBadges(previous, [...mergedTags]);
  line.remove();
  const insertionPoint = document.createRange();
  if (lastMovedNode?.parentNode === previousContent) insertionPoint.setStartAfter(lastMovedNode);
  else insertionPoint.selectNodeContents(previousContent);
  insertionPoint.collapse(true);
  previousContent.focus();
  selection.removeAllRanges();
  selection.addRange(insertionPoint);
  const editor = document.querySelector<HTMLElement>("#rich-editor");
  if (editor) updateTagControlState(editor, previous);
  return true;
}

function backspaceEditorLine(editor: HTMLElement | null): void {
  const line = focusEditorAtSelection(editor);
  if (!line) return;
  const selection = window.getSelection();
  const range = selection?.rangeCount ? selection.getRangeAt(0) : null;
  if (range?.collapsed && mergeEditorLineBackward(line)) return;
  document.execCommand("delete", false);
}

function attachBoardEvents(): void {
  root?.querySelectorAll<HTMLElement>("[data-action]").forEach((button) => {
    button.addEventListener("click", (event) => {
      event.stopPropagation();
      if (button.dataset.action === "save-editor") {
        void saveEditor().catch((error: unknown) => showToast(`保存作业失败：${String(error)}`));
        return;
      }
      if (button.dataset.action === "cancel-editor") {
        void cancelEditor().catch((error: unknown) => showToast(`关闭作业窗口失败：${String(error)}`));
        return;
      }
      void handleBoardAction(button.dataset.action ?? "", button.dataset.id).catch((error: unknown) => {
        showToast(`操作失败：${String(error)}`);
      });
    });
  });
  root?.querySelectorAll<HTMLElement>("[data-drag-handle]").forEach((element) => {
    element.addEventListener("pointerdown", (event) => {
      if (locked || !isTauri() || (event.target as HTMLElement).closest("button")) return;
      void getCurrentWindow().startDragging().catch((error: unknown) => showToast(`移动窗口失败：${String(error)}`));
    });
  });
  root?.querySelectorAll<HTMLButtonElement>("[data-subject-card]").forEach((card) => {
    card.addEventListener("click", () => {
      if (locked) {
        void openSubjectEditor(card.dataset.subjectCard, viewingExpired).catch((error: unknown) => {
          showToast(`打开作业窗口失败：${String(error)}`);
        });
      }
    });
  });
  attachEditorEvents();
}

function attachSettingsEvents(): void {
  root?.querySelectorAll<HTMLButtonElement>("[data-page]").forEach((button) => {
    button.addEventListener("click", () => {
      const page = button.dataset.page;
      settingsPage = page === "Subjects" || page === "Templates" || page === "Tags" ? page : "Basic";
      renderSettings();
    });
  });
  root?.querySelectorAll<HTMLElement>("[data-action]").forEach((button) => {
    button.addEventListener("click", (event) => {
      event.stopPropagation();
      const action = button.dataset.action;
      if (action === "settings-close") {
        if (viewMode === "settings") {
          void closeCurrentWindow().catch((error: unknown) => showToast(`关闭设置窗口失败：${String(error)}`));
        } else {
          renderBoard();
        }
      } else if (action === "toggle-autostart") {
        void toggleAutostart();
      } else if (action === "toggle-hide-due") {
        void toggleHideDueDate();
      } else if (action === "add-subject") {
        subjectDialogOpen = null;
        renderSettings();
        document.querySelector<HTMLInputElement>("#subject-name")?.focus();
      } else if (action === "edit-subject") {
        subjectDialogOpen = button.dataset.id ?? null;
        renderSettings();
        document.querySelector<HTMLInputElement>("#subject-name")?.focus();
      } else if (action === "cancel-subject") {
        subjectDialogOpen = undefined;
        renderSettings();
      } else if (action === "save-subject") {
        void saveSubject();
      } else if (action === "delete-subject") {
        void deleteSubject(button.dataset.id ?? "");
      } else if (action === "delete-template") {
        void deleteTemplate(button.dataset.scope ?? "", button.dataset.id ?? "", Number(button.dataset.index));
      } else if (action === "delete-tag") {
        void deleteTag(button.dataset.id ?? "");
      }
    });
  });
  root?.querySelector<HTMLFormElement>("#tag-add-form")?.addEventListener("submit", (event) => {
    event.preventDefault();
    const form = event.currentTarget as HTMLFormElement;
    const name = form.querySelector<HTMLInputElement>("[name='name']")?.value ?? "";
    const color = form.querySelector<HTMLInputElement>("[name='color']")?.value ?? DEFAULT_TAG_COLOR;
    void addTag(name, color);
  });
  root?.querySelectorAll<HTMLInputElement>("[data-tag-name]").forEach((input) => {
    input.addEventListener("change", () => void updateTag(input.dataset.tagName ?? "", input.value));
  });
  root?.querySelectorAll<HTMLInputElement>("[data-tag-color]").forEach((input) => {
    input.addEventListener("change", () => {
      const tagId = input.dataset.tagColor ?? "";
      void updateTag(tagId, undefined, input.value);
    });
  });
  root?.querySelectorAll<HTMLFormElement>("[data-template-form]").forEach((form) => {
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      void addTemplate(
        form.dataset.templateForm ?? "",
        form.dataset.subjectId,
        form.querySelector<HTMLInputElement>("input")?.value ?? "",
      );
    });
  });
  root?.querySelectorAll<HTMLInputElement>("[data-setting]").forEach((input) => {
    input.addEventListener("change", () => void updateSetting(input));
    if (input.type === "range") {
      input.addEventListener("input", () => {
        const output = input.parentElement?.querySelector("output");
        if (output) output.textContent = `${input.value}%`;
      });
    }
  });
}

async function toggleAutostart(): Promise<void> {
  const nextEnabled = !autostartEnabled;
  try {
    if (nextEnabled) await enableAutostart();
    else await disableAutostart();
    autostartEnabled = nextEnabled;
    renderSettings();
  } catch (error) {
    showToast(`设置开机自启失败：${String(error)}`);
  }
}

async function toggleHideDueDate(): Promise<void> {
  const previous = settings.Pages.Basic.hideDueDate;
  settings.Pages.Basic.hideDueDate = !previous;
  try {
    await saveSettings();
    renderSettings();
  } catch (error) {
    settings.Pages.Basic.hideDueDate = previous;
    renderSettings();
    showToast(`保存设置失败：${String(error)}`);
  }
}

async function updateSetting(input: HTMLInputElement): Promise<void> {
  const field = input.dataset.setting;
  if (field === "windowTitle") settings.Pages.Basic.windowTitle = input.value.trim() || "作业";
  if (field === "quickExportPath") settings.Pages.Basic.quickExportPath = input.value.trim();
  if (field === "keypadFields") {
    const previous = [...settings.Pages.Templates.Keypad];
    settings.Pages.Templates.Keypad = normalizeKeypadFields(
      Array.from(input.value.replace(/\s/g, "")),
    );
    input.value = settings.Pages.Templates.Keypad.join("");
    try {
      await saveSettings();
    } catch (error) {
      settings.Pages.Templates.Keypad = previous;
      input.value = previous.join("");
      showToast(`保存设置失败：${String(error)}`);
    }
    return;
  }
  try {
    await saveSettings();
    if (field === "windowTitle") renderSettings();
  } catch (error) {
    showToast(`保存设置失败：${String(error)}`);
  }
}

async function saveSubject(): Promise<void> {
  const input = document.querySelector<HTMLInputElement>("#subject-name");
  const name = input?.value.trim();
  if (!name) {
    showToast("请输入科目名称");
    return;
  }
  const existing = subjectDialogOpen
    ? settings.Pages.Subjects.items.find((item) => item.Id === subjectDialogOpen)
    : undefined;
  const duplicate = settings.Pages.Subjects.items.some(
    (item) => item.Name.toLocaleLowerCase() === name.toLocaleLowerCase() && item.Id !== existing?.Id,
  );
  if (duplicate) {
    showToast("这个科目已经存在");
    return;
  }
  const previousSubjects = structuredClone(settings.Pages.Subjects.items);
  const previousTemplates = structuredClone(settings.Pages.Templates);
  if (existing) {
    existing.Name = name;
  } else {
    const id = crypto.randomUUID();
    settings.Pages.Subjects.items.push({ Id: id, Name: name });
    settings.Pages.Templates.BySubject[id] = [];
  }
  try {
    await saveSettings();
    subjectDialogOpen = undefined;
    renderSettings();
  } catch (error) {
    settings.Pages.Subjects.items = previousSubjects;
    settings.Pages.Templates = previousTemplates;
    showToast(`保存科目失败：${String(error)}`);
  }
}

async function addTemplate(scope: string, subjectId: string | undefined, value: string): Promise<void> {
  const field = value.trim();
  if (!field) return;
  if (scope !== "common" && scope !== "subject") return;
  const subject = scope === "subject"
    ? settings.Pages.Subjects.items.find((item) => item.Id === subjectId)
    : undefined;
  const list = scope === "common"
    ? settings.Pages.Templates.Common
    : subject
      ? settings.Pages.Templates.BySubject[subject.Id] ?? (settings.Pages.Templates.BySubject[subject.Id] = [])
      : undefined;
  if (!list) return;
  if (list.some((item) => item.toLocaleLowerCase() === field.toLocaleLowerCase())) {
    showToast("这个模板已经存在");
    return;
  }
  const previous = [...list];
  list.push(field);
  try {
    await saveSettings();
    renderSettings();
    if (scope === "common") {
      root?.querySelector<HTMLInputElement>("[data-template-form='common'] input")?.focus();
      return;
    }
    const form = Array.from(root?.querySelectorAll<HTMLFormElement>("[data-template-form='subject']") ?? [])
      .find((candidate) => candidate.dataset.subjectId === subjectId);
    form?.querySelector<HTMLInputElement>("input")?.focus();
  } catch (error) {
    if (scope === "common") settings.Pages.Templates.Common = previous;
    else if (subjectId) settings.Pages.Templates.BySubject[subjectId] = previous;
    showToast(`添加模板失败：${String(error)}`);
  }
}

async function deleteTemplate(scope: string, subjectId: string, index: number): Promise<void> {
  if (scope !== "common" && scope !== "subject") return;
  const subject = scope === "subject"
    ? settings.Pages.Subjects.items.find((item) => item.Id === subjectId)
    : undefined;
  const list = scope === "common"
    ? settings.Pages.Templates.Common
    : subject
      ? settings.Pages.Templates.BySubject[subject.Id]
      : undefined;
  if (!list || !Number.isInteger(index) || index < 0 || index >= list.length) return;
  const field = list[index];
  const message = scope === "common"
    ? `确定删除通用作业模板“${field}”吗？`
    : `确定删除“${subject?.Name ?? ""}”的专用作业模板“${field}”吗？`;
  if (!await confirmAction(message, {
    title: "删除模板",
    danger: true,
  })) return;
  const previous = [...list];
  const updated = list.filter((_, itemIndex) => itemIndex !== index);
  if (scope === "common") settings.Pages.Templates.Common = updated;
  else if (subject) settings.Pages.Templates.BySubject[subject.Id] = updated;
  try {
    await saveSettings();
    renderSettings();
  } catch (error) {
    if (scope === "common") settings.Pages.Templates.Common = previous;
    else if (subject) settings.Pages.Templates.BySubject[subject.Id] = previous;
    showToast(`删除模板失败：${String(error)}`);
  }
}

async function addTag(value: string, color: string): Promise<void> {
  const name = value.trim();
  if (!name) {
    showToast("请输入标签名称");
    return;
  }
  if (settings.Pages.Tags.items.some((tag) => tag.Name.toLocaleLowerCase() === name.toLocaleLowerCase())) {
    showToast("这个标签已经存在");
    return;
  }
  settings.Pages.Tags.items.push({ Id: crypto.randomUUID(), Name: name, Color: color });
  try {
    await saveSettings();
    renderSettings();
  } catch (error) {
    settings.Pages.Tags.items.pop();
    renderSettings();
    showToast(`添加标签失败：${String(error)}`);
  }
}

async function updateTag(tagId: string, name?: string, color?: string): Promise<void> {
  const tag = settings.Pages.Tags.items.find((item) => item.Id === tagId);
  if (!tag) return;
  const nextName = name?.trim();
  if (name !== undefined && !nextName) {
    showToast("标签名称不能为空");
    renderSettings();
    return;
  }
  if (nextName && settings.Pages.Tags.items.some((item) => (
    item.Id !== tagId && item.Name.toLocaleLowerCase() === nextName.toLocaleLowerCase()
  ))) {
    showToast("这个标签已经存在");
    renderSettings();
    return;
  }
  const previous = { ...tag };
  if (nextName) tag.Name = nextName;
  if (color && /^#[0-9a-f]{6}$/i.test(color)) tag.Color = color;
  try {
    await saveSettings();
    renderSettings();
  } catch (error) {
    Object.assign(tag, previous);
    renderSettings();
    showToast(`保存标签失败：${String(error)}`);
  }
}

async function deleteTag(tagId: string): Promise<void> {
  const index = settings.Pages.Tags.items.findIndex((item) => item.Id === tagId);
  if (index < 0) return;
  const tagName = settings.Pages.Tags.items[index].Name;
  if (!await confirmAction(`确定删除标签“${tagName}”吗？已使用该标签的作业将不再显示这个标签。`, {
    title: "删除标签",
    danger: true,
  })) return;
  const [tag] = settings.Pages.Tags.items.splice(index, 1);
  try {
    await saveSettings();
    renderSettings();
  } catch (error) {
    settings.Pages.Tags.items.splice(index, 0, tag);
    renderSettings();
    showToast(`删除标签失败：${String(error)}`);
  }
}

async function deleteSubject(id: string): Promise<void> {
  const subject = settings.Pages.Subjects.items.find((item) => item.Id === id);
  if (!subject) return;
  if (Object.values(homework).some((item) => item.SubjectId === id)) {
    showToast("该科目还有未完成的作业，请先处理作业内容");
    return;
  }
  if (!await confirmAction(`确定删除科目“${subject.Name}”吗？该科目的专用作业模板也会一并删除。`, {
    title: "删除科目",
    danger: true,
  })) return;
  const previousSubjects = settings.Pages.Subjects.items;
  const previousTemplates = settings.Pages.Templates;
  settings.Pages.Subjects.items = settings.Pages.Subjects.items.filter((item) => item.Id !== id);
  const remainingBySubject = { ...settings.Pages.Templates.BySubject };
  delete remainingBySubject[id];
  settings.Pages.Templates = { ...settings.Pages.Templates, BySubject: remainingBySubject };
  try {
    await saveSettings();
    renderSettings();
  } catch (error) {
    settings.Pages.Subjects.items = previousSubjects;
    settings.Pages.Templates = previousTemplates;
    showToast(`删除科目失败：${String(error)}`);
  }
}

async function applyWindowSettings(): Promise<void> {
  if (!isTauri()) return;
  const currentWindow = getCurrentWindow();
  await currentWindow.setAlwaysOnBottom(true);
  await currentWindow.setSkipTaskbar(!windowMaximized);
  await currentWindow.setResizable(windowMaximized || !locked);
}

type WindowGeometry = { x: number; y: number; width: number; height: number };

async function readWindowGeometry(): Promise<WindowGeometry> {
  const currentWindow = getCurrentWindow();
  const [position, size] = await Promise.all([
    currentWindow.outerPosition(),
    currentWindow.innerSize(),
  ]);
  return { x: position.x, y: position.y, width: size.width, height: size.height };
}

function isSameGeometry(a: WindowGeometry, b: WindowGeometry): boolean {
  const tolerance = 2;
  return Math.abs(a.x - b.x) <= tolerance
    && Math.abs(a.y - b.y) <= tolerance
    && Math.abs(a.width - b.width) <= tolerance
    && Math.abs(a.height - b.height) <= tolerance;
}

async function restoreWindowGeometry(target: WindowGeometry): Promise<void> {
  const currentWindow = getCurrentWindow();
  // Let Windows finish the unmaximize transition first. When the window was
  // snapped before maximizing, Windows itself often restores the snapped
  // layout correctly; in that case we must not move it, otherwise the snap
  // state is lost. Only correct the geometry when it ended up elsewhere.
  await new Promise((resolve) => setTimeout(resolve, 120));
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const geometry = await readWindowGeometry();
    if (isSameGeometry(geometry, target)) return;
    await currentWindow.setSize(new PhysicalSize(target.width, target.height));
    await currentWindow.setPosition(new PhysicalPosition(target.x, target.y));
    await new Promise((resolve) => setTimeout(resolve, 90));
  }
  const geometry = await readWindowGeometry();
  if (!isSameGeometry(geometry, target)) {
    await currentWindow.setSize(new PhysicalSize(target.width, target.height));
    await currentWindow.setPosition(new PhysicalPosition(target.x, target.y));
  }
}

async function toggleMaximizeWindow(): Promise<void> {
  if (!isTauri()) {
    showToast("浏览器预览中无法调整窗口大小");
    return;
  }
  if (switchingMaximize) return;
  switchingMaximize = true;
  const currentWindow = getCurrentWindow();
  try {
    if (windowMaximized) {
      await currentWindow.unmaximize();
      windowMaximized = false;
      const geometry = restoreGeometry ?? lastNormalGeometry;
      restoreGeometry = null;
      if (geometry) await restoreWindowGeometry(geometry);
      await new Promise((resolve) => setTimeout(resolve, 120));
      await currentWindow.setAlwaysOnBottom(true);
    } else {
      restoreGeometry = await readWindowGeometry();
      await currentWindow.setSkipTaskbar(false);
      await currentWindow.setResizable(true);
      await currentWindow.maximize();
      await currentWindow.setFocus();
      windowMaximized = true;
    }
    await applyWindowSettings();
  } catch (error) {
    if (!windowMaximized) restoreGeometry = null;
    showToast(`切换最大化失败：${String(error)}`);
    try {
      await applyWindowSettings();
    } catch {
      // Keep the original error visible in the toast.
    }
  } finally {
    switchingMaximize = false;
    renderBoard();
    if (!windowMaximized) {
      void saveWindowGeometry().catch((error: unknown) => {
        showToast(`保存窗口状态失败：${String(error)}`);
      });
    }
  }
}

function serializeBoardSvg(): string {
  const width = 720;
  const contentScale = settings.Pages.Basic.contentScale / 100;
  const padding = 16;
  const cardWidth = 280;
  const cardGap = 12;
  const cardInnerWidth = cardWidth - 30;
  const fontFamily = "Segoe UI, Noto Sans SC, Microsoft YaHei, sans-serif";
  const textCanvas = document.createElement("canvas");
  const measureContext = textCanvas.getContext("2d");
  if (!measureContext) throw new Error("当前环境不支持图片导出");

  type TextStyle = { bold: boolean; italic: boolean; underline: boolean; color: string };
  type TextRun = { text: string; style: TextStyle };
  type TextLine = TextRun[];
  const defaultTextStyle: TextStyle = {
    bold: false,
    italic: false,
    underline: false,
    color: "#000000",
  };
  const fontFor = (style: TextStyle, size: number): string => (
    `${style.italic ? "italic " : ""}${style.bold ? "700" : "400"} ${size}px ${fontFamily}`
  );
  const measureText = (text: string, style: TextStyle, size: number): number => {
    measureContext.font = fontFor(style, size);
    return measureContext.measureText(text).width;
  };
  const getTextLines = (html: string, maxWidth: number, size: number): TextLine[] => {
    const parsed = new DOMParser().parseFromString(sanitizeRichHtml(html), "text/html");
    const tokens: Array<TextRun | null> = [];
    const collect = (node: Node, style: TextStyle): void => {
      if (node.nodeType === Node.TEXT_NODE) {
        const text = (node.textContent ?? "").replace(/\s+/g, " ");
        if (text) tokens.push({ text, style });
        return;
      }
      if (!(node instanceof HTMLElement)) return;
      if (node.tagName === "BR") {
        tokens.push(null);
        return;
      }
      const nextStyle = { ...style };
      if (node.tagName === "B" || node.tagName === "STRONG") nextStyle.bold = true;
      if (node.tagName === "I" || node.tagName === "EM") nextStyle.italic = true;
      if (node.tagName === "U") nextStyle.underline = true;
      if (node.tagName === "SPAN" && node.style.color) nextStyle.color = node.style.color;
      Array.from(node.childNodes).forEach((child) => collect(child, nextStyle));
    };
    Array.from(parsed.body.childNodes).forEach((node) => collect(node, defaultTextStyle));

    const lines: TextLine[] = [];
    let line: TextLine = [];
    let lineWidth = 0;
    const addCharacter = (character: string, style: TextStyle): void => {
      if (!lineWidth && character === " ") return;
      const characterWidth = measureText(character, style, size);
      if (lineWidth + characterWidth > maxWidth && line.length) {
        if (/[，。！？；：、）》】」』,.!?;:)\]}]/.test(character) && line.length) {
          const previous = line[line.length - 1];
          const previousCharacters = Array.from(previous.text);
          const movedCharacter = previousCharacters.pop();
          if (movedCharacter) {
            previous.text = previousCharacters.join("");
            if (!previous.text) line.pop();
            lineWidth -= measureText(movedCharacter, previous.style, size);
            lines.push(line);
            line = [{ text: movedCharacter, style: previous.style }];
            lineWidth = measureText(movedCharacter, previous.style, size);
          } else {
            lines.push(line);
            line = [];
            lineWidth = 0;
          }
        } else {
          lines.push(line);
          line = [];
          lineWidth = 0;
        }
        if (character === " ") return;
      }
      const previous = line[line.length - 1];
      if (previous
        && previous.style.bold === style.bold
        && previous.style.italic === style.italic
        && previous.style.underline === style.underline
        && previous.style.color === style.color) {
        previous.text += character;
      } else {
        line.push({ text: character, style });
      }
      lineWidth += characterWidth;
    };
    for (const token of tokens) {
      if (token === null) {
        lines.push(line);
        line = [];
        lineWidth = 0;
        continue;
      }
      for (const character of Array.from(token.text)) addCharacter(character, token.style);
    }
    if (line.length || !lines.length || tokens[tokens.length - 1] === null) lines.push(line);
    return lines;
  };
  const renderTextLines = (
    lines: TextLine[],
    x: number,
    top: number,
    size: number,
    lineHeight: number,
  ): string => lines.map((line, lineIndex) => {
    let textX = x;
    const baseline = top + lineIndex * lineHeight + size;
    return line.map((run) => {
      const runWidth = measureText(run.text, run.style, size);
      const markup = `<text x="${textX}" y="${baseline}" font-family="${fontFamily}" font-size="${size}" font-weight="${run.style.bold ? 700 : 400}" font-style="${run.style.italic ? "italic" : "normal"}" text-decoration="${run.style.underline ? "underline" : "none"}" fill="${htmlEscape(run.style.color)}" xml:space="preserve">${htmlEscape(run.text)}</text>`;
      textX += runWidth;
      return markup;
    }).join("");
  }).join("");
  const truncateText = (text: string, maxWidth: number, style: TextStyle, size: number): string => {
    if (measureText(text, style, size) <= maxWidth) return text;
    let shortened = "";
    for (const character of Array.from(text)) {
      if (measureText(`${shortened}${character}…`, style, size) > maxWidth) break;
      shortened += character;
    }
    return `${shortened}…`;
  };
  const blendWithWhite = (hex: string, amount: number): string => {
    const channels = [1, 3, 5].map((offset) => Number.parseInt(hex.slice(offset, offset + 2), 16));
    return `#${channels.map((channel) => (
      Math.round(channel * amount + 255 * (1 - amount)).toString(16).padStart(2, "0")
    )).join("")}`;
  };
  const validColor = (color: string): string => (
    /^#[0-9a-f]{6}$/i.test(color) ? color : DEFAULT_TAG_COLOR
  );

  const boardGroups = settings.Pages.Subjects.items
    .map((subject) => ({
      subject,
      items: Object.values(homework).filter((item) => (
        item.SubjectId === subject.Id && isHomeworkExpired(item) === viewingExpired
      )),
    }))
    .filter(({ items }) => items.length);
  const contentFontSize = 18 * contentScale;
  const contentLineHeight = contentFontSize * 1.5;
  const countFontSize = 11 * contentScale;
  const dueFontSize = 11 * contentScale;
  const tagFontSize = 12 * contentScale;
  const tagLineHeight = tagFontSize * 1.3;
  const tagPaddingX = 12 * contentScale;
  const tagPaddingY = 3 * contentScale;
  const tagMinHeight = 26 * contentScale;
  const tagGap = 6 * contentScale;
  const tagRowGap = 5 * contentScale;
  const cardMarkup = boardGroups.map(({ subject, items }) => {
    const itemLayouts = items.map((item) => {
      const lines = getTextLines(item.ContentHtml, cardInnerWidth - 20, contentFontSize);
      const tagRows: Array<Array<{ tag: HomeworkTag; width: number; height: number; lines: TextLine[] }>> = [];
      const tagRowHeights: number[] = [];
      let tagRow: Array<{ tag: HomeworkTag; width: number; height: number; lines: TextLine[] }> = [];
      let tagRowWidth = 0;
      const addTagRow = (): void => {
        tagRows.push(tagRow);
        tagRowHeights.push(Math.max(...tagRow.map(({ height }) => height)));
        tagRow = [];
        tagRowWidth = 0;
      };
      for (const tagId of item.Tags ?? []) {
        const tag = settings.Pages.Tags.items.find((candidate) => candidate.Id === tagId);
        if (!tag) continue;
        const tagWidth = Math.min(cardInnerWidth, measureText(tag.Name, defaultTextStyle, tagFontSize) + tagPaddingX * 2 + 2);
        const tagLines = getTextLines(htmlEscape(tag.Name), tagWidth - tagPaddingX * 2 - 2, tagFontSize);
        const tagHeight = Math.max(tagMinHeight, tagLines.length * tagLineHeight + tagPaddingY * 2 + 2);
        if (tagRow.length && tagRowWidth + tagGap + tagWidth > cardInnerWidth) {
          addTagRow();
        }
        tagRow.push({ tag, width: tagWidth, height: tagHeight, lines: tagLines });
        tagRowWidth += (tagRow.length > 1 ? tagGap : 0) + tagWidth;
      }
      if (tagRow.length) addTagRow();
      const textHeight = Math.max(1, lines.length) * contentLineHeight;
      const tagHeight = tagRowHeights.reduce((total, height) => total + height, 0)
        + Math.max(0, tagRows.length - 1) * tagRowGap
        + (tagRows.length ? tagRowGap : 0);
      return {
        lines,
        tagRows,
        tagRowHeights,
        textHeight,
        height: textHeight + tagHeight,
      };
    });
    const previewHeight = Math.max(
      38,
      itemLayouts.reduce((total, item) => total + item.height, 0) + Math.max(0, itemLayouts.length - 1) * 3,
    );
    const headingFontSize = 18 * contentScale;
    const headingHeight = Math.max(22, headingFontSize * 1.25);
    const dueLineHeight = dueFontSize * 1.3;
    const hideDueDate = settings.Pages.Basic.hideDueDate;
    const height = Math.max(
      hideDueDate ? 108 : 128,
      14 + headingHeight + 8 + previewHeight + (hideDueDate ? 12 : 8 + 5 + 1 + dueLineHeight + 12) + 2,
    );
    const titleStyle: TextStyle = { ...defaultTextStyle, bold: true, color: "#263746" };
    const titleMaxWidth = cardWidth - 30 - measureText(`${items.length} 条作业`, defaultTextStyle, countFontSize) - 8 - 16;
    const title = truncateText(subject.Name, titleMaxWidth, titleStyle, headingFontSize);
    const count = `${items.length} 条作业`;
    const previewTop = 14 + headingHeight + 8;
    let itemTop = previewTop;
    const itemMarkup = itemLayouts.map(({ lines, tagRows, tagRowHeights, textHeight, height: itemHeight }) => {
      const textX = 36;
      let markup = `<text x="17" y="${itemTop + contentFontSize}" font-family="${fontFamily}" font-size="${20 * contentScale}" fill="#000000">·</text>`;
      markup += renderTextLines(lines, textX, itemTop, contentFontSize, contentLineHeight);
      let tagTop = itemTop + textHeight + (tagRows.length ? tagRowGap : 0);
      for (const [rowIndex, row] of tagRows.entries()) {
        let tagX = 15;
        for (const { tag, width: tagWidth, height: tagHeight, lines: tagLines } of row) {
          const color = validColor(tag.Color);
          const textBlockHeight = tagLines.length * tagLineHeight;
          const textTop = tagTop + (tagHeight - textBlockHeight) / 2;
          markup += `<rect x="${tagX}" y="${tagTop}" width="${tagWidth}" height="${tagHeight}" rx="${tagHeight / 2}" fill="${blendWithWhite(color, 0.13)}" stroke="${blendWithWhite(color, 0.52)}"/>`;
          tagLines.forEach((line, lineIndex) => {
            const lineWidth = line.reduce((total, run) => total + measureText(run.text, run.style, tagFontSize), 0);
            const coloredLine = line.map((run) => ({
              ...run,
              style: { ...run.style, color },
            }));
            markup += renderTextLines(
              [coloredLine],
              tagX + (tagWidth - lineWidth) / 2,
              textTop + lineIndex * tagLineHeight,
              tagFontSize,
              tagLineHeight,
            );
          });
          tagX += tagWidth + tagGap;
        }
        tagTop += tagRowHeights[rowIndex] + tagRowGap;
      }
      itemTop += itemHeight + 3;
      return markup;
    }).join("");
    const dueLineY = height - 12 - dueLineHeight - 5 - 1;
    const dueBaseline = height - 12 - (dueLineHeight - dueFontSize) / 2;
    const dueMarkup = hideDueDate
      ? ""
      : `<line x1="15" y1="${dueLineY}" x2="${cardWidth - 15}" y2="${dueLineY}" stroke="#edf0f2"/><text x="15" y="${dueBaseline}" font-family="${fontFamily}" font-size="${dueFontSize}" fill="#86939d">过期时间 · ${htmlEscape(items[0].DueAt)}</text>`;
    const markup = `<g transform="translate(0 0)"><rect width="${cardWidth}" height="${height}" rx="7" fill="#ffffff" stroke="#b6c8d6"/><text x="15" y="${14 + headingFontSize}" font-family="${fontFamily}" font-size="${headingFontSize}" font-weight="650" fill="#263746">${htmlEscape(title)}</text><text x="${cardWidth - 15}" y="${14 + countFontSize}" text-anchor="end" font-family="${fontFamily}" font-size="${countFontSize}" fill="#798895">${htmlEscape(count)}</text>${itemMarkup}${dueMarkup}</g>`;
    return { markup, height };
  });

  const columns = Math.max(1, Math.floor((width - padding * 2 + cardGap) / (cardWidth + cardGap)));
  let contentTop = 42 + 15;
  let gridMarkup = "";
  if (viewingExpired) {
    contentTop += 30;
    gridMarkup += `<text x="${padding}" y="${42 + 15 + 18}" font-family="${fontFamily}" font-size="18" font-weight="600" fill="#17212b">过期作业</text>`;
  }
  let contentHeight = 160;
  if (cardMarkup.length) {
    // Stack cards independently in each column so a shorter card does not
    // leave a blank gap above the next card in its column.
    const columnTops = Array.from({ length: columns }, () => contentTop);
    cardMarkup.forEach((card, index) => {
      const column = index % columns;
      const x = padding + column * (cardWidth + cardGap);
      gridMarkup += `<g transform="translate(${x} ${columnTops[column]})">${card.markup}</g>`;
      columnTops[column] += card.height + cardGap;
    });
    contentHeight = Math.max(...columnTops) - contentTop - cardGap;
  } else {
    const emptyTitle = viewingExpired ? "没有过期作业" : "还没有作业";
    const emptyDescription = viewingExpired ? "过期作业会在这里保留一天。" : "点击底部“布置”给科目添加作业。";
    const centerX = width / 2;
    const centerY = contentTop + 80;
    gridMarkup += `<circle cx="${centerX}" cy="${centerY - 28}" r="19" fill="#ffffff" stroke="#d7e5ef"/><text x="${centerX}" y="${centerY - 23}" text-anchor="middle" font-family="${fontFamily}" font-size="20" fill="#448bc1">⌖</text><text x="${centerX}" y="${centerY + 8}" text-anchor="middle" font-family="${fontFamily}" font-size="17" font-weight="600" fill="#43586b">${htmlEscape(emptyTitle)}</text><text x="${centerX}" y="${centerY + 34}" text-anchor="middle" font-family="${fontFamily}" font-size="12" fill="#687786">${htmlEscape(emptyDescription)}</text>`;
  }
  const height = Math.ceil(contentTop + contentHeight + 20 + 2);
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}"><rect width="${width}" height="${height}" fill="#edf4fc"/><rect width="${width}" height="42" fill="#0878d1"/><text x="13" y="27" font-family="${fontFamily}" font-size="17" font-weight="700" fill="#ffffff">${htmlEscape(settings.Pages.Basic.windowTitle)}</text>${gridMarkup}<rect x="0.5" y="0.5" width="${width - 1}" height="${height - 1}" fill="none" stroke="#d4e0ea"/></svg>`;
}

async function createBoardPngBlob(): Promise<Blob> {
  const svg = new Blob([serializeBoardSvg()], { type: "image/svg+xml;charset=utf-8" });
  const imageUrl = URL.createObjectURL(svg);
  try {
    const image = new Image();
    const imageLoaded = new Promise<void>((resolve, reject) => {
      image.onload = () => resolve();
      image.onerror = () => reject(new Error("无法生成作业板图片"));
    });
    image.src = imageUrl;
    await imageLoaded;
    const canvas = document.createElement("canvas");
    canvas.width = image.naturalWidth;
    canvas.height = image.naturalHeight;
    const context = canvas.getContext("2d");
    if (!context) throw new Error("当前环境不支持图片导出");
    context.drawImage(image, 0, 0);
    return await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob((result) => result ? resolve(result) : reject(new Error("图片编码失败")), "image/png");
    });
  } finally {
    URL.revokeObjectURL(imageUrl);
  }
}

function openWeChatInBrowser(): void {
  const link = document.createElement("a");
  link.href = WECHAT_FILE_TRANSFER_URL;
  link.target = "_blank";
  link.rel = "noopener noreferrer";
  document.body.append(link);
  link.click();
  link.remove();
}

async function shareBoardWithWeChat(): Promise<void> {
  if (sharingImage) return;
  sharingImage = true;
  shareStatusMessage = "正在准备并复制作业图片…";
  shareStatusIsError = false;
  renderExportWindow();
  try {
    if (!navigator.clipboard?.write || typeof ClipboardItem === "undefined") {
      throw new Error("当前环境不支持复制图片到剪贴板");
    }
    if (!isTauri()) openWeChatInBrowser();
    const imageBlob = await createBoardPngBlob();
    await navigator.clipboard.write([
      new ClipboardItem({ "image/png": imageBlob }),
    ]);
    if (isTauri()) await openUrl(WECHAT_FILE_TRANSFER_URL);
    shareStatusMessage = "作业图片已复制到剪贴板，微信文件传输助手已打开。";
  } catch (error) {
    shareStatusMessage = `分享失败：${String(error)}`;
    shareStatusIsError = true;
  } finally {
    sharingImage = false;
    renderExportWindow();
  }
}

async function saveBoardImage(targetPath?: string): Promise<string> {
  const image = new Uint8Array(await (await createBoardPngBlob()).arrayBuffer());
  return invoke<string>("save_export_image", {
    image: Array.from(image),
    configuredPath: settings.Pages.Basic.quickExportPath,
    fileName: exportFileName(),
    targetPath: targetPath ?? null,
  });
}

function exportFileName(): string {
  const title = settings.Pages.Basic.windowTitle
    .replace(/[<>:"\/\\|?*\u0000-\u001f]/g, "-")
    .trim()
    .replace(/[. ]+$/g, "") || "作业";
  return `${title}-${localDateKey()}.png`;
}

async function exportBoardToQuickPath(): Promise<void> {
  if (exportingImage) return;
  exportingImage = true;
  exportStatusMessage = "正在保存作业图片…";
  exportStatusIsError = false;
  renderExportWindow();
  try {
    if (isTauri()) {
      const savedPath = await saveBoardImage();
      resolvedQuickExportPath = await invoke<string>("get_quick_export_path", {
        configuredPath: settings.Pages.Basic.quickExportPath,
      });
      exportStatusMessage = `已保存到：${savedPath}`;
    } else {
      await downloadBoardImage();
      exportStatusMessage = "作业图片已下载到浏览器的默认下载位置。";
    }
  } catch (error) {
    exportStatusMessage = `快捷导出失败：${String(error)}`;
    exportStatusIsError = true;
  } finally {
    exportingImage = false;
    renderExportWindow();
  }
}

async function exportBoardToCustomPath(): Promise<void> {
  if (exportingImage) return;
  exportingImage = true;
  exportStatusMessage = "请选择作业图片的保存位置。";
  exportStatusIsError = false;
  renderExportWindow();
  try {
    if (!isTauri()) {
      await downloadBoardImage();
      exportStatusMessage = "浏览器不支持应用内保存窗口，作业图片已下载到默认下载位置。";
      return;
    }
    const targetPath = await save({
      defaultPath: exportFileName(),
      filters: [{ name: "PNG 图片", extensions: ["png"] }],
    });
    if (!targetPath) {
      exportStatusMessage = "已取消保存。";
      return;
    }
    const savedPath = await saveBoardImage(targetPath);
    exportStatusMessage = `已保存到：${savedPath}`;
  } catch (error) {
    exportStatusMessage = `手动导出失败：${String(error)}`;
    exportStatusIsError = true;
  } finally {
    exportingImage = false;
    renderExportWindow();
  }
}

async function downloadBoardImage(): Promise<void> {
  const imageUrl = URL.createObjectURL(await createBoardPngBlob());
  try {
    const link = document.createElement("a");
    link.href = imageUrl;
    link.download = "作业图片.png";
    document.body.append(link);
    link.click();
    link.remove();
  } finally {
    URL.revokeObjectURL(imageUrl);
  }
}

async function initialize(): Promise<void> {
  try {
    const [loadedSettings, loadedHomework] = await Promise.all([
      readFile<Partial<Settings>>("Settings.json", SETTINGS_KEY),
      readFile<Record<string, HomeworkItem>>("Homework.json", HOMEWORK_KEY),
    ]);
    settings = normalizeSettings(loadedSettings);
    homework = loadedHomework ?? {};
    const loadedSubjects = loadedSettings?.Pages?.Subjects?.items;
    const hasLegacyQuickFields = Array.isArray(loadedSubjects)
      && loadedSubjects.some((subject) => (
        subject !== null && typeof subject === "object" && "QuickFields" in subject
      ));
    if (
      loadedSettings === null
      || loadedSettings.Pages?.Basic?.alwaysOnBottom !== true
      || loadedSettings.Pages?.Basic?.contentScale !== settings.Pages.Basic.contentScale
      || loadedSettings?.Pages?.Basic?.boardOpacity === undefined
      || loadedSettings?.Pages?.Basic?.hideDueDate === undefined
      || (loadedSettings !== null && "opacity" in (loadedSettings.Pages?.Basic ?? {}))
      || loadedSettings?.Pages?.Tags?.items === undefined
      || loadedSettings?.Pages?.Templates === undefined
      || (loadedSettings?.Pages?.Templates !== undefined && !Array.isArray(loadedSettings.Pages.Templates.Keypad))
      || hasLegacyQuickFields
    ) {
      await saveSettings();
    }
    if (loadedHomework === null) await saveHomework();
    if (removeExpiredHomeworkPastRetention()) await saveHomework();
    if (viewMode === "editor") {
      editingSubjectId = search.get("subjectId");
      editingExpiredOnly = search.get("expiredOnly") === "true";
      if (!editingSubjectId || !settings.Pages.Subjects.items.some((subject) => subject.Id === editingSubjectId)) {
        throw new Error("打开的作业科目不存在，请从作业板重新打开。");
      }
      editingRecords = Object.values(homework).filter((item) => (
        item.SubjectId === editingSubjectId && isHomeworkExpired(item) === editingExpiredOnly
      ));
      if (editingRecords.length === 0 && editingExpiredOnly) {
        throw new Error("该科目已没有可编辑的过期作业，请关闭此窗口并刷新作业板。");
      }
      root!.innerHTML = renderEditor(true);
      attachBoardEvents();
      editorInitialState = readEditorState();
      document.querySelector<HTMLElement>(".homework-entry-content")?.focus();
    } else if (viewMode === "settings") {
      renderSettings();
      if (isTauri()) {
        try {
          autostartEnabled = await isAutostartEnabled();
          renderSettings();
        } catch (error) {
          showToast(`读取开机自启状态失败：${String(error)}`);
        }
      }
    } else if (viewMode === "export") {
      renderExportWindow();
      if (isTauri()) {
        try {
          resolvedQuickExportPath = await invoke<string>("get_quick_export_path", {
            configuredPath: settings.Pages.Basic.quickExportPath,
          });
        } catch (error) {
          exportStatusMessage = `读取快捷导出路径失败：${String(error)}`;
          exportStatusIsError = true;
        }
        renderExportWindow();
      } else {
        resolvedQuickExportPath = settings.Pages.Basic.quickExportPath || "浏览器默认下载目录";
        renderExportWindow();
      }
    } else {
      renderBoard();
      await applyWindowSettings();
      await restoreWindowPosition();
      await listenForWindowPosition();
      await listenForPopupUpdates();
    }
  } catch (error) {
    if (root) {
      root.innerHTML = `<main class="load-error"><strong>作业板无法启动</strong><span>${htmlEscape(String(error))}</span><button class="primary-button" onclick="location.reload()">重新加载</button></main>`;
    }
  }
}

async function restoreWindowPosition(): Promise<void> {
  if (!isTauri()) return;
  try {
    await invoke("restore_window_position");
  } catch (error) {
    showToast(`恢复窗口位置失败：${String(error)}`);
  }
}

async function saveWindowGeometry(): Promise<void> {
  if (!isTauri()) return;
  const currentWindow = getCurrentWindow();
  if (await currentWindow.isMaximized()) return;
  const geometry = await readWindowGeometry();
  lastNormalGeometry = geometry;
  await invoke("save_window_position", geometry);
}

async function listenForWindowPosition(): Promise<void> {
  if (!isTauri()) return;
  const currentWindow = getCurrentWindow();
  let saveTimer: ReturnType<typeof setTimeout> | undefined;
  const syncMaximizedState = async (): Promise<void> => {
    if (switchingMaximize) return;
    try {
      const maximized = await currentWindow.isMaximized();
      if (switchingMaximize || maximized === windowMaximized) return;
      windowMaximized = maximized;
      if (windowMaximized && saveTimer !== undefined) clearTimeout(saveTimer);
      await applyWindowSettings();
      renderBoard();
    } catch (error) {
      showToast(`同步窗口状态失败：${String(error)}`);
    }
  };
  const scheduleSave = (): void => {
    if (switchingMaximize) return;
    void syncMaximizedState();
    if (windowMaximized) return;
    if (saveTimer !== undefined) clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      void saveWindowGeometry()
        .catch((error: unknown) => showToast(`保存窗口状态失败：${String(error)}`));
    }, 350);
  };
  try {
    await Promise.all([
      currentWindow.onMoved(scheduleSave),
      currentWindow.onResized(scheduleSave),
    ]);
  } catch (error) {
    showToast(`无法监听窗口状态变化：${String(error)}`);
  }
}

async function listenForPopupUpdates(): Promise<void> {
  if (!isTauri()) return;
  try {
    await listen("homework-changed", async () => {
      homework = (await readFile<Record<string, HomeworkItem>>("Homework.json", HOMEWORK_KEY)) ?? {};
      renderBoard();
    });
    await listen("settings-changed", async () => {
      settings = normalizeSettings(await readFile<Partial<Settings>>("Settings.json", SETTINGS_KEY));
      await applyWindowSettings();
      renderBoard();
    });
  } catch (error) {
    showToast(`无法同步弹出窗口的更改：${String(error)}`);
  }
}

void initialize();
