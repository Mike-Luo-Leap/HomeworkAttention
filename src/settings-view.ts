import { DEFAULT_TAG_COLOR, getTagTextColor, THEME_PALETTES } from "./settings-model";
import type { CloudShareStatus, Settings, SettingsPage, WebShareStatus } from "./types";
import { htmlEscape, icon } from "./ui";

export type SettingsViewModel = {
  settings: Settings;
  page: SettingsPage;
  isDesktop: boolean;
  nativePopup: boolean;
  autostartEnabled: boolean;
  currentVersion: string;
  checkingUpdates: boolean;
  updateAvailable: boolean;
  updateStatusMessage: string;
  subjectDialogOpen: string | null | undefined;
  webShareStatus: WebShareStatus;
  cloudShareStatus: CloudShareStatus;
};

const SETTINGS_PAGES: Array<[SettingsPage, string]> = [
  ["Basic", "通用"],
  ["Appearance", "外观"],
  ["Subjects", "科目"],
  ["Templates", "模板"],
  ["Tags", "标签"],
  ["Experimental", "实验性"],
  ["Updates", "更新"],
  ["About", "关于"],
];

export function renderSettingsView(root: HTMLElement, model: SettingsViewModel): void {
  const content = model.page === "Subjects"
    ? renderSubjectsPage(model)
    : model.page === "Templates"
      ? renderTemplatesPage(model)
      : model.page === "Tags"
        ? renderTagsPage(model)
        : model.page === "Experimental"
          ? renderExperimentalPage(model)
          : model.page === "Appearance"
            ? renderAppearancePage(model, true)
            : model.page === "Updates"
              ? renderUpdatesPage(model)
              : model.page === "About"
                ? renderAboutPage(model)
                : renderBasicPage(model);
  root.innerHTML = `
    <main class="settings-shell ${model.nativePopup ? "is-native-popup" : ""}">
      ${model.nativePopup ? "" : `<header class="settings-titlebar"><span class="settings-app-icon">${icon("settings")}</span><span>应用设置</span><span class="settings-window-caption">作业板设置</span><button class="icon-button settings-close" data-action="settings-close" aria-label="关闭设置">${icon("close")}</button></header>`}
      <header class="settings-banner"><h1>应用设置</h1><span>作业板</span></header>
      <div class="settings-layout">
        <nav class="settings-nav" aria-label="设置页面">
          ${SETTINGS_PAGES.map(([page, label]) => `<button class="settings-nav-item ${model.page === page ? "selected" : ""}" data-page="${page}">${label}</button>`).join("")}
        </nav>
        <section class="settings-content" data-page="${model.page}">${content}</section>
      </div>
      ${renderSubjectDialog(model.settings, model.subjectDialogOpen)}
      <div id="toast" class="toast settings-toast" role="status" aria-live="polite"></div>
    </main>`;
}

function renderAboutPage(model: SettingsViewModel): string {
  return `
    <div class="about-banner" role="img" aria-label="HomeworkAttention：一款支持富文本和时间机器的作业板"></div>
    <section class="about-details" aria-label="应用信息">
      <div class="settings-card about-detail-card">
        <span class="setting-icon">${icon("settings")}</span>
        <div class="setting-copy"><strong>版本号</strong><span>${htmlEscape(model.currentVersion)}</span></div>
      </div>
      <div class="settings-card about-detail-card">
        <span class="setting-icon">${icon("quick")}</span>
        <div class="setting-copy"><strong>GitHub</strong><span>项目源码与问题反馈</span></div>
        <button class="about-github-link" type="button" data-action="open-github" aria-label="打开 GitHub 项目页面">
          <span>github.com/Mike-Luo-Leap/HomeworkAttention</span>${icon("chevron")}
        </button>
      </div>
    </section>`;
}

