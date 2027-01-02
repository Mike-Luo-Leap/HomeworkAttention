import { invoke, isTauri } from "@tauri-apps/api/core";
import { emit, listen } from "@tauri-apps/api/event";
import { getVersion } from "@tauri-apps/api/app";
import { getCurrentWindow, PhysicalPosition, PhysicalSize } from "@tauri-apps/api/window";
import { disable as disableAutostart, enable as enableAutostart, isEnabled as isAutostartEnabled } from "@tauri-apps/plugin-autostart";
import { open, save } from "@tauri-apps/plugin-dialog";
import { isPermissionGranted, requestPermission, sendNotification } from "@tauri-apps/plugin-notification";
import { openUrl } from "@tauri-apps/plugin-opener";
import { createBoardPngBlob, serializeBoardSvg } from "./board-image";
import { isHomeworkExpired, localDateKey, removeExpiredHomeworkPastRetention, todayPlusOne } from "./homework-domain";
import { normalizeSettings, defaultSettings, DEFAULT_TAG_COLOR, DEFAULT_THEME_PALETTE, THEME_PALETTES, getTagTextColor } from "./settings-model";
import { renderOnboardingView } from "./onboarding-view";
import { renderSettingsView, renderSubjectDialog } from "./settings-view";
import { sanitizeRichHtml } from "./rich-text";
import { compareVersions, getLatestReleaseVersion } from "./update-service";
import { htmlEscape, icon } from "./ui";
import type { CloudShareStatus, DataFile, HomeworkItem, HomeworkTag, Settings, SettingsPage, Subject, WebShareStatus } from "./types";

const SETTINGS_KEY = "homework-attention-settings";
const HOMEWORK_KEY = "homework-attention-homework";
const WECHAT_FILE_TRANSFER_URL = "https://filehelper.weixin.qq.com/";

let settings = defaultSettings;
let homework: Record<string, HomeworkItem> = {};
let locked = true;
let menuOpen = false;
let settingsPage: SettingsPage = "Basic";
let onboardingActive = false;
let onboardingStep = 0;
let onboardingLicenseAccepted = false;
let autostartEnabled = false;
let currentVersion = "读取中…";
let latestVersion = "";
let updateStatusMessage = "尚未检查";
let updateAvailable = false;
let checkingUpdates = false;
let editingSubjectId: string | null = null;
let editingRecords: HomeworkItem[] = [];
let editingExpiredOnly = false;
let editorInitialState = "";
let viewingExpired = false;
let selectedExpiredDate = yesterdayDateKey();
let subjectPickerOpen = false;
let windowMaximized = false;
let switchingMaximize = false;
let restoreGeometry: { x: number; y: number; width: number; height: number } | null = null;
let lastNormalGeometry: { x: number; y: number; width: number; height: number } | null = null;
let sharingImage = false;
let exportingImage = false;
let resolvedQuickExportPath = "";
const UNDO_HISTORY_LIMIT = 12;
let undoHistory: Array<Record<string, HomeworkItem>> = [];
type ReorderDragState = {
  pointerId: number;
  item: HTMLElement;
  list: HTMLElement;
  startX: number;
  startY: number;
  lastX: number;
  lastY: number;
  offsetX: number;
  offsetY: number;
  started: boolean;
  ghost: HTMLElement | null;
  target: HTMLElement | null;
  after: boolean;
  scrollFrame: number;
};
let activeReorder: ReorderDragState | null = null;
let toastTimeout = 0;
let effectiveContentScale = 110;
let boardResizeObserver: ResizeObserver | null = null;
let boardLayoutFrame = 0;
let lastBoardMetrics = "";
let exportPreviewUrl = "";
let exportPreviewPromise: Promise<void> | null = null;
let exportPreviewFailed = false;
let webShareStatus: WebShareStatus = {
  enabled: false,
  phase: "stopped",
  publicUrl: "",
  localUrl: "",
  message: "",
};
let cloudShareStatus: CloudShareStatus = {
  enabled: false,
  phase: "stopped",
  publicUrl: "",
  message: "",
};
let webShareSnapshotTimer = 0;
let lastCloudShareSnapshot = "";
let webShareSyncChain: Promise<void> = Promise.resolve();
let cloudShareSyncChain: Promise<void> = Promise.resolve();
const EXPIRED_VIEW_TIMEOUT_MS = 15000;
const footerActionElements = new Map<string, HTMLElement>();
let expiredViewTimeout = 0;
let expiredViewActivityBound = false;
const root = document.querySelector<HTMLElement>("#app");
const search = new URLSearchParams(window.location.search);
const viewMode = search.get("view");

document.addEventListener("contextmenu", (event) => {
  event.preventDefault();
}, { capture: true });

function shiftLocalDateKey(days: number, base = new Date()): string {
  const date = new Date(base.getFullYear(), base.getMonth(), base.getDate());
  date.setDate(date.getDate() + days);
  return localDateKey(date);
}

function yesterdayDateKey(): string {
  return shiftLocalDateKey(-1);
}

function formatMonthDay(dateKey: string): string {
  const [, month, day] = dateKey.split("-");
  return `${Number(month)}/${Number(day)}`;
}

function getExpiredDateTabs(): string[] {
  const dates = new Set<string>([yesterdayDateKey()]);
  for (const item of Object.values(homework)) {
    if (isHomeworkExpired(item)) dates.add(item.DueAt);
  }
  return [...dates].sort((first, second) => second.localeCompare(first));
}

function pushUndoSnapshot(snapshot: Record<string, HomeworkItem> = homework): void {
  undoHistory.push(structuredClone(snapshot));
  if (undoHistory.length > UNDO_HISTORY_LIMIT) {
    undoHistory.splice(0, undoHistory.length - UNDO_HISTORY_LIMIT);
  }
}

