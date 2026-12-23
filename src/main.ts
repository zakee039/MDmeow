import { invoke } from "@tauri-apps/api/core";
import {
  availableMonitors,
  getCurrentWindow,
  LogicalSize,
  PhysicalPosition,
  primaryMonitor,
} from "@tauri-apps/api/window";
import { listen } from "@tauri-apps/api/event";
import { open, save, message } from "@tauri-apps/plugin-dialog";
import { openUrl } from "@tauri-apps/plugin-opener";

import { Editor } from "./editor";
import { CodeEditor } from "./code-editor";
import { TabBar, baseName, type Tab } from "./tabs";
import { isMarkdownPath, knownExtensions } from "./file-types";
import { installMikuCreamRendering } from "./miku-cream";
import { FindBar, type FindTarget } from "./find-bar";
import { SettingsPanel, type SettingKey } from "./settings-panel";
import { isListMarker, type ListMarker } from "./markdown-serializer";
import type { BlockActionId } from "./block-menu";
import { countTextUnits } from "./text-stats";
import {
  formatShortcut,
  matchesShortcut,
  withDefaultShortcuts,
  type ShortcutAction,
  type ShortcutSettings,
} from "./shortcuts";
import {
  t,
  setLang,
  onLangChange,
  applyStaticI18n,
  type LangPref,
} from "./i18n";

interface WindowState {
  width: number;
  height: number;
  x: number | null;
  y: number | null;
  maximized: boolean;
  geometry_version: number;
}

const DEFAULT_WINDOW_WIDTH = 640;
const DEFAULT_WINDOW_HEIGHT = 680;

interface Settings {
  /** UI language: "system" (OS locale) | "en" | "de" | "ja" | "zh-CN". */
  language: LangPref;
  spellcheck: boolean;
  /** Bullet-list marker written on save: "*", "-" or "+". */
  list_marker: ListMarker;
  /** Show the full file path (not just the name) in the editor header. */
  show_path: boolean;
  /** Reopen the previous session's tabs on startup. */
  open_last_session: boolean;
  /** Keep the tab bar visible even when only one file is open. */
  always_show_tabbar: boolean;
  editor_font: string;
  editor_font_size: number;
  source_font: string;
  source_font_size: number;
  code_alternate_rows: boolean;
  code_line_wrap: boolean;
  code_alternate_row_color: string;
  remember_window_position: boolean;
  file_associations: string[];
  accent: string;
  proxy_enabled: boolean;
  proxy_url: string;
  auto_check_updates: boolean;
  shortcuts: ShortcutSettings;
  open_with_prompt_dismissed: boolean;
  last_update_check: number;
  open_files: string[];
  active_tab: number;
  window: WindowState;
}

interface SettingsPayload {
  settings: Settings;
  portable: boolean;
  fallback: boolean;
  location: string;
  open_with: string | null;
  version: string;
}

interface OpenWithStatus {
  available: boolean;
  registered: boolean;
  managed_by_msi: boolean;
  can_modify: boolean;
  registered_extensions: string[];
}

interface VersionInfo {
  currentVersion: string;
  latestVersion: string;
  updateAvailable: boolean;
  mode: "portable" | "installed" | "unsupported";
  releaseUrl: string;
  notes: string;
  publishedAt: string | null;
  canDownload: boolean;
  assetName: string | null;
  assetSize: number | null;
}

interface PreparedVersion {
  version: string;
  mode: "portable" | "installed";
  path: string;
  alreadyDownloaded: boolean;
}

interface VersionTransferProgress {
  downloaded: number;
  total: number;
}

const win = getCurrentWindow();
const editorHost = document.getElementById("editor") as HTMLElement;
const sourceShell = document.getElementById("source-shell") as HTMLElement;
const sourceEl = document.getElementById("source") as HTMLElement;
const docLoadingEl = document.getElementById("doc-loading") as HTMLElement | null;
const docLoadingText = document.getElementById("doc-loading-text") as HTMLElement | null;
const textStatsEl = document.getElementById("text-stats") as HTMLElement;
const titleEl = document.getElementById("doc-title") as HTMLElement;
const titleInput = document.getElementById("doc-title-input") as HTMLInputElement;
const editor = new Editor(editorHost);
const codeEditor = new CodeEditor(sourceEl);
const tabBar = new TabBar(document.getElementById("tabs") as HTMLElement);
const findBar = new FindBar(editorHost);
const settingsPanel = new SettingsPanel(() => settings);

let settings: Settings;
let openWithStatus: OpenWithStatus = {
  available: false,
  registered: false,
  managed_by_msi: false,
  can_modify: false,
  registered_extensions: [],
};
let switching = false;
let mountedTab: Tab | undefined;
/** User-selected Markdown source view. Non-Markdown tabs always use Code mode. */
let sourceMode = false;
/** The view that is currently mounted/visible. Kept separate from active tab
 *  so tab switches can first snapshot the previous tab correctly. */
let codeViewVisible = false;
let persistTimer: number | undefined;

function shouldUseCodeView(tab: Tab | undefined = tabBar.active): boolean {
  return sourceMode || Boolean(tab && (!isMarkdownPath(tab.path) || tab.previewUnsafe));
}

function setViewVisibility(tab: Tab | undefined = tabBar.active): void {
  codeViewVisible = shouldUseCodeView(tab);
  editorHost.hidden = codeViewVisible;
  sourceShell.hidden = !codeViewVisible;
}

/** Current document text, from whichever view is active. */
function readView(): string {
  return codeViewVisible ? codeEditor.getText() : editor.getMarkdown();
}

/** Until mounting finishes, the tab's stored text is authoritative. */
function tabText(tab: Tab): string {
  return mountedTab === tab && tab.dirty ? readView() : tab.content;
}

let textStatsTotal = 0;
let textStatsTotalDirty = true;
let textStatsFrame: number | null = null;
let textStatsTimer: number | undefined;

let loadingSeq = 0;
let loadingShowTimer: number | undefined;
const activeLoadings = new Map<number, string>();
let viewLoadToken = 0;
let currentViewLoad: Promise<void> = Promise.resolve();
let resolvingExitPrompts = false;
let dirtySyncTimer: number | undefined;

function latestLoadingLabel(): string {
  let label = "";
  for (const value of activeLoadings.values()) label = value;
  return label;
}

function beginLoading(label: string, immediate = false): () => void {
  const id = ++loadingSeq;
  activeLoadings.set(id, label);
  const showNow = () => {
    if (!docLoadingEl || !docLoadingText || activeLoadings.size === 0) return;
    docLoadingText.textContent = latestLoadingLabel();
    docLoadingEl.hidden = false;
  };
  if (immediate || (docLoadingEl && !docLoadingEl.hidden)) {
    window.clearTimeout(loadingShowTimer);
    loadingShowTimer = undefined;
    showNow();
  } else if (loadingShowTimer === undefined) {
    loadingShowTimer = window.setTimeout(() => {
      loadingShowTimer = undefined;
      showNow();
    }, 70);
  }
  let finished = false;
  return () => {
    if (finished) return;
    finished = true;
    activeLoadings.delete(id);
    if (activeLoadings.size === 0) {
      window.clearTimeout(loadingShowTimer);
      loadingShowTimer = undefined;
      if (docLoadingEl) docLoadingEl.hidden = true;
    } else if (docLoadingEl && !docLoadingEl.hidden && docLoadingText) {
      docLoadingText.textContent = latestLoadingLabel();
    }
  };
}

function paintFrame(): Promise<void> {
  return new Promise((resolve) =>
    requestAnimationFrame(() => window.setTimeout(resolve, 0)),
  );
}

