// mount-css-invalidation.ts — when a page style change must redraw a mounted scene.

// How long the element's CSS transitions can keep moving values, with a margin.
function sceneCSSTransitionWindowMillis(element: any) {
  if (!element || typeof window.getComputedStyle !== "function") {
    return 0;
  }
  let style = null;
  try {
    style = window.getComputedStyle(element);
  } catch (_error) {
    style = null;
  }
  if (!style) {
    return 0;
  }
  const durations = sceneCSSParseTimeList(style.transitionDuration || (typeof style.getPropertyValue === "function" ? style.getPropertyValue("transition-duration") : ""));
  const delays = sceneCSSParseTimeList(style.transitionDelay || (typeof style.getPropertyValue === "function" ? style.getPropertyValue("transition-delay") : ""));
  const length = Math.max(durations.length, delays.length);
  let max = 0;
  for (let index = 0; index < length; index += 1) {
    const duration = durations[index % Math.max(1, durations.length)] || 0;
    const delay = delays[index % Math.max(1, delays.length)] || 0;
    max = Math.max(max, duration + delay);
  }
  return max > 0 ? max + 80 : 0;
}

function sceneCSSParseTimeList(value: any) {
  return String(value || "").split(",").map(function(part) {
    const text = part.trim().toLowerCase();
    if (!text) {
      return 0;
    }
    const number = Number.parseFloat(text);
    if (!Number.isFinite(number)) {
      return 0;
    }
    return text.endsWith("ms") ? number : number * 1000;
  });
}

function sceneCSSExternalStyleSignatureFromText(value: any) {
  const items = [];
  const parts = String(value || "").split(";");
  for (let index = 0; index < parts.length; index += 1) {
    const part = parts[index];
    const colon = part.indexOf(":");
    if (colon < 0) {
      continue;
    }
    const name = part.slice(0, colon).trim();
    if (!name || name.indexOf("--gosx-") === 0) {
      continue;
    }
    items.push(name + ":" + part.slice(colon + 1).trim());
  }
  items.sort();
  return items.join(";");
}

function sceneCSSExternalStyleSignature(element: any) {
  const style = element?.style;
  if (!style) {
    return "";
  }
  const items = [];
  if (typeof style.length === "number" && typeof style.getPropertyValue === "function") {
    for (let index = 0; index < style.length; index += 1) {
      const name = style[index];
      if (!name || String(name).indexOf("--gosx-") === 0) {
        continue;
      }
      items.push(String(name) + ":" + String(style.getPropertyValue(name) || "").trim());
    }
    items.sort();
    return items.join(";");
  }
  return sceneCSSExternalStyleSignatureFromText(style.cssText || "");
}

function sceneCSSMutationShouldInvalidate(records: any) {
  let sawRecord = false;
  for (let index = 0; index < (records || []).length; index += 1) {
    const record = records[index];
    if (!record || record.type !== "attributes") {
      continue;
    }
    sawRecord = true;
    const attributeName = String(record.attributeName || "");
    if (attributeName === "class") {
      return true;
    }
    if (attributeName !== "style") {
      return true;
    }
    const previous = sceneCSSExternalStyleSignatureFromText(record.oldValue || "");
    const current = sceneCSSExternalStyleSignature(record.target);
    if (previous !== current) {
      return true;
    }
  }
  return !sawRecord;
}

// observeSceneCSSInvalidation calls invalidate when a style or class change on the
// mount or the page root, or a change of a user preference, can move a CSS
// value that the scene reads. It returns the function that stops watching.
function observeSceneCSSInvalidation(mount: any, invalidate: (reason: string) => void): () => void {
  const releases: any[] = [];
  if (typeof MutationObserver === "function") {
    const observer = new MutationObserver(function(records) {
      if (!sceneCSSMutationShouldInvalidate(records)) {
        return;
      }
      invalidate("css");
    });
    observer.observe(mount, {
      attributes: true,
      attributeFilter: ["class", "style"],
      attributeOldValue: true,
      subtree: false,
    });
    if (document && document.documentElement && document.documentElement !== mount) {
      observer.observe(document.documentElement, {
        attributes: true,
        attributeFilter: ["class", "style"],
        attributeOldValue: true,
        subtree: false,
      });
    }
    releases.push(function() { observer.disconnect(); });
  }
  if (typeof window.matchMedia === "function") {
    const queries = [
      "(prefers-color-scheme: dark)",
      "(prefers-reduced-motion: reduce)",
      "(prefers-contrast: more)",
      "(prefers-reduced-data: reduce)",
    ];
    for (let index = 0; index < queries.length; index += 1) {
      const query = window.matchMedia(queries[index]);
      const listener = function() {
        invalidate("css-media");
      };
      if (query && typeof query.addEventListener === "function") {
        query.addEventListener("change", listener);
        releases.push(function() { query.removeEventListener("change", listener); });
      } else if (query && typeof query.addListener === "function") {
        query.addListener(listener);
        releases.push(function() { query.removeListener(listener); });
      }
    }
  }
  return function releaseSceneCSSInvalidation() {
    for (let index = 0; index < releases.length; index += 1) {
      releases[index]();
    }
  };
}
