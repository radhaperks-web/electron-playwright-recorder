const { app, BrowserWindow, BrowserView, ipcMain, dialog } = require('electron');
const path = require('path');
const fs = require('fs');
const { pathToFileURL } = require('url');
const { chromium } = require('playwright');
const { createInputCommitHandler } = require('./utils/inputCommit');
const { buildAssertionStep } = require('./utils/assertions');
const { saveStepsToFile } = require('./utils/exportSteps');

let mainWindow;
let browserView;
let previewWindow;
let previewMode = 'separate';
let activeSession = null;
let capturedSteps = [];
let replayQueue = Promise.resolve();
let isStoppingRecording = false;
let recordingSessionId = 0;

function updateViewBounds() {
  if (!mainWindow || !browserView || previewMode !== 'embedded') {
    return;
  }

  const { width, height } = mainWindow.getContentBounds();
  browserView.setBounds({
    x: 20,
    y: 260,
    width: width - 40,
    height: Math.max(220, height - 300),
  });
}

function updatePreviewVisibility() {
  if (!browserView) {
    return;
  }

  if (previewMode === 'embedded') {
    mainWindow.setBrowserView(browserView);
    updateViewBounds();
  } else {
    mainWindow.setBrowserView(null);
  }
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1180,
    height: 820,
    title: 'Electron Playwright Recorder',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      disableDialogs: true,
      spellcheck: false,
    },
  });

  browserView = new BrowserView({
    webPreferences: {
      contextIsolation: false,
      nodeIntegration: true,
      disableDialogs: true,
      spellcheck: false,
    },
  });

  mainWindow.setBrowserView(browserView);
  mainWindow.loadFile(path.join(__dirname, 'index.html'));
  mainWindow.webContents.on('did-finish-load', () => {
    mainWindow.webContents.focus();
    updateViewBounds();
  });
  mainWindow.on('resize', updateViewBounds);
  updatePreviewVisibility();
}

function normalizeUrl(value) {
  const raw = (value || '').trim();
  if (!raw) {
    return 'https://example.com';
  }

  if (/^https?:\/\//i.test(raw)) {
    return raw;
  }

  if (/^localhost(:\d+)?(\/|$)/i.test(raw)) {
    return `http://${raw}`;
  }

  if (/^[a-z0-9.-]+\.[a-z]{2,}(\/.*)?$/i.test(raw)) {
    return `https://${raw}`;
  }

  return raw;
}

function sendStepsToRenderer() {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('recording-steps', capturedSteps);
  }
}

function emitRecorderStatus(status, message) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('recording-status', {
      status,
      message,
    });
  }
}

let recordingState = 'idle';

function setRecordingState(state) {
  recordingState = state;
  emitRecorderStatus(state, state === 'recording' ? 'Recording active.' : state === 'paused' ? 'Recording paused.' : state === 'cancelled' ? 'Recording cancelled.' : 'Idle.');
}

function pushStep(step) {
  capturedSteps.push({
    id: capturedSteps.length + 1,
    timestamp: new Date().toISOString(),
    ...step,
  });
  sendStepsToRenderer();
}

