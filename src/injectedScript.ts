export const INJECTED_CLIENT_SCRIPT = `
(() => {
  if (window.__geminiBridgeInstalled && document.getElementById('gemini-bridge-float-menu')) return;
  window.__geminiBridgeInstalled = true;
  if (typeof window.__geminiBridgeSuppressDecorate !== 'boolean') {
    window.__geminiBridgeSuppressDecorate = false;
  }

  function emitToVSCode(action, payload) {
    const safePayload = payload && typeof payload === 'object' ? payload : {};
    if (typeof window.__geminiBridgeSend === 'function') {
      window.__geminiBridgeSend(JSON.stringify({ action, ...safePayload }));
    } else {
      console.warn('[GeminiBridge] Bridge binding not ready');
    }
  }

  function createActionBtn(label, title, onClick) {
    const btn = document.createElement('button');
    btn.textContent = label;
    btn.title = title;
    btn.type = 'button';
    Object.assign(btn.style, {
      marginLeft: '6px',
      padding: '3px 9px',
      fontSize: '11px',
      fontWeight: '600',
      fontFamily: 'system-ui, -apple-system, sans-serif',
      borderRadius: '4px',
      border: '1px solid #3c3c3c',
      background: '#252526',
      color: '#cccccc',
      cursor: 'pointer',
      zIndex: '9999',
      colorScheme: 'dark'
    });
    btn.addEventListener('mouseenter', () => {
      btn.style.background = '#37373d';
      btn.style.color = '#ffffff';
    });
    btn.addEventListener('mouseleave', () => {
      btn.style.background = '#252526';
      btn.style.color = '#cccccc';
    });
    btn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      onClick();
    });
    return btn;
  }

  function detectLanguage(blockEl, codeEl) {
    const cls = ((codeEl && codeEl.className) || '') + ' ' + ((blockEl && blockEl.className) || '');
    const match = cls.match(/language-([a-zA-Z0-9_-]+)/);
    if (match) return match[1].toLowerCase();
    const headerText = blockEl && blockEl.parentElement
      ? blockEl.parentElement.querySelector('span, div')?.textContent?.trim().toLowerCase()
      : '';
    if (headerText && headerText.length < 15) return headerText;
    return 'txt';
  }

  function extractFilenameCandidate(text) {
    if (!text) return null;
    const fileMatch = text.match(/(?:^|[\\s\`"'(>[\\*])((?:[\\w.-]+\\/)*[\\w.-]+\\.(?:ahk|ts|tsx|js|jsx|py|json|html|css|scss|sh|bash|ps1|rs|go|cpp|c|h|hpp|java|sql|yaml|yml|toml|md|txt|xml|env|cfg|ini|onnx))(?=[\\s\`"'<)\\]*:.,;!?]|$)/i);
    if (fileMatch) return fileMatch[1];
    const specialMatch = text.match(/\\b(Dockerfile|Makefile|CMakeLists\\.txt|\\.gitignore|\\.vscodeignore)\\b/);
    if (specialMatch) return specialMatch[1];
    return null;
  }

  function detectSuggestedFilename(startEl, codeText) {
    const el = startEl && startEl.nodeType === 1 ? startEl : document.body;
    if (!el) return null;

    const wrapper = el.closest ? el.closest('code-block, .code-block') : null;
    if (wrapper) {
      const header = wrapper.querySelector('[class*="header"], [class*="title"], span');
      const fromHeader = extractFilenameCandidate(header?.textContent || '');
      if (fromHeader) return fromHeader;
    }

    let cur = el;
    for (let depth = 0; depth < 12 && cur; depth++) {
      if (cur.tagName && (cur.tagName.includes('MESSAGE') || cur.classList?.contains('model-response-text'))) {
        break;
      }
      let prev = cur.previousElementSibling;
      let steps = 0;
      while (prev && steps < 4) {
        if (prev.querySelector && prev.querySelector('pre, code-block, .code-block')) break;
        const found = extractFilenameCandidate(prev.textContent || '');
        if (found) return found;
        prev = prev.previousElementSibling;
        steps++;
      }
      cur = cur.parentElement;
    }

    const topLines = (codeText || '').split('\\n').slice(0, 3).join('\\n');
    const fromComment = extractFilenameCandidate(topLines);
    if (fromComment) return fromComment;

    return null;
  }

  function decorateCodeBlocks() {
    if (window.__geminiBridgeSuppressDecorate) return;
    const blocks = document.querySelectorAll('pre, code-block, .code-block');
    blocks.forEach((block) => {
      if (block.dataset.geminiBridgeBound === '1') return;
      if (block.tagName !== 'PRE' && block.querySelector('pre')) return;

      const codeEl = block.querySelector('code') || block;
      const codeText = (codeEl.innerText || codeEl.textContent || '').trim();
      if (!codeText) return;

      block.dataset.geminiBridgeBound = '1';

      const toolbar = document.createElement('div');
      toolbar.className = 'gemini-bridge-toolbar';
      Object.assign(toolbar.style, {
        display: 'flex',
        justifyContent: 'flex-end',
        alignItems: 'center',
        gap: '4px',
        padding: '5px 8px',
        background: '#181818',
        borderBottom: '1px solid #2b2b2b',
        borderRadius: '6px 6px 0 0',
        colorScheme: 'dark'
      });

      const saveBtn = createActionBtn('Save to Workspace', 'Save this code block to VS Code workspace', () => {
        const code = codeEl.innerText || codeEl.textContent || '';
        emitToVSCode('saveCode', {
          code,
          language: detectLanguage(block, codeEl),
          suggestedFilename: detectSuggestedFilename(block, code)
        });
      });

      const runBtn = createActionBtn('Run in Terminal', 'Run this block immediately in VS Code terminal', () => {
        emitToVSCode('runCommand', {
          command: codeEl.innerText || codeEl.textContent || ''
        });
      });

      toolbar.appendChild(saveBtn);
      toolbar.appendChild(runBtn);
      block.insertBefore(toolbar, block.firstChild);
    });
  }

  let decorateTimer = null;
  function scheduleDecorate() {
    if (decorateTimer !== null) return;
    decorateTimer = window.setTimeout(() => {
      decorateTimer = null;
      decorateCodeBlocks();
    }, 120);
  }

  function ensureFloatMenu() {
    let floatMenu = document.getElementById('gemini-bridge-float-menu');
    if (floatMenu) return floatMenu;

    floatMenu = document.createElement('div');
    floatMenu.id = 'gemini-bridge-float-menu';
    Object.assign(floatMenu.style, {
      position: 'fixed',
      display: 'none',
      gap: '4px',
      padding: '5px 6px',
      background: '#1e1e1e',
      border: '1px solid #3c3c3c',
      borderRadius: '6px',
      boxShadow: '0 6px 16px rgba(0,0,0,0.6)',
      zIndex: '999999',
      colorScheme: 'dark'
    });

    const floatRunBtn = createActionBtn('Run Selection', 'Execute highlighted text in VS Code terminal', () => {
      const selected = window.getSelection()?.toString().trim();
      if (selected) emitToVSCode('runCommand', { command: selected });
      floatMenu.style.display = 'none';
    });

    const floatSaveBtn = createActionBtn('Save Selection', 'Save highlighted text to workspace', () => {
      const selected = window.getSelection()?.toString();
      if (selected) {
        const anchorNode = window.getSelection()?.anchorNode;
        const anchorEl = anchorNode && anchorNode.nodeType === 1 ? anchorNode : anchorNode?.parentElement;
        emitToVSCode('saveCode', {
          code: selected,
          language: 'txt',
          suggestedFilename: detectSuggestedFilename(anchorEl || document.activeElement, selected)
        });
      }
      floatMenu.style.display = 'none';
    });

    floatMenu.appendChild(floatRunBtn);
    floatMenu.appendChild(floatSaveBtn);
    (document.body || document.documentElement).appendChild(floatMenu);
    return floatMenu;
  }

  const floatMenu = ensureFloatMenu();

  document.addEventListener('mouseup', (e) => {
    const menu = ensureFloatMenu();
    const target = e.target instanceof Element ? e.target : null;
    if (target && menu.contains(target)) return;
    setTimeout(() => {
      const text = window.getSelection()?.toString().trim();
      if (text && text.length > 0) {
        const clampedLeft = Math.max(8, Math.min(e.clientX, window.innerWidth - 230));
        const clampedTop = Math.max(10, Math.min(e.clientY - 40, window.innerHeight - 48));
        menu.style.left = clampedLeft + 'px';
        menu.style.top = clampedTop + 'px';
        menu.style.display = 'flex';
      } else {
        menu.style.display = 'none';
      }
    }, 10);
  });

  function startObserver() {
    const observeTarget = document.querySelector('main, [role="main"]') || document.body;
    if (!observeTarget) {
      window.setTimeout(startObserver, 250);
      return;
    }
    const observer = new MutationObserver(() => scheduleDecorate());
    observer.observe(observeTarget, { childList: true, subtree: true });
    decorateCodeBlocks();
  }

  startObserver();
})();
`;