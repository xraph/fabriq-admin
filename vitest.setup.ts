// Shared polyfills for jsdom + Node 25+ test environments across the workspace.
if (typeof window !== "undefined" && !window.matchMedia) {
  Object.defineProperty(window, "matchMedia", {
    writable: true,
    configurable: true,
    value: (query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    }),
  })
}

if (typeof window !== "undefined" && !window.ResizeObserver) {
  class ResizeObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  Object.defineProperty(window, "ResizeObserver", {
    writable: true,
    configurable: true,
    value: ResizeObserver,
  })
}

// The entity/types lists use IntersectionObserver for infinite-scroll; jsdom
// has no implementation. Individual tests may replace it with a controllable mock.
if (typeof window !== "undefined" && !window.IntersectionObserver) {
  class IntersectionObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
    takeRecords() {
      return []
    }
  }
  Object.defineProperty(window, "IntersectionObserver", {
    writable: true,
    configurable: true,
    value: IntersectionObserver,
  })
}

// @base-ui ScrollArea viewport calls Element.getAnimations() (Web Animations
// API), which jsdom does not implement.
if (
  typeof Element !== "undefined" &&
  typeof Element.prototype.getAnimations !== "function"
) {
  Object.defineProperty(Element.prototype, "getAnimations", {
    writable: true,
    configurable: true,
    value: () => [],
  })
}

// maplibre-gl calls URL.createObjectURL at import time; jsdom ships neither it
// nor revokeObjectURL.
if (typeof URL !== "undefined" && typeof URL.createObjectURL !== "function") {
  URL.createObjectURL = () => "blob:jsdom-stub"
  URL.revokeObjectURL = () => {}
}

// Node 25+ can expose a partial or undefined localStorage global without
// --localstorage-file.
if (
  typeof globalThis.localStorage === "undefined" ||
  typeof globalThis.localStorage?.clear !== "function"
) {
  const store = new Map<string, string>()
  const memoryStorage: Storage = {
    get length() {
      return store.size
    },
    clear() {
      store.clear()
    },
    getItem(key: string) {
      return store.has(key) ? store.get(key)! : null
    },
    key(index: number) {
      return Array.from(store.keys())[index] ?? null
    },
    removeItem(key: string) {
      store.delete(key)
    },
    setItem(key: string, value: string) {
      store.set(key, String(value))
    },
  }
  Object.defineProperty(globalThis, "localStorage", {
    writable: true,
    configurable: true,
    value: memoryStorage,
  })
  if (typeof window !== "undefined") {
    Object.defineProperty(window, "localStorage", {
      writable: true,
      configurable: true,
      value: memoryStorage,
    })
  }
}
