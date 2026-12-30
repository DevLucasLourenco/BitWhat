import { app, powerMonitor, type WebContents } from 'electron'
import { logger } from './logger'

// A página do WhatsApp Web cresce com o tempo: medido no app, o processo dela
// foi de ~480 MB (recém-aberto) para ~715 MB em 42 h, e nem coleta de lixo nem
// opções do Chromium/V8 devolvem isso. Recarregar a página devolve.
//
// A cada 5 min mede a memória privada do processo do WhatsApp. A base é a menor
// medida entre 10 e 60 min depois de carregar. Com a página aberta há 2 h ou
// mais e acima de base + 200 MB (mínimo 650 MB), recarrega, mas só em momento
// seguro:
// - BitWhat bloqueado, ou janela sem foco e Windows sem uso há 10 min; e
// - campo de mensagem vazio, sem rascunho na lista e sem editor de mídia aberto.

const CHECK_INTERVAL_MS = 5 * 60_000
const BASELINE_FROM_MS = 10 * 60_000
const BASELINE_UNTIL_MS = 60 * 60_000
const MIN_PAGE_AGE_MS = 2 * 60 * 60_000
const GROWTH_LIMIT_MB = 200
const MIN_LIMIT_MB = 650
const IDLE_SECONDS = 10 * 60
const PAGE_CHECK_TIMEOUT_MS = 3000

// Só devolve verdadeiro/falso: nenhum texto sai da página.
const PAGE_SAFE_SCRIPT = `(() => {
  if (document.documentElement.getAttribute('data-bitwhat-panel') === 'image') return false;
  const composer = document.querySelector('#main footer [contenteditable="true"]');
  if (composer && (composer.textContent || '').trim()) return false;
  const draft = Array.from(document.querySelectorAll('#pane-side [role="row"] span')).some((span) =>
    span.children.length === 0 && /^(rascunho|draft)\\b/i.test((span.textContent || '').trim())
  );
  return !draft;
})()`

export interface MemoryGuardDeps {
  getWebContents: () => WebContents | undefined
  isEnabled: () => boolean
  isLocked: () => boolean
  isWindowFocused: () => boolean
  reload: () => void
}

export class WhatsAppMemoryGuard {
  private timer?: NodeJS.Timeout | undefined
  private pageLoadedAt = Date.now()
  private baselineMB?: number | undefined

  constructor(private readonly deps: MemoryGuardDeps) {}

  start(): void {
    this.timer ??= setInterval(() => void this.check(), CHECK_INTERVAL_MS)
  }

  dispose(): void {
    if (this.timer) {
      clearInterval(this.timer)
      this.timer = undefined
    }
  }

  // Página nova (carga, recarga ou recuperação após queda): recomeça a base.
  pageLoaded(): void {
    this.pageLoadedAt = Date.now()
    this.baselineMB = undefined
  }

  private privateMB(webContents: WebContents): number | undefined {
    const pid = webContents.getOSProcessId()
    const metric = app.getAppMetrics().find((entry) => entry.pid === pid)
    if (!metric) {
      return undefined
    }
    const kilobytes = metric.memory.privateBytes ?? metric.memory.workingSetSize
    return Math.round(kilobytes / 1024)
  }

  private isSafeMoment(): boolean {
    if (this.deps.isLocked()) {
      return true
    }
    return !this.deps.isWindowFocused() && powerMonitor.getSystemIdleTime() >= IDLE_SECONDS
  }

  private async pageIsSafe(webContents: WebContents): Promise<boolean> {
    try {
      const result = await Promise.race([
        webContents.executeJavaScript(PAGE_SAFE_SCRIPT, true) as Promise<unknown>,
        new Promise<unknown>((resolve) => setTimeout(() => resolve(false), PAGE_CHECK_TIMEOUT_MS))
      ])
      return result === true
    } catch {
      return false
    }
  }

  private async check(): Promise<void> {
    const webContents = this.deps.getWebContents()
    if (!webContents || webContents.isDestroyed() || webContents.isCrashed() || webContents.isLoading()) {
      return
    }
    const current = this.privateMB(webContents)
    if (current === undefined) {
      return
    }

    const age = Date.now() - this.pageLoadedAt
    if (age >= BASELINE_FROM_MS && age <= BASELINE_UNTIL_MS) {
      this.baselineMB = Math.min(this.baselineMB ?? current, current)
    }
    if (!this.deps.isEnabled() || age < MIN_PAGE_AGE_MS) {
      return
    }

    const limit = Math.max(MIN_LIMIT_MB, (this.baselineMB ?? 0) + GROWTH_LIMIT_MB)
    if (current < limit || !this.isSafeMoment() || !(await this.pageIsSafe(webContents))) {
      return
    }

    const hours = Math.round(age / 360_000) / 10
    logger.info(`Memória: WhatsApp recarregado para liberar memória (${current} MB após ${hours} h; limite ${limit} MB)`)
    this.deps.reload()
  }
}
