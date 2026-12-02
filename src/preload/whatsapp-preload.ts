import { contextBridge } from 'electron'

// Preload exclusivo do BrowserView do WhatsApp Web.
//
// Roda antes dos scripts do WhatsApp e não expõe nenhuma API para a página.
// 1) Notificações: o clique abre o BitWhat na conversa, e o conteúdo segue
//    Configurações › Notificações (e o bloqueio por senha com "Ocultar").
//    O processo principal define o modo em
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
        // Conversa da última notificação clicada (só em memória; ver window-manager).
        __bitWhatNotificationTarget?: string | null
        Notification?: typeof Notification
        ServiceWorkerRegistration?: typeof ServiceWorkerRegistration
      }
      const CLICK_MESSAGE = '__BITWHAT_NOTIFICATION_CLICK__'
      const log = console.log.bind(console)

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
      if (typeof Native !== 'function') {
        return
      }

      // Clique em qualquer notificação: o BitWhat aparece e abre a conversa
      // cujo nome é o título original (sem conversa com esse nome, nada muda).
      const watchClick = (notification: Notification, target: string | null): void => {
        notification.addEventListener('click', () => {
          w.__bitWhatNotificationTarget = target
          log(CLICK_MESSAGE)
        })
      }

      // Sem a tag no aviso do Windows: com ela, uma mensagem nova da mesma
      // conversa fechava o aviso anterior por dentro e o clique se perdia.
      const withoutTag = (options?: NotificationOptions): NotificationOptions | undefined => {
        if (!options?.tag) {
          return options
        }
        const copy = { ...options }
        delete copy.tag
        return copy
      }

      class BitWhatNotification extends Native {
        constructor(title: string, options?: NotificationOptions) {
          const [maskedTitle, maskedOptions] = mask(title, options)
          super(maskedTitle, withoutTag(maskedOptions))
          if (options?.tag) {
            Object.defineProperty(this, 'tag', { value: options.tag })
          }
          watchClick(this, title)
        }
      }
      Object.defineProperty(BitWhatNotification, 'name', { value: 'Notification' })
      w.Notification = BitWhatNotification

      // As mensagens chegam por registration.showNotification (service worker).
      // No Electron o clique nelas não volta para a página, então viram
      // notificações da própria página, com o clique tratado aqui.
      const registration = w.ServiceWorkerRegistration?.prototype
      const nativeShow = registration?.showNotification
      const nativeGet = registration?.getNotifications
      if (!registration || typeof nativeShow !== 'function') {
        return
      }
      const open = new Set<Notification>()

      registration.showNotification = function (title: string, options?: NotificationOptions) {
        const actions = (options as { actions?: unknown[] } | undefined)?.actions
        if (Array.isArray(actions) && actions.length > 0) {
          // Botões (ex.: atender ligação) só existem no service worker.
          const [maskedTitle, maskedOptions] = mask(title, options)
          return nativeShow.call(this, maskedTitle, maskedOptions)
        }
        try {
          const [maskedTitle, maskedOptions] = mask(title, options)
          const notification = new Native(maskedTitle, maskedOptions)
          watchClick(notification, title)
          open.add(notification)
          notification.addEventListener('close', () => open.delete(notification))
          return Promise.resolve()
        } catch {
          const [maskedTitle, maskedOptions] = mask(title, options)
          return nativeShow.call(this, maskedTitle, maskedOptions)
        }
      }

      // O WhatsApp fecha as notificações de conversas já lidas por aqui. No
      // Electron a versão nativa pode nunca responder; espera no máximo 1 s.
      if (typeof nativeGet === 'function') {
        registration.getNotifications = function (filter?: GetNotificationOptions) {
          const tag = filter?.tag
          const ours = Array.from(open).filter((notification) => !tag || notification.tag === tag)
          const native = Promise.race([
            nativeGet.call(this, filter).catch(() => [] as Notification[]),
            new Promise<Notification[]>((resolve) => setTimeout(() => resolve([]), 1000))
          ])
          return native.then((list) => [...list, ...ours])
        }
      }
    }
  })
} catch {
  // Sem o filtro, as notificações seguem como o WhatsApp as cria.
}
