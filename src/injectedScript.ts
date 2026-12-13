export const INJECTED_CLIENT_SCRIPT = `
(() => {
  if (window.__geminiBridgeInstalled) return;
  window.__geminiBridgeInstalled = true;

  function emitToVSCode(action, payload) {
    if (typeof window.__geminiBridgeSend === 'function') {
      window.__geminiBridgeSend(JSON.stringify({ action, ...payload }));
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

  function detectLanguage(preEl, codeEl) {
    const cls = (codeEl?.className || '') + ' ' + (preEl?.className || '');
    const match = cls.match(/language-([a-zA-Z0-9_-]+)/);
    if (match) return match[1].toLowerCase();
    const headerText = preEl.parentElement?.querySelector('span, div')?.textContent?.trim().toLowerCase();
    if (headerText && headerText.length < 15) return headerText;
    return 'txt';
  }

    function extractFilenameCandidate(text) {
    if (!text) return null;
    // Matches filenames even when followed by punctuation like "hello.py:" or "(src/app.ts)"
    const fileMatch = text.match(/(?:^|[\\s\\\`"'(>\\[*])((?:[\\w.-]+\\/)*[\\w.-]+\\.(?:ts|tsx|js|jsx|py|json|html|css|scss|sh|bash|ps1|rs|go|cpp|c|h|hpp|java|sql|yaml|yml|toml|md|txt|xml|env|cfg|ini|onnx))(?=[\\s\\\`"'<)\\]*:.,;!?]|$)/i);
    if (fileMatch) return fileMatch[1];
    const specialMatch = text.match(/\\b(Dockerfile|Makefile|CMakeLists\\.txt|\\.gitignore|\\.vscodeignore)\\b/);
    if (specialMatch) return specialMatch[1];
    return null;
  }

  function detectSuggestedFilename(preEl, codeText) {
    // 1. Check code block header container above <pre>
    const wrapper = preEl.closest('code-block, .code-block');
    if (wrapper) {
      const header = wrapper.querySelector('[class*="header"], [class*="title"], span');
      const fromHeader = extractFilenameCandidate(header?.textContent || '');
      if (fromHeader) return fromHeader;
    }

    // 2. Walk up through Gemini's nested custom elements (up to 12 levels) and check preceding siblings
    let cur = preEl;
    for (let depth = 0; depth < 12 && cur; depth++) {
      // Stop if we reach the outer message container
      if (cur.tagName && (cur.tagName.includes('MESSAGE') || cur.classList?.contains('model-response-text'))) {
        break;
      }
      let prev = cur.previousElementSibling;
      let steps = 0;
      while (prev && steps < 4) {
        if (prev.querySelector && prev.querySelector('pre')) break;
        const found = extractFilenameCandidate(prev.textContent || '');
        if (found) return found;
        prev = prev.previousElementSibling;
        steps++;
      }
      cur = cur.parentElement;
    }

    // 3. Check top 3 lines of the code snippet itself (e.g., // src/app.ts or # script.py)
    const topLines = (codeText || '').split('\\n').slice(0, 3).join('\\n');
    const fromComment = extractFilenameCandidate(topLines);
    if (fromComment) return fromComment;

    return null;
  }

  function decorateCodeBlocks() {
    const preBlocks = document.querySelectorAll('pre');
    preBlocks.forEach((pre) => {
      if (pre.dataset.geminiBridgeBound === '1') return;
      const codeEl = pre.querySelector('code') || pre;
      if (!codeEl.textContent || codeEl.textContent.trim().length === 0) return;

      pre.dataset.geminiBridgeBound = '1';

      const toolbar = document.createElement('div');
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
        const code = codeEl.innerText;
        emitToVSCode('saveCode', {
          code,
          language: detectLanguage(pre, codeEl),
          suggestedFilename: detectSuggestedFilename(pre, code)
        });
      });

      const runBtn = createActionBtn('Run in Terminal', 'Run this block immediately in VS Code terminal', () => {
        emitToVSCode('runCommand', {
          command: codeEl.innerText
        });
      });

      toolbar.appendChild(saveBtn);
      toolbar.appendChild(runBtn);
      pre.insertBefore(toolbar, pre.firstChild);
    });
  }

  // Dark-themed floating selection pill
  const floatMenu = document.createElement('div');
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
      emitToVSCode('saveCode', {
        code: selected,
        language: 'txt',
        suggestedFilename: detectSuggestedFilename(document.activeElement || document.body, selected)
      });
    }
    floatMenu.style.display = 'none';
  });

  floatMenu.appendChild(floatRunBtn);
  floatMenu.appendChild(floatSaveBtn);
  document.body.appendChild(floatMenu);

  document.addEventListener('mouseup', (e) => {
    if (floatMenu.contains(e.target)) return;
    setTimeout(() => {
      const text = window.getSelection()?.toString().trim();
      if (text && text.length > 0) {
        floatMenu.style.left = Math.min(e.clientX, window.innerWidth - 230) + 'px';
        floatMenu.style.top = Math.max(10, e.clientY - 40) + 'px';
        floatMenu.style.display = 'flex';
      } else {
        floatMenu.style.display = 'none';
      }
    }, 10);
  });

  const observer = new MutationObserver(() => decorateCodeBlocks());
  observer.observe(document.body, { childList: true, subtree: true });
  decorateCodeBlocks();
})();
`;
