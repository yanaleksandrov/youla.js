/**
 * Youla.js `$ajax` extension: XHR requests built from forms and fields, server-driven fragment
 * updates, CSRF headers, inline field errors and notifications. Configured via `Youla.ajax`.
 */
document.addEventListener('youla:init', () => {
  const BYTES_IN_MB = 1048576;
  const METHODS     = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'];
  const SAFE        = ['GET', 'HEAD'];

  // Actions that work without a "target" element.
  const GLOBAL_ACTIONS = ['changeURL', 'redirect', 'reload', 'notify'];

  const DEFAULTS = {
    baseURL: '',
    credentials: true,
    timeout: 0,
    headers: {},
    // Double-submit cookie: the cookie's value is sent back in the header; `false` disables it.
    csrf: {
      cookie: 'XSRF-TOKEN',
      header: 'X-XSRF-TOKEN',
    },
    // Class added to the requesting element and its `[type="submit"]` descendants while loading.
    loadingClass: 'is-loading',
    // Inline validation errors from a `{ errors: { name: messages } }` response; `false` disables them.
    errors: {
      field: '[name="{name}"]',
      wrapper: null,
      anchor: null,
      messageClass: 'ajax-error',
      invalidClass: 'is-invalid',
    },
    messages: {
      failed: 'Something went wrong. Please try again later.',
      network: 'No connection. Check the internet and try again.',
    },
  };

  Youla.ajax ??= {};

  let errorId = 0;

  /**
   * Registers `$ajax.get/post/put/patch/delete(route, payload, options)`; the third argument may also
   * be `onProgress`, followed by `options`. Dispatches `ajax:${route}` on success.
   *
   * @param {Event} e - Triggering event (unused).
   * @param {HTMLElement} el - Element `$ajax` was called on.
   * @returns {Object} `{ get, post, put, patch, delete }`, each `(route, payload?, options?) => Promise`;
   *   options: `{ headers, credentials, timeout, clearErrors, notify, el, onProgress }`.
   */
  Youla.method('ajax', (e, el) => {
    const ajax = (method, route, payload, onProgress, options = {}) => {
      const config = settings();
      const target = requestElement(el, options.el);

      abortPrevious(target);

      // Background requests (e.g. autocomplete) keep the errors of the last submit.
      if (options.clearErrors ?? true) {
        clearErrors(scopeOf(target));
      }

      const xhr  = target.__ajax = new XMLHttpRequest();
      const body = buildRequestBody(target, payload);
      const safe = SAFE.includes(method);
      const url  = resolveURL(route, config.baseURL, safe ? body : null);
      const done = xhr.__done = toggleLoading(target, config.loadingClass);

      xhr.open(method, url);
      xhr.withCredentials = options.credentials ?? config.credentials;
      xhr.timeout         = options.timeout ?? config.timeout;

      const headers = { ...config.headers, ...options.headers };

      // Read the cookie on every call, since the backend may rotate it; an explicit header wins.
      if (config.csrf && !safe && isSameOrigin(url) && !hasHeader(headers, config.csrf.header)) {
        const token = readCookie(config.csrf.cookie);
        if (token) {
          headers[config.csrf.header] = token;
        }
      }

      Object.entries(headers).forEach(([name, value]) => xhr.setRequestHeader(name, value));

      // Upload listeners force a CORS preflight, so attach them only when progress is wanted.
      if (onProgress) {
        xhr.onloadstart = xhr.upload.onprogress = event => onProgress(readProgress(event, xhr));
      }
      xhr.onloadend = event => {
        onProgress?.(readProgress(event, xhr));
        done();
      };

      // Errors move focus only if the user hasn't moved it since the request started.
      const focused = document.activeElement;
      const notifies = options.notify ?? true;

      return new Promise((resolve, reject) => {
        xhr.__reject = reject;

        xhr.onerror = xhr.ontimeout = () => {
          if (notifies) {
            notify(config.messages.network, 'error');
          }

          reject(handled(new Error('Youla.js: "$ajax" network error.')));
        };

        xhr.onload = () => {
          const parsed = parseJSON(xhr.responseText);

          if (xhr.status < 200 || xhr.status >= 300) {
            showErrors(target, parsed, config, focused, notifies);

            reject(handled(Object.assign(new Error(`Youla.js: "$ajax" failed with status ${xhr.status}.`), {
              status: xhr.status,
              data: parsed ?? xhr.responseText,
            })));
            return;
          }

          const data = parsed?.data ?? parsed ?? xhr.responseText;

          // A listener can override the resolution synchronously via "resolve".
          let settled = false;
          const override = value => {
            settled = true;
            resolve(value);
          };

          try {
            document.dispatchEvent(new CustomEvent(`ajax:${route}`, {
              detail: { data, el: target, resolve: override },
              bubbles: true,
              composed: true,
              cancelable: true,
            }));

            if (Array.isArray(data)) {
              data.forEach(item => applyFragment(item, config));
            }
          } catch (error) {
            console.error('Youla.js: "$ajax" fragment handling failed.', error);
          }

          if (!settled) {
            resolve(data);
          }
        };

        xhr.send(safe ? null : body);
      });
    };

    return METHODS.reduce((methods, method) => ({
      ...methods,
      [method.toLowerCase()]: (route, payload, onProgress, options) => {
        // "post(route, payload, { el })": an object in place of the callback is the options.
        if (onProgress && typeof onProgress === 'object') {
          options    = onProgress;
          onProgress = null;
        }
        return ajax(method, route, payload, onProgress ?? options?.onProgress, options ?? undefined);
      },
    }), {});
  });

  // Errors already reported to the user (or superseded requests) shouldn't surface as unhandled rejections.
  window.addEventListener('unhandledrejection', event => {
    if (event.reason?.handled) {
      event.preventDefault();
    }
  });

  /**
   * Merges `Youla.ajax` over the defaults; read per request so it can be changed at any time.
   *
   * @returns {Object} Effective configuration.
   */
  function settings() {
    const custom = Youla.ajax || {};
    const merge  = key => custom[key] === false ? false : { ...DEFAULTS[key], ...custom[key] };

    return {
      ...DEFAULTS,
      ...custom,
      csrf: merge('csrf'),
      errors: merge('errors'),
      messages: merge('messages'),
    };
  }

  /**
   * Picks the element a request runs on behalf of: the `el` option when it's an Element, else "el".
   *
   * @param {HTMLElement} el - Element `$ajax` was called on.
   * @param {*} [override] - The `el` request option.
   * @returns {HTMLElement}
   */
  function requestElement(el, override) {
    if (override === undefined || override === null) {
      return el;
    }
    if (override instanceof Element) {
      return override;
    }

    console.warn('Youla.js: "$ajax" option "el" must be an Element; the request runs on the calling element instead.', override);
    return el;
  }

  /**
   * Adds a message to the `$notice` variable registered by the app, if there is one.
   *
   * @param {string} message - Notification text.
   * @param {string} [type] - Notification type, e.g. "error" or "info".
   * @param {number} [duration] - Display time in ms.
   * @returns {void}
   */
  function notify(message, type, duration) {
    Youla.resolve('notice')?.add(message, type, duration);
  }

  /**
   * Marks an error as already reported, so it is not logged as an unhandled rejection.
   *
   * @param {Error} error - Error to mark.
   * @returns {Error} The same error.
   */
  function handled(error) {
    error.handled = true;
    return error;
  }

  /**
   * Prefixes a relative "route" with "baseURL"; for safe methods, appends the body as a query string.
   *
   * @param {string} route - Relative path or absolute URL.
   * @param {string} baseURL - Prefix for relative routes.
   * @param {FormData|null} query - Fields to append to the query string.
   * @returns {string} Request URL.
   */
  function resolveURL(route, baseURL, query) {
    const url = /^https?:\/\//.test(route) ? route : baseURL + route;
    if (!query) {
      return url;
    }

    const params = new URLSearchParams();
    query.forEach((value, key) => typeof value === 'string' && params.append(key, value));

    const search = params.toString();
    if (!search) {
      return url;
    }

    const [path, hash = ''] = url.split('#');
    return path + (path.includes('?') ? '&' : '?') + search + (hash && `#${hash}`);
  }

  /**
   * Finds the element whose fields receive inline errors: the closest form or component.
   *
   * @param {HTMLElement} el - Element the request was made from.
   * @returns {ParentNode}
   */
  function scopeOf(el) {
    return el.closest('form') ?? el.closest('[u-data]') ?? document;
  }

  /**
   * Shows a failed response's errors: inline next to matching fields, the rest as notifications.
   *
   * @param {HTMLElement} el - Element the request was made from.
   * @param {*} data - Parsed response body.
   * @param {Object} config - Effective configuration.
   * @param {Element|null} focused - Element focused when the request was sent.
   * @param {boolean} notifies - Whether errors not shown inline become notifications.
   * @returns {void}
   */
  function showErrors(el, data, config, focused, notifies) {
    const scope    = scopeOf(el);
    const errors   = data?.errors && typeof data.errors === 'object' ? data.errors : {};
    const unplaced = [];
    let first = null;

    Object.entries(errors).forEach(([name, messages]) => {
      const texts = [].concat(messages).filter(text => typeof text === 'string' && text !== '');
      const input = config.errors && !/^\d+$/.test(name) ? findField(scope, name, config.errors) : null;

      if (!input) {
        unplaced.push(...texts);
        return;
      }

      markField(input, texts, config.errors);
      first ??= input;
    });

    if (notifies && !first && !unplaced.length) {
      unplaced.push(typeof data?.message === 'string' && data.message ? data.message : config.messages.failed);
    }

    if (notifies) {
      [...new Set(unplaced)].forEach(text => notify(text, 'error'));
    }

    if (first && document.activeElement === focused) {
      first.focus({ preventScroll: true });
      first.scrollIntoView({ block: 'center', behavior: 'smooth' });
    }
  }

  /**
   * Finds the first visible, non-hidden field for the error key, trying `a.b.c`, `a[b][c]`, `a[b][c][]`.
   *
   * @param {ParentNode} scope - Where to search.
   * @param {string} name - Error key from the response.
   * @param {Object} options - The `errors` configuration.
   * @returns {HTMLElement|null}
   */
  function findField(scope, name, options) {
    const [head, ...rest] = name.split('.');
    const brackets = head + rest.map(part => `[${part}]`).join('');
    const names    = [...new Set([name, brackets, `${brackets}[]`])];

    for (const candidate of names) {
      const selector = options.field.replaceAll('{name}', CSS.escape(candidate));
      const input    = [...scope.querySelectorAll(selector)].find(field => {
        const box = (options.wrapper && field.closest(options.wrapper)) || field;
        return field.type !== 'hidden' && (box.checkVisibility?.() ?? true);
      });

      if (input) {
        return input;
      }
    }

    return null;
  }

  /**
   * Inserts an error message after the field and flags it as invalid until its value changes.
   *
   * @param {HTMLElement} input - Field to mark.
   * @param {string[]} texts - Error messages.
   * @param {Object} options - The `errors` configuration.
   * @returns {void}
   */
  function markField(input, texts, options) {
    const wrapper = (options.wrapper && input.closest(options.wrapper)) || input;
    const anchor  = (options.anchor && input.closest(options.anchor)) || input;
    const error   = document.createElement('div');

    // A field may still carry an error when the request skipped clearing.
    input.__ajaxClear?.();

    error.className   = options.messageClass;
    error.id          = `ajax-error-${++errorId}`;
    error.textContent = texts.join(' ');
    anchor.after(error);

    wrapper.classList.add(options.invalidClass);
    input.setAttribute('aria-invalid', 'true');
    input.setAttribute('aria-errormessage', error.id);

    const unwatch = watchProp(input, () => clear());

    const clear = input.__ajaxClear = () => {
      unwatch?.();
      error.remove();
      wrapper.classList.remove(options.invalidClass);
      input.removeAttribute('aria-invalid');
      input.removeAttribute('aria-errormessage');
      input.removeEventListener('input', clear);
      input.removeEventListener('change', clear);
      delete input.__ajaxClear;
    };

    input.addEventListener('input', clear);
    input.addEventListener('change', clear);
  }

  /**
   * Calls "callback" when the data bound to the field's `u-prop` changes, including programmatic writes.
   *
   * @param {HTMLElement} input - Field that may carry `u-prop`.
   * @param {Function} callback - Called on change.
   * @returns {Function|undefined} Stops watching; undefined if the field isn't bound.
   */
  function watchProp(input, callback) {
    const path = [...input.attributes].find(({ name }) => name === 'u-prop' || name.startsWith('u-prop.'))?.value;

    return path ? Youla.component(input)?.watch(path, callback) : undefined;
  }

  /**
   * Removes inline errors previously added by `$ajax` within "scope".
   *
   * @param {ParentNode} scope - Form, component or document.
   * @returns {void}
   */
  function clearErrors(scope) {
    scope.querySelectorAll('[aria-errormessage]').forEach(input => input.__ajaxClear?.());
  }

  /**
   * Checks whether a header is present, ignoring case.
   *
   * @param {Object} headers - Header map.
   * @param {string} name - Header name.
   * @returns {boolean}
   */
  function hasHeader(headers, name) {
    return Object.keys(headers).some(key => key.toLowerCase() === name.toLowerCase());
  }

  /**
   * Reads a cookie's current value from `document.cookie`.
   *
   * @param {string} name - Cookie name.
   * @returns {string|null} Decoded value, or null if absent.
   */
  function readCookie(name) {
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const match   = document.cookie.match(`(?:^|; )${escaped}=([^;]*)`);
    return match ? decodeURIComponent(match[1]) : null;
  }

  /**
   * Whether "url" resolves to the same origin as the current page.
   *
   * @param {string} url - Absolute or relative URL.
   * @returns {boolean}
   */
  function isSameOrigin(url) {
    return new URL(url, window.location.href).origin === window.location.origin;
  }

  /**
   * Aborts and rejects the in-flight request on "el", resetting its loading state and
   * detaching its handlers first so it can't touch the page afterwards.
   *
   * @param {HTMLElement} el - Element to check for a tracked request.
   * @returns {void}
   */
  function abortPrevious(el) {
    const xhr = el.__ajax;
    if (!xhr) {
      return;
    }

    xhr.onload = xhr.onerror = xhr.ontimeout = xhr.onloadstart = xhr.onloadend = xhr.upload.onprogress = null;
    xhr.abort();
    xhr.__done?.();
    xhr.__reject?.(handled(new DOMException('Superseded by a new "$ajax" call on the same element.', 'AbortError')));
  }

  /**
   * Adds "className" to "el" and its `[type="submit"]` descendants and marks "el" `aria-busy`.
   *
   * @param {HTMLElement} el - Element the request was made from.
   * @param {string} className - Loading class.
   * @returns {Function} Reverts both again.
   */
  function toggleLoading(el, className) {
    const elements = [el, ...el.querySelectorAll('[type="submit"]')];

    elements.forEach(element => element.classList.add(className));
    el.setAttribute('aria-busy', 'true');

    return () => {
      elements.forEach(element => element.classList.remove(className));
      el.removeAttribute('aria-busy');
    };
  }

  /**
   * Builds the request body from a form's fields (or a single field's value) plus "payload".
   *
   * @param {HTMLElement} el - Form or field the request was made from.
   * @param {Object} [payload] - Extra key/value pairs to append.
   * @returns {FormData}
   */
  function buildRequestBody(el, payload) {
    const isForm   = el.tagName === 'FORM';
    const formData = isForm ? new FormData(el) : new FormData();

    if (!isForm && el.name && 'value' in el) {
      if (el.type === 'file') {
        Array.from(el.files || []).forEach(file => formData.append(el.name, file));
      } else {
        formData.append(el.name, el.value);
      }
    }

    if (payload && typeof payload === 'object') {
      Object.entries(payload).forEach(([key, value]) => appendValue(formData, key, value));
    }

    return formData;
  }

  /**
   * Appends a value using bracket notation for nested data: `ids[]=1`, `item[tags][]=a`, `rows[0][id]=1`.
   * Skips null, undefined and empty arrays; files and blobs are appended as-is.
   *
   * @param {FormData} formData - Target body.
   * @param {string} key - Field name, including brackets of the parent levels.
   * @param {*} value - Value to append.
   */
  function appendValue(formData, key, value) {
    if (value == null) {
      return;
    }

    if (Array.isArray(value)) {
      // Nested items need an index, otherwise the server splits `rows[][id]` and `rows[][name]` into separate rows.
      value.forEach((item, index) => {
        const nested = Array.isArray(item) || isPlainObject(item);
        appendValue(formData, nested ? `${key}[${index}]` : `${key}[]`, item);
      });
    } else if (isPlainObject(value)) {
      Object.entries(value).forEach(([name, item]) => appendValue(formData, `${key}[${name}]`, item));
    } else {
      formData.append(key, value);
    }
  }

  /**
   * @param {*} value
   * @returns {boolean} Whether the value is an object literal (not a File, Blob, Date, etc.).
   */
  function isPlainObject(value) {
    if (typeof value !== 'object') {
      return false;
    }

    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
  }

  /**
   * Normalizes a progress event into the object passed to `onProgress`; `json` and `blob` are lazy.
   *
   * @param {ProgressEvent} event - "loadstart", "progress" or "loadend" event.
   * @param {XMLHttpRequest} xhr - Request the event belongs to.
   * @returns {Object} `{ raw, json, blob, status, url, loaded, total, percent, start, progress, end }`.
   */
  function readProgress(event, xhr) {
    const { loaded = 0, total = 0, type } = event;
    const { responseText: raw = '', status = 0, responseURL: url = '' } = xhr;

    return {
      raw,
      get json() {
        return parseJSON(raw);
      },
      get blob() {
        return new Blob([raw]);
      },
      status,
      url,
      loaded: toMegabytes(loaded),
      total: toMegabytes(total),
      percent: total > 0 ? Math.round((loaded / total) * 100) : 0,
      start: type === 'loadstart',
      progress: type === 'progress',
      end: type === 'loadend',
    };
  }

  /**
   * Parses "text" as JSON, or returns null if it's empty or malformed.
   *
   * @param {string} text - Text to parse.
   * @returns {*} Parsed value, or null.
   */
  function parseJSON(text) {
    try {
      return text ? JSON.parse(text) : null;
    } catch {
      return null;
    }
  }

  /**
   * Converts a byte count to megabytes, rounded to 2 decimal places.
   *
   * @param {number} bytes - Size in bytes.
   * @returns {number}
   */
  function toMegabytes(bytes) {
    return Math.round(bytes / BYTES_IN_MB * 100) / 100;
  }

  /**
   * Applies one fragment instruction `{ target?, [action[:delay]]: value }` to every matching element.
   * Actions without a delay run synchronously, so they are in place before the `$ajax` promise resolves.
   *
   * @param {Object} item - Fragment instruction.
   * @param {Object} config - Effective configuration.
   * @returns {void}
   */
  function applyFragment(item, config) {
    if (!item || typeof item !== 'object') {
      return;
    }

    const { target, ...actions } = item;
    const targets = target ? document.querySelectorAll(target) : [null];

    targets.forEach(element => {
      Object.entries(actions).forEach(([key, value]) => {
        const [action, delay] = key.split(':');

        if (!element && !GLOBAL_ACTIONS.includes(action)) {
          return;
        }

        const run = () => {
          try {
            runFragmentAction(action, element, value, config);
          } catch (error) {
            console.error(`Youla.js: "$ajax" fragment action "${action}" failed.`, error);
          }
        };

        if (delay === undefined) {
          run();
        } else {
          setTimeout(run, Number(delay) || 0);
        }
      });
    });
  }

  /**
   * Runs a single fragment action against "target"; unknown actions are ignored.
   *
   * @param {string} action - Action name, e.g. "update" or "classList.add".
   * @param {HTMLElement|null} target - Element the action applies to.
   * @param {*} value - Action's payload.
   * @param {Object} config - Effective configuration.
   * @returns {void}
   */
  function runFragmentAction(action, target, value, config) {
    switch (action) {
      case 'changeURL':
        window.history.pushState(null, '', value || '');
        break;
      case 'redirect':
        window.location = value || '';
        break;
      case 'reload':
        window.location.reload();
        break;
      case 'scrollTo':
        window.scrollBy({ top: target.getBoundingClientRect().top, behavior: 'smooth' });
        break;
      case 'scrollIntoView':
        target.scrollIntoView(value);
        break;
      case 'value':
        target.value = value ?? '';
        // Lets a u-prop-bound field pick up the change too.
        target.dispatchEvent(new Event('input', { bubbles: true }));
        break;
      case 'update':
        insertMarkup(target, 'replaceChildren', value);
        break;
      case 'replace':
        insertMarkup(target, 'replaceWith', value);
        break;
      case 'remove':
        target.remove();
        break;
      case 'before':
      case 'prepend':
      case 'append':
      case 'after':
        insertMarkup(target, action, value);
        break;
      case 'classList.add':
        target.classList.add(...[].concat(value).filter(Boolean));
        break;
      case 'classList.remove':
        target.classList.remove(...[].concat(value).filter(Boolean));
        break;
      case 'setAttribute': {
        const [name, attrValue] = value || [];
        if (name) {
          target.setAttribute(name, attrValue ?? '');
        }
        break;
      }
      case 'removeAttribute':
        if (value) {
          target.removeAttribute(value);
        }
        break;
      case 'notify': {
        // A message string, or "[message, type, duration]".
        const [message, type = 'info', duration] = [].concat(value);
        if (message) {
          notify(message, type, duration);
        }
        break;
      }
    }
  }

  /**
   * Inserts "html" relative to "target" with the given DOM method, then binds the new elements
   * to the nearest component right away rather than in the next microtask.
   *
   * @param {HTMLElement} target - Element the markup is inserted relative to.
   * @param {string} method - "replaceChildren", "replaceWith", "before", "prepend", "append" or "after".
   * @param {string} [html] - Markup to insert.
   * @returns {void}
   */
  function insertMarkup(target, method, html) {
    const template = document.createElement('template');
    template.innerHTML = html || '';

    const inserted = Array.from(template.content.children);
    target[method](template.content);

    inserted.forEach(el => {
      // A nested `u-data` root is constructed separately with its own scope.
      if (!el.isConnected || isComponentRoot(el)) {
        return;
      }

      Youla.component(el.parentElement)?.initialize(el);
    });
  }

  /**
   * @param {Element} el - Element to check.
   * @returns {boolean} Whether "el" carries `u-data`, with or without modifiers.
   */
  function isComponentRoot(el) {
    return Array.from(el.attributes).some(({ name }) => name === 'u-data' || name.startsWith('u-data.'));
  }
});