function hasActiveHomework(subjectId: string): boolean {
  return Object.values(homework).some((item) => item.SubjectId === subjectId && !isHomeworkExpired(item));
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

function applyTheme(): void {
  const palette = THEME_PALETTES.find((item) => (
    item.top === settings.Pages.Basic.themeTop && item.bottom === settings.Pages.Basic.themeBottom
  )) ?? DEFAULT_THEME_PALETTE;
  document.documentElement.style.setProperty("--accent", palette.top);
  document.documentElement.style.setProperty("--theme-bottom", palette.bottom);
  const bottomRgb = [1, 3, 5]
    .map((index) => Number.parseInt(palette.bottom.slice(index, index + 2), 16))
    .join(" ");
  document.documentElement.style.setProperty("--theme-bottom-rgb", bottomRgb);
  document.querySelector<HTMLMetaElement>('meta[name="theme-color"]')?.setAttribute("content", palette.top);
}

async function saveHomework(): Promise<void> {
  await writeFile("Homework.json", HOMEWORK_KEY, homework);
  await notifyDataChanged("homework-changed");
}

function notifyDataChanged(event: "settings-changed" | "homework-changed"): Promise<void> | void {
  // Only popup windows need to broadcast changes back to the main board.
  if (isTauri() && viewMode !== null) return emit(event);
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

async function copyTextToClipboard(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fall back to a temporary textarea below.
  }
  try {
    const textarea = document.createElement("textarea");
    textarea.value = text;
    textarea.style.position = "fixed";
    textarea.style.opacity = "0";
    document.body.append(textarea);
    textarea.select();
    const copied = document.execCommand("copy");
    textarea.remove();
    return copied;
  } catch {
    return false;
  }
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

function renderBoard(previousFooterRects?: Map<string, DOMRect>): void {
  if (!root) return;
  if (onboardingActive) {
    renderSettings();
    return;
  }
  const basic = settings.Pages.Basic;
  const subjects = settings.Pages.Subjects.items;
  const expiredDateTabs = getExpiredDateTabs();
  if (viewingExpired && !expiredDateTabs.includes(selectedExpiredDate)) {
    selectedExpiredDate = yesterdayDateKey();
  }
  const subjectsWithHomework = subjects
    .map((subject) => ({
      subject,
      items: Object.values(homework).filter((item) => {
        if (item.SubjectId !== subject.Id) return false;
        const expired = isHomeworkExpired(item);
        return viewingExpired ? expired && item.DueAt === selectedExpiredDate : !expired;
      }),
    }))
    .filter(({ items }) => items.length > 0);
  const groupsMarkup = subjectsWithHomework.length
    ? `<div class="subject-card-grid">${subjectsWithHomework.map(({ subject, items }) => {
        const cardContent = `
            <span class="subject-card-heading"><strong>${htmlEscape(subject.Name)}</strong>${basic.hideHomeworkCount ? "" : `<span class="subject-card-count">${items.length} 条作业</span>`}</span>
            <span class="subject-card-preview">${items.map((item) => `<span class="subject-preview-line"><span class="subject-preview-body"><span class="subject-preview-content">${sanitizeRichHtml(item.ContentHtml)}</span>${renderSelectedTagBadges(item.Tags ?? [])}</span></span>`).join("")}</span>
            ${basic.hideDueDate ? "" : `<span class="subject-card-due">过期时间 · ${htmlEscape(items[0].DueAt)}</span>`}`;
        return viewingExpired
          ? `<article class="subject-card is-readonly" aria-label="${htmlEscape(subject.Name)}，${items.length} 条过期作业">${cardContent}</article>`
          : `
          <button class="subject-card" data-subject-card="${subject.Id}" ${locked ? "" : "tabindex=-1"}>
            ${cardContent}
            <span class="subject-card-open">${icon("chevron")}</span>
          </button>`;
      }).join("")}</div>`
    : `<div class="empty-board"><span class="empty-icon">${icon("pin")}</span><strong>${viewingExpired ? "没有过期作业" : "还没有作业"}</strong><span>${viewingExpired ? "过期作业会在这里保留一天。" : "点击底部“布置”给科目添加作业。"}</span></div>`;

  const zoom = basic.zoom / 100;
  const initialScale = basic.autoFontSize ? 110 : basic.contentScale;
  effectiveContentScale = initialScale;
  const contentScale = initialScale / 100;
  const cardScale = Number((initialScale / 110).toFixed(4));
  const boardOpacity = Number((basic.boardOpacity / 100).toFixed(2));
  root.innerHTML = `
    <main class="app-shell ${locked ? "is-locked" : "is-unlocked"} ${basic.hideDueDate ? "hide-due" : ""} ${basic.compactMode ? "is-compact" : ""} ${basic.autoFontSize ? "auto-font-enabled" : ""}" style="zoom:${zoom};--content-scale:${contentScale};--card-scale:${cardScale};--board-opacity:${boardOpacity}">
      <header class="titlebar">
        <div class="app-title" data-drag-handle>${htmlEscape(basic.windowTitle)}</div>
        <div class="titlebar-actions">
          <button class="icon-button ${menuOpen ? "active" : ""}" data-action="menu" aria-label="更多选项" title="更多选项">${icon("menu")}</button>
          <button class="icon-button" data-action="undo" aria-label="撤销" title="撤销" ${undoHistory.length && locked ? "" : "disabled"}>${icon("undo")}</button>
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
          ${viewingExpired ? `<h2 class="board-view-heading">过期作业</h2>
          <div class="expired-date-tabs" role="tablist" aria-label="过期作业日期">
            ${expiredDateTabs.map((date) => `<button class="expired-date-tab${date === selectedExpiredDate ? " selected" : ""}" type="button" role="tab" aria-selected="${date === selectedExpiredDate}" data-action="select-expired-date" data-date="${date}">${formatMonthDay(date)}</button>`).join("")}
          </div>` : ""}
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
          ${locked ? `<div class="board-footer-actions"><div class="content-size-controls" aria-label="作业文字大小"><button class="auto-font-toggle" data-action="toggle-auto-font" aria-label="自动字体大小" aria-pressed="${basic.autoFontSize}" title="自动字体大小">A</button><button class="manual-size-button" data-action="content-smaller" aria-label="缩小作业文字" title="缩小作业文字">-</button><button class="manual-size-button" data-action="content-larger" aria-label="放大作业文字" title="放大作业文字">+</button></div>${viewingExpired
            ? `<button class="add-homework expired-homework-toggle" data-action="toggle-expired">${icon("chevron")}<span>返回作业</span></button>`
            : `<button class="expired-homework-toggle" data-action="toggle-expired"><span>过期作业</span></button><button class="add-homework" data-action="add">${icon("add")}<span>布置</span></button>`}</div>` : `<span class="move-hint">${icon("unlock")}窗口已解锁，拖动标题栏移动 · 内容编辑已暂停</span>`}
        </footer>
      </div>
      <div id="toast" class="toast" role="status" aria-live="polite"></div>
      ${renderEditor()}
      ${renderSubjectPicker()}
      ${renderSubjectDialog(settings, subjectDialogOpen)}
    </main>`;
  attachBoardEvents();
  applyBoardLayout();
  observeBoardLayout();
  applyWindowSettings().catch((error: unknown) => showToast(`窗口设置失败：${String(error)}`));
  scheduleExpiredViewAutoReturn();
  if (previousFooterRects) animateFooterActions(previousFooterRects);
  scheduleShareSnapshotUpdate();
}

function captureFooterActions(): Map<string, DOMRect> {
  const rects = new Map<string, DOMRect>();
  footerActionElements.clear();
  root?.querySelectorAll<HTMLElement>(".board-footer-actions [data-action]").forEach((element) => {
    const action = element.dataset.action;
    if (!action) return;
    rects.set(action, element.getBoundingClientRect());
    footerActionElements.set(action, element);
  });
  return rects;
}

function animateFooterActionExit(element: HTMLElement, rect: DOMRect): void {
  if (typeof Element.prototype.animate !== "function") return;
  const zoom = settings.Pages.Basic.zoom / 100 || 1;
  const ghost = element.cloneNode(true) as HTMLElement;
  ghost.removeAttribute("data-action");
  ghost.setAttribute("aria-hidden", "true");
  ghost.tabIndex = -1;
  Object.assign(ghost.style, {
    position: "fixed",
    left: `${rect.left / zoom}px`,
    top: `${rect.top / zoom}px`,
    width: `${rect.width / zoom}px`,
    height: `${rect.height / zoom}px`,
    minWidth: "0",
    maxWidth: "none",
    margin: "0",
    overflow: "hidden",
    whiteSpace: "nowrap",
    pointerEvents: "none",
    zIndex: "6",
    zoom: String(zoom),
  });
  document.body.append(ghost);
  // Match the `.auto-font-enabled .manual-size-button` hide transition:
  // width/padding collapse over 220ms, opacity over 180ms, scale over 200ms.
  ghost.animate(
    [
      { width: `${rect.width / zoom}px` },
      { width: "0px" },
    ],
    { duration: 220, easing: "ease", fill: "forwards" },
  );
  ghost.animate(
    [
      { opacity: 1 },
      { opacity: 0 },
    ],
    { duration: 180, easing: "ease", fill: "forwards" },
  );
  const scale = ghost.animate(
    [
      { transform: "scale(1)" },
      { transform: "scale(0.7)" },
    ],
    { duration: 200, easing: "ease", fill: "forwards" },
  );
  const cleanup = (): void => ghost.remove();
  scale.addEventListener("finish", cleanup);
  window.setTimeout(cleanup, 420);
}

function animateFooterActionEnter(element: HTMLElement, rect: DOMRect): void {
  if (typeof Element.prototype.animate !== "function") return;
  const zoom = settings.Pages.Basic.zoom / 100 || 1;
  const width = rect.width / zoom;
  element.style.overflow = "hidden";
  element.style.whiteSpace = "nowrap";
  const cleanup = (): void => {
    element.style.overflow = "";
    element.style.whiteSpace = "";
  };
  // Reverse of the hide transition: width/padding expand over 220ms, opacity
  // over 180ms, scale over 200ms. The expanding box pushes its neighbours back
  // into place naturally, matching the “- +” reveal.
  const widthAnimation = element.animate(
    [
      { width: "0px", minWidth: "0px" },
      { width: `${width}px`, minWidth: `${width}px` },
    ],
    { duration: 220, easing: "ease" },
  );
  element.animate(
    [
      { opacity: 0 },
      { opacity: 1 },
    ],
    { duration: 180, easing: "ease" },
  );
  element.animate(
    [
      { transform: "scale(0.7)" },
      { transform: "scale(1)" },
    ],
    { duration: 200, easing: "ease" },
  );
  widthAnimation.addEventListener("finish", cleanup);
  window.setTimeout(cleanup, 420);
}

function animateFooterActions(previous: Map<string, DOMRect>): void {
  if (!previous.size || typeof Element.prototype.animate !== "function") return;
  const zoom = settings.Pages.Basic.zoom / 100 || 1;
  const actionElements = root
    ? Array.from(root.querySelectorAll<HTMLElement>(".board-footer-actions [data-action]"))
    : [];
  const currentActions = new Set(actionElements
    .map((element) => element.dataset.action ?? "")
    .filter(Boolean));
  // Returning from the expired view brings “+布置” back; the expanding button
  // itself shifts the toggle back, so the toggle only swaps its label/icon.
  const returningFromExpired = !previous.has("add") && currentActions.has("add");
  actionElements.forEach((element) => {
    const action = element.dataset.action ?? "";
    const oldRect = previous.get(action);
    const newRect = element.getBoundingClientRect();
    if (oldRect) {
      const dx = (oldRect.left - newRect.left) / zoom;
      const dy = (oldRect.top - newRect.top) / zoom;
      const moved = Math.abs(dx) > 0.5 || Math.abs(dy) > 0.5;
      if (action === "toggle-expired") {
        if (returningFromExpired) {
          element.animate([
            { opacity: 0.25, transform: "scale(0.9)" },
            { opacity: 1, transform: "scale(1)" },
          ], { duration: 280, easing: "cubic-bezier(0.22, 0.8, 0.25, 1)" });
        } else {
          element.animate([
            { opacity: 0.25, transform: `translate(${dx}px, ${dy}px) scale(0.9)` },
            { opacity: 1, transform: "translate(0px, 0px) scale(1)" },
          ], { duration: 280, easing: "cubic-bezier(0.22, 0.8, 0.25, 1)" });
        }
      } else if (moved) {
        element.animate([
          { transform: `translate(${dx}px, ${dy}px)` },
          { transform: "translate(0px, 0px)" },
        ], { duration: 260, easing: "cubic-bezier(0.22, 0.8, 0.25, 1)" });
      }
    } else if (returningFromExpired && action === "add") {
      animateFooterActionEnter(element, newRect);
    } else {
      element.animate([
        { opacity: 0, transform: "translateY(6px) scale(0.92)" },
        { opacity: 1, transform: "translateY(0px) scale(1)" },
      ], { duration: 240, delay: 40, easing: "cubic-bezier(0.22, 0.8, 0.25, 1)", fill: "backwards" });
    }
  });
  // Buttons that disappeared during this render (e.g. “+布置” when switching
  // to the expired view) collapse with the same transition as “- +”.
  previous.forEach((rect, action) => {
    if (currentActions.has(action)) return;
    const element = footerActionElements.get(action);
    if (element) animateFooterActionExit(element, rect);
  });
  footerActionElements.clear();
}

function layoutCompactBoardCards(): void {
  const shell = root?.querySelector<HTMLElement>(".app-shell");
  const grid = root?.querySelector<HTMLElement>(".subject-card-grid");
  const cards = grid ? Array.from(grid.querySelectorAll<HTMLElement>(":scope > .subject-card")) : [];
  if (!shell || !grid || !cards.length) return;
  if (!settings.Pages.Basic.compactMode) {
    cards.forEach((card) => {
      card.style.width = "";
      card.style.flex = "";
      card.style.marginRight = "";
    });
    return;
  }

  const zoom = settings.Pages.Basic.zoom / 100 || 1;
  const cardScale = effectiveContentScale / 110;
  const baseWidth = 280 * cardScale;
  const minWidth = 84 * cardScale;
  // When the window is maximized, auto-width cards must stay at least as wide
  // as a card in fixed-width mode (280px scaled by the card scale).
  const floorWidth = Math.max(minWidth, windowMaximized ? baseWidth : 0);
  const maxWidth = Math.max(baseWidth * 1.32, floorWidth);
  const gap = 12 * cardScale;
  const gridWidth = grid.getBoundingClientRect().width / zoom;
  if (!(gridWidth > 0)) return;
  const available = Math.max(minWidth, gridWidth);

  const measurer = document.createElement("div");
  measurer.className = "card-measure-host";
  grid.append(measurer);
  const measureCard = (
    card: HTMLElement,
    widthValue: string,
    options: { hideDue?: boolean } = {},
  ): { width: number; height: number; previewHeight: number } => {
    const clone = card.cloneNode(true) as HTMLElement;
    clone.style.position = "static";
    clone.style.visibility = "hidden";
    clone.style.pointerEvents = "none";
    clone.style.flex = "0 0 auto";
    clone.style.width = widthValue;
    clone.style.minWidth = "0";
    clone.style.maxWidth = "none";
    clone.style.height = "auto";
    clone.style.marginRight = "0";
    if (options.hideDue) {
      clone.querySelectorAll<HTMLElement>(".subject-card-due").forEach((due) => {
        due.style.display = "none";
      });
    }
    measurer.append(clone);
    const rect = clone.getBoundingClientRect();
    const preview = clone.querySelector<HTMLElement>(".subject-card-preview");
    const previewHeight = preview ? preview.getBoundingClientRect().height / zoom : 0;
    const result = { width: rect.width / zoom, height: rect.height / zoom, previewHeight };
    clone.remove();
    return result;
  };

  type Metric = {
    card: HTMLElement;
    natural: number;
    preferred: number;
    min: number;
    width: number;
  };
  const metrics: Metric[] = cards.map((card) => {
    const natural = measureCard(card, "max-content").width;
    // Width needed so the homework preview never wraps: measure the card at
    // max-content with the due-date footer excluded (a wrapped due date is fine).
    const hasDueDate = Boolean(card.querySelector(".subject-card-due"));
    const contentNatural = hasDueDate
      ? measureCard(card, "max-content", { hideDue: true }).width
      : natural;
    const min = Math.max(floorWidth, Math.ceil((contentNatural + 0.01) * 100) / 100);
    let preferred = baseWidth;
    if (natural > baseWidth) {
      preferred = Math.min(maxWidth, natural);
      if (natural > maxWidth) {
        preferred = baseWidth;
        const baseHeight = measureCard(card, `${baseWidth}px`).height;
        const maxHeight = measureCard(card, `${maxWidth}px`).height;
        if (maxHeight < baseHeight - 0.5) {
          let low = baseWidth;
          let high = maxWidth;
          for (let step = 0; step < 9; step += 1) {
            const middle = (low + high) / 2;
            if (measureCard(card, `${middle}px`).height <= maxHeight + 0.5) high = middle;
            else low = middle;
          }
          preferred = Math.ceil(high * 100) / 100;
        }
      }
    }
    preferred = Math.max(min, Math.min(preferred, maxWidth, available));
    return { card, natural, preferred, min, width: Math.min(available, Math.max(preferred, min)) };
  });

  const rows: Metric[][] = [];
  let currentRow: Metric[] = [];
  const sumWithGap = (row: Metric[], key: "width" | "min"): number => (
    row.reduce((total, item) => total + item[key], 0) + gap * Math.max(0, row.length - 1)
  );
  for (const metric of metrics) {
    // Pack only cards that can share the row without wrapping their preview
    // content. Row membership then depends on content and available width,
    // not on whether a card happens to be alone at the end of the board.
    if (!currentRow.length || sumWithGap([...currentRow, metric], "min") <= available + 0.5) {
      currentRow.push(metric);
    } else {
      rows.push(currentRow);
      currentRow = [metric];
    }
  }
  if (currentRow.length) rows.push(currentRow);

  for (const row of rows) {
    if (!row.length) continue;
    const total = sumWithGap(row, "width");
    if (total > available + 0.5) {
      const deficit = total - available;
      // Cards with little content have more slack above the width their
      // preview needs, so they give up space first.
      const capacities = row.map((metric) => Math.max(0, metric.width - metric.min));
      const capacity = capacities.reduce((sum, value) => sum + value, 0);
      const shrink = Math.min(deficit, capacity);
      if (shrink > 0 && capacity > 0) {
        row.forEach((metric, index) => {
          metric.width = Math.max(metric.min, metric.width - shrink * (capacities[index] / capacity));
        });
      }
    }

    // In both normal and maximized windows, if the empty space to the right of
    // the row's last card is narrower than one original card, stretch the row
    // and split that extra width evenly across every card in the row.
    const surplus = available - sumWithGap(row, "width");
    if (surplus > 0.5 && surplus <= baseWidth + 0.5) {
      const share = surplus / row.length;
      row.forEach((metric) => {
        metric.width += share;
      });
      const assigned = sumWithGap(row, "width");
      row[row.length - 1].width += available - assigned;
    }
  }
  measurer.remove();
  metrics.forEach((metric) => {
    metric.card.style.flex = "0 0 auto";
    metric.card.style.width = `${metric.width}px`;
    metric.card.style.marginRight = "";
  });
}

function applyBoardLayout(): void {
  const shell = root?.querySelector<HTMLElement>(".app-shell");
  const board = root?.querySelector<HTMLElement>(".board");
  if (!shell || !board) return;
  const basic = settings.Pages.Basic;
  shell.classList.toggle("is-compact", basic.compactMode);
  shell.classList.toggle("auto-font-enabled", basic.autoFontSize);
  const setScale = (scale: number): void => {
    effectiveContentScale = scale;
    shell.style.setProperty("--content-scale", String(scale / 100));
    shell.style.setProperty("--card-scale", String(Number((scale / 110).toFixed(4))));
  };
  const fits = (scale: number): boolean => {
    setScale(scale);
    layoutCompactBoardCards();
    return board.scrollHeight <= board.clientHeight;
  };
  if (basic.autoFontSize) {
    if (!fits(110)) {
      if (!fits(80)) {
        fits(80);
      } else {
        let low = 80;
        let high = 109;
        while (low < high) {
          const middle = Math.ceil((low + high) / 2);
          if (fits(middle)) low = middle;
          else high = middle - 1;
        }
        fits(low);
      }
    }
  } else {
    setScale(basic.contentScale);
    layoutCompactBoardCards();
  }
  lastBoardMetrics = `${board.clientWidth}x${board.clientHeight}`;
}

function observeBoardLayout(): void {
  boardResizeObserver?.disconnect();
  boardResizeObserver = null;
  const board = root?.querySelector<HTMLElement>(".board");
  if (!board || typeof ResizeObserver === "undefined") return;
  lastBoardMetrics = `${board.clientWidth}x${board.clientHeight}`;
  boardResizeObserver = new ResizeObserver(() => {
    const metrics = `${board.clientWidth}x${board.clientHeight}`;
    if (metrics === lastBoardMetrics) return;
    if (boardLayoutFrame) cancelAnimationFrame(boardLayoutFrame);
    boardLayoutFrame = requestAnimationFrame(() => {
      boardLayoutFrame = 0;
      if (!board.isConnected) return;
      const nextMetrics = `${board.clientWidth}x${board.clientHeight}`;
      if (nextMetrics === lastBoardMetrics) return;
      applyBoardLayout();
    });
  });
  boardResizeObserver.observe(board);
}

function clearExpiredViewAutoReturn(): void {
  if (!expiredViewTimeout) return;
  window.clearTimeout(expiredViewTimeout);
  expiredViewTimeout = 0;
}

function scheduleExpiredViewAutoReturn(): void {
  clearExpiredViewAutoReturn();
  if (!viewingExpired || !locked || viewMode) return;
  expiredViewTimeout = window.setTimeout(() => {
    expiredViewTimeout = 0;
    if (!viewingExpired || !locked || viewMode) return;
    const previousFooterRects = captureFooterActions();
    viewingExpired = false;
    menuOpen = false;
    subjectPickerOpen = false;
    renderBoard(previousFooterRects);
  }, EXPIRED_VIEW_TIMEOUT_MS);
}

function noteExpiredViewActivity(): void {
  if (!viewingExpired || !locked || viewMode) return;
  scheduleExpiredViewAutoReturn();
}

function bindExpiredViewActivity(): void {
  if (expiredViewActivityBound) return;
  expiredViewActivityBound = true;
  window.addEventListener("pointerdown", noteExpiredViewActivity, { passive: true });
  window.addEventListener("pointermove", noteExpiredViewActivity, { passive: true });
  window.addEventListener("touchstart", noteExpiredViewActivity, { passive: true });
  window.addEventListener("touchmove", noteExpiredViewActivity, { passive: true });
  window.addEventListener("wheel", noteExpiredViewActivity, { passive: true });
  window.addEventListener("keydown", noteExpiredViewActivity);
  window.addEventListener("scroll", noteExpiredViewActivity, { capture: true, passive: true });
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
  boardResizeObserver?.disconnect();
  boardResizeObserver = null;
  const nativePopup = isTauri() && viewMode === "export";
  const quickPath = resolvedQuickExportPath
    || settings.Pages.Basic.quickExportPath
    || (isTauri() ? "正在读取系统图片目录…" : "浏览器默认下载目录");
  const previewMarkup = exportPreviewUrl
    ? `<img class="export-preview-image" src="${exportPreviewUrl}" alt="作业图片预览">`
    : exportPreviewFailed
      ? `<span class="export-preview-error">无法生成预览</span>`
      : `<span class="export-preview-loading">正在生成预览…</span>`;
  root.innerHTML = `
    <main class="settings-shell export-shell ${nativePopup ? "is-native-popup" : ""}">
      ${nativePopup ? "" : `<header class="settings-titlebar"><span class="settings-app-icon">${icon("image")}</span><span>导出作业图片</span><span class="settings-window-caption">作业板</span><button class="icon-button settings-close" data-action="close-export" aria-label="关闭导出窗口">${icon("close")}</button></header>`}
      <header class="settings-banner export-banner"><h1>导出作业图片</h1><span>保存到本机，或发送到微信文件传输助手</span></header>
      <div class="export-columns">
        <section class="export-preview-panel" aria-label="导出图片预览">
          <div class="export-preview-heading"><span class="export-column-icon">${icon("image")}</span><div><h2>图片预览</h2><span>导出后的作业板效果</span></div></div>
          <div class="export-preview-frame" data-export-preview>${previewMarkup}</div>
        </section>
        <div class="export-side-panels">
          <section class="export-column export-local-panel" aria-labelledby="local-export-title">
            <div class="export-column-heading"><span class="export-column-icon">${icon("image")}</span><h2 id="local-export-title">保存到本机</h2></div>
            <button class="export-action-button" data-action="quick-export" ${exportingImage ? "disabled" : ""}>
              <span class="export-action-icon">${icon("quick")}</span>
              <span class="export-action-copy"><strong>${exportingImage ? "正在导出…" : "快捷导出"}</strong><small>直接保存到下方显示的文件夹</small></span>
            </button>
            <p class="export-path-info">当前快捷导出路径：<strong>${htmlEscape(quickPath)}</strong></p>
            <button class="export-action-button secondary-export-button" data-action="custom-export" ${exportingImage ? "disabled" : ""}>
              <span class="export-action-icon">${icon("folder")}</span>
              <span class="export-action-copy"><strong>手动选择保存位置</strong><small>打开系统保存窗口，选择文件名和位置</small></span>
            </button>
          </section>
          <section class="export-column export-share-panel" aria-labelledby="share-export-title">
            <div class="export-column-heading"><span class="export-column-icon">${icon("quick")}</span><h2 id="share-export-title">发送到微信文件传输助手</h2></div>
            <button class="export-action-button share-action-button" data-action="share-image" ${sharingImage ? "disabled" : ""}>
              <span class="export-action-icon">${icon("image")}</span>
              <span class="export-action-copy"><strong>${sharingImage ? "正在准备图片…" : "复制并打开微信文件传输助手"}</strong><small>图片会复制到剪贴板，并打开微信文件传输助手网页版</small></span>
            </button>
            <p class="share-intro">点击后会先复制作业图片，再打开微信文件传输助手网页版。</p>
          </section>
        </div>
      </div>
      <div id="toast" class="toast settings-toast" role="status" aria-live="polite"></div>
    </main>`;
  attachBoardEvents();
  if (!exportPreviewUrl && !exportPreviewFailed) void ensureExportPreview();
}

function ensureExportPreview(): Promise<void> {
  if (exportPreviewPromise) return exportPreviewPromise;
  exportPreviewPromise = (async () => {
    try {
      const blob = await createBoardPngBlob(settings, homework, viewingExpired, selectedExpiredDate);
      if (exportPreviewUrl) URL.revokeObjectURL(exportPreviewUrl);
      exportPreviewUrl = URL.createObjectURL(blob);
      exportPreviewFailed = false;
    } catch {
      exportPreviewFailed = true;
    } finally {
      exportPreviewPromise = null;
    }
    const frame = root?.querySelector<HTMLElement>("[data-export-preview]");
    if (frame) {
      frame.innerHTML = exportPreviewUrl
        ? `<img class="export-preview-image" src="${exportPreviewUrl}" alt="作业图片预览">`
        : `<span class="export-preview-error">无法生成预览</span>`;
    }
  })();
  return exportPreviewPromise;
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

function getEditorKeypadFields(): string[] {
  const seen = new Set<string>();
  const fields: string[] = [];
  for (const field of settings.Pages.QuickPhrases.items) {
    const key = field.toLocaleLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    fields.push(field);
  }
  return fields;
}

function renderEditor(standalone = false): string {
  if (!editingSubjectId) return "";
  const earliestDueDate = todayPlusOne();
  const recordDueDate = editingRecords[0]?.DueAt;
  const selectedDate = recordDueDate && recordDueDate >= earliestDueDate
    ? recordDueDate
    : earliestDueDate;
  const templateFields = getEditorTemplates(editingSubjectId);
  const keypadFields = getEditorKeypadFields();
  const rows = editingRecords.length
    ? editingRecords.map((record) => renderHomeworkLine(record.ContentHtml, record.Tags ?? [])).join("")
    : renderHomeworkLine("", []);
  return `
    ${standalone ? `<main class="popup-editor-shell">` : `<div class="modal-backdrop" data-modal-backdrop="editor">`}
      <section class="editor-dialog" role="dialog" aria-modal="true" aria-labelledby="editor-title">
        <header class="dialog-header"><div><span class="dialog-kicker">HOMEWORK</span><h2 id="editor-title">${editingRecords.length ? "编辑作业" : "布置作业"}</h2></div>${standalone ? "" : `<button class="icon-button dialog-close" data-action="cancel-editor" aria-label="关闭">${icon("close")}</button>`}</header>
        <div class="editor-fields">
          <label class="editor-field"><span class="field-label">科目</span><select class="select-field" id="homework-subject" inputmode="none" virtualkeyboardpolicy="manual" ${editingRecords.length ? "disabled" : ""}>${settings.Pages.Subjects.items
            .filter((item) => editingRecords.length > 0
              || item.Id === editingSubjectId
              || !hasActiveHomework(item.Id))
            .map((item) => `<option value="${item.Id}" ${item.Id === editingSubjectId ? "selected" : ""}>${htmlEscape(item.Name)}</option>`)
            .join("")}</select></label>
          <label class="editor-field due-editor-field"><span class="field-label">过期时间</span><input class="date-field" id="homework-due" type="date" inputmode="none" virtualkeyboardpolicy="manual" min="${earliestDueDate}" value="${selectedDate}"></label>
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
            ${["1", "2", "3", "4", "5", "6", "7", "8", "9", ",", "0"].map((key) => `<button class="keypad-key" data-keypad="${key}">${key}</button>`).join("")}
            <button class="keypad-key keypad-backspace" data-keypad="backspace" aria-label="退格">${icon("backspace")}</button>
            <button class="keypad-key keypad-wide" data-keypad="-" aria-label="减号">-</button>
            <button class="keypad-key keypad-wide keypad-space" data-keypad="space" aria-label="空格">${icon("space")}</button>
            <button class="keypad-key keypad-wide keypad-enter" data-keypad="enter" aria-label="换行">${icon("enter")}</button>
            <div class="keypad-quick-fields" aria-label="快捷短语">
              <button class="subject-quick-field keypad-osk-button" data-action="open-osk" aria-label="打开系统虚拟键盘" title="打开系统虚拟键盘">${icon("keyboard")}</button>
              ${keypadFields.map((field) => `<button class="subject-quick-field" data-quick-field="${htmlEscape(field)}">${htmlEscape(field)}</button>`).join("")}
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
  return `<li class="homework-entry" data-tags="${htmlEscape(selectedTagIds.join(","))}"><div class="homework-entry-content" contenteditable="true" inputmode="none" virtualkeyboardpolicy="manual" spellcheck="false" role="textbox" aria-label="作业内容">${content}</div><div class="homework-entry-tags">${renderInlineTagBadges(selectedTagIds)}</div></li>`;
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

let subjectDialogOpen: string | null | undefined;

function renderSettings(): void {
  if (!root) return;
  boardResizeObserver?.disconnect();
  boardResizeObserver = null;
  const previousContent = root.querySelector<HTMLElement>(".settings-content");
  const previousScrollTop = previousContent?.dataset.page === settingsPage
    ? previousContent.scrollTop
    : 0;
  const isDesktop = isTauri();
  const model = {
    settings,
    page: settingsPage,
    isDesktop,
    nativePopup: isDesktop && viewMode === "settings",
    autostartEnabled,
    currentVersion,
    checkingUpdates,
    updateAvailable,
    updateStatusMessage,
    subjectDialogOpen,
    webShareStatus,
    cloudShareStatus,
  };
  if (onboardingActive) {
    renderOnboardingView(root, {
      ...model,
      step: onboardingStep,
      licenseAccepted: onboardingLicenseAccepted,
    });
  } else {
    renderSettingsView(root, model);
  }
  const nextContent = root.querySelector<HTMLElement>(".settings-content");
  if (nextContent) nextContent.scrollTop = previousScrollTop;
  attachSettingsEvents();
}

async function completeOnboarding(): Promise<void> {
  settings.Pages.Basic.onboardingCompleted = true;
  try {
    await saveSettings();
    onboardingActive = false;
    renderBoard();
  } catch (error) {
    settings.Pages.Basic.onboardingCompleted = false;
    renderSettings();
    showToast(`保存设置失败：${String(error)}`);
  }
}

async function checkForUpdates(notifyIfAvailable: boolean): Promise<void> {
  if (checkingUpdates) return;
  checkingUpdates = true;
  updateAvailable = false;
  latestVersion = "";
  updateStatusMessage = "正在检查 GitHub…";
  if (viewMode === "settings") renderSettings();
  try {
    if (currentVersion === "读取中…") {
      currentVersion = isTauri() ? await getVersion() : "0.1.0";
    }
    const version = await getLatestReleaseVersion(settings.Pages.Basic.includePrerelease);
    if (version === null) {
      updateStatusMessage = settings.Pages.Basic.includePrerelease
        ? "GitHub 暂无已发布版本"
        : "GitHub 暂无正式版";
      return;
    }
    latestVersion = version;
    updateAvailable = compareVersions(version, currentVersion) > 0;
    updateStatusMessage = updateAvailable ? `发现新版本 ${latestVersion}` : "当前已是最新版本";
    if (notifyIfAvailable && updateAvailable) {
      let permitted = await isPermissionGranted();
      if (!permitted) permitted = (await requestPermission()) === "granted";
      if (permitted) {
        await sendNotification({
          title: "作业板发现新版本",
          body: `最新版本 ${latestVersion} 已发布，可前往设置查看并下载更新。`,
        });
      } else {
        throw new Error("系统通知权限未授予");
      }
    }
  } catch (error) {
    updateStatusMessage = updateAvailable && notifyIfAvailable
      ? `发现新版本 ${latestVersion}，但系统通知失败：${String(error)}`
      : `检查失败：${String(error)}`;
    throw error;
  } finally {
    checkingUpdates = false;
    if (viewMode === "settings") renderSettings();
  }
}

async function handleBoardAction(action: string, subjectId?: string, expiredDate?: string): Promise<void> {
  switch (action) {
    case "menu":
      menuOpen = !menuOpen;
      renderBoard();
      break;
    case "lock":
      locked = !locked;
      if (!locked) menuOpen = false;
      renderBoard();
      break;
    case "toggle-expired":
      if (locked) {
        const previousFooterRects = captureFooterActions();
        viewingExpired = !viewingExpired;
        if (viewingExpired) selectedExpiredDate = yesterdayDateKey();
        menuOpen = false;
        renderBoard(previousFooterRects);
      }
      break;
    case "select-expired-date":
      if (locked && viewingExpired && expiredDate && expiredDate !== selectedExpiredDate) {
        selectedExpiredDate = expiredDate;
        renderBoard();
      }
      break;
    case "undo":
      if (undoHistory.length && locked) {
        const currentHomework = homework;
        const snapshot = undoHistory.pop();
        if (!snapshot) break;
        homework = snapshot;
        try {
          await saveHomework();
        } catch (error) {
          homework = currentHomework;
          undoHistory.push(snapshot);
          throw error;
        }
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
        const previousHomework = homework;
        pushUndoSnapshot(previousHomework);
        homework = {};
        try {
          await saveHomework();
        } catch (error) {
          homework = previousHomework;
          undoHistory.pop();
          throw error;
        }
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
    case "toggle-auto-font":
      await toggleAutoFontSizeFromFooter();
      break;
    case "content-larger":
    case "content-smaller":
      if (settings.Pages.Basic.autoFontSize) break;
      settings.Pages.Basic.contentScale = Math.max(
        80,
        Math.min(150, settings.Pages.Basic.contentScale + (action === "content-larger" ? 10 : -10)),
      );
      await saveSettings();
      renderBoard();
      break;
    case "export":
      menuOpen = false;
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
      focusEditorAtSelection(document.querySelector<HTMLElement>("#rich-editor"));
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
  if (expiredOnly) {
    showToast("过期作业不可编辑");
    return;
  }
  const subject = settings.Pages.Subjects.items.find((item) => item.Id === subjectId);
  if (!subject) {
    showToast("请先在设置中添加一个科目");
    return;
  }
  if (isTauri()) {
    await openPopup("editor", subject.Id, false);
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
  focusEditorAtEnd();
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
  const undoHistoryBefore = [...undoHistory];
  pushUndoSnapshot(latestHomework);
  homework = updated;
  try {
    await saveHomework();
  } catch (error) {
    homework = previousHomework;
    undoHistory = undoHistoryBefore;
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
  const undoHistoryBefore = [...undoHistory];
  pushUndoSnapshot(latestHomework);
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
    undoHistory = undoHistoryBefore;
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

function focusEditorAtEnd(): void {
  const contents = root?.querySelectorAll<HTMLElement>(".homework-entry-content");
  const content = contents?.[contents.length - 1];
  if (!content) return;
  content.focus();
  const selection = window.getSelection();
  if (!selection) return;
  const range = document.createRange();
  range.selectNodeContents(content);
  range.collapse(false);
  selection.removeAllRanges();
  selection.addRange(range);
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
      void handleBoardAction(button.dataset.action ?? "", button.dataset.id, button.dataset.date).catch((error: unknown) => {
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
      if (locked && !viewingExpired) {
        void openSubjectEditor(card.dataset.subjectCard, false).catch((error: unknown) => {
          showToast(`打开作业窗口失败：${String(error)}`);
        });
      }
    });
  });
  attachEditorEvents();
}

function attachSettingsEvents(): void {
  root?.querySelectorAll<HTMLButtonElement>(".settings-nav-item[data-page]").forEach((button) => {
    button.addEventListener("click", () => {
      const page = button.dataset.page;
      const validPages: SettingsPage[] = [
        "Basic",
        "Appearance",
        "Subjects",
        "Templates",
        "Tags",
        "Experimental",
        "Updates",
        "About",
      ];
      settingsPage = validPages.includes(page as SettingsPage) ? page as SettingsPage : "Basic";
      renderSettings();
    });
  });
  root?.querySelectorAll<HTMLElement>("[data-action]").forEach((button) => {
    button.addEventListener("click", (event) => {
      event.stopPropagation();
      if (button instanceof HTMLAnchorElement) event.preventDefault();
      const action = button.dataset.action;
      if (action === "onboarding-previous") {
        onboardingStep = Math.max(0, onboardingStep - 1);
        renderSettings();
      } else if (action === "onboarding-next") {
        if (onboardingStep === 0 && !onboardingLicenseAccepted) return;
        onboardingStep = Math.min(5, onboardingStep + 1);
        renderSettings();
      } else if (action === "onboarding-finish") {
        void completeOnboarding();
      } else if (action === "settings-close") {
        if (viewMode === "settings") {
          void closeCurrentWindow().catch((error: unknown) => showToast(`关闭设置窗口失败：${String(error)}`));
        } else {
          renderBoard();
        }
      } else if (action === "toggle-autostart") {
        void toggleAutostart();
      } else if (action === "toggle-hide-due") {
        void toggleHideDueDate();
      } else if (action === "toggle-homework-count") {
        void toggleHomeworkCount();
      } else if (action === "toggle-compact-mode") {
        void toggleCompactMode();
      } else if (action === "toggle-auto-font") {
        void toggleAutoFontSizeSetting();
      } else if (action === "toggle-window-corners") {
        void toggleWindowCorners();
      } else if (action === "choose-export-path") {
        void chooseQuickExportPath();
      } else if (action === "toggle-web-share") {
        void toggleWebShare();
      } else if (action === "copy-web-share-url") {
        void (async () => {
          const url = webShareStatus?.publicUrl;
          if (!url) return;
          const copied = await copyTextToClipboard(url);
          showToast(copied ? "访问地址已复制" : "复制失败，请手动选择地址复制");
        })();
      } else if (action === "open-web-share-url") {
        const url = webShareStatus?.publicUrl;
        if (url) {
          void openUrl(url).catch((error: unknown) => showToast(`打开网页失败：${String(error)}`));
        }
      } else if (action === "retry-web-share") {
        webShareStatus = {
          enabled: true,
          phase: "starting",
          publicUrl: "",
          localUrl: "",
          message: "正在重新启动网页查看…",
        };
        renderSettings();
        void emit("web-share-retry").catch((error: unknown) => showToast(`重试失败：${String(error)}`));
      } else if (action === "open-cloudflared-download") {
        void openUrl("https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/")
          .catch((error: unknown) => showToast(`打开下载页面失败：${String(error)}`));
      } else if (action === "toggle-cloud-share") {
        void toggleCloudShare();
      } else if (action === "copy-cloud-share-url") {
        void (async () => {
          const url = cloudShareStatus?.publicUrl;
          if (!url) return;
          const copied = await copyTextToClipboard(url);
          showToast(copied ? "访问地址已复制" : "复制失败，请手动选择地址复制");
        })();
      } else if (action === "open-cloud-share-url") {
        const url = cloudShareStatus?.publicUrl;
        if (url) {
          void openUrl(url).catch((error: unknown) => showToast(`打开网页失败：${String(error)}`));
        }
      } else if (action === "retry-cloud-share") {
        cloudShareStatus = {
          enabled: true,
          phase: "starting",
          publicUrl: "",
          message: "正在重新连接 Classworks KV…",
        };
        renderSettings();
        void emit("cloud-share-retry").catch((error: unknown) => showToast(`重试失败：${String(error)}`));
      } else if (action === "toggle-auto-update") {
        void toggleAutoCheckUpdates();
      } else if (action === "toggle-prerelease") {
        void togglePrereleaseUpdates();
      } else if (action === "select-theme") {
        void selectTheme(button.dataset.themeColor ?? "");
      } else if (action === "check-updates") {
        void checkForUpdates(false).catch((error: unknown) => showToast(`检查更新失败：${String(error)}`));
      } else if (action === "open-release") {
        void openUrl("https://github.com/Mike-Luo-Leap/HomeworkAttention/releases")
          .catch((error: unknown) => showToast(`打开更新页面失败：${String(error)}`));
      } else if (action === "open-github") {
        if (isTauri()) {
          void openUrl("https://github.com/Mike-Luo-Leap/HomeworkAttention")
            .catch((error: unknown) => showToast(`打开 GitHub 页面失败：${String(error)}`));
        } else {
          window.open("https://github.com/Mike-Luo-Leap/HomeworkAttention", "_blank", "noopener,noreferrer");
        }
      } else if (action === "open-license") {
        const licenseUrl = "https://github.com/Mike-Luo-Leap/HomeworkAttention/blob/main/LICENSE";
        if (isTauri()) {
          void openUrl(licenseUrl)
            .catch((error: unknown) => showToast(`打开 GNU GPLv3 协议失败：${String(error)}`));
        } else {
          window.open(licenseUrl, "_blank", "noopener,noreferrer");
        }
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
      } else if (action === "delete-quick-phrase") {
        void deleteQuickPhrase(Number(button.dataset.index));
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
  root?.querySelector<HTMLFormElement>("[data-quick-phrase-form]")?.addEventListener("submit", (event) => {
    event.preventDefault();
    const form = event.currentTarget as HTMLFormElement;
    void addQuickPhrase(form.querySelector<HTMLInputElement>("input")?.value ?? "");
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
  root?.querySelector<HTMLInputElement>("[data-onboarding-license]")?.addEventListener("change", (event) => {
    onboardingLicenseAccepted = (event.currentTarget as HTMLInputElement).checked;
    renderSettings();
  });
  root?.querySelectorAll<HTMLButtonElement>("[data-reorder-handle]").forEach(bindReorderHandle);
}

function getReorderArray(kind: string, subjectId: string): unknown[] | null {
  switch (kind) {
    case "subjects":
      return settings.Pages.Subjects.items;
    case "templates-common":
      return settings.Pages.Templates.Common;
    case "templates-subject":
      return settings.Pages.Templates.BySubject[subjectId] ?? null;
    case "quick-phrases":
      return settings.Pages.QuickPhrases.items;
    case "tags":
      return settings.Pages.Tags.items;
    default:
      return null;
  }
}

function setReorderArray(kind: string, subjectId: string, items: unknown[]): void {
  switch (kind) {
    case "subjects":
      settings.Pages.Subjects.items = items as Subject[];
      break;
    case "templates-common":
      settings.Pages.Templates.Common = items as string[];
      break;
    case "templates-subject":
      settings.Pages.Templates.BySubject[subjectId] = items as string[];
      break;
    case "quick-phrases":
      settings.Pages.QuickPhrases.items = items as string[];
      break;
    case "tags":
      settings.Pages.Tags.items = items as HomeworkTag[];
      break;
  }
}

async function reorderSettingsList(kind: string, subjectId: string, from: number, to: number, after: boolean): Promise<void> {
  const items = getReorderArray(kind, subjectId);
  if (!items || !Number.isInteger(from) || !Number.isInteger(to)) return;
  if (from < 0 || from >= items.length || to < 0 || to >= items.length || from === to) return;
  const previous = items;
  const next = [...items];
  const [moved] = next.splice(from, 1);
  if (moved === undefined) return;
  const targetIndex = from < to ? to - 1 : to;
  const insertIndex = Math.max(0, Math.min(next.length, targetIndex + (after ? 1 : 0)));
  next.splice(insertIndex, 0, moved);
  setReorderArray(kind, subjectId, next);
  try {
    await saveSettings();
    renderSettings();
  } catch (error) {
    setReorderArray(kind, subjectId, previous);
    renderSettings();
    showToast(`调整顺序失败：${String(error)}`);
  }
}

function bindReorderHandle(handle: HTMLButtonElement): void {
  handle.addEventListener("pointerdown", (event) => {
    if (event.pointerType === "mouse" && event.button !== 0) return;
    const item = handle.closest<HTMLElement>("[data-reorder-item]");
    const list = handle.closest<HTMLElement>("[data-reorder-list]");
    if (!item || !list || activeReorder) return;
    const kind = list.dataset.reorderList ?? "";
    if (!kind) return;
    event.preventDefault();
    event.stopPropagation();
    const subjectId = list.dataset.subjectId ?? "";
    const itemRect = item.getBoundingClientRect();
    const offsetX = event.clientX - itemRect.left;
    const offsetY = event.clientY - itemRect.top;
    const state: ReorderDragState = {
      pointerId: event.pointerId,
      item,
      list,
      startX: event.clientX,
      startY: event.clientY,
      lastX: event.clientX,
      lastY: event.clientY,
      offsetX,
      offsetY,
      started: false,
      ghost: null,
      target: null,
      after: false,
      scrollFrame: 0,
    };
    activeReorder = state;
    try {
      handle.setPointerCapture(event.pointerId);
    } catch {
      // Window-level pointer listeners still handle the drag.
    }
    let scrollContainer: HTMLElement | null = null;
    const clearTarget = (): void => {
      if (state.target) {
        state.target.classList.remove("drop-before", "drop-after");
      }
      state.target = null;
      state.after = false;
    };
    const updateTarget = (clientX: number, clientY: number): void => {
      const element = document.elementFromPoint(clientX, clientY);
      const target = element?.closest<HTMLElement>("[data-reorder-item]") ?? null;
      if (!target || target === state.item || !state.list.contains(target)) {
        clearTarget();
        return;
      }
      const rect = target.getBoundingClientRect();
      const after = clientY > rect.top + rect.height / 2;
      if (state.target === target && state.after === after) return;
      clearTarget();
      state.target = target;
      state.after = after;
      target.classList.add(after ? "drop-after" : "drop-before");
    };
    const stopAutoScroll = (): void => {
      if (state.scrollFrame) {
        cancelAnimationFrame(state.scrollFrame);
        state.scrollFrame = 0;
      }
    };
    const autoScroll = (): void => {
      if (activeReorder !== state || !state.started) {
        state.scrollFrame = 0;
        return;
      }
      if (scrollContainer) {
        const rect = scrollContainer.getBoundingClientRect();
        const edge = 34;
        let delta = 0;
        if (state.lastY < rect.top + edge) delta = -Math.ceil((rect.top + edge - state.lastY) / 4);
        else if (state.lastY > rect.bottom - edge) delta = Math.ceil((state.lastY - (rect.bottom - edge)) / 4);
        if (delta) {
          const previousTop = scrollContainer.scrollTop;
          scrollContainer.scrollTop += Math.max(-14, Math.min(14, delta));
          if (scrollContainer.scrollTop !== previousTop) updateTarget(state.lastX, state.lastY);
        }
      }
      state.scrollFrame = requestAnimationFrame(autoScroll);
    };
    const startDragging = (): void => {
      state.started = true;
      item.classList.add("is-reorder-dragging");
      list.classList.add("is-reordering");
      scrollContainer = list.closest<HTMLElement>(".settings-content");
      const ghost = item.cloneNode(true) as HTMLElement;
      ghost.classList.remove("is-reorder-dragging", "drop-before", "drop-after");
      ghost.classList.add("reorder-ghost");
      ghost.removeAttribute("data-reorder-item");
      ghost.querySelectorAll("[id]").forEach((element) => element.removeAttribute("id"));
      ghost.style.width = `${itemRect.width}px`;
      ghost.style.height = `${itemRect.height}px`;
      ghost.style.transform = `translate(${itemRect.left}px, ${itemRect.top}px)`;
      document.body.append(ghost);
      state.ghost = ghost;
      state.scrollFrame = requestAnimationFrame(autoScroll);
    };
    const onPointerMove = (moveEvent: PointerEvent): void => {
      if (activeReorder !== state || moveEvent.pointerId !== state.pointerId) return;
      state.lastX = moveEvent.clientX;
      state.lastY = moveEvent.clientY;
      if (!state.started) {
        if (Math.hypot(moveEvent.clientX - state.startX, moveEvent.clientY - state.startY) < 4) return;
        startDragging();
      }
      if (state.ghost) {
        state.ghost.style.transform = `translate(${moveEvent.clientX - state.offsetX}px, ${moveEvent.clientY - state.offsetY}px)`;
      }
      updateTarget(moveEvent.clientX, moveEvent.clientY);
    };
    const cleanup = (): void => {
      activeReorder = null;
      window.removeEventListener("pointermove", onPointerMove);
      window.removeEventListener("pointerup", onPointerUp);
      window.removeEventListener("pointercancel", onPointerCancel);
      stopAutoScroll();
      try {
        handle.releasePointerCapture(state.pointerId);
      } catch {
        // Pointer capture may already have been released.
      }
      item.classList.remove("is-reorder-dragging");
      list.classList.remove("is-reordering");
      state.ghost?.remove();
      state.ghost = null;
      clearTarget();
    };
    const onPointerUp = (upEvent: PointerEvent): void => {
      if (upEvent.pointerId !== state.pointerId) return;
      const shouldCommit = state.started && Boolean(state.target);
      const from = Number(item.dataset.reorderIndex);
      const to = Number(state.target?.dataset.reorderIndex);
      const after = state.after;
      cleanup();
      if (shouldCommit && Number.isInteger(from) && Number.isInteger(to) && from !== to) {
        void reorderSettingsList(kind, subjectId, from, to, after).catch((error: unknown) => {
          showToast(`调整顺序失败：${String(error)}`);
        });
      }
    };
    const onPointerCancel = (cancelEvent: PointerEvent): void => {
      if (cancelEvent.pointerId !== state.pointerId) return;
      cleanup();
    };
    window.addEventListener("pointermove", onPointerMove);
    window.addEventListener("pointerup", onPointerUp);
    window.addEventListener("pointercancel", onPointerCancel);
  });
}

async function selectTheme(color: string): Promise<void> {
  const palette = THEME_PALETTES.find((item) => item.top === color);
  if (!palette) {
    showToast("无法应用所选配色");
    return;
  }
  const previous = {
    top: settings.Pages.Basic.themeTop,
    bottom: settings.Pages.Basic.themeBottom,
  };
  settings.Pages.Basic.themeTop = palette.top;
  settings.Pages.Basic.themeBottom = palette.bottom;
  applyTheme();
  renderSettings();
  try {
    await saveSettings();
  } catch (error) {
    settings.Pages.Basic.themeTop = previous.top;
    settings.Pages.Basic.themeBottom = previous.bottom;
    applyTheme();
    renderSettings();
    showToast(`保存设置失败：${String(error)}`);
  }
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

async function toggleHomeworkCount(): Promise<void> {
  const previous = settings.Pages.Basic.hideHomeworkCount;
  settings.Pages.Basic.hideHomeworkCount = !previous;
  try {
    await saveSettings();
    renderSettings();
  } catch (error) {
    settings.Pages.Basic.hideHomeworkCount = previous;
    renderSettings();
    showToast(`保存设置失败：${String(error)}`);
  }
}

async function chooseQuickExportPath(): Promise<void> {
  if (!isTauri()) {
    showToast("请在应用内选择快捷导出文件夹");
    return;
  }
  try {
    const selected = await open({
      directory: true,
      multiple: false,
      title: "选择快捷导出图片保存位置",
      defaultPath: settings.Pages.Basic.quickExportPath || undefined,
    });
    if (typeof selected !== "string" || !selected) return;
    settings.Pages.Basic.quickExportPath = selected;
    await saveSettings();
    renderSettings();
    showToast("快捷导出位置已更新");
  } catch (error) {
    showToast(`选择文件夹失败：${String(error)}`);
  }
}

async function toggleCompactMode(): Promise<void> {
  const previous = settings.Pages.Basic.compactMode;
  settings.Pages.Basic.compactMode = !previous;
  try {
    await saveSettings();
    renderSettings();
  } catch (error) {
    settings.Pages.Basic.compactMode = previous;
    renderSettings();
    showToast(`保存设置失败：${String(error)}`);
  }
}

async function toggleAutoFontSizeSetting(): Promise<void> {
  const previous = settings.Pages.Basic.autoFontSize;
  settings.Pages.Basic.autoFontSize = !previous;
  try {
    await saveSettings();
    renderSettings();
  } catch (error) {
    settings.Pages.Basic.autoFontSize = previous;
    renderSettings();
    showToast(`保存设置失败：${String(error)}`);
  }
}

function syncAutoFontControls(enabled: boolean): void {
  const shell = root?.querySelector<HTMLElement>(".app-shell");
  shell?.classList.toggle("auto-font-enabled", enabled);
  root?.querySelectorAll<HTMLButtonElement>(".auto-font-toggle").forEach((button) => {
    button.setAttribute("aria-pressed", String(enabled));
  });
}

async function toggleAutoFontSizeFromFooter(): Promise<void> {
  const previous = settings.Pages.Basic.autoFontSize;
  const next = !previous;
  settings.Pages.Basic.autoFontSize = next;
  syncAutoFontControls(next);
  applyBoardLayout();
  try {
    await saveSettings();
  } catch (error) {
    settings.Pages.Basic.autoFontSize = previous;
    syncAutoFontControls(previous);
    applyBoardLayout();
    showToast(`保存设置失败：${String(error)}`);
  }
}

async function toggleWindowCorners(): Promise<void> {
  const previous = settings.Pages.Basic.disableWindowCorners;
  settings.Pages.Basic.disableWindowCorners = !previous;
  try {
    await saveSettings();
    renderSettings();
  } catch (error) {
    settings.Pages.Basic.disableWindowCorners = previous;
    renderSettings();
    showToast(`保存设置失败：${String(error)}`);
  }
}

async function toggleWebShare(): Promise<void> {
  if (!isTauri()) {
    showToast("网页查看仅在桌面应用内可用");
    return;
  }
  const previous = settings.Pages.Basic.webShare;
  const previousStatus = webShareStatus;
  const next = !previous;
  settings.Pages.Basic.webShare = next;
  webShareStatus = next
    ? {
        enabled: true,
        phase: "starting",
        publicUrl: "",
        localUrl: "",
        message: "正在启动网页查看…",
      }
    : { enabled: false, phase: "stopped", publicUrl: "", localUrl: "", message: "" };
  try {
    await saveSettings();
    renderSettings();
    if (next) showToast("正在启动网页查看…");
  } catch (error) {
    settings.Pages.Basic.webShare = previous;
    webShareStatus = previousStatus;
    renderSettings();
    showToast(`保存设置失败：${String(error)}`);
  }
}

async function toggleCloudShare(): Promise<void> {
  if (!isTauri()) {
    showToast("云端快照查看仅在桌面应用内可用");
    return;
  }
  const previous = settings.Pages.Basic.cloudShare;
  const previousStatus = cloudShareStatus;
  const next = !previous;
  settings.Pages.Basic.cloudShare = next;
  cloudShareStatus = next
    ? {
        enabled: true,
        phase: "starting",
        publicUrl: "",
        message: "正在连接 Classworks KV…",
      }
    : { enabled: false, phase: "stopped", publicUrl: "", message: "" };
  try {
    await saveSettings();
    renderSettings();
    if (next) showToast("正在启动云端快照查看…");
  } catch (error) {
    settings.Pages.Basic.cloudShare = previous;
    cloudShareStatus = previousStatus;
    renderSettings();
    showToast(`保存设置失败：${String(error)}`);
  }
}

async function toggleAutoCheckUpdates(): Promise<void> {
  const previous = settings.Pages.Basic.autoCheckUpdates;
  settings.Pages.Basic.autoCheckUpdates = !previous;
  try {
    await saveSettings();
    renderSettings();
  } catch (error) {
    settings.Pages.Basic.autoCheckUpdates = previous;
    renderSettings();
    showToast(`保存设置失败：${String(error)}`);
  }
}

async function togglePrereleaseUpdates(): Promise<void> {
  const previous = settings.Pages.Basic.includePrerelease;
  settings.Pages.Basic.includePrerelease = !previous;
  try {
    await saveSettings();
    updateAvailable = false;
    latestVersion = "";
    updateStatusMessage = "尚未检查";
    renderSettings();
  } catch (error) {
    settings.Pages.Basic.includePrerelease = previous;
    renderSettings();
    showToast(`保存设置失败：${String(error)}`);
  }
}

async function updateSetting(input: HTMLInputElement): Promise<void> {
  const field = input.dataset.setting;
  if (field === "windowTitle") settings.Pages.Basic.windowTitle = input.value.trim() || "作业";
  if (field === "quickExportPath") settings.Pages.Basic.quickExportPath = input.value.trim();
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

async function addQuickPhrase(value: string): Promise<void> {
  const phrase = value.trim();
  if (!phrase) {
    showToast("请输入快捷短语");
    return;
  }
  const key = phrase.toLocaleLowerCase();
  if (settings.Pages.QuickPhrases.items.some((item) => item.toLocaleLowerCase() === key)) {
    showToast("这个快捷短语已经存在");
    return;
  }
  settings.Pages.QuickPhrases.items.push(phrase);
  try {
    await saveSettings();
    renderSettings();
    root?.querySelector<HTMLInputElement>("[data-quick-phrase-form] input")?.focus();
  } catch (error) {
    settings.Pages.QuickPhrases.items.pop();
    showToast(`添加快捷短语失败：${String(error)}`);
  }
}

async function deleteQuickPhrase(index: number): Promise<void> {
  const list = settings.Pages.QuickPhrases.items;
  if (!Number.isInteger(index) || index < 0 || index >= list.length) return;
  const phrase = list[index];
  if (!await confirmAction(`确定删除快捷短语“${phrase}”吗？`, {
    title: "删除快捷短语",
    danger: true,
  })) return;
  const previous = [...list];
  settings.Pages.QuickPhrases.items = list.filter((_, itemIndex) => itemIndex !== index);
  try {
    await saveSettings();
    renderSettings();
  } catch (error) {
    settings.Pages.QuickPhrases.items = previous;
    renderSettings();
    showToast(`删除快捷短语失败：${String(error)}`);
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
  await currentWindow.setAlwaysOnBottom(!windowMaximized);
  await currentWindow.setSkipTaskbar(!windowMaximized);
  await currentWindow.setResizable(windowMaximized || !locked);
  await invoke("set_window_rounded", { rounded: !settings.Pages.Basic.disableWindowCorners });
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
      await currentWindow.setAlwaysOnBottom(false);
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

function serializeShareSvg(): string {
  return serializeBoardSvg(settings, homework, {
    viewingExpired,
    selectedExpiredDate,
    showTodayOnly: true,
  });
}

function scheduleShareSnapshotUpdate(): void {
  if (!isTauri() || viewMode !== null) return;
  if (!settings.Pages.Basic.webShare && !settings.Pages.Basic.cloudShare) return;
  window.clearTimeout(webShareSnapshotTimer);
  webShareSnapshotTimer = window.setTimeout(() => {
    if (!isTauri()) return;
    const updateWeb = settings.Pages.Basic.webShare;
    const updateCloud = settings.Pages.Basic.cloudShare;
    if (!updateWeb && !updateCloud) return;
    let svg = "";
    try {
      svg = serializeShareSvg();
    } catch (error) {
      console.error("生成网页查看内容失败", error);
      return;
    }
    if (!svg) return;
    const title = settings.Pages.Basic.windowTitle;
    if (updateWeb) {
      void invoke("update_web_share_snapshot", { svg, title })
        .catch((error: unknown) => console.error("更新网页查看内容失败", error));
    }
    if (updateCloud) {
      const signature = `${title}\n${svg}`;
      if (signature !== lastCloudShareSnapshot) {
        lastCloudShareSnapshot = signature;
        void invoke("update_cloud_share_snapshot", { svg, title })
          .catch((error: unknown) => {
            lastCloudShareSnapshot = "";
            console.error("更新云端快照内容失败", error);
          });
      }
    }
  }, 250);
}

function syncWebShare(force = false): void {
  if (!isTauri() || viewMode !== null) return;
  webShareSyncChain = webShareSyncChain.then(async () => {
    try {
      if (!settings.Pages.Basic.webShare) {
        await invoke("stop_web_share");
        return;
      }
      let svg = "";
      try {
        svg = serializeShareSvg();
      } catch (error) {
        console.error("生成网页查看内容失败", error);
        return;
      }
      if (!svg) return;
      await invoke<WebShareStatus>("start_web_share", {
        svg,
        title: settings.Pages.Basic.windowTitle,
        force: force ? true : null,
      });
    } catch (error) {
      console.error("同步网页查看失败", error);
    }
  });
}

function syncCloudShare(force = false): void {
  if (!isTauri() || viewMode !== null) return;
  cloudShareSyncChain = cloudShareSyncChain.then(async () => {
    try {
      if (!settings.Pages.Basic.cloudShare) {
        await invoke("stop_cloud_share");
        return;
      }
      let svg = "";
      try {
        svg = serializeShareSvg();
      } catch (error) {
        console.error("生成云端快照内容失败", error);
        return;
      }
      if (!svg) return;
      const title = settings.Pages.Basic.windowTitle;
      await invoke<CloudShareStatus>("start_cloud_share", {
        svg,
        title,
        force: force ? true : null,
      });
      lastCloudShareSnapshot = `${title}\n${svg}`;
    } catch (error) {
      console.error("同步云端快照失败", error);
    }
  });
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
  renderExportWindow();
  showToast("正在准备并复制作业图片…");
  let message = "";
  try {
    if (!navigator.clipboard?.write || typeof ClipboardItem === "undefined") {
      throw new Error("当前环境不支持复制图片到剪贴板");
    }
    if (!isTauri()) openWeChatInBrowser();
    const imageBlob = await createBoardPngBlob(settings, homework, viewingExpired, selectedExpiredDate);
    await navigator.clipboard.write([
      new ClipboardItem({ "image/png": imageBlob }),
    ]);
    if (isTauri()) await openUrl(WECHAT_FILE_TRANSFER_URL);
    message = "作业图片已复制到剪贴板，微信文件传输助手已打开。";
  } catch (error) {
    message = `分享失败：${String(error)}`;
  } finally {
    sharingImage = false;
    renderExportWindow();
  }
  if (message) showToast(message);
}

async function saveBoardImage(targetPath?: string): Promise<string> {
  const image = new Uint8Array(await (await createBoardPngBlob(settings, homework, viewingExpired, selectedExpiredDate)).arrayBuffer());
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
  renderExportWindow();
  showToast("正在保存作业图片…");
  let message = "";
  try {
    if (isTauri()) {
      const savedPath = await saveBoardImage();
      resolvedQuickExportPath = await invoke<string>("get_quick_export_path", {
        configuredPath: settings.Pages.Basic.quickExportPath,
      });
      message = `已保存到：${savedPath}`;
    } else {
      await downloadBoardImage();
      message = "作业图片已下载到浏览器的默认下载位置。";
    }
  } catch (error) {
    message = `快捷导出失败：${String(error)}`;
  } finally {
    exportingImage = false;
    renderExportWindow();
  }
  if (message) showToast(message);
}

async function exportBoardToCustomPath(): Promise<void> {
  if (exportingImage) return;
  exportingImage = true;
  renderExportWindow();
  showToast("请选择作业图片的保存位置。");
  let message = "";
  try {
    if (!isTauri()) {
      await downloadBoardImage();
      message = "浏览器不支持应用内保存窗口，作业图片已下载到默认下载位置。";
    } else {
      const targetPath = await save({
        defaultPath: exportFileName(),
        filters: [{ name: "PNG 图片", extensions: ["png"] }],
      });
      if (!targetPath) {
        message = "已取消保存。";
      } else {
        const savedPath = await saveBoardImage(targetPath);
        message = `已保存到：${savedPath}`;
      }
    }
  } catch (error) {
    message = `手动导出失败：${String(error)}`;
  } finally {
    exportingImage = false;
    renderExportWindow();
  }
  if (message) showToast(message);
}

async function downloadBoardImage(): Promise<void> {
  const imageUrl = URL.createObjectURL(
    await createBoardPngBlob(settings, homework, viewingExpired, selectedExpiredDate),
  );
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
    if (loadedSettings === null) settings.Pages.Basic.onboardingCompleted = false;
    onboardingActive = viewMode === null && loadedSettings === null;
    applyTheme();
    homework = loadedHomework ?? {};
    currentVersion = isTauri() ? await getVersion() : "0.1.0";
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
      || loadedSettings?.Pages?.Basic?.hideHomeworkCount === undefined
      || loadedSettings?.Pages?.Basic?.compactMode === undefined
      || loadedSettings?.Pages?.Basic?.autoFontSize === undefined
      || (loadedSettings !== null && "minCardWidth" in (loadedSettings.Pages?.Basic ?? {}))
      || loadedSettings?.Pages?.Basic?.disableWindowCorners === undefined
      || loadedSettings?.Pages?.Basic?.webShare === undefined
      || loadedSettings?.Pages?.Basic?.cloudShare === undefined
      || loadedSettings?.Pages?.Basic?.autoCheckUpdates === undefined
      || loadedSettings?.Pages?.Basic?.includePrerelease === undefined
      || loadedSettings?.Pages?.Basic?.onboardingCompleted === undefined
      || loadedSettings?.Pages?.Basic?.themeTop !== settings.Pages.Basic.themeTop
      || loadedSettings?.Pages?.Basic?.themeBottom !== settings.Pages.Basic.themeBottom
      || loadedSettings?.Pages?.Basic?.themeColor !== undefined
      || (loadedSettings !== null && "opacity" in (loadedSettings.Pages?.Basic ?? {}))
      || loadedSettings?.Pages?.Tags?.items === undefined
      || loadedSettings?.Pages?.Templates === undefined
      || (loadedSettings?.Pages?.Templates !== undefined && "Keypad" in loadedSettings.Pages.Templates)
      || loadedSettings?.Pages?.QuickPhrases?.items === undefined
      || loadedSettings?.Pages?.QuickPhrases?.initialized !== true
      || hasLegacyQuickFields
    ) {
      await saveSettings();
    }
    if (loadedHomework === null) await saveHomework();
    const retainedHomework = removeExpiredHomeworkPastRetention(homework);
    if (retainedHomework !== null) {
      homework = retainedHomework;
      await saveHomework();
    }
    if (viewMode === "editor") {
      editingSubjectId = search.get("subjectId");
      editingExpiredOnly = search.get("expiredOnly") === "true";
      if (editingExpiredOnly) {
        throw new Error("过期作业不可编辑，请从作业板查看。");
      }
      if (!editingSubjectId || !settings.Pages.Subjects.items.some((subject) => subject.Id === editingSubjectId)) {
        throw new Error("打开的作业科目不存在，请从作业板重新打开。");
      }
      editingRecords = Object.values(homework).filter((item) => (
        item.SubjectId === editingSubjectId && isHomeworkExpired(item) === false
      ));
      root!.innerHTML = renderEditor(true);
      attachBoardEvents();
      editorInitialState = readEditorState();
      focusEditorAtEnd();
    } else if (viewMode === "settings") {
      if (isTauri()) {
        try {
          await listen<WebShareStatus>("web-share-status", (event) => {
            webShareStatus = event.payload;
            if (settingsPage === "Experimental") renderSettings();
          });
          await listen<CloudShareStatus>("cloud-share-status", (event) => {
            cloudShareStatus = event.payload;
            if (settingsPage === "Experimental") renderSettings();
          });
          webShareStatus = await invoke<WebShareStatus>("get_web_share_status");
          cloudShareStatus = await invoke<CloudShareStatus>("get_cloud_share_status");
        } catch (error) {
          console.error("读取网页查看状态失败", error);
        }
      }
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
        let quickPathError = "";
        try {
          resolvedQuickExportPath = await invoke<string>("get_quick_export_path", {
            configuredPath: settings.Pages.Basic.quickExportPath,
          });
        } catch (error) {
          quickPathError = `读取快捷导出路径失败：${String(error)}`;
        }
        renderExportWindow();
        if (quickPathError) showToast(quickPathError);
      } else {
        resolvedQuickExportPath = settings.Pages.Basic.quickExportPath || "浏览器默认下载目录";
        renderExportWindow();
      }
    } else {
      bindExpiredViewActivity();
      if (onboardingActive) {
        renderSettings();
        if (isTauri()) {
          try {
            autostartEnabled = await isAutostartEnabled();
            renderSettings();
          } catch (error) {
            showToast(`读取开机自启状态失败：${String(error)}`);
          }
        }
      } else {
        renderBoard();
      }
      await applyWindowSettings();
      await restoreWindowPosition();
      await listenForWindowPosition();
      await listenForPopupUpdates();
      if (!onboardingActive && settings.Pages.Basic.autoCheckUpdates) {
        void checkForUpdates(isTauri()).catch((error: unknown) => {
          showToast(`启动时检查更新失败：${String(error)}`);
        });
      }
      syncWebShare();
      syncCloudShare();
      window.setInterval(() => {
        if (settings.Pages.Basic.webShare || settings.Pages.Basic.cloudShare) {
          scheduleShareSnapshotUpdate();
        }
      }, 60_000);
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
      const nextHomework = (await readFile<Record<string, HomeworkItem>>("Homework.json", HOMEWORK_KEY)) ?? {};
      if (JSON.stringify(nextHomework) !== JSON.stringify(homework)) {
        pushUndoSnapshot(homework);
      }
      homework = nextHomework;
      renderBoard();
      if (settings.Pages.Basic.webShare) syncWebShare();
      if (settings.Pages.Basic.cloudShare) syncCloudShare();
    });
    await listen("settings-changed", async () => {
      settings = normalizeSettings(await readFile<Partial<Settings>>("Settings.json", SETTINGS_KEY));
      applyTheme();
      await applyWindowSettings();
      renderBoard();
      syncWebShare();
      syncCloudShare();
    });
    await listen("web-share-retry", () => {
      if (settings.Pages.Basic.webShare) syncWebShare(true);
    });
    await listen("cloud-share-retry", () => {
      if (settings.Pages.Basic.cloudShare) syncCloudShare(true);
    });
  } catch (error) {
    showToast(`无法同步弹出窗口的更改：${String(error)}`);
  }
}

void initialize();