function shouldShowRenderLoading(md: string): boolean {
  if (docLoadingEl && !docLoadingEl.hidden) return true;
  if (md.length >= 6000) return true;
  const mathDelims = md.match(/\$\$/g)?.length ?? 0;
  if (mathDelims >= 12) return true;
  const fences = md.match(/^```/gm)?.length ?? 0;
  return fences >= 8;
}

function statsDocumentText(): string {
  return codeViewVisible ? codeEditor.getText() : editor.plainText();
}

function statsSelectionText(): string {
  return codeViewVisible ? codeEditor.selectionText() : editor.selectionText();
}

function updateTextStats(): void {
  textStatsFrame = null;
  if (!tabBar.active) {
    textStatsEl.hidden = true;
    return;
  }
  textStatsEl.hidden = false;

  if (textStatsTotalDirty) {
    textStatsTotal = countTextUnits(statsDocumentText());
    textStatsTotalDirty = false;
  }

  const selectedText = statsSelectionText();
  const hasSelection = selectedText.length > 0;
  const count = hasSelection ? countTextUnits(selectedText) : textStatsTotal;
  textStatsEl.dataset.selected = String(hasSelection);
  textStatsEl.textContent = t(hasSelection ? "stats.selected" : "stats.total", {
    count: count.toLocaleString(),
  });
}

function scheduleTextStats(recount = false, debounced = false): void {
  if (recount) textStatsTotalDirty = true;
  if (debounced) {
    window.clearTimeout(textStatsTimer);
    textStatsTimer = window.setTimeout(() => {
      textStatsTimer = undefined;
      if (textStatsFrame === null) {
        textStatsFrame = requestAnimationFrame(updateTextStats);
      }
    }, 150);
    return;
  }
  window.clearTimeout(textStatsTimer);
  textStatsTimer = undefined;
  if (textStatsFrame !== null) return;
  textStatsFrame = requestAnimationFrame(updateTextStats);
}

/** Load an existing document without ever adopting a lossy preview as source. */
async function writeView(
  md: string,
  scrollTop = 0,
  options?: { focusAfter?: boolean; promptWidgets?: boolean },
): Promise<void> {
  const token = ++viewLoadToken;
  const tab = tabBar.active;
  const focusAfter = !resolvingExitPrompts && Boolean(options?.focusAfter);
  const promptWidgets = !resolvingExitPrompts && options?.promptWidgets !== false;
  mountedTab = undefined;
  closeWidgetPrompt();
  window.clearTimeout(dirtySyncTimer);
  dirtySyncTimer = undefined;

  if (codeViewVisible) {
    const ready = codeEditor.setDocument(md, tab?.path ?? null, scrollTop);
    mountedTab = tab; // CodeMirror installs text before loading the language.
    switching = false;
    await ready;
    if (token !== viewLoadToken) return;
    scheduleTextStats(true);
    updateIntegrityWarning();
    if (focusAfter) codeEditor.focus();
    return;
  }

  const heavy = shouldShowRenderLoading(md);
  const endLoading = heavy
    ? beginLoading(
        t("loading.rendering", { name: baseName(tab?.path ?? null) }),
        true,
      )
    : null;
  switching = true;
  try {
    if (heavy) {
      await paintFrame();
      if (token !== viewLoadToken) return;
    }

    let safe = false;
    try {
      const applied = await editor.setContent(md, {
        isCancelled: () => token !== viewLoadToken,
        yieldBeforeMount: heavy,
        allowHtmlWidgets: tab?.htmlWidgetDecision === "allow",
      });
      if (!applied || token !== viewLoadToken) return;
      // The renderer may normalize harmless formatting, but it must not
      // change Markdown structure or discard unknown source content.
      // Local parse failures are represented by lossless inline placeholders.
      // The rest of the document remains in WYSIWYG mode.
      safe = true;
    } catch (error) {
      console.warn("Markdown preview conversion failed; original source kept.", error);
    }

    if (token !== viewLoadToken) return;

    if (!safe) {
      if (tab) tab.previewUnsafe = true;
      setViewVisibility(tab);
      const ready = codeEditor.setDocument(md, tab?.path ?? null, scrollTop);
      mountedTab = tab;
      switching = false;
      await ready;
      if (token !== viewLoadToken) return;
      scheduleTextStats(true);
      updateIntegrityWarning();
      if (focusAfter) codeEditor.focus();
      return;
    }

    mountedTab = tab;
    switching = false;
    editor.setSpellcheck(settings.spellcheck);
    scheduleTextStats(true);
    updateIntegrityWarning();
    const widgetSummary = editor.htmlWidgetSummary();
    const shouldPromptWidgets = Boolean(
      promptWidgets &&
      tab &&
      tab === tabBar.active &&
      widgetSummary.scriptedCount > 0 &&
      tab.htmlWidgetDecision === undefined,
    );
    if (shouldPromptWidgets && tab) {
      openWidgetPrompt(tab, {
        count: widgetSummary.scriptedCount,
        hasScript: true,
      });
    }
    requestAnimationFrame(() => {
      if (token !== viewLoadToken) return;
      editorHost.scrollTop = scrollTop;
      if (focusAfter && !shouldPromptWidgets) editor.focus();
      switching = false;
    });
  } finally {
    endLoading?.();
    if (token === viewLoadToken && codeViewVisible) {
      switching = false;
    }
  }
}

function viewScrollTop(): number {
  return codeViewVisible ? codeEditor.scrollTop : editorHost.scrollTop;
}

/** How far the visible view is scrolled, as a 0..1 fraction of its range.
 *  Used to carry the reading position across a source/preview toggle. */
function viewScrollFraction(): number {
  const range = codeViewVisible
    ? codeEditor.scrollHeight - codeEditor.clientHeight
    : editorHost.scrollHeight - editorHost.clientHeight;
  if (range <= 0) return 0;
  const scrollTop = codeViewVisible ? codeEditor.scrollTop : editorHost.scrollTop;
  return Math.min(1, Math.max(0, scrollTop / range));
}

/** Scroll the visible view to `frac` (0..1) of its range. The editor's height
 *  only settles after layout, so defer a frame there; the textarea is ready
 *  synchronously but must be set after `.focus()` (which scrolls its caret). */
function applyScrollFraction(frac: number): void {
  const run = () => {
    if (codeViewVisible) {
      const range = codeEditor.scrollHeight - codeEditor.clientHeight;
      codeEditor.scrollTop = range > 0 ? Math.round(frac * range) : 0;
    } else {
      const range = editorHost.scrollHeight - editorHost.clientHeight;
      editorHost.scrollTop = range > 0 ? Math.round(frac * range) : 0;
    }
  };
  requestAnimationFrame(run);
}

/** Push the appearance-related settings into CSS custom properties. */
function applyAppearance(): void {
  const s = document.documentElement.style;
  const setOrClear = (name: string, value: string) => {
    const v = (value ?? "").trim();
    if (v) s.setProperty(name, v);
    else s.removeProperty(name);
  };
  s.setProperty("--editor-font-size", `${settings.editor_font_size || 16}px`);
  s.setProperty("--source-font-size", `${settings.source_font_size || 15}px`);
  setOrClear("--editor-font", settings.editor_font);
  setOrClear("--source-font", settings.source_font);
  setOrClear("--accent", settings.accent);
  setOrClear("--code-alt-row-color", settings.code_alternate_row_color || "#FAFFFF");
}

/** Switch the UI language and refresh every visible string. */
function applyLanguage(pref: LangPref): void {
  setLang(pref); // fires the onLangChange handler below (no-op if unchanged)
}

// One place to re-render every translatable surface after a language change.
onLangChange(() => {
  applyStaticI18n();
  editor.retranslate();
  findBar.retranslate();
  settingsPanel.retranslate();
  tabBar.render();
  updateSourceButton();
  updateShortcutTitles();
  updateTitle();
  renderVersionInfo();
  scheduleTextStats();
});

function stem(path: string | null): string {
  return baseName(path).replace(/\.[^.]+$/, "") || "document";
}

function updateTitle(): void {
  const tab = tabBar.active;
  const mark = tab?.dirty ? "• " : "";
  const name = baseName(tab?.path ?? null);
  const shown = settings?.show_path && tab?.path ? tab.path : name;
  titleEl.textContent = mark + shown;
  titleEl.title = tab?.path ?? "";
  void win.setTitle(`${mark}${name} — MDmeow`);
}

function cancelTitleRename(): void {
  titleInput.hidden = true;
  titleEl.hidden = false;
  updateTitle();
}

async function commitTitleRename(): Promise<void> {
  const tab = tabBar.active;
  if (!tab?.path) {
    cancelTitleRename();
    return;
  }
  const currentName = baseName(tab.path);
  const newName = titleInput.value.trim();
  if (!newName || newName === currentName) {
    cancelTitleRename();
    return;
  }
  try {
    const nextPath = await invoke<string>("rename_document", {
      path: tab.path,
      newName,
    });
    const content = tabText(tab);
    tab.path = nextPath;
    if (tab === tabBar.active) {
      const top = mountedTab === tab ? viewScrollTop() : tab.scrollTop;
      tab.content = content;
      editor.setDocPath(nextPath);
      setViewVisibility(tab);
      await writeView(content, top);
    }
    tabBar.render();
    updateSourceButton();
    persistSoon();
  } catch (err) {
    await showAppMessage(t("dialog.renameError", { err: String(err) }), "error");
  } finally {
    cancelTitleRename();
  }
}

function beginTitleRename(): void {
  const tab = tabBar.active;
  if (!tab) return;
  if (!tab.path) {
    void saveAs();
    return;
  }
  const name = baseName(tab.path);
  titleInput.value = name;
  titleEl.hidden = true;
  titleInput.hidden = false;
  titleInput.focus();
  const dot = name.lastIndexOf(".");
  titleInput.setSelectionRange(0, dot > 0 ? dot : name.length);
}

function syncSessionSettings(preferredActiveTab?: Tab): void {
  const withPath = tabBar.tabs.filter((t) => t.path);
  settings.open_files = withPath.map((t) => t.path as string);
  const activePath = (preferredActiveTab ?? tabBar.active)?.path ?? null;
  const idx = activePath ? settings.open_files.indexOf(activePath) : -1;
  settings.active_tab = idx < 0 ? 0 : idx;
}

function persistSoon(): void {
  if (closing) return;
  syncSessionSettings();

  window.clearTimeout(persistTimer);
  persistTimer = window.setTimeout(() => {
    void invoke("save_settings", { settings });
  }, 800);
}

async function refreshOpenWithStatus(): Promise<OpenWithStatus> {
  openWithStatus = await invoke<OpenWithStatus>("get_open_with_status");
  settingsPanel.setOpenWithStatus(
    openWithStatus.available,
    openWithStatus.registered,
    openWithStatus.managed_by_msi,
    openWithStatus.can_modify,
  );
  settingsPanel.setAssociationStatus(
    openWithStatus.available,
    openWithStatus.registered_extensions,
  );
  return openWithStatus;
}

async function registerFileAssociations(extensions: string[]): Promise<void> {
  try {
    openWithStatus = await invoke<OpenWithStatus>("register_file_associations", {
      extensions,
    });
    settingsPanel.setOpenWithStatus(
      openWithStatus.available,
      openWithStatus.registered,
      openWithStatus.managed_by_msi,
      openWithStatus.can_modify,
    );
    settingsPanel.setAssociationStatus(
      openWithStatus.available,
      openWithStatus.registered_extensions,
    );
  } catch (err) {
    await showAppMessage(t("dialog.openWithError", { err: String(err) }), "error");
    throw err;
  }
}

async function setOpenWithRegistration(register: boolean): Promise<void> {
  try {
    openWithStatus = await invoke<OpenWithStatus>(
      register ? "register_open_with" : "unregister_open_with",
    );
    settingsPanel.setOpenWithStatus(
      openWithStatus.available,
      openWithStatus.registered,
      openWithStatus.managed_by_msi,
      openWithStatus.can_modify,
    );
    settingsPanel.setAssociationStatus(
      openWithStatus.available,
      openWithStatus.registered_extensions,
    );
    settings.open_with_prompt_dismissed = register ? false : true;
    persistSoon();
  } catch (err) {
    await showAppMessage(t("dialog.openWithError", { err: String(err) }), "error");
  }
}

async function initializeOpenWithIntegration(): Promise<void> {
  const status = await refreshOpenWithStatus();
  if (
    !status.available ||
    status.registered ||
    !status.can_modify ||
    settings.open_with_prompt_dismissed
  ) {
    return;
  }

  const register = await showAppDialog<boolean>({
    title: t("dialog.noticeTitle"),
    message: t("dialog.openWithPrompt"),
    buttons: [
      { label: t("dialog.register"), value: true },
      { label: t("dialog.notNow"), value: false },
    ],
    cancelValue: false,
  });
  if (register) {
    await setOpenWithRegistration(true);
  } else {
    settings.open_with_prompt_dismissed = true;
    persistSoon();
  }
}

/** A failed round-trip must never replace the bytes read from disk. */
function updateIntegrityWarning(): void {
  const banner = document.getElementById("integrity-warning");
  if (!banner) return;
  const blocked = Boolean(tabBar.active?.previewUnsafe);
  banner.hidden = !blocked;
  if (blocked) banner.textContent = t("dialog.markdownSourceProtected");
}

function syncActiveDirtyNow(): void {
  window.clearTimeout(dirtySyncTimer);
  dirtySyncTimer = undefined;
  const tab = tabBar.active;
  if (!tab || mountedTab !== tab) return;
  tab.content = readView();
  tab.dirty = tab.content !== tab.saved;
  tabBar.refreshDirty();
  updateTitle();
}

function markDirtyFromView(immediate = false): void {
  const tab = tabBar.active;
  if (!tab) return;
  if (immediate || codeViewVisible) {
    syncActiveDirtyNow();
    return;
  }
  // Avoid serializing large ProseMirror documents on every keystroke; mark
  // dirty immediately and reconcile against `tab.saved` after typing pauses.
  if (!tab.dirty) {
    tab.dirty = true;
    tabBar.refreshDirty();
    updateTitle();
  }
  window.clearTimeout(dirtySyncTimer);
  dirtySyncTimer = window.setTimeout(() => {
    dirtySyncTimer = undefined;
    if (switching || codeViewVisible || tab !== tabBar.active) return;
    syncActiveDirtyNow();
  }, 300);
}

// --- tab wiring -------------------------------------------------------------

tabBar.onStructureChange = () => persistSoon();

tabBar.onActivate = (next: Tab, prev: Tab | null) => {
  window.clearTimeout(dirtySyncTimer);
  dirtySyncTimer = undefined;
  if (prev && prev === mountedTab) {
    prev.content = tabText(prev);
    prev.dirty = prev.content !== prev.saved;
    prev.scrollTop = viewScrollTop();
  }
  editor.setDocPath(next.path);
  setViewVisibility(next);
  editor.setSpellcheck(settings.spellcheck);
  codeEditor.setAlternateRows(settings.code_alternate_rows);
  codeEditor.setLineWrap(settings.code_line_wrap);
  updateTitle();
  updateSourceButton();
  currentViewLoad = writeView(next.content, next.scrollTop, {
    focusAfter: !resolvingExitPrompts,
    promptWidgets: !resolvingExitPrompts,
  });
  persistSoon();
};

tabBar.onCloseRequest = async (tab: Tab) => {
  if (closing || !tabBar.tabs.some((x) => x.id === tab.id)) return;
  if (tab === tabBar.active && dirtySyncTimer !== undefined) {
    syncActiveDirtyNow();
  }
  if (tab.dirty) {
    const choice = await askSaveBeforeClose(tab);
    if (choice === "cancel") return;
    if (choice === "save") {
      const saved = await saveTabOrAs(tab);
      if (!saved) return;
    }
  }
  if (closing || !tabBar.tabs.some((x) => x.id === tab.id)) return;
  tabBar.remove(tab.id);
  persistSoon();
};

editor.onChange = () => {
  if (switching || codeViewVisible || mountedTab !== tabBar.active) return;
  markDirtyFromView(false);
  scheduleTextStats(true, true);
};
editor.onSelectionChange = () => {
  if (!codeViewVisible) scheduleTextStats();
};
editor.onOpenLocalLink = (href) => {
  void openLocalLink(href);
};

codeEditor.onChange = () => {
  if (!codeViewVisible || mountedTab !== tabBar.active) return;
  markDirtyFromView(true);
  scheduleTextStats(true, true);
};
codeEditor.onSelectionChange = () => {
  if (codeViewVisible) scheduleTextStats();
};

/** Rebuilding a preview for settings must not turn normalization into a user edit. */
function reloadPreviewSafely(): void {
  const tab = tabBar.active;
  if (codeViewVisible || !tab) return;
  tab.content = tabText(tab);
  void writeView(tab.content, mountedTab === tab ? viewScrollTop() : tab.scrollTop);
}

function applyProxySettings(reloadEditor: boolean): void {
  editor.setProxyConfig(settings.proxy_enabled, settings.proxy_url);
  if (reloadEditor) reloadPreviewSafely();
}

// The settings GUI reports each change here; we own the object + the save.
settingsPanel.onChange = (key: SettingKey, value) => {
  (settings as unknown as Record<string, unknown>)[key] = value;
  switch (key) {
    case "language":
      applyLanguage(value as LangPref);
      break;
    case "spellcheck":
      editor.setSpellcheck(settings.spellcheck);
      break;
    case "show_path":
      updateTitle();
      break;
    case "always_show_tabbar":
      tabBar.setAlwaysShow(settings.always_show_tabbar);
      break;
    case "list_marker":
      if (isListMarker(settings.list_marker)) {
        editor.setListMarker(settings.list_marker);
        reloadPreviewSafely();
      }
      break;
    case "editor_font":
    case "editor_font_size":
    case "source_font":
    case "source_font_size":
    case "accent":
    case "code_alternate_row_color":
      applyAppearance();
      break;
    case "code_alternate_rows":
      codeEditor.setAlternateRows(settings.code_alternate_rows);
      break;
    case "code_line_wrap":
      codeEditor.setLineWrap(settings.code_line_wrap);
      break;
    case "proxy_enabled":
    case "proxy_url":
      applyProxySettings(true);
      break;
    // open_last_session: no immediate effect
  }
  persistSoon();
};
settingsPanel.onShortcutChange = (action, value) => {
  settings.shortcuts[action] = value;
  updateShortcutTitles();
  settingsPanel.refresh();
  persistSoon();
};
settingsPanel.onOpenWithToggle = async () => {
  if (!openWithStatus.can_modify) return;
  await setOpenWithRegistration(!openWithStatus.registered);
};
settingsPanel.onRegisterAssociations = async (extensions) => {
  settings.file_associations = [...extensions];
  persistSoon();
  await registerFileAssociations(extensions);
};
settingsPanel.onSetDefaultAssociations = async (extensions) => {
  settings.file_associations = [...extensions];
  persistSoon();
  await registerFileAssociations(extensions);
  await openUrl("ms-settings:defaultapps?registeredAppUser=MDmeow");
};
settingsPanel.onCheckUpdates = async () => {
  await checkVersion(false);
  if (!versionInfo) return t("update.failed", { err: "" }).trim();
  return versionInfo.updateAvailable
    ? t("update.available", { version: versionInfo.latestVersion })
    : t("update.latest");
};
settingsPanel.onProxyTest = async (proxyUrl) => {
  await invoke("test_proxy", { proxyUrl });
};
settingsPanel.onClose = () => (codeViewVisible ? codeEditor : editor).focus();

// --- file operations -------------------------------------------------------

function newTab(): void {
  tabBar.add(null, "");
}

async function openPath(path: string): Promise<void> {
  const existing = tabBar.findByPath(path);
  if (existing) {
    tabBar.activate(existing.id);
    return;
  }

  const endOpening = beginLoading(
    t("loading.opening", { name: baseName(path) }),
    false,
  );
  try {
    let text: string;
    try {
      text = await invoke<string>("read_document", { path });
    } catch (e) {
      endOpening();
      await showAppMessage(String(e), "error");
      return;
    }

    const cur = tabBar.active;
    if (cur && !cur.path && !cur.dirty && cur.content === "") {
      cur.path = path;
      cur.saved = text;
      cur.content = text;
      cur.dirty = false;
      cur.previewUnsafe = false;
      cur.htmlWidgetDecision = undefined;
      editor.setDocPath(path);
      setViewVisibility(cur);
      tabBar.render();
      updateSourceButton();
      updateTitle();
      await writeView(text, 0, { focusAfter: true });
    } else {
      tabBar.add(path, text); // triggers onActivate -> writeView
    }

    persistSoon();
  } finally {
    endOpening();
  }
}

interface ResolvedDocumentLink {
  path: string;
  fragment: string | null;
  exists: boolean;
  is_markdown: boolean;
  can_open_externally: boolean;
}

async function openLocalLink(href: string): Promise<void> {
  const docPath = tabBar.active?.path ?? null;
  let resolved: ResolvedDocumentLink;
  try {
    resolved = await invoke<ResolvedDocumentLink>("resolve_document_link", {
      docPath,
      href,
    });
  } catch (e) {
    if (!docPath) {
      await showAppMessage(t("dialog.linkUnsaved"), "info");
    } else {
      await showAppMessage(String(e), "error");
    }
    return;
  }

  if (!resolved.exists) {
    await showAppMessage(t("dialog.linkNotFound", { path: resolved.path }), "error");
    return;
  }

  if (resolved.is_markdown) {
    await openPath(resolved.path);
    if (resolved.fragment && !codeViewVisible) {
      const frag = resolved.fragment;
      window.setTimeout(() => {
        editor.scrollToAnchor(frag);
      }, 120);
    }
    return;
  }

  if (!resolved.can_open_externally) {
    await showAppMessage(t("dialog.linkBlocked", { path: resolved.path }), "info");
    return;
  }

  try {
    await invoke("open_local_document_link", { docPath, href });
  } catch (e) {
    await showAppMessage(String(e), "error");
  }
}

async function openDialog(): Promise<void> {
  const picked = await open({
    multiple: false,
    directory: false,
    filters: [
      { name: "Documents / Code", extensions: knownExtensions() },
      { name: "All files", extensions: ["*"] },
    ],
  });
  if (typeof picked === "string") await openPath(picked);
}

async function wireFileDrop(): Promise<void> {
  await win.onDragDropEvent((event) => {
    const payload = event.payload;
    if (payload.type === "enter" || payload.type === "over") {
      document.body.classList.add("mdmeow-file-drag");
      return;
    }

    document.body.classList.remove("mdmeow-file-drag");
    if (payload.type !== "drop") return;

    const paths = payload.paths;
    if (paths.length === 0) return;
    void (async () => {
      for (const path of paths) await openPath(path);
      try {
        await win.unminimize();
        await win.setFocus();
      } catch {
        /* not critical */
      }
    })();
  });
}

// Order writes per tab so an older save cannot overwrite a newer one.
const pendingSaves = new WeakMap<Tab, Promise<boolean>>();

function saveTab(tab: Tab, destination?: string): Promise<boolean> {
  const write = async (): Promise<boolean> => {
    const path = destination ?? tab.path;
    if (!path) return false;
    if (!destination && !tab.dirty) return true;
    const md = tabText(tab);
    const preserveSource = !tab.dirty || mountedTab !== tab || codeViewVisible ||
      editor.protectedFragmentCount > 0;
    try {
      await invoke<string>("write_document", { path, contents: md, preserveSource });
    } catch (error) {
      await showAppMessage(String(error), "error");
      return false;
    }

    // The user may have edited or switched tabs while the write was in flight.
    const current = tabText(tab);
    const pathChanged = destination !== undefined && path !== tab.path;
    tab.content = current;
    tab.saved = md;
    tab.dirty = current !== md;
    if (destination) tab.path = path;
    if (pathChanged && tab === tabBar.active) {
      const top = mountedTab === tab ? viewScrollTop() : tab.scrollTop;
      editor.setDocPath(path);
      setViewVisibility(tab);
      await writeView(current, top);
    }
    if (pathChanged) tabBar.render();
    else tabBar.refreshDirty();
    updateSourceButton();
    updateTitle();
    persistSoon();
    return true;
  };
  const previous = pendingSaves.get(tab);
  const pending = previous ? previous.then(write, write) : write();
  pendingSaves.set(tab, pending);
  return pending.finally(() => {
    if (pendingSaves.get(tab) === pending) pendingSaves.delete(tab);
  });
}

async function saveAsTab(tab: Tab): Promise<boolean> {
  const dest = await save({
    defaultPath: tab.path ?? `${stem(tab.path)}.md`,
    filters: [{ name: "Documents / Code", extensions: knownExtensions() }],
  });
  return dest && tabBar.tabs.includes(tab) ? saveTab(tab, dest) : false;
}

async function saveTabOrAs(tab: Tab): Promise<boolean> {
  return tab.path ? saveTab(tab) : saveAsTab(tab);
}

async function saveDoc(): Promise<boolean> {
  const tab = tabBar.active;
  if (!tab) return false;
  return saveTabOrAs(tab);
}

async function saveAs(): Promise<boolean> {
  const tab = tabBar.active;
  return tab ? saveAsTab(tab) : false;
}

async function closeActiveTab(): Promise<void> {
  const tab = tabBar.active;
  if (tab) await tabBar.onCloseRequest(tab);
}

// --- export ---------------------------------------------------------------

async function exportHtml(): Promise<void> {
  const tab = tabBar.active;
  const dest = await save({
    defaultPath: `${stem(tab?.path ?? null)}.html`,
    filters: [{ name: "HTML", extensions: ["html"] }],
  });
  if (!dest) return;
  try {
    const html = await invoke<string>("render_html", {
      markdown: tab ? tabText(tab) : "",
      title: stem(tab?.path ?? null),
      docPath: tab?.path ?? null,
    });
    await invoke("write_document", { path: dest, contents: html });
    await showAppMessage(t("dialog.htmlExported"), "info");
  } catch (e) {
    await showAppMessage(String(e), "error");
  }
}

let dismissPrintFrame: (() => void) | undefined;

async function exportPdf(): Promise<void> {
  const tab = tabBar.active;
  try {
    const html = await invoke<string>("render_html", {
      markdown: tab ? tabText(tab) : "",
      title: stem(tab?.path ?? null),
      docPath: tab?.path ?? null,
      forPrint: true,
    });
    dismissPrintFrame?.();
    const frame = document.createElement("iframe");
    frame.setAttribute("sandbox", "allow-scripts allow-modals");
    frame.setAttribute("aria-hidden", "true");
    frame.style.cssText = "position:fixed;left:-200vw;top:0;width:100vw;height:100vh;border:0;";
    const finished = (event: MessageEvent) => {
      if (event.source !== frame.contentWindow || event.data !== "mdmeow:printed") return;
      dismissPrintFrame?.();
    };
    dismissPrintFrame = () => {
      window.removeEventListener("message", finished);
      frame.remove();
      dismissPrintFrame = undefined;
    };
    window.addEventListener("message", finished);
    frame.srcdoc = html;
    document.body.appendChild(frame);
  } catch (error) {
    await showAppMessage(String(error), "error");
  }
}

// --- source view --------------------------------------------------------

const ICON_TO_SOURCE =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M16 18l6-6-6-6"/><path d="M8 6l-6 6 6 6"/></svg>';
const ICON_TO_WYSIWYG =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M1 12s4-7 11-7 11 7 11 7-4 7-11 7-11-7-11-7z"/><circle cx="12" cy="12" r="3"/></svg>';

function updateSourceButton(): void {
  const btn = document.getElementById("btn-source") as HTMLButtonElement | null;
  if (!btn) return;
  const markdown = isMarkdownPath(tabBar.active?.path ?? null);
  btn.disabled = !markdown;
  btn.innerHTML = markdown && codeViewVisible ? ICON_TO_WYSIWYG : ICON_TO_SOURCE;
  const label = markdown
    ? codeViewVisible
      ? t("toolbar.sourceBack.title")
      : t("toolbar.source.title")
    : t("toolbar.source.codeMode");
  const shortcut = settings?.shortcuts?.toggle_source;
  btn.setAttribute(
    "title",
    markdown && shortcut ? `${label} (${formatShortcut(shortcut)})` : label,
  );
}

function updateShortcutTitles(): void {
  if (!settings?.shortcuts) return;
  editor.setHighlightShortcut(settings.shortcuts.highlight);
  const openBtn = document.getElementById("btn-open");
  if (openBtn) {
    openBtn.title = `${t("menu.new")} / ${t("menu.open")} (${formatShortcut(
      settings.shortcuts.new_tab,
    )}, ${formatShortcut(settings.shortcuts.open)})`;
  }
  const saveBtn = document.getElementById("btn-save");
  if (saveBtn) {
    saveBtn.title = `${t("toolbar.save.aria")} (${formatShortcut(settings.shortcuts.save)})`;
  }
  const saveAsBtn = document.getElementById("btn-save-as");
  if (saveAsBtn) {
    saveAsBtn.title = `${t("toolbar.saveAs.aria")} (${formatShortcut(settings.shortcuts.save_as)})`;
  }
  const exportBtn = document.getElementById("btn-export");
  if (exportBtn) {
    exportBtn.title = t("toolbar.export.title");
  }
  const settingsBtn = document.getElementById("btn-settings");
  if (settingsBtn) {
    settingsBtn.title = `${t("toolbar.settings.aria")} (${formatShortcut(
      settings.shortcuts.settings,
    )})`;
  }
  updateSourceButton();
}

let sourceSwitchBusy = false;

async function toggleSource(): Promise<void> {
  if (dirtySyncTimer !== undefined) syncActiveDirtyNow();
  const tab = tabBar.active;
  if (sourceSwitchBusy || !tab || !isMarkdownPath(tab.path)) return;

  findBar.close();
  // Capture the outgoing caret before hiding the editor: coordinates and
  // selection anchors cannot be recovered once its DOM is display:none.
  const hint = codeViewVisible ? codeEditor.cursorAnchor() : editor.cursorAnchor();
  const frac = viewScrollFraction();
  const md = tabText(tab);
  tab.content = md;
  const toCode = !codeViewVisible;

  sourceSwitchBusy = true;
  try {
    sourceMode = toCode;
    if (!toCode) tab.previewUnsafe = false;
    setViewVisibility(tab);

    await writeView(md);
    if (tab !== tabBar.active) return;
    tab.dirty = tab.content !== tab.saved;
    tabBar.refreshDirty();
    updateSourceButton();
    updateTitle();
    scheduleTextStats(true);

    // Let both CodeMirror and Crepe finish their layout/reset frame first.
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    if (tab !== tabBar.active || codeViewVisible !== toCode) return;
    (toCode ? codeEditor : editor).focus();

    // First try to return to the same text/caret. For opaque Markdown blocks
    // or text that changed during conversion, preserve the reading position.
    const restored = hint && (toCode
      ? codeEditor.restoreCursor(hint)
      : editor.restoreCursor(hint));
    if (!restored) applyScrollFraction(frac);
  } finally {
    sourceSwitchBusy = false;
  }
}

// --- find / replace -----------------------------------------------------

const editorFindTarget: FindTarget = {
  selectionText: () => editor.selectionText(),
  setQuery: (q, cs) => editor.findSet(q, cs),
  step: (dir) => editor.findStep(dir),
  replace: (r) => editor.findReplace(r),
  replaceAll: (r) => editor.findReplaceAll(r),
  clear: () => editor.findClear(),
  focusView: () => editor.focus(),
};

const sourceFindTarget: FindTarget = {
  selectionText: () => codeEditor.selectionText(),
  setQuery: (q, cs) => codeEditor.findSet(q, cs),
  step: (dir) => codeEditor.findStep(dir),
  replace: (r) => codeEditor.findReplace(r),
  replaceAll: (r) => codeEditor.findReplaceAll(r),
  clear: () => codeEditor.findClear(),
  focusView: () => codeEditor.focus(),
};

function openFind(withReplace: boolean): void {
  findBar.bind(() => (codeViewVisible ? sourceFindTarget : editorFindTarget));
  findBar.open(withReplace);
}

// --- HTML widget confirmation modal -------------------------------------

const widgetPromptEl = document.getElementById("widget-prompt") as HTMLElement;
const widgetPromptMessageEl = document.getElementById("widget-prompt-message") as HTMLElement;
const widgetPromptShowBtn = document.getElementById("widget-prompt-show") as HTMLButtonElement;
const widgetPromptHideBtn = document.getElementById("widget-prompt-hide") as HTMLButtonElement;
const widgetPromptCloseBtn = document.getElementById("widget-prompt-close") as HTMLButtonElement;

let widgetPromptTarget: { tab: Tab; count: number; hasScript: boolean } | null = null;

function renderWidgetPromptMessage(): void {
  if (!widgetPromptTarget) return;
  const key = widgetPromptTarget.hasScript
    ? "widget.prompt.message"
    : "widget.prompt.messageNoScript";
  widgetPromptMessageEl.textContent = t(key, {
    name: baseName(widgetPromptTarget.tab.path),
    count: widgetPromptTarget.count,
  });
}

function openWidgetPrompt(
  tab: Tab,
  summary: { count: number; hasScript: boolean },
): void {
  widgetPromptTarget = { tab, count: summary.count, hasScript: summary.hasScript };
  renderWidgetPromptMessage();
  widgetPromptEl.hidden = false;
  requestAnimationFrame(() => {
    if (!widgetPromptEl.hidden) widgetPromptShowBtn.focus();
  });
}

function closeWidgetPrompt(): void {
  widgetPromptTarget = null;
  widgetPromptEl.hidden = true;
}

function dismissWidgetPromptAsHide(): void {
  const target = widgetPromptTarget;
  closeWidgetPrompt();
  if (!target || target.tab !== tabBar.active) return;
  target.tab.htmlWidgetDecision = "deny";
  if (!codeViewVisible) {
    editor.setHtmlWidgetsAllowed(false);
    editor.focus();
  }
}

function wireWidgetPrompt(): void {
  widgetPromptShowBtn.addEventListener("click", () => {
    const target = widgetPromptTarget;
    closeWidgetPrompt();
    if (!target || target.tab !== tabBar.active) return;
    target.tab.htmlWidgetDecision = "allow";
    if (!codeViewVisible) {
      editor.setHtmlWidgetsAllowed(true);
      editor.focus();
    }
  });
  widgetPromptHideBtn.addEventListener("click", () => {
    dismissWidgetPromptAsHide();
  });
  widgetPromptCloseBtn.addEventListener("click", () => {
    const target = widgetPromptTarget;
    closeWidgetPrompt();
    if (!target) return;
    void tabBar.onCloseRequest(target.tab);
  });
  onLangChange(() => {
    if (!widgetPromptEl.hidden) renderWidgetPromptMessage();
  });
}

// --- Shared in-app modal dialog -----------------------------------------

type SavePromptChoice = "save" | "discard" | "cancel";
type ExitSavePromptChoice =
  | "save"
  | "discard"
  | "save_all"
  | "discard_all"
  | "cancel";

interface AppDialogButton<T> {
  label: string;
  value: T;
  autoFocus?: boolean;
}

interface AppDialogSection<T> {
  label?: string;
  file?: string;
  fileTitle?: string;
  buttons: AppDialogButton<T>[];
}

interface AppDialogOptions<T> {
  title: string;
  message?: string;
  note?: string;
  sections?: AppDialogSection<T>[];
  buttons: AppDialogButton<T>[];
  cancelValue: T;
  restoreEditorFocusOnCancel?: boolean;
}

const appDialogEl = document.getElementById("app-dialog") as HTMLElement;
const appDialogTitleEl = document.getElementById("app-dialog-title") as HTMLElement;
const appDialogMessageEl = document.getElementById("app-dialog-message") as HTMLElement;
const appDialogNoteEl = document.getElementById("app-dialog-note") as HTMLElement;
const appDialogSectionsEl = document.getElementById("app-dialog-sections") as HTMLElement;
const appDialogActionsEl = document.getElementById("app-dialog-actions") as HTMLElement;

let appDialogPending: {
  cancel: () => void;
} | null = null;

function showAppDialog<T>(options: AppDialogOptions<T>): Promise<T> {
  if (appDialogPending) {
    appDialogPending.cancel();
  }
  return new Promise<T>((resolve) => {
    let settled = false;
    const finish = (value: T, isCancel = false) => {
      if (settled) return;
      settled = true;
      appDialogPending = null;
      appDialogEl.hidden = true;
      appDialogSectionsEl.hidden = true;
      appDialogSectionsEl.replaceChildren();
      appDialogNoteEl.hidden = true;
      appDialogNoteEl.textContent = "";
      appDialogActionsEl.classList.remove("mdmeow-modal-actions-separated");
      appDialogActionsEl.replaceChildren();
      resolve(value);
      if (isCancel && options.restoreEditorFocusOnCancel) {
        (codeViewVisible ? codeEditor : editor).focus();
      }
    };

    appDialogPending = {
      cancel: () => finish(options.cancelValue, true),
    };

    appDialogTitleEl.textContent = options.title;
    const messageText = options.message ?? "";
    appDialogMessageEl.textContent = messageText;
    appDialogMessageEl.hidden = messageText.length === 0;

    const noteText = options.note ?? "";
    appDialogNoteEl.textContent = noteText;
    appDialogNoteEl.hidden = noteText.length === 0;

    appDialogSectionsEl.replaceChildren();
    appDialogActionsEl.replaceChildren();

    let firstBtn: HTMLButtonElement | null = null;
    let preferredBtn: HTMLButtonElement | null = null;
    const makeButton = (item: AppDialogButton<T>): HTMLButtonElement => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "mdmeow-modal-btn";
      btn.textContent = item.label;
      btn.addEventListener("click", () => finish(item.value, item.value === options.cancelValue));
      if (!firstBtn) firstBtn = btn;
      if (item.autoFocus && !preferredBtn) preferredBtn = btn;
      return btn;
    };

    const hasSections = Boolean(options.sections && options.sections.length > 0);
    appDialogSectionsEl.hidden = !hasSections;
    appDialogActionsEl.classList.toggle("mdmeow-modal-actions-separated", hasSections);

    if (options.sections) {
      for (const section of options.sections) {
        const box = document.createElement("div");
        box.className = "mdmeow-modal-section";

        if (section.label) {
          const labelEl = document.createElement("p");
          labelEl.className = "mdmeow-modal-section-label";
          labelEl.textContent = section.label;
          box.appendChild(labelEl);
        }

        if (section.file) {
          const fileEl = document.createElement("p");
          fileEl.className = "mdmeow-modal-section-file";
          fileEl.textContent = section.file;
          if (section.fileTitle) fileEl.title = section.fileTitle;
          box.appendChild(fileEl);
        }

        const actionsEl = document.createElement("div");
        actionsEl.className = "mdmeow-modal-section-actions";
        for (const item of section.buttons) {
          actionsEl.appendChild(makeButton(item));
        }
        box.appendChild(actionsEl);
        appDialogSectionsEl.appendChild(box);
      }
    }

    for (const item of options.buttons) {
      appDialogActionsEl.appendChild(makeButton(item));
    }

    appDialogEl.hidden = false;
    requestAnimationFrame(() => {
      if (!appDialogEl.hidden) (preferredBtn ?? firstBtn)?.focus();
    });
  });
}

function showAppMessage(text: string, kind: "info" | "error" = "info"): Promise<void> {
  return showAppDialog<void>({
    title: kind === "error" ? t("dialog.errorTitle") : t("dialog.noticeTitle"),
    message: text,
    buttons: [{ label: t("dialog.ok"), value: undefined }],
    cancelValue: undefined,
  });
}

function askSaveBeforeClose(tab: Tab): Promise<SavePromptChoice> {
  return showAppDialog<SavePromptChoice>({
    title: t("savePrompt.title"),
    message: t("savePrompt.message", { name: baseName(tab.path) }),
    buttons: [
      { label: t("savePrompt.save"), value: "save", autoFocus: true },
      { label: t("savePrompt.discard"), value: "discard" },
      { label: t("savePrompt.cancel"), value: "cancel" },
    ],
    cancelValue: "cancel",
    restoreEditorFocusOnCancel: true,
  });
}

function askSaveBeforeExit(
  tab: Tab,
  remainingCount: number,
  note?: string,
): Promise<ExitSavePromptChoice> {
  const docName = baseName(tab.path);
  if (remainingCount <= 1) {
    return showAppDialog<ExitSavePromptChoice>({
      title: t("savePrompt.title"),
      message: t("savePrompt.message", { name: docName }),
      note,
      buttons: [
        { label: t("savePrompt.save"), value: "save", autoFocus: true },
        { label: t("savePrompt.discard"), value: "discard" },
        { label: t("savePrompt.cancel"), value: "cancel" },
      ],
      cancelValue: "cancel",
      restoreEditorFocusOnCancel: true,
    });
  }

  return showAppDialog<ExitSavePromptChoice>({
    title: t("savePrompt.remainingTitle", { count: remainingCount }),
    note,
    sections: [
      {
        buttons: [
          { label: t("savePrompt.saveAll"), value: "save_all" },
          { label: t("savePrompt.discardAll"), value: "discard_all" },
        ],
      },
      {
        label: t("savePrompt.currentDoc"),
        file: docName,
        fileTitle: tab.path ?? undefined,
        buttons: [
          { label: t("savePrompt.save"), value: "save", autoFocus: true },
          { label: t("savePrompt.discard"), value: "discard" },
        ],
      },
    ],
    buttons: [{ label: t("savePrompt.cancel"), value: "cancel" }],
    cancelValue: "cancel",
    restoreEditorFocusOnCancel: true,
  });
}

async function activateTabForExitPrompt(tab: Tab): Promise<void> {
  if (tabBar.active !== tab) {
    tabBar.activate(tab.id);
  }
  await currentViewLoad;
  await paintFrame();
}

async function resolveDirtyTabsBeforeExit(note?: string): Promise<boolean> {
  if (dirtySyncTimer !== undefined) syncActiveDirtyNow();
  const allDirty = tabBar.tabs.filter((tab) => tab.dirty);
  if (allDirty.length === 0) return true;

  // Prefer the active tab if it is dirty, then traverse the rest left-to-right.
  const activeTab = tabBar.active;
  const remaining: Tab[] =
    activeTab && activeTab.dirty
      ? [activeTab, ...allDirty.filter((tab) => tab !== activeTab)]
      : [...allDirty];

  // Clear overlays so the user can inspect each unsaved document behind the dialog.
  if (settingsPanel.isOpen) settingsPanel.close();
  if (!aboutEl.hidden) closeAbout();
  if (!mikuEasterEl.hidden) closeMikuEaster();
  closeOpenMenu();
  closeExportMenu();
  closeWidgetPrompt();

  resolvingExitPrompts = true;
  let restoreFocus = false;
  try {
    while (remaining.length > 0) {
      const tab = remaining[0];
      if (!tabBar.tabs.includes(tab) || !tab.dirty) {
        remaining.shift();
        continue;
      }

      await activateTabForExitPrompt(tab);
      const choice = await askSaveBeforeExit(tab, remaining.length, note);

      if (choice === "cancel") {
        return false;
      }

      if (choice === "discard_all") {
        return true;
      }

      if (choice === "save_all") {
        for (const pending of remaining) {
          if (!tabBar.tabs.includes(pending) || !pending.dirty) continue;
          if (!pending.path) {
            await activateTabForExitPrompt(pending);
          }
          const saved = await saveTabOrAs(pending);
          if (!saved) {
            await activateTabForExitPrompt(pending);
            restoreFocus = true;
            return false;
          }
        }
        return true;
      }

      if (choice === "save") {
        const saved = await saveTabOrAs(tab);
        if (!saved) {
          restoreFocus = true;
          return false;
        }
        remaining.shift();
        continue;
      }

      // Deferred discard: keep edits in memory until exit is confirmed, so
      // cancelling on a later document never loses changes here.
      remaining.shift();
    }
    return true;
  } finally {
    resolvingExitPrompts = false;
    if (restoreFocus) {
      (codeViewVisible ? codeEditor : editor).focus();
    }
  }
}

// --- about panel --------------------------------------------------------

const aboutEl = document.getElementById("about") as HTMLElement;
const updateDot = document.getElementById("update-dot") as HTMLElement;
const updateCheckButton = document.getElementById(
  "about-check-update",
) as HTMLButtonElement;
const updateStatusEl = document.getElementById(
  "about-update-status",
) as HTMLElement;
const updateNotesEl = document.getElementById(
  "about-update-notes",
) as HTMLElement;
const updateProgressEl = document.getElementById(
  "about-update-progress",
) as HTMLElement;
const updateProgressBar = document.getElementById(
  "about-update-progress-bar",
) as HTMLElement;
const updateProgressText = document.getElementById(
  "about-update-progress-text",
) as HTMLElement;
const updateActionsEl = document.getElementById(
  "about-update-actions",
) as HTMLElement;
const updateSecondaryButton = document.getElementById(
  "about-update-secondary",
) as HTMLButtonElement;
const updatePrimaryButton = document.getElementById(
  "about-update-primary-action",
) as HTMLButtonElement;
const mikuEasterEl = document.getElementById("miku-easter") as HTMLElement;
const mikuEasterImage = document.getElementById(
  "miku-easter-image",
) as HTMLImageElement;
let aboutLogoClickCount = 0;
let aboutLogoClickTimer: number | null = null;
let versionInfo: VersionInfo | null = null;
let preparedVersion: PreparedVersion | null = null;
let versionBusy = false;
let updatePrimaryAction: (() => void | Promise<void>) | null = null;
let updateSecondaryAction: (() => void | Promise<void>) | null = null;

function openAbout(): void {
  findBar.close();
  renderVersionInfo();
  aboutEl.hidden = false;
}

function closeAbout(): void {
  aboutEl.hidden = true;
}

function openMikuEaster(): void {
  mikuEasterEl.hidden = false;
}

function closeMikuEaster(): void {
  mikuEasterEl.hidden = true;
}

function setUpdateActions(
  secondary: { label: string; action: (() => void | Promise<void>) | null } | null,
  primary: { label: string; action: (() => void | Promise<void>) | null } | null,
): void {
  updateSecondaryAction = secondary?.action ?? null;
  updatePrimaryAction = primary?.action ?? null;
  updateSecondaryButton.hidden = !secondary;
  updatePrimaryButton.hidden = !primary;
  if (secondary) updateSecondaryButton.textContent = secondary.label;
  if (primary) updatePrimaryButton.textContent = primary.label;
  updateActionsEl.hidden = !secondary && !primary;
}

function setUpdateProgress(downloaded = 0, total = 0): void {
  const ratio = total > 0 ? Math.min(1, downloaded / total) : 0;
  const percent = Math.round(ratio * 100);
  updateProgressEl.hidden = total <= 0;
  updateProgressBar.style.width = `${percent}%`;
  updateProgressText.textContent = `${percent}%`;
}

function renderVersionInfo(): void {
  updateCheckButton.disabled = versionBusy;
  updateCheckButton.textContent = versionBusy ? t("update.checking") : t("update.check");

  if (!versionInfo) {
    updateStatusEl.hidden = true;
    updateNotesEl.hidden = true;
    setUpdateActions(null, null);
    return;
  }

  if (preparedVersion) {
    updateDot.hidden = false;
    updateStatusEl.hidden = false;
    updateNotesEl.hidden = true;
    updateStatusEl.textContent =
      preparedVersion.mode === "portable"
        ? t("update.downloadedPortable", { version: preparedVersion.version })
        : t("update.downloadedInstalled", { version: preparedVersion.version });
    if (preparedVersion.mode === "portable") {
      setUpdateActions(
        {
          label: t("update.openFolder"),
          action: () =>
            invoke("show_prepared_version", { version: preparedVersion!.version }),
        },
        { label: t("update.openNew"), action: usePreparedVersion },
      );
    } else {
      setUpdateActions(
        {
          label: t("update.releasePage"),
          action: () => openUrl(versionInfo!.releaseUrl),
        },
        { label: t("update.install"), action: usePreparedVersion },
      );
    }
    return;
  }

  if (!versionInfo.updateAvailable) {
    updateDot.hidden = true;
    updateStatusEl.hidden = false;
    updateStatusEl.textContent = t("update.latest");
    updateNotesEl.hidden = true;
    setUpdateActions(null, null);
    return;
  }

  updateDot.hidden = false;
  updateStatusEl.hidden = false;
  updateStatusEl.textContent = t("update.available", {
    version: versionInfo.latestVersion,
  });
  updateNotesEl.textContent = versionInfo.notes.trim();
  updateNotesEl.hidden = !versionInfo.notes.trim();

  if (!versionInfo.canDownload || versionInfo.mode === "unsupported") {
    setUpdateActions(
      {
        label: t("update.releasePage"),
        action: () => openUrl(versionInfo!.releaseUrl),
      },
      null,
    );
    if (!versionInfo.canDownload) {
      updateStatusEl.textContent += ` ${t("update.assetPending")}`;
    }
    return;
  }

  setUpdateActions(
    {
      label: t("update.releasePage"),
      action: () => openUrl(versionInfo!.releaseUrl),
    },
    {
      label:
        versionInfo.mode === "portable"
          ? t("update.downloadPortable")
          : t("update.downloadInstalled"),
      action: prepareLatestVersion,
    },
  );
}

async function checkVersion(silent: boolean): Promise<void> {
  if (versionBusy) return;
  versionBusy = true;
  preparedVersion = null;
  setUpdateProgress();
  if (!silent) renderVersionInfo();
  settings.last_update_check = Math.floor(Date.now() / 1000);
  persistSoon();
  try {
    versionInfo = await invoke<VersionInfo>("check_for_update", {
      proxyEnabled: settings.proxy_enabled,
      proxyUrl: settings.proxy_url,
    });
    renderVersionInfo();
  } catch (err) {
    if (!silent) {
      versionInfo = null;
      updateStatusEl.hidden = false;
      updateStatusEl.textContent = t("update.failed", { err: String(err) });
      updateNotesEl.hidden = true;
      setUpdateActions(null, null);
    }
  } finally {
    versionBusy = false;
    if (!silent || versionInfo?.updateAvailable) renderVersionInfo();
  }
}

async function usePreparedVersion(): Promise<void> {
  if (!preparedVersion || closing) return;
  closing = true;
  const originalActiveTab = tabBar.active;
  if (!(await resolveDirtyTabsBeforeExit(t("update.unsavedInstall")))) {
    closing = false;
    persistSoon();
    return;
  }

  window.clearTimeout(geometryCaptureTimer);
  syncSessionSettings(originalActiveTab);
  await captureGeometry();
  await flushSettings();
  try {
    await invoke("use_prepared_version", { version: preparedVersion.version });
    await win.destroy();
  } catch (err) {
    closing = false;
    persistSoon();
    await showAppMessage(t("update.failed", { err: String(err) }), "error");
  }
}

async function prepareLatestVersion(): Promise<void> {
  if (!versionInfo?.updateAvailable || !versionInfo.canDownload || versionBusy) {
    return;
  }

  versionBusy = true;
  updateCheckButton.disabled = true;
  updateStatusEl.hidden = false;
  updateStatusEl.textContent = t("update.downloading");
  updateNotesEl.hidden = true;
  setUpdateActions(null, null);
  const initialTotal = versionInfo.assetSize ?? 0;
  setUpdateProgress(0, initialTotal);

  try {
    preparedVersion = await invoke<PreparedVersion>("prepare_new_version", {
      expectedVersion: versionInfo.latestVersion,
      proxyEnabled: settings.proxy_enabled,
      proxyUrl: settings.proxy_url,
    });
    setUpdateProgress();
    updateStatusEl.textContent =
      preparedVersion.mode === "portable"
        ? t("update.downloadedPortable", { version: preparedVersion.version })
        : t("update.downloadedInstalled", { version: preparedVersion.version });

    if (preparedVersion.mode === "portable") {
      setUpdateActions(
        {
          label: t("update.openFolder"),
          action: () =>
            invoke("show_prepared_version", { version: preparedVersion!.version }),
        },
        {
          label: t("update.openNew"),
          action: usePreparedVersion,
        },
      );
    } else {
      setUpdateActions(
        {
          label: t("update.releasePage"),
          action: () => openUrl(versionInfo!.releaseUrl),
        },
        {
          label: t("update.install"),
          action: usePreparedVersion,
        },
      );
    }
  } catch (err) {
    preparedVersion = null;
    setUpdateProgress();
    updateStatusEl.textContent = t("update.failed", { err: String(err) });
    updateNotesEl.hidden = true;
    setUpdateActions(
      versionInfo
        ? {
            label: t("update.releasePage"),
            action: () => openUrl(versionInfo!.releaseUrl),
          }
        : null,
      null,
    );
  } finally {
    versionBusy = false;
    updateCheckButton.disabled = false;
    updateCheckButton.textContent = t("update.check");
  }
}

function maybeCheckVersionInBackground(): void {
  if (!settings.auto_check_updates) return;
  const now = Math.floor(Date.now() / 1000);
  const last = Number(settings.last_update_check) || 0;
  if (now - last < 24 * 60 * 60) return;
  void checkVersion(true);
}

function wireAbout(): void {
  document.getElementById("btn-about")?.addEventListener("click", openAbout);
  updateCheckButton.addEventListener("click", () => void checkVersion(false));
  updatePrimaryButton.addEventListener("click", () => {
    if (updatePrimaryAction) void updatePrimaryAction();
  });
  updateSecondaryButton.addEventListener("click", () => {
    if (updateSecondaryAction) void updateSecondaryAction();
  });
  aboutEl.querySelector(".about-close")?.addEventListener("click", closeAbout);
  aboutEl.addEventListener("click", (e) => {
    if (e.target === aboutEl) closeAbout(); // click on the backdrop
  });
  document.getElementById("about-link")?.addEventListener("click", (e) => {
    e.preventDefault();
    void openUrl("https://github.com/zakee039/MDmeow");
  });

  aboutEl.querySelector(".about-logo")?.addEventListener("click", () => {
    aboutLogoClickCount += 1;
    if (aboutLogoClickTimer !== null) window.clearTimeout(aboutLogoClickTimer);

    if (aboutLogoClickCount >= 5) {
      aboutLogoClickCount = 0;
      aboutLogoClickTimer = null;
      openMikuEaster();
      return;
    }

    aboutLogoClickTimer = window.setTimeout(() => {
      aboutLogoClickCount = 0;
      aboutLogoClickTimer = null;
    }, 1400);
  });

  mikuEasterImage.addEventListener("click", closeMikuEaster);
}

// --- open menu (New / Open) -------------------------------------------

const openMenuEl = document.getElementById("open-menu") as HTMLElement;
const exportMenuEl = document.getElementById("export-menu") as HTMLElement;

function closeOpenMenu(): void {
  openMenuEl.hidden = true;
}

function closeExportMenu(): void {
  exportMenuEl.hidden = true;
  document.getElementById("btn-export")?.setAttribute("aria-expanded", "false");
}

function toggleExportMenu(): void {
  const btn = document.getElementById("btn-export");
  if (!btn) return;
  if (!exportMenuEl.hidden) {
    closeExportMenu();
    return;
  }
  closeOpenMenu();
  const r = btn.getBoundingClientRect();
  exportMenuEl.style.left = `${Math.round(r.left)}px`;
  exportMenuEl.style.top = `${Math.round(r.bottom + 4)}px`;
  exportMenuEl.hidden = false;
  btn.setAttribute("aria-expanded", "true");
}

function wireOpenMenu(): void {
  const btn = document.getElementById("btn-open");
  if (!btn) return;
  btn.addEventListener("click", (e) => {
    e.stopPropagation();
    closeExportMenu();
    if (!openMenuEl.hidden) {
      closeOpenMenu();
      return;
    }
    const r = btn.getBoundingClientRect();
    openMenuEl.style.left = `${Math.round(r.left)}px`;
    openMenuEl.style.top = `${Math.round(r.bottom + 4)}px`;
    openMenuEl.hidden = false;
  });
  openMenuEl.addEventListener("click", (e) => {
    const act = (e.target as HTMLElement).closest<HTMLElement>("button[data-act]")
      ?.dataset.act;
    closeOpenMenu();
    if (act === "new") newTab();
    else if (act === "open") void openDialog();
  });
  document.addEventListener("pointerdown", (e) => {
    if (openMenuEl.hidden) return;
    const t = e.target as HTMLElement;
    if (!openMenuEl.contains(t) && !t.closest("#btn-open")) closeOpenMenu();
  });
  window.addEventListener("resize", closeOpenMenu);
}

function wireExportMenu(): void {
  const btn = document.getElementById("btn-export");
  if (!btn) return;
  btn.addEventListener("click", (e) => {
    e.stopPropagation();
    toggleExportMenu();
  });
  exportMenuEl.addEventListener("click", (e) => {
    const act = (e.target as HTMLElement).closest<HTMLElement>("button[data-act]")
      ?.dataset.act;
    closeExportMenu();
    if (act === "html") void exportHtml();
    else if (act === "pdf") void exportPdf();
  });
  document.addEventListener("pointerdown", (e) => {
    if (exportMenuEl.hidden) return;
    const t = e.target as HTMLElement;
    if (!exportMenuEl.contains(t) && !t.closest("#btn-export")) closeExportMenu();
  });
  window.addEventListener("resize", closeExportMenu);
}

// --- wiring --------------------------------------------------------------

/** Formatting commands belong to the document, never to a popup's text field. */
function isDocumentEditingTarget(target: EventTarget | null): boolean {
  if (
    !(target instanceof Element) || switching || settingsPanel.isOpen ||
    !aboutEl.hidden || !mikuEasterEl.hidden
  ) return false;
  const host = codeViewVisible ? sourceEl : editorHost;
  if (!host.contains(target) || target.closest("input, textarea, select, button")) return false;
  const surface = codeViewVisible ? ".cm-content" : ".ProseMirror";
  // Crepe's inline formula popup contains a separate nested editor.
  const root = host.querySelector(surface);
  return root !== null && target.closest(surface) === root;
}

function wireShortcuts(): void {
  const handlers: Record<ShortcutAction, () => void> = {
    new_tab: newTab,
    open: () => void openDialog(),
    save: () => void saveDoc(),
    save_as: () => void saveAs(),
    close_tab: () => void closeActiveTab(),
    toggle_source: toggleSource,
    find: () => openFind(false),
    replace: () => openFind(true),
    settings: () => settingsPanel.isOpen ? settingsPanel.close() : settingsPanel.open(),
    highlight: () => {
      if (codeViewVisible) codeEditor.toggleHighlight();
      else editor.toggleHighlight();
    },
    new_paragraph: () => {
      if (codeViewVisible) codeEditor.insertPlainParagraph();
      else editor.insertPlainParagraph();
    },
  };

  window.addEventListener("keydown", (e) => {
    if (
      e.defaultPrevented || e.isComposing || e.key === "Process" ||
      e.getModifierState("AltGraph") || settingsPanel.isCapturingShortcut
    ) return;

    if (e.key === "Escape" && !e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey) {
      // These controls handle Escape themselves, before document-level popups.
      if (
        e.target === titleInput ||
        (e.target instanceof Element && e.target.closest(
          ".mdmeow-image-title-popover, .milkdown-latex-inline-edit",
        ))
      ) return;
      if (!openMenuEl.hidden || !exportMenuEl.hidden) {
        e.preventDefault();
        e.stopPropagation();
        closeOpenMenu();
        closeExportMenu();
        return;
      }
      const dismiss = !appDialogEl.hidden ? () => appDialogPending?.cancel()
        : !widgetPromptEl.hidden ? dismissWidgetPromptAsHide
        : settingsPanel.isOpen ? () => settingsPanel.close()
        : !mikuEasterEl.hidden ? closeMikuEaster
        : !aboutEl.hidden ? closeAbout
        : findBar.isOpen ? () => findBar.close()
        : null;
      if (dismiss) {
        e.preventDefault();
        dismiss();
        return;
      }
    }

    if (!appDialogEl.hidden || !widgetPromptEl.hidden || closing) return;

    for (const action of Object.keys(handlers) as ShortcutAction[]) {
      if (!matchesShortcut(e, settings.shortcuts[action])) continue;
      if (
        (action === "new_paragraph" || action === "highlight") &&
        (!isDocumentEditingTarget(e.target) || !isMarkdownPath(tabBar.active?.path))
      ) return;
      e.preventDefault();
      // CodeMirror's node view also handles Enter. The document command owns
      // this key press so it cannot perform a second insertion afterwards.
      if (action === "new_paragraph" || action === "highlight") e.stopImmediatePropagation();
      if (!e.repeat) handlers[action]();
      return;
    }

    if (
      !codeViewVisible && isDocumentEditingTarget(e.target) &&
      /^[0-7]$/.test(e.key) && matchesShortcut(e, `Mod+${e.key}`)
    ) {
      e.preventDefault();
      if (e.repeat) return;
      const ids: BlockActionId[] = [
        "text", "h1", "h2", "h3", "bullet", "ordered", "quote", "code",
      ];
      editor.runBlockAction(ids[Number(e.key)]);
    }
  }, { capture: true });
}

function wireButtons(): void {
  // #btn-open opens a small New / Open menu — see wireOpenMenu().
  document.getElementById("btn-save")?.addEventListener("click", () => void saveDoc());
  document.getElementById("btn-save-as")?.addEventListener("click", () => void saveAs());
  titleEl.addEventListener("pointerdown", (e) => e.stopPropagation());
  titleEl.addEventListener("click", beginTitleRename);
  titleInput.addEventListener("pointerdown", (e) => e.stopPropagation());
  titleInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      void commitTitleRename();
    } else if (e.key === "Escape") {
      e.preventDefault();
      cancelTitleRename();
      (codeViewVisible ? codeEditor : editor).focus();
    }
  });
  titleInput.addEventListener("blur", () => {
    if (!titleInput.hidden) void commitTitleRename();
  });
  document.getElementById("btn-source")?.addEventListener("click", () => toggleSource());
  document.getElementById("btn-settings")?.addEventListener("click", () => {
    if (settingsPanel.isOpen) settingsPanel.close();
    else settingsPanel.open();
  });
}

/** Immediately write settings, cancelling any pending debounced write. */
async function flushSettings(): Promise<void> {
  window.clearTimeout(persistTimer);
  try {
    await invoke("save_settings", { settings });
  } catch {
    /* nothing we can do on the way out */
  }
}

const WINDOW_GEOMETRY_VERSION = 2;
const GEOMETRY_CAPTURE_DELAY_MS = 180;
let geometryCaptureTimer: number | undefined;

/** Snapshot the current geometry.
 *
 * Position uses physical outer-frame pixels to avoid mixed-DPI drift between
 * monitors. Size stays logical so its perceived size remains stable. */
async function captureGeometry(): Promise<void> {
  if (!settings.remember_window_position) return;
  let minimized = false;
  try {
    minimized = await win.isMinimized();
  } catch {
    /* permission absent -> assume not minimized */
  }
  if (minimized) return;

  const maximized = await win.isMaximized();
  settings.window.maximized = maximized;
  if (maximized) return; // keep the last un-maximized size/pos to restore to

  const [pos, size, scaleFactor] = await Promise.all([
    win.outerPosition(),
    win.innerSize(),
    win.scaleFactor(),
  ]);
  const logicalSize = size.toLogical(scaleFactor || 1);
  if (onScreenish(pos.x, pos.y)) {
    settings.window.x = Math.round(pos.x);
    settings.window.y = Math.round(pos.y);
    settings.window.geometry_version = WINDOW_GEOMETRY_VERSION;
  }
  settings.window.width = Math.round(logicalSize.width);
  settings.window.height = Math.round(logicalSize.height);
}

function scheduleGeometryCapture(): void {
  if (!settings.remember_window_position) return;
  window.clearTimeout(geometryCaptureTimer);
  geometryCaptureTimer = window.setTimeout(() => {
    void captureGeometry().then(() => persistSoon());
  }, GEOMETRY_CAPTURE_DELAY_MS);
}

let closing = false;

/** Save geometry + settings and close, asking about unsaved changes first. */
async function quitApp(): Promise<void> {
  if (closing) return;
  closing = true;
  const originalActiveTab = tabBar.active;
  if (!(await resolveDirtyTabsBeforeExit())) {
    closing = false;
    persistSoon();
    return;
  }
  window.clearTimeout(geometryCaptureTimer);
  syncSessionSettings(originalActiveTab);
  await captureGeometry();
  await flushSettings();
  await win.destroy();
}

async function wireWindowState(): Promise<void> {
  await win.onResized(() => scheduleGeometryCapture());
  await win.onMoved(() => scheduleGeometryCapture());

  await win.onCloseRequested(async (event) => {
    event.preventDefault();
    await quitApp();
  });
}

/** Reject Windows sentinel / corrupt values while still allowing large and
 * negative multi-monitor desktop coordinates. */
function onScreenish(x: number, y: number): boolean {
  return (
    Number.isFinite(x) &&
    Number.isFinite(y) &&
    Math.abs(x) < 1_000_000 &&
    Math.abs(y) < 1_000_000
  );
}

function originIsSafeForMonitor(
  x: number,
  y: number,
  monitor: NonNullable<Awaited<ReturnType<typeof primaryMonitor>>>,
): boolean {
  const area = monitor.workArea;
  const left = area.position.x;
  const top = area.position.y;
  const right = left + area.size.width;
  const bottom = top + area.size.height;

  // The title bar must remain safely reachable. If not, the saved position is
  // considered invalid and we fall back to the primary-screen center.
  return x >= left && y >= top && x <= right - 120 && y <= bottom - 48;
}

async function monitorForSavedWindow(w: WindowState) {
  if (
    w.geometry_version !== WINDOW_GEOMETRY_VERSION ||
    w.x === null ||
    w.y === null ||
    !onScreenish(w.x, w.y)
  ) {
    return null;
  }
  try {
    const monitors = await availableMonitors();
    return (
      monitors.find((monitor) => originIsSafeForMonitor(w.x!, w.y!, monitor)) ??
      null
    );
  } catch {
    return null;
  }
}

function fitLogicalSizeToMonitor(
  width: number,
  height: number,
  monitor: NonNullable<Awaited<ReturnType<typeof primaryMonitor>>>,
): { width: number; height: number } {
  const sf = monitor.scaleFactor || 1;
  const maxWidth = Math.max(480, Math.floor((monitor.workArea.size.width - 40) / sf));
  const maxHeight = Math.max(360, Math.floor((monitor.workArea.size.height - 40) / sf));
  return {
    width: Math.min(Math.max(480, width), maxWidth),
    height: Math.min(Math.max(360, height), maxHeight),
  };
}

async function ensureTitleBarVisible(): Promise<void> {
  try {
    const [pos, monitors] = await Promise.all([
      win.outerPosition(),
      availableMonitors(),
    ]);
    if (monitors.some((monitor) => originIsSafeForMonitor(pos.x, pos.y, monitor))) {
      return;
    }

    const [size, sf] = await Promise.all([win.innerSize(), win.scaleFactor()]);
    const logical = size.toLogical(sf || 1);
    await centerOnPrimary(logical.width, logical.height);
  } catch {
    await centerOnPrimary(DEFAULT_WINDOW_WIDTH, DEFAULT_WINDOW_HEIGHT);
  }
}

async function centerActualWindowOnPrimary(): Promise<void> {
  try {
    const monitor = await primaryMonitor();
    if (!monitor) {
      await win.center();
      return;
    }

    const outer = await win.outerSize();
    const area = monitor.workArea;
    const x =
      area.position.x + Math.max(0, Math.round((area.size.width - outer.width) / 2));
    const y =
      area.position.y + Math.max(0, Math.round((area.size.height - outer.height) / 2));
    await win.setPosition(new PhysicalPosition(x, y));
  } catch {
    try {
      await win.center();
    } catch {
      /* centering is cosmetic; keeping the window visible is preferable */
    }
  }
}

async function centerOnPrimary(width: number, height: number): Promise<void> {
  try {
    const monitor = await primaryMonitor();
    if (monitor) {
      const fitted = fitLogicalSizeToMonitor(width, height, monitor);
      const [oldOuter, oldInner] = await Promise.all([
        win.outerSize(),
        win.innerSize(),
      ]);
      const sf = monitor.scaleFactor || 1;
      const frameWidth = Math.max(0, oldOuter.width - oldInner.width);
      const frameHeight = Math.max(0, oldOuter.height - oldInner.height);
      const targetOuterWidth = Math.round(fitted.width * sf) + frameWidth;
      const targetOuterHeight = Math.round(fitted.height * sf) + frameHeight;
      const area = monitor.workArea;
      const x =
        area.position.x + Math.max(0, Math.round((area.size.width - targetOuterWidth) / 2));
      const y =
        area.position.y + Math.max(0, Math.round((area.size.height - targetOuterHeight) / 2));

      await win.setSize(new LogicalSize(fitted.width, fitted.height));
      await win.setPosition(new PhysicalPosition(x, y));
      return;
    }
  } catch {
    /* fall through to Tauri's native centering */
  }
  try {
    await win.center();
  } catch {
    /* centering is cosmetic; showing the window is still preferable */
  }
}

async function restoreWindow(): Promise<void> {
  const w = settings.window;
  await win.unmaximize();

  if (settings.remember_window_position) {
    const width = w.width > 200 ? w.width : DEFAULT_WINDOW_WIDTH;
    const height = w.height > 150 ? w.height : DEFAULT_WINDOW_HEIGHT;
    const monitor = await monitorForSavedWindow(w);

    if (monitor) {
      const fitted = fitLogicalSizeToMonitor(width, height, monitor);
      await win.setSize(new LogicalSize(fitted.width, fitted.height));
      await win.setPosition(
        new PhysicalPosition(Math.round(w.x!), Math.round(w.y!)),
      );

      const actual = await win.outerPosition();
      if (!originIsSafeForMonitor(actual.x, actual.y, monitor)) {
        await centerOnPrimary(fitted.width, fitted.height);
      }
    } else {
      await centerOnPrimary(width, height);
    }
    if (w.maximized) await win.maximize();
  } else {
    await centerOnPrimary(DEFAULT_WINDOW_WIDTH, DEFAULT_WINDOW_HEIGHT);
  }
  await win.show();
  if (!(await win.isMaximized())) {
    if (settings.remember_window_position) {
      await ensureTitleBarVisible();
    } else {
      // On Windows/WebView2, a hidden resize can settle after setSize()
      // resolves. Recenter once more after show using the real outer frame so
      // mixed-DPI systems never calculate the center from a stale size.
      await centerActualWindowOnPrimary();
    }
  }
  try {
    await win.setFocus();
  } catch {
    /* permission may be absent; not critical */
  }
}

async function restoreTabs(): Promise<void> {
  if (settings.open_last_session === false) {
    tabBar.add(null, "");
    return;
  }

  const files = settings.open_files ?? [];
  const loaded: Array<{ path: string; text: string }> = [];
  for (const path of files) {
    if (!path) continue;
    try {
      const text = await invoke<string>("read_document", { path });
      loaded.push({ path, text });
    } catch {
      /* file removed or unreadable since last session */
    }
  }

  if (loaded.length === 0) {
    tabBar.add(null, "");
    return;
  }

  for (const { path, text } of loaded) {
    tabBar.add(path, text, false);
  }
  const idx = Math.min(Math.max(settings.active_tab ?? 0, 0), loaded.length - 1);
  tabBar.activate(tabBar.tabs[idx].id);
}

async function bootstrap(): Promise<void> {
  const payload = await invoke<SettingsPayload>("get_settings");
  settings = payload.settings;
  settings.shortcuts = withDefaultShortcuts(settings.shortcuts);
  if (!isListMarker(settings.list_marker)) settings.list_marker = "*";

  setLang(settings.language ?? "system");
  applyStaticI18n();
  settingsPanel.setPath(payload.location);
  settingsPanel.setVersion(payload.version);
  settingsPanel.refresh();
  applyAppearance();
  installMikuCreamRendering();
  editor.setListMarker(settings.list_marker);
  applyProxySettings(false);
  tabBar.setAlwaysShow(settings.always_show_tabbar);

  // React to hand edits of settings.toml (the file watcher emits this).
  void listen<Settings>("settings-changed", (e) => {
    const ext = e.payload;
    settings.language = ext.language ?? "system";
    settings.spellcheck = ext.spellcheck;
    settings.show_path = ext.show_path;
    settings.open_last_session = ext.open_last_session;
    settings.always_show_tabbar = ext.always_show_tabbar;
    tabBar.setAlwaysShow(ext.always_show_tabbar);
    settings.editor_font = ext.editor_font;
    settings.editor_font_size = ext.editor_font_size;
    settings.source_font = ext.source_font;
    settings.source_font_size = ext.source_font_size;
    settings.code_alternate_rows = ext.code_alternate_rows;
    settings.code_line_wrap = ext.code_line_wrap;
    settings.code_alternate_row_color = ext.code_alternate_row_color;
    settings.remember_window_position = ext.remember_window_position;
    settings.file_associations = ext.file_associations;
    settings.accent = ext.accent;
    settings.proxy_enabled = ext.proxy_enabled;
    settings.proxy_url = ext.proxy_url;
    settings.auto_check_updates = ext.auto_check_updates;
    settings.last_update_check = ext.last_update_check;
    settings.shortcuts = withDefaultShortcuts(ext.shortcuts);
    settings.open_with_prompt_dismissed = ext.open_with_prompt_dismissed;
    applyLanguage(settings.language); // no-op if unchanged
    applyAppearance();
    codeEditor.setAlternateRows(settings.code_alternate_rows);
    codeEditor.setLineWrap(settings.code_line_wrap);
    applyProxySettings(true);
    updateShortcutTitles();
    editor.setSpellcheck(settings.spellcheck);
    updateTitle();
    settingsPanel.refresh();

    if (isListMarker(ext.list_marker) && ext.list_marker !== settings.list_marker) {
      settings.list_marker = ext.list_marker;
      editor.setListMarker(ext.list_marker);
      reloadPreviewSafely();
    }
  });

  const aboutVersion = document.getElementById("about-version");
  if (aboutVersion) aboutVersion.textContent = `v${payload.version}`;
  const aboutPath = document.getElementById("about-settings-path");
  if (aboutPath) aboutPath.textContent = payload.location;

  if (payload.fallback) {
    const hint = document.getElementById("settings-hint") as HTMLElement;
    hint.textContent = t("dialog.readonlyHint", { path: payload.location });
    hint.hidden = false;
  }

  editor.setHighlightShortcut(settings.shortcuts.highlight);
  await editor.init("");
  wireWidgetPrompt();

  // Show the window early so a slow or failing later step can never leave it
  // stuck hidden in the taskbar.
  await restoreWindow();

  await restoreTabs();

  // A file passed on the command line (double-click / "Open with").
  if (payload.open_with) await openPath(payload.open_with);

  // Further "open with" launches are routed here by the single-instance plugin.
  void listen<string>("open-file", async (e) => {
    await openPath(e.payload);
    try {
      await win.unminimize();
      await win.setFocus();
    } catch {
      /* not critical */
    }
  });

  wireButtons();
  wireAbout();
  void listen<VersionTransferProgress>("update-download-progress", (event) => {
    if (!versionBusy) return;
    setUpdateProgress(event.payload.downloaded, event.payload.total);
  });
  wireOpenMenu();
  wireExportMenu();
  await wireFileDrop();
  updateSourceButton();
  updateShortcutTitles();
  wireShortcuts();
  await wireWindowState();

  // Do not block first paint on registry inspection. The lightweight Windows
  // Open With check runs only after the main window and editor are ready.
  void initializeOpenWithIntegration();
  maybeCheckVersionInBackground();
}

bootstrap().catch(async (e) => {
  try {
    await win.show();
    await win.setFocus();
  } catch {
    /* ignore */
  }
  await message(t("dialog.startupFailed", { err: String(e) }), {
    title: "MDmeow",
    kind: "error",
  });
});
