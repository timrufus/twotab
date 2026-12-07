// Minimal document stand-in for rendering tests. Setting innerHTML throws, so any attempt to
// parse user data as markup fails the test.
class FakeElement {
  constructor(tagName) {
    this.tagName = tagName.toUpperCase();
    this.children = [];
    this.attributes = {};
    this.dataset = {};
    this.listeners = {};
    this.className = "";
    this.disabled = false;
    this.ownText = "";
  }

  set innerHTML(_value) { throw new Error("innerHTML must not be used"); }
  set textContent(value) { this.children = []; this.ownText = String(value); }
  get textContent() { return this.ownText + this.children.map((child) => child.textContent).join(""); }
  setAttribute(name, value) { this.attributes[name] = String(value); }
  getAttribute(name) { return this.attributes[name] ?? null; }
  append(...nodes) { this.children.push(...nodes); }
  replaceChildren(...nodes) { this.ownText = ""; this.children = nodes; }
  addEventListener(type, listener) { (this.listeners[type] ??= []).push(listener); }

  dispatch(type, event = {}) {
    const full = { button: 0, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; }, ...event };
    for (const listener of this.listeners[type] ?? []) listener(full);
    return full;
  }

  click(event) { return this.dispatch("click", event); }

  *walk() {
    yield this;
    for (const child of this.children) yield* child.walk();
  }

  queryAll(predicate) { return [...this.walk()].filter(predicate); }
  byClass(name) { return this.queryAll((node) => node.className.split(/\s+/).includes(name)); }
}

export function createDocument() {
  return { createElement: (tag) => new FakeElement(tag) };
}