export function renderSubjectDialog(settings: Settings, subjectDialogOpen: string | null | undefined): string {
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

export function renderAppearancePage(model: SettingsViewModel, includeInterfaceSettings = false): string {
  const settings = model.settings;
  return `
    <div class="settings-section-heading">${icon("palette")}<h2>外观</h2></div>
    <div class="theme-palette-grid" role="group" aria-label="主题配色">
      ${THEME_PALETTES.map((palette) => {
        const selected = settings.Pages.Basic.themeTop === palette.top
          && settings.Pages.Basic.themeBottom === palette.bottom;
        return `<button class="theme-option ${selected ? "selected" : ""}" type="button" data-action="select-theme" data-theme-color="${palette.top}" aria-label="选择配色 ${palette.top}" aria-pressed="${selected}" style="--theme-option-top:${palette.top};--theme-option-bottom:${palette.bottom}"><span class="theme-preview" aria-hidden="true"></span>${selected ? '<span class="theme-selected-mark" aria-hidden="true"><svg viewBox="0 0 24 24"><path d="m5 12 4 4L19 6"/></svg></span>' : ""}</button>`;
      }).join("")}
    </div>
    ${includeInterfaceSettings ? `<div class="appearance-interface-settings">${renderInterfaceSettings(model)}</div>` : ""}`;
}

function renderUpdatesPage(model: SettingsViewModel): string {
  const { settings } = model;
  const statusClass = !model.checkingUpdates && model.updateAvailable ? "update-available" : "";
  return `
    <div class="settings-section-heading">${icon("quick")}<h2>更新</h2></div>
    <div class="settings-card update-version-card"><span class="setting-icon">${icon("settings")}</span><div class="setting-copy"><strong>当前版本</strong><span>${htmlEscape(model.currentVersion)}</span></div></div>
    <div class="settings-card toggle-card"><span class="setting-icon">${icon("clock")}</span><div class="setting-copy"><strong>启动时自动检查更新</strong><span>启动作业板时按预发布版设置检查 GitHub 更新。</span></div><button class="toggle-switch ${settings.Pages.Basic.autoCheckUpdates ? "on" : ""}" type="button" role="switch" aria-checked="${settings.Pages.Basic.autoCheckUpdates}" aria-label="启动时自动检查更新" data-action="toggle-auto-update"><span></span></button></div>
    <div class="settings-card toggle-card"><span class="setting-icon">${icon("quick")}</span><div class="setting-copy"><strong>包含预发布版</strong><span>开启后，检查更新时也会包含 Beta、RC 等预发布版本。</span></div><button class="toggle-switch ${settings.Pages.Basic.includePrerelease ? "on" : ""}" type="button" role="switch" aria-checked="${settings.Pages.Basic.includePrerelease}" aria-label="包含预发布版" data-action="toggle-prerelease"><span></span></button></div>
    <div class="settings-card update-status-card" role="status" aria-live="polite"><span class="setting-icon">${icon("quick")}</span><div class="setting-copy"><strong>更新状态</strong><span class="${statusClass}">${htmlEscape(model.updateStatusMessage)}</span></div></div>
    <div class="update-actions"><button class="primary-button" type="button" data-action="check-updates" ${model.checkingUpdates ? "disabled" : ""}>${model.checkingUpdates ? "正在检查…" : "检查更新"}</button>${model.updateAvailable ? `<button class="text-button" type="button" data-action="open-release">查看更新</button>` : ""}</div>`;
}

function renderBasicPage(model: SettingsViewModel): string {
  const basic = model.settings.Pages.Basic;
  return `
    <div class="settings-section-heading">${icon("settings")}<h2>通用</h2></div>
    <div class="settings-card toggle-card"><span class="setting-icon">${icon("pin")}</span><div class="setting-copy"><strong>窗口置底</strong><span>作业板固定在桌面底层，不会遮挡其他窗口。</span></div><span class="setting-fixed-value">始终开启</span></div>
    <div class="settings-card toggle-card"><span class="setting-icon">${icon("quick")}</span><div class="setting-copy"><strong>开机自启</strong><span>登录系统后自动启动作业板。</span></div><button class="toggle-switch ${model.autostartEnabled ? "on" : ""}" type="button" role="switch" aria-checked="${model.autostartEnabled}" aria-label="开机自启" data-action="toggle-autostart" ${model.isDesktop ? "" : "disabled"}><span></span></button></div>
    <label class="settings-card input-card"><span class="setting-icon">${icon("image")}</span><span class="setting-copy"><strong>窗口标题</strong><span>在作业板窗口上显示的标题。</span></span><input class="settings-inline-input" data-setting="windowTitle" maxlength="24" value="${htmlEscape(basic.windowTitle)}" aria-label="窗口标题"></label>
    <div class="settings-card export-path-card"><span class="setting-icon">${icon("quick")}</span><div class="setting-copy"><strong>快捷导出图片路径</strong><span>点击右侧按钮选择图片保存目录；默认使用系统图片目录。</span></div><button class="settings-path-button" type="button" data-action="choose-export-path" title="选择快捷导出图片保存位置" aria-label="选择快捷导出图片保存位置">${icon("folder")}<span>选择文件夹</span></button></div>`;
}

function renderInterfaceSettings(model: SettingsViewModel): string {
  const basic = model.settings.Pages.Basic;
  return `
    <div class="settings-card toggle-card"><span class="setting-icon">${icon("clock")}</span><div class="setting-copy"><strong>隐藏过期时间</strong><span>开启后，作业板主界面的科目卡片不再显示过期时间。</span></div><button class="toggle-switch ${basic.hideDueDate ? "on" : ""}" type="button" role="switch" aria-checked="${basic.hideDueDate}" aria-label="隐藏过期时间" data-action="toggle-hide-due"><span></span></button></div>
    <div class="settings-card toggle-card"><span class="setting-icon">${icon("list")}</span><div class="setting-copy"><strong>隐藏作业条数</strong><span>开启后，作业板主界面科目卡片右上角不再显示作业条数。</span></div><button class="toggle-switch ${basic.hideHomeworkCount ? "on" : ""}" type="button" role="switch" aria-checked="${basic.hideHomeworkCount}" aria-label="隐藏作业条数" data-action="toggle-homework-count"><span></span></button></div>
    <div class="settings-card toggle-card"><span class="setting-icon">${icon("layout")}</span><div class="setting-copy"><strong>固定板块宽度</strong><span>开启后，所有作业卡片保持固定宽度并排显示；关闭后，卡片会根据窗口宽度自动压缩或重新分配宽度。</span></div><button class="toggle-switch ${!basic.compactMode ? "on" : ""}" type="button" role="switch" aria-checked="${!basic.compactMode}" aria-label="固定板块宽度" data-action="toggle-compact-mode"><span></span></button></div>
    <div class="settings-card toggle-card"><span class="setting-icon">${icon("font")}</span><div class="setting-copy"><strong>自动字体大小</strong><span>开启后，会根据作业量自动调整主界面字号，尽量让全部作业显示在屏幕内且不出现右侧滚动条；如果已经能全部显示，则保持默认字号。</span></div><button class="toggle-switch ${basic.autoFontSize ? "on" : ""}" type="button" role="switch" aria-checked="${basic.autoFontSize}" aria-label="自动字体大小" data-action="toggle-auto-font"><span></span></button></div>
    <div class="settings-card toggle-card"><span class="setting-icon">${icon("maximize")}</span><div class="setting-copy"><strong>关闭主界面窗口圆角</strong><span>开启后，主界面窗口四角变为直角；关闭时保持系统默认圆角。</span></div><button class="toggle-switch ${basic.disableWindowCorners ? "on" : ""}" type="button" role="switch" aria-checked="${basic.disableWindowCorners}" aria-label="关闭主界面窗口圆角" data-action="toggle-window-corners"><span></span></button></div>`;
}

function renderWebShareStatusCard(model: SettingsViewModel): string {
  if (!model.settings.Pages.Basic.webShare) return "";
  if (!model.isDesktop) {
    return `<div class="settings-card web-share-status-card"><span class="setting-icon">${icon("link")}</span><div class="setting-copy"><strong>网页查看</strong><span>网页查看仅在桌面应用内可用。</span></div></div>`;
  }
  const status = model.webShareStatus && model.webShareStatus.enabled ? model.webShareStatus : null;
  if (status && status.phase === "running" && status.publicUrl) {
    return `<div class="settings-card web-share-status-card is-running">
      <span class="setting-icon">${icon("link")}</span>
      <div class="setting-copy"><strong>网页查看地址</strong><span>${htmlEscape(status.message || "可在手机或电脑浏览器中打开以下网址查看今日作业。")}</span></div>
      <div class="web-share-url-row">
        <input class="web-share-url-input" readonly value="${htmlEscape(status.publicUrl)}" aria-label="网页查看地址" data-web-share-url>
        <button class="settings-path-button web-share-button" type="button" data-action="copy-web-share-url">复制</button>
        <button class="settings-path-button web-share-button" type="button" data-action="open-web-share-url">打开</button>
      </div>
    </div>`;
  }
  if (status && status.phase === "error") {
    return `<div class="settings-card web-share-status-card is-error">
      <span class="setting-icon">${icon("link")}</span>
      <div class="setting-copy"><strong>网页查看启动失败</strong><span>${htmlEscape(status.message || "请检查网络后重试。")}</span></div>
      <div class="web-share-actions">
        <button class="settings-path-button web-share-button" type="button" data-action="open-cloudflared-download">下载页面</button>
        <button class="settings-path-button web-share-button" type="button" data-action="retry-web-share">重试</button>
      </div>
    </div>`;
  }
  const message = status?.message || "正在启动网页查看…";
  return `<div class="settings-card web-share-status-card">
    <span class="setting-icon">${icon("link")}</span>
    <div class="setting-copy"><strong>正在准备网页查看</strong><span>${htmlEscape(message)}</span></div>
    <span class="web-share-spinner" aria-hidden="true"></span>
  </div>`;
}

function renderCloudShareStatusCard(model: SettingsViewModel): string {
  if (!model.settings.Pages.Basic.cloudShare) return "";
  if (!model.isDesktop) {
    return `<div class="settings-card web-share-status-card"><span class="setting-icon">${icon("cloud")}</span><div class="setting-copy"><strong>云端快照查看</strong><span>云端快照查看仅在桌面应用内可用。</span></div></div>`;
  }
  const status = model.cloudShareStatus && model.cloudShareStatus.enabled ? model.cloudShareStatus : null;
  if (status && status.phase === "running" && status.publicUrl) {
    return `<div class="settings-card web-share-status-card is-running">
      <span class="setting-icon">${icon("cloud")}</span>
      <div class="setting-copy"><strong>云端快照查看地址</strong><span>${htmlEscape(status.message || "可在手机或电脑浏览器中打开以下固定网址查看今日作业。")}</span></div>
      <div class="web-share-url-row">
        <input class="web-share-url-input" readonly value="${htmlEscape(status.publicUrl)}" aria-label="云端快照查看地址" data-cloud-share-url>
        <button class="settings-path-button web-share-button" type="button" data-action="copy-cloud-share-url">复制</button>
        <button class="settings-path-button web-share-button" type="button" data-action="open-cloud-share-url">打开</button>
      </div>
    </div>`;
  }
  if (status && status.phase === "error") {
    return `<div class="settings-card web-share-status-card is-error">
      <span class="setting-icon">${icon("cloud")}</span>
      <div class="setting-copy"><strong>云端快照同步失败</strong><span>${htmlEscape(status.message || "请检查网络后重试。")}</span></div>
      <div class="web-share-actions">
        <button class="settings-path-button web-share-button" type="button" data-action="retry-cloud-share">重试</button>
      </div>
    </div>`;
  }
  const message = status?.message || "正在连接 Classworks KV…";
  return `<div class="settings-card web-share-status-card">
    <span class="setting-icon">${icon("cloud")}</span>
    <div class="setting-copy"><strong>正在准备云端快照</strong><span>${htmlEscape(message)}</span></div>
    <span class="web-share-spinner" aria-hidden="true"></span>
  </div>`;
}

function renderExperimentalPage(model: SettingsViewModel): string {
  const basic = model.settings.Pages.Basic;
  return `
    <div class="settings-section-heading">${icon("experiment")}<h2>实验性</h2></div>
    <div class="settings-card toggle-card"><span class="setting-icon">${icon("link")}</span><div class="setting-copy"><strong>网页查看</strong><span>开启后在本机生成只读作业网页并提供临时访问地址；优先使用 Cloudflare Tunnel，受限时会自动切换到使用系统 ssh 的备用通道。电脑需保持开机且联网，重启应用或切换通道后地址会变化。</span></div><button class="toggle-switch ${basic.webShare ? "on" : ""}" type="button" role="switch" aria-checked="${basic.webShare}" aria-label="网页查看" data-action="toggle-web-share" ${model.isDesktop ? "" : "disabled"}><span></span></button></div>
    ${renderWebShareStatusCard(model)}
    <div class="settings-card toggle-card"><span class="setting-icon">${icon("cloud")}</span><div class="setting-copy"><strong>云端快照查看</strong><span>开启后通过 Classworks KV 将作业板快照同步到固定网页地址，手机或电脑打开链接即可查看。无需账号，电脑需保持开机且联网；关闭或退出应用时会尝试删除云端快照。链接包含访问凭证，请勿公开转发。</span></div><button class="toggle-switch ${basic.cloudShare ? "on" : ""}" type="button" role="switch" aria-checked="${basic.cloudShare}" aria-label="云端快照查看" data-action="toggle-cloud-share" ${model.isDesktop ? "" : "disabled"}><span></span></button></div>
    ${renderCloudShareStatusCard(model)}
    ${basic.cloudShare ? `<div class="settings-note-card">提示：Classworks KV 为第三方公共服务，当前匿名设备模式会向查看页面发放可写令牌；任何获得链接的人都能读取、修改或删除云端快照，请勿公开转发链接或将其用于敏感内容。</div>` : ""}`;
}

export function renderSubjectsPage(model: SettingsViewModel): string {
  const items = model.settings.Pages.Subjects.items;
  return `
    <div class="subjects-heading"><div><span class="page-eyebrow">HOMEWORK ORGANIZATION</span><h2>科目</h2><p>管理作业板中显示的科目。</p></div><button class="add-subject-button" data-action="add-subject">${icon("add")}<span>添加科目</span></button></div>
    <div class="subject-settings-list" data-reorder-list="subjects">
      ${items.length ? items.map((item, index) => `<section class="subject-setting-card" data-reorder-item data-reorder-index="${index}">
        <header class="subject-setting-row"><span class="subject-color-dot"></span><span class="subject-setting-name">${htmlEscape(item.Name)}</span><button class="row-icon-button" data-action="edit-subject" data-id="${item.Id}" aria-label="编辑${htmlEscape(item.Name)}">${icon("edit")}</button><button class="row-icon-button delete-button" data-action="delete-subject" data-id="${item.Id}" aria-label="删除${htmlEscape(item.Name)}">${icon("trash")}</button><button class="row-icon-button drag-handle-button" type="button" data-reorder-handle aria-label="拖动调整${htmlEscape(item.Name)}顺序" title="拖动调整顺序">${icon("grip")}</button></header>
      </section>`).join("") : `<div class="subjects-empty"><strong>还没有添加科目</strong><span>添加科目后即可开始布置作业。</span></div>`}
    </div>`;
}

function renderTemplateFields(list: string[], scope: "common" | "subject", subjectId = ""): string {
  const emptyText = scope === "common" ? "还没有通用作业模板" : "还没有专用作业模板";
  return `
    <div class="subject-quick-field-list" data-reorder-list="${scope === "common" ? "templates-common" : "templates-subject"}"${scope === "subject" ? ` data-subject-id="${subjectId}"` : ""}>${list.length
      ? list.map((field, index) => `<div class="subject-quick-field-item" data-reorder-item data-reorder-index="${index}"><span>${htmlEscape(field)}</span><button class="row-icon-button delete-button" data-action="delete-template" data-scope="${scope}"${subjectId ? ` data-id="${subjectId}"` : ""} data-index="${index}" aria-label="删除模板${htmlEscape(field)}">${icon("trash")}</button><button class="row-icon-button drag-handle-button" type="button" data-reorder-handle aria-label="拖动调整模板${htmlEscape(field)}顺序" title="拖动调整顺序">${icon("grip")}</button></div>`).join("")
      : `<span class="quick-field-empty">${emptyText}</span>`}</div>`;
}

function renderQuickPhrases(list: string[]): string {
  return `
    <div class="subject-quick-field-list" data-reorder-list="quick-phrases">${list.length
      ? list.map((phrase, index) => `<div class="subject-quick-field-item" data-reorder-item data-reorder-index="${index}"><span>${htmlEscape(phrase)}</span><button class="row-icon-button delete-button" data-action="delete-quick-phrase" data-index="${index}" aria-label="删除快捷短语${htmlEscape(phrase)}">${icon("trash")}</button><button class="row-icon-button drag-handle-button" type="button" data-reorder-handle aria-label="拖动调整快捷短语${htmlEscape(phrase)}顺序" title="拖动调整顺序">${icon("grip")}</button></div>`).join("")
      : `<span class="quick-field-empty">还没有快捷短语</span>`}</div>`;
}

function renderTemplatesPage(model: SettingsViewModel): string {
  const subjects = model.settings.Pages.Subjects.items;
  const templates = model.settings.Pages.Templates;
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
    </section>
    <section class="template-section">
      <div class="template-section-heading"><h3>快捷短语</h3><p>显示在布置作业窗口右侧小键盘下方，点按即可填入作业内容。可自由添加或删除常用短语。</p></div>
      <div class="subject-setting-card template-card">
        <div class="subject-quick-field-editor">
          <form class="quick-field-add" data-quick-phrase-form>
            <input class="quick-field-input" maxlength="32" placeholder="添加快捷短语" aria-label="添加快捷短语">
            <button class="quick-field-add-button" type="submit" aria-label="添加快捷短语">${icon("add")}</button>
          </form>
          ${renderQuickPhrases(model.settings.Pages.QuickPhrases.items)}
        </div>
      </div>
    </section>`;
}

export function renderTagsPage(model: SettingsViewModel): string {
  const tags = model.settings.Pages.Tags.items;
  return `
    <div class="subjects-heading"><div><span class="page-eyebrow">HOMEWORK LABELS</span><h2>标签</h2><p>自定义作业标签的名称和颜色，标签会显示在每条作业下方。</p></div></div>
    <form class="tag-add-form" id="tag-add-form">
      <input class="tag-name-input" name="name" maxlength="24" placeholder="添加标签名称" aria-label="标签名称">
      <label class="tag-color-picker" title="选择标签颜色"><span>颜色</span><input type="color" name="color" value="${DEFAULT_TAG_COLOR}" aria-label="新标签颜色"></label>
      <button class="primary-button" type="submit">${icon("add")}<span>添加标签</span></button>
    </form>
    <div class="tag-settings-list" data-reorder-list="tags">
      ${tags.length
        ? tags.map((tag, index) => `<div class="tag-setting-row" data-tag-row="${tag.Id}" data-reorder-item data-reorder-index="${index}">
          <span class="tag-preview" style="--tag-color:${tag.Color};--tag-text-color:${getTagTextColor(tag.Color)}">${htmlEscape(tag.Name)}</span>
            <input class="tag-setting-name" data-tag-name="${tag.Id}" maxlength="24" value="${htmlEscape(tag.Name)}" aria-label="标签名称">
            <label class="tag-color-picker" title="修改${htmlEscape(tag.Name)}颜色"><span>颜色</span><input type="color" data-tag-color="${tag.Id}" value="${tag.Color}" aria-label="${htmlEscape(tag.Name)}颜色"></label>
            <button class="row-icon-button delete-button" data-action="delete-tag" data-id="${tag.Id}" aria-label="删除标签${htmlEscape(tag.Name)}">${icon("trash")}</button>
            <button class="row-icon-button drag-handle-button" type="button" data-reorder-handle aria-label="拖动调整标签${htmlEscape(tag.Name)}顺序" title="拖动调整顺序">${icon("grip")}</button>
          </div>`).join("")
        : `<div class="subjects-empty"><strong>还没有标签</strong><span>添加标签后，可在编辑作业时为每条作业单独标记。</span></div>`}
    </div>`;
}