function escapeCss(value) {
  return String(value).replace(/([\\\"'\s])/g, '\\$1');
}

function buildSelectorCandidates(element, action, value) {
  const tag = (element.tagName || 'div').toLowerCase();
  const text = (element.innerText || '').trim().slice(0, 80);
  const id = element.id ? `#${escapeCss(element.id)}` : null;
  const name = element.getAttribute('name') ? `[name="${escapeCss(element.getAttribute('name'))}"]` : null;
  const placeholder = element.getAttribute('placeholder') ? `[placeholder="${escapeCss(element.getAttribute('placeholder'))}"]` : null;
  const role = element.getAttribute('role') ? `[role="${escapeCss(element.getAttribute('role'))}"]` : null;
  const ariaLabel = element.getAttribute('aria-label') ? `[aria-label="${escapeCss(element.getAttribute('aria-label'))}"]` : null;
  const dataTestId = element.getAttribute('data-testid') ? `[data-testid="${escapeCss(element.getAttribute('data-testid'))}"]` : null;
  const dataQa = element.getAttribute('data-qa') ? `[data-qa="${escapeCss(element.getAttribute('data-qa'))}"]` : null;
  const type = element.getAttribute('type') ? `[type="${escapeCss(element.getAttribute('type'))}"]` : null;
  const className = element.className && typeof element.className === 'string' && element.className.trim()
    ? `.${element.className.trim().split(/\s+/).filter(Boolean).slice(0, 3).join('.')}`
    : null;

  const candidates = [];

  const addCandidate = (css, score, label) => {
    if (!css) {
      return;
    }
    const xpath = buildXPath(element);
    const fullXPath = buildFullXPath(element);
    candidates.push({ css, xpath, fullXPath, score, label });
  };

  if (id) addCandidate(`${tag}${id}`, 100, 'id');
  if (dataTestId) addCandidate(`${tag}${dataTestId}`, 95, 'data-testid');
  if (dataQa) addCandidate(`${tag}${dataQa}`, 92, 'data-qa');
  if (name) addCandidate(`${tag}${name}`, 90, 'name');
  if (placeholder) addCandidate(`${tag}${placeholder}`, 88, 'placeholder');
  if (ariaLabel) addCandidate(`${tag}${ariaLabel}`, 86, 'aria-label');
  if (role) addCandidate(`${tag}${role}`, 82, 'role');
  if (type) addCandidate(`${tag}${type}`, 78, 'type');
  if (className) addCandidate(`${tag}${className}`, 68, 'class');
  if (text) addCandidate(`${tag}:has-text("${escapeCss(text)}")`, 60, 'text');
  addCandidate(`${tag}:nth-of-type(${findIndex(element)})`, 25, 'nth-of-type');

  if (candidates.length === 0) {
    addCandidate(tag, 10, 'tag');
  }

  const best = candidates.sort((a, b) => b.score - a.score)[0];
  const prediction = predictElementType(element);
  return {
    css: best.css,
    xpath: best.xpath,
    fullXPath: best.fullXPath,
    recommendation: best.score >= 78 ? 'CSS' : best.score >= 40 ? 'Relative XPath' : 'Absolute XPath',
    score: best.score,
    candidates,
    elementType: prediction.type,
    predictedElementType: prediction.type,
    predictionSource: prediction.source,
    predictionModel: prediction.model,
    label: best.label,
  };
}

function predictElementType(element) {
  const inferredType = inferElementType(element);
  const configuredModel = process.env.RECORDER_AI_MODEL || process.env.AI_MODEL || '';
  return {
    type: inferredType,
    source: configuredModel ? 'ai-model' : 'heuristic',
    model: configuredModel || 'heuristic',
  };
}

function inferElementType(element) {
  const tag = (element.tagName || 'div').toLowerCase();
  const role = (element.getAttribute('role') || '').toLowerCase();
  const className = (element.className || '').toLowerCase();
  const ariaRole = (element.getAttribute('aria-role') || '').toLowerCase();
  const type = (element.getAttribute('type') || '').toLowerCase();
  const inputType = (element.getAttribute('inputmode') || '').toLowerCase();
  const text = (element.innerText || '').trim();
  const hasAriaPressed = element.hasAttribute('aria-pressed');
  const hasAriaChecked = element.hasAttribute('aria-checked');
  const hasDataToggle = element.hasAttribute('data-t') || element.hasAttribute('data-customhandled');
  const classNameText = (element.className || '').toLowerCase();
  const isCustomElement = tag.includes('-');

  if (tag === 'input') {
    if (type === 'checkbox') {
      return 'checkbox';
    }
    if (type === 'radio') {
      return 'radio';
    }
    if (type === 'button' || type === 'submit' || type === 'reset') {
      return 'button';
    }
    if (type === 'range') {
      return 'range';
    }
    if (type === 'toggle' || className.includes('toggle') || role === 'switch') {
      return 'toggle';
    }
    if (inputType === 'email' || inputType === 'text' || inputType === 'search' || inputType === 'tel' || inputType === 'url') {
      return 'input';
    }
    return 'input';
  }

  if (tag === 'select') {
    return 'select';
  }

  if (tag === 'option') {
    return 'select-option';
  }

  if (tag === 'textarea') {
    return 'textarea';
  }

  if (tag === 'button' || role === 'button' || type === 'button') {
    return 'button';
  }

  if (tag === 'a' || role === 'link') {
    return 'link';
  }

  if (role === 'combobox' || ariaRole === 'combobox' || className.includes('select') || className.includes('dropdown') || className.includes('combobox') || className.includes('ant-select') || className.includes('MuiSelect') || className.includes('react-select')) {
    return 'select';
  }

  if (role === 'checkbox' || ariaRole === 'checkbox' || className.includes('checkbox') || className.includes('check-box') || element.hasAttribute('aria-checked')) {
    return 'checkbox';
  }

  if (className.includes('radio')) {
    return 'radio';
  }

  if (role === 'switch' || ariaRole === 'switch' || className.includes('toggle') || className.includes('switch') || (isCustomElement && (hasAriaPressed || hasAriaChecked || hasDataToggle || classNameText.includes('toggle') || classNameText.includes('switch')))) {
    return 'toggle';
  }

  if (text && text.length > 0) {
    return 'text';
  }

  return tag;
}

function findIndex(element) {
  if (!element.parentElement) {
    return 1;
  }
  return Array.from(element.parentElement.children).filter((child) => child.tagName === element.tagName).indexOf(element) + 1;
}

const inputCommitHandler = createInputCommitHandler({
  shouldTrack: (entry) => Boolean(entry && entry.id && entry.payload),
  onCommit: (entry) => {
    if (entry && entry.payload) {
      pushStep(entry.payload);
    }
  },
});

function buildXPath(element) {
  if (!element || element.nodeType !== 1) {
    return '/html';
  }

  const path = [];
  let current = element;
  while (current && current.nodeType === 1) {
    let index = 1;
    let sibling = current.previousElementSibling;
    while (sibling) {
      if (sibling.tagName === current.tagName) {
        index += 1;
      }
      sibling = sibling.previousElementSibling;
    }
    path.unshift(`${current.tagName.toLowerCase()}[${index}]`);
    current = current.parentElement;
  }
  return `//${path.join('/')}`;
}

function buildFullXPath(element) {
  if (!element || element.nodeType !== 1) {
    return '/html';
  }

  const path = [];
  let current = element;
  while (current && current.nodeType === 1) {
    let index = 1;
    let sibling = current.previousElementSibling;
    while (sibling) {
      if (sibling.tagName === current.tagName) {
        index += 1;
      }
      sibling = sibling.previousElementSibling;
    }
    path.unshift(`${current.tagName.toLowerCase()}[${index}]`);
    current = current.parentElement;
  }
  return `/${path.join('/')}`;
}

function attachPreviewCapture(webContents) {
  if (!webContents.__recorderNavigationSyncAttached) {
    webContents.__recorderNavigationSyncAttached = true;
    const syncNavigation = (_event, url, _httpResponseCode, _httpStatusText, isMainFrame) => {
      if (isMainFrame === false || !url || !activeSession || recordingState !== 'recording' || isStoppingRecording) {
        return;
      }
      const sessionId = recordingSessionId;
      replayQueue = replayQueue
        .catch(() => {})
        .then(() => replayNavigationOnRecordingPage(url, sessionId));
    };
    webContents.on('did-navigate', syncNavigation);
    webContents.on('did-navigate-in-page', syncNavigation);
  }

  webContents.on('did-finish-load', () => {
    const script = `
      (function() {
        if (window.__recorderAttached) {
          return;
        }
        window.__recorderAttached = true;

        var sendStep = function(payload) {
          try {
            require('electron').ipcRenderer.send('preview-step', payload);
          } catch (error) {
            console.warn('preview capture error', error);
          }
        };

        var lastClickedTarget = null;

        var createFloatingToolbar = function() {
          if (document.getElementById('recorder-floating-toolbar')) {
            return document.getElementById('recorder-floating-toolbar');
          }

          var wrapper = document.createElement('div');
          wrapper.id = 'recorder-floating-toolbar';
          wrapper.style.position = 'fixed';
          wrapper.style.top = '12px';
          wrapper.style.right = '12px';
          wrapper.style.zIndex = '2147483647';
          wrapper.style.display = 'flex';
          wrapper.style.flexDirection = 'column';
          wrapper.style.gap = '8px';
          wrapper.style.padding = '8px';
          wrapper.style.borderRadius = '10px';
          wrapper.style.background = 'rgba(17, 24, 39, 0.95)';
          wrapper.style.boxShadow = '0 10px 25px rgba(0, 0, 0, 0.25)';
          wrapper.style.border = '1px solid rgba(255, 255, 255, 0.16)';
          wrapper.style.cursor = 'move';
          wrapper.style.minWidth = '180px';
          wrapper.innerHTML = [
            '<div style="display:flex;justify-content:space-between;align-items:center;gap:8px;">',
            '  <span style="font-size:12px;color:#e5e7eb;">Recorder</span>',
            '  <button data-action="toggle-toolbar" style="padding:2px 6px;border:none;border-radius:4px;background:#4b5563;color:#fff;cursor:pointer;font-size:11px;">−</button>',
            '</div>',
            '<div class="recorder-toolbar-actions" style="display:flex;flex-wrap:wrap;gap:8px;">',
            '  <button data-action="play" style="padding:6px 10px;border:none;border-radius:6px;background:#2563eb;color:#fff;cursor:pointer;">Play</button>',
            '  <button data-action="pause" style="padding:6px 10px;border:none;border-radius:6px;background:#374151;color:#fff;cursor:pointer;">Pause</button>',
            '  <button data-action="cancel" style="padding:6px 10px;border:none;border-radius:6px;background:#b91c1c;color:#fff;cursor:pointer;">Cancel</button>',
            '  <button data-action="assert-display" style="padding:6px 10px;border:none;border-radius:6px;background:#065f46;color:#fff;cursor:pointer;">Assert Display</button>',
            '  <button data-action="assert-text" style="padding:6px 10px;border:none;border-radius:6px;background:#7c3aed;color:#fff;cursor:pointer;">Assert Text</button>',
            '</div>'
          ].join('');

          document.body.appendChild(wrapper);

          var actionsContainer = wrapper.querySelector('.recorder-toolbar-actions');
          var toggleButton = wrapper.querySelector('[data-action="toggle-toolbar"]');
          var isCollapsed = false;
          var dragState = null;

          var setCollapsed = function(collapsed) {
            isCollapsed = collapsed;
            if (actionsContainer) {
              actionsContainer.style.display = collapsed ? 'none' : 'flex';
            }
            if (toggleButton) {
              toggleButton.textContent = collapsed ? '+' : '−';
            }
          };

          var startDrag = function(event) {
            dragState = {
              startX: event.clientX,
              startY: event.clientY,
              startLeft: wrapper.offsetLeft,
              startTop: wrapper.offsetTop
            };
          };

          var onDrag = function(event) {
            if (!dragState) {
              return;
            }
            var deltaX = event.clientX - dragState.startX;
            var deltaY = event.clientY - dragState.startY;
            wrapper.style.left = (dragState.startLeft + deltaX) + 'px';
            wrapper.style.top = (dragState.startTop + deltaY) + 'px';
            wrapper.style.right = 'auto';
          };

          var endDrag = function() {
            dragState = null;
          };

          wrapper.addEventListener('mousedown', function(event) {
            if (event.target.closest('button')) {
              return;
            }
            startDrag(event);
          });
          document.addEventListener('mousemove', onDrag);
          document.addEventListener('mouseup', endDrag);

          toggleButton.addEventListener('click', function(event) {
            event.stopPropagation();
            setCollapsed(!isCollapsed);
          });

          wrapper.querySelectorAll('button[data-action]:not([data-action="toggle-toolbar"])').forEach(function(button) {
            button.disabled = false;
            button.addEventListener('click', function() {
              var action = button.getAttribute('data-action');
              if (action === 'play') {
                require('electron').ipcRenderer.invoke('recorder-control', { action: 'play' });
              } else if (action === 'pause') {
                require('electron').ipcRenderer.invoke('recorder-control', { action: 'pause' });
              } else if (action === 'cancel') {
                require('electron').ipcRenderer.invoke('recorder-control', { action: 'cancel' });
              } else if (action === 'assert-display') {
                var target = lastClickedTarget || document.activeElement;
                if (target && target.tagName) {
                  var selector = buildSelectorData(target, 'assert', target.innerText || target.textContent || '');
                  require('electron').ipcRenderer.invoke('record-assertion', {
                    assertionType: 'assertDisplay',
                    value: target.innerText || target.textContent || '',
                    selector: selector
                  });
                }
              } else if (action === 'assert-text') {
                var targetText = window.getSelection ? window.getSelection().toString().trim() : '';
                var target = lastClickedTarget || document.activeElement;
                if (!targetText && target && target.tagName) {
                  targetText = target.innerText || target.textContent || '';
                }
                if (target && target.tagName) {
                  var selector = buildSelectorData(target, 'assert', targetText);
                  require('electron').ipcRenderer.invoke('record-assertion', {
                    assertionType: 'assertText',
                    value: targetText,
                    selector: selector
                  });
                }
              }
            });
          });

          setCollapsed(false);
          return wrapper;
        };

        var attachFloatingToolbar = function() {
          try {
            createFloatingToolbar();
          } catch (error) {
            console.warn('toolbar attach error', error);
          }
        };

        document.addEventListener('click', function(event) {
          if (event.target.closest && event.target.closest('#recorder-floating-toolbar')) {
            return;
          }
          lastClickedTarget = event.target;
        }, true);

        var getStepValue = function(target, action, fallbackValue) {
          if (!target || !target.tagName) {
            return fallbackValue || '';
          }

          var tagName = target.tagName.toLowerCase();
          var ariaChecked = target.getAttribute('aria-checked');
          var ariaPressed = target.getAttribute('aria-pressed');
          var stateValue = ariaChecked || ariaPressed || target.getAttribute('data-state') || target.getAttribute('data-value');
          if (!stateValue && target.dataset && target.dataset.t) {
            stateValue = target.dataset.t;
          }

          if (action === 'click') {
            if (tagName === 'a' && (target.href || target.getAttribute('href'))) {
              return target.href || target.getAttribute('href') || '1';
            }
            if (stateValue) {
              return stateValue;
            }
            return '1';
          }

          if (action === 'input' || action === 'change') {
            if (tagName === 'select') {
              var selectedOption = target.options && target.selectedIndex >= 0 ? target.options[target.selectedIndex] : null;
              if (selectedOption) {
                return selectedOption.textContent || selectedOption.value || target.value || '';
              }
            }
            if (target.value !== undefined && target.value !== null && target.value !== '') {
              return target.value;
            }
            if (stateValue) {
              return stateValue;
            }
          }

          if (action === 'assert') {
            return fallbackValue || '';
          }

          return fallbackValue || '';
        };

        var buildXPath = function(element) {
          if (!element || element.nodeType !== 1) {
            return '/html';
          }
          var path = [];
          var current = element;
          while (current && current.nodeType === 1) {
            var index = 1;
            var sibling = current.previousElementSibling;
            while (sibling) {
              if (sibling.tagName === current.tagName) {
                index += 1;
              }
              sibling = sibling.previousElementSibling;
            }
            path.unshift(current.tagName.toLowerCase() + '[' + index + ']');
            current = current.parentElement;
          }
          return '//' + path.join('/');
        };

        var buildFullXPath = function(element) {
          if (!element || element.nodeType !== 1) {
            return '/html';
          }
          var path = [];
          var current = element;
          while (current && current.nodeType === 1) {
            var index = 1;
            var sibling = current.previousElementSibling;
            while (sibling) {
              if (sibling.tagName === current.tagName) {
                index += 1;
              }
              sibling = sibling.previousElementSibling;
            }
            path.unshift(current.tagName.toLowerCase() + '[' + index + ']');
            current = current.parentElement;
          }
          return '/' + path.join('/');
        };

        var inferElementType = function(element) {
          var tag = (element.tagName || 'div').toLowerCase();
          var role = (element.getAttribute('role') || '').toLowerCase();
          var className = (element.className || '').toLowerCase();
          var ariaRole = (element.getAttribute('aria-role') || '').toLowerCase();
          var type = (element.getAttribute('type') || '').toLowerCase();
          var inputType = (element.getAttribute('inputmode') || '').toLowerCase();
          var text = (element.innerText || '').trim();

          if (tag === 'input') {
            if (type === 'checkbox') {
              return 'checkbox';
            }
            if (type === 'radio') {
              return 'radio';
            }
            if (type === 'button' || type === 'submit' || type === 'reset') {
              return 'button';
            }
            if (type === 'range') {
              return 'range';
            }
            if (type === 'toggle' || className.indexOf('toggle') >= 0 || role === 'switch') {
              return 'toggle';
            }
            if (inputType === 'email' || inputType === 'text' || inputType === 'search' || inputType === 'tel' || inputType === 'url') {
              return 'input';
            }
            return 'input';
          }

          if (tag === 'select') {
            return 'select';
          }

          if (tag === 'option') {
            return 'select-option';
          }

          if (tag === 'textarea') {
            return 'textarea';
          }

          if (tag === 'button' || role === 'button' || type === 'button') {
            return 'button';
          }

          if (tag === 'a' || role === 'link') {
            return 'link';
          }

          if (role === 'combobox' || ariaRole === 'combobox' || className.indexOf('select') >= 0 || className.indexOf('dropdown') >= 0 || className.indexOf('combobox') >= 0 || className.indexOf('ant-select') >= 0 || className.indexOf('muisselect') >= 0 || className.indexOf('react-select') >= 0) {
            return 'select';
          }

          if (role === 'checkbox' || ariaRole === 'checkbox' || className.indexOf('checkbox') >= 0 || className.indexOf('check-box') >= 0 || element.hasAttribute('aria-checked')) {
            return 'checkbox';
          }

          if (className.indexOf('radio') >= 0) {
            return 'radio';
          }

          if (role === 'switch' || ariaRole === 'switch' || className.indexOf('toggle') >= 0 || className.indexOf('switch') >= 0 || (tag.indexOf('-') >= 0 && (element.hasAttribute('aria-pressed') || element.hasAttribute('aria-checked') || element.hasAttribute('data-t') || element.hasAttribute('data-customhandled') || className.indexOf('toggle') >= 0 || className.indexOf('switch') >= 0))) {
            return 'toggle';
          }

          if (text && text.length > 0) {
            return 'text';
          }

          return tag;
        };

        var predictElementType = function(element) {
          var inferredType = inferElementType(element);
          var configuredModel = window.__recorderAiModel || '';
          return {
            type: inferredType,
            source: configuredModel ? 'ai-model' : 'heuristic',
            model: configuredModel || 'heuristic'
          };
        };

        var buildSelectorData = function(element, action, value) {
          var tag = (element.tagName || 'div').toLowerCase();
          var text = (element.innerText || '').trim().slice(0, 80);
          var id = element.id ? '#' + element.id : null;
          var name = element.getAttribute('name') ? '[name="' + element.getAttribute('name') + '"]' : null;
          var placeholder = element.getAttribute('placeholder') ? '[placeholder="' + element.getAttribute('placeholder') + '"]' : null;
          var role = element.getAttribute('role') ? '[role="' + element.getAttribute('role') + '"]' : null;
          var ariaLabel = element.getAttribute('aria-label') ? '[aria-label="' + element.getAttribute('aria-label') + '"]' : null;
          var dataTestId = element.getAttribute('data-testid') ? '[data-testid="' + element.getAttribute('data-testid') + '"]' : null;
          var dataQa = element.getAttribute('data-qa') ? '[data-qa="' + element.getAttribute('data-qa') + '"]' : null;
          var type = element.getAttribute('type') ? '[type="' + element.getAttribute('type') + '"]' : null;
          var className = element.className && typeof element.className === 'string' && element.className.trim()
            ? '.' + element.className.trim().split(/\s+/).filter(Boolean).slice(0, 3).join('.')
            : null;

          var candidates = [];
          var addCandidate = function(css, score, label) {
            if (!css) {
              return;
            }
            candidates.push({ css: css, score: score, label: label, xpath: buildXPath(element), fullXPath: buildFullXPath(element) });
          };

          if (id) {
            addCandidate(tag + id, 100, 'id');
          }
          if (dataTestId) {
            addCandidate(tag + dataTestId, 95, 'data-testid');
          }
          if (dataQa) {
            addCandidate(tag + dataQa, 92, 'data-qa');
          }
          if (name) {
            addCandidate(tag + name, 90, 'name');
          }
          if (placeholder) {
            addCandidate(tag + placeholder, 88, 'placeholder');
          }
          if (ariaLabel) {
            addCandidate(tag + ariaLabel, 86, 'aria-label');
          }
          if (role) {
            addCandidate(tag + role, 82, 'role');
          }
          if (type) {
            addCandidate(tag + type, 78, 'type');
          }
          if (className) {
            addCandidate(tag + className, 68, 'class');
          }
          if (text) {
            addCandidate(tag + ':has-text("' + text + '")', 60, 'text');
          }
          addCandidate(tag + ':nth-of-type(1)', 25, 'nth-of-type');

          if (candidates.length === 0) {
            addCandidate(tag, 10, 'tag');
          }

          var best = candidates.sort(function(a, b) { return b.score - a.score; })[0];
          var prediction = predictElementType(element);
          return {
            css: best.css,
            xpath: best.xpath,
            fullXPath: best.fullXPath,
            recommendation: best.score >= 78 ? 'CSS' : best.score >= 40 ? 'Relative XPath' : 'Absolute XPath',
            rank: best.score,
            bestLabel: best.label,
            elementType: prediction.type,
            predictedElementType: prediction.type,
            predictionSource: prediction.source,
            predictionModel: prediction.model,
            value: value,
            action: action
          };
        };

        var recordTarget = function(event, action) {
          var target = event.target;
          if (!target || !target.tagName) {
            return;
          }
          if (target.closest && target.closest('#recorder-floating-toolbar')) {
            return;
          }
          var fallbackValue = target.value !== undefined && target.value !== null
            ? target.value
            : (target.innerText || target.textContent || '');
          var stepValue = getStepValue(target, action, fallbackValue);
          var selector = buildSelectorData(target, action, stepValue);
          var playwrightStep = action === 'click'
            ? "page.click('" + selector.css + "')"
            : action === 'input'
              ? "page.fill('" + selector.css + "', '" + String(selector.value || '').replace(/'/g, "\\'") + "')"
              : "page.locator('" + selector.css + "').click();";

          sendStep({
            type: action,
            playwrightStep: playwrightStep,
            elementType: selector.elementType,
            predictedElementType: selector.predictedElementType,
            predictionSource: selector.predictionSource,
            predictionModel: selector.predictionModel,
            action: action === 'click' ? 'click' : action === 'input' ? 'type' : 'change',
            description: (action === 'click' ? 'Clicked ' : action === 'input' ? 'Typed into ' : 'Changed ') + selector.elementType,
            css: selector.css,
            xpath: selector.xpath,
            fullXPath: selector.fullXPath,
            recommendation: selector.recommendation,
            rank: selector.rank,
            bestLabel: selector.bestLabel,
            value: stepValue
          });
        };

        var isTextInputTarget = function(target) {
          if (!target || !target.tagName) {
            return false;
          }
          var tag = target.tagName.toLowerCase();
          if (tag === 'textarea') {
            return true;
          }
          if (tag !== 'input') {
            return false;
          }
          var type = (target.type || 'text').toLowerCase();
          return ['text', 'search', 'email', 'tel', 'url', 'password', 'number', 'date', 'datetime-local', 'month', 'week', 'time'].indexOf(type) >= 0;
        };

        var buildInputCommitPayload = function(target) {
          var selector = buildSelectorData(target, 'input', target.value || '');
          var id = target.__recorderInputId || (target.__recorderInputId = 'input-' + Math.random().toString(36).slice(2));
          return {
            id: id,
            value: target.value || '',
            payload: {
              type: 'input',
              playwrightStep: "page.fill('" + selector.css + "', '" + String(target.value || '').replace(/'/g, "\\'") + "')",
              elementType: selector.elementType,
              predictedElementType: selector.predictedElementType,
              predictionSource: selector.predictionSource,
              predictionModel: selector.predictionModel,
              action: 'type',
              description: 'Typed into ' + selector.elementType,
              css: selector.css,
              xpath: selector.xpath,
              fullXPath: selector.fullXPath,
              recommendation: selector.recommendation,
              rank: selector.rank,
              bestLabel: selector.bestLabel,
              value: target.value || ''
            }
          };
        };

        var trackTextInput = function(event) {
          var target = event.target;
          if (!isTextInputTarget(target)) {
            return;
          }
          var payload = buildInputCommitPayload(target);
          require('electron').ipcRenderer.send('preview-input-draft', payload);
        };

        var commitTextInput = function(event) {
          var target = event.target;
          if (!isTextInputTarget(target)) {
            return;
          }
          var payload = buildInputCommitPayload(target);
          require('electron').ipcRenderer.send('preview-input-commit', payload);
        };

        var blurTextInput = function(event) {
          var target = event.target;
          if (!isTextInputTarget(target)) {
            return;
          }
          var payload = buildInputCommitPayload(target);
          require('electron').ipcRenderer.send('preview-input-blur', payload);
        };

        document.addEventListener('click', function(event) { recordTarget(event, 'click'); }, true);
        attachFloatingToolbar();
        var toolbarRestoreQueued = false;
        var toolbarObserver = new MutationObserver(function() {
          if (document.getElementById('recorder-floating-toolbar') || toolbarRestoreQueued) {
            return;
          }
          toolbarRestoreQueued = true;
          setTimeout(function() {
            toolbarRestoreQueued = false;
            attachFloatingToolbar();
          }, 0);
        });
        toolbarObserver.observe(document.documentElement, { childList: true, subtree: true });
        document.addEventListener('input', function(event) {
          if (isTextInputTarget(event.target)) {
            trackTextInput(event);
            return;
          }
          recordTarget(event, 'input');
        }, true);
        document.addEventListener('keydown', function(event) {
          if (event.key === 'Enter' && isTextInputTarget(event.target)) {
            commitTextInput(event);
          }
        }, true);
        document.addEventListener('blur', function(event) {
          if (isTextInputTarget(event.target)) {
            blurTextInput(event);
          }
        }, true);
        document.addEventListener('change', function(event) {
          if (isTextInputTarget(event.target)) {
            commitTextInput(event);
            return;
          }
          recordTarget(event, 'change');
        }, true);

        var originalOpen = window.open.bind(window);
        window.open = function(url, name, features) {
          sendStep({
            type: 'new-window',
            playwrightStep: "page.waitForEvent('popup')",
            elementType: 'window',
            action: 'open',
            description: 'Opened a new window/tab',
            css: '',
            xpath: '',
            fullXPath: '',
            rank: 0,
            bestLabel: 'window',
            value: url || ''
          });
          return originalOpen(url, name, features);
        };

        window.addEventListener('beforeunload', function() {
          toolbarObserver.disconnect();
          sendStep({
            type: 'tab-close',
            playwrightStep: 'page.close()',
            elementType: 'window',
            action: 'close',
            description: 'Closed the current tab/window',
            css: '',
            xpath: '',
            fullXPath: '',
            rank: 0,
            bestLabel: 'window',
            value: ''
          });
        });
      })();
    `;
    webContents.executeJavaScript(script);
  });
}

function loadPreviewUrl(url) {
  const targetUrl = normalizeUrl(url);

  if (previewMode === 'separate') {
    const preview = ensurePreviewWindow();
    if (preview && !preview.isDestroyed()) {
      preview.loadURL(targetUrl);
    }
  } else if (browserView && browserView.webContents) {
    mainWindow.setBrowserView(browserView);
    updateViewBounds();
    attachPreviewCapture(browserView.webContents);
    browserView.webContents.loadURL(targetUrl);
  }

  setTimeout(() => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.focus();
    }
  }, 150);

  return targetUrl;
}

function ensurePreviewWindow() {
  if (previewMode !== 'separate') {
    return null;
  }

  if (previewWindow && !previewWindow.isDestroyed()) {
    return previewWindow;
  }

  previewWindow = new BrowserWindow({
    width: 1200,
    height: 800,
    title: 'Recorder Preview',
    show: false,
    webPreferences: {
      contextIsolation: false,
      nodeIntegration: true,
      disableDialogs: true,
      spellcheck: false,
    },
  });

  previewWindow.once('ready-to-show', () => previewWindow.show());
  previewWindow.on('closed', () => {
    previewWindow = null;
  });

  attachPreviewCapture(previewWindow.webContents);
  return previewWindow;
}

async function stopRecording() {
  if (!activeSession) {
    return { status: 'idle', outputPath: null };
  }

  isStoppingRecording = true;
  const { browser, context, page, recordingsDir } = activeSession;
  let outputPath = null;
  let outputUrl = null;
  const video = page.video();

  try {
    await context.close();
  } catch (error) {
    console.warn('Unable to close recording context:', error);
  }

  try {
    if (video) {
      const savedVideoName = `recording-${new Date().toISOString().replace(/[:.]/g, '-')}.webm`;
      outputPath = path.join(recordingsDir, savedVideoName);
      await video.saveAs(outputPath);
      if (outputPath && fs.existsSync(outputPath)) {
        outputUrl = pathToFileURL(outputPath).href;
      } else {
        outputPath = null;
      }
    }
  } catch (error) {
    console.warn('Unable to resolve video path:', error);
  }

  try {
    await browser.close();
  } catch (error) {
    console.warn('Unable to close browser:', error);
  }

  activeSession = null;
  if (mainWindow && browserView) {
    mainWindow.setBrowserView(null);
  }
  isStoppingRecording = false;
  if (mainWindow) {
    mainWindow.webContents.send('recording-status', {
      status: 'stopped',
      outputPath,
      outputUrl,
      message: outputPath ? `Saved to ${outputPath}` : 'Recording stopped.',
    });
  }

  return { status: 'stopped', outputPath, outputUrl };
}

async function replayStepOnRecordingPage(payload, sessionId) {
  if (isStoppingRecording || sessionId !== recordingSessionId || !activeSession || !activeSession.page || !payload || !payload.action || !payload.css) {
    return;
  }

  const page = activeSession.page;
  if (page.isClosed()) {
    return;
  }
  try {
    if (payload.action === 'click') {
      await page.locator(payload.css).click({ timeout: 10000 });
      await page.waitForLoadState('domcontentloaded', { timeout: 10000 }).catch(() => {});
      return;
    }

    if (payload.action === 'type') {
      await page.locator(payload.css).fill(payload.value || '');
      return;
    }

    if (payload.action === 'change') {
      if (payload.elementType === 'select' || payload.predictedElementType === 'select') {
        try {
          await page.selectOption(payload.css, { value: payload.value });
        } catch (error) {
          await page.selectOption(payload.css, { label: payload.value });
        }
        return;
      }
      await page.locator(payload.css).fill(payload.value || '');
      return;
    }
  } catch (error) {
    if (!isStoppingRecording && sessionId === recordingSessionId && activeSession && !page.isClosed()) {
      console.warn('Replay step failed:', error);
    }
  }
}

async function replayNavigationOnRecordingPage(url, sessionId) {
  if (isStoppingRecording || sessionId !== recordingSessionId || !activeSession || !activeSession.page) {
    return;
  }

  const page = activeSession.page;
  if (page.isClosed() || page.url() === url) {
    return;
  }

  try {
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });
    pushStep({
      type: 'navigation',
      playwrightStep: `page.goto('${url}')`,
      elementType: 'page',
      action: 'navigate',
      description: `Navigated to ${url}`,
      css: '',
      xpath: '',
      fullXPath: '',
      recommendation: '',
      rank: 0,
      bestLabel: 'page',
      value: url,
    });
  } catch (error) {
    if (!isStoppingRecording && sessionId === recordingSessionId && activeSession && !page.isClosed()) {
      console.warn('Navigation replay failed:', error);
    }
  }
}

