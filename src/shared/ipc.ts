export const IPC = {
  getStatus: 'app:get-status',
  getPreferences: 'app:get-preferences',
  setPreferences: 'app:set-preferences',
  setChromeHeight: 'app:set-chrome-height',
  showWhatsapp: 'app:show-whatsapp',
  hideWindow: 'app:hide-window',
  reloadWhatsapp: 'app:reload-whatsapp',
  clearSession: 'app:clear-session',
  quit: 'app:quit',
  openExternal: 'app:open-external',
  statusChanged: 'whatsapp:status-changed',
  getHealth: 'whatsapp:get-health',
  healthChanged: 'whatsapp:health-changed',
  preferencesChanged: 'app:preferences-changed',
  updateReady: 'app:update-ready',
  installUpdate: 'app:install-update',
  getAppInfo: 'app:get-info',
  checkForUpdates: 'app:check-for-updates',
  openLogsFolder: 'app:open-logs-folder',
  showShortcuts: 'app:show-shortcuts',
  recentsChanged: 'whatsapp:recents-changed',
  openRecent: 'whatsapp:open-recent',
  focusWhatsapp: 'whatsapp:focus',
  // Senha do BitWhat.
  getLockState: 'lock:get-state',
  lockChanged: 'lock:changed',
  lockNow: 'lock:lock-now',
  unlock: 'lock:unlock',
  setLockPassword: 'lock:set-password',
  removeLockPassword: 'lock:remove-password',
  forgotLockPassword: 'lock:forgot-password',
  // Balão flutuante (janela própria, preload próprio).
  bubbleDragStart: 'bubble:drag-start',
  bubbleDragMove: 'bubble:drag-move',
  bubbleDragEnd: 'bubble:drag-end',
  bubbleClick: 'bubble:click',
  bubbleContextMenu: 'bubble:context-menu',
  bubbleUnread: 'bubble:unread'
} as const

export type IpcChannel = (typeof IPC)[keyof typeof IPC]

