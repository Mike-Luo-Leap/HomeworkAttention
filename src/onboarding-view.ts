import { renderAppearancePage, renderSubjectDialog, renderSubjectsPage, renderTagsPage } from "./settings-view";
import type { SettingsViewModel } from "./settings-view";
import { htmlEscape, icon } from "./ui";

const APP_ICON_URL = new URL("./assets/app-icon.svg", import.meta.url).href;
const REPOSITORY_URL = "https://github.com/Mike-Luo-Leap/HomeworkAttention/";
const LICENSE_URL = `${REPOSITORY_URL}blob/main/LICENSE`;

export type OnboardingViewModel = SettingsViewModel & {
  step: number;
  licenseAccepted: boolean;
};

export function renderOnboardingView(root: HTMLElement, model: OnboardingViewModel): void {
  const content = model.step === 0
    ? renderWelcomePage(model)
    : model.step === 1
      ? renderBasicPage(model)
      : model.step === 2
        ? renderNumberedPage(2, renderAppearancePage(model))
        : model.step === 3
          ? renderSubjectsStep(model)
          : model.step === 4
            ? renderNumberedPage(4, renderTagsPage(model))
            : renderCompletePage();
  const canAdvance = model.step !== 0 || model.licenseAccepted;
  root.innerHTML = `
    <main class="onboarding-shell">
      <section class="onboarding-content">${content}</section>
      <nav class="onboarding-navigation" aria-label="引导步骤">
        <button class="onboarding-nav-button onboarding-previous" type="button" data-action="onboarding-previous" aria-label="上一步" ${model.step === 0 ? "disabled" : ""}>${arrowIcon(false)}</button>
        ${model.step < 5
          ? `<button class="onboarding-nav-button onboarding-next" type="button" data-action="onboarding-next" aria-label="下一步" ${canAdvance ? "" : "disabled"}>${arrowIcon(true)}</button>`
          : `<button class="onboarding-nav-button onboarding-finish" type="button" data-action="onboarding-finish" aria-label="完成引导">${icon("check")}</button>`}
      </nav>
      ${renderSubjectDialog(model.settings, model.subjectDialogOpen)}
      <div id="toast" class="toast settings-toast" role="status" aria-live="polite"></div>
    </main>`;
}

function renderWelcomePage(model: OnboardingViewModel): string {
  return `
    <header class="onboarding-brand">
      <img src="${APP_ICON_URL}" alt="" class="onboarding-app-icon">
      <h1>HomeworkAttention</h1>
    </header>
    <section class="onboarding-warning" role="note">
      <span class="onboarding-warning-icon" aria-hidden="true">!</span>
      <p>HomeworkAttention 是开源免费的软件，官方没有提供任何形式的付费支持服务，源代码仓库地址在
        <a href="${REPOSITORY_URL}" data-action="open-github">https://github.com/Mike-Luo-Leap/HomeworkAttention/</a>。
        如果您通过有偿协助等付费方式取得本应用，在遇到问题时请在与卖家约定的服务框架下，优先向卖家求助。如果卖家没有提供您预期的服务，请退款或通过其它形式积极维护您的合法权益。
      </p>
    </section>
    <label class="onboarding-license">
      <input type="checkbox" data-onboarding-license ${model.licenseAccepted ? "checked" : ""}>
      <span>我已阅读并同意 <a href="${LICENSE_URL}" data-action="open-license">GNU GPLv3 协议</a></span>
    </label>`;
}

function renderBasicPage(model: OnboardingViewModel): string {
  const basic = model.settings.Pages.Basic;
  return `
    <header class="onboarding-step-heading"><span>第 1 页 / 4</span><h2>基本</h2></header>
    <div class="settings-card toggle-card">
      <span class="setting-icon">${icon("quick")}</span>
      <div class="setting-copy"><strong>开机自启</strong><span>登录系统后自动启动作业板。</span></div>
      <button class="toggle-switch ${model.autostartEnabled ? "on" : ""}" type="button" role="switch" aria-checked="${model.autostartEnabled}" aria-label="开机自启" data-action="toggle-autostart" ${model.isDesktop ? "" : "disabled"}><span></span></button>
    </div>
    <label class="settings-card input-card">
      <span class="setting-icon">${icon("image")}</span>
      <span class="setting-copy"><strong>窗口标题</strong><span>在作业板窗口上显示的标题。</span></span>
      <input class="settings-inline-input" data-setting="windowTitle" maxlength="24" value="${htmlEscape(basic.windowTitle)}" aria-label="窗口标题">
    </label>`;
}

function renderSubjectsStep(model: OnboardingViewModel): string {
  return `
    <div class="onboarding-tip">您可以稍后在设置页面设置，并为每个学科配置作业模板。</div>
    <div class="onboarding-step-meta">第 3 页 / 4</div>
    ${renderSubjectsPage(model)}`;
}

function renderNumberedPage(page: number, content: string): string {
  return `<div class="onboarding-step-meta">第 ${page} 页 / 4</div>${content}`;
}

function renderCompletePage(): string {
  return `
    <section class="onboarding-complete">
      <img src="${APP_ICON_URL}" alt="" class="onboarding-app-icon">
      <h1>HomeworkAttention</h1>
      <p>感谢您已完成设置，点击下方勾号以结束向导。</p>
    </section>`;
}

function arrowIcon(forward: boolean): string {
  return forward
    ? '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12h14m-6-7 7 7-7 7"/></svg>'
    : '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M19 12H5m6 7-7-7 7-7"/></svg>';
}