app.whenReady().then(() => {
  createWindow();
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});

app.on('activate', () => {
  if (BrowserWindow.getAllWindows().length === 0) {
    createWindow();
  }
});

ipcMain.on('preview-step', async (_event, payload) => {
  if (!payload || !activeSession || recordingState !== 'recording' || isStoppingRecording) {
    return;
  }

  const sessionId = recordingSessionId;
  pushStep(payload);
  replayQueue = replayQueue
    .catch(() => {})
    .then(() => replayStepOnRecordingPage(payload, sessionId));
  await replayQueue;
});

ipcMain.on('preview-assertion', (_event, payload) => {
  if (!payload) {
    return;
  }
  const assertionStep = buildAssertionStep(payload);
  pushStep(assertionStep);
});

ipcMain.handle('recorder-control', async (_event, { action }) => {
  if (action === 'pause') {
    setRecordingState('paused');
    return { ok: true, action };
  }

  if (action === 'play') {
    setRecordingState('recording');
    return { ok: true, action };
  }

  if (action === 'cancel') {
    capturedSteps = [];
    setRecordingState('cancelled');
    return { ok: true, action };
  }

  return { ok: false, action };
});

ipcMain.on('preview-input-draft', (_event, entry) => {
  if (!entry) {
    return;
  }
  inputCommitHandler.handleInput(entry);
});

