// Navegação pelas mensagens da conversa, injetada na página do WhatsApp Web.
// O campo de digitação continua com o foco o tempo todo; as setas sozinhas
// seguem movendo o cursor no texto. Com Alt:
// - Alt+↑/← e Alt+↓/→ escolhem a mensagem anterior/seguinte (marcada com um
//   contorno). Passar da última desmarca.
// - Alt+Q responde à mensagem escolhida (menu "Responder" do próprio WhatsApp)
//   e devolve o foco ao campo de digitação.
// - Alt+F: rola até a mensagem citada (o mesmo que clicar na citação) — a da
//   mensagem escolhida, se ela for uma resposta; senão, a da sua última enviada.
//   A citada passa a ser a mensagem escolhida.
// Nada aqui lê ou guarda o texto das mensagens: só estrutura e o id do WhatsApp.

export const WHATSAPP_MESSAGE_NAV_CSS = `
#main [data-bitwhat-msg-selected="true"] [data-testid="msg-container"] {
  outline: 2px solid var(--teal, #00a884) !important;
  outline-offset: 2px !important;
}
`

export function createWhatsAppMessageNavScript(): string {
  return `
(() => {
  const stateKey = '__bitWhatMessageNav';
  if (window[stateKey]) {
    return;
  }

  const SELECTED = 'data-bitwhat-msg-selected';
  const OUTGOING_STATUS = /entregue|lida|enviad|pendente|reproduzid|visualizad|delivered|read|sent|pending|played|seen/i;
  const root = document.documentElement;
  let selectedId = null;
  let busy = false;

  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const inChat = () => {
    const panel = root.getAttribute('data-bitwhat-panel');
    return panel === 'chat' || panel === 'mini-chat';
  };
  const visible = (element) => {
    const box = element.getBoundingClientRect();
    return box.width > 0 && box.height > 0;
  };
  const overlayOpen = () =>
    Boolean(document.fullscreenElement || document.querySelector('[data-testid="media-viewer-modal"]')) ||
    Array.from(document.querySelectorAll('[role="menu"], [role="dialog"], [aria-modal="true"]')).some(visible);

  const scroller = () => document.querySelector('#main [data-testid="conversation-panel-messages"]');
  // Mensagens carregadas, da mais antiga para a mais nova (ordem do DOM).
  const messages = () => {
    const list = scroller();
    return list ? Array.from(list.querySelectorAll('[role="row"] [data-id]')).filter((element) => element.querySelector('[data-testid="msg-container"]')) : [];
  };
  const byId = (id) => messages().find((element) => element.getAttribute('data-id') === id) || null;

  const isOutgoing = (message) => {
    const meta = message.querySelector('[data-testid="msg-meta"]');
    const status = meta && Array.from(meta.querySelectorAll('[aria-label]')).some((element) => OUTGOING_STATUS.test(element.getAttribute('aria-label') || ''));
    return Boolean(status || message.querySelector('[data-icon="tail-out"]'));
  };

  const composer = () =>
    document.querySelector('#main footer [contenteditable="true"][role="textbox"], #main footer [contenteditable="true"]');

  const focusComposer = () => {
    const box = composer();
    if (!(box instanceof HTMLElement)) {
      return;
    }
    box.focus({ preventScroll: true });
    const selection = window.getSelection();
    if (selection && box.isContentEditable && !box.contains(selection.anchorNode)) {
      const range = document.createRange();
      range.selectNodeContents(box);
      range.collapse(false);
      selection.removeAllRanges();
      selection.addRange(range);
    }
  };

  const paint = () => {
    document.querySelectorAll('[' + SELECTED + ']').forEach((element) => {
      if (!selectedId || element.getAttribute('data-id') !== selectedId) {
        element.removeAttribute(SELECTED);
      }
    });
    const current = selectedId && byId(selectedId);
    if (current && current.getAttribute(SELECTED) !== 'true') {
      current.setAttribute(SELECTED, 'true');
    }
  };

  const select = (message) => {
    selectedId = message ? message.getAttribute('data-id') : null;
    paint();
    if (message) {
      const row = message.closest('[role="row"]') || message;
      row.scrollIntoView({ block: 'nearest' });
    }
  };

  // Sem mensagem escolhida, começa pela mais nova visível na tela (assim
  // funciona também depois de rolar ou do Alt+F).
  const lastVisible = (list) => {
    const area = scroller();
    if (!area) {
      return list[list.length - 1];
    }
    const box = area.getBoundingClientRect();
    for (let index = list.length - 1; index >= 0; index -= 1) {
      const rect = list[index].getBoundingClientRect();
      if (rect.top < box.bottom && rect.bottom > box.top) {
        return list[index];
      }
    }
    return list[list.length - 1];
  };

  const move = (step) => {
    const list = messages();
    if (list.length === 0) {
      return;
    }
    const index = selectedId ? list.findIndex((element) => element.getAttribute('data-id') === selectedId) : -1;
    if (index < 0) {
      if (step < 0) {
        select(lastVisible(list));
      }
      return;
    }
    const next = index + step;
    if (next >= list.length) {
      select(null);
      return;
    }
    // No topo, a rolagem faz o WhatsApp carregar mensagens mais antigas.
    select(list[Math.max(0, next)]);
  };

  const waitFor = async (find, timeout) => {
    const startedAt = Date.now();
    while (Date.now() - startedAt < timeout) {
      const found = find();
      if (found) {
        return found;
      }
      await sleep(50);
    }
    return find();
  };

  const reply = async () => {
    const message = selectedId && byId(selectedId);
    if (!message) {
      return;
    }
    const container = message.querySelector('[data-testid="msg-container"]') || message;
    // O botão do menu da mensagem só existe com o mouse em cima dela.
    for (const type of ['pointerover', 'mouseover', 'pointermove', 'mousemove']) {
      container.dispatchEvent(new MouseEvent(type, { bubbles: true }));
    }
    const trigger = await waitFor(() => message.querySelector('[data-testid="icon-down-context"]'), 800);
    if (!(trigger instanceof HTMLElement)) {
      return;
    }
    trigger.click();
    const item = await waitFor(
      () =>
        Array.from(document.querySelectorAll('[role="menu"] [role="menuitem"]')).find((element) =>
          /^(responder|reply)$/i.test((element.getAttribute('aria-label') || element.textContent || '').trim())
        ),
      1000
    );
    if (!(item instanceof HTMLElement)) {
      // Menu sem "Responder" (ex.: mensagem apagada): fecha o menu com um
      // clique fora dele (Esc simulado não fecha, e voltaria à lista).
      const outside = document.querySelector('#main [data-testid="conversation-panel-body"]');
      if (outside && document.querySelector('[role="menu"]')) {
        for (const type of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']) {
          outside.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true }));
        }
      }
      focusComposer();
      return;
    }
    item.click();
    select(null);
    await sleep(80);
    focusComposer();
  };

  // A mensagem escolhida tem prioridade: se ela for uma resposta, vai à citada.
  // Sem escolhida (ou se ela não for resposta), usa a sua última mensagem enviada.
  const jumpToQuoted = async () => {
    const chosen = selectedId && byId(selectedId);
    let quoted = chosen && chosen.querySelector('[data-testid="quoted-message"]');
    if (!quoted) {
      const list = messages();
      let last = null;
      for (let index = list.length - 1; index >= 0; index -= 1) {
        if (isOutgoing(list[index])) {
          last = list[index];
          break;
        }
      }
      quoted = last && last.querySelector('[data-testid="quoted-message"]');
    }
    if (!quoted) {
      return;
    }
    const target = quoted.querySelector('[role="button"]') || quoted.closest('[role="button"]') || quoted;
    const source = quoted.closest('[data-id]');
    select(null);
    target.click();
    // O WhatsApp rola até a citada e põe o foco nela: ela vira a mensagem
    // escolhida, e o Alt+setas parte dali. Reserva: a do centro da tela.
    const focused = () => {
      const active = document.activeElement;
      const message = active instanceof Element ? active.closest('[data-id]') : null;
      return message && message !== source && scroller()?.contains(message) ? message : null;
    };
    const found = await waitFor(focused, 2500);
    const area = scroller();
    let landed = found;
    if (!landed && area) {
      const box = area.getBoundingClientRect();
      const middle = (box.top + box.bottom) / 2;
      let best = Infinity;
      for (const message of messages()) {
        const rect = message.getBoundingClientRect();
        const distance = Math.abs((rect.top + rect.bottom) / 2 - middle);
        if (rect.bottom > box.top && rect.top < box.bottom && distance < best) {
          best = distance;
          landed = message;
        }
      }
    }
    if (landed) {
      selectedId = landed.getAttribute('data-id');
      paint();
    }
    focusComposer();
  };

  const onKeyDown = (event) => {
    if (!inChat()) {
      return;
    }
    if ((event.key === 'Escape' || event.key === 'Esc') && selectedId && !overlayOpen()) {
      event.preventDefault();
      event.stopImmediatePropagation();
      select(null);
      return;
    }
    if (!event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || busy || overlayOpen()) {
      return;
    }
    const key = event.key.length === 1 ? event.key.toLowerCase() : event.key;
    const step = key === 'ArrowUp' || key === 'ArrowLeft' ? -1 : key === 'ArrowDown' || key === 'ArrowRight' ? 1 : 0;
    if (step) {
      event.preventDefault();
      event.stopImmediatePropagation();
      move(step);
      return;
    }
    if (event.code === 'KeyQ' || key === 'q') {
      event.preventDefault();
      event.stopImmediatePropagation();
      busy = true;
      void reply().finally(() => {
        busy = false;
      });
      return;
    }
    if (event.code === 'KeyF' || key === 'f') {
      event.preventDefault();
      event.stopImmediatePropagation();
      busy = true;
      void jumpToQuoted().finally(() => {
        busy = false;
      });
    }
  };

  // Trocou de conversa ou saiu dela: desmarca. O WhatsApp recria as linhas ao
  // rolar; a marca é reaplicada pelo id.
  let lastChat = null;
  let frame = 0;
  const observer = new MutationObserver(() => {
    if (frame) {
      return;
    }
    frame = requestAnimationFrame(() => {
      frame = 0;
      const chat = inChat() ? document.querySelector('#main') : null;
      if (chat !== lastChat || (selectedId && !inChat())) {
        lastChat = chat;
        selectedId = null;
      }
      if (selectedId || document.querySelector('[' + SELECTED + ']')) {
        paint();
      }
    });
  });
  observer.observe(document.body, { childList: true, subtree: true });
  observer.observe(root, { attributes: true, attributeFilter: ['data-bitwhat-panel'] });

  window.addEventListener('keydown', onKeyDown, true);
  window[stateKey] = { move, reply, jumpToQuoted };
})();
`
}
