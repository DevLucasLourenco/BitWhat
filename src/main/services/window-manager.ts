import {
  app,
  BrowserView,
  BrowserWindow,
  clipboard,
  globalShortcut,
  Menu,
  screen
} from 'electron'
import type { ContextMenuParams, DownloadItem, MenuItemConstructorOptions, Rectangle, WebContents } from 'electron'
import path from 'node:path'
import {
  APP_NAME,
  AppPreferences,
  DEFAULT_PREFERENCES,
  LockPrivacy,
  LockState,
  resolveWhatsAppPanelMode,
  NotificationPreview,
  ThemePreference,
  WHATSAPP_PARTITION,
  WHATSAPP_BROWSER_USER_AGENT,
  WHATSAPP_URL,
  WhatsAppPanelMode,
  RecentChat,
  WhatsAppHealth,
  WhatsAppState,
  WhatsAppStatus
} from '../../shared/types'
import { IPC } from '../../shared/ipc'
import { getAssetPath } from './assets'
import { attachNavigationGuard, openExternalSafely } from './navigation-guard'
import type { AppLock } from './app-lock'
import { SessionManager } from './session-manager'
import { SettingsStore } from './settings-store'
import { TrayManager } from './tray-manager'
import type { BubbleManager } from './bubble-manager'
import { logger } from './logger'
import {
  applyNativeTheme,
  getWhatsAppBackgroundColor,
  getWindowBackgroundColor,
  onNativeThemeUpdated
} from './theme-manager'
import {
  createApplyWhatsAppThemeScript,
  createEnableWhatsAppPanelScript,
  WHATSAPP_PANEL_CSS,
  WHATSAPP_THEME_CSS
} from './whatsapp-panel-mode'
import { createWhatsAppLoginScreenScript, WHATSAPP_LOGIN_CSS } from './whatsapp-login-screen'
import { createWhatsAppChatGridScript, WHATSAPP_CHAT_GRID_CSS } from './whatsapp-chat-grid'
import { createWhatsAppDownloadPromoScript, WHATSAPP_DOWNLOAD_PROMO_CSS } from './whatsapp-download-promo'
import { WhatsAppHealthMonitor } from './whatsapp-health'
import {
  createWhatsAppQuickSwitchScript,
  KEY_REQUEST_PREFIX,
  RECENTS_PREFIX,
  NOTIFICATION_CLICK_MESSAGE,
  SHORTCUTS_PREFIX,
  WHATSAPP_QUICK_SWITCH_CSS
} from './whatsapp-quick-switch'
import { createWhatsAppMessageNavScript, WHATSAPP_MESSAGE_NAV_CSS } from './whatsapp-message-nav'
import { createWhatsAppMenuFitScript } from './whatsapp-menu-fit'
import { WhatsAppMemoryGuard } from './whatsapp-memory-guard'

const MIN_WIDTH = 360
const MIN_HEIGHT = 560
// Janela que perdeu o foco há menos que isto ainda conta como ativa ao alternar.
const TOGGLE_BLUR_GRACE_MS = 600
// Tamanho com que a janela sempre abre. Pode ser redimensionada durante o uso,
// mas a próxima abertura volta a este tamanho (a posição salva é mantida).
const DEFAULT_PANEL_WIDTH = 380
const DEFAULT_PANEL_HEIGHT = 618
const IMAGE_WINDOW_WIDTH = 760
const IMAGE_WINDOW_HEIGHT = 800
// Mini: cabeçalho da conversa em linha (avatar + nome), mensagens e campo de
// texto empilhados. A área do WhatsApp tem MINI_VIEW_HEIGHT abaixo da barra do app.
const MINI_MIN_WIDTH = 380
const MINI_MIN_HEIGHT = 260
const MINI_WINDOW_WIDTH = 440
const MINI_VIEW_HEIGHT = 300
// Altura máxima aceita para a barra do app (topo + painel de configurações).
const MAX_CHROME_HEIGHT = 640
// Enquanto o WhatsApp não está pronto, o estado é reavaliado periodicamente:
// o login por QR e a tela de carregamento do WhatsApp não geram novo evento de página.
const STATE_PROBE_INTERVAL_MS = 2_000
// Sem lista de conversas nem QR depois disso, assume carregado (seletores podem mudar).
const STATE_FALLBACK_READY_MS = 30_000
// Se o processo da view do WhatsApp cai (falta de memória, crash), a view para
// de pintar e aparece o fundo azul-escuro da janela, sem interação. O app
// recarrega sozinho; após várias quedas seguidas, deixa a decisão ao usuário.
const CRASH_RECOVERY_DELAY_MS = 1_500
const CRASH_RECOVERY_WINDOW_MS = 10 * 60 * 1000
const MAX_CRASH_RECOVERIES = 3
// Página travada (sem responder) por este tempo é recarregada.
const UNRESPONSIVE_RELOAD_MS = 30_000
const DEFAULT_MARGIN = 16

const SHORTCUT_TOGGLE_WINDOW = 'CommandOrControl+Shift+W'
const SHORTCUT_RELOAD_WHATSAPP = 'CommandOrControl+Shift+R'
const MAX_RELOAD_ATTEMPTS = 3
const LOAD_TIMEOUT_MS = 25_000

const rafScheduler: (cb: () => void) => number =
  typeof globalThis.requestAnimationFrame === 'function'
    ? (cb) => globalThis.requestAnimationFrame(cb)
    : (cb) => setTimeout(cb, 16) as unknown as number

const rafCanceler: (id: number) => void =
  typeof globalThis.cancelAnimationFrame === 'function'
    ? (id) => globalThis.cancelAnimationFrame(id)
    : (id) => clearTimeout(id)