ipcMain.on('preview-input-commit', (_event, entry) => {
  if (!entry) {
    return;
  }
  inputCommitHandler.handleEnter(entry);
});

ipcMain.on('preview-input-blur', (_event, entry) => {
  if (!entry) {
    return;
  }
  inputCommitHandler.handleBlur(entry);
});

ipcMain.handle('set-preview-url', async (_event, { url }) => {
  const targetUrl = loadPreviewUrl(url);
  return { targetUrl };
});

ipcMain.handle('set-preview-mode', async (_event, { mode }) => {
  previewMode = mode || 'embedded';
  updatePreviewVisibility();
  return { mode: previewMode };
});

ipcMain.handle('record-assertion', async (_event, payload) => {
  const assertionPayload = {
    assertionType: payload && payload.assertionType,
    value: payload && payload.value,
    selector: payload && payload.selector ? payload.selector : {
      css: '',
      xpath: '',
      fullXPath: '',
      rank: 0,
      elementType: 'unknown',
      predictedElementType: 'unknown',
      predictionSource: 'manual',
      predictionModel: 'manual',
      bestLabel: 'manual',
    },
  };
  const assertionStep = buildAssertionStep(assertionPayload);
  pushStep(assertionStep);
  return { ok: true, assertionType: assertionPayload.assertionType };
});

