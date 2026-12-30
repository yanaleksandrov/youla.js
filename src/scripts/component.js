import { domWalk, closestDirective } from './dom';
import { debounce } from './timing';
import { makeObservable, isRaw, RAW, readProperty, toRaw } from './reactivity';
import { saferEval } from './eval';
import { createEvent, getNextModifier, isKeyModifier, matchesKeyModifiers, SCROLL_EDGES, SCROLL_EDGE_GROUPS, SCROLL_OFFSET_MODIFIER } from './events';
import { getForData, createMagicVariables, createRefsProxy, withMagicVariables, splitMagicVariables } from './magic-variables';
import { getAttributes, parseAttribute, updateAttribute } from './attributes';
import { hydrateProps, generateExpressionForProp, resolvePropSource } from './props';
import { createDataProviderContext, isDataProvider } from './data';
import { storage, isStorageModifier, getStorageType } from './storage';
import { getDirective } from './directives';
import { parseEachExpression } from './directives/u-each';
import { getElementMethods, getListenerMethods } from './methods';
import { isUnsafeKey, getNestedObjectValue, parsePropPath } from './object-path';

// Window/document/outside listeners and intersect observers hold their own reference to "el", so this shared observer runs each one's cleanup once "el" leaves the DOM.
let disconnectObserver;
const disconnectCleanups = new Map();

export function cleanupOnDisconnect(el, cleanup) {
  if (!disconnectObserver) {
    disconnectObserver = new MutationObserver(() => {
      disconnectCleanups.forEach((cleanups, target) => {
        if (!target.isConnected) {
          cleanups.forEach(fn => {
            try {
              fn();
            } catch (error) {
              console.error('Youla.js: cleanup failed', target, error);
            }
          });
          disconnectCleanups.delete(target);
        }
      });
    });
    disconnectObserver.observe(document.body, { childList: true, subtree: true });
  }

  if (!disconnectCleanups.has(el)) {
    disconnectCleanups.set(el, []);
  }
  disconnectCleanups.get(el).push(cleanup);
}

// Functions already checked by "warnIfThisArrow()", and the sources already warned about.
const checkedFunctions = new WeakSet();
const warnedSources    = new Set();

/**
 * Warns once about a parameterless arrow function using "this", which never gets the component context.
 *
 * @param {string} name - The binding key, for the message.
 * @param {Function} fn - The binding value.
 */
function warnIfThisArrow(name, fn) {
  // A binding with parameters reads the context from its argument, so only parameterless ones are inspected.
  if (fn.length > 0 || checkedFunctions.has(fn)) {
    return;
  }
  checkedFunctions.add(fn);

  const source = Function.prototype.toString.call(fn);
  if (/^\s*(async\s+)?function/.test(source) || warnedSources.has(source)) {
    return;
  }

  // An arrow's "=>" comes before its body's opening "{", or there's no "{" at all.
  const braceIndex = source.indexOf('{');
  const arrowIndex = source.indexOf('=>');
  const isArrow    = arrowIndex !== -1 && (braceIndex === -1 || arrowIndex < braceIndex);

  if (isArrow && /\bthis\b/.test(source.slice(arrowIndex))) {
    warnedSources.add(source);
    console.warn(`Youla.js: u-bind key "${name}" is an arrow function using "this", which never refers to the component. Take the context as an argument instead: "${name}": $ => ...`);
  }
}

/**
 * Keeps only the "u-each" of a loop template, whose other bindings belong to its clones and have no loop variables yet.
 *
 * @param {Array<Object>} attributes - The element's resolved attribute descriptors.
 * @returns {Array<Object>} The first "u-each" alone, or "attributes" unchanged.
 */
function onlyLoop(attributes) {
  const loop = attributes.find(({ directive }) => directive === 'u-each');

  return loop ? [loop] : attributes;
}

// Compared by content so in-place mutations (e.g. an array "push") count as a change; falls back to identity for values JSON can't represent.
function serialize(value) {
  try {
    return JSON.stringify(value);
  } catch (error) {
    return value;
  }
}

/**
 * Returns the provider name a `u-data` expression without "as" is aliased to: "password" or "password(...)".
 *
 * @param {string} expression - The trimmed `u-data` expression.
 * @returns {string|null} The provider name, or null for any other expression.
 */