const getImageFilename = (suggestedFilename: string, imageUrl: string): string => {
  let filename = suggestedFilename

  if (!filename) {
    try {
      const url = new URL(imageUrl)
      filename = decodeURIComponent(url.pathname.split('/').pop() || '')
    } catch {
      filename = ''
    }
  }

  const safeFilename = filename
    .split(/[\\/]/)
    .pop()
    ?.replace(/[<>:"|?*\u0000-\u001f]/g, '_')
    .trim()

  return safeFilename || 'imagem'
}

const getImageExtension = (mimeType: string): string => {
  const imageExtensions: Record<string, string> = {
    'image/avif': 'avif',
    'image/bmp': 'bmp',
    'image/gif': 'gif',
    'image/jpeg': 'jpg',
    'image/png': 'png',
    'image/tiff': 'tiff',
    'image/webp': 'webp'
  }

  const normalizedMimeType = mimeType.toLowerCase().split(';')[0] || ''
  return imageExtensions[normalizedMimeType] || 'png'
}

export class WindowManager {
  private mainWindow?: BrowserWindow | undefined
  private whatsappView?: BrowserView | undefined
  private readonly settingsStore: SettingsStore
  private readonly sessionManager: SessionManager
  private trayManager?: TrayManager | undefined
  private bubbleManager?: BubbleManager | undefined
  private status: WhatsAppStatus = this.createStatus('initializing', 'Inicializando')
  private chromeHeight: number
  private saveBoundsTimer?: NodeJS.Timeout | undefined
  private panelCssKey?: string | undefined
  private themeCssKey?: string | undefined
  private notificationChatPending = false
  private backgroundThrottling?: boolean
  private loginCssKey?: string | undefined
  private chatGridCssKey?: string | undefined
  private downloadPromoCssKey?: string | undefined
  private quickSwitchCssKey?: string | undefined
  private recents: RecentChat[] = []
  private isQuitting = false
  private allowProgrammaticEscape = false
  private currentPanel: WhatsAppPanelMode = resolveWhatsAppPanelMode(DEFAULT_PREFERENCES)
  private boundsBeforeMini?: Rectangle | undefined
  private lastRestoredBounds?: Rectangle | undefined
  private boundsBeforeImage?: Rectangle | undefined
  private panelBeforeImage?: WhatsAppPanelMode | undefined
  private reloadAttempts = 0
  private loadTimeoutTimer?: NodeJS.Timeout | undefined
  private resizeRafId?: number | undefined
  private disposeThemeListener?: (() => void) | undefined
  private stateProbeTimer?: NodeJS.Timeout | undefined
  private crashTimes: number[] = []
  private lastBlurAt = 0
  // Vídeo em tela cheia (botão "Tela cheia" do player do WhatsApp).
  private htmlFullScreen = false
  private boundsBeforeHtmlFullScreen?: Rectangle | undefined
  // Janela encaixada ao lado do balão: guarda a posição livre para voltar a ela
  // quando o app for aberto de outro jeito (bandeja, atalho, barra de tarefas).
  private dockedToBubble = false
  private boundsBeforeDock?: Rectangle | undefined
  private programmaticMoveUntil = 0
  private readonly healthMonitor = new WhatsAppHealthMonitor(
    () => this.whatsappView?.webContents,
    (health) => this.mainWindow?.webContents.send(IPC.healthChanged, health)
  )
  private readonly memoryGuard = new WhatsAppMemoryGuard({
    getWebContents: () => this.whatsappView?.webContents,
    isEnabled: () => this.settingsStore.getPreferences().memoryAutoReload,
    isLocked: () => this.locked,
    isWindowFocused: () => Boolean(this.mainWindow?.isFocused()),
    reload: () => this.reloadWhatsApp()
  })
  private unresponsiveTimer?: NodeJS.Timeout | undefined
  private loadStartedAt = Date.now()
  // Senha do BitWhat: bloqueado, a view do WhatsApp sai da janela e fica só a
  // tela de senha (renderer).
  private locked: boolean

  constructor(
    settingsStore: SettingsStore,
    sessionManager: SessionManager,
    private readonly appLock: AppLock
  ) {
    this.settingsStore = settingsStore
    this.sessionManager = sessionManager
    this.chromeHeight = settingsStore.getChromeHeight()
    this.locked = appLock.isLocked()
    appLock.onChange((state) => this.applyLockState(state))
  }

  isLocked(): boolean {
    return this.locked
  }

  // O que esconder enquanto bloqueado ('keep' quando desbloqueado).
  getLockPrivacy(): LockPrivacy {
    return this.locked ? this.settingsStore.getPreferences().lockPrivacy : 'keep'
  }

  // Notificações e balão conforme preferências e bloqueio.
  applyLockPrivacy(preferences = this.settingsStore.getPreferences()): void {
    const privacy = this.getLockPrivacy()
    this.sessionManager.setNotificationsMuted(preferences.muteNotifications || privacy === 'silence')
    this.bubbleManager?.setEnabled(preferences.floatingBubble && privacy !== 'silence')
    void this.applyWhatsAppNotificationMode()
  }

  private applyLockState(state: LockState): void {
    const changed = this.locked !== state.locked
    this.locked = state.locked
    if (changed && !state.locked && this.notificationChatPending) {
      void this.openNotificationChat()
    }
    const view = this.whatsappView
    if (changed && this.mainWindow && view) {
      if (state.locked) {
        if (this.htmlFullScreen) {
          void view.webContents
            .executeJavaScript('document.fullscreenElement && document.exitFullscreen()', true)
            .catch(() => undefined)
        }
        this.mainWindow.removeBrowserView(view)
        this.mainWindow.webContents.focus()
      } else {
        this.mainWindow.setBrowserView(view)
        this.updateWhatsAppBounds()
        if (this.mainWindow.isFocused()) {
          view.webContents.focus()
        }
      }
    }
    this.applyLockPrivacy()
    this.trayManager?.refreshMenu()
    this.mainWindow?.webContents.send(IPC.lockChanged, state)
  }

  // Lido pelo preload do WhatsApp ao criar notificações (ver whatsapp-preload.ts).
  // Bloqueado com "Ocultar", a notificação fica anônima qualquer que seja a preferência.
  private async applyWhatsAppNotificationMode(): Promise<void> {
    const webContents = this.whatsappView?.webContents
    if (!webContents || webContents.isDestroyed()) {
      return
    }
    const mode: NotificationPreview =
      this.getLockPrivacy() === 'hide' ? 'hidden' : this.settingsStore.getPreferences().notificationPreview
    try {
      await webContents.executeJavaScript(`window.__bitWhatNotificationMode = ${JSON.stringify(mode)}`, true)
    } catch (error) {
      logger.warn('Falha ao ajustar notificações do bloqueio', error)
    }
  }

  async create(startHidden: boolean): Promise<void> {
    Menu.setApplicationMenu(null)

    const preferences = this.settingsStore.updatePreferences({ whatsappPanel: 'contacts' })
    const initialBounds = this.getInitialBounds()
    this.mainWindow = new BrowserWindow({
      ...initialBounds,
      minWidth: MIN_WIDTH,
      minHeight: MIN_HEIGHT,
      title: APP_NAME,
      icon: getAssetPath('icon.png'),
      show: false,
      resizable: true,
      autoHideMenuBar: true,
      backgroundColor: getWindowBackgroundColor(),
      webPreferences: {
        preload: path.join(__dirname, '../preload/index.js'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        webSecurity: true
      }
    })

    // Em monitores com escalas diferentes (ex.: principal 100% e secundário 150%),
    // o Electron converte os bounds do construtor com a escala errada e a janela
    // abre ampliada. Reaplicar com a janela já no monitor de destino corrige.
    this.mainWindow.setBounds(initialBounds)

    this.mainWindow.setAlwaysOnTop(preferences.alwaysOnTop, 'floating')
    this.bindWindowEvents()
    this.createWhatsappView()
    this.disposeThemeListener = onNativeThemeUpdated(() => this.syncBackgroundColors())
    this.setBackgroundThrottling(false)
    await this.loadRenderer()
    this.loadWhatsApp()

    this.mainWindow.once('ready-to-show', () => {
      if (!startHidden) {
        this.show()
      }
    })

    this.registerGlobalShortcuts()

    logger.info('Janela principal criada')
  }

  setTrayManager(trayManager: TrayManager): void {
    this.trayManager = trayManager
  }

  setBubbleManager(bubbleManager: BubbleManager): void {
    this.bubbleManager = bubbleManager
  }

  disposeGlobalShortcuts(): void {
    this.unregisterGlobalShortcuts()
  }

  getWindow(): BrowserWindow | undefined {
    return this.mainWindow
  }

  getStatus(): WhatsAppStatus {
    return { ...this.status }
  }

  getHealth(): WhatsAppHealth {
    return this.healthMonitor.getHealth()
  }

  show(): void {
    if (!this.mainWindow) {
      return
    }

    this.setBackgroundThrottling(false)
    this.undock()
    this.ensureVisibleOnDisplay()
    if (this.mainWindow.isMinimized()) {
      this.mainWindow.restore()
    }
    this.mainWindow.show()
    // Traz para a frente mesmo quando o Windows nega o foco (ex.: aberto pelo
    // balão flutuante, que não recebe foco).
    this.mainWindow.moveTop()
    this.mainWindow.focus()
  }

  hide(): void {
    if (!this.mainWindow) {
      return
    }

    // Antes de esconder: com a economia desligada no momento em que a janela
    // some, o Chromium mantém a página "visível" e nada é economizado.
    this.setBackgroundThrottling(true)
    this.mainWindow.hide()
  }

  toggle(): void {
    if (!this.mainWindow) {
      return
    }

    // Clicar no balão ou no ícone da bandeja pode tirar o foco da janela um
    // instante antes deste clique chegar; foco perdido há pouco conta como ativa.
    const active = this.mainWindow.isFocused() || Date.now() - this.lastBlurAt < TOGGLE_BLUR_GRACE_MS
    if (this.mainWindow.isVisible() && !this.mainWindow.isMinimized() && active) {
      this.hide()
      return
    }

    this.show()
  }

  // Clique no balão: oculta se a janela está ativa; senão mostra, ao lado do
  // balão quando "Abrir junto ao balão" está ligado.
  toggleFromBubble(anchor: Rectangle): void {
    if (!this.mainWindow) {
      return
    }
    const active = this.mainWindow.isFocused() || Date.now() - this.lastBlurAt < TOGGLE_BLUR_GRACE_MS
    if (this.mainWindow.isVisible() && !this.mainWindow.isMinimized() && active) {
      this.hide()
      return
    }
    this.showFromBubble(anchor)
  }

  showFromBubble(anchor: Rectangle): void {
    if (!this.mainWindow) {
      return
    }
    if (!this.settingsStore.getPreferences().bubbleDock) {
      this.show()
      return
    }

    this.setBackgroundThrottling(false)
    if (this.mainWindow.isMinimized()) {
      this.mainWindow.restore()
    }
    if (!this.dockedToBubble) {
      this.boundsBeforeDock = this.captureBounds()
    }
    this.dockedToBubble = true
    this.programmaticMoveUntil = Date.now() + 500
    this.mainWindow.setBounds(this.dockBounds(anchor))
    this.mainWindow.show()
    this.mainWindow.moveTop()
    this.mainWindow.focus()
  }

  // Abre a conversa pelo nome (menu de não lidas do balão).
  async openChatByName(name: string, anchor?: Rectangle): Promise<void> {
    const webContents = this.whatsappView?.webContents
    if (!webContents || webContents.isDestroyed()) {
      return
    }
    if (anchor) {
      this.showFromBubble(anchor)
    } else {
      this.show()
    }
    try {
      await webContents.executeJavaScript(`window.__bitWhatQuickSwitch?.openName(${JSON.stringify(name)})`, true)
    } catch (error) {
      logger.warn('Falha ao abrir conversa não lida', error)
    }
  }

  // Clique numa notificação do WhatsApp (ver whatsapp-preload.ts): mostra o
  // BitWhat e abre a conversa. Bloqueado, a conversa abre depois da senha.
  // O nome fica só na página e em memória; nunca vai para o log.
  private async openFromNotification(): Promise<void> {
    const webContents = this.whatsappView?.webContents
    if (!webContents || webContents.isDestroyed()) {
      return
    }
    logger.info('Notificação clicada')
    this.bringToFront()
    if (this.locked) {
      this.notificationChatPending = true
      return
    }
    await this.openNotificationChat()
  }

  // Vindo de uma notificação, o Windows costuma negar o foco a um app em
  // segundo plano e a janela surge atrás das outras. Ficar "sempre no topo"
  // por um instante a coloca na frente.
  private bringToFront(): void {
    const window = this.mainWindow
    if (!window || window.isDestroyed()) {
      return
    }
    this.show()
    if (!window.isAlwaysOnTop()) {
      window.setAlwaysOnTop(true)
      window.setAlwaysOnTop(false)
    }
    window.focus()
    if (!this.locked) {
      this.whatsappView?.webContents.focus()
    }
  }

  private async openNotificationChat(): Promise<void> {
    this.notificationChatPending = false
    const webContents = this.whatsappView?.webContents
    if (!webContents || webContents.isDestroyed()) {
      return
    }
    try {
      await webContents.executeJavaScript(
        `(() => {
          const name = window.__bitWhatNotificationTarget;
          window.__bitWhatNotificationTarget = null;
          return name ? window.__bitWhatQuickSwitch?.openName(name) : false;
        })()`,
        true
      )
    } catch (error) {
      logger.warn('Falha ao abrir a conversa da notificação', error)
    }
  }

  // Conversas não lidas visíveis no topo da lista (só para o menu do balão).
  async getUnreadChats(): Promise<Array<{ name: string; count: number }>> {
    const webContents = this.whatsappView?.webContents
    if (!webContents || webContents.isDestroyed() || this.status.state !== 'ready' || this.getLockPrivacy() !== 'keep') {
      return []
    }
    try {
      const result = (await webContents.executeJavaScript('window.__bitWhatQuickSwitch?.unread() ?? []', true)) as unknown
      if (!Array.isArray(result)) {
        return []
      }
      return result
        .filter(
          (item): item is { name: string; count: number } =>
            Boolean(item) && typeof item.name === 'string' && item.name.length > 0 && typeof item.count === 'number'
        )
        .slice(0, 10)
        .map((item) => ({ name: item.name.slice(0, 120), count: Math.max(0, Math.floor(item.count)) }))
    } catch {
      return []
    }
  }

  private undock(): void {
    if (!this.dockedToBubble || !this.mainWindow) {
      return
    }
    this.dockedToBubble = false
    if (this.boundsBeforeDock) {
      this.programmaticMoveUntil = Date.now() + 500
      this.mainWindow.setBounds(this.fitBoundsToDisplay(this.boundsBeforeDock))
    }
    this.boundsBeforeDock = undefined
  }

  // Ao lado do balão (à esquerda se couber, senão à direita), centrada na
  // altura dele e dentro da área útil do monitor.
  private dockBounds(anchor: Rectangle): Rectangle {
    const { width, height } = this.mainWindow?.getBounds() ?? { width: DEFAULT_PANEL_WIDTH, height: DEFAULT_PANEL_HEIGHT }
    const area = screen.getDisplayMatching(anchor).workArea
    const gap = 8
    const fitsLeft = anchor.x - gap - width >= area.x
    const x = fitsLeft ? anchor.x - gap - width : anchor.x + anchor.width + gap
    const y = anchor.y + anchor.height / 2 - height / 2
    return this.fitBoundsToDisplay({ x: Math.round(x), y: Math.round(y), width, height })
  }

  reloadWhatsApp(): void {
    this.loadStartedAt = Date.now()
    this.setStatus(this.createStatus('loading', 'Carregando WhatsApp Web'))
    this.whatsappView?.webContents.setUserAgent(WHATSAPP_BROWSER_USER_AGENT)
    this.whatsappView?.webContents.loadURL(WHATSAPP_URL, {
      userAgent: this.getDesktopChromeUserAgent()
    })
    this.scheduleLoadTimeout()
  }

  // Recarrega e espera o documento novo (o antigo, ainda logado, sai da tela).
  async reloadWhatsAppAndWait(timeoutMs = 15_000): Promise<void> {
    const webContents = this.whatsappView?.webContents
    if (!webContents || webContents.isDestroyed()) {
      return
    }
    const loaded = new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, timeoutMs)
      webContents.once('dom-ready', () => {
        clearTimeout(timer)
        resolve()
      })
    })
    this.reloadWhatsApp()
    await loaded
  }

  markSessionCleared(): void {
    this.setStatus(this.createStatus('session-cleared', 'Sessão limpa', 'Faça login novamente pelo QR Code.'))
  }

  async applyPreferences(preferences: AppPreferences): Promise<void> {
    if (!this.mainWindow) {
      return
    }

    const panelMode = resolveWhatsAppPanelMode(preferences)

    if (panelMode === 'contacts' && this.currentPanel !== 'contacts') {
      await this.exitWhatsAppConversation()
    }

    this.mainWindow.setAlwaysOnTop(preferences.alwaysOnTop, 'floating')
    this.applyLockPrivacy(preferences)
    this.trayManager?.refreshMenu()
    applyNativeTheme(preferences.theme)
    this.syncBackgroundColors()

    this.applyPanelWindowMode(panelMode)

    this.mainWindow.webContents.send(IPC.preferencesChanged, preferences)
    await this.applyWhatsAppTheme(preferences.theme)
    await this.applyWhatsAppPanelMode(panelMode)
    await this.applyWhatsAppQuickSwitch(preferences)
  }

  // Tab alterna o foco entre a barra do app e o WhatsApp. Na barra, o foco vai
  // para o botão de Configurações.
  private async focusHeaderArea(): Promise<void> {
    const webContents = this.mainWindow?.webContents
    if (!webContents || webContents.isDestroyed()) {
      return
    }
    webContents.focus()
    try {
      await webContents.executeJavaScript(
        `(() => { const button = document.querySelector('.toolbar button[aria-label^="Configurações"]'); if (button) button.focus(); })()`,
        true
      )
    } catch (error) {
      logger.warn('Falha ao levar o foco para a barra do app', error)
    }
  }

  // No WhatsApp: na grade, o foco fica pronto para as setas (sai da busca ou de
  // outro campo); numa conversa, vai para o campo de digitação. Menus e
  // diálogos abertos do WhatsApp ficam como estão.
  async focusWhatsAppArea(): Promise<void> {
    const webContents = this.whatsappView?.webContents
    if (this.locked || !webContents || webContents.isDestroyed()) {
      return
    }
    webContents.focus()
    try {
      await webContents.executeJavaScript(
        `(() => {
          const visible = (element) => { const box = element.getBoundingClientRect(); return box.width > 0 && box.height > 0; };
          if (Array.from(document.querySelectorAll('[role="menu"], [role="dialog"], [aria-modal="true"]')).some(visible)) return;
          const panel = document.documentElement.getAttribute('data-bitwhat-panel');
          const active = document.activeElement;
          if (panel === 'contacts') {
            if (active instanceof Element && active.closest('#pane-side [role="row"]')) return;
            if (active instanceof HTMLElement && active !== document.body) active.blur();
            return;
          }
          if (panel === 'chat' || panel === 'mini-chat') {
            const box = document.querySelector('#main footer [contenteditable="true"]');
            if (!(box instanceof HTMLElement) || active === box) return;
            box.focus({ preventScroll: true });
            const selection = window.getSelection();
            if (selection) {
              const range = document.createRange();
              range.selectNodeContents(box);
              range.collapse(false);
              selection.removeAllRanges();
              selection.addRange(range);
            }
          }
        })()`,
        true
      )
    } catch (error) {
      logger.warn('Falha ao levar o foco para o WhatsApp', error)
    }
  }

  showShortcuts(): void {
    this.mainWindow?.webContents.send(IPC.showShortcuts)
  }

  getRecents(): RecentChat[] {
    return this.recents.map((recent) => ({ ...recent }))
  }

  // Abre uma conversa da barra de recentes (índice na lista da página).
  async openRecentChat(index: number): Promise<void> {
    const webContents = this.whatsappView?.webContents
    if (!webContents || webContents.isDestroyed() || this.locked) {
      return
    }
    try {
      await webContents.executeJavaScript(`window.__bitWhatQuickSwitch?.open(${Math.floor(index)})`, true)
    } catch (error) {
      logger.warn('Falha ao abrir conversa recente', error)
    }
  }

  setChromeHeight(height: number): void {
    const clamped = Math.max(48, Math.min(MAX_CHROME_HEIGHT, Math.round(height)))
    if (this.chromeHeight === clamped) {
      return
    }

    this.chromeHeight = clamped
    this.settingsStore.setChromeHeight(clamped)

    if (this.currentPanel === 'mini-chat' && this.mainWindow) {
      const minimum = this.getMinimumWindowSize('mini-chat')
      this.mainWindow.setMinimumSize(minimum.width, minimum.height)
      this.mainWindow.setContentSize(MINI_WINDOW_WIDTH, minimum.height, true)
    }

    this.updateWhatsAppBounds()
  }

  setQuitting(value: boolean): void {
    this.isQuitting = value
  }

  quit(): void {
    this.unregisterGlobalShortcuts()
    this.clearLoadTimeout()
    this.isQuitting = true
    app.quit()
  }

  private async loadRenderer(): Promise<void> {
    if (!this.mainWindow) {
      return
    }

    const rendererUrl = process.env['ELECTRON_RENDERER_URL']
    if (rendererUrl) {
      await this.mainWindow.loadURL(rendererUrl)
      return
    }

    await this.mainWindow.loadFile(path.join(__dirname, '../renderer/index.html'))
  }

  private createWhatsappView(): void {
    if (!this.mainWindow) {
      return
    }

    this.whatsappView = new BrowserView({
      webPreferences: {
        preload: path.join(__dirname, '../preload/whatsapp.js'),
        partition: WHATSAPP_PARTITION,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        webSecurity: true,
        spellcheck: true
      }
    })

    if (!this.locked) {
      this.mainWindow.setBrowserView(this.whatsappView)
    }
    this.whatsappView.webContents.setUserAgent(WHATSAPP_BROWSER_USER_AGENT)
    this.whatsappView.setBackgroundColor(getWhatsAppBackgroundColor())
    this.updateWhatsAppBounds()
    attachNavigationGuard(this.whatsappView.webContents)
    this.bindWhatsAppEvents()
  }

  private bindWindowEvents(): void {
    if (!this.mainWindow) {
      return
    }

    this.mainWindow.on('close', (event) => {
      if (this.isQuitting) {
        return
      }

      event.preventDefault()
      this.hide()
    })

    this.mainWindow.on('resize', () => {
      this.scheduleResizeUpdate()
    })

    this.mainWindow.on('move', () => {
      if (this.dockedToBubble && Date.now() > this.programmaticMoveUntil) {
        // O usuário arrastou a janela encaixada: a nova posição passa a valer.
        this.dockedToBubble = false
        this.boundsBeforeDock = undefined
      }
      this.scheduleBoundsSave()
    })

    // Sem foco, a economia do Chromium fica armada: se a janela for
    // minimizada ou coberta por outra, o WhatsApp passa a rodar em ritmo
    // reduzido (como uma aba em segundo plano). Visível, nada muda.
    this.mainWindow.on('blur', () => {
      this.lastBlurAt = Date.now()
      this.setBackgroundThrottling(true)
    })
    this.mainWindow.on('focus', () => {
      this.setBackgroundThrottling(false)
    })

    this.mainWindow.on('closed', () => {
      if (this.resizeRafId !== undefined) {
        rafCanceler(this.resizeRafId)
        this.resizeRafId = undefined
      }
      this.healthMonitor.dispose()
      this.memoryGuard.dispose()
      if (this.stateProbeTimer) {
        clearInterval(this.stateProbeTimer)
        this.stateProbeTimer = undefined
      }
      this.disposeThemeListener?.()
      this.disposeThemeListener = undefined
      this.mainWindow = undefined
      this.whatsappView = undefined
    })
  }

  private bindWhatsAppEvents(): void {
    const webContents = this.whatsappView?.webContents
    if (!webContents) {
      return
    }

    // O Electron não tem menu de clique direito padrão: sem isto, clicar com o
    // botão direito no campo de mensagem não oferecia "Colar" (inclusive para
    // colar imagens/arquivos na conversa). Menus próprios do WhatsApp (conversas,
    // mensagens) continuam funcionando, porque a página os trata antes.
    // Tela cheia pedida pela página (vídeo): o Electron põe a janela em tela
    // cheia e a página ocupa tudo, sem a barra do BitWhat. Ao sair, a janela
    // volta à posição e ao tamanho de antes.
    webContents.on('enter-html-full-screen', () => {
      if (!this.mainWindow) {
        return
      }
      this.htmlFullScreen = true
      this.boundsBeforeHtmlFullScreen ??= this.mainWindow.getNormalBounds()
      this.updateWhatsAppBounds()
    })
    webContents.on('leave-html-full-screen', () => {
      if (!this.mainWindow) {
        return
      }
      this.htmlFullScreen = false
      const restore = this.boundsBeforeHtmlFullScreen
      this.boundsBeforeHtmlFullScreen = undefined
      if (this.mainWindow.isFullScreen()) {
        this.mainWindow.setFullScreen(false)
      }
      this.updateWhatsAppBounds()
      if (restore) {
        setTimeout(() => {
          if (this.mainWindow && !this.mainWindow.isDestroyed() && !this.mainWindow.isFullScreen()) {
            this.mainWindow.setBounds(this.fitBoundsToDisplay(restore))
          }
        }, 200)
      }
    })

    webContents.on('context-menu', (event, params) => {
      const template = this.buildContextMenu(webContents, params)
      if (template.length === 0) {
        return
      }

      event.preventDefault()
      const menu = Menu.buildFromTemplate(template)
      if (this.mainWindow) {
        // Posição do clique (coordenadas da view do WhatsApp, que fica abaixo da
        // barra do app), em vez da posição atual do cursor do sistema.
        menu.popup({ window: this.mainWindow, x: Math.round(params.x), y: Math.round(params.y + (this.whatsappView?.getBounds().y ?? this.chromeHeight)) })
      }
    })

    webContents.on('did-start-loading', () => {
      this.loadStartedAt = Date.now()
      this.panelCssKey = undefined
      this.themeCssKey = undefined
      this.loginCssKey = undefined
      this.chatGridCssKey = undefined
      this.downloadPromoCssKey = undefined
      this.quickSwitchCssKey = undefined
      this.setStatus(this.createStatus('loading', 'Carregando WhatsApp Web'))

      if (this.mainWindow?.isVisible()) {
        this.whatsappView?.webContents.setBackgroundThrottling(false)
      }
    })

    // Título do WhatsApp traz as não lidas ("(55) WhatsApp"): só o número vai
    // para o balão flutuante.
    webContents.on('page-title-updated', (_event, title) => {
      const match = /^\((\d+)\)/.exec(title)
      this.bubbleManager?.setUnread(match ? Number(match[1]) : 0)
    })

    webContents.on('dom-ready', () => {
      this.clearLoadTimeout()
      if (this.status.state === 'ready' || this.status.state === 'waiting-login') {
        this.reloadAttempts = 0
      }
      void this.applyWhatsAppTheme()
      void this.applyWhatsAppLoginScreen()
      void this.applyWhatsAppChatGrid()
      void this.applyWhatsAppDownloadPromoBlock()
      void this.applyWhatsAppQuickSwitch()
      void this.applyWhatsAppPanelMode()
      void this.applyWhatsAppNotificationMode()
      this.detectWhatsAppState()
    })

    webContents.on('did-finish-load', () => {
      this.clearLoadTimeout()
      this.memoryGuard.pageLoaded()
      this.memoryGuard.start()
      if (this.status.state === 'ready' || this.status.state === 'waiting-login') {
        this.reloadAttempts = 0
      }
      void this.applyWhatsAppTheme()
      void this.applyWhatsAppLoginScreen()
      void this.applyWhatsAppChatGrid()
      void this.applyWhatsAppDownloadPromoBlock()
      void this.applyWhatsAppQuickSwitch()
      void this.applyWhatsAppPanelMode()
      void this.applyWhatsAppNotificationMode()
      this.detectWhatsAppState()
    })

    webContents.on('did-fail-load', (_event, errorCode, errorDescription, validatedUrl, isMainFrame) => {
      if (!isMainFrame || errorCode === -3) {
        return
      }

      this.clearLoadTimeout()
      logger.warn(`Falha ao carregar WhatsApp Web (${errorCode}) em ${validatedUrl}: ${errorDescription}`)
      this.setStatus(
        this.createStatus('connection-error', 'Erro de conexão', 'Não foi possível carregar o WhatsApp Web.')
      )
    })

    webContents.on('render-process-gone', (_event, details) => {
      logger.warn(`Processo do WhatsApp finalizado: ${details.reason} (código ${details.exitCode})`)
      this.clearUnresponsiveTimer()
      this.recoverFromCrash()
    })

    webContents.on('unresponsive', () => {
      logger.warn('WhatsApp parou de responder')
      this.clearUnresponsiveTimer()
      this.unresponsiveTimer = setTimeout(() => {
        this.unresponsiveTimer = undefined
        logger.warn(`WhatsApp sem responder há ${UNRESPONSIVE_RELOAD_MS / 1000}s; reiniciando o processo`)
        // Encerra o processo travado; 'render-process-gone' cuida de recarregar.
        webContents.forcefullyCrashRenderer()
      }, UNRESPONSIVE_RELOAD_MS)
    })

    webContents.on('responsive', () => {
      if (this.unresponsiveTimer) {
        logger.info('WhatsApp voltou a responder')
      }
      this.clearUnresponsiveTimer()
    })

    webContents.on('before-input-event', (event, input) => {
      // Esc não é mais bloqueado aqui: o script do painel decide na página
      // (fecha menus/diálogos/editor ou volta aos contatos).
      if (input.key === 'F5' || (input.control && input.key.toLowerCase() === 'r')) {
        event.preventDefault()
        this.reloadWhatsApp()
        return
      }
      // Ctrl+L: bloquear (com senha definida).
      if (
        input.type === 'keyDown' &&
        input.control &&
        !input.shift &&
        !input.alt &&
        input.key.toLowerCase() === 'l' &&
        this.appLock.isEnabled()
      ) {
        event.preventDefault()
        this.appLock.lock('Ctrl+L')
        return
      }
      // Tab: foco para a barra do app (o Tab de lá devolve ao WhatsApp).
      if (
        input.type === 'keyDown' &&
        input.key === 'Tab' &&
        !input.control &&
        !input.shift &&
        !input.alt &&
        !input.meta &&
        !this.locked
      ) {
        event.preventDefault()
        void this.focusHeaderArea()
        return
      }
      // Ctrl+/ ou F1: lista de atalhos no topo do app.
      if (input.type === 'keyDown' && (input.key === 'F1' || (input.control && input.key === '/'))) {
        event.preventDefault()
        this.showShortcuts()
      }
    })

    webContents.on('console-message', (_event, _level, message) => {
      if (message.startsWith(RECENTS_PREFIX)) {
        this.updateRecents(message.slice(RECENTS_PREFIX.length))
        return
      }
      if (message === SHORTCUTS_PREFIX) {
        this.showShortcuts()
        return
      }
      if (message === NOTIFICATION_CLICK_MESSAGE) {
        void this.openFromNotification()
        return
      }
      if (message.startsWith(KEY_REQUEST_PREFIX)) {
        if (message.slice(KEY_REQUEST_PREFIX.length) === 'Enter') {
          void this.sendListEnter()
        }
        return
      }

      const diagnosticPrefix = '__BITWHAT_PANEL_DIAG__:'
      if (message.startsWith(diagnosticPrefix)) {
        logger.diagnostic(`Painel WhatsApp: ${message.slice(diagnosticPrefix.length)}`)
        return
      }

      const prefix = '__BITWHAT_PANEL__:'
      if (!message.startsWith(prefix)) {
        return
      }

      const nextPanelMode = message.slice(prefix.length)
      if (nextPanelMode !== 'contacts' && nextPanelMode !== 'chat' && nextPanelMode !== 'mini-chat' && nextPanelMode !== 'image') {
        return
      }

      if (nextPanelMode === 'image') {
        if (this.currentPanel !== 'image') {
          this.panelBeforeImage = this.currentPanel
          this.applyPanelWindowMode('image')
          void this.applyWhatsAppPanelMode('image')
        }
        return
      }

      if (this.currentPanel === 'image') {
        const panelToRestore = this.panelBeforeImage ?? resolveWhatsAppPanelMode(this.settingsStore.getPreferences())
        this.panelBeforeImage = undefined
        this.applyPanelWindowMode(panelToRestore)
        void this.applyWhatsAppPanelMode(panelToRestore)
        return
      }

      const preferences = this.settingsStore.updatePreferences({
        whatsappPanel: nextPanelMode === 'contacts' ? 'contacts' : 'chat',
        ...(nextPanelMode === 'mini-chat' ? { chatFormat: 'mini' as const } : {})
      })
      void this.applyPreferences(preferences)
    })
  }

  private loadWhatsApp(): void {
    this.loadStartedAt = Date.now()
    this.setStatus(this.createStatus('loading', 'Carregando WhatsApp Web'))
    this.whatsappView?.webContents.setUserAgent(WHATSAPP_BROWSER_USER_AGENT)
    this.whatsappView?.webContents.loadURL(WHATSAPP_URL, {
      userAgent: this.getDesktopChromeUserAgent()
    })
    this.scheduleLoadTimeout()
  }

  private async detectWhatsAppState(): Promise<void> {
    const webContents = this.whatsappView?.webContents
    if (!webContents || webContents.isDestroyed()) {
      return
    }

    try {
      const state = (await webContents.executeJavaScript(
        `(() => {
          const pageText = document.body?.innerText || '';
          const hasChatList = Boolean(
            document.querySelector('#pane-side, [data-testid="chat-list"], [aria-label="Chat list"], [aria-label="Lista de conversas"]')
          );
          const hasQrCandidate = Boolean(
            document.querySelector('[data-testid="qrcode"], canvas[aria-label], div[data-ref]')
          );
          const unsupportedBrowser = /funciona no Google Chrome|update Google Chrome|atualize o Chrome/i.test(pageText);
          return { hasChatList, hasQrCandidate, unsupportedBrowser };
        })()`,
        true
      )) as { hasChatList?: boolean; hasQrCandidate?: boolean; unsupportedBrowser?: boolean }

      if (state.hasChatList) {
        if (this.status.state !== 'ready') {
          this.setStatus(this.createStatus('ready', 'WhatsApp carregado'))
        }
        return
      }

      if (state.unsupportedBrowser) {
        this.setStatus(
          this.createStatus(
            'unsupported-browser',
            'Navegador recusado',
            'O WhatsApp Web recusou a identidade do Chromium embutido. Recarregue após atualizar o app.'
          )
        )
        return
      }

      if (state.hasQrCandidate) {
        if (this.status.state !== 'waiting-login') {
          this.setStatus(this.createStatus('waiting-login', 'Aguardando login/QR Code'))
        }
        return
      }

      // Tela de carregamento do próprio WhatsApp: mantém o estado atual e a
      // sondagem periódica tenta de novo, até o limite de segurança.
      if (Date.now() - this.loadStartedAt < STATE_FALLBACK_READY_MS) {
        return
      }

      this.setStatus(this.createStatus('ready', 'WhatsApp carregado'))
    } catch (error) {
      logger.warn('Falha na detecção mínima de estado do WhatsApp', error)
      this.setStatus(this.createStatus('ready', 'WhatsApp carregado'))
    }
  }

  private buildContextMenu(webContents: WebContents, params: ContextMenuParams): MenuItemConstructorOptions[] {
    const sections: MenuItemConstructorOptions[][] = []
    const { editFlags } = params

    if (params.isEditable && params.misspelledWord) {
      const suggestions: MenuItemConstructorOptions[] = params.dictionarySuggestions.slice(0, 5).map((suggestion) => ({
        label: suggestion,
        click: () => webContents.replaceMisspelling(suggestion)
      }))
      suggestions.push({
        label: 'Adicionar ao dicionário',
        click: () => webContents.session.addWordToSpellCheckerDictionary(params.misspelledWord)
      })
      sections.push(suggestions)
    }

    if (params.isEditable) {
      sections.push([
        { label: 'Desfazer', accelerator: 'CommandOrControl+Z', enabled: editFlags.canUndo, click: () => webContents.undo() },
        { label: 'Refazer', accelerator: 'CommandOrControl+Y', enabled: editFlags.canRedo, click: () => webContents.redo() }
      ])
      sections.push([
        { label: 'Recortar', accelerator: 'CommandOrControl+X', enabled: editFlags.canCut, click: () => webContents.cut() },
        { label: 'Copiar', accelerator: 'CommandOrControl+C', enabled: editFlags.canCopy, click: () => webContents.copy() },
        // Sempre habilitado: com imagem/arquivo na área de transferência o
        // Chromium pode não sinalizar canPaste, mas o WhatsApp aceita a colagem.
        { label: 'Colar', accelerator: 'CommandOrControl+V', click: () => webContents.paste() },
        { label: 'Selecionar tudo', accelerator: 'CommandOrControl+A', click: () => webContents.selectAll() }
      ])
    } else if (params.selectionText.trim()) {
      sections.push([{ label: 'Copiar', accelerator: 'CommandOrControl+C', click: () => webContents.copy() }])
    }

    if (params.linkURL && !params.linkURL.startsWith('blob:')) {
      const linkURL = params.linkURL
      sections.push([
        { label: 'Abrir link no navegador', click: () => void openExternalSafely(linkURL) },
        { label: 'Copiar link', click: () => clipboard.writeText(linkURL) }
      ])
    }

    if (params.mediaType === 'image' && params.hasImageContents) {
      sections.push(this.buildImageMenuItems(webContents, params))
    }

    return sections.flatMap((section, index) =>
      index === 0 ? section : [{ type: 'separator' as const }, ...section]
    )
  }

  private buildImageMenuItems(webContents: WebContents, params: ContextMenuParams): MenuItemConstructorOptions[] {
    const imageUrl = params.srcURL
    const suggestedFilename = getImageFilename(params.suggestedFilename, imageUrl)

    return [
      {
        label: 'Copiar imagem',
        click: () => webContents.copyImageAt(params.x, params.y)
      },
      {
        label: 'Salvar imagem como…',
        enabled: Boolean(imageUrl),
        click: () => {
          const whatsappSession = webContents.session
          let cleanupTimer: NodeJS.Timeout | undefined
          const cleanup = () => {
            whatsappSession.removeListener('will-download', onWillDownload)
            if (cleanupTimer) {
              clearTimeout(cleanupTimer)
            }
          }
          const onWillDownload = (_downloadEvent: Electron.Event, item: DownloadItem, sourceWebContents: WebContents) => {
            if (sourceWebContents !== webContents || item.getURL() !== imageUrl) {
              return
            }

            const filename = /\.(avif|bmp|gif|jpe?g|png|tiff?|webp)$/i.test(suggestedFilename)
              ? suggestedFilename
              : `${suggestedFilename}.${getImageExtension(item.getMimeType())}`

            item.setSaveDialogOptions({
              title: 'Salvar imagem',
              defaultPath: filename,
              filters: [
                {
                  name: 'Imagens',
                  extensions: ['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'avif', 'tif', 'tiff']
                },
                { name: 'Todos os arquivos', extensions: ['*'] }
              ]
            })
            cleanup()
          }

          whatsappSession.on('will-download', onWillDownload)
          cleanupTimer = setTimeout(cleanup, 30_000)
          cleanupTimer.unref()

          try {
            webContents.downloadURL(imageUrl)
          } catch (error) {
            cleanup()
            logger.warn(`Não foi possível iniciar o download da imagem: ${String(error)}`)
          }
        }
      }
    ]
  }

  private recoverFromCrash(): void {
    const now = Date.now()
    this.crashTimes = this.crashTimes.filter((time) => now - time < CRASH_RECOVERY_WINDOW_MS)
    this.crashTimes.push(now)

    if (this.crashTimes.length > MAX_CRASH_RECOVERIES) {
      logger.error(`WhatsApp caiu ${this.crashTimes.length} vezes em 10 min; recuperação automática suspensa`)
      this.setStatus(
        this.createStatus(
          'connection-error',
          'WhatsApp parou',
          'O WhatsApp caiu várias vezes seguidas. Clique em Tentar novamente.'
        )
      )
      return
    }

    logger.info(`Recuperando WhatsApp após queda (${this.crashTimes.length}/${MAX_CRASH_RECOVERIES})`)
    this.setStatus(this.createStatus('loading', 'Recuperando WhatsApp'))
    setTimeout(() => {
      if (this.whatsappView && !this.whatsappView.webContents.isDestroyed()) {
        this.reloadWhatsApp()
      }
    }, CRASH_RECOVERY_DELAY_MS)
  }

  private clearUnresponsiveTimer(): void {
    if (this.unresponsiveTimer) {
      clearTimeout(this.unresponsiveTimer)
      this.unresponsiveTimer = undefined
    }
  }

  private setStatus(status: WhatsAppStatus): void {
    this.status = status
    this.mainWindow?.webContents.send(IPC.statusChanged, status)
    this.trayManager?.updateStatus(status.state)
    this.updateStateProbe()
    this.healthMonitor.setActive(status.state === 'ready')
  }

  private updateStateProbe(): void {
    const pending =
      this.status.state === 'initializing' ||
      this.status.state === 'loading' ||
      this.status.state === 'waiting-login' ||
      this.status.state === 'session-cleared'

    if (pending && !this.stateProbeTimer) {
      this.stateProbeTimer = setInterval(() => void this.detectWhatsAppState(), STATE_PROBE_INTERVAL_MS)
      this.stateProbeTimer.unref()
      return
    }

    if (!pending && this.stateProbeTimer) {
      clearInterval(this.stateProbeTimer)
      this.stateProbeTimer = undefined
    }
  }

  private async applyWhatsAppPanelMode(panel = resolveWhatsAppPanelMode(this.settingsStore.getPreferences())): Promise<void> {
    const webContents = this.whatsappView?.webContents
    if (!webContents || webContents.isDestroyed()) {
      return
    }

    try {
      if (!this.panelCssKey) {
        this.panelCssKey = await webContents.insertCSS(WHATSAPP_PANEL_CSS)
      }

      await webContents.executeJavaScript(createEnableWhatsAppPanelScript(panel), true)
    } catch (error) {
      logger.warn('Falha ao aplicar modo de painel do WhatsApp', error)
    }
  }

  private async applyWhatsAppTheme(theme: ThemePreference = this.settingsStore.getPreferences().theme): Promise<void> {
    const webContents = this.whatsappView?.webContents
    if (!webContents || webContents.isDestroyed()) {
      return
    }

    try {
      if (!this.themeCssKey) {
        this.themeCssKey = await webContents.insertCSS(WHATSAPP_THEME_CSS)
      }

      await webContents.executeJavaScript(createApplyWhatsAppThemeScript(theme), true)
    } catch (error) {
      logger.warn('Falha ao aplicar tema do WhatsApp', error)
    }
  }

  private async applyWhatsAppDownloadPromoBlock(): Promise<void> {
    const webContents = this.whatsappView?.webContents
    if (!webContents || webContents.isDestroyed()) {
      return
    }

    try {
      if (!this.downloadPromoCssKey) {
        this.downloadPromoCssKey = await webContents.insertCSS(WHATSAPP_DOWNLOAD_PROMO_CSS)
      }

      await webContents.executeJavaScript(createWhatsAppDownloadPromoScript(), true)
    } catch (error) {
      logger.warn('Falha ao aplicar o bloqueio do aviso de download', error)
    }
  }

  private async applyWhatsAppQuickSwitch(preferences = this.settingsStore.getPreferences()): Promise<void> {
    const webContents = this.whatsappView?.webContents
    if (!webContents || webContents.isDestroyed()) {
      return
    }

    try {
      if (!this.quickSwitchCssKey) {
        this.quickSwitchCssKey = await webContents.insertCSS(WHATSAPP_QUICK_SWITCH_CSS + WHATSAPP_MESSAGE_NAV_CSS)
      }

      await webContents.executeJavaScript(
        createWhatsAppQuickSwitchScript({ recentChats: preferences.recentChats, typeToSearch: preferences.typeToSearch }),
        true
      )
      await webContents.executeJavaScript(createWhatsAppMessageNavScript(), true)
      await webContents.executeJavaScript(createWhatsAppMenuFitScript(), true)
    } catch (error) {
      logger.warn('Falha ao aplicar a troca rápida de conversas', error)
    }
  }

  // Lista de recentes vinda da página: só nomes, mantida em memória e repassada
  // à barra do app. Nunca vai para o log nem para o disco.
  private updateRecents(payload: string): void {
    let parsed: unknown
    try {
      parsed = JSON.parse(payload)
    } catch {
      return
    }
    if (!Array.isArray(parsed)) {
      return
    }
    const recents: RecentChat[] = parsed
      .filter(
        (item): item is RecentChat =>
          Boolean(item) && typeof item.name === 'string' && item.name.length > 0 && typeof item.current === 'boolean'
      )
      .slice(0, 10)
      .map((item) => ({ name: item.name.slice(0, 120), current: item.current }))
    this.recents = recents
    this.mainWindow?.webContents.send(IPC.recentsChanged, this.getRecents())
  }

  // Enter de verdade (o WhatsApp ignora eventos sintéticos) para abrir a
  // conversa com foco na lista. Só se o foco estiver mesmo num cartão da lista:
  // nunca no campo de mensagem, onde o Enter enviaria texto.
  private async sendListEnter(): Promise<void> {
    const webContents = this.whatsappView?.webContents
    if (!webContents || webContents.isDestroyed()) {
      return
    }
    try {
      const focusedOnRow = (await webContents.executeJavaScript(
        `(() => { const el = document.activeElement; return Boolean(el && !el.isContentEditable && el.closest('#pane-side [role="row"]')); })()`,
        true
      )) as boolean
      if (!focusedOnRow) {
        return
      }
      webContents.focus()
      webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Enter' })
      webContents.sendInputEvent({ type: 'char', keyCode: String.fromCharCode(13) })
      webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Enter' })
    } catch (error) {
      logger.warn('Falha ao abrir conversa pela lista', error)
    }
  }

  private async applyWhatsAppChatGrid(): Promise<void> {
    const webContents = this.whatsappView?.webContents
    if (!webContents || webContents.isDestroyed()) {
      return
    }

    try {
      if (!this.chatGridCssKey) {
        this.chatGridCssKey = await webContents.insertCSS(WHATSAPP_CHAT_GRID_CSS)
      }

      await webContents.executeJavaScript(createWhatsAppChatGridScript(), true)
    } catch (error) {
      logger.warn('Falha ao aplicar a grade de conversas', error)
    }
  }

  private async applyWhatsAppLoginScreen(): Promise<void> {
    const webContents = this.whatsappView?.webContents
    if (!webContents || webContents.isDestroyed()) {
      return
    }

    try {
      if (!this.loginCssKey) {
        this.loginCssKey = await webContents.insertCSS(WHATSAPP_LOGIN_CSS)
      }

      await webContents.executeJavaScript(createWhatsAppLoginScreenScript(), true)
    } catch (error) {
      logger.warn('Falha ao aplicar tela de login do BitWhat', error)
    }
  }

  private syncBackgroundColors(): void {
    if (this.mainWindow && !this.mainWindow.isDestroyed()) {
      this.mainWindow.setBackgroundColor(getWindowBackgroundColor())
    }

    if (this.whatsappView && !this.whatsappView.webContents.isDestroyed()) {
      this.whatsappView.setBackgroundColor(getWhatsAppBackgroundColor())
    }
  }

  private async exitWhatsAppConversation(): Promise<void> {
    const webContents = this.whatsappView?.webContents
    if (!webContents || webContents.isDestroyed()) {
      return
    }

    try {
      this.allowProgrammaticEscape = true
      webContents.focus()
      webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' })
      webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Escape' })
      await new Promise((resolve) => setTimeout(resolve, 90))
    } catch (error) {
      logger.warn('Falha ao sair da conversa antes de abrir contatos', error)
    } finally {
      this.allowProgrammaticEscape = false
    }
  }

  private createStatus(state: WhatsAppStatus['state'], label: string, detail?: string): WhatsAppStatus {
    const status: WhatsAppStatus = {
      state,
      label,
      updatedAt: new Date().toISOString()
    }

    if (detail !== undefined) {
      status.detail = detail
    }

    return status
  }

  private getInitialBounds(): Rectangle {
    const savedBounds = this.settingsStore.getWindowBounds()
    if (savedBounds) {
      return this.fitBoundsToDisplay({
        ...savedBounds,
        width: DEFAULT_PANEL_WIDTH,
        height: DEFAULT_PANEL_HEIGHT
      })
    }

    const display = screen.getPrimaryDisplay()
    return {
      width: DEFAULT_PANEL_WIDTH,
      height: DEFAULT_PANEL_HEIGHT,
      x: display.workArea.x + display.workArea.width - DEFAULT_PANEL_WIDTH - DEFAULT_MARGIN,
      y: display.workArea.y + display.workArea.height - DEFAULT_PANEL_HEIGHT - DEFAULT_MARGIN
    }
  }

  private fitBoundsToDisplay(bounds: Rectangle): Rectangle {
    const display = screen.getDisplayMatching(bounds)
    const area = display.workArea
    const minimum = this.getMinimumWindowSize()
    const width = Math.max(minimum.width, Math.min(bounds.width, area.width))
    const height = Math.max(minimum.height, Math.min(bounds.height, area.height))

    return {
      width,
      height,
      x: Math.max(area.x, Math.min(bounds.x, area.x + area.width - width)),
      y: Math.max(area.y, Math.min(bounds.y, area.y + area.height - height))
    }
  }

  private ensureVisibleOnDisplay(): void {
    if (!this.mainWindow) {
      return
    }

    const bounds = this.mainWindow.getBounds()
    this.mainWindow.setBounds(this.fitBoundsToDisplay(bounds))
  }

  private applyPanelWindowMode(panel: WhatsAppPanelMode): void {
    if (!this.mainWindow) {
      return
    }

    if (panel === 'image') {
      if (this.currentPanel !== 'image') {
        this.boundsBeforeImage = this.captureBounds()
      }

      this.currentPanel = panel
      this.mainWindow.setMinimumSize(MIN_WIDTH, MIN_HEIGHT)

      const bounds = this.mainWindow.getBounds()
      const area = screen.getDisplayMatching(bounds).workArea
      const imageBounds = this.fitBoundsToDisplay({
        ...bounds,
        width: Math.min(IMAGE_WINDOW_WIDTH, area.width),
        height: Math.min(IMAGE_WINDOW_HEIGHT, area.height)
      })
      this.mainWindow.setBounds(imageBounds, true)
      this.updateWhatsAppBounds()
      this.ensureVisibleOnDisplay()
      return
    }

    if (this.currentPanel === 'image') {
      this.currentPanel = panel
      const minimum = this.getMinimumWindowSize(panel)
      this.mainWindow.setMinimumSize(minimum.width, minimum.height)

      if (this.boundsBeforeImage) {
        this.restoreBounds(this.fitBoundsToDisplay(this.boundsBeforeImage))
      }

      this.boundsBeforeImage = undefined
      this.updateWhatsAppBounds()
      this.ensureVisibleOnDisplay()
      return
    }

    if (panel === 'mini-chat') {
      if (this.currentPanel !== 'mini-chat') {
        this.boundsBeforeMini = this.captureBounds()
      }

      this.currentPanel = panel
      const minimum = this.getMinimumWindowSize(panel)
      this.mainWindow.setMinimumSize(minimum.width, minimum.height)

      this.mainWindow.setContentSize(MINI_WINDOW_WIDTH, minimum.height, true)
      this.updateWhatsAppBounds()
      this.ensureVisibleOnDisplay()
      return
    }

    const wasMini = this.currentPanel === 'mini-chat'
    this.currentPanel = panel
    this.mainWindow.setMinimumSize(MIN_WIDTH, MIN_HEIGHT)

    if (wasMini && this.boundsBeforeMini) {
      this.restoreBounds(this.fitBoundsToDisplay(this.boundsBeforeMini))
      this.updateWhatsAppBounds()
      this.boundsBeforeMini = undefined
      this.ensureVisibleOnDisplay()
    }
  }

  // Em monitor com escala fracionária (ex.: 150%) o Electron arredonda a
  // conversão DIP <-> pixels e a janela voltava 2 px maior a cada abertura do
  // editor de mídia. Confere o tamanho obtido e compensa a diferença uma vez.
  private restoreBounds(target: Rectangle): void {
    if (!this.mainWindow) {
      return
    }

    this.lastRestoredBounds = { ...target }
    this.mainWindow.setBounds(target)
    const actual = this.mainWindow.getBounds()
    const dw = actual.width - target.width
    const dh = actual.height - target.height
    if ((dw !== 0 || dh !== 0) && Math.abs(dw) <= 4 && Math.abs(dh) <= 4) {
      this.mainWindow.setBounds({ ...target, width: target.width - dw, height: target.height - dh })
    }
  }

  // Lê os bounds atuais; se diferem do último restaurado só pelo arredondamento
  // (até 4 px), usa o restaurado, para o erro não acumular a cada ciclo.
  private captureBounds(): Rectangle {
    const current = this.mainWindow?.getBounds() ?? { x: 0, y: 0, width: 0, height: 0 }
    const last = this.lastRestoredBounds
    if (
      last &&
      Math.abs(current.x - last.x) <= 4 &&
      Math.abs(current.y - last.y) <= 4 &&
      Math.abs(current.width - last.width) <= 4 &&
      Math.abs(current.height - last.height) <= 4
    ) {
      return { ...last }
    }

    return current
  }

  private getMinimumWindowSize(panel = this.currentPanel): { width: number; height: number } {
    if (panel === 'mini-chat') {
      return {
        width: MINI_MIN_WIDTH,
        height: Math.max(MINI_MIN_HEIGHT, this.chromeHeight + MINI_VIEW_HEIGHT)
      }
    }

    return {
      width: MIN_WIDTH,
      height: MIN_HEIGHT
    }
  }

  private updateWhatsAppBounds(): void {
    if (!this.mainWindow || !this.whatsappView) {
      return
    }

    const [width = 0, height = 0] = this.mainWindow.getContentSize()
    const top = this.htmlFullScreen ? 0 : this.chromeHeight
    this.whatsappView.setBounds({
      x: 0,
      y: top,
      width,
      height: Math.max(120, height - top)
    })
  }

  private scheduleBoundsSave(): void {
    if (
      !this.mainWindow ||
      this.mainWindow.isMinimized() ||
      this.mainWindow.isFullScreen() ||
      this.htmlFullScreen ||
      this.dockedToBubble ||
      this.currentPanel === 'mini-chat' ||
      this.currentPanel === 'image'
    ) {
      return
    }

    if (this.saveBoundsTimer) {
      clearTimeout(this.saveBoundsTimer)
    }

    this.saveBoundsTimer = setTimeout(() => {
      if (!this.mainWindow || this.dockedToBubble || this.mainWindow.isFullScreen()) {
        return
      }

      const bounds = this.mainWindow.getBounds()
      this.settingsStore.setWindowBounds(bounds)
    }, 350)
  }

  private getDesktopChromeUserAgent(): string {
    return this.sessionManager.getSession().getUserAgent()
  }

  private scheduleResizeUpdate(): void {
    if (this.resizeRafId !== undefined) {
      return
    }

    this.resizeRafId = rafScheduler(() => {
      this.resizeRafId = undefined
      this.updateWhatsAppBounds()
      this.scheduleBoundsSave()
    })
  }

  private scheduleLoadTimeout(): void {
    this.clearLoadTimeout()
    this.loadTimeoutTimer = setTimeout(() => {
      this.handleLoadTimeout()
    }, LOAD_TIMEOUT_MS)
  }

  private clearLoadTimeout(): void {
    if (this.loadTimeoutTimer) {
      clearTimeout(this.loadTimeoutTimer)
      this.loadTimeoutTimer = undefined
    }
  }

  private handleLoadTimeout(): void {
    if (this.status.state === 'ready' || this.status.state === 'waiting-login') {
      return
    }

    this.reloadAttempts += 1
    logger.warn(`Timeout de carregamento. Tentativa ${this.reloadAttempts}/${MAX_RELOAD_ATTEMPTS}`)

    if (this.reloadAttempts >= MAX_RELOAD_ATTEMPTS) {
      this.setStatus(
        this.createStatus(
          'connection-error',
          'Erro de conexão',
          'Não foi possível carregar o WhatsApp Web após várias tentativas. Verifique sua conexão.'
        )
      )
      return
    }

    this.reloadWhatsApp()
  }

  private setBackgroundThrottling(enabled: boolean): void {
    try {
      this.whatsappView?.webContents.setBackgroundThrottling(enabled)
      this.mainWindow?.webContents.setBackgroundThrottling(enabled)
      if (this.backgroundThrottling !== enabled) {
        this.backgroundThrottling = enabled
        logger.diagnostic(`Background throttling ${enabled ? 'ativado' : 'desativado'}`)
      }
    } catch (error) {
      logger.warn('Falha ao ajustar background throttling', error)
    }
  }

  private registerGlobalShortcuts(): void {
    const toggleRegistered = globalShortcut.register(SHORTCUT_TOGGLE_WINDOW, () => {
      this.toggle()
    })

    if (!toggleRegistered) {
      logger.warn(`Falha ao registrar atalho global: ${SHORTCUT_TOGGLE_WINDOW}`)
    }

    const reloadRegistered = globalShortcut.register(SHORTCUT_RELOAD_WHATSAPP, () => {
      this.reloadWhatsApp()
    })

    if (!reloadRegistered) {
      logger.warn(`Falha ao registrar atalho global: ${SHORTCUT_RELOAD_WHATSAPP}`)
    }

    logger.info('Atalhos globais registrados')
  }

  private unregisterGlobalShortcuts(): void {
    globalShortcut.unregister(SHORTCUT_TOGGLE_WINDOW)
    globalShortcut.unregister(SHORTCUT_RELOAD_WHATSAPP)
    globalShortcut.unregisterAll()
    logger.info('Atalhos globais removidos')
  }
}