ipcMain.handle('start-recording', async (_event, { url }) => {
  if (activeSession) {
    return { status: 'recording', message: 'A recording is already active.' };
  }

  const targetUrl = normalizeUrl(url);
  isStoppingRecording = false;
  recordingSessionId += 1;
  replayQueue = Promise.resolve();
  capturedSteps = [];
  pushStep({
    type: 'navigation',
    playwrightStep: `page.goto('${targetUrl}')`,
    elementType: 'page',
    action: 'navigate',
    description: `Navigated to ${targetUrl}`,
    css: '',
    xpath: '',
    fullXPath: '',
    rank: 0,
    bestLabel: 'page',
    value: targetUrl,
  });

  loadPreviewUrl(targetUrl);
  const recordingsDir = path.join(app.getPath('videos'), 'electron-playwright-recordings');
  fs.mkdirSync(recordingsDir, { recursive: true });

  let browser;
  let context;
  let page;

  try {
    browser = await chromium.launch({ headless: true });
    context = await browser.newContext({
      viewport: { width: 1280, height: 720 },
      recordVideo: {
        dir: recordingsDir,
        size: { width: 1280, height: 720 },
      },
    });
    page = await context.newPage();

    await page.goto(targetUrl, {
      waitUntil: 'domcontentloaded',
      timeout: 30000,
    });
    await page.waitForTimeout(1500);

    activeSession = { browser, context, page, recordingsDir };

    setRecordingState('recording');
    if (mainWindow) {
      mainWindow.webContents.send('recording-status', {
        status: 'recording',
        targetUrl,
        message: `Recording ${targetUrl}`,
      });
    }

    return {
      status: 'recording',
      targetUrl,
      outputDir: recordingsDir,
      message: `Recording ${targetUrl}`,
    };
  } catch (error) {
    console.error('Unable to open target URL:', error);

    if (page) {
      await page.close().catch(() => {});
    }

    if (context) {
      await context.close().catch(() => {});
    }

    if (browser) {
      await browser.close().catch(() => {});
    }

    activeSession = null;

    if (mainWindow) {
      mainWindow.webContents.send('recording-status', {
        status: 'error',
        targetUrl,
        message: `Could not open ${targetUrl}: ${error.message}`,
      });
    }

    return {
      status: 'error',
      targetUrl,
      message: `Could not open ${targetUrl}: ${error.message}`,
    };
  }
});

ipcMain.handle('stop-recording', async () => {
  const result = await stopRecording();
  if (mainWindow) {
    mainWindow.webContents.send('recording-finished', result);
  }
  return result;
});

ipcMain.handle('get-status', async () => ({
  status: activeSession ? 'recording' : 'idle',
}));

ipcMain.handle('save-steps', async () => {
  const defaultName = `recorder-steps-${new Date().toISOString().replace(/[:.]/g, '-')}.json`;
  const result = await dialog.showSaveDialog(mainWindow, {
    title: 'Save recorded steps',
    defaultPath: path.join(app.getPath('downloads'), defaultName),
    filters: [{ name: 'JSON files', extensions: ['json'] }],
  });

  if (result.canceled || !result.filePath) {
    return { canceled: true };
  }

  await saveStepsToFile(result.filePath, capturedSteps);
  return { canceled: false, filePath: result.filePath, count: capturedSteps.length };
});