function defaultAlias(expression) {
  const [, name] = expression.match(/^([A-Za-z_$][\w$]*)\s*(?:\(|$)/) || [];
  return isDataProvider(name) ? name : null;
}

/**
 * Checks whether "component" or any of its ancestors uses "alias", which isn't part of their scope.
 *
 * @param {Component|null} component
 * @param {string} alias
 * @returns {boolean}
 */
function hasAncestorAlias(component, alias) {
  for (; component; component = component.parent) {
    if (component.alias === alias) {
      return true;
    }
  }
  return false;
}

export default class Component {
  /**
   * Builds a component rooted at "el": reads its "u-data" expression and modifiers, builds the
   * initial reactive data (data providers, form field values, storage), and performs the first render.
   *
   * @param {HTMLElement} el - The element carrying the "u-data" attribute.
   */
  constructor(el) {
    // Set before any directive runs, so lookups through "__x" (e.g. a Youla.variable() factory) see this component while it's still initializing.
    el.__x = this;

    // Modifiers only ever live in the attribute's own name (e.g. "u-data.local"), never in its value, so find the entry by directive root instead of assuming it's literally named "u-data".
    const { expression, modifiers } = getAttributes(el).find(({ directive }) => directive === 'u-data') || { expression: '{}', modifiers: [] };

    // u-data="object as o" gives the whole data object a local alias; without "as", a provider is aliased to its own name (see defaultAlias()).
    const [, dataExpression, alias] = expression.trim().match(/^([\s\S]+?)\s+as\s+([A-Za-z_$][\w$]*)$/) || [];

    // The nearest ancestor "u-data" component, if any (already initialized — componentDiscover() walks the document in order); see the "scope" getter below.
    const parentEl = closestDirective(el.parentElement, 'u-data');

    this.root          = el;
    this.parent        = parentEl ? parentEl.__x : null;
    // Populated by every child as it's constructed (see the bottom of this constructor) — lets
    // refresh() cascade a change down to a descendant whose binding falls through to this
    // component's scope (see the "scope" getter) instead of owning the property itself.
    this.children      = [];
    this.parent?.children.push(this);
    this.watchers      = [];
    this.name          = (dataExpression ?? expression).trim();
    this.alias         = alias || defaultAlias(this.name);
    this.implicitAlias = !alias && !!this.alias;
    this.storageType   = isStorageModifier(modifiers) ? getStorageType(modifiers) : null;
    // A duration modifier (e.g. "u-data.cookie.30d") sits right after "cookie"/"local" in the modifier list, same convention as "u-prop"; omitting it means a session cookie or no expiration at all.
    this.storageExpire = this.storageType ? getNextModifier(modifiers, this.storageType) : null;

    if (this.alias && this.parent && (this.alias in this.parent.scope || hasAncestorAlias(this.parent, this.alias))) {
      console.warn(`Youla.js: alias "${this.alias}" in u-data="${expression.trim()}" shadows "${this.alias}" of a parent component.`);
    }

    this.rawData = saferEval(this.name || '{}', createDataProviderContext(el));
    this.rawData = hydrateProps(el, this.rawData, this.parent, isDataProvider(this.name) ? this.name : null, node => this.resolveRawBindings(node));

    // Pulled out before observeData(), so "self" never becomes reactive, persisted, or visible in scope (where it would shadow window.self).
    this.selfBindings = null;
    if (this.rawData && typeof this.rawData === 'object' && Object.hasOwn(this.rawData, 'self')) {
      const selfBindings = this.rawData.self;
      delete this.rawData.self;

      if (selfBindings && typeof selfBindings === 'object' && !Array.isArray(selfBindings)) {
        this.selfBindings = selfBindings;
        // Snapshot taken before the first render writes "self" attributes, so only real markup counts as explicit.
        this.rootAttributeNames = new Set([...el.attributes].map(({ name }) => name));
      } else {
        console.warn(`Youla.js: "self" in u-data="${this.name}" must be an object of root bindings — ignored.`);
      }
    }

    // Rehydrate from whatever was persisted last time, on top of the fresh factory defaults, so new keys added later still show up for visitors with stale storage.
    if (this.storageType) {
      const saved = storage.get(`u-data:${this.name}`, this.storageType);
      if (saved) {
        try {
          const parsed = typeof saved === 'string' ? JSON.parse(saved) : saved;

          // Not Object.assign(): a JSON key literally named "__proto__" would, through its [[Set]] semantics, repoint this.rawData's own prototype instead of writing a plain "__proto__" data property.
          Object.keys(parsed).forEach(key => {
            if (!isUnsafeKey(key)) {
              this.rawData[key] = parsed[key];
            }
          });
        } catch (error) {}
      }
    }

    this.data = this.observeData(this.rawData);

    this.initialize(el);

    this.mount();
  }

  /**
   * Calls the data's "init()" once after the first render, and "destroy()" or the function "init()" returned once the root leaves the DOM.
   */
  mount() {
    const { init, destroy } = this.rawData ?? {};
    const root = this.root;

    if (typeof destroy === 'function') {
      cleanupOnDisconnect(root, () => destroy.call(this.createContext(root)));
    }

    if (typeof init !== 'function') {
      return;
    }

    // Deferred like "@load", so components later in the document are already initialized.
    queueMicrotask(async () => {
      try {
        const cleanup = await init.call(this.createContext(root));

        if (typeof cleanup === 'function') {
          cleanupOnDisconnect(root, cleanup);
        }
      } catch (error) {
        console.error('Youla.js: init() failed', root, error);
      }
    });
  }

  /**
   * Writes the component's raw data to storage, if "u-data" carries a ".local"/".cookie"
   * modifier — a no-op otherwise. Called after every reactive write.
   */
  persist() {
    if (this.storageType) {
      storage.set(`u-data:${this.name}`, this.rawData, this.storageType, { expires: this.storageExpire });
    }
  }

  /**
   * Alpine-style scope inheritance: this component's own data, falling back to the nearest
   * ancestor "u-data" component's scope for any name declared there but not here — every
   * read/write is attributed to whichever component actually owns the property.
   *
   * @returns {Object} "this.data" if there's no parent; otherwise a Proxy merging it with the parent's scope.
   */
  get scope() {
    if (!this.parent) {
      return this.data;
    }

    if (!this._scope) {
      const self = this;

      this._scope = new Proxy({}, {
        has: (_, prop) => prop in self.data || prop in self.parent.scope,
        get: (_, prop) => {
          if (prop === RAW) {
            return toRaw(self.data);
          }
          return (prop in self.data) ? self.data[prop] : self.parent.scope[prop];
        },
        set: (_, prop, value) => {
          if (prop in self.data || !(prop in self.parent.scope)) {
            self.data[prop] = value;
          } else {
            self.parent.scope[prop] = value;
          }
          return true;
        },
      });
    }

    return this._scope;
  }

  /**
   * Finds the data that "prop" resolves to in "scope": this component's own, or the nearest ancestor's declaring it.
   *
   * @param {string|symbol} prop
   * @returns {Object} The owning component's observable data.
   */
  getOwnerData(prop) {
    let owner = this;
    while (owner.parent && !(prop in owner.data)) {
      owner = owner.parent;
    }
    return owner.data;
  }

  /**
   * Evaluates an expression (or calls a function) against the component's data, tracking
   * which top-level data properties were read via a dependency-tracking proxy.
   *
   * @param {string|Function} expressionOrFn - A JS expression string, or a function (e.g. a u-bind method) called with the proxy as "this".
   * @param {Object} [additionalHelperVariables] - Extra variables available alongside the component's data (loop/magic variables).
   * @returns {{output: *, deps: string[]}} The evaluated result and the property names it read.
   */
  evaluate(expressionOrFn, additionalHelperVariables) {
    const self  = this;
    const scope = this.scope;
    const deps  = [];

    const makeProxy = (data) => new Proxy(data, {
      get(target, prop, receiver) {
        // Lets reactivity.js's toRaw() see through this proxy too, so a value read here and written back through makeObservable's proxy isn't wrapped again (see toRaw()).
        if (prop === RAW) {
          return toRaw(target);
        }

        deps.push(prop);

        // A getter's "this" is the data declaring it, so a child's same-named property can't leak into a parent's getter.
        const owner = target === scope ? self.getOwnerData(prop) : target;
        const value = readProperty(owner, prop, owner === target ? receiver : makeProxy(owner));

        // Same exclusion as reactivity.js's own wrap(): a DOM node or a built-in like File must come back raw, or identity checks (e.g. against "$el") and native methods fail on the wrapper.
        return (typeof value === 'object' && value !== null && !isRaw(value)) ? makeProxy(value) : value;
      }
    });

    const proxiedData = makeProxy(scope);

    // Magic variables skip the tracking proxy since wrapping a DOM element would break native calls like $el.closest(); they're layered onto $data instead (see withMagicVariables).
    const { magicVariables, otherVariables } = splitMagicVariables(additionalHelperVariables);

    // "u-each" loop variables are passed to saferEval as separate parameters, so object-valued ones are wrapped the same way here or property reads on them go untracked.
    const trackedHelperVariables = Object.fromEntries(
      Object.entries(otherVariables).map(([key, value]) => [
        key, (typeof value === 'object' && value !== null && !isRaw(value)) ? makeProxy(value) : value
      ])
    );

    // Resolved outside the tracking proxy, so a method never lands in "deps".
    const methods     = magicVariables.$el ? getElementMethods(magicVariables.$el, this) : undefined;
    const contextData = withMagicVariables(proxiedData, magicVariables, methods);

    // A u-bind entry may hand back a function — it gets the same tracked context as "this" and as its argument, so an arrow function works too.
    const output = typeof expressionOrFn === 'function'
      ? expressionOrFn.call(contextData, contextData)
      : saferEval(expressionOrFn, contextData, trackedHelperVariables);

    return { output, deps };
  }

  /**
   * Reads every directive/event/bind attribute off "el", expanding any "u-bind" entry into the
   * individual directive/event/bind entries its expression resolves to (e.g. u-bind="trigger"
   * referencing a Youla.data() factory's returned object), plus the "self" bindings on the root.
   *
   * @param {HTMLElement} el - The element to read attributes from.
   * @returns {Array<Object>} The resolved list of attribute descriptors.
   */
  resolveAttributes(el) {
    // Built lazily on first use since most elements carry no "u-bind" attribute, and building it calls every registered Youla.variable() factory — paying that cost per element, per domWalk pass, would be pure waste.
    let additionalHelperVariables;

    const attributes = getAttributes(el).flatMap(attribute => {
      if (attribute.directive !== 'u-bind') {
        return [attribute];
      }

      additionalHelperVariables ??= this.getHelperVariables(el);

      let bindings;
      try {
        ({ output: bindings } = this.evaluate(attribute.expression, additionalHelperVariables));
      } catch (error) {
        return [];
      }

      if (!bindings || typeof bindings !== 'object') {
        return [];
      }

      return this.withoutCloneLoop(el, this.expandBindings(el, Object.entries(bindings)));
    });

    if (el !== this.root || !this.selfBindings) {
      return onlyLoop(attributes);
    }

    // Explicit markup and the root's own "u-bind" win on a key collision; events never collide, both handlers are attached.
    const explicitNames = new Set(attributes.map(({ name }) => name));
    const selfEntries   = Object.entries(this.selfBindings).filter(([name]) => {
      return name.startsWith('@') || (!this.rootAttributeNames.has(name) && !explicitNames.has(name));
    });

    return onlyLoop([...this.withoutCloneLoop(el, this.expandBindings(el, selfEntries)), ...attributes]);
  }

  /**
   * Resolves "el"'s "u-bind" sets before "this.data" exists, against the raw data falling back to the parent's scope.
   * Side-effect free, unlike "expandBindings()": only parses the entries, never writes attributes.
   *
   * @param {HTMLElement} el - The element to read "u-bind" attributes from.
   * @returns {Array<Object>} The parsed attribute descriptors of every "u-bind" entry.
   */
  resolveRawBindings(el) {
    const bindAttributes = getAttributes(el).filter(({ directive }) => directive === 'u-bind');
    if (bindAttributes.length === 0) {
      return [];
    }

    const raw         = this.rawData;
    const parentScope = this.parent?.scope;
    const context     = parentScope ? new Proxy({}, {
      has: (_, prop) => prop in raw || prop in parentScope,
      get: (_, prop) => (prop in raw) ? raw[prop] : parentScope[prop],
    }) : raw;

    const contextData    = withMagicVariables(context, this.getMagicVariables(el));
    const localVariables = {...(this.alias ? { [this.alias]: raw } : {}), ...getForData(el)};

    return bindAttributes.flatMap(({ expression }) => {
      let bindings;
      try {
        bindings = saferEval(expression, contextData, localVariables);
      } catch (error) {
        return [];
      }

      return bindings && typeof bindings === 'object'
        ? Object.entries(bindings).filter(([, value]) => typeof value === 'string').map(([name, value]) => parseAttribute(name, value))
        : [];
    });
  }

  /**
   * Drops a bound "u-each" from a "u-each" clone, which inherits its template's "u-bind" and would otherwise loop forever.
   *
   * @param {HTMLElement} el - The element the bindings apply to.
   * @param {Array<Object>} attributes - The expanded attribute descriptors.
   * @returns {Array<Object>} The descriptors without "u-each" when "el" is a clone.
   */
  withoutCloneLoop(el, attributes) {
    return el.__x_each_clone ? attributes.filter(({ directive }) => directive !== 'u-each') : attributes;
  }

  /**
   * Turns "u-bind"-style [key, value] entries into attribute descriptors for "el".
   *
   * @param {HTMLElement} el - The element the bindings apply to.
   * @param {Array<Array>} entries - The binding object's entries.
   * @returns {Array<Object>} The resolved attribute descriptors.
   */
  expandBindings(el, entries) {
    return entries.flatMap(([name, value]) => {
      const isFn    = typeof value === 'function';
      const parsed  = parseAttribute(name, value);

      if (isFn) {
        warnIfThisArrow(name, value);
      }

      // A key with no u-/@/: prefix (e.g. "type") is a plain HTML attribute, written directly as markup.
      const isPlainAttribute = !parsed.directive && !parsed.event && !parsed.bind;

      // A "u-*" key that isn't a registered directive (e.g. "u-ref") is read straight off the element instead (see createRefsProxy), so write it as a real attribute since there's none to read yet.
      if (parsed.directive && !getDirective(parsed.directive)) {
        el.setAttribute(name, isFn ? value.call(this.scope, this.scope) : value);
        return [];
      }

      return [{
        ...parsed,
        expression: value,
        bind: parsed.bind || isPlainAttribute,
        // Strings on a "u-*"/"@"/":" key are expressions (evaluated, reactive); functions are always computed; anything else is a one-time static value applied as-is.
        literal: !isFn && (isPlainAttribute || typeof value !== 'string')
      }];
    });
  }

  /**
   * Wraps "data" in a Proxy that tracks writes: each "set" queues the property in "concernedData"
   * and triggers a refresh (plus persist); an array mutator instead forces every binding to
   * re-run, since its change (e.g. a "push") isn't one property name deps can match against.
   *
   * @param {Object} data - The raw data object to make observable.
   * @returns {Object} The observable (proxied) version of "data".
   */
  observeData(data) {
    this.concernedData = [];

    return makeObservable(data, (prop, force) => {
      // A directive can write reactive data as a side effect of its own first application during "initialize()" — harmless, since that single top-down pass hasn't reached dependents yet, so scheduling a refresh here would just re-run everything a second time for nothing.
      if (this._mounting) {
        return;
      }

      if (force) {
        this.refresh(true);
        this.persist();
        return;
      }

      if (!this.concernedData.includes(prop)) {
        this.concernedData.push(prop);
        this.refresh();
        this.persist();
      }
    });
  }

  /**
   * Resolves an attribute's output and (when "withDeps" is set) the deps it reads — the
   * "u-each"/"u-prop" special-casing shared by both "initialize()" and "refresh()".
   *
   * @param {Object} attribute - A parsed attribute descriptor, as returned by "resolveAttributes()".
   * @param {Object} additionalHelperVariables - Extra variables available to the expression (see "evaluate()").
   * @param {Object} [options]
   * @param {boolean} [options.withDeps] - When true, also resolves the deps the attribute reads.
   * @returns {{output: *, deps: string[]}} The resolved output, and (when requested) its tracked deps.
   */
  computeOutput(attribute, additionalHelperVariables, { withDeps = false } = {}) {
    const { directive, expression, literal } = attribute;
    let output = expression, deps = [];

    if (directive === 'u-each') {
      if (withDeps) {
        // "output" stays the raw expression (u-each parses it itself); "items" is evaluated only to track what it reads, e.g. "a" in "fn(a)" or "a.filter(...)".
        const { items } = parseEachExpression(expression);

        try {
          ({ deps } = this.evaluate(items, additionalHelperVariables));
        } catch (error) {
          // Not evaluable yet: fall back to its leading identifier, or an empty deps list would gate the loop off for good.
          const [rootIdentifier] = (items ?? '').match(/^[A-Za-z_$][\w$]*/) ?? [];
          deps = rootIdentifier ? [rootIdentifier] : [];
        }
      }
    } else if (directive === 'u-prop') {
      // "expression" is a property path, not a JS expression, so it's read straight off "scope" (which falls through to an ancestor component), or off a loop variable that declares its first segment.
      output = getNestedObjectValue(resolvePropSource(expression, this.scope, this.getPropVariables(additionalHelperVariables)), expression);

      if (withDeps) {
        const [rootIdentifier] = parsePropPath(expression);
        deps = rootIdentifier ? [rootIdentifier] : [];
      }
    } else if (!literal) {
      try {
        ({ output, deps } = this.evaluate(expression, additionalHelperVariables));
      } catch (error) {
        output = undefined;
      }
    }

    return { output, deps };
  }

  /**
   * Dispatches a resolved attribute: attribute binding ("bind") writes "output" straight onto
   * the element, while a directive attribute hands it off to its registered implementation.
   *
   * @param {HTMLElement} el - The element the attribute belongs to.
   * @param {Object} attribute - The parsed attribute descriptor.
   * @param {*} output - The attribute's resolved output, from "computeOutput()".
   * @param {Object} additionalHelperVariables - Forwarded to the directive implementation, if any.
   */
  applyAttribute(el, attribute, output, additionalHelperVariables) {
    const { directive, bind, name } = attribute;

    if (bind) {
      updateAttribute(el, name.replace(':', ''), output);
    } else {
      getDirective(directive)(el, output, attribute, this, additionalHelperVariables);
    }
  }

  /**
   * Performs the component's first render: walks the DOM from "root", attaching listeners and
   * running directives once per element ("el.__x_initialized" guards re-entry, since a directive
   * that inserts child markup gets revisited within the same domWalk pass).
   *
   * @param {HTMLElement} root - The root element to walk and initialize.
   */
  initialize(root) {
    const self = this;

    // Suppresses the refresh a reactive write would otherwise schedule (see observeData()) while this mount pass is still applying every binding itself, once, in document order.
    // Restored rather than reset, since "u-each" initializes its new clones synchronously from inside an outer pass.
    const wasMounting = this._mounting;
    this._mounting = true;

    try {
      domWalk(root, el => {
        if (el.__x_initialized) {
          return;
        }
        el.__x_initialized = true;

        const attributes = self.resolveAttributes(el);
        if (attributes.length === 0) {
          return;
        }

        // Skipped for the vast majority of elements, which carry no u-*/@/: attribute at all (same lazy cost as resolveAttributes()).
        const additionalHelperVariables = self.getHelperVariables(el);

        attributes.forEach(attribute => {
          let {directive, event, expression, modifiers, bind} = attribute;

          let propExpression;
          if (directive === 'u-prop') {
            propExpression = generateExpressionForProp(el, self.scope, attribute, self.getPropVariables(additionalHelperVariables));

            // If the element we are binding to is a select, a radio, or checkbox we'll listen for the change event instead of the "input" event.
            // A single <select> reports type "select-one"; widgets like SlimSelect dispatch only "change".
            event = el.tagName === 'SELECT' || ['checkbox', 'radio'].includes(el.type) || modifiers.includes('lazy')
              ? 'change'
              : 'input';
          }

          if (event) {
            // "u-prop"'s own modifiers (.number, .trim, .local, .cookie, .lazy) shape the bound value, not the event, so only forward modifiers for a real "@event" attribute.
            self.attachListener(el, event, directive === 'u-prop' ? [] : modifiers, propExpression || expression);
          }

          if (propExpression) {
            self.syncOnReset(el, expression, propExpression);
          }

          // Attribute binding ("bind") is a distinct mechanism from directives, resolved and dispatched the same way but never looked up in the directive registry; see ./attributes
          if (bind || getDirective(directive)) {
            const { output, deps } = self.computeOutput(attribute, additionalHelperVariables, { withDeps: true });

            // Seeds refresh()'s own "el.__x_deps" cache so the first change-triggered refresh already knows this attribute's real deps instead of treating it as unconditionally due for a re-run.
            el.__x_deps ??= {};
            el.__x_deps[attribute.name] = deps;

            self.applyAttribute(el, attribute, output, additionalHelperVariables);
          }
        });
      });
    } finally {
      this._mounting = wasMounting;
    }
  }

  /**
   * Re-evaluates every element's bindings, re-running only those whose deps changed since the
   * last flush; clears "concernedData" once the pass completes.
   *
   * @param {boolean|HTMLElement} [force] - `true` re-runs every binding in this component; an `HTMLElement` re-runs only that element's own bindings.
   */
  refresh(force = false) {
    const self = this;

    if (force instanceof HTMLElement) {
      this.pendingForceElements ??= new Set();
      this.pendingForceElements.add(force);
    } else {
      // OR'd across calls before the debounced flush runs, so a forced call is never lost to a later plain one.
      this.pendingForceRefresh = this.pendingForceRefresh || force;
    }

    // Built once and reused, not recreated per call — otherwise each write in a fast burst (e.g. a dragged slider) would queue its own full domWalk instead of coalescing.
    this.refreshPending = true;
    this.scheduleRefresh ??= debounce(() => {
      self.refreshPending = false;

      const force         = self.pendingForceRefresh;
      const forceElements = self.pendingForceElements;
      self.pendingForceRefresh   = false;
      self.pendingForceElements = null;

      self.flush(force, forceElements);
    }, 0);

    this.scheduleRefresh();
  }

  /**
   * Does the actual work of "refresh()": walks this component's own subtree applying whatever
   * bindings are due, then cascades down to every nested "u-data" child so a binding there that
   * falls through to this component's own scope (see the "scope" getter) doesn't go stale.
   * Cascading calls this directly rather than "child.refresh()" so a change reaches every
   * descendant within the same flush, however deep the nesting — going through "refresh()" again
   * would chain one extra debounced tick per level.
   *
   * @param {boolean} force - Re-runs every binding, in this component and every descendant, regardless of "concernedData".
   * @param {Set<HTMLElement>} [forceElements] - Elements (in this component only) to re-run regardless of "concernedData".
   */
  flush(force, forceElements) {
    const self = this;

    // A render can add, move or remove "u-ref" elements.
    self.refsCache?.clear();

    domWalk(self.root, el => {
      // Set by "u-each" on nodes it reused, whose loop variables just changed.
      const reused = !!el.__x_force_refresh;
      delete el.__x_force_refresh;

      const attributes = self.resolveAttributes(el);
      if (attributes.length === 0) {
        return;
      }

      const elementForced = force || reused || !!forceElements?.has(el);

      // An element inside a "u-each" clone only carries its loop variables on "__x_for_data", so resolve them here too or bindings referencing them stop updating after the first render.
      // Skipped for the vast majority of elements, which carry no u-*/@/: attribute at all (same lazy cost as resolveAttributes()).
      const additionalHelperVariables = self.getHelperVariables(el);

      attributes.forEach(attribute => {
        const { directive, bind, name } = attribute;

        if (bind || getDirective(directive)) {
          // u-prop's tracked dep is only its root identifier, but a write reports the leaf prop — possibly to an ancestor's concernedData via scope — so u-prop always re-syncs on any refresh instead of being gated by "concernedData".
          const alwaysSync = directive === 'u-prop';

          // Keyed per element/attribute so unrelated bindings can skip computeOutput() entirely — evaluate() runs the expression for real, so a binding with a side effect would otherwise re-run on every refresh regardless of whether its output changes.
          el.__x_deps ??= {};
          const previousDeps = el.__x_deps[name];

          if (!elementForced && !alwaysSync && previousDeps && !previousDeps.some(dep => self.concernedData.includes(dep))) {
            return;
          }

          const { output, deps } = self.computeOutput(attribute, additionalHelperVariables, { withDeps: true });
          el.__x_deps[name] = deps;

          if (elementForced || alwaysSync || !previousDeps || self.concernedData.some(dep => deps.includes(dep))) {
            self.applyAttribute(el, attribute, output, additionalHelperVariables);
          }
        }
      });
    });

    // A nested "u-data" child's binding can fall through to this component's own scope (see the
    // "scope" getter) instead of owning the property itself — domWalk() above never reaches into
    // it (it stops at the child's own boundary) and the child's own gating reads its own
    // "concernedData", which this component's write never touched. Without cascading, such a
    // binding would apply once at mount and then never again. Forwarding "concernedData" (rather
    // than forcing) lets each child keep gating its own bindings normally; a child that happens to
    // own a same-named local property just runs one harmless extra check.
    self.children = self.children.filter(child => child.root.isConnected);

    if (force) {
      self.children.forEach(child => child.flush(true));
    } else if (self.concernedData.length > 0) {
      self.children.forEach(child => {
        self.concernedData.forEach(prop => {
          if (!child.concernedData.includes(prop)) {
            child.concernedData.push(prop);
          }
        });
        child.flush(false);
      });
    }

    self.concernedData = [];

    // After the reset, so a callback's own write isn't dropped from the next refresh.
    self.watchers.forEach(watcher => watcher.check());

    if (self.nextTicks) {
      self.runNextTicks();
    }
  }

  /**
   * Resolves after the next flush, or in the next microtask if no update is scheduled.
   *
   * @param {Function} [callback] - Called at the same moment.
   * @returns {Promise<void>}
   */
  nextTick(callback) {
    return new Promise(resolve => {
      (this.nextTicks ??= []).push(() => {
        callback?.();
        resolve();
      });

      // Re-checked in the microtask, so a write made right after the call is still awaited.
      queueMicrotask(() => this.refreshPending || this.runNextTicks());
    });
  }

  /**
   * Calls every callback queued by "nextTick()".
   */
  runNextTicks() {
    const queue = this.nextTicks ?? [];
    this.nextTicks = null;

    queue.forEach(fn => {
      try {
        fn();
      } catch (error) {
        console.error('Youla.js: $nextTick() callback failed', this.root, error);
      }
    });
  }

  /**
   * Calls "callback(value, oldValue)" whenever the value at "path" changes, checked after each refresh.
   *
   * @param {string|Function} path - A dot/bracket property path, resolved through "scope", or a getter returning the watched value.
   * @param {Function} callback - Receives the new and previous values.
   * @returns {Function} Stops watching.
   */
  watch(path, callback) {
    const read = typeof path === 'function' ? path : () => getNestedObjectValue(this.scope, path);

    let value    = read();
    let snapshot = serialize(value);

    const watcher = {
      check: () => {
        const next         = read();
        const nextSnapshot = serialize(next);

        if (nextSnapshot !== snapshot) {
          const oldValue = value;
          [value, snapshot] = [next, nextSnapshot];
          callback(next, oldValue);
        }
      },
    };

    this.watchers.push(watcher);

    return () => {
      this.watchers = this.watchers.filter(item => item !== watcher);
    };
  }

  /**
   * Builds and attaches a DOM listener for "@event" (or u-prop's synthetic event), applying its
   * modifiers (retargeting, passive/capture, delay, prevent, stop, scroll edges, outside, key filters,
   * once, load/intersect).
   *
   * @param {HTMLElement} el - The element the listener conceptually belongs to.
   * @param {string} event - The event name to listen for (e.g. "click", "load", "intersect").
   * @param {string[]} modifiers - The attribute's modifiers, driving the behavior above.
   * @param {string|Function} expression - The expression or function to run when the event fires.
   */
  attachListener(el, event, modifiers, expression) {
    // Lets each modifier below wrap the handler in its own middleware, in any combination, without the branches knowing about each other.
    const wrapHandler = (callback, wrapper) => e => wrapper(callback, e);

    let target  = el;
    let options = {};
    let handler = e => this.invokeListener(expression, e, el);

    // "el"'s own document/window, not this script's — matters inside a same-origin iframe with its own document, where a keydown on it must not bubble out to the parent's window instead.
    if (modifiers.includes('window')) {
      target = el.ownerDocument.defaultView;
    }

    if (modifiers.includes('document')) {
      target = el.ownerDocument;
    }

    if (modifiers.includes('passive')) {
      options.passive = true;
    }

    if (modifiers.includes('capture')) {
      options.capture = true;
    }

    if (modifiers.includes('delay')) {
      handler = debounce(handler, Number(getNextModifier(modifiers, 'delay').split('ms')[0]) || 250);
    }

    if (modifiers.includes('prevent')) {
      handler = wrapHandler(handler, (next, e) => { e.preventDefault(); next(e); });
    }

    if (modifiers.includes('stop')) {
      handler = wrapHandler(handler, (next, e) => { e.stopPropagation(); next(e); });
    }

    // "left"/"right" are also key aliases, so on "scroll" edge modifiers are pulled out before the key filter below.
    const edgeModifiers = event === 'scroll' ? modifiers.filter(modifier => modifier in SCROLL_EDGES || modifier in SCROLL_EDGE_GROUPS) : [];

    if (edgeModifiers.length) {
      const edges    = [...new Set(edgeModifiers.flatMap(modifier => SCROLL_EDGE_GROUPS[modifier] || modifier))];
      const match    = modifiers.map(modifier => modifier.match(SCROLL_OFFSET_MODIFIER)).find(Boolean);
      const offset   = !match ? () => 1 : match[2] === '%' ? size => size * match[1] / 100 : () => Number(match[1]);
      const doc      = el.ownerDocument;
      const scroller = target === el ? el : doc.scrollingElement || doc.documentElement;
      const rtl      = edges.some(edge => edge === 'left' || edge === 'right') && doc.defaultView.getComputedStyle(scroller).direction === 'rtl';
      const once     = modifiers.includes('once');

      let done = false;

      handler = wrapHandler(handler, (next, e) => {
        if (done || !edges.some(edge => SCROLL_EDGES[edge](scroller, offset, rtl))) {
          return;
        }

        // The initial check bypasses addEventListener, so ".once" can't rely on its "once" option and removes the listener itself.
        if (once) {
          done = true;
          target.removeEventListener(event, handler, options);
        }

        next(e);
      });

      // Deferred like "@load", so the initial check sees the finished markup (e.g. content that already fits the area); ".lazy" waits for a real scroll instead.
      if (!modifiers.includes('lazy')) {
        queueMicrotask(() => handler(createEvent(event, {})));
      }
    }

    if (modifiers.includes('outside')) {
      target = el.ownerDocument;

      handler = wrapHandler(handler, (next, e) => {
        // Ignore a click that came from the element or within it.
        if (el.contains(e.target)) {
          return;
        }

        // Ignore clicks while this element isn't currently visible.
        if (el.offsetWidth < 1 && el.offsetHeight < 1) {
          return;
        }

        if (e.target.isConnected === false) {
          return;
        }

        next(e);
      });
    }

    if (modifiers.includes('self')) {
      handler = wrapHandler(handler, (next, e) => e.target === el && next(e));
    }

    // Listens on the document rather than the form, so fields attached by a "form" attribute outside it are caught too.
    if (modifiers.includes('form')) {
      const form = el.form ?? el.closest('form');

      if (!form) {
        console.warn(`Youla.js: "@${event}.form" has no form to listen to.`, el);
        return;
      }

      target = el.ownerDocument;
      handler = wrapHandler(handler, (next, e) => {
        const node = e.target;

        // "form" is undefined on elements that can't belong to a form, and null on fields outside any form.
        (node.form === undefined ? form.contains(node) : node.form === form) && next(e);
      });
    }

    // Key/system-modifier filter (e.g. "@keydown.enter") must be the outermost wrap, so a mismatched key skips prevent/stop/delay too.
    const keyModifiers = edgeModifiers.length ? modifiers.filter(modifier => !edgeModifiers.includes(modifier)) : modifiers;

    if (keyModifiers.some(isKeyModifier)) {
      handler = wrapHandler(handler, (next, e) => matchesKeyModifiers(e, keyModifiers) && next(e));
    }

    if (modifiers.includes('once') && !edgeModifiers.length) {
      options.once = true;
    }

    // Deferred to a microtask so components later in the document are initialized before "@load" looks them up.
    if (event === 'load') {
      queueMicrotask(() => handler(createEvent(event,{})));
    }

    if (event === 'intersect') {
      const observer = new IntersectionObserver(entries => entries.forEach(entry => {
        if (entry.isIntersecting) {
          handler(entry);

          if (modifiers.includes('once')) {
            observer.disconnect();
          }
        }
      }));
      observer.observe(el);
      cleanupOnDisconnect(el, () => observer.disconnect());
    }

    target.addEventListener(event, handler, options);

    // "target" isn't "el" for window/document/outside; without this cleanup the listener outlives "el" leaving the DOM.
    if (target !== el) {
      cleanupOnDisconnect(el, () => target.removeEventListener(event, handler, options));
    }
  }

  /**
   * Writes a "u-prop" field's restored value back to data after a native form reset, which emits no "input"/"change".
   *
   * @param {HTMLElement} el - The bound form field.
   * @param {string} expression - The "u-prop" property path.
   * @param {string} propExpression - The expression writing the field's value, from "generateExpressionForProp()".
   */
  syncOnReset(el, expression, propExpression) {
    const loopVariables = getForData(el);

    // Fields of a "u-each" item have no initial value of their own; the component restores its rows itself.
    if (resolvePropSource(expression, this.scope, loopVariables) === loopVariables) {
      return;
    }

    const sync = e => {
      if (e.defaultPrevented || !el.isConnected) {
        return;
      }

      const source = resolvePropSource(expression, this.scope, this.getPropVariables(this.getHelperVariables(el)));
      const value  = getNestedObjectValue(source, expression);

      // The expression toggles the value inside the array, so it must run only when the two differ.
      if (el.type === 'checkbox' && Array.isArray(value) && value.includes(el.value) === el.checked) {
        return;
      }

      // The expression keeps the current value for an unchecked radio, which is stale when the group has no default.
      if (el.type === 'radio' && !el.checked && value === el.value) {
        const path = parsePropPath(expression);
        const leaf = path.pop();
        path.reduce((target, key) => target[key], source)[leaf] = '';
        return;
      }

      this.invokeListener(propExpression, e, el);
    };

    const target  = el.ownerDocument;
    const handler = e => {
      if (el.form !== e.target) {
        return;
      }

      // "reset" fires before the browser restores the values.
      setTimeout(() => sync(e));

      // A refresh already queued would write the old data over the restored values, so it's moved after the sync.
      for (let component = this; component; component = component.parent) {
        component.refreshPending && component.scheduleRefresh();
      }
    };

    // Captured, so a "stopPropagation()" on the form doesn't hide the event.
    target.addEventListener('reset', handler, true);
    cleanupOnDisconnect(el, () => target.removeEventListener('reset', handler, true));
  }

  /**
   * Runs an event handler with the component's data as "this": a function is called directly; a
   * string expression is evaluated with any enclosing "u-each" loop variables. Magic variables and
   * registered methods are reachable both as bare names and via "this", including inside called methods.
   *
   * @param {string|Function} expressionOrFn - The handler to run.
   * @param {Event} e - The DOM event that triggered the handler.
   * @param {HTMLElement} target - The element the listener is attached to.
   */
  invokeListener(expressionOrFn, e, target) {
    const contextData = this.createContext(target, e);

    // The context is passed after the event too, so an arrow function handler can reach it.
    if (typeof expressionOrFn === 'function') {
      expressionOrFn.call(contextData, e, contextData);
      return;
    }

    // Methods resolve through "with($data)" rather than as parameters, so only the ones the expression touches are created.
    saferEval(expressionOrFn, contextData, this.getLocalVariables(target), true);
  }

  /**
   * Builds the "this" of handlers and lifecycle hooks: the component's scope with magic variables and methods.
   *
   * @param {HTMLElement} el - Becomes "$el".
   * @param {Event} [event] - Becomes "$event".
   * @returns {Proxy}
   */
  createContext(el, event) {
    return withMagicVariables(this.scope, this.getMagicVariables(el, event), getListenerMethods(event, el, this));
  }

  /**
   * Returns the `u-data="expr as alias"` alias and the "u-each" loop variables visible to "el";
   * a loop variable wins a name clash, being closer. Unlike magic variables, both are tracked for reactivity.
   *
   * @param {HTMLElement} el - The element the expression is being evaluated for/against.
   * @returns {object} The local variables, keyed by name.
   */
  getLocalVariables(el) {
    return {...(this.alias ? { [this.alias]: this.data } : {}), ...getForData(el)};
  }

  /**
   * Returns the variables a "u-prop" path may be rooted at: the local variables, minus an alias
   * implied by the provider name, so a field named after its provider still binds to data.
   *
   * @param {object} helperVariables - The bag built by "getHelperVariables()".
   * @returns {object} The local variables, keyed by name.
   */
  getPropVariables(helperVariables) {
    const { otherVariables } = splitMagicVariables(helperVariables);
    if (this.implicitAlias && otherVariables[this.alias] === this.data) {
      delete otherVariables[this.alias];
    }
    return otherVariables;
  }

  /**
   * Builds the "$el"/"$event"/"$refs"/"$root"/"$storage" magic variables for evaluation against/for "el".
   *
   * @param {HTMLElement} el - The element the expression is being evaluated for/against; becomes "$el".
   * @param {Event} [event] - The triggering DOM event, if any; becomes "$event".
   * @returns {object} The magic variables, ready to merge into "additionalHelperVariables".
   */
  getMagicVariables(el, event) {
    this.refsProxy ??= createRefsProxy(this.root, this.refsCache = new Map());

    return createMagicVariables(this.root, el, event, this.refsProxy);
  }

  /**
   * Builds the full helper-variable bag for evaluating an attribute/directive on "el": its local
   * variables (see "getLocalVariables()") and the magic variables (see "getMagicVariables()").
   * Shared by resolveAttributes(), initialize() and flush() — every site that evaluates an
   * element's own attributes needs the same bag.
   *
   * @param {HTMLElement} el - The element the expression is being evaluated for/against.
   * @returns {object} The merged helper variables.
   */
  getHelperVariables(el) {
    return {...this.getLocalVariables(el), ...this.getMagicVariables(el)};
  }
}
