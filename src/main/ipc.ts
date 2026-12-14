import { app, ipcMain, shell } from 'electron'
import path from 'node:path'
import { IPC } from '../shared/ipc'
import { AppPreferences } from '../shared/types'
import { openExternalSafely } from './services/navigation-guard'
import type { AppLock } from './services/app-lock'
import { SessionManager } from './services/session-manager'
import { SettingsStore } from './services/settings-store'
import { WindowManager } from './services/window-manager'
import { logger } from './services/logger'
import { checkForUpdatesNow } from './services/auto-updater'

interface IpcDependencies {
  windowManager: WindowManager
  sessionManager: SessionManager
  settingsStore: SettingsStore
  appLock: AppLock
}

export function registerIpc({ windowManager, sessionManager, settingsStore, appLock }: IpcDependencies): void {
  ipcMain.handle(IPC.getStatus, () => windowManager.getStatus())
  ipcMain.handle(IPC.getHealth, () => windowManager.getHealth())
  ipcMain.handle(IPC.getPreferences, () => settingsStore.getPreferences())
  ipcMain.handle(IPC.getAppInfo, () => ({ version: app.getVersion() }))
  ipcMain.handle(IPC.checkForUpdates, () => checkForUpdatesNow())
  ipcMain.handle(IPC.openLogsFolder, async () => {
    const error = await shell.openPath(path.join(app.getPath('userData'), 'logs'))
    if (error) {
      logger.warn(`Falha ao abrir a pasta de logs: ${error}`)
    }
  })
  ipcMain.on(IPC.openRecent, (_event, index: unknown) => {
    if (typeof index === 'number' && Number.isInteger(index) && index >= 0 && index < 10) {
      void windowManager.openRecentChat(index)
    }
  })

  ipcMain.handle(IPC.setPreferences, async (_event, preferences: Partial<AppPreferences>) => {
    // Bloqueado, a tela de senha não muda configurações.
    if (appLock.isLocked()) {
      return settingsStore.getPreferences()
    }
    const nextPreferences = settingsStore.updatePreferences(preferences ?? {})
    applyLoginItemSettings(nextPreferences)
    await windowManager.applyPreferences(nextPreferences)
    return nextPreferences
  })

  ipcMain.on(IPC.setChromeHeight, (_event, height: number) => {
    if (typeof height === 'number' && Number.isFinite(height)) {
      windowManager.setChromeHeight(height)
    }
  })

  ipcMain.on(IPC.focusWhatsapp, () => {
    void windowManager.focusWhatsAppArea()
  })
  ipcMain.handle(IPC.showWhatsapp, () => windowManager.show())
  ipcMain.handle(IPC.hideWindow, () => windowManager.hide())
  ipcMain.handle(IPC.reloadWhatsapp, () => windowManager.reloadWhatsApp())
  ipcMain.handle(IPC.openExternal, (_event, url: string) => openExternalSafely(url))

  ipcMain.handle(IPC.clearSession, async () => {
    try {
      await sessionManager.clearWhatsappSession()
      windowManager.markSessionCleared()
      windowManager.reloadWhatsApp()
      return { ok: true }
    } catch (error) {
      logger.error('Falha ao limpar sessão pelo IPC', error)
      throw error
    }
  })

  ipcMain.handle(IPC.quit, () => windowManager.quit())

  // Senha do BitWhat. A senha só trafega por aqui; nunca vai para o log.
  ipcMain.handle(IPC.getLockState, () => appLock.getState())
  ipcMain.handle(IPC.lockNow, () => {
    appLock.lock()
  })
  ipcMain.handle(IPC.unlock, (_event, password: unknown) => appLock.unlock(password))
  ipcMain.handle(IPC.setLockPassword, (_event, current: unknown, next: unknown) => appLock.setPassword(current, next))
  ipcMain.handle(IPC.removeLockPassword, (_event, current: unknown) => appLock.removePassword(current))
  ipcMain.handle(IPC.forgotLockPassword, async () => {
    if (!appLock.isEnabled()) {
      return
    }
    try {
      await sessionManager.clearWhatsappSession()
    } catch (error) {
      // Sem desconectar o WhatsApp, a senha não pode ser removida.
      logger.error('Falha ao limpar sessão em "Esqueci a senha"', error)
      throw error
    }
    // Só desbloqueia depois que a página antiga (ainda logada) saiu da tela.
    windowManager.markSessionCleared()
    await windowManager.reloadWhatsAppAndWait()
    appLock.reset()
  })
}

export function applyLoginItemSettings(preferences: AppPreferences): void {
  app.setLoginItemSettings({
    openAtLogin: preferences.startWithWindows,
    path: process.execPath,
    // Abrir oculto ao ligar o Windows depende só de "Iniciar na bandeja".
    args: preferences.startMinimized ? ['--hidden'] : []
  })
}
