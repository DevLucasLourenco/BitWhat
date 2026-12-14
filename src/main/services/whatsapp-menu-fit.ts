// Menus do WhatsApp (clique direito numa mensagem, seta do balão, etc.) cabendo
// na janela do BitWhat. O WhatsApp calcula a posição e a altura máxima como se
// a tela fosse grande; na janela pequena o menu saía pelo topo ou pelo pé.
// Aqui o menu é empurrado para dentro da janela (propriedade CSS `translate`,
// que o WhatsApp não usa) e, se for mais alto que ela, ganha rolagem.
// A barra de reações, quando cobriria o menu, vai para cima ou para baixo dele
// e, sem espaço, é escondida (o menu já tem "Reagir").

export function createWhatsAppMenuFitScript(): string {
  return `
(() => {
  const stateKey = '__bitWhatMenuFit';
  if (window[stateKey]) {
    return;
  }

  const MARGIN = 6;
  const MIN_HEIGHT = 120;

  const positioned = (element) => {
    let current = element;
    while (current && current !== document.body) {
      const position = getComputedStyle(current).position;
      if (position === 'absolute' || position === 'fixed') {
        return current;
      }
      current = current.parentElement;
    }
    return null;
  };

  const scrollArea = (menu, wrapper) => {
    let current = menu.querySelector('[role="menuitem"]');
    while (current && current !== wrapper) {
      const overflow = getComputedStyle(current).overflowY;
      if (overflow === 'auto' || overflow === 'scroll') {
        return current;
      }
      current = current.parentElement;
    }
    return menu;
  };

  const shiftBy = (wrapper, dx, dy) => {
    if (!dx && !dy) {
      return;
    }
    const x = Number(wrapper.dataset.bitwhatFitX || 0) + dx;
    const y = Number(wrapper.dataset.bitwhatFitY || 0) + dy;
    wrapper.dataset.bitwhatFitX = String(x);
    wrapper.dataset.bitwhatFitY = String(y);
    wrapper.style.setProperty('translate', x + 'px ' + y + 'px', 'important');
  };

  // Desloca o retângulo para dentro da janela.
  const fitInside = (wrapper) => {
    const rect = wrapper.getBoundingClientRect();
    const width = window.innerWidth;
    const height = window.innerHeight;
    let dx = 0;
    let dy = 0;
    if (rect.left < MARGIN) dx = MARGIN - rect.left;
    else if (rect.right > width - MARGIN) dx = Math.max(MARGIN - rect.left, width - MARGIN - rect.right);
    if (rect.top < MARGIN) dy = MARGIN - rect.top;
    else if (rect.bottom > height - MARGIN) dy = Math.max(MARGIN - rect.top, height - MARGIN - rect.bottom);
    shiftBy(wrapper, Math.round(dx), Math.round(dy));
  };

  const overlaps = (a, b) => a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;

  const fit = (reset) => {
    const menus = Array.from(document.querySelectorAll('[role="menu"]'));
    if (reset) {
      // O WhatsApp reaproveita o contêiner do menu: começa da posição dele.
      for (const menu of menus) {
        const wrapper = positioned(menu);
        if (wrapper) {
          delete wrapper.dataset.bitwhatFitX;
          delete wrapper.dataset.bitwhatFitY;
          wrapper.style.removeProperty('translate');
          wrapper.style.removeProperty('visibility');
        }
      }
    }
    const itemMenus = menus.filter((menu) => menu.querySelector('[role="menuitem"]'));
    for (const menu of itemMenus) {
      const wrapper = positioned(menu);
      if (!wrapper) {
        continue;
      }
      // Mais alto que a janela: limita a área de itens e deixa rolar.
      const available = window.innerHeight - MARGIN * 2;
      const extra = wrapper.offsetHeight - available;
      if (extra > 0) {
        const area = scrollArea(menu, wrapper);
        area.style.setProperty('max-height', Math.max(MIN_HEIGHT, area.clientHeight - extra) + 'px', 'important');
        area.style.setProperty('overflow-y', 'auto', 'important');
      }
      fitInside(wrapper);
    }

    // Barra de reações (menu sem itens) junto de um menu de itens.
    const main = itemMenus[0] && positioned(itemMenus[0]);
    for (const menu of menus) {
      if (itemMenus.includes(menu)) {
        continue;
      }
      const bar = positioned(menu);
      if (!bar) {
        continue;
      }
      if (!main) {
        fitInside(bar);
        continue;
      }
      bar.style.removeProperty('visibility');
      fitInside(bar);
      const menuRect = main.getBoundingClientRect();
      const barRect = bar.getBoundingClientRect();
      if (!overlaps(menuRect, barRect)) {
        continue;
      }
      const gap = 4;
      if (menuRect.top - barRect.height - gap >= MARGIN) {
        shiftBy(bar, 0, Math.round(menuRect.top - gap - barRect.bottom));
      } else if (menuRect.bottom + gap + barRect.height <= window.innerHeight - MARGIN) {
        shiftBy(bar, 0, Math.round(menuRect.bottom + gap - barRect.top));
      } else {
        bar.style.setProperty('visibility', 'hidden', 'important');
      }
    }
  };

  // Menu novo: ajusta já e de novo após a animação de abertura.
  let timers = [];
  let frame = 0;
  const schedule = () => {
    if (frame) {
      return;
    }
    frame = requestAnimationFrame(() => {
      frame = 0;
      if (!document.querySelector('[role="menu"]')) {
        return;
      }
      fit(true);
      timers.forEach(clearTimeout);
      timers = [setTimeout(() => fit(false), 150), setTimeout(() => fit(false), 400)];
    });
  };

  const observer = new MutationObserver((records) => {
    for (const record of records) {
      for (const node of record.addedNodes) {
        if (node instanceof Element && (node.matches('[role="menu"]') || node.querySelector('[role="menu"]'))) {
          schedule();
          return;
        }
      }
    }
  });
  observer.observe(document.body, { childList: true, subtree: true });
  window.addEventListener('resize', () => fit(false));
  window[stateKey] = { fit };
})();
`
}
