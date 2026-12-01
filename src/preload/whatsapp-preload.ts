import { contextBridge } from 'electron'

// Preload exclusivo do BrowserView do WhatsApp Web.
//
// Roda antes dos scripts do WhatsApp e não expõe nenhuma API para a página.
// 1) Conteúdo das notificações (Configurações › Notificações, e o bloqueio
//    por senha com "Ocultar"). O processo principal define o modo em
//    `window.__bitWhatNotificationMode`: 'full' (como o WhatsApp manda),
//    'sender' (nome e foto de quem enviou, texto "Nova mensagem") ou
//    'hidden' (sem nome, texto nem foto).
// 2) Fazer o WhatsApp Web seguir o tema do sistema (chave
// `system-theme-mode`), que o BitWhat controla via `nativeTheme.themeSource`.
// Assim o tema escolhido no BitWhat (padrão: escuro) é aplicado automaticamente,
// mesmo que o tema tenha sido fixado como "Claro" dentro do WhatsApp.

const WHATSAPP_ORIGIN = 'https://web.whatsapp.com'
const SYSTEM_THEME_MODE_KEY = 'system-theme-mode'

try {
  if (window.location.origin === WHATSAPP_ORIGIN && window.localStorage.getItem(SYSTEM_THEME_MODE_KEY) !== 'true') {
    window.localStorage.setItem(SYSTEM_THEME_MODE_KEY, 'true')
  }
} catch {
  // Armazenamento indisponível: o WhatsApp mantém o tema que já tinha.
}

try {
  contextBridge.executeInMainWorld({
    func: () => {
      const w = window as unknown as {
        __bitWhatNotificationMode?: string
        Notification?: typeof Notification
        ServiceWorkerRegistration?: typeof ServiceWorkerRegistration
      }
      const mask = (title: string, options?: NotificationOptions): [string, NotificationOptions | undefined] => {
        const mode = w.__bitWhatNotificationMode
        if (mode !== 'sender' && mode !== 'hidden') {
          return [title, options]
        }
        const masked: NotificationOptions = { ...(options ?? {}), body: 'Nova mensagem' }
        // A imagem grande pode ser a prévia de uma foto recebida.
        delete (masked as { image?: string }).image
        if (mode === 'sender') {
          return [title, masked]
        }
        delete masked.icon
        delete masked.badge
        return ['BitWhat', masked]
      }

      const Native = w.Notification
      if (typeof Native === 'function') {
        class BitWhatNotification extends Native {
          constructor(title: string, options?: NotificationOptions) {
            const [maskedTitle, maskedOptions] = mask(title, options)
            super(maskedTitle, maskedOptions)
          }
        }
        Object.defineProperty(BitWhatNotification, 'name', { value: 'Notification' })
        w.Notification = BitWhatNotification
      }

      const registration = w.ServiceWorkerRegistration?.prototype
      const nativeShow = registration?.showNotification
      if (registration && typeof nativeShow === 'function') {
        registration.showNotification = function (title: string, options?: NotificationOptions) {
          const [maskedTitle, maskedOptions] = mask(title, options)
          return nativeShow.call(this, maskedTitle, maskedOptions)
        }
      }
    }
  })
} catch {
  // Sem o filtro, as notificações seguem como o WhatsApp as cria.
}
